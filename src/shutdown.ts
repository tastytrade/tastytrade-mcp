/**
 * Orderly shutdown for a stdio server that may be partway through a money-moving
 * call when its process is told to stop: {@link InFlight} counts running calls and
 * refuses new ones, {@link shuttingDownRefusal} is what a late call is told, and
 * {@link installShutdownHandlers} wires SIGTERM and SIGINT to a bounded drain.
 *
 * An MCP client that is leaving closes stdin, then sends SIGTERM, then SIGKILL a
 * couple of seconds apart, and a node process running as PID 1 in a container has
 * no default SIGTERM action at all. Without a handler the server is killed mid-
 * request, and a request killed in flight may or may not have reached the broker.
 */

import type { ToolError } from "./safety/errors.js";

/**
 * How long in-flight calls may keep running after the first signal.
 *
 * A fixed 8 seconds, so that the drain, the output flush
 * ({@link SHUTDOWN_FLUSH_MS}) and the exit log fit inside Docker's default 10
 * second stop timeout, even when the client has stopped reading stdout and the
 * flush runs to its limit. An order normally comes back
 * in well under a second. The bound is NOT tied to the HTTP timeouts and does
 * not wait out a request on the wire: a request is bounded by the HTTP client's
 * socket inactivity timeout (30 s by default, `TASTYTRADE_HTTP_TIMEOUT_MS`) and
 * its per-request wall clock (three times that). A slow broker can therefore
 * still hold a call when this bound ends. The process then exits anyway and logs
 * which tools were still running, and, for one that can change the account, that
 * its outcome is unknown (see {@link installShutdownHandlers}).
 */
export const SHUTDOWN_DRAIN_MS = 8_000;

/**
 * How long closing waits, after the drain, for stdout to take what has been
 * written. A client that is reading takes it in milliseconds; one that has
 * stopped reading must not hold the exit past Docker's stop timeout.
 */
export const SHUTDOWN_FLUSH_MS = 1_000;

/** What a call that is not a registered tool is listed as. Never the caller's text. */
export const UNRECOGNISED_TOOL = "(unrecognised tool name)";

/** What the shutdown log says about one running call. */
export interface RunningCall {
  /** A registered tool's name, or {@link UNRECOGNISED_TOOL}. Never an argument. */
  readonly tool: string;
  /** True for a write or destructive tool: it may have reached the broker. */
  readonly mayChangeAccount: boolean;
}

const UNNAMED_CALL: RunningCall = {
  tool: "(unnamed call)",
  mayChangeAccount: false,
};

/** How a drain ended. */
export type DrainOutcome =
  | { drained: true }
  | {
      drained: false;
      stillRunning: number;
      /** The calls still open, for the log. */
      calls: readonly RunningCall[];
    };

/**
 * A counter of running calls that can be closed to new ones.
 *
 * `admit()` is the only way in and returns the release for that one call, or `null`
 * once the counter is closed. The release is idempotent, so a call that releases in
 * a `finally` and again on some other path cannot drive the count below the truth.
 */
export class InFlight {
  private count = 0;
  private closed = false;
  private readonly live = new Set<RunningCall>();
  private readonly waiters: Array<() => void> = [];

  /** Start a call. `null` means the server is shutting down: do not start it. */
  admit(call: RunningCall = UNNAMED_CALL): (() => void) | null {
    if (this.closed) return null;
    this.count++;
    const entry: RunningCall = { ...call };
    this.live.add(entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count--;
      this.live.delete(entry);
      if (this.count === 0) {
        for (const wake of this.waiters.splice(0)) wake();
      }
    };
  }

  /** Refuse every later `admit()`. Calls already admitted are unaffected. */
  close(): void {
    this.closed = true;
  }

  /** Calls admitted and not yet released. */
  get running(): number {
    return this.count;
  }

  /** The calls admitted and not yet released, by tool. */
  get calls(): readonly RunningCall[] {
    return [...this.live];
  }

