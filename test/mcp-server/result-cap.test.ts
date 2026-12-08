/**
 * The result cap: what is measured, where the line is, how the limit is set, and
 * that every hint names a real read tool and never the call that was refused.
 */

import { describe, it, expect, afterEach, jest } from "@jest/globals";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  TastytradeMCPServer,
  TOOL_ANNOTATIONS,
} from "../../src/mcp-server/index.js";
import { accessClassFor } from "../../src/mcp-server/annotations.js";
import {
  CAP_HINT_ROWS,
  DEFAULT_MAX_RESULT_BYTES,
  DRY_RUN_CAP_HINT,
  GENERIC_CAP_HINT,
  MAX_RESULT_BYTES_CEILING,
  MAX_RESULT_BYTES_ENV_VAR,
  RESOURCE_CAP_HINT,
  capHintFor,
  measureResourceBody,
  measureToolResult,
  resolveMaxResultBytes,
  resourceCapRefusal,
  resultCapRefusal,
} from "../../src/mcp-server/result-cap.js";

const TOOLS = (
  new TastytradeMCPServer({
    apiUrl: "https://api.cert.tastyworks.com",
  }) as unknown as { getTools(): Tool[] }
).getTools();

const READ_TOOLS = TOOLS.filter(
  (t) => accessClassFor(TOOL_ANNOTATIONS[t.name]) === "read",
);
const READ_NAMES = new Set(READ_TOOLS.map((t) => t.name));
const hasParam = (tool: Tool, param: string): boolean =>
  Object.keys(tool.inputSchema.properties ?? {}).includes(param);

/** A text block of exactly `bytes` ASCII bytes that is not JSON. */
const text = (bytes: number) => ({ type: "text", text: "a".repeat(bytes) });
/** A text block holding `value` the way the dispatcher renders it: indented. */
const json = (value: unknown) => ({
  type: "text",
  text: JSON.stringify(value, null, 2),
});

describe("measureToolResult", () => {
  it("counts a JSON block as compact JSON, not as the indented text it is sent as", () => {
    const value = { a: [1, 2], b: { c: "é" } };
    const compact = Buffer.byteLength(JSON.stringify(value), "utf8");
    expect(compact).toBe(26);
    expect(measureToolResult({ content: [json(value)] })).toBe(compact);
    expect(Buffer.byteLength(json(value).text, "utf8")).toBeGreaterThan(
      compact,
    );
  });

  it("counts the UTF-8 bytes of the payload, so a two-byte character is two", () => {
    // ["é"] is 5 characters and 6 bytes.
    expect(measureToolResult({ content: [json(["é"])] })).toBe(6);
  });

  it("does not add the structured copy of the payload", () => {
    const value = { v: "x".repeat(1000) };
    expect(
      measureToolResult({
        content: [json(value)],
        structuredContent: value,
      } as { content: unknown }),
    ).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
  });

  it("counts a block that is not JSON as its own bytes, and ignores other block types", () => {
    expect(
      measureToolResult({
        content: [text(3), { type: "image", data: "xxxxxxxx" }, text(4)],
      }),
    ).toBe(7);
  });

  it("is zero for a result with no content", () => {
    expect(measureToolResult({})).toBe(0);
  });
});

