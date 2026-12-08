/**
 * order-api's API version 20261012 (mounted 2026-10-12) paginates
 * `/customers/{id}/orders/live`, and `/accounts/{n}/orders/live` is paged on
 * every version. This server sends today's date as Accept-Version, so it is
 * on 20261012.
 *
 * Both live-orders reads walk every page at per-page=200 and accept a page
 * only through its pagination block, which must carry `total-items` and
 * `total-pages` as whole JSON numbers; the orders returned must number
 * `total-items`. The one exception is the customer endpoint under an
 * Accept-Version before 20261012, which does not page and is read in one
 * request. They are the reconciliation read after an in-doubt write, so a
 * malformed page, a page with no pagination block (an empty page 0 included)
 * or no total-items, a page holding more orders than the per-page asked for,
 * more pages or orders than the cap, a list that keeps moving
 * between pages, pages that overlap the same way on every read, orders that
 * disagree with their own totals or a response that lists an order twice is
 * an upstream_error, never a partial or empty list.
 */

import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import type { InternalAxiosRequestConfig } from "axios";
import { TastytradeClient } from "../../src/api-client.js";
import type { HttpAdapter } from "../../src/api-client.js";
import { adaptError } from "../../src/safety/errors.js";
import type { ToolError } from "../../src/safety/errors.js";
import {
  GLOBAL_PER_SECOND,
  _resetRateLimitsForTest,
  chargeRateLimit,
} from "../../src/safety/rate-limit.js";

const ACCOUNT = "5WX00001";
const LIVE_PATH = `/accounts/${ACCOUNT}/orders/live`;

/** A client whose adapter answers each request from `reply` and records it. */
function recordingClient(
  reply: (config: InternalAxiosRequestConfig) => unknown,
): { client: TastytradeClient; seen: InternalAxiosRequestConfig[] } {
  const seen: InternalAxiosRequestConfig[] = [];
  const adapter: HttpAdapter = (config) => {
    seen.push(config);
    return Promise.resolve({
      data: reply(config),
      status: 200,
      statusText: "200",
      headers: {},
      config,
    } as never);
  };
  const client = new TastytradeClient(
    { apiUrl: "https://api.cert.tastyworks.com" },
    { adapter, tokenProvider: () => "t" },
  );
  return { client, seen };
}

function params(config: InternalAxiosRequestConfig): Record<string, unknown> {
  return (config.params ?? {}) as Record<string, unknown>;
}

async function errorOf(call: Promise<unknown>): Promise<ToolError> {
  try {
    await call;
  } catch (error) {
    return adaptError(error);
  }
  throw new Error("expected the call to reject");
}

/**
 * A server that pages `listAt(request number)` two rows at a time, whatever
 * per-page asks for, so a test can change the list between two page reads.
 */
function pagedServer(
  listAt: (request: number) => Array<Record<string, unknown>>,
): { client: TastytradeClient; seen: InternalAxiosRequestConfig[] } {
  let request = 0;
  return recordingClient((config) => {
    const list = listAt(request++);
    const offset = params(config)["page-offset"] as number;
    return {
      data: { items: list.slice(offset * 2, offset * 2 + 2) },
      pagination: {
        "total-items": list.length,
        "total-pages": Math.ceil(list.length / 2),
      },
    };
  });
}

const offsets = (seen: InternalAxiosRequestConfig[]) =>
  seen.map((c) => params(c)["page-offset"]);

/** `n` order rows with ids `from`, `from + 1`, and so on. */
const orderRows = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ id: from + i }));

/** Sets the Accept-Version for each test in the enclosing describe. */
function pinAcceptVersion(version: string) {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.TASTYTRADE_ACCEPT_VERSION;
    process.env.TASTYTRADE_ACCEPT_VERSION = version;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.TASTYTRADE_ACCEPT_VERSION;
    else process.env.TASTYTRADE_ACCEPT_VERSION = previous;
  });
}

const NOW = Date.parse("2026-03-15T12:00:00.000Z");

/** Wording that says the list moved while it was read, or names pages moving. */
const BLAMES_A_MOVING_LIST =
  /changing too fast|changed during|changed between pages|between pages/;

afterEach(() => {
  jest.restoreAllMocks();
});

