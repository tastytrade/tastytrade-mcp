/**
 * Dry-run-first confirmation token flow.
 *
 * Destructive order tools require a `confirmation_token` issued by the matching
 * dry-run tool. Tokens have a 60-second TTL and are bound to the action name, a
 * sha256 of the dry-run args, and a sha256 of the REQUEST TARGET the submit will
 * dial.
 *
 * The target is a SEPARATE binding because the guarantee is "the broker
 * pre-flighted THIS request", and a request is a (method, URI, body) triple. The
 * args hash covers the body, not the URI — and the URI is a function of the
 * arguments only AFTER the URL layer normalises them. An `order_id` of `.` is
 * byte-identical on both legs, so the args hash matches, while
 * `/accounts/A/orders/./dry-run` collapses to the PLACE-order pre-flight and
 * `/accounts/A/orders/.` to the collection: one endpoint pre-flighted, another
 * submitted to, on a hash that agreed.
 *
 * Two checks close it. AT MINT, the pre-flight target must be the declared
 * pre-flight OF the submit target — that is what catches two legs normalising
 * apart, because it compares them to each other. AT CONSUME, this submit's target
 * must equal the recorded one; implied today by the args hash, asserted anyway
 * and REQUIRED, so a future gated tool whose path draws on an unhashed argument
 * is a type error rather than a silent hole.
 *
 * This module parses no URLs and holds no route table. It compares opaque
 * already-normalised strings from the api-client and asserts one structural
 * relation: a pre-flight is its submit's path with `/dry-run` appended, by POST.
 *
 * The TTL is measured on BOTH clocks and expires on whichever fires first — see
 * `expiresAtMono` / `expiresAtWall`. State is in-memory only, which is correct
 * for one process per stdio session; a shared store is deliberately not used.
 */

import { createHash, randomUUID } from "node:crypto";
import { boundedText } from "./bounded-text.js";
import { monotonicNow } from "./clock.js";
import { toolError } from "./errors.js";

const TTL_MS = 60_000;

/**
 * An already-normalised request target, as an opaque pair.
 *
 * Declared here rather than imported from the api-client so the dependency runs
 * one way only (the safety layer is imported BY the client, never the reverse)
 * and so this module gains no route knowledge. Structurally compatible with the
 * client's `RequestTarget` by design.
 */
export interface AuthorisedTarget {
  method: string;
  path: string;
}

/** The two legs of one authorisation, as the api-client rendered them. */
export interface Authorisation {
  /** The pre-flight this dry-run dialled. */
  dryRun: AuthorisedTarget;
  /** The submit this token authorises. */
  submit: AuthorisedTarget;
}

/**
 * The suffix a pre-flight endpoint adds to the endpoint it pre-flights.
 *
 * Every gated route in the tastytrade API is arranged this way — POST to the
 * submit path with `/dry-run` appended — so one relation covers all five
 * actions and no table is needed here. Stated as a comparison against INTENT
 * rather than as a list of endpoints: any value, encoding, or future route
 * whose two legs stop satisfying it is refused, including one nobody has
 * thought of yet.
 */
const DRY_RUN_SUFFIX = "/dry-run";

export interface ConfirmationToken {
  token: string;
  action: string;
  dryRunResult: unknown;
  /**
   * Deadline on the safety layer's MONOTONIC scale (src/safety/clock.ts) — not
   * a wall-clock epoch, so never render it as a date.
   *
   * The 60 seconds is the recency guarantee the whole handshake rests on: the
   * stored `dryRunResult` is what `runSanityChecks` measures the notional cap
   * and the dry-run verdict against, so "this projection is under a minute old"
   * has to be a statement about elapsed time. Timed off `Date.now()` alone it
   * was a statement about two readings of a settable clock instead: one
   * backward step of N ms extended every live token to 60s + N and nothing
   * reported it. This reading is what a settable clock cannot move.
   */
  expiresAtMono: number;
  /**
   * The same deadline on the wall clock, and the token is live only while NEITHER
   * deadline has passed.
   *
   * The monotonic reading closes the way a clock lies by being SET; this one closes
   * the way it lies by not MOVING. On Linux `performance.now()` derives from
   * CLOCK_MONOTONIC, which does not advance while the host is suspended — and a
   * stdio server on a laptop frozen for hours between dry-run and submit is
   * ordinary. On the monotonic reading alone that token is milliseconds old on
   * wake, and an hours-stale projection reaches runSanityChecks as fresh.
   *
   * AND is the safe direction because from inside the process the two failures are
   * indistinguishable: a wall clock that jumped forward and real time the monotonic
   * clock skipped look alike. Resolving that as "expired" costs one repeated
   * dry-run; resolving it as "live" gates a real order on an arbitrarily old
   * projection and reports nothing. `cachedAccessToken` in src/oauth-client.ts is
   * the same decision, not a second one.
   */
  expiresAtWall: number;
  argsHash: string;
  /** sha256 of the normalised (method, path) this token authorises. */
  targetHash: string;
  /**
   * The account the token is bound to, from the `account_number` of the args it
   * was issued for (see {@link accountOf}). Kept when the token is retired, so a
   * later call presenting it on another account is sent to the right one.
   */
  account: string | undefined;
}

