/**
 * End-to-end round trips for the ORDERS, POSITIONS and MARGIN tools — all 27 of them,
 * through the real MCP protocol and the real dispatcher, with the HTTP boundary
 * answered from a route table.
 *
 * Each test asserts three things, because those are the three places this server can
 * silently go wrong: the OUTBOUND request (verb and path, checked against
 * src/api-client.ts and the vendored spec); the snake_case → kebab-case translation
 * seam, where `snakeCaseKeyPaths()` fails the test if any underscore survives onto the
 * wire; and the UNWRAPPED result, since the client peels the API envelope off.
 *
 * The seven destructive tools are driven the honest way: call the matching dry-run,
 * take the `confirmation_token` it issued, then call the live tool with that token and
 * byte-identical args. Token FAILURE modes belong to test/e2e/confirmation.test.ts.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import { createHarness, callOk, callError, loadFixture } from "./harness.js";
import type { Harness, RecordedRequest, Route } from "./harness.js";
import { _resetRateLimitsForTest } from "../../src/safety/rate-limit.js";
import { _resetTokensForTest } from "../../src/safety/confirmation.js";
import { MCP_ORDER_SOURCE } from "../../src/mcp-server/index.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";

/**
 * Order searches that name no start get one 30 days back from today (UTC), so
 * the tests that check it pin the clock and expect a literal date.
 */
const PINNED_NOW = Date.parse("2026-03-15T12:00:00.000Z");
const DEFAULT_START_DATE = "2026-02-13";

const ACCT = "5WX00001";
const ORDER_ID = "1075264";
const COMPLEX_ID = "56544";

/**
 * The attribution the dispatcher stamps on every order body the API documents
 * a `source` field on. Mirrors MCP_ORDER_SOURCE in src/mcp-server/index.ts;
 * kept as a literal here on purpose, so bumping the server-side constant has
 * to be a deliberate two-sided edit rather than something the tests follow
 * silently.
 */

let h: Harness | undefined;

/**
 * Two env vars change what the destructive tools do, so this suite pins them
 * rather than inheriting whatever the developer's shell happens to hold:
 * MAX_ORDER_NOTIONAL_USD is the sanity-check cap compared against the dry-run's
 * buying-power impact, and TASTYTRADE_READ_ONLY would withhold every write and
 * destructive tool outright. TASTYTRADE_MAX_RESULT_BYTES is pinned unset so
 * the tests that set it leave nothing behind.
 */
const PINNED_ENV = {
  MAX_ORDER_NOTIONAL_USD: "50000",
  TASTYTRADE_READ_ONLY: undefined,
  TASTYTRADE_MAX_RESULT_BYTES: undefined,
} as const;
const priorEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries(PINNED_ENV)) {
    priorEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Both of these live in module-level state shared by every harness in this
  // file. The destructive bucket only holds 5 tokens/min and this file places,
  // cancels, edits and replaces more than that, so without the reset the later
  // destructive tests would fail with rate_limit_exceeded instead of running.
  _resetRateLimitsForTest();
  _resetTokensForTest();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await h?.close();
  h = undefined;
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The whole conversation as "METHOD /path" lines — the round trip at a glance. */
function trace(harness: Harness): string[] {
  return harness.requests.map((r) => `${r.method} ${r.url}`);
}

function requestFor(
  harness: Harness,
  method: string,
  url: string,
): RecordedRequest {
  const hit = harness.requests.find(
    (r) => r.method === method && r.url === url,
  );
  if (!hit) {
    throw new Error(
      `No ${method} ${url} was sent. Observed: ${trace(harness).join(" | ") || "<nothing>"}`,
    );
  }
  return hit;
}

/**
 * Dotted paths of every object key that still contains an underscore. The
 * outbound payload must be pure kebab-case, so this returning anything at all
 * is a translation leak — and the path says exactly where.
 */
function snakeCaseKeyPaths(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => snakeCaseKeyPaths(v, `${path}[${i}]`));
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(
      ([k, v]) => [
        ...(k.includes("_") ? [`${path}.${k}`] : []),
        ...snakeCaseKeyPaths(v, `${path}.${k}`),
      ],
    );
  }
  return [];
}

/** Asserts the request carries no snake_case key in either params or body. */
function expectKebabOnly(req: RecordedRequest): void {
  expect(snakeCaseKeyPaths(req.params, "params")).toEqual([]);
  expect(snakeCaseKeyPaths(req.body, "body")).toEqual([]);
}

/**
 * runSanityChecks() calls these two endpoints before every live placement
 * (src/safety/sanity-checks.ts). Routing them explicitly keeps the placement
 * tests' warning assertions honest: any sanity_warning must have come from the
 * dry-run payload, not from an unreachable-endpoint fallback.
 */
const POSITION_LIMIT = {
  "account-number": ACCT,
  "equity-order-size": 100,
  "equity-option-order-size": 100,
  "future-order-size": 100,
  "underlying-opening-order-limit": 100,
};

const CLEAN_TRADING_STATUS = {
  "account-number": ACCT,
  "is-frozen": false,
  "is-closing-only": false,
  "is-in-margin-call": false,
};

/**
 * The account-state read. every route that spends a
 * confirmation token now makes it, not just the two that carry legs, so the
 * three legless submit paths need it routed too.
 */
function accountStateRoute(): Route {
  return {
    matcher: `/accounts/${ACCT}/trading-status`,
    method: "GET",
    reply: { data: CLEAN_TRADING_STATUS },
  };
}

function sanityRoutes(): Route[] {
  return [
    {
      matcher: `/accounts/${ACCT}/position-limit`,
      method: "GET",
      reply: { data: POSITION_LIMIT },
    },
    accountStateRoute(),
  ];
}

// ---------------------------------------------------------------------------
// Order search & read
// ---------------------------------------------------------------------------

/** A route answering `path` with `fixture` and a pagination block. */
function pagedRoute(
  path: string,
  fixture: { items: unknown[] },
  pagination: Record<string, unknown> = {
    "total-items": fixture.items.length,
    "total-pages": fixture.items.length === 0 ? 0 : 1,
  },
): Route {
  return {
    matcher: path,
    method: "GET",
    reply: { raw: true, data: { data: fixture, pagination } },
  };
}