describe("live orders paging", () => {
  pinAcceptVersion("20261012");

  it("fetches every page at per-page=200 and concatenates them", async () => {
    const pages = [[{ id: 1 }, { id: 2 }], [{ id: 3 }]];
    const { client, seen } = recordingClient((config) => ({
      data: { items: pages[params(config)["page-offset"] as number] },
      pagination: { "total-items": 3, "total-pages": 2 },
    }));
    expect(await client.getLiveOrders(ACCOUNT)).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
    expect(seen.map((c) => params(c))).toEqual([
      { "per-page": 200, "page-offset": 0 },
      { "per-page": 200, "page-offset": 1 },
    ]);
    expect(seen[0].url).toBe(LIVE_PATH);
  });

  it("is an upstream_error, not page 0 alone, when pagination has no total-pages", async () => {
    const { client, seen } = recordingClient((config) => ({
      data: { items: [{ id: params(config)["page-offset"] }] },
      pagination: { "total-items": 2, "per-page": 1 },
    }));
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(
      /page 0 of \/accounts\/5WX00001\/orders\/live with a pagination block whose total-pages is missing, so/,
    );
    expect(seen).toHaveLength(1);
  });

  it.each([null, ""])(
    "is an upstream_error, not page 0 alone, when total-pages is %p",
    async (totalPages) => {
      const { client, seen } = recordingClient((config) => ({
        data: { items: [{ id: params(config)["page-offset"] }] },
        pagination: { "total-items": 3, "total-pages": totalPages },
      }));
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(seen).toHaveLength(1);
    },
  );

  it("is an upstream_error, not an empty list, when a page has no items array", async () => {
    const { client } = recordingClient(() => ({ data: { items: { id: 1 } } }));
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
  });

  it.each([51, 1000])(
    "refuses a page 0 whose total-pages is %p, over the cap of 50, without reading further",
    async (totalPages) => {
      const { client, seen } = recordingClient((config) => ({
        data: { items: [{ id: params(config)["page-offset"] }] },
        pagination: { "total-items": totalPages, "total-pages": totalPages },
      }));
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        `${LIVE_PATH} has ${totalPages} pages of live orders, more than the 50 this server reads; refusing to return a partial list. No state was changed.`,
      );
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it("reads all 50 pages of a list exactly at the cap", async () => {
    const rows = orderRows(50);
    const { client, seen } = recordingClient((config) => {
      const offset = params(config)["page-offset"] as number;
      return {
        data: { items: rows.slice(offset, offset + 1) },
        pagination: { "total-items": 50, "total-pages": 50 },
      };
    });
    expect(await client.getLiveOrders(ACCOUNT)).toEqual(rows);
    expect(seen).toHaveLength(50);
  });
});

describe("live orders read while the list moves", () => {
  pinAcceptVersion("20261012");

  const A = { id: "A" };
  const B = { id: "B" };
  const C = { id: "C" };
  const D = { id: "D" };

  it("starts again when an order updated mid-walk moves onto a page already read", async () => {
    // C is updated after page 0 is read and sorts to the top, so the second
    // page now holds B, which page 0 already returned, and C is never seen.
    const { client, seen } = pagedServer((n) =>
      n === 0 ? [A, B, C] : [C, A, B],
    );
    expect(await client.getLiveOrders(ACCOUNT)).toEqual([C, A, B]);
    expect(offsets(seen)).toEqual([0, 1, 0, 1]);
  });

  it("starts again when a row moves down, so its stale copy and the row it displaced are not kept", async () => {
    const live = { id: "B", status: "Live" };
    const filled = { id: "B", status: "Filled" };
    const { client, seen } = pagedServer((n) =>
      n === 0 ? [A, live, C] : [A, C, filled],
    );
    expect(await client.getCustomerLiveOrders("me")).toEqual([A, C, filled]);
    expect(offsets(seen)).toEqual([0, 1, 0, 1]);
  });

  it("starts again when the reported total changes between pages, even with no repeated id", async () => {
    // A leaves the list after page 0 is read, so C shifts onto page 0 and the
    // second page holds only D. Only the totals show the list moved.
    const { client, seen } = pagedServer((n) =>
      n === 0 ? [A, B, C, D] : [B, C, D],
    );
    expect(await client.getLiveOrders(ACCOUNT)).toEqual([B, C, D]);
    expect(offsets(seen)).toEqual([0, 1, 0, 1]);
  });

  it("is a retryable upstream_error, never a partial list, when the list keeps moving", async () => {
    // Each read, a different order is pushed from page 0 onto page 1 between
    // the two page reads, so no two reads see the same pages.
    let request = 0;
    const { client, seen } = recordingClient((config) => {
      const read = Math.floor(request++ / 2);
      return {
        data: {
          items:
            params(config)["page-offset"] === 0
              ? orderRows(2, read)
              : [{ id: read + 1 }],
        },
        pagination: { "total-items": 3, "total-pages": 2 },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(
      /changing too fast to read completely: it changed during each of 3 reads/,
    );
    expect(err.hint).toBeUndefined();
    expect(offsets(seen)).toEqual([0, 1, 0, 1, 0, 1]);
  });

  it("is retryable when the same order repeats on the same pages but the pages around it change", async () => {
    // Order 1 is on pages 0 and 1 every read, but page 0's other order
    // differs each read, so the list did change between reads.
    let request = 0;
    const { client, seen } = recordingClient((config) => {
      const read = Math.floor(request++ / 2);
      return {
        data: {
          items:
            params(config)["page-offset"] === 0
              ? [{ id: 1 }, { id: 100 + read }]
              : [{ id: 1 }],
        },
        pagination: { "total-items": 3, "total-pages": 2 },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/it changed during each of 3 reads/);
    expect(offsets(seen)).toEqual([0, 1, 0, 1, 0, 1]);
  });

  it("is retryable when the same order repeats on the same pages but total-items differs between reads", async () => {
    // Order 1 is on pages 0 and 1 and the ids are identical every read; only
    // total-items changes from one read to the next (3, 4, 5), so the list did
    // change between reads.
    let request = 0;
    const { client, seen } = recordingClient((config) => {
      const read = Math.floor(request++ / 2);
      return {
        data: {
          items:
            params(config)["page-offset"] === 0
              ? [{ id: 1 }, { id: 2 }]
              : [{ id: 1 }],
        },
        pagination: { "total-items": 3 + read, "total-pages": 2 },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/it changed during each of 3 reads/);
    expect(offsets(seen)).toEqual([0, 1, 0, 1, 0, 1]);
  });

  it("starts again when page 1 of a paginated list comes back as page 0's rows", async () => {
    // X and Y sort to the top and C and D leave after page 0 is read, so the
    // totals hold and page 1 repeats page 0.
    const X = { id: "X" };
    const Y = { id: "Y" };
    const { client, seen } = pagedServer((n) =>
      n === 0 ? [A, B, C, D] : [X, Y, A, B],
    );
    expect(await client.getLiveOrders(ACCOUNT)).toEqual([X, Y, A, B]);
    expect(offsets(seen)).toEqual([0, 1, 0, 1]);
  });

  it("gives up after three full passes when the last page's totals change on every read", async () => {
    let request = 0;
    const { client, seen } = recordingClient((config) => {
      const offset = params(config)["page-offset"] as number;
      request++;
      return {
        data: { items: [{ id: `${request}-${offset}` }] },
        pagination: {
          "total-items": offset === 49 ? 1000 + request : 50,
          "total-pages": 50,
        },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/changing too fast/);
    expect(seen).toHaveLength(150);
  });
});

/** The answer a test server gives one request, from its params. */
type PageReply = (config: InternalAxiosRequestConfig) => unknown;

/** Page `page-offset` of `list` at `perPage` rows, with no pagination block. */
function barePage(
  list: unknown[],
  config: InternalAxiosRequestConfig,
  perPage = 200,
) {
  const start = (params(config)["page-offset"] as number) * perPage;
  return { data: { items: list.slice(start, start + perPage) } };
}

/** Serves `first` to the first request and `later` after it, bare pages. */
const movingList = (first: unknown[], later: unknown[]) => (): PageReply => {
  let request = 0;
  return (config) => barePage(request++ === 0 ? first : later, config);
};

const rows450 = orderRows(450);

/**
 * Servers that answer with no pagination block. Each is a factory, so any
 * state it keeps starts fresh in each test.
 */
const NO_BLOCK_SERVERS: Array<
  [string, "account" | "customer", () => PageReply]
> = [
  ...(["account", "customer"] as const).map(
    (endpoint): [string, "account" | "customer", () => PageReply] => [
      `an empty ${endpoint} page 0`,
      endpoint,
      () => () => ({ data: { items: [] } }),
    ],
  ),
  [
    "an unpaged customer list of 250 rows",
    "customer",
    () => () => ({ data: { items: orderRows(250) } }),
  ],
  [
    "an unpaged account list of exactly 200 rows",
    "account",
    () => () => ({ data: { items: orderRows(200) } }),
  ],
  [
    "a server that honours per-page but ignores page-offset, 350 rows",
    "account",
    () => (config) => {
      const perPage = params(config)["per-page"] as number;
      return { data: { items: orderRows(350).slice(0, perPage) } };
    },
  ],
  ...[200, 199].map((arrived): [string, "account", () => PageReply] => [
    `a paged list of 400 rows that ${arrived} orders join at the top after the first read`,
    "account",
    movingList(orderRows(400), [
      ...orderRows(arrived, 1000),
      ...orderRows(400),
    ]),
  ]),
  [
    "a paged list of 450 rows whose second 200 sort to the top after the first read",
    "account",
    movingList(rows450, [
      ...rows450.slice(200, 400),
      ...rows450.slice(0, 200),
      ...rows450.slice(400),
    ]),
  ],
  [
    "a server that ignores per-page and pages at 250, 300 rows",
    "account",
    () => (config) => barePage(orderRows(300), config, 250),
  ],
  [
    "a pagination block of null",
    "account",
    () => () => ({ data: { items: orderRows(200) }, pagination: null }),
  ],
  [
    "page 0 bare, page 1 with a block that has no totals",
    "account",
    () => (config) =>
      params(config)["page-offset"] === 0
        ? { data: { items: orderRows(200) } }
        : { data: { items: orderRows(200) }, pagination: { "per-page": 200 } },
  ],
  [
    "a customer list with numeric ids on page 0 and string ids on later pages",
    "customer",
    () => (config) => ({
      data: {
        items:
          params(config)["page-offset"] === 0
            ? orderRows(200)
            : orderRows(200).map((row) => ({ id: String(row.id) })),
      },
    }),
  ],
  [
    "a server that caps per-page at 100 and honours the offset, 150 rows",
    "account",
    () => (config) =>
      barePage(
        orderRows(150),
        config,
        Math.min(params(config)["per-page"] as number, 100),
      ),
  ],
];

const readLive = (
  client: TastytradeClient,
  endpoint: "account" | "customer",
) =>
  endpoint === "account"
    ? client.getLiveOrders(ACCOUNT)
    : client.getCustomerLiveOrders("me", { "account-numbers[]": [ACCOUNT] });

describe("live orders without a pagination block", () => {
  pinAcceptVersion("20261012");

  it.each(NO_BLOCK_SERVERS)(
    "refuses %s, reading only page 0",
    async (_name, endpoint, server) => {
      const { client, seen } = recordingClient(server());
      const err = await errorOf(readLive(client, endpoint));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(/without a pagination block/);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it.each([false, "", 0, "x", []])(
    "refuses a pagination block of %p after one request",
    async (pagination) => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(200) },
        pagination,
      }));
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(/a pagination block that is not an object/);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it.each([
    [{ "total-items": 200 }, "is missing"],
    [{ "total-items": 200, "total-pages": -1 }, "is not a whole number"],
    [{ "total-items": 200, "total-pages": 1.5 }, "is not a whole number"],
    [{ "total-items": 200, "total-pages": "1x" }, "is not a whole number"],
    [{ "total-items": 200, "total-pages": "1" }, "is not a whole number"],
  ])(
    "refuses a pagination block of %p, whose total-pages %s, after one request",
    async (pagination, problem) => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(200) },
        pagination,
      }));
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(
        new RegExp(`a pagination block whose total-pages ${problem}`),
      );
      expect(err.message).not.toMatch(/total-items/);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it("refuses a later page that drops the block, rather than calling the list moving", async () => {
    const { client, seen } = recordingClient((config) =>
      params(config)["page-offset"] === 0
        ? {
            data: { items: orderRows(200) },
            pagination: { "total-items": 450, "total-pages": 3 },
          }
        : { data: { items: orderRows(200) } },
    );
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/page 1 .* without a pagination block/);
    expect(seen).toHaveLength(2);
  });

  it.each([{ status: "Live" }, { id: null }, { id: "" }, { id: " " }])(
    "refuses a page holding a row with no usable id, %p",
    async (row) => {
      const { client, seen } = recordingClient(() => ({
        data: { items: [{ id: 1 }, row] },
        pagination: { "total-items": 2, "total-pages": 1 },
      }));
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(/has no id/);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );
});

/** Page `page-offset` of `list` at `perPage` rows, sent with `pagination`. */
function pageOf(
  list: unknown[],
  config: InternalAxiosRequestConfig,
  pagination: Record<string, unknown>,
  perPage = 200,
) {
  return { ...barePage(list, config, perPage), pagination };
}

const totals450 = { "total-items": 450, "total-pages": 3 };

/**
 * Servers whose pagination block has no whole `total-items`, with what the
 * refusal says about it. Without that count a short list can't be told from
 * a complete one, as the first three show.
 */
const NO_TOTAL_ITEMS: Array<[string, PageReply, string]> = [
  [
    "a server that caps per-page at 100 but counts total-pages at the 200 asked for",
    (config) =>
      pageOf(
        orderRows(250),
        config,
        { "per-page": 100, "total-pages": 2 },
        100,
      ),
    "total-items is missing",
  ],
  [
    "two pages whose second comes back empty",
    (config) =>
      params(config)["page-offset"] === 0
        ? pageOf(orderRows(200), config, { "total-pages": 2 })
        : { data: { items: [] }, pagination: { "total-pages": 2 } },
    "total-items is missing",
  ],
  [
    "a full page 0 whose total-pages is 0",
    () => ({
      data: { items: orderRows(200) },
      pagination: { "total-pages": 0 },
    }),
    "total-items is missing",
  ],
  [
    "an empty page 0 whose total-pages is 0",
    () => ({ data: { items: [] }, pagination: { "total-pages": 0 } }),
    "total-items is missing",
  ],
  ...[null, -1, 2.5, "", "3x", "3", " 3 ", Number.POSITIVE_INFINITY].map(
    (totalItems): [string, PageReply, string] => [
      `a single page of 3 orders whose total-items is ${String(totalItems)}`,
      () => ({
        data: { items: orderRows(3) },
        pagination: { "total-items": totalItems, "total-pages": 1 },
      }),
      totalItems === null
        ? "total-items is missing"
        : "total-items is not a whole number of 0 or more",
    ],
  ),
  [
    "a block with neither total",
    () => ({ data: { items: orderRows(3) }, pagination: {} }),
    "total-items is missing and whose total-pages is missing",
  ],
];

describe("live orders without a whole total-items", () => {
  pinAcceptVersion("20261012");

  it.each(
    NO_TOTAL_ITEMS.flatMap(([name, reply, problem]) =>
      (["account", "customer"] as const).map(
        (endpoint): [string, "account" | "customer", PageReply, string] => [
          name,
          endpoint,
          reply,
          problem,
        ],
      ),
    ),
  )(
    "refuses %s on the %s endpoint after one request",
    async (_name, endpoint, reply, problem) => {
      const { client, seen } = recordingClient(reply);
      const err = await errorOf(readLive(client, endpoint));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toContain(
        `page 0 of ${endpoint === "account" ? LIVE_PATH : "/customers/me/orders/live"} with a pagination block whose ${problem}, so it cannot be told whether every order came back`,
      );
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it("refuses a later page that drops total-items, rather than calling the list moving", async () => {
    const { client, seen } = recordingClient((config) =>
      pageOf(
        rows450,
        config,
        params(config)["page-offset"] === 0 ? totals450 : { "total-pages": 3 },
      ),
    );
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/page 1 .* whose total-items is missing/);
    expect(offsets(seen)).toEqual([0, 1]);
  });
});

/**
 * Servers whose rows disagree with their own pagination totals the same way
 * on every read, with the page offsets one pass requests.
 */
const CONTRADICTIONS: Array<[string, PageReply, number[], RegExp]> = [
  [
    "an empty page 0 whose totals name 450 orders over 3 pages",
    () => ({ data: { items: [] }, pagination: totals450 }),
    [0],
    /page 0 came back empty after 0 orders, although total-pages is 3/,
  ],
  [
    "an empty middle page with the same totals as the pages around it",
    (config) =>
      params(config)["page-offset"] === 1
        ? { data: { items: [] }, pagination: totals450 }
        : pageOf(rows450, config, totals450),
    [0, 1],
    /page 1 came back empty after 200 orders, although total-pages is 3/,
  ],
  [
    "a last page of 10 orders where total-items says 50 remain",
    (config) =>
      params(config)["page-offset"] === 2
        ? { data: { items: rows450.slice(400, 410) }, pagination: totals450 }
        : pageOf(rows450, config, totals450),
    [0, 1, 2],
    /410 orders came back on 3 pages, although total-items is 450/,
  ],
  [
    "a server that caps per-page at 100 but counts total-pages at the 200 asked for",
    (config) =>
      pageOf(
        orderRows(250),
        config,
        { "per-page": 100, "total-items": 250, "total-pages": 2 },
        100,
      ),
    [0, 1],
    /200 orders came back on 2 pages, although total-items is 250/,
  ],
  [
    "a second page that comes back empty while total-items counts 50 more",
    (config) =>
      params(config)["page-offset"] === 0
        ? pageOf(orderRows(200), config, {
            "total-items": 250,
            "total-pages": 2,
          })
        : {
            data: { items: [] },
            pagination: { "total-items": 250, "total-pages": 2 },
          },
    [0, 1],
    /200 orders came back on 2 pages, although total-items is 250/,
  ],
  ...[
    { "total-items": 500, "total-pages": 0 },
    { "total-items": 200, "total-pages": 0 },
  ].map((pagination): [string, PageReply, number[], RegExp] => [
    `a full page 0 with a block of ${JSON.stringify(pagination)}`,
    () => ({ data: { items: orderRows(200) }, pagination }),
    [0],
    /200 orders came back on page 0, although total-pages is 0/,
  ]),
  [
    "a single page of 5 orders whose total-items is 3",
    () => ({
      data: { items: orderRows(5) },
      pagination: { "total-items": 3, "total-pages": 1 },
    }),
    [0],
    /5 orders came back on 1 page, although total-items is 3/,
  ],
];

describe("live orders checked against their own totals", () => {
  pinAcceptVersion("20261012");

  it("returns a list whose last page is short", async () => {
    const { client, seen } = recordingClient((config) =>
      pageOf(rows450, config, totals450),
    );
    expect(await client.getLiveOrders(ACCOUNT)).toEqual(rows450);
    expect(offsets(seen)).toEqual([0, 1, 2]);
  });

  it("refuses totals sent as numeric strings, which the API documents as integers", async () => {
    const { client, seen } = recordingClient((config) =>
      pageOf(rows450, config, { "total-items": "450", "total-pages": "3" }),
    );
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.retryable).toBe(false);
    expect(err.message).toContain(
      "with a pagination block whose total-items is not a whole number of 0 or more and whose total-pages is not a whole number of 0 or more",
    );
    expect(seen).toHaveLength(1);
  });

  it("returns a list whose last page comes back empty when total-items agrees", async () => {
    const rows = orderRows(400);
    const { client, seen } = recordingClient((config) =>
      pageOf(rows, config, { "total-items": 400, "total-pages": 3 }),
    );
    expect(await client.getLiveOrders(ACCOUNT)).toEqual(rows);
    expect(offsets(seen)).toEqual([0, 1, 2]);
  });

  it.each([
    { "total-items": 0, "total-pages": 0 },
    { "total-items": 0, "total-pages": 1 },
  ])(
    "returns an empty list from an empty page 0 whose block is %p",
    async (pagination) => {
      const { client, seen } = recordingClient(() => ({
        data: { items: [] },
        pagination,
      }));
      expect(await client.getLiveOrders(ACCOUNT)).toEqual([]);
      expect(seen).toHaveLength(1);
    },
  );

  it.each(CONTRADICTIONS)(
    "refuses %s as not retryable, after reading it three times",
    async (_name, reply, passOffsets, detail) => {
      const { client, seen } = recordingClient(reply);
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(
        /API's totals for \/accounts\/5WX00001\/orders\/live did not match the orders it returned/,
      );
      expect(err.message).toMatch(detail);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(offsets(seen)).toEqual([
        ...passOffsets,
        ...passOffsets,
        ...passOffsets,
      ]);
    },
  );

  it("starts again when a pass disagrees with its totals, and returns the next pass that agrees", async () => {
    // The fifth order is counted in total-items before it is listed.
    let request = 0;
    const { client, seen } = recordingClient(() => ({
      data: { items: orderRows(request++ === 0 ? 4 : 5) },
      pagination: { "total-items": 5, "total-pages": 1 },
    }));
    expect(await client.getLiveOrders(ACCOUNT)).toEqual(orderRows(5));
    expect(offsets(seen)).toEqual([0, 0]);
  });

  it("is retryable when the totals disagree with the orders differently on each pass", async () => {
    let request = 0;
    const { client, seen } = recordingClient(() => ({
      data: { items: orderRows(3) },
      pagination: { "total-items": 10 + request++, "total-pages": 1 },
    }));
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(
      /could not be read completely: each of 3 reads returned orders that disagreed with the totals sent with them, not the same way each time/,
    );
    expect(err.message).not.toMatch(BLAMES_A_MOVING_LIST);
    expect(seen).toHaveLength(3);
  });

  it("is retryable when one pass moved, even if the others disagree with their totals the same way", async () => {
    // The first pass sees order 2 on both pages; the next two see 3 orders
    // where total-items says 4.
    let request = 0;
    const { client, seen } = recordingClient((config) => {
      const offset = params(config)["page-offset"];
      const items =
        offset === 0
          ? orderRows(2, 1)
          : request === 1
            ? [{ id: 2 }]
            : [{ id: 3 }];
      request++;
      return {
        data: { items },
        pagination: { "total-items": 4, "total-pages": 2 },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(
      /could not be read completely: each of 3 reads either changed between pages or returned orders that disagreed with the totals sent with them, not the same way each time/,
    );
    expect(offsets(seen)).toEqual([0, 1, 0, 1, 0, 1]);
  });
});

describe("live orders holding the same order twice in one response", () => {
  pinAcceptVersion("20261012");

  it.each(["account", "customer"] as const)(
    "refuses a %s page that lists an order twice on every read, as not retryable",
    async (endpoint) => {
      // total-items counts every row, so only the repeated id shows the
      // response is wrong.
      const { client, seen } = recordingClient(() => ({
        data: { items: [{ id: 1 }, { id: 2 }, { id: 1 }] },
        pagination: { "total-items": 3, "total-pages": 1 },
      }));
      const err = await errorOf(readLive(client, endpoint));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(
        /The tastytrade API listed order 1 twice on page 0, the same on each of 3 reads of \/(accounts\/5WX00001|customers\/me)\/orders\/live, so it cannot be told which copy is current/,
      );
      expect(err.message).not.toMatch(BLAMES_A_MOVING_LIST);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(3);
    },
  );

  it("reads again when one page lists an order twice, and returns the next read", async () => {
    let request = 0;
    const { client, seen } = recordingClient(() => ({
      data: {
        items: request++ === 0 ? [{ id: 1 }, { id: 1 }] : orderRows(2, 1),
      },
      pagination: { "total-items": 2, "total-pages": 1 },
    }));
    expect(await client.getLiveOrders(ACCOUNT)).toEqual(orderRows(2, 1));
    expect(seen).toHaveLength(2);
  });

  it("is retryable, without blaming a changing list, when each read repeats a different order", async () => {
    let request = 0;
    const { client, seen } = recordingClient(() => {
      const repeated = { id: 10 + request++ };
      return {
        data: { items: [repeated, { id: 1 }, repeated] },
        pagination: { "total-items": 3, "total-pages": 1 },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(
      /could not be read completely: each of 3 reads returned an order twice in one response, not the same way each time/,
    );
    expect(err.message).not.toMatch(BLAMES_A_MOVING_LIST);
    expect(seen).toHaveLength(3);
  });

  it.each<[string, PageReply, string]>([
    [
      "page 1 repeats page 0's last order",
      (config) => ({
        data: {
          items:
            params(config)["page-offset"] === 0 ? orderRows(2) : [{ id: 1 }],
        },
        pagination: { "total-items": 3, "total-pages": 2 },
      }),
      "order 1 came back on page 0 and again on page 1",
    ],
    [
      "the server ignores page-offset and sends page 0 again",
      () => ({
        data: { items: orderRows(200) },
        pagination: { "total-items": 350, "total-pages": 2 },
      }),
      "order 0 came back on page 0 and again on page 1",
    ],
    [
      "page 1 is sent with different totals from page 0",
      (config) => ({
        data: {
          items:
            params(config)["page-offset"] === 0 ? orderRows(2) : [{ id: 2 }],
        },
        pagination: {
          "total-items": params(config)["page-offset"] === 0 ? 3 : 4,
          "total-pages": 2,
        },
      }),
      "page 1 came with total-items 4 and total-pages 2, but page 0 with total-items 3 and total-pages 2",
    ],
  ])(
    "refuses as not retryable pages that disagree the same way on every read: %s",
    async (_name, reply, detail) => {
      // Every read gets the same pages, so the list did not change between
      // reads and reading it again cannot help.
      const { client, seen } = recordingClient(reply);
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        `The tastytrade API's pages of ${LIVE_PATH} did not agree with each other: ${detail}, the same on each of 3 reads, so it cannot be told whether every order came back. No partial list is returned and no state was changed.`,
      );
      expect(err.message).not.toMatch(BLAMES_A_MOVING_LIST);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(offsets(seen)).toEqual([0, 1, 0, 1, 0, 1]);
    },
  );
});

describe("live orders by API version", () => {
  pinAcceptVersion("20261012");

  const customerParams = { "account-numbers[]": [ACCOUNT] };

  it.each(["20250813", "20261011"])(
    "reads the customer list in one request, with the caller's params only, under %s",
    async (pin) => {
      process.env.TASTYTRADE_ACCEPT_VERSION = pin;
      const rows = orderRows(250);
      const { client, seen } = recordingClient(() => ({
        data: { items: rows },
      }));
      expect(await client.getCustomerLiveOrders("me", customerParams)).toEqual(
        rows,
      );
      expect(seen).toHaveLength(1);
      expect(params(seen[0])).toEqual({ "account-numbers[]": [ACCOUNT] });
      expect(seen[0].headers["Accept-Version"]).toBe(pin);
    },
  );

  it.each(["", "   "])(
    "treats a TASTYTRADE_ACCEPT_VERSION of %p as unset: sends today's date and walks the customer list",
    async (pin) => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date("2026-12-07T15:00:00.000Z"));
      try {
        process.env.TASTYTRADE_ACCEPT_VERSION = pin;
        const { client, seen } = recordingClient(() => ({
          data: { items: [] },
          pagination: { "total-items": 0, "total-pages": 0 },
        }));
        expect(
          await client.getCustomerLiveOrders("me", customerParams),
        ).toEqual([]);
        expect(seen).toHaveLength(1);
        expect(seen[0].headers["Accept-Version"]).toBe("20261207");
        expect(params(seen[0])).toEqual({
          "account-numbers[]": [ACCOUNT],
          "per-page": 200,
          "page-offset": 0,
        });
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("trims a padded TASTYTRADE_ACCEPT_VERSION before comparing it, so it walks the list the API pages", async () => {
    // Untrimmed, " 20261012 " sorts before "20261012" and would take the
    // unpaged read, while the header the API gets is 20261012.
    process.env.TASTYTRADE_ACCEPT_VERSION = " 20261012 ";
    const { client, seen } = recordingClient(() => ({
      data: { items: orderRows(3) },
      pagination: { "total-items": 3, "total-pages": 1 },
    }));
    expect(await client.getCustomerLiveOrders("me", customerParams)).toEqual(
      orderRows(3),
    );
    expect(seen[0].headers["Accept-Version"]).toBe("20261012");
    expect(params(seen[0])).toEqual({
      "account-numbers[]": [ACCOUNT],
      "per-page": 200,
      "page-offset": 0,
    });
  });

  it("walks the customer list from 20261012", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: orderRows(250) },
    }));
    await errorOf(client.getCustomerLiveOrders("me", customerParams));
    expect(params(seen[0])).toEqual({
      "account-numbers[]": [ACCOUNT],
      "per-page": 200,
      "page-offset": 0,
    });
  });

  describe("pinned to 20250813", () => {
    pinAcceptVersion("20250813");

    it("returns the customer list when its block names one page", async () => {
      const rows = orderRows(3);
      const { client, seen } = recordingClient(() => ({
        data: { items: rows },
        pagination: { "total-items": 3, "total-pages": 1 },
      }));
      expect(await client.getCustomerLiveOrders("me", customerParams)).toEqual(
        rows,
      );
      expect(seen).toHaveLength(1);
    });

    it.each([{ "total-items": 450, "total-pages": 3 }, { "total-pages": 2 }])(
      "refuses a customer list whose block names more than one page, %p",
      async (pagination) => {
        const { client, seen } = recordingClient(() => ({
          data: { items: orderRows(200) },
          pagination,
        }));
        const err = await errorOf(
          client.getCustomerLiveOrders("me", customerParams),
        );
        expect(err.code).toBe("upstream_error");
        expect(err.retryable).toBe(false);
        expect(err.message).toBe(
          `The tastytrade API answered /customers/me/orders/live with ${pagination["total-pages"]} pages, although API version 20250813, which TASTYTRADE_ACCEPT_VERSION=20250813 selects, returns this list in one response. No partial list is returned and no state was changed.`,
        );
        expect(err.hint).toMatch(/tastytrade_search_orders/);
        expect(seen).toHaveLength(1);
      },
    );

    const shortOfItsTotal = () => ({
      data: { items: orderRows(100) },
      pagination: { "total-items": 250, "total-pages": 1 },
    });

    it("reads again, then refuses, a customer list holding fewer orders than its total-items", async () => {
      const { client, seen } = recordingClient(shortOfItsTotal);
      const err = await errorOf(
        client.getCustomerLiveOrders("me", customerParams),
      );
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(
        /100 orders came back in one response, although total-items is 250, the same on each of 3 reads/,
      );
      expect(err.message).not.toMatch(/\bpages?\b/);
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen.map((c) => params(c))).toEqual([
        customerParams,
        customerParams,
        customerParams,
      ]);
    });

    it.each([200, 3])(
      "reads again, then refuses, a customer list of %p orders whose block says 0 pages and no total-items",
      async (count) => {
        const { client, seen } = recordingClient(() => ({
          data: { items: orderRows(count) },
          pagination: { "total-pages": 0 },
        }));
        const err = await errorOf(
          client.getCustomerLiveOrders("me", customerParams),
        );
        expect(err.code).toBe("upstream_error");
        expect(err.retryable).toBe(false);
        expect(err.message).toMatch(
          new RegExp(
            `${count} orders came back in one response, although total-pages is 0, the same on each of 3 reads`,
          ),
        );
        expect(err.message).not.toMatch(/page 0/);
        expect(seen).toHaveLength(3);
      },
    );

    it("returns a customer list whose block has no total-items, which this version does not page", async () => {
      const rows = orderRows(3);
      const { client, seen } = recordingClient(() => ({
        data: { items: rows },
        pagination: { "total-pages": 1 },
      }));
      expect(await client.getCustomerLiveOrders("me", customerParams)).toEqual(
        rows,
      );
      expect(seen).toHaveLength(1);
    });

    it("refuses a customer list whose block sends a total-items that is not a whole number", async () => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(3) },
        pagination: { "total-items": "3x", "total-pages": 1 },
      }));
      const err = await errorOf(
        client.getCustomerLiveOrders("me", customerParams),
      );
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        "The tastytrade API answered /customers/me/orders/live with a pagination block whose total-items is not a whole number of 0 or more, so it cannot be told whether every order came back. No partial list is returned and no state was changed.",
      );
      expect(seen).toHaveLength(1);
    });

    it("returns an empty customer list whose block says 0 pages", async () => {
      const { client, seen } = recordingClient(() => ({
        data: { items: [] },
        pagination: { "total-pages": 0 },
      }));
      expect(await client.getCustomerLiveOrders("me", customerParams)).toEqual(
        [],
      );
      expect(seen).toHaveLength(1);
    });

    const withRepeatedId = [{ id: 1 }, { id: 2 }, { id: 1 }];

    it.each([
      ["no block", undefined],
      [
        "a block whose total-items counts each id once",
        { "total-items": 2, "total-pages": 1 },
      ],
    ])(
      "reads again when a customer list with %s holds an id twice, and returns the next read",
      async (_kind, pagination) => {
        let request = 0;
        const { client, seen } = recordingClient(() => ({
          data: { items: request++ === 0 ? withRepeatedId : orderRows(2, 1) },
          ...(pagination ? { pagination } : {}),
        }));
        expect(
          await client.getCustomerLiveOrders("me", customerParams),
        ).toEqual(orderRows(2, 1));
        expect(seen).toHaveLength(2);
      },
    );

    it.each([
      ["no block", undefined],
      [
        "a block whose total-items counts every row",
        { "total-items": 3, "total-pages": 1 },
      ],
    ])(
      "refuses as not retryable a customer list with %s that holds the same id twice on every read",
      async (_kind, pagination) => {
        const { client, seen } = recordingClient(() => ({
          data: { items: withRepeatedId },
          ...(pagination ? { pagination } : {}),
        }));
        const err = await errorOf(
          client.getCustomerLiveOrders("me", customerParams),
        );
        expect(err.code).toBe("upstream_error");
        expect(err.retryable).toBe(false);
        expect(err.message).toBe(
          "The tastytrade API listed order 1 twice in one response, the same on each of 3 reads of /customers/me/orders/live, so it cannot be told which copy is current. No partial list is returned and no state was changed.",
        );
        expect(err.hint).toMatch(/tastytrade_search_orders/);
        expect(seen).toHaveLength(3);
      },
    );

    it("is retryable, without naming pages or a changing list, when each read of a customer list repeats a different id", async () => {
      let request = 0;
      const { client, seen } = recordingClient(() => {
        const repeated = { id: 10 + request++ };
        return { data: { items: [repeated, { id: 1 }, repeated] } };
      });
      const err = await errorOf(
        client.getCustomerLiveOrders("me", customerParams),
      );
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(true);
      expect(err.message).toBe(
        "The live order list at /customers/me/orders/live could not be read completely: each of 3 reads returned an order twice in one response, not the same way each time, so no partial list is returned. No state was changed, so this read can safely be repeated.",
      );
      expect(seen).toHaveLength(3);
    });

    it("bills each request after the first as upstream call debt", async () => {
      jest.spyOn(Date, "now").mockReturnValue(NOW);
      _resetRateLimitsForTest();
      const { client } = recordingClient(shortOfItsTotal);
      await errorOf(client.getCustomerLiveOrders("me", customerParams));
      let admitted = 0;
      try {
        for (;;) {
          chargeRateLimit({});
          admitted++;
        }
      } catch {
        // the global bucket is empty
      }
      _resetRateLimitsForTest();
      expect(GLOBAL_PER_SECOND - admitted).toBe(2);
    });

    it("still walks the account list, which pages on every version", async () => {
      const pages = [orderRows(200), orderRows(5, 200)];
      const { client, seen } = recordingClient((config) => ({
        data: { items: pages[params(config)["page-offset"] as number] },
        pagination: { "total-items": 205, "total-pages": 2 },
      }));
      expect(await client.getLiveOrders(ACCOUNT)).toEqual(pages.flat());
      expect(seen.map((c) => params(c)["per-page"])).toEqual([200, 200]);
      expect(offsets(seen)).toEqual([0, 1]);
    });

    it("still requires total-items on the account list", async () => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(3) },
        pagination: { "total-pages": 1 },
      }));
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(/whose total-items is missing/);
      expect(seen).toHaveLength(1);
    });
  });
});

