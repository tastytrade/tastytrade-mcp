/**
 * The read result limit through the real dispatcher and the real resource
 * handler: what it counts, how it is set, and what it does to the option chains.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import { createHarness, loadFixture } from "./harness.js";
import type { Harness, Route } from "./harness.js";
import { _resetRateLimitsForTest } from "../../src/safety/rate-limit.js";
import { MCP_ERROR_INTERNAL } from "../../src/mcp-server/index.js";
import type { ToolError } from "../../src/safety/errors.js";
import {
  CAP_HINT_ROWS,
  DEFAULT_MAX_RESULT_BYTES,
  MAX_RESULT_BYTES_ENV_VAR,
} from "../../src/mcp-server/result-cap.js";

const ACCT = "5WX00001";
const TRANSACTIONS = `/accounts/${ACCT}/transactions`;
/** A limit well under the default, for the tests that are not about chains. */
const LOW = 200_000;
/** The big chain payloads take a few seconds each through the whole stack. */
const SLOW = 60_000;

let h: Harness | undefined;

beforeEach(() => {
  _resetRateLimitsForTest();
});

afterEach(async () => {
  await h?.close();
  h = undefined;
  delete process.env[MAX_RESULT_BYTES_ENV_VAR];
  jest.restoreAllMocks();
  _resetRateLimitsForTest();
});

type Result = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  _meta?: Record<string, { bounded?: boolean; truncation?: object }>;
};

const utf8 = (s: string): number => Buffer.byteLength(s, "utf8");
const compact = (v: unknown): number => utf8(JSON.stringify(v));

/**
 * `count` records, each carrying one string of `width` characters. Under the
 * per-leaf bound (2,048 characters) so the existing bounds leave it alone and
 * only the limit can refuse it.
 */
const records = (count: number, width: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: i,
    description: "x".repeat(width),
  }));

/** Start a server with `limit` in the environment (unset for the default). */
async function serve(routes: Route[], limit?: string): Promise<Harness> {
  if (limit !== undefined) process.env[MAX_RESULT_BYTES_ENV_VAR] = limit;
  h = await createHarness({ routes });
  return h;
}

async function call(
  name: string,
  args: Record<string, unknown>,
  path: string,
  data: unknown,
  limit?: string,
): Promise<Result> {
  const harness = await serve(
    [{ matcher: path, method: "GET", reply: { data } }],
    limit,
  );
  const res = (await harness.client.callTool({
    name,
    arguments: args,
  })) as Result;
  await harness.close();
  h = undefined;
  _resetRateLimitsForTest();
  return res;
}

const refusalOf = (res: Result): ToolError => {
  expect(res.isError).toBe(true);
  expect(res.structuredContent).toBeUndefined();
  return JSON.parse(res.content?.[0]?.text ?? "{}") as ToolError;
};

const textBytes = (res: Result): number => utf8(res.content?.[0]?.text ?? "");

describe("a read tool result", () => {
  /**
   * Transactions whose compact JSON is exactly `target` bytes: whole records of
   * 1,500 characters, then one record padded to land on the byte.
   */
  const exactly = (target: number): unknown[] => {
    for (let n = Math.ceil(target / 1_500); n > 0; n--) {
      const base = [...records(n, 1_500), { id: -1, d: "" }];
      const pad = target - compact(base);
      if (pad >= 0 && pad <= 2_000) {
        const out = [...records(n, 1_500), { id: -1, d: "y".repeat(pad) }];
        expect(compact(out)).toBe(target);
        return out;
      }
    }
    throw new Error("no payload fits the target");
  };

  it("is returned at exactly the limit, though what is sent is far larger", async () => {
    const payload = exactly(LOW);
    const res = await call(
      "tastytrade_get_transactions",
      { account_number: ACCT },
      TRANSACTIONS,
      { items: payload },
      String(LOW),
    );
    expect(res.isError).toBeFalsy();
    // Neither the indentation, the structured copy nor the notice is counted:
    // the indented text alone is over the limit, and so is text plus copy.
    expect(textBytes(res)).toBeGreaterThan(LOW);
    expect(textBytes(res) + compact(res.structuredContent)).toBeGreaterThan(
      LOW * 2,
    );
    expect(res.content?.length).toBe(2);
  });

  it("is refused one byte over the limit, with the compact size in the message", async () => {
    const res = await call(
      "tastytrade_get_transactions",
      { account_number: ACCT },
      TRANSACTIONS,
      { items: exactly(LOW + 1) },
      String(LOW),
    );
    const err = refusalOf(res);
    expect(err.code).toBe("result_too_large");
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(
      "The result is 200,001 bytes as compact JSON, over the 200,000-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES, so it was not returned.",
    );
    expect(err.hint).toContain("per_page");
    expect(err.hint).toContain("start_date");
  });
});