describe("order search: tastytrade_search_orders / tastytrade_get_orders", () => {
  const fixture = loadFixture("tastytrade_search_orders") as {
    items: Array<Record<string, unknown>>;
  };

  it("GETs /accounts/{n}/orders and kebab-cases the whole filter set", async () => {
    h = await createHarness({
      routes: [
        pagedRoute(`/accounts/${ACCT}/orders`, fixture, {
          "total-items": 100,
          "total-pages": 4,
          "per-page": 25,
          "page-offset": 1,
        }),
      ],
    });

    const result = (await callOk(h, "tastytrade_search_orders", {
      account_number: ACCT,
      start_date: "2026-06-01",
      end_date: "2026-06-30",
      start_at: "2026-06-01T00:00:00Z",
      end_at: "2026-06-30T23:59:59Z",
      status: ["Live", "Filled"],
      underlying_symbol: "AAPL",
      underlying_instrument_type: "Equity",
      futures_symbol: "/ESU9",
      sort: "Asc",
      page_offset: 1,
      per_page: 25,
    })) as { items: Array<Record<string, unknown>> };

    const req = requestFor(h, "GET", `/accounts/${ACCT}/orders`);
    // account_number is a path segment, so it must NOT also appear as a query
    // param; `status` becomes the repeated `status[]` key documented in
    // open-api-spec/orders.md.
    expect(req.params).toEqual({
      "start-date": "2026-06-01",
      "end-date": "2026-06-30",
      "start-at": "2026-06-01T00:00:00Z",
      "end-at": "2026-06-30T23:59:59Z",
      "status[]": ["Live", "Filled"],
      "underlying-symbol": "AAPL",
      "underlying-instrument-type": "Equity",
      "futures-symbol": "/ESU9",
      sort: "Asc",
      "page-offset": 1,
      "per-page": 25,
    });
    expectKebabOnly(req);
    expect(req.body).toBeUndefined();

    // One page was asked for: .data.data.items under `items`, with the
    // block's totals beside it and nothing else of the envelope.
    expect(result).toEqual({
      items: fixture.items,
      complete: false,
      total_items: 100,
      total_pages: 4,
      page_offset: 1,
      per_page: 25,
      next_page_offset: 2,
    });
    expect(result.items[0]).toHaveProperty("account-number");
  });

  it("treats tastytrade_get_orders as a byte-identical deprecated alias", async () => {
    jest.spyOn(Date, "now").mockReturnValue(PINNED_NOW);
    h = await createHarness({
      routes: [pagedRoute(`/accounts/${ACCT}/orders`, fixture)],
    });

    const args = { account_number: ACCT, status: ["Filled"], per_page: 5 };
    const viaSearch = await callOk(h, "tastytrade_search_orders", args);
    const viaAlias = await callOk(h, "tastytrade_get_orders", args);

    expect(trace(h)).toEqual([
      `GET /accounts/${ACCT}/orders`,
      `GET /accounts/${ACCT}/orders`,
    ]);
    expect(h.requests[1].params).toEqual(h.requests[0].params);
    expect(h.requests[1].params).toEqual({
      "status[]": ["Filled"],
      "per-page": 5,
      "start-date": DEFAULT_START_DATE,
    });
    expect(viaAlias).toEqual(viaSearch);
  });

  it("adds only the default start-date, and reads every page, when only the account is given", async () => {
    jest.spyOn(Date, "now").mockReturnValue(PINNED_NOW);
    h = await createHarness({
      routes: [pagedRoute(`/accounts/${ACCT}/orders`, { items: [] })],
    });

    expect(
      await callOk(h, "tastytrade_get_orders", { account_number: ACCT }),
    ).toEqual({ items: [], complete: true, total_items: 0 });
    expect(requestFor(h, "GET", `/accounts/${ACCT}/orders`).params).toEqual({
      "start-date": DEFAULT_START_DATE,
      "per-page": 200,
      "page-offset": 0,
    });
  });

  it("answers both modes in the shape its outputSchema advertises", async () => {
    // 250 orders, two pages at 200: every page read, then page 1 alone.
    const orders = Array.from({ length: 250 }, (_, i) => ({
      ...fixture.items[0],
      id: i + 1,
    }));
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders`,
          method: "GET",
          reply: (req) => {
            const offset = Number(req.params["page-offset"] ?? 0);
            return {
              raw: true,
              data: {
                data: { items: orders.slice(offset * 200, offset * 200 + 200) },
                pagination: {
                  "total-items": 250,
                  "total-pages": 2,
                  "per-page": 200,
                  "page-offset": offset,
                },
              },
            };
          },
        },
      ],
    });
    // Listing the tools compiles the client's output validators, so a result
    // that does not match its outputSchema makes callTool throw.
    await h.client.listTools();
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{}, { items: orders, complete: true, total_items: 250 }],
      [
        { page_offset: 1, per_page: 200 },
        {
          items: orders.slice(200),
          complete: false,
          total_items: 250,
          total_pages: 2,
          page_offset: 1,
          per_page: 200,
          next_page_offset: null,
        },
      ],
    ];
    for (const [args, expected] of cases) {
      const res = (await h.client.callTool({
        name: "tastytrade_search_orders",
        arguments: { account_number: ACCT, start_date: "2026-01-01", ...args },
      })) as {
        isError?: boolean;
        structuredContent?: unknown;
        content: Array<{ text: string }>;
      };
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual(expected);
      expect(JSON.parse(res.content[0].text)).toEqual(expected);
    }
    expect(trace(h)).toHaveLength(3);
  });
});

describe("order lists: the result limit, read as the pages arrive", () => {
  const fixture = loadFixture("tastytrade_search_orders") as {
    items: Array<Record<string, unknown>>;
  };
  const SEARCH = `/accounts/${ACCT}/orders`;
  const LIVE = `/accounts/${ACCT}/orders/live`;
  const NO_CHANGE =
    "The call made no change; repeating it unchanged will give the same answer.";
  const HINT = `${NO_CHANGE} Ask for less: a narrower start_date and end_date, a status or underlying_symbol filter, or one page at a time with page_offset and per_page.`;
  const LIVE_HINT = `${NO_CHANGE} To check for a particular order, search instead: tastytrade_search_orders for one account or tastytrade_search_customer_orders across accounts, with a start_date on or before the day the order was placed and a status or underlying_symbol that narrows it, and no page_offset or per_page.`;
  const fmt = (n: number) => n.toLocaleString("en-US");

  /** `n` orders of the recorded shape, each with `extra` added. */
  const ordersOf = (n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) => ({
      ...fixture.items[0],
      id: i + 1,
      ...extra,
    }));

  /**
   * A server answering `path` with `orders`, 200 a page, under a result limit
   * of `limit`.
   */
  async function serve(
    orders: unknown[],
    limit: number,
    path = SEARCH,
  ): Promise<Harness> {
    process.env.TASTYTRADE_MAX_RESULT_BYTES = String(limit);
    const pages = Math.ceil(orders.length / 200);
    const harness = await createHarness({
      routes: [
        {
          matcher: path,
          method: "GET",
          reply: (req) => {
            const offset = Number(req.params["page-offset"] ?? 0);
            return {
              raw: true,
              data: {
                data: { items: orders.slice(offset * 200, offset * 200 + 200) },
                pagination: {
                  "total-items": orders.length,
                  "total-pages": pages,
                  "per-page": 200,
                  "page-offset": offset,
                },
              },
            };
          },
        },
      ],
    });
    // Compiles the client's output validators: a result that does not match
    // the outputSchema makes callTool throw.
    await harness.client.listTools();
    return harness;
  }

  async function readWhole(
    harness: Harness,
    name = "tastytrade_search_orders",
  ) {
    return (await harness.client.callTool({
      name,
      arguments:
        name === "tastytrade_search_orders"
          ? { account_number: ACCT, start_date: "2026-01-01" }
          : { account_number: ACCT },
    })) as {
      isError?: boolean;
      structuredContent?: unknown;
      content: Array<{ text: string }>;
    };
  }

  const searches = (harness: Harness, path = SEARCH) =>
    harness.requests.filter((r) => r.url === path).length;

  it("refuses a search over the node budget with a coded error, not a cut-short list, when the byte limit is raised", async () => {
    // 600 orders on three pages, each carrying 500 more values: page 0 holds
    // about 106,000 values and pages 0 and 1 about 212,000, over the 200,000
    // one result can carry, at a small fraction of 64 MiB.
    h = await serve(
      ordersOf(600, { filler: new Array<number>(500).fill(0) }),
      64 * 1024 * 1024,
    );
    const res = await readWhole(h);
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toBeUndefined();
    const err = JSON.parse(res.content[0].text) as Record<string, unknown>;
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: HINT,
    });
    expect(err.message).toMatch(
      new RegExp(
        `^${SEARCH} has 600 orders on 3 pages, and a result holding the 400 on pages 0 to 1 already comes to [0-9,]+ JSON values, over the 200,000 one tool result can carry\\. The remaining pages were not read`,
      ),
    );
    expect(searches(h)).toBe(2);
  });

  it("returns a search at exactly the byte limit, and refuses it from the pages one byte under", async () => {
    const orders = ordersOf(250);
    const whole = { items: orders, complete: true, total_items: 250 };
    const exact = Buffer.byteLength(JSON.stringify(whole), "utf8");

    h = await serve(orders, exact);
    const fits = await readWhole(h);
    expect(fits.isError).toBeFalsy();
    expect(fits.structuredContent).toEqual(whole);
    await h.close();
    _resetRateLimitsForTest();

    h = await serve(orders, exact - 1);
    const err = JSON.parse((await readWhole(h)).content[0].text) as Record<
      string,
      unknown
    >;
    // The search's own refusal, worded as the pages read, not the limit's
    // refusal of a finished result.
    expect(err).toMatchObject({ code: "result_too_large", hint: HINT });
    expect(err.message).toBe(
      `${SEARCH} has 250 orders on 2 pages, and a result holding the 250 on pages 0 to 1 already comes to ${fmt(exact)} bytes as compact JSON, over the ${fmt(exact - 1)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. No partial list is returned. No state was changed.`,
    );
  });

  it("refuses today's orders over the node budget instead of returning them cut short, when the byte limit is raised", async () => {
    // The same 600 heavy orders: as a bare array, page 0 holds about 106,000
    // values and pages 0 and 1 about 212,000.
    h = await serve(
      ordersOf(600, { filler: new Array<number>(500).fill(0) }),
      64 * 1024 * 1024,
      LIVE,
    );
    const res = await readWhole(h, "tastytrade_get_live_orders");
    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text) as Record<string, unknown>;
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: LIVE_HINT,
    });
    expect(err.message).toMatch(
      new RegExp(
        `^${LIVE} has 600 live orders on 3 pages, and a result holding the 400 on pages 0 to 1 already comes to [0-9,]+ JSON values, over the 200,000 one tool result can carry\\. The remaining pages were not read`,
      ),
    );
    expect(searches(h, LIVE)).toBe(2);
  });

  it("returns today's orders at exactly the byte limit, and refuses them from the pages one byte under", async () => {
    // Today's orders come back as a bare array, and are measured as one.
    const orders = ordersOf(250);
    const exact = Buffer.byteLength(JSON.stringify(orders), "utf8");

    h = await serve(orders, exact, LIVE);
    const fits = await readWhole(h, "tastytrade_get_live_orders");
    expect(fits.isError).toBeFalsy();
    expect(JSON.parse(fits.content[0].text)).toEqual(orders);
    await h.close();
    _resetRateLimitsForTest();

    h = await serve(orders, exact - 1, LIVE);
    const err = JSON.parse(
      (await readWhole(h, "tastytrade_get_live_orders")).content[0].text,
    ) as Record<string, unknown>;
    expect(err).toMatchObject({ code: "result_too_large", hint: LIVE_HINT });
    expect(err.message).toBe(
      `${LIVE} has 250 live orders on 2 pages, and a result holding the 250 on pages 0 to 1 already comes to ${fmt(exact)} bytes as compact JSON, over the ${fmt(exact - 1)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. No partial list is returned. No state was changed.`,
    );
  });
});

describe("order read: tastytrade_get_order / tastytrade_get_live_orders", () => {
  it("GETs a single order at /accounts/{n}/orders/{id} and unwraps .data.data", async () => {
    const order = (
      loadFixture("tastytrade_get_orders") as {
        items: Array<Record<string, unknown>>;
      }
    ).items[0];

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}`,
          method: "GET",
          reply: { data: order },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_order", {
      account_number: ACCT,
      order_id: ORDER_ID,
    });

    const req = requestFor(h, "GET", `/accounts/${ACCT}/orders/${ORDER_ID}`);
    expect(req.params).toEqual({});
    expect(result).toEqual(order);
    // A single order, not a list — the envelope is gone and no `items` remains.
    expect(result).not.toHaveProperty("items");
  });

  it("GETs today's orders at /accounts/{n}/orders/live and returns the items array", async () => {
    const fixture = loadFixture("tastytrade_get_live_orders") as {
      items: Array<Record<string, unknown>>;
    };

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/live`,
          method: "GET",
          reply: {
            raw: true,
            data: {
              data: fixture,
              pagination: {
                "total-pages": 1,
                "total-items": fixture.items.length,
              },
            },
          },
        },
      ],
    });

    const result = (await callOk(h, "tastytrade_get_live_orders", {
      account_number: ACCT,
    })) as Array<Record<string, unknown>>;

    expect(trace(h)).toEqual([`GET /accounts/${ACCT}/orders/live`]);
    expect(result).toEqual(fixture.items);
    expect(result.length).toBeGreaterThan(0);
  });
});

describe("customer-level order tools", () => {
  it("search_customer_orders GETs /customers/{id}/orders with account-numbers[] + status[]", async () => {
    jest.spyOn(Date, "now").mockReturnValue(PINNED_NOW);
    const fixture = loadFixture("tastytrade_search_customer_orders") as {
      items: Array<Record<string, unknown>>;
    };

    h = await createHarness({
      routes: [pagedRoute("/customers/me/orders", fixture)],
    });

    const result = await callOk(h, "tastytrade_search_customer_orders", {
      // `customer_id` is not an argument. The
      // customer is pinned to the authenticated one, so the value that would
      // be passed here has nothing to select.
      account_numbers: [ACCT, "5WX00002"],
      status: ["Live"],
      underlying_symbol: "AAPL",
      per_page: 10,
    });

    const req = requestFor(h, "GET", "/customers/me/orders");
    expect(req.params).toEqual({
      "account-numbers[]": [ACCT, "5WX00002"],
      "status[]": ["Live"],
      "underlying-symbol": "AAPL",
      "per-page": 10,
      "start-date": DEFAULT_START_DATE,
    });
    expectKebabOnly(req);
    expect(result).toEqual({
      items: fixture.items,
      complete: true,
      total_items: fixture.items.length,
      total_pages: 1,
      page_offset: 0,
      per_page: 10,
      next_page_offset: null,
    });
  });

  // Was "defaults customer_id to 'me'". It is pinned
  // now, not defaulted: a default is a value a caller can replace.
  it("search_customer_orders always addresses the authenticated customer", async () => {
    h = await createHarness({
      routes: [pagedRoute("/customers/me/orders", { items: [] })],
    });

    await callOk(h, "tastytrade_search_customer_orders", {
      start_date: "2026-06-01",
    });

    expect(trace(h)).toEqual(["GET /customers/me/orders"]);
    expect(h.lastRequest()?.params).toEqual({
      "start-date": "2026-06-01",
      "per-page": 200,
      "page-offset": 0,
    });
  });

  // This test would route `/customers/12345/orders/live`
  // and pass `customer_id: "12345"` — it was the pin on the defect: a
  // caller-chosen customer id became a path segment under the operator's
  // bearer. The customer is now the authenticated one and the argument is gone,
  // so the route is `/customers/me/...` and a value like "12345" is refused
  // nowhere because there is nowhere to put it.
  it("get_customer_live_orders GETs /customers/me/orders/live with account-numbers[] and pages at 200", async () => {
    const fixture = loadFixture("tastytrade_get_customer_live_orders") as {
      items: Array<Record<string, unknown>>;
    };

    h = await createHarness({
      routes: [
        {
          matcher: "/customers/me/orders/live",
          method: "GET",
          reply: {
            raw: true,
            data: {
              data: fixture,
              pagination: {
                "total-pages": 1,
                "total-items": fixture.items.length,
              },
            },
          },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_customer_live_orders", {
      account_numbers: [ACCT],
    });

    const req = requestFor(h, "GET", "/customers/me/orders/live");
    // The tool's schema exposes only account_numbers, so no date/status
    // filters leak in; the client adds only its own paging.
    expect(req.params).toEqual({
      "account-numbers[]": [ACCT],
      "per-page": 200,
      "page-offset": 0,
    });
    expectKebabOnly(req);
    expect(result).toEqual(fixture.items);
  });
});

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

describe("positions: tastytrade_get_positions / tastytrade_get_position", () => {
  const POSITIONS = [
    {
      "account-number": ACCT,
      symbol: "AAPL",
      "instrument-type": "Equity",
      "underlying-symbol": "AAPL",
      quantity: 10,
      "quantity-direction": "Long",
      "mark-price": "201.5",
    },
    {
      "account-number": ACCT,
      symbol: "SPY",
      "instrument-type": "Equity",
      "underlying-symbol": "SPY",
      quantity: 1,
      "quantity-direction": "Long",
      "mark-price": "601.2",
    },
  ];

  it("GETs /accounts/{n}/positions with every filter kebab-cased", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/positions`,
          method: "GET",
          reply: { data: { items: POSITIONS } },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_positions", {
      account_number: ACCT,
      symbol: "AAPL",
      underlying_symbol: ["AAPL", "SPY"],
      instrument_type: "Equity Option",
      include_closed_positions: false,
      net_positions: true,
      underlying_product_code: "ES",
    });

    const req = requestFor(h, "GET", `/accounts/${ACCT}/positions`);
    expect(req.params).toEqual({
      symbol: "AAPL",
      "underlying-symbol": ["AAPL", "SPY"],
      "instrument-type": "Equity Option",
      "include-closed-positions": false,
      "include-marks": true,
      "net-positions": true,
      "underlying-product-code": "ES",
    });
    expectKebabOnly(req);
    expect(result).toEqual(POSITIONS);
  });

  it("defaults include-marks to true and forwards an explicit false", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/positions`,
          method: "GET",
          reply: { data: { items: POSITIONS } },
        },
      ],
    });

    await callOk(h, "tastytrade_get_positions", { account_number: ACCT });
    expect(h.lastRequest()?.params).toEqual({ "include-marks": true });

    // /accounts/{n}/positions is capped at 1 request/second and this test calls
    // it twice. Reset rather than sleep: the subject is parameter forwarding.
    _resetRateLimitsForTest();

    await callOk(h, "tastytrade_get_positions", {
      account_number: ACCT,
      include_marks: false,
    });
    expect(h.lastRequest()?.params).toEqual({ "include-marks": false });
  });

  it("get_position filters the list endpoint client-side (there is no per-symbol path)", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/positions`,
          method: "GET",
          reply: { data: { items: POSITIONS } },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_position", {
      account_number: ACCT,
      symbol: "SPY",
    });

    // Same collection endpoint, narrowed by query params, then matched in
    // process — asserting the path proves no /positions/{symbol} is invented.
    expect(trace(h)).toEqual([`GET /accounts/${ACCT}/positions`]);
    const req = h.lastRequest()!;
    expect(req.params).toEqual({ symbol: "SPY", "include-marks": true });
    expectKebabOnly(req);
    expect(result).toEqual(POSITIONS[1]);
  });

  it("get_position reports not_found when the account does not hold the symbol", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/positions`,
          method: "GET",
          reply: { data: { items: [POSITIONS[0]] } },
        },
      ],
    });

    const err = await callError(h, "tastytrade_get_position", {
      account_number: ACCT,
      symbol: "TSLA",
    });

    expect(err.code).toBe("not_found");
    expect(err.message).toContain("TSLA");
  });
});

// ---------------------------------------------------------------------------
// Margin & limits
// ---------------------------------------------------------------------------

describe("margin & position limits", () => {
  it("get_position_limit GETs /accounts/{n}/position-limit", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/position-limit`,
          method: "GET",
          reply: { data: POSITION_LIMIT },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_position_limit", {
      account_number: ACCT,
    });

    expect(trace(h)).toEqual([`GET /accounts/${ACCT}/position-limit`]);
    expect(h.lastRequest()?.params).toEqual({});
    expect(result).toEqual(POSITION_LIMIT);
  });

  it("get_margin_requirements GETs /accounts/{n}/margin-requirements/{symbol}/effective", async () => {
    const fixture = loadFixture("tastytrade_get_margin_requirements");

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/margin-requirements/AAPL/effective`,
          method: "GET",
          reply: { data: fixture },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_margin_requirements", {
      account_number: ACCT,
      symbol: "AAPL",
    });

    expect(trace(h)).toEqual([
      `GET /accounts/${ACCT}/margin-requirements/AAPL/effective`,
    ]);
    expect(result).toEqual(fixture);
    expect(result).toHaveProperty("underlying-symbol", "AAPL");
  });

  it("get_margin_requirements encodes a `/` in the underlying symbol", async () => {
    h = await createHarness({
      routes: [
        { matcher: /\/margin-requirements\//, method: "GET", reply: {} },
      ],
    });

    await callOk(h, "tastytrade_get_margin_requirements", {
      account_number: ACCT,
      symbol: "BRK/B",
    });

    // Equity symbols may contain a `/` (BRK/A, BRK/B — api-overview.md).
    // Unencoded, `BRK/B` splits into two segments and pushes `/effective` one
    // level too deep, so the documented
    // `/accounts/{n}/margin-requirements/{symbol}/effective` route stops
    // matching and the call silently addresses nothing. Same bug the option
    // chains and `get_instrument` already had; this endpoint's encoding was
    // the last one in this group with no test behind it.
    const url = h.lastRequest()!.url;
    expect(url).toBe(`/accounts/${ACCT}/margin-requirements/BRK%2FB/effective`);
    expect(url.split("/")).toHaveLength(6);
  });

  it("get_margin_config GETs the unauthenticated public configuration path", async () => {
    const fixture = loadFixture("tastytrade_get_margin_config");

    h = await createHarness({
      routes: [
        {
          matcher: "/margin-requirements-public-configuration",
          method: "GET",
          reply: { data: fixture },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_margin_config", {});

    expect(trace(h)).toEqual(["GET /margin-requirements-public-configuration"]);
    expect(result).toEqual(fixture);
    expect(result).toHaveProperty("risk-free-rate");
  });

  it("dry_run_margin_impact POSTs /margin/accounts/{n}/dry-run and issues no token", async () => {
    const reply = {
      "buying-power-effect": {
        "change-in-margin-requirement": "201.5",
        "change-in-buying-power": "-201.5",
        "change-in-buying-power-effect": "Debit",
        "is-spread": false,
      },
      "margin-requirement": "201.5",
    };

    h = await createHarness({
      routes: [
        {
          matcher: `/margin/accounts/${ACCT}/dry-run`,
          method: "POST",
          reply: { data: reply },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_dry_run_margin_impact", {
      account_number: ACCT,
      underlying_symbol: "AAPL",
      order_type: "Limit",
      time_in_force: "GTD",
      price: "201.50",
      price_effect: "Debit",
      stop_trigger: "200.00",
      gtc_date: "2026-12-31",
      replaces_order_id: "1075261",
      legs: [
        {
          symbol: "AAPL",
          instrument_type: "Equity",
          action: "Buy to Open",
          quantity: "1",
          remaining_quantity: "1",
        },
      ],
    });

    const req = requestFor(h, "POST", `/margin/accounts/${ACCT}/dry-run`);
    // This endpoint is the one order-shaped body that repeats the account
    // number *inside* the payload as well as in the path.
    expect(req.body).toEqual({
      "account-number": ACCT,
      "underlying-symbol": "AAPL",
      "order-type": "Limit",
      "time-in-force": "GTD",
      price: "201.50",
      "price-effect": "Debit",
      "stop-trigger": "200.00",
      "gtc-date": "2026-12-31",
      "replaces-order-id": "1075261",
      legs: [
        {
          symbol: "AAPL",
          "instrument-type": "Equity",
          action: "Buy to Open",
          quantity: "1",
          "remaining-quantity": "1",
        },
      ],
    });
    expectKebabOnly(req);

    // Margin-only pre-flight: unlike dry_run_order it grants no authority to
    // place anything, so no confirmation_token comes back.
    expect(result).toEqual(reply);
    expect(result).not.toHaveProperty("confirmation_token");
  });
});

// ---------------------------------------------------------------------------
// Single orders — dry-run / place / cancel / edit / replace
// ---------------------------------------------------------------------------

const ORDER_ARGS = {
  account_number: ACCT,
  order_type: "Limit",
  time_in_force: "Day",
  price: "1.02",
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

/** The kebab-case body buildOrderBody() must produce from ORDER_ARGS. */
const ORDER_BODY = {
  "time-in-force": "Day",
  "order-type": "Limit",
  source: MCP_ORDER_SOURCE,
  "automated-source": false,
  price: "1.02",
  "price-effect": "Debit",
  legs: [
    {
      "instrument-type": "Equity",
      symbol: "AAPL",
      action: "Buy to Open",
      quantity: 1,
    },
  ],
};

const DRY_RUN_ORDER_REPLY = {
  order: {
    "account-number": ACCT,
    "order-type": "Limit",
    price: "1.02",
    "price-effect": "Debit",
    size: 1,
    status: "Received",
    "time-in-force": "Day",
    "underlying-symbol": "AAPL",
    legs: [
      {
        action: "Buy to Open",
        "instrument-type": "Equity",
        quantity: 1,
        symbol: "AAPL",
        fills: [],
      },
    ],
  },
  warnings: [
    {
      code: "tif.next_valid_session",
      message: "Your order will begin working during next valid session.",
    },
  ],
  "buying-power-effect": {
    "change-in-buying-power": "1.021",
    "change-in-buying-power-effect": "Debit",
    "current-buying-power": "1000000.0",
    "new-buying-power": "999998.979",
    "is-spread": false,
    impact: "1.021",
    effect: "Debit",
  },
  "fee-calculation": { "total-fees": "0.001", "total-fees-effect": "Debit" },
};

describe("single order: dry_run_order -> place_order", () => {
  it("dry_run_order POSTs /accounts/{n}/orders/dry-run and issues a token", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_ORDER_REPLY },
        },
      ],
    });

    const result = (await callOk(
      h,
      "tastytrade_dry_run_order",
      ORDER_ARGS,
    )) as {
      confirmation_token: string;
      upstream: { order: unknown };
    };

    const req = requestFor(h, "POST", `/accounts/${ACCT}/orders/dry-run`);
    expect(req.body).toEqual(ORDER_BODY);
    expectKebabOnly(req);

    // The unwrapped dry-run payload, plus the token the place tool will need.
    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect(result.upstream.order).toEqual(DRY_RUN_ORDER_REPLY.order);
    expect(typeof result.confirmation_token).toBe("string");
    expect(result.confirmation_token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("omits price / price-effect entirely for a Market order", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_ORDER_REPLY },
        },
      ],
    });

    await callOk(h, "tastytrade_dry_run_order", {
      account_number: ACCT,
      order_type: "Market",
      time_in_force: "Day",
      legs: ORDER_ARGS.legs,
    });

    expect(h.lastRequest()?.body).toEqual({
      "time-in-force": "Day",
      "order-type": "Market",
      source: MCP_ORDER_SOURCE,
      "automated-source": false,
      legs: ORDER_BODY.legs,
    });
  });

  it("place_order POSTs /accounts/{n}/orders with the token's exact body", async () => {
    const placed = {
      order: { ...DRY_RUN_ORDER_REPLY.order, id: 1075999, status: "Routed" },
      warnings: [],
      "buying-power-effect": DRY_RUN_ORDER_REPLY["buying-power-effect"],
    };

    h = await createHarness({
      routes: [
        ...sanityRoutes(),
        {
          matcher: `/accounts/${ACCT}/orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_ORDER_REPLY },
        },
        {
          matcher: `/accounts/${ACCT}/orders`,
          method: "POST",
          reply: { data: placed },
        },
      ],
    });

    const dry = (await callOk(h, "tastytrade_dry_run_order", ORDER_ARGS)) as {
      confirmation_token: string;
    };
    const result = (await callOk(h, "tastytrade_place_order", {
      ...ORDER_ARGS,
      confirmation_token: dry.confirmation_token,
    })) as {
      upstream: { order: Record<string, unknown> };
      sanity_warnings: string[];
      upstream_notes: string[];
    };

    // The full round trip: pre-flight, the three sanity reads, then the live
    // POST. The instrument read is the tick check fetching the price increment
    // published for the leg's underlying.
    expect(trace(h)).toEqual([
      `POST /accounts/${ACCT}/orders/dry-run`,
      `GET /accounts/${ACCT}/position-limit`,
      `GET /instruments/equities/AAPL`,
      `GET /accounts/${ACCT}/trading-status`,
      `POST /accounts/${ACCT}/orders`,
    ]);

    const live = requestFor(h, "POST", `/accounts/${ACCT}/orders`);
    // Identical to the dry-run body — that tuple is what the argsHash binds.
    expect(live.body).toEqual(ORDER_BODY);
    expect(live.body).toEqual(
      requestFor(h, "POST", `/accounts/${ACCT}/orders/dry-run`).body,
    );
    expectKebabOnly(live);

    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect(result.upstream.order.id).toBe(1075999);
    // Soft dry-run warnings are still surfaced alongside
    // the placed order, but under an upstream name — the broker wrote them, and
    // `sanity_warnings` is now this server's own verdict and nothing else.
    expect(result.upstream_notes).toEqual([
      "Your order will begin working during next valid session.",
    ]);
    expect(result.sanity_warnings).toEqual([]);
  });

  it("place_order logs nothing — the live order body never reaches stderr", async () => {
    h = await createHarness({
      routes: [
        ...sanityRoutes(),
        {
          matcher: `/accounts/${ACCT}/orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_ORDER_REPLY },
        },
        {
          matcher: `/accounts/${ACCT}/orders`,
          method: "POST",
          reply: { data: { order: DRY_RUN_ORDER_REPLY.order } },
        },
      ],
    });

    const dry = (await callOk(h, "tastytrade_dry_run_order", ORDER_ARGS)) as {
      confirmation_token: string;
    };

    // Spy AFTER construction: the startup banners (live-API warning,
    // read-only notice) are deliberate one-time logs and are not what this
    // test is about. What matters is that dispatching a real order emits
    // nothing.
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    let logged: string[];
    try {
      await callOk(h, "tastytrade_place_order", {
        ...ORDER_ARGS,
        confirmation_token: dry.confirmation_token,
      });
      // Snapshot the calls BEFORE restoring: mockRestore() also resets the
      // recorded calls, so reading spy.mock.calls afterwards would always find
      // an empty list and this assertion could never fail.
      logged = spy.mock.calls.map((c) => c.map(String).join(" "));
    } finally {
      spy.mockRestore();
    }

    // placeOrder() would open with an unconditional
    // `console.error(JSON.stringify(orderData))` — the only console.* call in
    // the whole ~1000-line client — dumping every live order body (symbols,
    // actions, quantities, prices) into whatever aggregates stderr, with no
    // sibling in dryRunOrder / placeComplexOrder / replaceOrder / editOrder.
    expect(logged).toEqual([]);
    expect(logged.join("\n")).not.toContain(ORDER_BODY.legs[0].symbol);
  });

  it("refuses place_order with dry_run_required before any request leaves", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders`,
          method: "POST",
          reply: { data: {} },
        },
      ],
    });

    const err = await callError(h, "tastytrade_place_order", {
      ...ORDER_ARGS,
      confirmation_token: "00000000-0000-0000-0000-000000000000",
    });

    expect(err.code).toBe("dry_run_required");
    // The gate is closed upstream of HTTP: nothing at all was sent.
    expect(trace(h)).toEqual([]);
  });
});