describe("the limit", () => {
  const LIMIT = 1_000;
  /** A JSON block whose compact form is exactly `bytes` bytes: a quoted string. */
  const compactOf = (bytes: number) => json("a".repeat(bytes - 2));

  it("defaults to 4 MiB", () => {
    expect(DEFAULT_MAX_RESULT_BYTES).toBe(4_194_304);
  });

  it("passes a result of exactly the limit and refuses one byte more", () => {
    expect(
      resultCapRefusal({ content: [compactOf(LIMIT)] }, "x", LIMIT),
    ).toBeUndefined();
    const refusal = resultCapRefusal(
      { content: [compactOf(LIMIT + 1)] },
      "tastytrade_get_orders",
      LIMIT,
    );
    expect(refusal?.code).toBe("result_too_large");
    expect(refusal?.retryable).toBe(false);
    expect(refusal?.message).toBe(
      "The result is 1,001 bytes as compact JSON, over the 1,000-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES, so it was not returned.",
    );
  });

  it("passes a result whose indented text is over the limit when its compact JSON is not", () => {
    // 100 numbers: about 400 bytes indented, under 300 compact.
    const value = Array.from({ length: 100 }, (_, i) => i);
    const block = json(value);
    const limit = Buffer.byteLength(JSON.stringify(value), "utf8");
    expect(Buffer.byteLength(block.text, "utf8")).toBeGreaterThan(limit);
    expect(resultCapRefusal({ content: [block] }, "x", limit)).toBeUndefined();
    expect(resultCapRefusal({ content: [block] }, "x", limit - 1)?.code).toBe(
      "result_too_large",
    );
  });

  it("applies the same line at the default", () => {
    const at = { content: [compactOf(DEFAULT_MAX_RESULT_BYTES)] };
    const over = { content: [compactOf(DEFAULT_MAX_RESULT_BYTES + 1)] };
    expect(
      resultCapRefusal(at, "tastytrade_get_orders", DEFAULT_MAX_RESULT_BYTES),
    ).toBeUndefined();
    expect(
      resultCapRefusal(over, "tastytrade_get_orders", DEFAULT_MAX_RESULT_BYTES)
        ?.message,
    ).toContain("4,194,305 bytes as compact JSON, over the 4,194,304-byte");
  });

  it("tells the truth about a dry run: no token was returned, not just 'nothing changed'", () => {
    const refusal = resultCapRefusal(
      { content: [text(LIMIT + 1)] },
      "tastytrade_dry_run_order",
      LIMIT,
    );
    expect(refusal?.hint).toBe(
      "No order was placed or changed, and the confirmation token this dry run created was not returned, so it cannot be used; repeating the dry run unchanged will give the same answer. " +
        DRY_RUN_CAP_HINT,
    );
    // A dry run cannot be narrowed: the hint says the limit must be raised.
    expect(refusal?.hint).toContain("TASTYTRADE_MAX_RESULT_BYTES");
    expect(refusal?.hint).toContain("raised");
    expect(refusal?.hint).not.toContain("Ask for less");
  });

  it("does not mention a token for an ordinary read", () => {
    const refusal = resultCapRefusal(
      { content: [text(LIMIT + 1)] },
      "tastytrade_get_accounts",
      LIMIT,
    );
    expect(refusal?.hint).toBe(
      "The call made no change; repeating it unchanged will give the same answer. " +
        GENERIC_CAP_HINT,
    );
  });

  it("applies the same measure and line to a resource body", () => {
    const value = { items: ["é".repeat(10)] };
    const bytes = measureResourceBody(value);
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
    expect(measureResourceBody("é")).toBe(2);
    expect(resourceCapRefusal(value, bytes)).toBeUndefined();
    const refusal = resourceCapRefusal(value, bytes - 1);
    expect(refusal?.code).toBe("result_too_large");
    expect(refusal?.message).toContain(`${bytes} bytes as compact JSON`);
    expect(refusal?.message).toContain("resource read");
    expect(refusal?.hint).toContain(RESOURCE_CAP_HINT);
    expect(refusal?.hint).toContain("this resource");
    expect(refusal?.hint).not.toContain("this tool");
  });
});

describe("resolveMaxResultBytes", () => {
  const saved = process.env[MAX_RESULT_BYTES_ENV_VAR];
  afterEach(() => {
    if (saved === undefined) delete process.env[MAX_RESULT_BYTES_ENV_VAR];
    else process.env[MAX_RESULT_BYTES_ENV_VAR] = saved;
    jest.restoreAllMocks();
  });

  it("reads TASTYTRADE_MAX_RESULT_BYTES", () => {
    expect(MAX_RESULT_BYTES_ENV_VAR).toBe("TASTYTRADE_MAX_RESULT_BYTES");
  });

  it("returns the default when unset", () => {
    delete process.env[MAX_RESULT_BYTES_ENV_VAR];
    expect(resolveMaxResultBytes()).toBe(DEFAULT_MAX_RESULT_BYTES);
  });

  it("accepts a plain positive integer, surrounding whitespace tolerated", () => {
    process.env[MAX_RESULT_BYTES_ENV_VAR] = " 8388608 ";
    expect(resolveMaxResultBytes()).toBe(8_388_608);
  });

  it("accepts the largest allowed limit, 1 GiB, and one byte", () => {
    process.env[MAX_RESULT_BYTES_ENV_VAR] = String(MAX_RESULT_BYTES_CEILING);
    expect(resolveMaxResultBytes()).toBe(1_073_741_824);
    process.env[MAX_RESULT_BYTES_ENV_VAR] = "1";
    expect(resolveMaxResultBytes()).toBe(1);
  });

  it.each([
    "0",
    "-1",
    "Infinity",
    "abc",
    "",
    "-5",
    "1e400",
    "4MiB",
    "1.5",
    "4194304.0",
    "0x10",
    "+100",
    "1e308",
    "1e3",
    "1073741825",
    "9007199254740993",
  ])(
    "falls back to the default WITH a warning for %p, so the limit cannot be switched off",
    (raw) => {
      const warn = jest.spyOn(console, "error").mockImplementation(() => {});
      process.env[MAX_RESULT_BYTES_ENV_VAR] = raw;
      expect(resolveMaxResultBytes()).toBe(DEFAULT_MAX_RESULT_BYTES);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        "has NOT been disabled",
      );
      expect(String(warn.mock.calls[0]?.[0])).toContain("plain digits");
    },
  );
});