describe("TASTYTRADE_MAX_RESULT_BYTES", () => {
  // Over the low limit, and over 2 MiB, but under the default.
  const MID = { items: records(1_500, 1_500) };

  it("is 4 MiB when unset", async () => {
    expect(compact(MID.items)).toBeGreaterThan(2 * 1_048_576);
    const res = await call(
      "tastytrade_get_transactions",
      { account_number: ACCT },
      TRANSACTIONS,
      MID,
    );
    expect(res.isError).toBeFalsy();
  });

  it("lowers the limit when set", async () => {
    const res = await call(
      "tastytrade_get_transactions",
      { account_number: ACCT },
      TRANSACTIONS,
      MID,
      String(LOW),
    );
    expect(refusalOf(res).message).toContain("over the 200,000-byte limit");
  });

  it("falls back to the default, with a warning, when it is not a usable number", async () => {
    const warn = jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(
      "tastytrade_get_transactions",
      { account_number: ACCT },
      TRANSACTIONS,
      MID,
      "0",
    );
    expect(res.isError).toBeFalsy();
    expect(
      warn.mock.calls.some((c) =>
        String(c[0]).includes(`${MAX_RESULT_BYTES_ENV_VAR} is not a usable`),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The option chains at the default limit, built from the recorded sandbox shapes
// with more expirations and strikes. One scale describes one underlying: the full
// chain has a call and a put per strike, the nested chain groups the same strikes
// by expiration, and the compact chain lists the same symbols.
// ---------------------------------------------------------------------------

interface Scale {
  exps: number;
  strikes: number;
}

const expDate = (e: number): string =>
  new Date(Date.UTC(2027, 0, 1) + e * 86_400_000).toISOString().slice(0, 10);
const yymmdd = (date: string): string => date.slice(2).replaceAll("-", "");
const occ = (date: string, type: string, strike: number): string =>
  `SPY   ${yymmdd(date)}${type}${String(strike * 1000).padStart(8, "0")}`;
const dx = (date: string, type: string, strike: number): string =>
  `.SPY${yymmdd(date)}${type}${strike}`;

function eachContract(
  { exps, strikes }: Scale,
  f: (date: string, strike: number) => void,
): void {
  for (let e = 0; e < exps; e++) {
    for (let k = 0; k < strikes; k++) f(expDate(e), 100 + k);
  }
}

type Json = Record<string, unknown>;
const fixture = (name: string): Json => loadFixture(name) as Json;
const firstItem = (name: string): Json =>
  (fixture(name).items as Json[])[0] as Json;

function fullChain(scale: Scale): Json {
  const base = firstItem("tastytrade_get_option_chain");
  const items: Json[] = [];
  eachContract(scale, (date, strike) => {
    for (const type of ["C", "P"]) {
      items.push({
        ...base,
        "underlying-symbol": "SPY",
        "root-symbol": "SPY",
        "expiration-date": date,
        "option-type": type,
        "strike-price": `${strike}.0`,
        symbol: occ(date, type, strike),
        "streamer-symbol": dx(date, type, strike),
      });
    }
  });
  return { items };
}

function nestedChain(scale: Scale): Json {
  const base = firstItem("tastytrade_get_option_chain_nested");
  const template = (base.expirations as Json[])[0];
  const expirations = Array.from({ length: scale.exps }, (_, e) => {
    const date = expDate(e);
    return {
      ...template,
      "expiration-date": date,
      strikes: Array.from({ length: scale.strikes }, (_, k) => {
        const strike = 100 + k;
        return {
          "strike-price": `${strike}.0`,
          call: occ(date, "C", strike),
          "call-streamer-symbol": dx(date, "C", strike),
          put: occ(date, "P", strike),
          "put-streamer-symbol": dx(date, "P", strike),
        };
      }),
    };
  });
  return {
    items: [
      {
        ...base,
        "underlying-symbol": "SPY",
        "root-symbol": "SPY",
        expirations,
      },
    ],
  };
}

function compactChain(scale: Scale): Json {
  const base = firstItem("tastytrade_get_option_chain_compact");
  const symbols: string[] = [];
  const streamers: string[] = [];
  eachContract(scale, (date, strike) => {
    for (const type of ["C", "P"]) {
      symbols.push(occ(date, type, strike));
      streamers.push(dx(date, type, strike));
    }
  });
  return {
    items: [
      {
        ...base,
        "underlying-symbol": "SPY",
        "root-symbol": "SPY",
        symbols,
        "streamer-symbols": streamers,
      },
    ],
  };
}

const futSymbol = (e: number, type: string, strike: number): string =>
  `./ESZ6 E${e}Z6  261218${type}${strike}`;

function futuresFullChain({ exps, strikes }: Scale): Json {
  const base = firstItem("tastytrade_get_futures_option_chain_full");
  const items: Json[] = [];
  for (let e = 0; e < exps; e++) {
    for (let k = 0; k < strikes; k++) {
      const strike = 3000 + 5 * k;
      for (const type of ["C", "P"]) {
        items.push({
          ...base,
          "expiration-date": expDate(e),
          "option-type": type,
          "strike-price": `${strike}.0`,
          symbol: futSymbol(e, type, strike),
        });
      }
    }
  }
  return { items };
}

function futuresNestedChain({ exps, strikes }: Scale): Json {
  const base = fixture("tastytrade_get_futures_option_chains");
  const chain = (base["option-chains"] as Json[])[0];
  const template = (chain.expirations as Json[])[0];
  const expirations = Array.from({ length: exps }, (_, e) => ({
    ...template,
    "option-contract-symbol": `E${e}Z6`,
    "expiration-date": expDate(e),
    strikes: Array.from({ length: strikes }, (_, k) => {
      const strike = 3000 + 5 * k;
      return {
        "strike-price": `${strike}.0`,
        call: futSymbol(e, "C", strike),
        put: futSymbol(e, "P", strike),
      };
    }),
  }));
  return { ...base, "option-chains": [{ ...chain, expirations }] };
}

const CHAINS = {
  full: {
    tool: "tastytrade_get_option_chain",
    path: "/option-chains/SPY",
    args: { symbol: "SPY" },
    build: fullChain,
  },
  nested: {
    tool: "tastytrade_get_option_chain_nested",
    path: "/option-chains/SPY/nested",
    args: { symbol: "SPY" },
    build: nestedChain,
  },
  compact: {
    tool: "tastytrade_get_option_chain_compact",
    path: "/option-chains/SPY/compact",
    args: { symbol: "SPY" },
    build: compactChain,
  },
  futuresFull: {
    tool: "tastytrade_get_futures_option_chain_full",
    path: "/futures-option-chains/ES",
    args: { product_code: "ES" },
    build: futuresFullChain,
  },
  futuresNested: {
    tool: "tastytrade_get_futures_option_chains",
    path: "/futures-option-chains/ES/nested",
    args: { product_code: "ES" },
    build: futuresNestedChain,
  },
} as const;
type Chain = (typeof CHAINS)[keyof typeof CHAINS];

const callChain = (chain: Chain, data: Json, limit?: string): Promise<Result> =>
  call(chain.tool, chain.args, chain.path, data, limit);

const strikeCount = (res: Result): number =>
  (
    (res.structuredContent as { items: Json[] }).items[0].expirations as Json[]
  ).reduce((n, e) => n + (e.strikes as unknown[]).length, 0);

describe("the nested option chain of a heavily listed underlying", () => {
  // 42 expirations of 250 strikes: 10,500 strikes, 21,000 contracts, about
  // 1.7 MB of broker data, the size of SPY's nested chain.
  const SPY: Scale = { exps: 42, strikes: 250 };

  it(
    "is returned whole at the default limit",
    async () => {
      const data = nestedChain(SPY);
      expect(compact(data)).toBeGreaterThan(1_600_000);
      expect(compact(data)).toBeLessThan(1_800_000);
      const res = await callChain(CHAINS.nested, data);
      expect(res.isError).toBeFalsy();
      expect(strikeCount(res)).toBe(10_500);
      // Counted as indented text plus the structured copy, as the limit once
      // was, this same result would be over the default.
      expect(textBytes(res) + compact(res.structuredContent)).toBeGreaterThan(
        DEFAULT_MAX_RESULT_BYTES,
      );
    },
    SLOW,
  );
});

describe("a refused chain's hint names only calls that are returned for the same underlying", () => {
  /**
   * Each case: a scale at which `source` is just over the default. Every chain
   * its hint row names is then called for the same underlying at that scale.
   */
  const cases: Array<{ source: Chain; scale: Scale }> = [
    // 7,600 contracts.
    { source: CHAINS.full, scale: { exps: 40, strikes: 95 } },
    // 26,500 strikes, 53,000 contracts.
    { source: CHAINS.nested, scale: { exps: 100, strikes: 265 } },
    // 3,400 contracts.
    { source: CHAINS.futuresFull, scale: { exps: 20, strikes: 85 } },
  ];

  const ALL_CHAINS: Chain[] = Object.values(CHAINS);
  const chainsNamedFor = (tool: string): Chain[] => {
    const row = CAP_HINT_ROWS.find((r) => r.tools.includes(tool));
    return ALL_CHAINS.filter((c) => row?.names.includes(c.tool));
  };

  for (const { source, scale } of cases) {
    it(
      `${source.tool}: every chain its hint names is returned`,
      async () => {
        const targets = chainsNamedFor(source.tool);
        expect(targets.length).toBeGreaterThan(0);
        const data = source.build(scale);
        // Just over: the size that first trips this tool.
        expect(compact(data)).toBeGreaterThan(DEFAULT_MAX_RESULT_BYTES);
        expect(compact(data)).toBeLessThan(DEFAULT_MAX_RESULT_BYTES * 1.1);

        const err = refusalOf(await callChain(source, data));
        expect(err.code).toBe("result_too_large");
        for (const target of targets) {
          expect(err.hint).toContain(target.tool);
          const res = await callChain(target, target.build(scale));
          expect([target.tool, res.isError ?? false]).toEqual([
            target.tool,
            false,
          ]);
          // Returned whole: nothing dropped by the existing bounds either.
          const provenance = res._meta?.["tastytrade/provenance"];
          expect([target.tool, provenance?.bounded]).toEqual([
            target.tool,
            false,
          ]);
          const tally = (provenance?.truncation ?? {}) as Record<
            string,
            number
          >;
          expect(Object.keys(tally).length).toBeGreaterThan(0);
          expect(Object.entries(tally).filter(([, n]) => n !== 0)).toEqual([]);
        }
      },
      SLOW,
    );
  }

  // At the default these two would need about 100,000 contracts to trip, more
  // than the node budget lets the compact chain carry at all, so a lower limit
  // stands in to show what their refusal says.
  for (const chain of [CHAINS.compact, CHAINS.futuresNested]) {
    it(`${chain.tool} says there is nothing smaller, rather than naming another chain`, async () => {
      const data = chain.build({ exps: 20, strikes: 200 });
      expect(compact(data)).toBeGreaterThan(LOW);
      const err = refusalOf(await callChain(chain, data, String(LOW)));
      expect(err.code).toBe("result_too_large");
      expect(err.hint).toMatch(/There is no smaller (futures-option )?chain/);
      expect(err.hint).not.toMatch(/option_chain/);
    });
  }
});

describe("a write tool result over the limit", () => {
  it("is returned whole: the change has happened, and it must not look failed", async () => {
    const big = { name: "big", "watchlist-entries": records(200, 1_800) };
    expect(compact(big)).toBeGreaterThan(LOW);
    const harness = await serve(
      [{ matcher: "/watchlists", method: "POST", reply: { data: big } }],
      String(LOW),
    );
    const res = (await harness.client.callTool({
      name: "tastytrade_create_watchlist",
      arguments: { name: "big", symbols: ["AAPL"] },
    })) as Result;
    expect(res.isError).toBeFalsy();
    expect(compact(res.structuredContent)).toBeGreaterThan(LOW);
    expect(harness.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });
});

describe("resources/read", () => {
  const URI = `tastytrade://accounts/${ACCT}/positions`;
  const POSITIONS = `/accounts/${ACCT}/positions`;

  it("rejects a body over the limit with -32603 and data.code result_too_large, and a hint about this resource", async () => {
    const items = records(200, 1_800);
    const harness = await serve(
      [{ matcher: POSITIONS, method: "GET", reply: { data: { items } } }],
      String(LOW),
    );
    const failure = await harness.client.readResource({ uri: URI }).then(
      () => undefined,
      (e: unknown) => e as { code?: number; data?: ToolError },
    );
    expect(failure?.code).toBe(MCP_ERROR_INTERNAL);
    expect(failure?.data?.code).toBe("result_too_large");
    expect(failure?.data?.hint).toContain("this resource allows");
    expect(failure?.data?.hint).not.toContain("this tool");
    expect(failure?.data?.retryable).toBe(false);
    expect(failure?.data?.message).toContain(
      "bytes as compact JSON, over the 200,000-byte limit for one resource read",
    );
  });

  it("reads one under the limit", async () => {
    const harness = await serve(
      [
        {
          matcher: POSITIONS,
          method: "GET",
          reply: { data: { items: records(3, 100) } },
        },
      ],
      String(LOW),
    );
    const res = await harness.client.readResource({ uri: URI });
    expect(res.contents).toHaveLength(1);
    expect((res.contents[0] as { text: string }).text).toContain("xxxx");
  });
});