describe("single order: external_identifier", () => {
  const DRY_RUN_URL = `/accounts/${ACCT}/orders/dry-run`;
  const ORDERS_URL = `/accounts/${ACCT}/orders`;
  const PLACED_ID = 1075999;
  const WITH_ID = { ...ORDER_ARGS, external_identifier: "intent-A" };

  /** The order as tastytrade returns it once it has been sent an identifier. */
  const ECHOED_ORDER = {
    ...DRY_RUN_ORDER_REPLY.order,
    id: PLACED_ID,
    status: "Routed",
    "external-identifier": "intent-A",
  };

  function placeRoutes(): Route[] {
    return [
      ...sanityRoutes(),
      {
        matcher: DRY_RUN_URL,
        method: "POST",
        reply: { data: DRY_RUN_ORDER_REPLY },
      },
      {
        matcher: ORDERS_URL,
        method: "POST",
        reply: { data: { order: ECHOED_ORDER, warnings: [] } },
      },
      {
        matcher: `${ORDERS_URL}/${PLACED_ID}`,
        method: "GET",
        reply: { data: ECHOED_ORDER },
      },
    ];
  }

  async function tokenFor(harness: Harness, args: object): Promise<string> {
    const dry = (await callOk(
      harness,
      "tastytrade_dry_run_order",
      args as Record<string, unknown>,
    )) as { confirmation_token: string };
    expect(typeof dry.confirmation_token).toBe("string");
    return dry.confirmation_token;
  }

  it("sends external-identifier on both the dry-run and the live body", async () => {
    h = await createHarness({ routes: placeRoutes() });

    const token = await tokenFor(h, WITH_ID);
    await callOk(h, "tastytrade_place_order", {
      ...WITH_ID,
      confirmation_token: token,
    });

    const dry = requestFor(h, "POST", DRY_RUN_URL);
    const live = requestFor(h, "POST", ORDERS_URL);
    expect(dry.body).toEqual({
      ...ORDER_BODY,
      "external-identifier": "intent-A",
    });
    expect(live.body).toEqual(dry.body);
    expectKebabOnly(live);
  });

  it("returns the echoed identifier on the placed order and on get_order", async () => {
    h = await createHarness({ routes: placeRoutes() });

    const token = await tokenFor(h, WITH_ID);
    const placed = (await callOk(h, "tastytrade_place_order", {
      ...WITH_ID,
      confirmation_token: token,
    })) as { upstream: { order: Record<string, unknown> } };
    const read = (await callOk(h, "tastytrade_get_order", {
      account_number: ACCT,
      order_id: String(PLACED_ID),
    })) as Record<string, unknown>;

    expect(placed.upstream.order["external-identifier"]).toBe("intent-A");
    expect(read["external-identifier"]).toBe("intent-A");
  });

  it("accepts a 64-character identifier and sends it unchanged on both bodies", async () => {
    h = await createHarness({ routes: placeRoutes() });
    const longest = "0123456789abcdef".repeat(4);
    expect(longest).toHaveLength(64);
    const args = { ...ORDER_ARGS, external_identifier: longest };

    const token = await tokenFor(h, args);
    await callOk(h, "tastytrade_place_order", {
      ...args,
      confirmation_token: token,
    });

    for (const url of [DRY_RUN_URL, ORDERS_URL]) {
      const body = requestFor(h, "POST", url).body as Record<string, unknown>;
      expect(body["external-identifier"]).toBe(longest);
    }
  });

  it("accepts each allowed punctuation mark", async () => {
    h = await createHarness({ routes: placeRoutes() });

    await callOk(h, "tastytrade_dry_run_order", {
      ...ORDER_ARGS,
      external_identifier: "A.b_C:d-9",
    });

    const body = requestFor(h, "POST", DRY_RUN_URL).body as Record<
      string,
      unknown
    >;
    expect(body["external-identifier"]).toBe("A.b_C:d-9");
  });

  /** Every printable ASCII character outside A-Z, a-z, 0-9, '.', '_', ':', '-'. */
  const OUTSIDE_THE_SET = Array.from({ length: 0x7f - 0x20 }, (_, i) =>
    String.fromCharCode(0x20 + i),
  ).filter(
    (c) =>
      !"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-".includes(
        c,
      ),
  );

  it("refuses every other printable ASCII character before any request", async () => {
    // A floor, so an empty list cannot pass this vacuously.
    expect(OUTSIDE_THE_SET.length).toBe(29);
    h = await createHarness({ routes: placeRoutes() });

    const notRefused: string[] = [];
    for (const c of OUTSIDE_THE_SET) {
      const err = await callError(h, "tastytrade_dry_run_order", {
        ...ORDER_ARGS,
        external_identifier: `a${c}b`,
      }).catch(() => null);
      if (
        err?.code !== "validation" ||
        !/external_identifier/.test(err.message)
      )
        notRefused.push(c);
    }

    expect(notRefused).toEqual([]);
    expect(trace(h)).toEqual([]);
  });

  const BAD_IDENTIFIERS: Array<[string, unknown]> = [
    ["empty", ""],
    ["containing a space", "a b"],
    ["65 characters long", "x".repeat(65)],
    ["null", null],
    ["a number", 42],
    ["containing a newline", "a\nb"],
    ["containing <", "a<b"],
    ['containing "', 'a"b'],
    ["containing {", "a{b"],
  ];

  it.each(BAD_IDENTIFIERS)(
    "dry_run_order refuses an identifier that is %s before any request",
    async (_label, value) => {
      h = await createHarness({ routes: placeRoutes() });

      const err = await callError(h, "tastytrade_dry_run_order", {
        ...ORDER_ARGS,
        external_identifier: value,
      });

      expect(err.code).toBe("validation");
      expect(err.message).toMatch(/external_identifier/);
      expect(trace(h)).toEqual([]);
    },
  );

  it.each(BAD_IDENTIFIERS)(
    "place_order refuses an identifier that is %s without spending the token",
    async (_label, value) => {
      h = await createHarness({ routes: placeRoutes() });

      const token = await tokenFor(h, WITH_ID);
      const err = await callError(h, "tastytrade_place_order", {
        ...ORDER_ARGS,
        external_identifier: value,
        confirmation_token: token,
      });
      expect(err.code).toBe("validation");
      expect(err.message).toMatch(/external_identifier/);
      expect(trace(h)).toEqual([`POST ${DRY_RUN_URL}`]);

      // The refusal ran before the token was consumed, so the same token
      // still places the order the dry-run approved.
      await callOk(h, "tastytrade_place_order", {
        ...WITH_ID,
        confirmation_token: token,
      });
      expect(trace(h)).toContain(`POST ${ORDERS_URL}`);
    },
  );

  it.each(["tastytrade_dry_run_order", "tastytrade_place_order"])(
    "%s advertises exactly the limits the server enforces",
    async (tool) => {
      // The runtime check reads these same limits, so a widened schema would
      // widen both and pass every runtime test. These values pin the schema.
      h = await createHarness();
      const { tools } = await h.client.listTools();
      const schema = tools.find((t) => t.name === tool)?.inputSchema as {
        properties?: Record<string, any>;
      };
      const property = schema?.properties?.external_identifier;
      expect(property).toBeDefined();
      const validate = new AjvJsonSchemaValidator().getValidator(property);
      const passes = (v: unknown) => validate(v).valid;

      const allowed = ["a", "A.b_C:d-9", "0123456789abcdef".repeat(4)];
      expect(allowed.filter((v) => !passes(v))).toEqual([]);
      const refused = [
        "x".repeat(65),
        "aéb",
        ...OUTSIDE_THE_SET.map((c) => `a${c}b`),
        ...BAD_IDENTIFIERS.map(([, v]) => v),
      ];
      expect(refused.filter(passes)).toEqual([]);
      expect(property.description).toContain(
        `${property.minLength}-${property.maxLength} characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'`,
      );
    },
  );

  it("tells a repeat of a place_order that already used its token to read live orders before any new dry-run", async () => {
    // The caller's own request timer can fire after the order was sent. The
    // order is placed, the caller never sees it, and repeats the same call.
    h = await createHarness({ routes: placeRoutes() });
    const token = await tokenFor(h, WITH_ID);
    const args = { ...WITH_ID, confirmation_token: token };
    await callOk(h, "tastytrade_place_order", args);

    const err = (await callError(h, "tastytrade_place_order", args)) as {
      code: string;
      message: string;
      retryable?: boolean;
      hint?: string;
    };
    const hint = err.hint ?? "";

    expect(err.code).toBe("dry_run_required");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("the order may already have been placed");
    expect(hint).toMatch(
      /^First read tastytrade_get_live_orders for this account and look for the order, by the external_identifier you sent/,
    );
    expect(hint.indexOf("tastytrade_get_live_orders")).toBeLessThan(
      hint.indexOf("tastytrade_dry_run_order"),
    );
    expect(`${err.message} ${hint}`).not.toMatch(
      /never issued|expired|no record/,
    );
    // The repeat sent nothing.
    expect(trace(h).filter((t) => t === `POST ${ORDERS_URL}`)).toHaveLength(1);
  });

  it("place_order says the token is not an idempotency key, and names the identifier", async () => {
    // The token stops one token being replayed and nothing more. tastytrade
    // does not deduplicate orders, so an agent that reads a fresh token as a
    // retry guard can place the same order twice. The advertised description
    // must say that, and say what to send instead.
    h = await createHarness();
    const { tools } = await h.client.listTools();
    const description =
      tools.find((t) => t.name === "tastytrade_place_order")?.description ?? "";

    const sentences = description
      .split(/(?<=\.)\s+/)
      .filter((s) => /idempotency key/i.test(s));
    expect(sentences).toHaveLength(1);
    const [sentence] = sentences;
    expect(sentence).toMatch(/\bis NOT an idempotency key\b/);
    expect(sentence).toMatch(/\btastytrade does not deduplicate orders\b/);
    expect(sentence).toMatch(
      /a fresh dry-run plus place submits a second order/,
    );
    expect(sentence).toMatch(
      /pass a unique `external_identifier` per intended order/,
    );
  });
});

