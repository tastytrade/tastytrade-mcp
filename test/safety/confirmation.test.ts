import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import {
  issueToken,
  consumeToken,
  canonicalize,
  markTokenUnsent,
  _resetTokensForTest,
  _retiredCountForTest,
  _tokenCountForTest,
  RETIRED_MAX,
} from "../../src/safety/confirmation.js";
import { TOOL_METADATA } from "../../src/mcp-server/tool-metadata.js";
import {
  isToolErrorException,
  type ToolError,
  type ToolErrorCode,
} from "../../src/safety/errors.js";

/** The ToolError a refusal carried, or a failure if nothing was refused. */
function refusalOf(fn: () => unknown): ToolError {
  try {
    fn();
  } catch (e) {
    if (isToolErrorException(e)) return e.toolError;
    throw new Error(`expected a ToolErrorException, got: ${String(e)}`, {
      cause: e,
    });
  }
  throw new Error("expected a ToolErrorException, but nothing was thrown");
}

function expectToolErrorCode(fn: () => unknown, code: ToolErrorCode): void {
  expect(refusalOf(fn).code).toBe(code);
}

/**
 * `issueToken` and `consumeToken` now bind the REQUEST
 * TARGET as well as the action and the args, so every call has to name the
 * endpoint it authorises. One place-order pairing serves the whole file — the
 * target-specific cases have their own describe block at the bottom.
 */
const BOUND_TARGETS = {
  dryRun: { method: "POST", path: "/accounts/5WX34382/orders/dry-run" },
  submit: { method: "POST", path: "/accounts/5WX34382/orders" },
};

const ARGS = {
  account_number: "5WX34382",
  body: { "order-type": "Limit", legs: [{ symbol: "AAPL", quantity: 1 }] },
};

/** A second, distinct order — a concurrently outstanding dry-run. */
const LIVE_ARGS = {
  account_number: "5WX99999",
  body: { "order-type": "Market", legs: [{ symbol: "MSFT", quantity: 2 }] },
};

beforeEach(() => {
  _resetTokensForTest();
});

describe("canonicalize", () => {
  it("is independent of object key order", () => {
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
  });

  it("sorts nested object keys recursively", () => {
    expect(canonicalize({ x: { p: 1, q: 2 } })).toBe(
      canonicalize({ x: { q: 2, p: 1 } }),
    );
  });

  it("preserves array order (arrays are not sorted)", () => {
    expect(canonicalize([1, 2, 3])).not.toBe(canonicalize([3, 2, 1]));
  });
});

describe("issueToken / consumeToken", () => {
  it("round-trips a token for matching action + args and returns the dry-run result", () => {
    const issued = issueToken("place_order", { ok: true }, ARGS, BOUND_TARGETS);
    expect(issued.token).toBeTruthy();
    expect(issued.action).toBe("place_order");
    const consumed = consumeToken(
      issued.token,
      "place_order",
      ARGS,
      BOUND_TARGETS.submit,
    );
    expect(consumed.dryRunResult).toEqual({ ok: true });
  });

  it("is single-use — a second consume of the same token fails", () => {
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit);
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit),
      "dry_run_required",
    );
  });

  it("rejects an unknown token with dry_run_required", () => {
    expectToolErrorCode(
      () =>
        consumeToken(
          "does-not-exist",
          "place_order",
          ARGS,
          BOUND_TARGETS.submit,
        ),
      "dry_run_required",
    );
  });

  it("rejects a token consumed under the wrong action with dry_run_required", () => {
    // NOT `validation`. `validation` is the code for a malformed argument, and
    // an agent answers it by fixing the arguments and retrying — which can
    // never clear this refusal, because no edit to these args turns a
    // place_order approval into a replace_order one. `dry_run_required` names
    // the only thing that does work: dry-run the action being attempted.
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    const refusal = refusalOf(() =>
      consumeToken(issued.token, "replace_order", ARGS, BOUND_TARGETS.submit),
    );
    expect(refusal.code).toBe("dry_run_required");
    // The two actions still have to be named, or the refusal is
    // indistinguishable from "you presented no token at all".
    expect(refusal.message).toMatch(/issued for "place_order"/);
    expect(refusal.message).toMatch(/not "replace_order"/);
  });

  it.each([
    ["place_order", "tastytrade_dry_run_order"],
    ["place_complex_order", "tastytrade_dry_run_complex_order"],
    ["replace_order", "tastytrade_dry_run_replace_order"],
    ["edit_order", "tastytrade_dry_run_edit_order"],
    ["edit_complex_order", "tastytrade_dry_run_edit_complex_order"],
  ])(
    "points a %s refusal at %s, the dry-run tool that can actually mint its token",
    (action, dryRunTool) => {
      // A hint is the whole remedy for `dry_run_required`, so naming the wrong
      // tool is worse than naming none: the earlier rule stripped the first
      // word of the action and sent replace_order, edit_order and
      // edit_complex_order to `tastytrade_dry_run_order` — a real tool that
      // mints a real token bound to the wrong action, so the agent's next
      // attempt lands back on this same refusal.
      const missing = refusalOf(() =>
        consumeToken("no-such-token", action, {}, BOUND_TARGETS.submit),
      );
      expect(missing.hint).toContain(`${dryRunTool} `);

      const wrongAction = issueToken("cancel_order", {}, ARGS, BOUND_TARGETS);
      const mismatch = refusalOf(() =>
        consumeToken(wrongAction.token, action, ARGS, BOUND_TARGETS.submit),
      );
      expect(mismatch.hint).toContain(`${dryRunTool} `);
    },
  );

  it("is insensitive to arg key ordering (canonicalized hash)", () => {
    const issued = issueToken("place_order", {}, { a: 1, b: 2 }, BOUND_TARGETS);
    const consumed = consumeToken(
      issued.token,
      "place_order",
      { b: 2, a: 1 },
      BOUND_TARGETS.submit,
    );
    expect(consumed.action).toBe("place_order");
  });

  it("rejects mutated args (dry-run-small / submit-large) with confirmation_expired", () => {
    const issued = issueToken(
      "place_order",
      {},
      {
        account_number: "5WX34382",
        body: { legs: [{ symbol: "AAPL", quantity: 1 }] },
      },
      BOUND_TARGETS,
    );
    const tampered = {
      account_number: "5WX34382",
      body: { legs: [{ symbol: "AAPL", quantity: 1000 }] },
    };
    expectToolErrorCode(
      () =>
        consumeToken(
          issued.token,
          "place_order",
          tampered,
          BOUND_TARGETS.submit,
        ),
      "confirmation_expired",
    );
  });
});

