/**
 * The size limit on what a READ tool, or a resource read, may hand back in one
 * result, and the hint that tells the agent what to ask for instead.
 *
 * Why a limit at all. The result bounds in index.ts (`boundResultContent`) are per
 * leaf: they cap the length of any one string and the depth and node count of the
 * parsed value, but not the total. A broad request can still come back as several
 * megabytes of valid, well-bounded JSON (a full option chain, a year of
 * transactions), and the transport allows far more than any client can use. A
 * result that size fills an agent's context for one answer, or is dropped by the
 * client with an error that names no remedy. The limit makes the failure early,
 * explicit and actionable.
 *
 * What is counted. The payload once, as compact JSON: the UTF-8 bytes of each text
 * block re-serialised without indentation. The structured copy of the same payload,
 * the provenance notice and `_meta` are not counted. So the limit is a budget on how
 * much data one answer carries, not on bytes on the wire, which for a JSON payload
 * run to two or three times the count (the indented text plus the structured copy).
 *
 * Reads only. A write or destructive tool's result is never measured here: by the
 * time it exists the change has already happened, and telling an agent that a call
 * "failed" because its answer was long invites it to repeat the change.
 */

import type { ToolError } from "../safety/errors.js";

/** Environment variable that sets the limit, in bytes. */
export const MAX_RESULT_BYTES_ENV_VAR = "TASTYTRADE_MAX_RESULT_BYTES";

/**
 * Default limit: 4 MiB of compact JSON. Admits the nested option chain of the most
 * heavily listed underlyings (about 1.7 MB for SPY) with room to spare, and the
 * compact chain at about half that.
 */
export const DEFAULT_MAX_RESULT_BYTES = 4 * 1024 * 1024;

/** The largest limit that can be set: 1 GiB of compact JSON. */
export const MAX_RESULT_BYTES_CEILING = 1024 * 1024 * 1024;

/**
 * Resolve the limit from the environment. It must be a whole number of bytes,
 * written as plain digits, from 1 up to {@link MAX_RESULT_BYTES_CEILING}. Anything
 * else (a fraction, a sign, hex, an exponent, a larger number) falls back to the
 * default and says so on stderr. There is deliberately no value that switches the
 * limit off.
 */
export function resolveMaxResultBytes(): number {
  const raw = process.env[MAX_RESULT_BYTES_ENV_VAR];
  if (raw === undefined) return DEFAULT_MAX_RESULT_BYTES;

  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (parsed >= 1 && parsed <= MAX_RESULT_BYTES_CEILING) return parsed;
  }

  // stderr, never stdout: stdout carries the MCP protocol.
  console.error(
    `[tastytrade-mcp] WARNING: ${MAX_RESULT_BYTES_ENV_VAR} is not a usable ` +
      `number of bytes (got ${JSON.stringify(raw)}) — falling back to ` +
      `the ${DEFAULT_MAX_RESULT_BYTES}-byte default. The result-size limit has ` +
      `NOT been disabled. Set a whole number of bytes written as plain digits, ` +
      `from 1 to ${MAX_RESULT_BYTES_CEILING} (e.g. 4194304).`,
  );
  return DEFAULT_MAX_RESULT_BYTES;
}

const utf8 = (s: string): number => Buffer.byteLength(s, "utf8");

/** The UTF-8 bytes of a value's compact JSON: what the limit counts. */
export function compactJsonBytes(value: unknown): number {
  return utf8(JSON.stringify(value) ?? "");
}

/** A JSON text's compact size; text that is not JSON counts as itself. */
function compactTextBytes(text: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return utf8(text);
  }
  return compactJsonBytes(parsed);
}

/** The text blocks of a tool result. Other block types are not counted. */
function textBlocks(result: { content?: unknown }): string[] {
  if (!Array.isArray(result.content)) return [];
  const texts: string[] = [];
  for (const block of result.content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      texts.push((block as { text: string }).text);
    }
  }
  return texts;
}

/**
 * The size of a tool result as the limit counts it: the compact-JSON bytes of
 * every text block. `structuredContent` is the same payload again, so it is not
 * added.
 */
export function measureToolResult(result: { content?: unknown }): number {
  return textBlocks(result).reduce((n, t) => n + compactTextBytes(t), 0);
}