const ENDPOINTS = ["account", "customer"] as const;

const livePath = (endpoint: "account" | "customer") =>
  endpoint === "account" ? LIVE_PATH : "/customers/me/orders/live";

/**
 * Pages of `perPage` orders whatever per-page asks for, their ids unique
 * across pages, each sent with `pagination`.
 */
const fixedPages =
  (perPage: number, pagination: Record<string, unknown>): PageReply =>
  (config) => ({
    data: {
      items: orderRows(
        perPage,
        (params(config)["page-offset"] as number) * perPage,
      ),
    },
    pagination,
  });

/**
 * A live-orders read returns at most 10,000 orders: 50 pages at the 200 per
 * page it asks for. A page holding more than it asked for, or totals naming a
 * longer list, is refused on the page that shows it, before the next request.
 */
describe("live orders bounded at 10,000", () => {
  pinAcceptVersion("20261012");

  it.each(ENDPOINTS)(
    "refuses 50 pages of 20,000 orders on the %s endpoint after reading page 0",
    async (endpoint) => {
      const { client, seen } = recordingClient(
        fixedPages(20_000, { "total-items": 1_000_000, "total-pages": 50 }),
      );
      const err = await errorOf(readLive(client, endpoint));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        `The tastytrade API answered page 0 of ${livePath(endpoint)} with 20000 orders, more than the 200 per page this server asked for. No partial list is returned and no state was changed.`,
      );
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it.each(ENDPOINTS)(
    "refuses a page 0 of 201 orders on the %s endpoint, although its totals agree with it",
    async (endpoint) => {
      const { client, seen } = recordingClient(
        fixedPages(201, { "total-items": 201, "total-pages": 1 }),
      );
      const err = await errorOf(readLive(client, endpoint));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(
        /^The tastytrade API answered page 0 of \S+ with 201 orders, more than the 200 per page/,
      );
      expect(seen).toHaveLength(1);
    },
  );

  it("refuses a later page of 201 orders before requesting the next page", async () => {
    // Read to the end, the three pages hold the 601 orders total-items names.
    const { client, seen } = recordingClient((config) => {
      const offset = params(config)["page-offset"] as number;
      return {
        data: { items: orderRows(offset === 1 ? 201 : 200, offset * 1000) },
        pagination: { "total-items": 601, "total-pages": 3 },
      };
    });
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(
      `The tastytrade API answered page 1 of ${LIVE_PATH} with 201 orders, more than the 200 per page this server asked for. No partial list is returned and no state was changed.`,
    );
    expect(offsets(seen)).toEqual([0, 1]);
  });

  it.each(
    ENDPOINTS.flatMap((endpoint) =>
      [
        [200, 10_001, 50],
        [3, 1_000_000, 1],
      ].map(([rows, totalItems, totalPages]) => ({
        endpoint,
        rows,
        totalItems,
        totalPages,
      })),
    ),
  )(
    "refuses a page 0 on the $endpoint endpoint whose total-items is $totalItems, without reading further",
    async ({ endpoint, rows, totalItems, totalPages }) => {
      const { client, seen } = recordingClient(
        fixedPages(rows, {
          "total-items": totalItems,
          "total-pages": totalPages,
        }),
      );
      const err = await errorOf(readLive(client, endpoint));
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        `${livePath(endpoint)} has ${totalItems} live orders, more than the 10000 this server reads; refusing to return a partial list. No state was changed.`,
      );
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    },
  );

  it.each(ENDPOINTS)(
    "returns a list of exactly 10,000 orders on the %s endpoint, 50 full pages",
    async (endpoint) => {
      const { client, seen } = recordingClient(
        fixedPages(200, { "total-items": 10_000, "total-pages": 50 }),
      );
      expect(await readLive(client, endpoint)).toEqual(orderRows(10_000));
      expect(offsets(seen)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    },
  );

  describe("pinned to 20250813, where the customer list is one response", () => {
    pinAcceptVersion("20250813");

    const customerParams = { "account-numbers[]": [ACCOUNT] };

    it("returns a customer list of exactly 10,000 orders", async () => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(10_000) },
      }));
      expect(await client.getCustomerLiveOrders("me", customerParams)).toEqual(
        orderRows(10_000),
      );
      expect(seen).toHaveLength(1);
    });

    it("refuses a customer list of 10,001 orders without reading it again", async () => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(10_001) },
      }));
      const err = await errorOf(
        client.getCustomerLiveOrders("me", customerParams),
      );
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        "The tastytrade API answered /customers/me/orders/live with 10001 orders in one response, more than the 10000 this server reads. No partial list is returned and no state was changed.",
      );
      expect(err.hint).toMatch(/tastytrade_search_orders/);
      expect(seen).toHaveLength(1);
    });

    it("refuses a customer list whose block names 10,001 orders without reading it again", async () => {
      const { client, seen } = recordingClient(() => ({
        data: { items: orderRows(3) },
        pagination: { "total-items": 10_001, "total-pages": 1 },
      }));
      const err = await errorOf(
        client.getCustomerLiveOrders("me", customerParams),
      );
      expect(err.code).toBe("upstream_error");
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(
        "/customers/me/orders/live has 10001 live orders, more than the 10000 this server reads; refusing to return a partial list. No state was changed.",
      );
      expect(seen).toHaveLength(1);
    });
  });
});