describe("token TTL (60s)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    _resetTokensForTest();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("accepts a token within the 60s window", () => {
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    jest.advanceTimersByTime(59_000);
    expect(
      consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit)
        .action,
    ).toBe("place_order");
  });

  it("rejects a token after the 60s TTL with dry_run_required", () => {
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    jest.advanceTimersByTime(61_000);
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit),
      "dry_run_required",
    );
  });

  it("answers an expired token identically whether or not a sweep reached it first", () => {
    // The determinism this pins is the whole point of sweeping inside
    // consumeToken. Expiry would be reported two ways for one situation: an
    // expired entry still in the map came back `confirmation_expired`, the same
    // entry after an unrelated tool's issueToken had swept it came back
    // `dry_run_required`. Whether an agent saw one or the other depended on
    // traffic from tools it had nothing to do with — and this codebase tells
    // agents to branch on `code`.
    const unswept = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    const swept = issueToken("place_order", {}, LIVE_ARGS, BOUND_TARGETS);
    jest.advanceTimersByTime(61_000);

    // `unswept` is presented with no intervening traffic at all.
    const a = refusalOf(() =>
      consumeToken(unswept.token, "place_order", ARGS, BOUND_TARGETS.submit),
    );
    // `swept` is presented after an unrelated dry-run has swept the store.
    issueToken(
      "cancel_order",
      {},
      { account_number: "5WX00000" },
      BOUND_TARGETS,
    );
    const b = refusalOf(() =>
      consumeToken(swept.token, "place_order", LIVE_ARGS, BOUND_TARGETS.submit),
    );

    expect(a.code).toBe(b.code);
    expect(a.code).toBe("dry_run_required");
    expect(a.retryable).toBe(false);
    // The wording agrees too, and says only what is true of an expired token.
    expect(a.message).toBe(b.message);
    expect(a.message).toBe(
      "No usable confirmation token for this call: this one expired before it was used, so nothing was submitted with it.",
    );
    // The TTL has to survive the merge, or an agent that just obtained a token
    // has no way to learn why it is already gone.
    expect(a.hint).toMatch(/60 seconds/);
  });

  it("issuing a token sweeps the expired ones and keeps the live ones", () => {
    // The store is in-memory and unbounded, and a dry-run that is never
    // followed by a submit leaves an entry behind. `issueToken` sweeps expired
    // entries for exactly that reason, and a token that is never consumed is
    // never swept by anything else — so with the sweep neutered a long stdio
    // session grows one token per abandoned dry-run, forever.
    //
    // The count is the observable. It would be the refusal code — a swept
    // token said `dry_run_required`, an expired-but-present one said
    // `confirmation_expired` — but those two now agree by design, so eviction
    // needs a window of its own or nothing in the suite notices it stopping.
    const stale = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    jest.advanceTimersByTime(61_000);

    const live = issueToken("place_order", {}, LIVE_ARGS, BOUND_TARGETS);
    expect(_tokenCountForTest()).toBe(1);

    // A second issuance so the sweep runs with `live` already in the map: a
    // collector that took the predicate the wrong way round would drop the
    // in-flight confirmation instead of the abandoned one.
    issueToken(
      "cancel_order",
      {},
      { account_number: "5WX00000" },
      BOUND_TARGETS,
    );
    expect(_tokenCountForTest()).toBe(2);

    expectToolErrorCode(
      () =>
        consumeToken(stale.token, "place_order", ARGS, BOUND_TARGETS.submit),
      "dry_run_required",
    );
    expect(
      consumeToken(live.token, "place_order", LIVE_ARGS, BOUND_TARGETS.submit)
        .action,
    ).toBe("place_order");
  });
});