describe("single order: cancel", () => {
  it("cancel_order DELETEs /accounts/{n}/orders/{id} with no token required", async () => {
    const cancelled = {
      ...DRY_RUN_ORDER_REPLY.order,
      id: Number(ORDER_ID),
      status: "Cancelled",
      cancellable: false,
    };

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}`,
          method: "DELETE",
          reply: { data: cancelled },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_cancel_order", {
      account_number: ACCT,
      order_id: ORDER_ID,
    });

    // Cancels reduce risk, so this destructive tool takes no confirmation token.
    expect(trace(h)).toEqual([`DELETE /accounts/${ACCT}/orders/${ORDER_ID}`]);
    expect(h.lastRequest()?.body).toBeUndefined();
    expect(result).toEqual(cancelled);
    expect(result).toHaveProperty("status", "Cancelled");
  });
});

describe("single order: dry_run_replace_order -> replace_order", () => {
  const REPLACE_ARGS = {
    account_number: ACCT,
    order_id: ORDER_ID,
    order_type: "Limit",
    time_in_force: "GTD",
    price: "1.05",
    price_effect: "Debit",
    stop_trigger: "1.00",
    gtc_date: "2026-12-31",
  };

  /** buildReplaceBody(): a full order body MINUS legs (the API retains them). */
  const REPLACE_BODY = {
    "order-type": "Limit",
    "time-in-force": "GTD",
    source: MCP_ORDER_SOURCE,
    "automated-source": false,
    price: "1.05",
    "price-effect": "Debit",
    "stop-trigger": "1.00",
    "gtc-date": "2026-12-31",
  };

  const DRY_RUN_REPLACE_REPLY = {
    order: { ...DRY_RUN_ORDER_REPLY.order, price: "1.05" },
    warnings: [],
    "buying-power-effect": DRY_RUN_ORDER_REPLY["buying-power-effect"],
  };

  it("dry-runs at POST /accounts/{n}/orders/{id}/dry-run without legs", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_REPLACE_REPLY },
        },
      ],
    });

    const result = (await callOk(
      h,
      "tastytrade_dry_run_replace_order",
      REPLACE_ARGS,
    )) as { confirmation_token: string; upstream: { order: unknown } };

    const req = requestFor(
      h,
      "POST",
      `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
    );
    expect(req.body).toEqual(REPLACE_BODY);
    expect(req.body).not.toHaveProperty("legs");
    expectKebabOnly(req);
    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect(result.upstream.order).toEqual(DRY_RUN_REPLACE_REPLY.order);
    expect(typeof result.confirmation_token).toBe("string");
  });

  it("replace_order PUTs /accounts/{n}/orders/{id} with the identical body", async () => {
    const replaced = {
      ...DRY_RUN_ORDER_REPLY.order,
      id: 1076000,
      price: "1.05",
    };

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_REPLACE_REPLY },
        },
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}`,
          method: "PUT",
          reply: { data: replaced },
        },
        accountStateRoute(),
      ],
    });

    const dry = (await callOk(
      h,
      "tastytrade_dry_run_replace_order",
      REPLACE_ARGS,
    )) as { confirmation_token: string };
    const result = await callOk(h, "tastytrade_replace_order", {
      ...REPLACE_ARGS,
      confirmation_token: dry.confirmation_token,
    });

    // Replace re-checks the STORED dry-run and then reads
    // the account state, because `is-frozen` is a HARD BLOCK that needs no legs
    // — this route would submit to a frozen account that place_order refused.
    // The POSITION-LIMIT read is still absent, and deliberately: it would fetch
    // ceilings this legless body has nothing to compare against.
    expect(trace(h)).toEqual([
      `POST /accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
      `GET /accounts/${ACCT}/trading-status`,
      `PUT /accounts/${ACCT}/orders/${ORDER_ID}`,
    ]);
    const live = requestFor(h, "PUT", `/accounts/${ACCT}/orders/${ORDER_ID}`);
    expect(live.body).toEqual(REPLACE_BODY);
    expectKebabOnly(live);
    // The replacement Order, with the soft warnings the checks produced
    // appended the way place_order appends them.
    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect((result as { upstream: unknown }).upstream).toMatchObject(replaced);
    expect((result as { sanity_warnings: string[] }).sanity_warnings).toEqual(
      [],
    );
  });
});