  /**
   * Close, then wait for the running calls to finish.
   *
   * Resolves `{ drained: true }` the moment the count reaches zero (immediately if
   * it already is), or `{ drained: false, stillRunning }` once `ms` have passed
   * with calls still open. The timer is unref'd so it never holds the process
   * open on its own, and cleared as soon as it is not needed.
   */
  drain(ms: number): Promise<DrainOutcome> {
    this.close();
    if (this.count === 0) return Promise.resolve({ drained: true });
    return new Promise<DrainOutcome>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        resolve({ drained: true });
      };
      const timer = setTimeout(() => {
        const at = this.waiters.indexOf(wake);
        if (at >= 0) this.waiters.splice(at, 1);
        resolve({
          drained: false,
          stillRunning: this.count,
          calls: this.calls,
        });
      }, ms);
      timer.unref();
      this.waiters.push(wake);
    });
  }
}

/**
 * The responses a server owes its client, so a call is not counted as finished
 * until its answer has been handed to the transport.
 *
 * Releasing an {@link InFlight} slot when the handler returns is too early: the
 * SDK sends the result in a later step, and a drain that wakes in between closes
 * the connection, which makes the SDK drop every response it has not yet sent. The
 * call has then reached the broker and its answer is lost. So the handler hands
 * its release to {@link hold}, and the transport's `send` calls {@link sent} once
 * the write has settled.
 *
 * A response that will never be sent (the caller cancelled, or the connection
 * closed) is signalled by the request's abort signal, which releases at once.
 *
 * A client may reuse a request id while the first request is still running. Each
 * id therefore holds a queue of releases, and each response with that id
 * releases one, so neither call is left counted.
 */
export class OwedResponses {
  private readonly owed = new Map<string | number, Array<() => void>>();

  /**
   * Keep `release` until the response to request `id` has been sent. With no id,
   * or when `signal` has already aborted, there is nothing to wait for and it is
   * released now.
   */
  hold(
    id: string | number | undefined,
    release: () => void,
    signal?: AbortSignal,
  ): void {
    if (id === undefined || signal?.aborted) {
      release();
      return;
    }
    const queue = this.owed.get(id) ?? [];
    queue.push(release);
    this.owed.set(id, queue);
    signal?.addEventListener(
      "abort",
      () => {
        this.take(id, release);
        release();
      },
      { once: true },
    );
  }

  /** A message has been written. If it answers a held request, release one. */
  sent(message: object): void {
    if (!("id" in message) || "method" in message) return;
    const id = (message as { id: unknown }).id;
    if (typeof id !== "string" && typeof id !== "number") return;
    this.take(id)?.();
  }

  /** Responses still owed. */
  get pending(): number {
    let count = 0;
    for (const queue of this.owed.values()) count += queue.length;
    return count;
  }

  /** Remove `release` (or else the oldest) from the queue for `id`, and return it. */
  private take(
    id: string | number,
    release?: () => void,
  ): (() => void) | undefined {
    const queue = this.owed.get(id);
    if (queue === undefined) return undefined;
    const at = release === undefined ? 0 : queue.indexOf(release);
    if (at < 0) return undefined;
    const [taken] = queue.splice(at, 1);
    if (queue.length === 0) this.owed.delete(id);
    return taken;
  }
}

/**
 * What a tool call that arrives during shutdown is told.
 *
 * `retryable: false`, because the same call to this same process will keep being
 * refused, and the token (if the call carried one) does not survive the restart.
 * Nothing was sent, so there is nothing to reconcile.
 */
export function shuttingDownRefusal(): ToolError {
  return {
    code: "request_cancelled",
    message:
      "This server is shutting down, so it did not start this call: nothing was sent and no confirmation token was spent.",
    retryable: false,
    hint:
      "A confirmation token does not survive the restart. Once the server is running again, " +
      "run the matching dry_run_* tool first and use the token it returns.",
  };
}

/** The two signals a supervisor or a terminal uses to ask a process to stop. */
export type ShutdownSignal = "SIGTERM" | "SIGINT";