// ---------------------------------------------------------------------------
// The TTL measures ELAPSED time, not the difference between two readings of a
// settable clock.
//
// The limiter next door was moved off `Date.now()` because one backward step froze
// refill for the duration of the step — fail-CLOSED and loud. This one is fail-OPEN
// and silent: timed off the wall clock, a backward step of N ms gives every
// outstanding token an effective life of 60s + N, and the entry's stored
// `dryRunResult` is not inert — the dispatcher hands it to runSanityChecks, so the
// notional cap and the dry-run verdict are evaluated against a projection made an
// arbitrary time ago. The 60 seconds IS the recency guarantee the handshake rests on.
//
// The other way a clock fails to measure elapsed time is by not moving when real time
// does — CLOCK_MONOTONIC does not advance across a suspend — and that direction is
// fail-OPEN too. So the TTL is the AND of both clocks, and this block exercises both
// halves.
//
// `jest.setSystemTime` moves the wall clock and deliberately NOT the monotonic one,
// which is what makes both halves expressible: a backward step grants no elapsed
// time, and a forward step is exactly the shape a resumed suspend leaves behind.
// ---------------------------------------------------------------------------

describe("token TTL vs. a clock step", () => {
  const START = Date.UTC(2026, 2, 14, 15, 0, 0);
  /** The documented TTL, so the boundary cases below read as one bound. */
  const TTL_MS = 60_000;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(START));
    _resetTokensForTest();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("expires a token 60s of REAL time after issue even when the wall clock steps back an hour", () => {
    const issued = issueToken(
      "place_order",
      { stale: true },
      ARGS,
      BOUND_TARGETS,
    );

    // The step lands immediately after the dry-run, so wall-clock arithmetic
    // reports a NEGATIVE elapsed time for the rest of the token's life and can
    // never expire it.
    jest.setSystemTime(new Date(START - 60 * 60_000));
    jest.advanceTimersByTime(61_000);

    // 61 real seconds have passed; `Date.now()` says -3,539,000ms.
    expect(Date.now()).toBeLessThan(START);
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit),
      "dry_run_required",
    );
  });

  it("still honours the full 60s window after a backward step — the step neither grants nor removes time", () => {
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);

    jest.setSystemTime(new Date(START - 60 * 60_000));
    jest.advanceTimersByTime(59_000);

    expect(
      consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit)
        .action,
    ).toBe("place_order");
  });

  it("does not expire a token when the wall clock moves forward inside the window", () => {
    // The AND below must not be so eager that ordinary clock drift or a small
    // NTP correction throws away a confirmation the agent obtained a moment
    // ago. Thirty seconds of wall movement inside a sixty-second TTL is not
    // evidence of anything, and neither clock has reached its deadline.
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);

    jest.setSystemTime(new Date(START + 30_000));

    expect(
      consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit)
        .action,
    ).toBe("place_order");
  });

  it("expires a token when the wall clock has moved a TTL that the monotonic clock did not count", () => {
    // System suspend, and why the TTL is an AND of both clocks rather than the monotonic
    // reading alone.
    //
    // `performance.now()` measures elapsed time on a scale nothing can SET — what a
    // backward step needed — but on Linux it derives from CLOCK_MONOTONIC, which does not
    // advance while the machine is suspended. This repo ships a Dockerfile and a stdio
    // server lives on a laptop, so "the process was frozen for eight hours" is an
    // ordinary Tuesday: a token issued a second before the lid closed still believes it
    // is milliseconds old on resume, and the stored dry-run is handed to runSanityChecks
    // as fresh.
    //
    // A forward move on the wall clock and real time the monotonic clock skipped are
    // INDISTINGUISHABLE from inside the process, so this also fixes which way that
    // ambiguity resolves: expired. Being wrong that way costs one repeated dry-run; the
    // other gates a live order on an hours-old projection.
    const issued = issueToken(
      "place_order",
      { stale: true },
      ARGS,
      BOUND_TARGETS,
    );

    jest.setSystemTime(new Date(START + 8 * 60 * 60_000));

    // Not one millisecond of monotonic time has passed: the token would still
    // read as brand new on the clock round two moved it to.
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit),
      "dry_run_required",
    );
  });

  // -------------------------------------------------------------------------
  // WHERE the wall deadline sits.
  //
  // The two tests above pin that a wall step inside the window is tolerated and a step
  // of hours is not, which leaves the boundary between them unpinned — and the boundary
  // is the part an edit can move without failing anything. Anchoring the wall deadline
  // at `now + TTL` on each consume, or deriving it from the monotonic clock's remaining
  // life, passes both and quietly hands the AND back to the single clock it supplements.
  //
  // So this fixes the anchor: the wall deadline is TTL milliseconds after the moment of
  // ISSUE and does not move afterwards. The token is deliberately aged a second first,
  // so a deadline derived from "remaining monotonic life" would land 1,000ms away and be
  // caught.
  //
  // Both sides are asserted because only the pair catches an off-by-one, and the
  // inclusive side is the one that costs an agent a confirmation it legitimately
  // obtained.
  // -------------------------------------------------------------------------
  it.each([
    ["well inside the window is accepted", 30_000, "accepted"],
    [
      "at exactly the TTL is accepted, because the bound is inclusive",
      TTL_MS,
      "accepted",
    ],
    ["one millisecond past the TTL is expired", TTL_MS + 1, "expired"],
    ["hours past the TTL is expired", 8 * 60 * 60_000, "expired"],
  ] as const)("a wall clock sitting %s", (_label, wallOffset, outcome) => {
    const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);

    // One second of REAL time, on both clocks: the token is now demonstrably
    // alive and demonstrably not brand new.
    jest.advanceTimersByTime(1_000);

    // Wall only from here. The monotonic clock stays a second old, so every
    // case below turns entirely on the wall deadline.
    jest.setSystemTime(new Date(START + wallOffset));

    if (outcome === "accepted") {
      expect(
        consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit)
          .action,
      ).toBe("place_order");
    } else {
      expectToolErrorCode(
        () =>
          consumeToken(issued.token, "place_order", ARGS, BOUND_TARGETS.submit),
        "dry_run_required",
      );
    }
  });

  it("evicts a token the monotonic clock alone would have kept alive", () => {
    // The sweep has to agree with the consume check, or the store retains
    // entries that can never be spent — the mirror of the backward-step
    // eviction test below.
    issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    jest.setSystemTime(new Date(START + 8 * 60 * 60_000));

    issueToken("place_order", {}, LIVE_ARGS, BOUND_TARGETS);
    expect(_tokenCountForTest()).toBe(1);
  });

  it("evicts a token that a backward wall-clock step would have kept alive", () => {
    // The sweep runs on the same scale, so the store cannot be stopped from
    // draining by moving the wall clock either.
    issueToken("place_order", {}, ARGS, BOUND_TARGETS);
    jest.setSystemTime(new Date(START - 60 * 60_000));
    jest.advanceTimersByTime(61_000);

    issueToken("place_order", {}, LIVE_ARGS, BOUND_TARGETS);
    expect(_tokenCountForTest()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// THE TARGET BINDING.
//
// The gate's guarantee is "the broker pre-flighted THIS request", and a request is a
// (method, URI, body) triple. The args hash covers the body and cannot cover the URI,
// because the URI is a function of the arguments AFTER the URL layer normalises them
// — so an identifier byte-identical on both legs can still dial two endpoints.
//
// This module holds no route table and parses no URLs: it compares opaque
// already-normalised pairs the api-client renders, and asserts the one structural
// relation the API arranges every gated route by.
// ---------------------------------------------------------------------------

describe("the request-target binding", () => {
  const SUBMIT = { method: "PUT", path: "/accounts/A/orders/9999" };
  const PREFLIGHT = {
    method: "POST",
    path: "/accounts/A/orders/9999/dry-run",
  };

  it("mints when the pre-flight is the pre-flight of the submit", () => {
    const issued = issueToken("replace_order", { ok: true }, ARGS, {
      dryRun: PREFLIGHT,
      submit: SUBMIT,
    });
    expect(
      consumeToken(issued.token, "replace_order", ARGS, SUBMIT).dryRunResult,
    ).toEqual({ ok: true });
  });

  it("refuses to mint when the two legs name different endpoints", () => {
    // The PoC, at the level this module can see it: `order_id` of `.` collapses
    // the pre-flight to the PLACE-order endpoint and the submit to the orders
    // collection. Neither leg is malformed; they simply do not pair.
    const refusal = refusalOf(() =>
      issueToken("replace_order", {}, ARGS, {
        dryRun: { method: "POST", path: "/accounts/A/orders/dry-run" },
        submit: { method: "PUT", path: "/accounts/A/orders/" },
      }),
    );
    expect(refusal.code).toBe("validation");
    expect(refusal.retryable).toBe(false);
    // And nothing was stored, so no token exists to be presented later.
    expect(_tokenCountForTest()).toBe(0);
  });

  it("refuses to mint when the pre-flight uses the wrong verb", () => {
    expectToolErrorCode(
      () =>
        issueToken("replace_order", {}, ARGS, {
          dryRun: { method: "PUT", path: "/accounts/A/orders/9999/dry-run" },
          submit: SUBMIT,
        }),
      "validation",
    );
  });

  it("refuses a submit to a path the token did not authorise", () => {
    const issued = issueToken("replace_order", {}, ARGS, {
      dryRun: PREFLIGHT,
      submit: SUBMIT,
    });
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "replace_order", ARGS, {
          method: "PUT",
          path: "/accounts/A/orders/1111",
        }),
      "confirmation_expired",
    );
  });

  it("refuses a submit by a verb the token did not authorise", () => {
    const issued = issueToken("replace_order", {}, ARGS, {
      dryRun: PREFLIGHT,
      submit: SUBMIT,
    });
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "replace_order", ARGS, {
          method: "PATCH",
          path: SUBMIT.path,
        }),
      "confirmation_expired",
    );
  });

  it("burns the token on a target mismatch, so it cannot be retried", () => {
    const issued = issueToken("replace_order", {}, ARGS, {
      dryRun: PREFLIGHT,
      submit: SUBMIT,
    });
    expectToolErrorCode(
      () =>
        consumeToken(issued.token, "replace_order", ARGS, {
          method: "PUT",
          path: "/accounts/A/orders/1111",
        }),
      "confirmation_expired",
    );
    expectToolErrorCode(
      () => consumeToken(issued.token, "replace_order", ARGS, SUBMIT),
      "dry_run_required",
    );
  });

  it("compares the verb case-insensitively, so one spelling cannot refuse itself", () => {
    const issued = issueToken("replace_order", {}, ARGS, {
      dryRun: { method: "post", path: PREFLIGHT.path },
      submit: SUBMIT,
    });
    expect(
      consumeToken(issued.token, "replace_order", ARGS, {
        method: "put",
        path: SUBMIT.path,
      }).action,
    ).toBe("replace_order");
  });
});