/** The size of a resource body: a string as itself, anything else as compact JSON. */
export function measureResourceBody(value: unknown): number {
  return typeof value === "string" ? utf8(value) : compactJsonBytes(value);
}

/** The first sentence of a read's refusal hint. */
export const READ_REFUSAL_LEAD =
  "The call made no change; repeating it unchanged will give the same answer.";

/**
 * What an order search too large for one result can ask for instead. The
 * search reads its pages against the limit and refuses with this hint too.
 */
export const ORDER_SEARCH_CAP_HINT =
  "Ask for less: a narrower start_date and end_date, a status or underlying_symbol filter, or one page at a time with page_offset and per_page.";

/** The same for the complex-order list, which has no date or status filter. */
export const COMPLEX_ORDERS_CAP_HINT =
  "Ask for less: read one page at a time with page_offset and per_page.";

/** What to suggest, for which tools. */
export interface CapHintRow {
  /** The tools this row answers for. */
  readonly tools: readonly string[];
  /** Every tool name `hint` mentions. A test keeps this equal to the text. */
  readonly names: readonly string[];
  readonly hint: string;
}

/**
 * Rows are checked in order and the first match wins. A row never names one of its
 * own tools, and every tool it names returns the same contracts in fewer bytes per
 * contract, or a single contract, so the call it suggests is not refused for the
 * same underlying at the size that tripped this one. Where nothing smaller exists,
 * the hint says so. Tools that take `per_page` are listed explicitly; a test
 * derives the same set from the tool list, so a new paged read tool fails until it
 * is placed in a row.
 */
export const CAP_HINT_ROWS: readonly CapHintRow[] = [
  {
    tools: ["tastytrade_get_option_chain"],
    names: [
      "tastytrade_get_option_chain_nested",
      "tastytrade_get_option_chain_compact",
      "tastytrade_get_equity_option",
    ],
    hint: "Call tastytrade_get_option_chain_nested or tastytrade_get_option_chain_compact instead: they list every contract by symbol, at about a seventh and a fourteenth of the bytes per contract. Then fetch the contracts you need one at a time with tastytrade_get_equity_option.",
  },
  {
    tools: ["tastytrade_get_option_chain_nested"],
    names: [
      "tastytrade_get_option_chain_compact",
      "tastytrade_get_equity_option",
    ],
    hint: "Call tastytrade_get_option_chain_compact instead: it lists the same contracts at about half the bytes per contract. Or fetch contracts you can name by OCC symbol with tastytrade_get_equity_option.",
  },
  {
    tools: ["tastytrade_get_option_chain_compact"],
    names: ["tastytrade_get_equity_option"],
    hint: "There is no smaller chain listing, and the chain tools take no expiration or strike filter, so this underlying's chain cannot be listed under the current limit. Fetch contracts you can name by OCC symbol with tastytrade_get_equity_option, or have the limit raised.",
  },
  {
    tools: ["tastytrade_get_futures_option_chain_full"],
    names: [
      "tastytrade_get_futures_option_chains",
      "tastytrade_get_future_option",
    ],
    hint: "Call tastytrade_get_futures_option_chains instead: it lists every contract by symbol, grouped by expiration, at a small fraction of the bytes per contract. Then fetch the contracts you need one at a time with tastytrade_get_future_option.",
  },
  {
    tools: ["tastytrade_get_futures_option_chains"],
    names: ["tastytrade_get_future_option"],
    hint: "There is no smaller futures-option chain listing, and the chain tools take no expiration or strike filter, so this product's chain cannot be listed under the current limit. Fetch contracts you can name with tastytrade_get_future_option, or have the limit raised.",
  },
  {
    // The order searches, which read every page unless asked for one.
    tools: [
      "tastytrade_get_orders",
      "tastytrade_search_orders",
      "tastytrade_search_customer_orders",
    ],
    names: [],
    hint: ORDER_SEARCH_CAP_HINT,
  },
  {
    // The complex-order list, which also reads every page unless asked for one.
    tools: ["tastytrade_get_complex_orders"],
    names: [],
    hint: COMPLEX_ORDERS_CAP_HINT,
  },
  {
    // Other lists that take both a page size and a date range.
    tools: ["tastytrade_get_balance_snapshots", "tastytrade_get_transactions"],
    names: [],
    hint: "Ask for less: a smaller per_page, or a narrower start_date and end_date.",
  },
  {
    // Lists that take a page size only.
    tools: [
      "tastytrade_get_active_equities",
      "tastytrade_get_future_option_products",
      "tastytrade_get_future_products",
      "tastytrade_get_futures",
      "tastytrade_get_span_rows",
    ],
    names: [],
    hint: "Ask for less: a smaller per_page.",
  },
];