describe("single order: dry_run_edit_order -> edit_order", () => {
  const EDIT_ARGS = {
    account_number: ACCT,
    order_id: ORDER_ID,
    order_type: "Limit",
    time_in_force: "Day",
    price: "1.10",
    price_effect: "Credit",
  };

  /**
   * buildEditBody(): only the fields the caller set, kebab-cased — plus the
   * server-side `source`, which PATCH /orders/{id} accepts as part of the
   * partial order body.
   */
  const EDIT_BODY = {
    source: MCP_ORDER_SOURCE,
    "automated-source": false,
    "order-type": "Limit",
    price: "1.10",
    "price-effect": "Credit",
    "time-in-force": "Day",
  };

  const DRY_RUN_EDIT_REPLY = {
    order: { ...DRY_RUN_ORDER_REPLY.order, price: "1.10" },
    warnings: [],
    "buying-power-effect": DRY_RUN_ORDER_REPLY["buying-power-effect"],
  };

  it("shares the replace dry-run endpoint but binds a different action", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_EDIT_REPLY },
        },
      ],
    });

    const result = (await callOk(
      h,
      "tastytrade_dry_run_edit_order",
      EDIT_ARGS,
    )) as { confirmation_token: string; upstream: { order: unknown } };

    // Same POST path as dry_run_replace_order — the difference is the token's
    // bound action ("edit_order" vs "replace_order"), not the HTTP call.
    const req = requestFor(
      h,
      "POST",
      `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
    );
    expect(req.body).toEqual(EDIT_BODY);
    expectKebabOnly(req);
    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect(result.upstream.order).toEqual(DRY_RUN_EDIT_REPLY.order);
    expect(typeof result.confirmation_token).toBe("string");
  });

  it("edit_order PATCHes /accounts/{n}/orders/{id} with the identical partial body", async () => {
    const edited = { ...DRY_RUN_ORDER_REPLY.order, id: 1076001, price: "1.10" };

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_EDIT_REPLY },
        },
        {
          matcher: `/accounts/${ACCT}/orders/${ORDER_ID}`,
          method: "PATCH",
          reply: { data: edited },
        },
        accountStateRoute(),
      ],
    });

    const dry = (await callOk(
      h,
      "tastytrade_dry_run_edit_order",
      EDIT_ARGS,
    )) as { confirmation_token: string };
    const result = await callOk(h, "tastytrade_edit_order", {
      ...EDIT_ARGS,
      confirmation_token: dry.confirmation_token,
    });

    // The account-state read, for the reason spelled out
    // on the replace test above.
    expect(trace(h)).toEqual([
      `POST /accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
      `GET /accounts/${ACCT}/trading-status`,
      `PATCH /accounts/${ACCT}/orders/${ORDER_ID}`,
    ]);
    const live = requestFor(h, "PATCH", `/accounts/${ACCT}/orders/${ORDER_ID}`);
    expect(live.body).toEqual(EDIT_BODY);
    expectKebabOnly(live);
    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect((result as { upstream: unknown }).upstream).toMatchObject(edited);
    expect((result as { sanity_warnings: string[] }).sanity_warnings).toEqual(
      [],
    );
  });
});