// ---------------------------------------------------------------------------
// What a refusal says about a token that is no longer live.
//
// A token that a submit already used is the one case where a new dry-run and
// submit can duplicate an order: the caller may have lost the first response.
// That refusal must send the caller to its live orders first. The others must
// say only what the store knows, and none of them may claim more.
// ---------------------------------------------------------------------------

describe("the refusal for a token that is no longer live", () => {
  const prose = (e: ToolError) => `${e.message} ${e.hint ?? ""}`;
  const refusedAgain = (token: unknown, action = "place_order") =>
    refusalOf(() =>
      consumeToken(token as string, action, ARGS, BOUND_TARGETS.submit),
    );
  const spentBySubmit = (action = "place_order") => {
    const issued = issueToken(action, {}, ARGS, BOUND_TARGETS);
    consumeToken(issued.token, action, ARGS, BOUND_TARGETS.submit);
    return issued.token;
  };

  /** Every tool a refusal names, so none of them can be made up. */
  const namedTools = (e: ToolError) => [
    ...new Set(prose(e).match(/\btastytrade_[a-z_]+/g) ?? []),
  ];

  it("says a used token's order may already be placed, and to read live orders before any dry-run", () => {
    const refusal = refusedAgain(spentBySubmit());
    const hint = refusal.hint ?? "";

    expect(refusal.code).toBe("dry_run_required");
    expect(refusal.retryable).toBe(false);
    expect(refusal.message).toContain(
      "an earlier tastytrade_place_order call already used this one",
    );
    expect(refusal.message).toContain("the order may already have been placed");
    expect(refusal.message).toContain("Do not dry-run again yet.");
    expect(hint).toMatch(
      /^First read tastytrade_get_live_orders for account 5WX34382 and look for the order, by the external_identifier you sent if you sent one\./,
    );
    expect(hint).toContain("read again a little later");
    expect(hint).toContain("not an idempotency key");
    expect(hint.indexOf("tastytrade_get_live_orders")).toBeLessThan(
      hint.indexOf("tastytrade_dry_run_order"),
    );
    expect(hint).toMatch(
      /Only if it did nothing, call tastytrade_dry_run_order /,
    );
    // None of the other cases' claims, each of which would be false here.
    expect(prose(refusal)).not.toMatch(
      /never issued|expired|nothing was submitted|none was passed|no record/,
    );
  });

  it.each([
    [
      "place_order",
      "tastytrade_get_live_orders",
      "the order may already have been placed",
    ],
    [
      "place_complex_order",
      "tastytrade_get_live_complex_orders",
      "the order may already have been placed",
    ],
    [
      "replace_order",
      "tastytrade_get_live_orders",
      "the change may already have been made",
    ],
    [
      "edit_order",
      "tastytrade_get_live_orders",
      "the change may already have been made",
    ],
    [
      "edit_complex_order",
      "tastytrade_get_live_complex_orders",
      "the change may already have been made",
    ],
  ])(
    "a used %s token sends the caller to %s first",
    (action, liveRead, mayHave) => {
      const refusal = refusedAgain(spentBySubmit(action), action);
      const hint = refusal.hint ?? "";
      expect(refusal.message).toContain(
        `tastytrade_${action} call already used`,
      );
      expect(refusal.message).toContain(mayHave);
      expect(hint.startsWith(`First read ${liveRead} `)).toBe(true);
      expect(hint).toContain(
        "Only if it did nothing, call tastytrade_dry_run_",
      );
      // Only place_order can have sent an identifier.
      expect(/external_identifier/.test(hint)).toBe(action === "place_order");
      expect(namedTools(refusal).filter((t) => !TOOL_METADATA[t])).toEqual([]);
    },
  );

  it("names the call that used the token, and the dry-run of the call now being made", () => {
    const refusal = refusedAgain(spentBySubmit("place_order"), "replace_order");
    expect(refusal.message).toContain(
      "an earlier tastytrade_place_order call already used this one",
    );
    expect(refusal.message).toContain("the order may already have been placed");
    expect(refusal.hint).toContain("call tastytrade_dry_run_replace_order ");
  });

  it.each([
    [
      "changed args",
      (t: string) =>
        consumeToken(t, "place_order", LIVE_ARGS, BOUND_TARGETS.submit),
      "place_order",
    ],
    [
      "the wrong action",
      (t: string) => consumeToken(t, "edit_order", ARGS, BOUND_TARGETS.submit),
      "edit_order",
    ],
    [
      "the wrong target",
      (t: string) =>
        consumeToken(t, "place_order", ARGS, { method: "PUT", path: "/x" }),
      "place_order",
    ],
  ])(
    "says nothing was sent with a token a call with %s burned",
    (_label, burn, burnedBy) => {
      const issued = issueToken("place_order", {}, ARGS, BOUND_TARGETS);
      refusalOf(() => burn(issued.token));
      const refusal = refusedAgain(issued.token);
      expect(refusal.code).toBe("dry_run_required");
      expect(refusal.message).toContain(
        `an earlier tastytrade_${burnedBy} call presented this one and was refused before anything was sent, so nothing was submitted with it.`,
      );
      expect(prose(refusal)).not.toMatch(/may already have been|live orders/);
      expect(refusal.hint).toMatch(/^Call tastytrade_dry_run_order /);
    },
  );

  it("says a token no call presented was not sent", () => {
    for (const omitted of [undefined, null, ""]) {
      const refusal = refusedAgain(omitted);
      expect(refusal.message).toBe(
        "No usable confirmation token for this call: none was passed.",
      );
      expect(refusal.hint).toMatch(/^Call tastytrade_dry_run_order /);
    }
  });

  it("says it has no record of an unknown token, and to check live orders if it was used before", () => {
    const refusal = refusedAgain("not-a-token-this-server-issued");
    const hint = refusal.hint ?? "";
    expect(refusal.message).toContain("this server has no record of it");
    expect(refusal.message).toContain("forgotten when the server restarts");
    expect(hint).toMatch(
      /^If you already submitted with this token, the order may already have been placed: read tastytrade_get_live_orders first for the account you used it on, which may not be the account this call names, and look for the order/,
    );
    expect(prose(refusal)).not.toContain("this account");
    expect(hint.indexOf("tastytrade_get_live_orders")).toBeLessThan(
      hint.indexOf("tastytrade_dry_run_order"),
    );
    expect(prose(refusal)).not.toMatch(/already used|expired before/);
  });

  it("forgets a used token after 24 hours, and then says it has no record", () => {
    jest.useFakeTimers();
    try {
      const token = spentBySubmit();
      jest.advanceTimersByTime(24 * 60 * 60_000);
      expect(refusedAgain(token).message).toContain("already used this one");
      jest.advanceTimersByTime(1);
      expect(refusedAgain(token).message).toContain("no record of it");
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps at most RETIRED_MAX records, dropping the oldest first", () => {
    const first = spentBySubmit();
    let last = first;
    for (let i = 0; i < RETIRED_MAX; i++) last = spentBySubmit();
    expect(_retiredCountForTest()).toBe(RETIRED_MAX);
    expect(refusedAgain(first).message).toContain("no record of it");
    expect(refusedAgain(last).message).toContain("already used this one");
  });

  const REFUSED =
    "an earlier tastytrade_place_order call presented this one and was refused before anything was sent, so nothing was submitted with it.";

  it("markTokenUnsent turns a used token into a refused one, without adding a record", () => {
    const token = spentBySubmit();
    const before = _retiredCountForTest();
    markTokenUnsent(token);
    expect(_retiredCountForTest()).toBe(before);
    const refusal = refusedAgain(token);
    expect(refusal.code).toBe("dry_run_required");
    expect(refusal.message).toContain(REFUSED);
    expect(refusal.message).not.toContain("may already have been placed");
  });

  it("markTokenUnsent leaves refused, expired, unknown and non-string tokens alone", () => {
    jest.useFakeTimers();
    try {
      const used = spentBySubmit();
      const refused = issueToken("place_order", {}, ARGS, BOUND_TARGETS).token;
      refusalOf(() =>
        consumeToken(refused, "edit_order", ARGS, BOUND_TARGETS.submit),
      );
      const expired = issueToken("place_order", {}, ARGS, BOUND_TARGETS).token;
      jest.advanceTimersByTime(60_001);
      const tokens = [refused, expired, "never-issued", used];
      const messages = () => tokens.map((t) => refusedAgain(t).message);
      const was = messages();
      const before = _retiredCountForTest();
      for (const t of [...tokens.slice(0, 3), undefined, null, 1, [used]]) {
        markTokenUnsent(t);
      }
      expect(messages()).toEqual(was);
      expect(was[0]).toContain("tastytrade_edit_order call presented this one");
      expect(was[1]).toContain("expired before it was used");
      expect(was[2]).toContain("no record of it");
      expect(was[3]).toContain("already used this one");
      expect(_retiredCountForTest()).toBe(before);
    } finally {
      jest.useRealTimers();
    }
  });

  it("markTokenUnsent keeps the time the token was retired, so it is forgotten on schedule", () => {
    jest.useFakeTimers();
    try {
      const token = spentBySubmit();
      jest.advanceTimersByTime(12 * 60 * 60_000);
      markTokenUnsent(token);
      jest.advanceTimersByTime(12 * 60 * 60_000);
      expect(refusedAgain(token).message).toContain(REFUSED);
      jest.advanceTimersByTime(1);
      expect(refusedAgain(token).message).toContain("no record of it");
    } finally {
      jest.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Which account a refusal sends the caller to.
//
// A token is bound to the account of the args it was issued for, and a later
// call presenting it may name another. The earlier call's order, if any, is on
// the token's account, so that is the one a used token's refusal must name. An
// agent told to read "this account" reads the wrong one, finds nothing, and can
// dry-run and place the order a second time.
// ---------------------------------------------------------------------------

describe("the account a refusal names for a token that is no longer live", () => {
  const A = ARGS.account_number;
  const B = LIVE_ARGS.account_number;
  const ON_B = { ...ARGS, account_number: B };
  const prose = (e: ToolError) => `${e.message} ${e.hint ?? ""}`;
  const presentedOn = (token: string, args: unknown, action = "place_order") =>
    refusalOf(() => consumeToken(token, action, args, BOUND_TARGETS.submit));
  const spentOn = (args: unknown, action = "place_order") => {
    const issued = issueToken(action, {}, args, BOUND_TARGETS);
    consumeToken(issued.token, action, args, BOUND_TARGETS.submit);
    return issued.token;
  };

  it("names the account a used token was spent on, when a call on another account presents it", () => {
    const refusal = presentedOn(spentOn(ARGS), ON_B);
    const hint = refusal.hint ?? "";
    expect(refusal.code).toBe("dry_run_required");
    expect(refusal.retryable).toBe(false);
    expect(refusal.message).toContain(
      `an earlier tastytrade_place_order call already used this one, on account ${A}. ` +
        `This call names a different account, ${B}. That call passed the token check`,
    );
    expect(refusal.message).toContain("Do not dry-run again yet.");
    expect(
      hint.startsWith(
        `First read tastytrade_get_live_orders for account ${A}, not ${B}, and look for the order`,
      ),
    ).toBe(true);
    expect(hint).not.toContain(`for account ${B}`);
    expect(prose(refusal)).not.toContain("this account");
  });

  it("names the same account, with no contrast, when a call on that account presents it", () => {
    const refusal = presentedOn(spentOn(ARGS), ARGS);
    expect(refusal.message).toContain(
      `already used this one, on account ${A}. That call passed`,
    );
    expect(
      (refusal.hint ?? "").startsWith(
        `First read tastytrade_get_live_orders for account ${A} and `,
      ),
    ).toBe(true);
    expect(prose(refusal)).not.toMatch(/different account|, not /);
  });

  it("names the spent-on account with no contrast when the presenting call names none", () => {
    const refusal = presentedOn(spentOn(ARGS), { body: ARGS.body });
    expect(refusal.message).toContain(`on account ${A}. That call passed`);
    expect(
      (refusal.hint ?? "").startsWith(
        `First read tastytrade_get_live_orders for account ${A} and `,
      ),
    ).toBe(true);
  });

  it.each([
    ["place_complex_order", "tastytrade_get_live_complex_orders"],
    ["replace_order", "tastytrade_get_live_orders"],
    ["edit_order", "tastytrade_get_live_orders"],
    ["edit_complex_order", "tastytrade_get_live_complex_orders"],
  ])(
    "names the spent-on account for a used %s token presented on another account",
    (action, liveRead) => {
      const refusal = presentedOn(spentOn(ARGS, action), ON_B, action);
      expect(refusal.message).toContain(
        `tastytrade_${action} call already used this one, on account ${A}. ` +
          `This call names a different account, ${B}.`,
      );
      expect(
        (refusal.hint ?? "").startsWith(
          `First read ${liveRead} for account ${A}, not ${B}, and `,
        ),
      ).toBe(true);
    },
  );

  it("names the earlier call's account and action when another account presents it for another action", () => {
    const refusal = presentedOn(spentOn(ARGS), ON_B, "replace_order");
    expect(refusal.message).toContain(
      `an earlier tastytrade_place_order call already used this one, on account ${A}.`,
    );
    expect(refusal.hint).toContain(`for account ${A}, not ${B},`);
    expect(refusal.hint).toContain("call tastytrade_dry_run_replace_order ");
  });

  it("says 'the account that call used' when the token's args named no account it keeps", () => {
    const unkept: unknown[] = [
      { body: ARGS.body },
      { ...ARGS, account_number: 42 },
      { ...ARGS, account_number: "" },
      { ...ARGS, account_number: "5".repeat(65) },
    ];
    for (const args of unkept) {
      const refusal = presentedOn(spentOn(args), ON_B);
      expect(refusal.message).toContain(
        "already used this one. That call passed",
      );
      expect(
        (refusal.hint ?? "").startsWith(
          "First read tastytrade_get_live_orders for the account that call used and ",
        ),
      ).toBe(true);
      expect(prose(refusal)).not.toContain(B);
    }
    // The bound from the other side: 64 characters is kept and named.
    const longest = "5".repeat(64);
    expect(
      presentedOn(spentOn({ ...ARGS, account_number: longest }), ON_B).message,
    ).toContain(`on account ${longest}. This call names a different account`);
  });

  it("names no account for a token nothing was sent with, whichever account presents it", () => {
    jest.useFakeTimers();
    try {
      const burnedBy = (burn: (t: string) => unknown) => {
        const t = issueToken("place_order", {}, ARGS, BOUND_TARGETS).token;
        refusalOf(() => burn(t));
        return t;
      };
      const refused = [
        burnedBy((t) =>
          consumeToken(t, "place_order", LIVE_ARGS, BOUND_TARGETS.submit),
        ),
        burnedBy((t) =>
          consumeToken(t, "edit_order", ARGS, BOUND_TARGETS.submit),
        ),
        burnedBy((t) =>
          consumeToken(t, "place_order", ARGS, { method: "PUT", path: "/x" }),
        ),
      ];
      const unsent = spentOn(ARGS);
      markTokenUnsent(unsent);
      const expired = issueToken("place_order", {}, ARGS, BOUND_TARGETS).token;
      jest.advanceTimersByTime(60_001);

      for (const token of [...refused, unsent, expired]) {
        for (const args of [ARGS, ON_B]) {
          const refusal = presentedOn(token, args);
          expect(refusal.code).toBe("dry_run_required");
          expect(refusal.message).toMatch(/nothing was submitted with it\.$/);
          expect(prose(refusal)).not.toMatch(
            /5WX|live_orders|this account|may already have been/,
          );
        }
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("says 'the account you used it on' for an unknown token, whichever account presents it", () => {
    for (const args of [ARGS, ON_B]) {
      const refusal = presentedOn("never-issued", args);
      expect(refusal.hint).toContain(
        "read tastytrade_get_live_orders first for the account you used it on, which may not be the account this call names,",
      );
      expect(prose(refusal)).not.toMatch(/5WX|this account/);
    }
  });
});