describe("the hints", () => {
  const CHAIN_TOOLS = READ_TOOLS.map((t) => t.name).filter((n) =>
    /option_chain/.test(n),
  );

  it("each names only registered read tools, and its list equals the names in its text", () => {
    for (const row of CAP_HINT_ROWS) {
      const named = [...row.hint.matchAll(/tastytrade_[a-z_]+/g)].map(
        (m) => m[0],
      );
      expect([...named].sort()).toEqual([...row.names].sort());
      for (const name of row.names) expect(READ_NAMES.has(name)).toBe(true);
      for (const tool of row.tools) expect(READ_NAMES.has(tool)).toBe(true);
    }
  });

  it("never suggest the call that was just refused", () => {
    for (const row of CAP_HINT_ROWS) {
      for (const tool of row.tools) {
        expect([tool, row.names.includes(tool)]).toEqual([tool, false]);
      }
    }
  });

  it("give every option-chain tool its own row, never the generic hint", () => {
    expect(CHAIN_TOOLS.sort()).toEqual([
      "tastytrade_get_futures_option_chain_full",
      "tastytrade_get_futures_option_chains",
      "tastytrade_get_option_chain",
      "tastytrade_get_option_chain_compact",
      "tastytrade_get_option_chain_nested",
    ]);
    for (const tool of CHAIN_TOOLS) {
      const rows = CAP_HINT_ROWS.filter((r) => r.tools.includes(tool));
      expect([tool, rows.length]).toEqual([tool, 1]);
      expect(rows[0].tools).toEqual([tool]);
    }
  });

  it("send each chain only to a smaller listing of the same contracts, or to single contracts", () => {
    // Smaller per contract, from the recorded sandbox shapes: full 568 bytes,
    // nested 83, compact 42; futures full 1,329, futures nested 46. The e2e suite
    // shows each target is returned at the size that trips its source.
    const SINGLE = new Set([
      "tastytrade_get_equity_option",
      "tastytrade_get_future_option",
    ]);
    const SMALLER: Record<string, string[]> = {
      tastytrade_get_option_chain: [
        "tastytrade_get_option_chain_nested",
        "tastytrade_get_option_chain_compact",
      ],
      tastytrade_get_option_chain_nested: [
        "tastytrade_get_option_chain_compact",
      ],
      tastytrade_get_option_chain_compact: [],
      tastytrade_get_futures_option_chain_full: [
        "tastytrade_get_futures_option_chains",
      ],
      tastytrade_get_futures_option_chains: [],
    };
    for (const [tool, smaller] of Object.entries(SMALLER)) {
      const row = CAP_HINT_ROWS.find((r) => r.tools.includes(tool));
      const chains = row?.names.filter((n) => !SINGLE.has(n)) ?? [];
      expect([tool, chains.sort()]).toEqual([tool, [...smaller].sort()]);
    }
  });

  it("say so, and name no other chain, where no smaller listing exists", () => {
    for (const tool of [
      "tastytrade_get_option_chain_compact",
      "tastytrade_get_futures_option_chains",
    ]) {
      const hint = capHintFor(tool);
      expect(hint).toContain("no expiration or strike filter");
      expect(hint).toContain("have the limit raised");
      expect(hint).not.toMatch(/option_chain/);
    }
  });

  it("put every read tool that takes per_page in a dated row or a paged row", () => {
    // The order searches have a dated row of their own, and the complex-order
    // list a paged one; the other dated and paged lists share one each.
    const dated = CAP_HINT_ROWS.filter((r) => r.hint.includes("start_date"));
    const paged = CAP_HINT_ROWS.filter(
      (r) => !dated.includes(r) && r.hint.includes("per_page"),
    );
    expect(dated).toHaveLength(2);
    expect(paged).toHaveLength(2);
    const paging = READ_TOOLS.filter((t) => hasParam(t, "per_page"));
    expect(paging.length).toBeGreaterThan(8);
    for (const tool of paging) {
      const listed = hasParam(tool, "start_date")
        ? dated.some((r) => r.tools.includes(tool.name))
        : paged.some((r) => r.tools.includes(tool.name));
      expect([tool.name, listed]).toEqual([tool.name, true]);
    }
    // And the rows hold nothing that does not page.
    for (const name of dated.flatMap((r) => r.tools)) {
      const tool = READ_TOOLS.find((t) => t.name === name);
      expect(tool && hasParam(tool, "per_page")).toBe(true);
      expect(tool && hasParam(tool, "start_date")).toBe(true);
    }
    for (const name of paged.flatMap((r) => r.tools)) {
      const tool = READ_TOOLS.find((t) => t.name === name);
      expect(tool && hasParam(tool, "per_page")).toBe(true);
      expect(tool && hasParam(tool, "start_date")).toBe(false);
    }
  });

  it("fall back to the generic hint for any other tool, and for no tool", () => {
    expect(capHintFor("tastytrade_get_accounts")).toBe(GENERIC_CAP_HINT);
    expect(capHintFor(undefined)).toBe(GENERIC_CAP_HINT);
  });
});