// ---------------------------------------------------------------------------
// Complex orders
// ---------------------------------------------------------------------------

describe("complex order reads", () => {
  const COMPLEX_ORDER = (
    loadFixture("tastytrade_dry_run_complex_order") as {
      "complex-order": Record<string, unknown>;
    }
  )["complex-order"];
  // A listed complex order carries its id; the dry-run's has none yet.
  const LISTED = { id: Number(COMPLEX_ID), ...COMPLEX_ORDER };

  it("get_complex_orders GETs /accounts/{n}/complex-orders with kebab pagination", async () => {
    h = await createHarness({
      routes: [
        pagedRoute(`/accounts/${ACCT}/complex-orders`, { items: [LISTED] }),
      ],
    });

    const result = await callOk(h, "tastytrade_get_complex_orders", {
      account_number: ACCT,
      page_offset: 0,
      per_page: 50,
    });

    const req = requestFor(h, "GET", `/accounts/${ACCT}/complex-orders`);
    expect(req.params).toEqual({ "page-offset": 0, "per-page": 50 });
    expectKebabOnly(req);
    expect(result).toEqual({
      items: [LISTED],
      complete: true,
      total_items: 1,
      total_pages: 1,
      page_offset: 0,
      per_page: 50,
      next_page_offset: null,
    });
  });

  it("get_live_complex_orders GETs /accounts/{n}/complex-orders/live", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/live`,
          method: "GET",
          reply: { data: { items: [LISTED] } },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_live_complex_orders", {
      account_number: ACCT,
    });

    expect(trace(h)).toEqual([`GET /accounts/${ACCT}/complex-orders/live`]);
    expect(h.lastRequest()?.params).toEqual({});
    expect(result).toEqual([LISTED]);
  });

  it("get_complex_order GETs /accounts/{n}/complex-orders/{id} and unwraps to the object", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
          method: "GET",
          reply: { data: COMPLEX_ORDER },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_get_complex_order", {
      account_number: ACCT,
      complex_order_id: COMPLEX_ID,
    });

    expect(trace(h)).toEqual([
      `GET /accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
    ]);
    expect(result).toEqual(COMPLEX_ORDER);
    expect(result).toHaveProperty("type", "OCO");
  });
});