const tokens = new Map<string, ConfirmationToken>();

/**
 * Why a token stopped being usable, kept so that a later call presenting it is
 * told what this store knows. "used" means a submit passed the token check and
 * may have sent its request, which is the one case where a new dry-run and
 * submit can duplicate an order.
 */
type RetiredReason = "used" | "refused" | "expired";

interface RetiredToken {
  reason: RetiredReason;
  /** The action of the call that used or was refused the token. */
  action: string;
  /**
   * The account the token was bound to. For a used token this is the account
   * the earlier call sent its request to, which a later call presenting the
   * token need not name: an agent told to check "this account" would read the
   * wrong one, find nothing, and could place the order a second time.
   */
  account: string | undefined;
  retiredAtMono: number;
}

/**
 * How long, and how many, retired tokens are remembered. In memory only, like
 * the live store, so a restart forgets them; the refusal for an unknown token
 * says so.
 */
const RETIRED_TTL_MS = 24 * 60 * 60_000;
export const RETIRED_MAX = 10_000;

const retired = new Map<string, RetiredToken>();

/**
 * Longest account number kept with a token. The same bound the account gate
 * puts on an account number it echoes; a real one is far shorter. A longer
 * value is not kept, so the retired store's size per entry stays fixed, and a
 * refusal for that token names no account rather than a clipped one.
 */
const MAX_KEPT_ACCOUNT_CHARS = 64;

/**
 * The account an args bag names, or undefined when it names none this module
 * can keep.
 *
 * Every gated tool binds its token to args carrying `account_number`, the name
 * the account gate in src/safety/account-scope.ts checks, and that gate has
 * already held it to a string the credential holds by the time a token is
 * issued or consumed. Read here rather than passed separately because the args
 * ARE the binding: a token consumed with args whose hash matches was consumed
 * on the account it was issued for.
 */
function accountOf(args: unknown): string | undefined {
  if (args === null || typeof args !== "object") return undefined;
  const value = (args as { account_number?: unknown }).account_number;
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_KEPT_ACCOUNT_CHARS
    ? value
    : undefined;
}