/** The hint for anything no row names. */
export const GENERIC_CAP_HINT =
  "Ask for less: name a specific account, symbol or contract, or narrow the request in whatever other way this tool allows.";

/** The hint for a resource read, which has no row. */
export const RESOURCE_CAP_HINT =
  "Ask for less: name a specific account, symbol or contract, or narrow the request in whatever other way this resource allows.";

/** A dry run takes no narrowing arguments, so the only remedy is the limit. */
export const DRY_RUN_CAP_HINT = `The result was larger than ${MAX_RESULT_BYTES_ENV_VAR} allows, and a dry run cannot be narrowed, so that limit must be raised to see it.`;

const isDryRun = (toolName: string | undefined): boolean =>
  toolName?.startsWith("tastytrade_dry_run_") === true;

/** The hint for `toolName`: the first row that lists it, else the generic one. */
export function capHintFor(toolName: string | undefined): string {
  const row = CAP_HINT_ROWS.find((r) => toolName && r.tools.includes(toolName));
  return row?.hint ?? GENERIC_CAP_HINT;
}

/**
 * The first sentence of the hint. A dry run minted its confirmation token before
 * its result was measured, so "changed nothing" alone would leave out that a
 * token exists: say that none was returned and so none can be used.
 */
function refusalLead(toolName: string | undefined): string {
  return isDryRun(toolName)
    ? "No order was placed or changed, and the confirmation token this dry run created was not returned, so it cannot be used; repeating the dry run unchanged will give the same answer."
    : READ_REFUSAL_LEAD;
}

const withSeparators = (n: number): string => n.toLocaleString("en-US");

/**
 * The refusal for a result of `bytes` bytes against a limit of `limit`. Sizes are
 * given in bytes, so a result one byte over never reads as equal to the limit.
 * Not retryable: the same call would produce the same oversize answer. Pass the
 * tool name to get its hint; omit it for a resource read, which gets the resource
 * hint and says "resource read" instead of "tool result".
 */
export function resultTooLargeError(
  bytes: number,
  limit: number,
  toolName?: string,
): ToolError {
  const what = toolName === undefined ? "resource read" : "tool result";
  return {
    code: "result_too_large",
    message: `The result is ${withSeparators(bytes)} bytes as compact JSON, over the ${withSeparators(limit)}-byte limit for one ${what} set by ${MAX_RESULT_BYTES_ENV_VAR}, so it was not returned.`,
    retryable: false,
    hint: `${refusalLead(toolName)} ${
      toolName === undefined
        ? RESOURCE_CAP_HINT
        : isDryRun(toolName)
          ? DRY_RUN_CAP_HINT
          : capHintFor(toolName)
    }`,
  };
}

/**
 * The refusal for a tool result, or `undefined` when it is within `limit`.
 * Exactly `limit` passes; one byte more is refused.
 *
 * The dispatcher renders every JSON text block with `JSON.stringify` before this
 * runs, and indented output of `JSON.stringify` is never shorter than the compact
 * output for the same value. So a result whose text is already within the limit
 * is within it, and the parse in {@link measureToolResult} is skipped.
 */
export function resultCapRefusal(
  result: { content?: unknown },
  toolName: string,
  limit: number,
): ToolError | undefined {
  const asSent = textBlocks(result).reduce((n, t) => n + utf8(t), 0);
  if (asSent <= limit) return undefined;
  const bytes = measureToolResult(result);
  return bytes > limit
    ? resultTooLargeError(bytes, limit, toolName)
    : undefined;
}

/** The refusal for a resource body, or `undefined` when it is within `limit`. */
export function resourceCapRefusal(
  value: unknown,
  limit: number,
): ToolError | undefined {
  const bytes = measureResourceBody(value);
  return bytes > limit ? resultTooLargeError(bytes, limit) : undefined;
}