/** What the handlers drive. The server class implements it. */
export interface ShutdownTarget {
  /** Calls started and not yet finished, for the log line. */
  readonly running: number;
  /** The same calls, by tool, for the log when the bound is reached. */
  readonly runningCalls: readonly RunningCall[];
  /** Stop starting calls, and wait up to `ms` for the running ones. */
  beginShutdown(ms: number): Promise<DrainOutcome>;
  /**
   * Close the transport. Everything already written must have reached the client's
   * end first: the process exits as soon as this resolves.
   */
  close(): Promise<void>;
}

/** Process-level effects, injected so the handlers can be tested without a process. */
export interface ShutdownDeps {
  on(signal: ShutdownSignal, listener: () => void): unknown;
  exit(code: number): void;
  /** One line to stderr. Never given a tool argument. */
  log(line: string): void;
}

/** `a, b x2`: each tool once, with a count when it is running more than once. */
function describeCalls(calls: readonly RunningCall[]): string {
  if (calls.length === 0) return "tool names unavailable";
  const counts = new Map<string, number>();
  for (const call of calls) {
    counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
  }
  return [...counts]
    .map(([tool, n]) => (n > 1 ? `${tool} x${n}` : tool))
    .join(", ");
}

/**
 * The log lines for an exit with calls still open: `headline` with the tools
 * appended, and a warning for each write or destructive one, because a request
 * that was on the wire when the process exits may or may not have reached the
 * broker.
 */
function stillRunningLines(
  headline: string,
  calls: readonly RunningCall[],
): string[] {
  const lines = [`${headline} (${describeCalls(calls)})`];
  const mutating = [
    ...new Set(calls.filter((c) => c.mayChangeAccount).map((c) => c.tool)),
  ];
  if (mutating.length > 0) {
    lines.push(
      `[tastytrade-mcp] WARNING: ${mutating.join(", ")} may already have reached the broker, and its outcome is not known. ` +
        `Check the account's orders and positions before retrying it; a retry made without checking can place or change an order twice.`,
    );
  }
  return lines;
}

/**
 * Install SIGTERM and SIGINT handlers that drain and exit.
 *
 * First signal: log one line, `beginShutdown` (which resolves only once each
 * running call's response has been written), `close` (a failure there is
 * swallowed: the process is leaving either way), log the outcome, then exit 0 if
 * every call finished and 1 if any was still running at the bound. A second signal
 * while that is under way exits 1 at once: whoever sent it is out of patience. It
 * first logs the calls still running, with the same warning as at the bound.
 */
export function installShutdownHandlers(
  target: ShutdownTarget,
  deps: ShutdownDeps,
): void {
  let draining = false;
  const handle = (signal: ShutdownSignal): void => {
    if (draining) {
      deps.log(`[tastytrade-mcp] received ${signal} again; exiting now`);
      const running = target.running;
      if (running > 0) {
        const headline = `[tastytrade-mcp] shutdown: ${running} tool call(s) still running; exiting anyway`;
        for (const line of stillRunningLines(headline, target.runningCalls)) {
          deps.log(line);
        }
      }
      deps.exit(1);
      return;
    }
    draining = true;
    deps.log(
      `[tastytrade-mcp] received ${signal} with ${target.running} tool call(s) in flight; ` +
        `refusing new calls and waiting up to ${SHUTDOWN_DRAIN_MS} ms for them to finish`,
    );
    void (async () => {
      let outcome: DrainOutcome;
      try {
        outcome = await target.beginShutdown(SHUTDOWN_DRAIN_MS);
      } catch {
        // Not expected, but the exit must still happen, and non-zero.
        outcome = {
          drained: false,
          stillRunning: target.running,
          calls: target.runningCalls,
        };
      }
      try {
        await target.close();
      } catch {
        // Closing a transport that is already gone is not worth a failed exit.
      }
      const lines = outcome.drained
        ? ["[tastytrade-mcp] shutdown: every in-flight call finished"]
        : stillRunningLines(
            `[tastytrade-mcp] shutdown: ${outcome.stillRunning} tool call(s) still running at the bound; exiting anyway`,
            outcome.calls,
          );
      for (const line of lines) deps.log(line);
      deps.exit(outcome.drained ? 0 : 1);
    })();
  };
  deps.on("SIGTERM", () => handle("SIGTERM"));
  deps.on("SIGINT", () => handle("SIGINT"));
}
