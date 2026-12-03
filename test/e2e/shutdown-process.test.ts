/**
 * Shutdown in a real process: the built server on its own stdio, sent a real
 * SIGTERM while an order is on the wire. The other shutdown suites fake the
 * process; this one is the only check that `run()` registers the handlers with
 * the process and exits with the code they choose.
 *
 * It runs `dist/`, which ./build.sh builds before the tests. Run `npm run build`
 * first when running this suite on its own.
 */

import { describe, it, expect, beforeAll, afterEach } from "@jest/globals";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHUTDOWN_DRAIN_MS } from "../../src/shutdown.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const SERVER = path.join(HERE, "_process", "shutdown-server.mjs");
/** Written to stderr by the fixture when the order POST arrives. */
const ORDER_ON_THE_WIRE = "[fixture] order request received";
const ACCT = "5WX00001";
const ORDER = {
  account_number: ACCT,
  order_type: "Limit",
  time_in_force: "Day",
  price: "10.00",
  price_effect: "Debit",
  legs: [
    {
      symbol: "AAPL",
      instrument_type: "Equity",
      action: "Buy to Open",
      quantity: 1,
    },
  ],
};

/** The most recently modified file under `dir`. */
function newestFile(dir: string): { file: string; mtimeMs: number } {
  let newest = { file: dir, mtimeMs: 0 };
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const { mtimeMs } = statSync(file);
    if (mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
  }
  return newest;
}

beforeAll(() => {
  // A missing or stale build would test something other than this tree.
  if (!existsSync(path.join(ROOT, "dist/mcp-server/index.js"))) {
    throw new Error(
      "dist/mcp-server/index.js is missing: run `npm run build` first.",
    );
  }
  const source = newestFile(path.join(ROOT, "src"));
  if (newestFile(path.join(ROOT, "dist")).mtimeMs < source.mtimeMs) {
    throw new Error(
      `dist/ is older than ${path.relative(ROOT, source.file)}: run \`npm run build\` first.`,
    );
  }
});

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** When the process exited, by this process's clock. */
  at: number;
}

interface Waiter {
  what: string;
  ready: () => boolean;
  resolve: () => void;
  reject: (err: Error) => void;
}

let live: ChildProcess | undefined;

afterEach(async () => {
  const proc = live;
  live = undefined;
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const gone = new Promise((resolve) => proc.once("close", resolve));
    proc.kill("SIGKILL");
    await gone;
  }
});

/** Spawn the fixture and track what it writes. */
function startServer() {
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  live = proc;
  const { stdin, stdout: out, stderr: err } = proc;
  if (!stdin || !out || !err) throw new Error("spawn opened no pipes");
  let stdout = "";
  let stderr = "";
  let exitedAt = 0;
  let closed = false;
  const waiters = new Set<Waiter>();
  const check = (): void => {
    for (const waiter of waiters) {
      if (waiter.ready()) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };
  out.setEncoding("utf8");
  err.setEncoding("utf8");
  out.on("data", (chunk: string) => {
    stdout += chunk;
    check();
  });
  err.on("data", (chunk: string) => {
    stderr += chunk;
    check();
  });
  proc.on("exit", () => (exitedAt = Date.now()));
  const exited = new Promise<Exit>((resolve) => {
    proc.on("close", (code, signal) => {
      closed = true;
      check();
      for (const waiter of waiters) {
        waiter.reject(
          new Error(
            `the server exited (code ${code}, signal ${signal}) before ${waiter.what}. stderr:\n${stderr}`,
          ),
        );
      }
      waiters.clear();
      resolve({ code, signal, at: exitedAt });
    });
  });

  /** Resolve once `ready()` holds; reject if the process ends first. */
  const until = (what: string, ready: () => boolean): Promise<void> => {
    if (ready()) return Promise.resolve();
    if (closed) {
      return Promise.reject(new Error(`the server had exited before ${what}`));
    }
    return new Promise((resolve, reject) =>
      waiters.add({ what, ready, resolve, reject }),
    );
  };
  /** The complete JSON-RPC messages on stdout so far. */
  const messages = (): any[] =>
    stdout
      .split("\n")
      .slice(0, -1)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  const response = (id: number): any =>
    messages().find((message) => message.id === id);
  const send = (message: object): void => {
    stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  };
  const request = async (id: number, method: string, params: object) => {
    send({ id, method, params });
    await until(`it answered request ${id}`, () => response(id) !== undefined);
    return response(id);
  };
  return {
    proc,
    exited,
    until,
    response,
    send,
    request,
    stderr: () => stderr,
  };
}

/** Start the server and leave a placed order on the wire, held by the fake broker. */
async function withOrderOnTheWire() {
  const server = startServer();
  await server.request(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  server.send({ method: "notifications/initialized" });
  const dry = await server.request(2, "tools/call", {
    name: "tastytrade_dry_run_order",
    arguments: ORDER,
  });
  const token = JSON.parse(dry.result.content[0].text).confirmation_token;
  expect(typeof token).toBe("string");
  server.send({
    id: 3,
    method: "tools/call",
    params: {
      name: "tastytrade_place_order",
      arguments: { ...ORDER, confirmation_token: token },
    },
  });
  await server.until("the order reached the fake broker", () =>
    server.stderr().includes(ORDER_ON_THE_WIRE),
  );
  return server;
}

/** Wait for the first-signal log line, which the handler writes as it starts. */
const draining = (server: ReturnType<typeof startServer>) =>
  server.until("it logged the SIGTERM", () =>
    server.stderr().includes("received SIGTERM with 1 tool call(s) in flight"),
  );

describe("a real process sent SIGTERM with an order on the wire", () => {
  it("answers the order, then exits 0 without waiting out the bound", async () => {
    const server = await withOrderOnTheWire();

    const signalledAt = Date.now();
    server.proc.kill("SIGTERM");
    await draining(server);
    expect(server.response(3)).toBeUndefined();
    const releasedAt = Date.now();
    server.proc.send("release");
    const exit = await server.exited;

    expect(exit).toMatchObject({ code: 0, signal: null });
    const answer = server.response(3);
    expect(answer?.error).toBeUndefined();
    expect(answer?.result?.isError).toBeFalsy();
    expect(answer?.result?.content?.[0]?.text).toContain("9001");
    expect(server.stderr()).toContain(
      "shutdown: every in-flight call finished",
    );
    expect(exit.at - signalledAt).toBeLessThan(SHUTDOWN_DRAIN_MS);
    expect(exit.at - releasedAt).toBeLessThan(2000);
  }, 15_000);

  it("exits 1 at once on a second SIGTERM, with the order still held, and warns about it", async () => {
    const server = await withOrderOnTheWire();

    server.proc.kill("SIGTERM");
    await draining(server);
    const secondAt = Date.now();
    server.proc.kill("SIGTERM");
    const exit = await server.exited;

    expect(exit).toMatchObject({ code: 1, signal: null });
    expect(server.stderr()).toContain(
      "[tastytrade-mcp] received SIGTERM again; exiting now\n" +
        "[tastytrade-mcp] shutdown: 1 tool call(s) still running; exiting anyway (tastytrade_place_order)\n" +
        "[tastytrade-mcp] WARNING: tastytrade_place_order may already have reached the broker, and its outcome is not known.",
    );
    expect(server.response(3)).toBeUndefined();
    expect(exit.at - secondAt).toBeLessThan(2000);
  }, 15_000);
});