describe("complex order: dry_run_complex_order -> place_complex_order", () => {
  const DRY_RUN_COMPLEX_REPLY = loadFixture(
    "tastytrade_dry_run_complex_order",
  ) as Record<string, unknown> & {
    warnings: Array<{ message: string }>;
  };

  const COMPONENT = {
    order_type: "Limit",
    time_in_force: "GTC",
    price: "99999.0",
    price_effect: "Credit",
    legs: [
      {
        symbol: "AAPL",
        instrument_type: "Equity",
        action: "Sell to Close",
        quantity: 1,
      },
    ],
  };

  const COMPONENT_BODY = {
    "order-type": "Limit",
    "time-in-force": "GTC",
    price: "99999.0",
    "price-effect": "Credit",
    legs: [
      {
        "instrument-type": "Equity",
        symbol: "AAPL",
        action: "Sell to Close",
        quantity: 1,
      },
    ],
  };

  /**
   * `source` is deliberately still passed in here even though it is not an
   * input-schema property: it keeps every complex-order round trip in this
   * block doubling as proof that a caller-supplied value never reaches the
   * wire. The dedicated assertions live in the attribution block at the end
   * of the file.
   */
  const OCO_ARGS = {
    account_number: ACCT,
    type: "OCO",
    source: "spoofed-by-the-caller",
    orders: [COMPONENT, { ...COMPONENT, price: "1.0" }],
  };

  const OCO_BODY = {
    type: "OCO",
    source: MCP_ORDER_SOURCE,
    "automated-source": false,
    orders: [COMPONENT_BODY, { ...COMPONENT_BODY, price: "1.0" }],
  };

  it("dry-runs at POST /accounts/{n}/complex-orders/dry-run and issues a token", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_COMPLEX_REPLY },
        },
      ],
    });

    const result = (await callOk(
      h,
      "tastytrade_dry_run_complex_order",
      OCO_ARGS,
    )) as { confirmation_token: string };

    const req = requestFor(
      h,
      "POST",
      `/accounts/${ACCT}/complex-orders/dry-run`,
    );
    expect(req.body).toEqual(OCO_BODY);
    expectKebabOnly(req);
    expect(typeof result.confirmation_token).toBe("string");
    // The recorded fixture carries a (scrubbed, long-dead) confirmation_token
    // field; the freshly issued one must replace it, not be shadowed by it.
    expect(result.confirmation_token).not.toBe(
      DRY_RUN_COMPLEX_REPLY.confirmation_token,
    );
  });

  it("translates an OTOCO trigger_order to a kebab-case trigger-order", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_COMPLEX_REPLY },
        },
      ],
    });

    await callOk(h, "tastytrade_dry_run_complex_order", {
      account_number: ACCT,
      type: "OTOCO",
      trigger_order: {
        order_type: "Limit",
        time_in_force: "Day",
        price: "200.00",
        price_effect: "Debit",
        legs: [
          {
            symbol: "AAPL",
            instrument_type: "Equity",
            action: "Buy to Open",
            quantity: 1,
          },
        ],
      },
      orders: [COMPONENT],
    });

    const req = h.lastRequest()!;
    expect(req.body).toEqual({
      type: "OTOCO",
      source: MCP_ORDER_SOURCE,
      "automated-source": false,
      "trigger-order": {
        "order-type": "Limit",
        "time-in-force": "Day",
        price: "200.00",
        "price-effect": "Debit",
        legs: [
          {
            "instrument-type": "Equity",
            symbol: "AAPL",
            action: "Buy to Open",
            quantity: 1,
          },
        ],
      },
      orders: [COMPONENT_BODY],
    });
    expectKebabOnly(req);
  });

  it("translates the PAIRS ratio fields, including the notional flag", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_COMPLEX_REPLY },
        },
      ],
    });

    await callOk(h, "tastytrade_dry_run_complex_order", {
      account_number: ACCT,
      type: "PAIRS",
      orders: [COMPONENT],
      ratio_price_comparator: "gte",
      ratio_price_threshold: 1.25,
      ratio_price_is_threshold_based_on_notional: true,
    });

    const req = h.lastRequest()!;
    expect(req.body).toEqual({
      type: "PAIRS",
      source: MCP_ORDER_SOURCE,
      "automated-source": false,
      orders: [COMPONENT_BODY],
      "ratio-price-comparator": "gte",
      "ratio-price-threshold": 1.25,
      "ratio-price-is-threshold-based-on-notional": true,
    });
    expectKebabOnly(req);
  });

  it("place_complex_order POSTs /accounts/{n}/complex-orders with the token's body", async () => {
    const placed = {
      "complex-order": {
        ...(DRY_RUN_COMPLEX_REPLY["complex-order"] as Record<string, unknown>),
        id: 56545,
      },
      warnings: [],
    };

    h = await createHarness({
      routes: [
        ...sanityRoutes(),
        {
          matcher: `/accounts/${ACCT}/complex-orders/dry-run`,
          method: "POST",
          reply: { data: DRY_RUN_COMPLEX_REPLY },
        },
        {
          matcher: `/accounts/${ACCT}/complex-orders`,
          method: "POST",
          reply: { data: placed },
        },
      ],
    });

    const dry = (await callOk(
      h,
      "tastytrade_dry_run_complex_order",
      OCO_ARGS,
    )) as { confirmation_token: string };
    const result = (await callOk(h, "tastytrade_place_complex_order", {
      ...OCO_ARGS,
      confirmation_token: dry.confirmation_token,
    })) as {
      upstream: { "complex-order": Record<string, unknown> };
      sanity_warnings: string[];
      upstream_notes: string[];
    };

    expect(trace(h)).toEqual([
      `POST /accounts/${ACCT}/complex-orders/dry-run`,
      `GET /accounts/${ACCT}/position-limit`,
      `GET /accounts/${ACCT}/trading-status`,
      `POST /accounts/${ACCT}/complex-orders`,
    ]);

    const live = requestFor(h, "POST", `/accounts/${ACCT}/complex-orders`);
    expect(live.body).toEqual(OCO_BODY);
    expect(live.body).toEqual(
      requestFor(h, "POST", `/accounts/${ACCT}/complex-orders/dry-run`).body,
    );
    expectKebabOnly(live);

    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect(result.upstream["complex-order"].id).toBe(56545);
    // Every dry-run warning from the recorded payload
    // still reaches the caller — sanity checks flatten legs across
    // trigger-order + orders[] and pass — but in the upstream channel, because
    // the broker wrote them.
    expect(result.upstream_notes).toEqual(
      DRY_RUN_COMPLEX_REPLY.warnings.map((w) => w.message),
    );
    expect(result.sanity_warnings).toEqual([]);
  });
});

/**
 * The smallest dry-run reply that is still a dry-run.
 *
 * `{warnings: []}` would do here, and it does not any more: `isCleanDryRun`
 * now requires the payload to describe an order — an `order`, a
 * `complex-order`, or a `buying-power-effect` — before it will mint a
 * confirmation token, because "the broker did not complain" is not the same
 * claim as "the broker priced this". These tests are about the request body and
 * the token handshake, not about the dry-run shape, so they get a payload the
 * broker could actually have sent.
 */
const MINIMAL_CLEAN_DRY_RUN = {
  warnings: [],
  "buying-power-effect": {
    "change-in-buying-power": "1.0",
    "change-in-buying-power-effect": "Debit",
  },
};

/**
 * Describes an order, but projects no spendable figure.
 *
 * The two gates in front of a submit ask different questions and this payload
 * separates them: `describedAnOrder` is satisfied — there is a `complex-order`, so the
 * broker demonstrably looked — while the notional cap has no `change-in-buying-power`
 * to measure against and must say so rather than pass the order silently.
 *
 * UNVERIFIED, and worth settling before anyone trusts this route: nothing here records
 * what `POST /accounts/{n}/complex-orders/{id}/dry-run` actually answers with. The one
 * complex dry-run we have a capture of is the CREATE, not the edit. This asserts the
 * edit answers with a `complex-order` — the shape the create returns and the vendored
 * spec implies — but that is an assumption, and `describedAnOrder` makes it
 * load-bearing: if the real endpoint answers with none of `order`, `complex-order` or
 * `buying-power-effect`, no token is ever minted and `edit_complex_order` is
 * unreachable as shipped. Record one real sandbox response and point this at it.
 */
const PRICELESS_CLEAN_DRY_RUN = {
  warnings: [],
  "complex-order": { id: 1, type: "PAIRS", orders: [] },
};