function retire(
  token: string,
  reason: RetiredReason,
  action: string,
  account: string | undefined,
  nowMono: number,
): void {
  retired.set(token, { reason, action, account, retiredAtMono: nowMono });
  while (retired.size > RETIRED_MAX) {
    const oldest = retired.keys().next().value;
    if (oldest === undefined) break;
    retired.delete(oldest);
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Stable JSON stringify — sorts object keys recursively so logically equal
 * args produce identical hashes even if the agent reorders fields between
 * dry-run and live submit.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(value, function replacer(_k, v) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

/**
 * Has either clock reached this entry's deadline?
 *
 * Expiry is the OR of the two deadlines because liveness is the AND of the two
 * windows. Both comparisons are strict, so the final millisecond of the TTL is
 * still valid on each scale — pinned from both sides in
 * test/e2e/confirmation.test.ts ("still accepts a token at exactly 60s" and
 * "refuses a token one millisecond past the TTL"), because an off-by-one here
 * kills confirmations an agent obtained legitimately.
 */
function isExpired(
  entry: ConfirmationToken,
  nowMono: number,
  nowWall: number,
): boolean {
  return entry.expiresAtMono < nowMono || entry.expiresAtWall < nowWall;
}

/**
 * Drop every entry whose TTL has passed.
 *
 * Called from both ends of the flow, for two different reasons. `issueToken`
 * sweeps so a dry-run that is never submitted cannot grow the store forever;
 * `consumeToken` sweeps so an expired token is reliably ABSENT by the time it
 * is looked up, which is what makes its refusal code deterministic — see the
 * long note there.
 */
function sweep(nowMono: number, nowWall: number) {
  for (const [k, v] of tokens) {
    if (isExpired(v, nowMono, nowWall)) {
      tokens.delete(k);
      retire(k, "expired", v.action, v.account, nowMono);
    }
  }
  // Oldest first, because entries are added in time order, so the first one
  // still inside its window ends the walk.
  for (const [k, v] of retired) {
    if (nowMono - v.retiredAtMono <= RETIRED_TTL_MS) break;
    retired.delete(k);
  }
}

/**
 * Issue a single-use confirmation token. The dry-run tool calls this *only*
 * when the dry-run itself returned no errors.
 */
export function issueToken(
  action: string,
  dryRunResult: unknown,
  args: unknown,
  authorisation: Authorisation,
): ConfirmationToken {
  assertPreflightAuthorises(authorisation);
  const nowMono = monotonicNow();
  const nowWall = Date.now();
  sweep(nowMono, nowWall);
  const entry: ConfirmationToken = {
    token: randomUUID(),
    action,
    dryRunResult,
    expiresAtMono: nowMono + TTL_MS,
    expiresAtWall: nowWall + TTL_MS,
    argsHash: sha256(canonicalize(args)),
    targetHash: targetHashOf(authorisation.submit),
    account: accountOf(args),
  };
  tokens.set(entry.token, entry);
  return entry;
}

/** One spelling of the target hash, so mint and consume cannot disagree. */
function targetHashOf(target: AuthorisedTarget): string {
  return sha256(
    canonicalize({ method: target.method.toUpperCase(), path: target.path }),
  );
}

/**
 * Refuse to mint unless the pre-flight that ran is the pre-flight OF the submit
 * being authorised.
 *
 * Raised at MINT and not at submit, deliberately: nothing should hold a token
 * that authorises an endpoint the broker never pre-flighted, and the dry-run is
 * the last moment at which no live write has been contemplated. The refusal is
 * `validation` because the fault is in the arguments — an identifier that
 * renders as path structure rather than as data — and no retry of the identical
 * call can fix it.
 */
function assertPreflightAuthorises(authorisation: Authorisation): void {
  const { dryRun, submit } = authorisation;
  const expected = `${submit.path}${DRY_RUN_SUFFIX}`;
  if (dryRun.method.toUpperCase() === "POST" && dryRun.path === expected)
    return;
  throw toolError({
    code: "validation",
    message:
      "The dry-run this token would be issued for does not pre-flight the request it would " +
      "authorise: the broker was asked about " +
      `${dryRun.method} ${dryRun.path} while the token would approve ` +
      `${submit.method} ${submit.path}. No token was issued and nothing was changed.`,
    retryable: false,
    hint:
      "This happens when an identifier renders as path STRUCTURE rather than as data — `.`, " +
      "`..` and an empty value all do, because the URL layer removes dot segments after " +
      "decoding. Pass the identifier exactly as the broker reported it and dry-run again.",
  });
}

/**
 * The dry-run tool that mints a token for `action`.
 *
 * Only the `place_` prefix is dropped, because every other gated action is
 * named after its own dry-run tool: `place_order` → `tastytrade_dry_run_order`
 * and `place_complex_order` → `tastytrade_dry_run_complex_order`, but
 * `replace_order` → `tastytrade_dry_run_replace_order`, `edit_order` →
 * `tastytrade_dry_run_edit_order`, `edit_complex_order` →
 * `tastytrade_dry_run_edit_complex_order`. Stripping the first word instead
 * (the earlier rule) named `tastytrade_dry_run_order` for all three of the
 * edit and replace actions — a tool that exists, mints a token bound to the
 * wrong action, and sends the agent straight back to this refusal.
 */
function dryRunToolFor(action: string): string {
  return `tastytrade_dry_run_${action.replace(/^place_/, "")}`;
}

/** The read that lists today's orders of the kind `action` submits. */
function liveReadFor(action: string): string {
  return action.includes("complex")
    ? "tastytrade_get_live_complex_orders"
    : "tastytrade_get_live_orders";
}

/** What an earlier `action` call may already have done. */
function mayHaveDone(action: string): string {
  return action.startsWith("place_")
    ? "the order may already have been placed"
    : "the change may already have been made";
}

/** What to look for in {@link liveReadFor} to tell whether it did. */
function lookFor(action: string): string {
  if (action === "place_order") {
    return "look for the order, by the external_identifier you sent if you sent one";
  }
  return action.startsWith("place_")
    ? "look for the order"
    : "check whether the order already shows the change";
}

/**
 * An account number as a refusal shows it: in full, as the account gate and
 * the account tools show it, with invisible and bidi codepoints stripped.
 */
function shownAccount(account: string): string {
  return boundedText(account, { maxChars: MAX_KEPT_ACCOUNT_CHARS });
}

/**
 * The refusal for a token with no live entry, worded from what the store knows.
 *
 * Only a "used" token, or one the store has no record of, can stand for a
 * submit that already went out, for example a repeat after the caller lost the
 * response. Those two say to read live orders before any new dry-run, because a
 * new token and submit would send the request a second time. Expired, refused
 * and omitted tokens say that nothing was sent with them, which is true.
 *
 * The live orders to read are those of the account the earlier call used, which
 * need not be `account`, the one this call names. A used token's record keeps
 * that account and the refusal names it, and says so when it differs. For a
 * token the store has no record of, it can only say "the account you used it
 * on".
 */
function noLiveTokenRefusal(
  presented: unknown,
  action: string,
  account: string | undefined,
) {
  const redo =
    `Call ${dryRunToolFor(action)} with the exact args you intend to submit, ` +
    "and pass the confirmation_token it returns. A token is single-use and lives 60 seconds.";
  const prefix = "No usable confirmation token for this call: ";
  if (presented === undefined || presented === null || presented === "") {
    return toolError({
      code: "dry_run_required",
      message: `${prefix}none was passed.`,
      retryable: false,
      hint: redo,
    });
  }
  const record =
    typeof presented === "string" ? retired.get(presented) : undefined;
  if (record?.reason === "used") {
    const usedOn =
      record.account === undefined ? undefined : shownAccount(record.account);
    const elsewhere =
      usedOn !== undefined &&
      account !== undefined &&
      record.account !== account;
    const where =
      usedOn === undefined
        ? "the account that call used"
        : elsewhere
          ? `account ${usedOn}, not ${shownAccount(account)},`
          : `account ${usedOn}`;
    return toolError({
      code: "dry_run_required",
      message:
        `${prefix}an earlier tastytrade_${record.action} call already used this one` +
        (usedOn === undefined ? "." : `, on account ${usedOn}.`) +
        (elsewhere
          ? ` This call names a different account, ${shownAccount(account)}.`
          : "") +
        " That call passed the token check, so unless it returned an error saying " +
        `nothing was sent, ${mayHaveDone(record.action)}. Do not dry-run again yet.`,
      retryable: false,
      hint:
        `First read ${liveReadFor(record.action)} for ${where} and ` +
        `${lookFor(record.action)}. A read taken straight after the submit can miss ` +
        "an order the broker is still accepting, so read again a little later " +
        "before you decide the earlier call did nothing. Only if it did nothing, " +
        `call ${dryRunToolFor(action)} with the exact args you intend to submit ` +
        "and pass the new confirmation_token it returns. The token is not an " +
        "idempotency key: tastytrade does not deduplicate orders, so a new dry-run " +
        "and submit sends the request a second time.",
    });
  }
  if (record?.reason === "refused") {
    return toolError({
      code: "dry_run_required",
      message:
        `${prefix}an earlier tastytrade_${record.action} call presented this one ` +
        "and was refused before anything was sent, so nothing was submitted with it.",
      retryable: false,
      hint: redo,
    });
  }
  if (record?.reason === "expired") {
    return toolError({
      code: "dry_run_required",
      message: `${prefix}this one expired before it was used, so nothing was submitted with it.`,
      retryable: false,
      hint: redo,
    });
  }
  return toolError({
    code: "dry_run_required",
    message:
      `${prefix}this server has no record of it. Either it never issued this ` +
      "token, or it has forgotten it: used and expired tokens are remembered in " +
      "memory for a limited time and forgotten when the server restarts.",
    retryable: false,
    hint:
      `If you already submitted with this token, ${mayHaveDone(action)}: read ` +
      `${liveReadFor(action)} first for the account you used it on, which may not ` +
      `be the account this call names, and ${lookFor(action)}, and dry-run again ` +
      `only if the earlier call did nothing. Otherwise: ${redo}`,
  });
}

/**
 * Consume a token. Throws a ToolError when no usable token backs this call
 * (missing, already spent, expired, or issued for a different action), or when
 * the args no longer match the ones that were dry-run. On success the token is
 * removed (single-use).
 *
 * SINGLE-USE IS ATOMIC by shape: the lookup and the delete sit in one
 * synchronous stretch with no `await` between them, so two overlapping submits
 * of one token cannot both get past. Callers must not defer the burn past their
 * own `await runSanityChecks(...)` — that reopens the window and duplicates a
 * live order. A shared store would make the lookup async and break it.
 */
export function consumeToken(
  token: string,
  action: string,
  args: unknown,
  submit: AuthorisedTarget,
): ConfirmationToken {
  const nowMono = monotonicNow();
  const nowWall = Date.now();

  // Sweep BEFORE the lookup, so an expired token has exactly ONE outcome.
  //
  // Otherwise an expired entry still in the map is refused as
  // `confirmation_expired`, while the same entry, once some unrelated tool's
  // `issueToken` has swept it, is refused as `dry_run_required` — a code that
  // turns on other tools' traffic. `dry_run_required` wins because it is the only
  // one the swept case can produce once the entry is gone. The TTL moves into the
  // hint so no diagnostic is lost. `confirmation_expired` keeps the one case where
  // a live token exists but does not cover this request — the args-binding
  // refusal below. Every sweep records the token as expired, so the message is
  // the same whichever sweep reached it.
  sweep(nowMono, nowWall);

  const entry = tokens.get(token);
  if (!entry) throw noLiveTokenRefusal(token, action, accountOf(args));
  if (entry.action !== action) {
    tokens.delete(token);
    retire(token, "refused", action, entry.account, nowMono);
    // Deliberately NOT `validation`. A wrong-action token is not a malformed
    // argument, and `validation` is what an agent also gets for a bad leg
    // action, a bad quantity and a dozen schema failures — all of which it
    // answers by correcting the args and retrying, which can never work here.
    // No edit to this call's arguments turns a `place_order` approval into a
    // `replace_order` one; the only remedy is a fresh dry-run of the action
    // actually being attempted, which is exactly what `dry_run_required` tells
    // the agent to do. The message still names both actions, so the distinction
    // from "no token at all" survives — it simply does not route the agent
    // somewhere that cannot help.
    throw toolError({
      code: "dry_run_required",
      message: `Confirmation token was issued for "${entry.action}", not "${action}".`,
      retryable: false,
      hint: `Tokens are bound to one action. Call ${dryRunToolFor(action)} and pass the token it returns.`,
    });
  }
  if (entry.argsHash !== sha256(canonicalize(args))) {
    tokens.delete(token);
    retire(token, "refused", action, entry.account, nowMono);
    throw toolError({
      code: "confirmation_expired",
      message:
        "Order parameters changed since dry-run. Re-run the dry-run with the exact args you intend to submit.",
      retryable: false,
      hint: "The argsHash binding prevents dry-running a small order and submitting a larger one.",
    });
  }
  if (entry.targetHash !== targetHashOf(submit)) {
    tokens.delete(token);
    retire(token, "refused", action, entry.account, nowMono);
    throw toolError({
      code: "confirmation_expired",
      message:
        `This token authorises a different request than the one being made (${submit.method} ` +
        `${submit.path}). Re-run the dry-run for the request you intend to submit.`,
      retryable: false,
      hint: "The target binding is on the normalised (method, path) the transport will dial, not on the arguments, so a value that renders as a different endpoint is refused even when the arguments match.",
    });
  }
  tokens.delete(token);
  // `entry.account`, the account the token was issued for. The args hash just
  // matched, so it is also the account this call's request goes to.
  retire(token, "used", action, entry.account, nowMono);
  return entry;
}

/**
 * Record that a call which used `token` was refused before its request was
 * sent, so a later call presenting the token is told nothing was submitted with
 * it rather than that the order may already have been placed.
 *
 * Only a "used" record changes. `Map.set` on an existing key keeps its place,
 * so the oldest-first walk in `sweep` stays valid, and the retire time is kept.
 */
export function markTokenUnsent(token: unknown): void {
  if (typeof token !== "string") return;
  const record = retired.get(token);
  if (record?.reason !== "used") return;
  retired.set(token, { ...record, reason: "refused" });
}

/** For tests / introspection. Not for production use paths. */
export function _resetTokensForTest(): void {
  tokens.clear();
  retired.clear();
}

/** Retired-token count, for tests only: the record must stay bounded. */
export function _retiredCountForTest(): number {
  return retired.size;
}

/**
 * Live entry count, for tests only.
 *
 * Expiry answers the same way whether or not the entry is still in the map —
 * which is the point — so eviction needs its own window, or a neutered sweep would
 * grow the store by one abandoned dry-run at a time with nothing to notice.
 */
export function _tokenCountForTest(): number {
  return tokens.size;
}