describe("complex order: cancel and PAIRS-threshold edit", () => {
  it("cancel_complex_order DELETEs /accounts/{n}/complex-orders/{id}", async () => {
    const cancelled = { id: Number(COMPLEX_ID), type: "OCO", orders: [] };

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
          method: "DELETE",
          reply: { data: cancelled },
        },
      ],
    });

    const result = await callOk(h, "tastytrade_cancel_complex_order", {
      account_number: ACCT,
      complex_order_id: COMPLEX_ID,
    });

    // Safe-destructive: no confirmation token, no request body.
    expect(trace(h)).toEqual([
      `DELETE /accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
    ]);
    expect(h.lastRequest()?.body).toBeUndefined();
    expect(result).toEqual(cancelled);
  });

  const EDIT_COMPLEX_ARGS = {
    account_number: ACCT,
    complex_order_id: COMPLEX_ID,
    ratio_price_comparator: "lte",
    ratio_price_threshold: 0.98,
  };

  const EDIT_COMPLEX_BODY = {
    "ratio-price-comparator": "lte",
    "ratio-price-threshold": 0.98,
  };

  it("dry_run_edit_complex_order POSTs /complex-orders/{id}/dry-run with only the ratio fields", async () => {
    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}/dry-run`,
          method: "POST",
          reply: { data: MINIMAL_CLEAN_DRY_RUN },
        },
      ],
    });

    const result = (await callOk(
      h,
      "tastytrade_dry_run_edit_complex_order",
      EDIT_COMPLEX_ARGS,
    )) as { confirmation_token: string };

    const req = requestFor(
      h,
      "POST",
      `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}/dry-run`,
    );
    expect(req.body).toEqual(EDIT_COMPLEX_BODY);
    expectKebabOnly(req);
    expect(typeof result.confirmation_token).toBe("string");
  });

  it("edit_complex_order PATCHes /complex-orders/{id} with the identical body", async () => {
    const edited = {
      id: Number(COMPLEX_ID),
      type: "PAIRS",
      "ratio-price-comparator": "lte",
      "ratio-price-threshold": "0.98",
    };

    h = await createHarness({
      routes: [
        {
          matcher: `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}/dry-run`,
          method: "POST",
          reply: { data: PRICELESS_CLEAN_DRY_RUN },
        },
        {
          matcher: `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
          method: "PATCH",
          reply: { data: edited },
        },
        accountStateRoute(),
      ],
    });

    const dry = (await callOk(
      h,
      "tastytrade_dry_run_edit_complex_order",
      EDIT_COMPLEX_ARGS,
    )) as { confirmation_token: string };
    const result = await callOk(h, "tastytrade_edit_complex_order", {
      ...EDIT_COMPLEX_ARGS,
      confirmation_token: dry.confirmation_token,
    });

    // The account-state read, for the reason spelled out
    // on the replace test above.
    expect(trace(h)).toEqual([
      `POST /accounts/${ACCT}/complex-orders/${COMPLEX_ID}/dry-run`,
      `GET /accounts/${ACCT}/trading-status`,
      `PATCH /accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
    ]);
    const live = requestFor(
      h,
      "PATCH",
      `/accounts/${ACCT}/complex-orders/${COMPLEX_ID}`,
    );
    expect(live.body).toEqual(EDIT_COMPLEX_BODY);
    expectKebabOnly(live);
    // The broker's payload is boxed under `upstream`, so
    // it can occupy none of the names this server owns.
    expect((result as { upstream: unknown }).upstream).toMatchObject(edited);
    // This dry-run reply carries no buying-power figure, so the notional cap
    // compared nothing — and the checks say so rather than letting the caller
    // read an empty warning list as "the ceiling was applied and cleared".
    // Modelled that way on purpose: orders.md documents the PAIRS edit dry-run
    // with no response body at all, and it is the one endpoint the live
    // verification sweep deliberately skips (a ratio threshold could trigger a
    // fill), so nothing here or upstream establishes that it projects one.
    expect((result as { sanity_warnings: string[] }).sanity_warnings).toEqual([
      "Dry-run reported no usable change-in-buying-power, so the " +
        "MAX_ORDER_NOTIONAL_USD cap could not be applied to this order.",
    ]);
  });

  it("rejects an empty PAIRS edit as validation, before the token is consumed", async () => {
    h = await createHarness();

    const err = await callError(h, "tastytrade_edit_complex_order", {
      account_number: ACCT,
      complex_order_id: COMPLEX_ID,
      confirmation_token: "00000000-0000-0000-0000-000000000000",
    });

    // buildComplexEditBody() throws before consumeToken(), so the missing-token
    // path is never reached and nothing is sent upstream.
    expect(err.code).toBe("validation");
    expect(err.message).toMatch(/ratio_price_comparator|ratio_price_threshold/);
    expect(trace(h)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Order-source attribution: only the parts the endpoint bodies do NOT pin
// ---------------------------------------------------------------------------

/**
 * Every order body carries `source: MCP_ORDER_SOURCE` so tastytrade can attribute
 * flow that originated through MCP — except the complex-order edit, whose request body
 * orders.md enumerates as exactly the two ratio-price fields, so it stays unstamped
 * rather than risk a rejected edit for the sake of a tag.
 *
 * None of that is re-asserted here: the expected bodies above pin it endpoint by
 * endpoint, on the dry-run leg AND the live leg, so a builder that stops stamping (or
 * starts) fails two tests per endpoint.
 *
 * Two properties are genuinely NOT implied by those bodies, and are what this block is
 * for.
 *
 *   1. The stamp cannot be SPOOFED. `source` is not an input-schema property, but the
 *      dispatcher does not schema-validate arguments, so a determined caller can still
 *      send one. It has to be dropped on BOTH legs: riding along on only one makes the
 *      argsHash diverge, and the live call fails with a spurious binding mismatch
 *      instead of a clean override. Each row drives the real dry-run → live round
 *      trip, and `callOk` throwing on an error envelope is what makes the surviving
 *      trip proof the binding held.
 *   2. No tool ADVERTISES `source` as an input, on any endpoint.
 */
describe("order-source attribution", () => {
  /** What a hostile caller puts in `source`. Must never reach the wire. */
  const SPOOF = "definitely-not-mcp";

  /** A minimal component order for the complex-order row. */
  const SPOOF_COMPONENT = {
    order_type: "Limit",
    time_in_force: "GTC",
    price: "1.0",
    price_effect: "Credit",
    legs: [
      {
        symbol: "AAPL",
        instrument_type: "Equity",
        action: "Sell to Close",
        quantity: 1,
      },
    ],
  };

  interface SpoofCase {
    /** Names the row in the test title. */
    flow: string;
    dryRunTool: string;
    liveTool: string;
    /** Args MINUS the spoofed `source`, which the runner adds to both calls. */
    args: Record<string, unknown>;
    dryRun: { method: string; url: string };
    live: { method: string; url: string };
  }

  const SPOOF_CASES: SpoofCase[] = [
    {
      flow: "place_order",
      dryRunTool: "tastytrade_dry_run_order",
      liveTool: "tastytrade_place_order",
      args: ORDER_ARGS,
      dryRun: { method: "POST", url: `/accounts/${ACCT}/orders/dry-run` },
      live: { method: "POST", url: `/accounts/${ACCT}/orders` },
    },
    {
      flow: "replace_order",
      dryRunTool: "tastytrade_dry_run_replace_order",
      liveTool: "tastytrade_replace_order",
      args: {
        account_number: ACCT,
        order_id: ORDER_ID,
        order_type: "Limit",
        time_in_force: "Day",
        price: "1.05",
        price_effect: "Debit",
      },
      dryRun: {
        method: "POST",
        url: `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
      },
      live: { method: "PUT", url: `/accounts/${ACCT}/orders/${ORDER_ID}` },
    },
    {
      flow: "edit_order",
      dryRunTool: "tastytrade_dry_run_edit_order",
      liveTool: "tastytrade_edit_order",
      args: {
        account_number: ACCT,
        order_id: ORDER_ID,
        order_type: "Limit",
        time_in_force: "Day",
        price: "1.10",
        price_effect: "Credit",
      },
      dryRun: {
        method: "POST",
        url: `/accounts/${ACCT}/orders/${ORDER_ID}/dry-run`,
      },
      live: { method: "PATCH", url: `/accounts/${ACCT}/orders/${ORDER_ID}` },
    },
    {
      flow: "place_complex_order",
      dryRunTool: "tastytrade_dry_run_complex_order",
      liveTool: "tastytrade_place_complex_order",
      args: {
        account_number: ACCT,
        type: "OCO",
        orders: [SPOOF_COMPONENT, { ...SPOOF_COMPONENT, price: "2.0" }],
      },
      dryRun: {
        method: "POST",
        url: `/accounts/${ACCT}/complex-orders/dry-run`,
      },
      live: { method: "POST", url: `/accounts/${ACCT}/complex-orders` },
    },
  ];

  it.each(SPOOF_CASES)(
    "$flow overrides a caller-supplied source on both legs",
    async ({ dryRunTool, liveTool, args, dryRun, live }) => {
      h = await createHarness({
        routes: [
          ...sanityRoutes(),
          {
            matcher: dryRun.url,
            method: dryRun.method,
            reply: { data: MINIMAL_CLEAN_DRY_RUN },
          },
          {
            matcher: live.url,
            method: live.method,
            // A real entity, not `{data: {}}`: a submit whose 2xx carries no
            // order is refused as an unknown outcome (api-client's
            // `writtenEntity`), and this row is about `source` on the OUTBOUND
            // body, so an empty reply would fail it for an unrelated reason.
            reply: { data: { id: 7001, status: "Received" } },
          },
        ],
      });

      const spoofed = { ...args, source: SPOOF };
      const dry = (await callOk(h, dryRunTool, spoofed)) as {
        confirmation_token: string;
      };
      // If the override landed on only one leg the argsHash would not match and
      // this call would come back as a `confirmation_mismatch` envelope, which
      // callOk turns into a thrown error — so reaching the assertions at all is
      // already half the proof.
      await callOk(h, liveTool, {
        ...spoofed,
        confirmation_token: dry.confirmation_token,
      });

      for (const req of [
        requestFor(h, dryRun.method, dryRun.url),
        requestFor(h, live.method, live.url),
      ]) {
        expect((req.body as Record<string, unknown>).source).toBe(
          MCP_ORDER_SOURCE,
        );
        // The regulatory flag travels with the attribution: same four builders,
        // both sides of the token binding. Asserted here as well as in the unit
        // tests because this is the only place that proves it reaches the WIRE on
        // every route, rather than just the two builders a unit test can import.
        expect((req.body as Record<string, unknown>)["automated-source"]).toBe(
          false,
        );
        expect(JSON.stringify(req.body)).not.toContain(SPOOF);
      }
    },
  );

  it("advertises no `source` input property on any tool", async () => {
    // The contract change that comes with making this server-controlled:
    // tastytrade_dry_run_complex_order and tastytrade_place_complex_order used
    // to expose `source` as a free-text argument. Nothing may reintroduce it,
    // on those two or anywhere else — an input property is a promise the
    // dispatcher would then be quietly breaking.
    h = await createHarness();
    const { tools } = await h.client.listTools();

    const offenders = tools
      .filter((t) =>
        Object.hasOwn(
          (t.inputSchema as { properties?: Record<string, unknown> })
            .properties ?? {},
          "source",
        ),
      )
      .map((t) => t.name);
    expect(offenders).toEqual([]);
  });
});
