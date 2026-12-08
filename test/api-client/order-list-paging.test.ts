/**
 * The order searches and the complex-order list read every page unless the
 * caller asks for one, through the same pager as the live-order reads: every
 * page must carry `total-items` and `total-pages`, the orders returned must
 * number `total-items`, and anything else is an upstream_error, never a
 * partial list. Asked for one page (page_offset or per_page), they return that
 * page with the API's totals and say whether it is the whole result.
 *
 * Today's complex orders come back in one response with no pagination block,
 * and are read once, strictly, as the unpaged live-orders read is.
 *
 * A full read is measured against the result limit as its pages arrive, and
 * refused as result_too_large once it cannot fit, without reading further.
 */

import { describe, it, expect, jest, afterEach } from "@jest/globals";
import type { InternalAxiosRequestConfig } from "axios";
import { TastytradeClient } from "../../src/api-client.js";
import type { HttpAdapter, ResultLimit } from "../../src/api-client.js";
import { boundedDeep } from "../../src/safety/bounded-text.js";
import { adaptError } from "../../src/safety/errors.js";
import type { ToolError } from "../../src/safety/errors.js";

const ACCOUNT = "5WX00001";
const SEARCH_PATH = `/accounts/${ACCOUNT}/orders`;
const COMPLEX_PATH = `/accounts/${ACCOUNT}/complex-orders`;
const LIVE_COMPLEX_PATH = `/accounts/${ACCOUNT}/complex-orders/live`;

const SEARCH_HINT =
  "Repeating this read will not help. Narrow the search so fewer orders match (a later start_date, an earlier end_date, a status or an underlying_symbol), or read it one page at a time with page_offset and per_page; each page says how many orders match in total and whether it is the whole result.";
const COMPLEX_HINT =
  "Repeating this read will not help. Read tastytrade_get_complex_orders one page at a time with page_offset and per_page, or read a strategy you can name with tastytrade_get_complex_order.";
const LIVE_COMPLEX_INSTEAD =
  "To check a complex order whose id you know, read it with tastytrade_get_complex_order; otherwise read tastytrade_get_complex_orders one page at a time with page_offset and per_page.";
const LIVE_COMPLEX_HINT = `Repeating this read will not help. ${LIVE_COMPLEX_INSTEAD}`;
const NO_CHANGE =
  "The call made no change; repeating it unchanged will give the same answer.";

/** A client whose adapter answers each request from `reply` and records it. */
function recordingClient(
  reply: (config: InternalAxiosRequestConfig) => unknown,
  resultLimit?: ResultLimit,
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
    { adapter, tokenProvider: () => "t", resultLimit },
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

/** `n` order rows with ids `from`, `from + 1`, and so on. */
const orderRows = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ id: from + i }));

/** A response holding `rows`, with a pagination block. */
const pageOf = (
  rows: unknown[],
  totalItems: number,
  totalPages: number,
  extra: Record<string, unknown> = {},
) => ({
  data: { items: rows },
  pagination: {
    "total-items": totalItems,
    "total-pages": totalPages,
    ...extra,
  },
});

/** A server holding `list`, paged 200 at a time whatever is asked for. */
function listServer(
  list: unknown[],
  totalItems = list.length,
  resultLimit?: ResultLimit,
) {
  return recordingClient((config) => {
    const offset = Number(params(config)["page-offset"] ?? 0);
    return pageOf(
      list.slice(offset * 200, offset * 200 + 200),
      totalItems,
      Math.ceil(totalItems / 200),
      { "per-page": 200, "page-offset": offset },
    );
  }, resultLimit);
}

const offsets = (seen: InternalAxiosRequestConfig[]) =>
  seen.map((c) => params(c)["page-offset"]);

const NOW = Date.parse("2026-03-15T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
  jest.restoreAllMocks();
});

describe("order search, every page", () => {
  it("reads every page at per-page=200, with one start-date for all of them", async () => {
    // The clock moves two days between page reads: a start worked out per page
    // would differ between them.
    let now = NOW;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const all = orderRows(535);
    const { client, seen } = recordingClient((config) => {
      const offset = params(config)["page-offset"] as number;
      now += 2 * DAY;
      return pageOf(all.slice(offset * 200, offset * 200 + 200), 535, 3);
    });

    const result = await client.searchOrders(ACCOUNT);

    expect(result).toEqual({ items: all, complete: true, total_items: 535 });
    expect(seen.map((c) => c.url)).toEqual([
      SEARCH_PATH,
      SEARCH_PATH,
      SEARCH_PATH,
    ]);
    expect(seen.map(params)).toEqual(
      [0, 1, 2].map((offset) => ({
        "start-date": "2026-02-13",
        "per-page": 200,
        "page-offset": offset,
      })),
    );
  });

  it("treats a null page_offset and an undefined per_page as absent", async () => {
    const { client, seen } = listServer(orderRows(3));
    const result = await client.searchOrders(ACCOUNT, {
      "start-date": "2026-01-01",
      "page-offset": null,
      "per-page": undefined,
    });
    expect(result).toEqual({
      items: orderRows(3),
      complete: true,
      total_items: 3,
    });
    expect(params(seen[0])).toEqual({
      "start-date": "2026-01-01",
      "per-page": 200,
      "page-offset": 0,
    });
  });

  it("returns an empty search as complete, after one request", async () => {
    const { client, seen } = recordingClient(() => pageOf([], 0, 0));
    expect(
      await client.searchOrders(ACCOUNT, { "start-date": "2026-01-01" }),
    ).toEqual({ items: [], complete: true, total_items: 0 });
    expect(seen).toHaveLength(1);
  });

  it("refuses a page 0 with no pagination block, without a second request", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: orderRows(3) },
    }));
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { "start-date": "2026-01-01" }),
    );
    expect(err).toMatchObject({
      code: "upstream_error",
      retryable: false,
      hint: SEARCH_HINT,
    });
    expect(err.message).toBe(
      `The tastytrade API answered page 0 of ${SEARCH_PATH} without a pagination block, so it cannot be told whether more pages follow. No partial list is returned and no state was changed.`,
    );
    expect(seen).toHaveLength(1);
  });

  it("refuses a search of more than 10,000 orders after reading page 0", async () => {
    const { client, seen } = recordingClient(() =>
      pageOf(orderRows(200), 10_001, 50),
    );
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { "start-date": "2026-01-01" }),
    );
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.hint).toBe(SEARCH_HINT);
    expect(err.message).toBe(
      `${SEARCH_PATH} has 10001 orders, more than the 10000 this server reads; refusing to return a partial list. No state was changed.`,
    );
    expect(seen).toHaveLength(1);
  });

  it("refuses a page holding more than 200 orders before asking for the next", async () => {
    const pages = [orderRows(200), orderRows(201, 200), orderRows(134, 401)];
    const { client, seen } = recordingClient((config) =>
      pageOf(pages[params(config)["page-offset"] as number], 535, 3),
    );
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { "start-date": "2026-01-01" }),
    );
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(
      `The tastytrade API answered page 1 of ${SEARCH_PATH} with 201 orders, more than the 200 per page this server asked for. No partial list is returned and no state was changed.`,
    );
    expect(offsets(seen)).toEqual([0, 1]);
  });

  it("refuses orders that fall short of total-items the same way on every pass", async () => {
    const all = orderRows(534);
    const { client, seen } = listServer(all, 535);
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { "start-date": "2026-01-01" }),
    );
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.hint).toBe(SEARCH_HINT);
    expect(err.message).toBe(
      `The tastytrade API's totals for ${SEARCH_PATH} did not match the orders it returned: 534 orders came back on 3 pages, although total-items is 535, the same on each of 3 reads. No partial list is returned and no state was changed.`,
    );
    expect(offsets(seen)).toEqual([0, 1, 2, 0, 1, 2, 0, 1, 2]);
  });

  it("names the order list, not the live one, when it keeps changing", async () => {
    let request = 0;
    const { client } = recordingClient((config) => {
      const offset = params(config)["page-offset"] as number;
      // A different list on each pass, each moving between its two pages.
      const pass = Math.floor(request++ / 2);
      return pageOf(orderRows(offset === 0 ? 200 : 1, pass), 201, 2);
    });
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { "start-date": "2026-01-01" }),
    );
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(
      new RegExp(`^The order list at ${SEARCH_PATH} was changing too fast`),
    );
  });

  it("sends account-numbers[] on every page of a customer search", async () => {
    const { client, seen } = listServer(orderRows(250));
    const result = await client.searchCustomerOrders("me", {
      "account-numbers[]": [ACCOUNT, "5WX00002"],
      "start-date": "2026-01-01",
    });
    expect(result).toEqual({
      items: orderRows(250),
      complete: true,
      total_items: 250,
    });
    expect(seen.map((c) => c.url)).toEqual([
      "/customers/me/orders",
      "/customers/me/orders",
    ]);
    for (const config of seen) {
      expect(params(config)["account-numbers[]"]).toEqual([
        ACCOUNT,
        "5WX00002",
      ]);
    }
    expect(offsets(seen)).toEqual([0, 1]);
  });
});

describe("order search, one page", () => {
  const params535 = { "start-date": "2026-01-01" };

  it("returns the page asked for with its totals, and says it is not the whole result", async () => {
    const { client, seen } = listServer(orderRows(535));
    const result = await client.searchOrders(ACCOUNT, {
      ...params535,
      "page-offset": 1,
    });
    expect(result).toEqual({
      items: orderRows(200, 200),
      complete: false,
      total_items: 535,
      total_pages: 3,
      page_offset: 1,
      per_page: 200,
      next_page_offset: 2,
    });
    // One request, with the params as given: no per-page added.
    expect(seen).toHaveLength(1);
    expect(params(seen[0])).toEqual({ ...params535, "page-offset": 1 });
  });

  it("says a single page holding every order is the whole result", async () => {
    const { client, seen } = recordingClient(() => pageOf(orderRows(3), 3, 1));
    const result = await client.searchOrders(ACCOUNT, {
      ...params535,
      "page-offset": 0,
      "per-page": 200,
    });
    expect(result).toEqual({
      items: orderRows(3),
      complete: true,
      total_items: 3,
      total_pages: 1,
      page_offset: 0,
      per_page: 200,
      next_page_offset: null,
    });
    expect(seen).toHaveLength(1);
  });

  it("does not call a page complete when its rows and totals disagree", async () => {
    const page = (rows: unknown[], items: number, pages: number) =>
      recordingClient(() => pageOf(rows, items, pages)).client.searchOrders(
        ACCOUNT,
        { ...params535, "per-page": 5 },
      );
    // Fewer rows than total-items, an id twice, and orders on a list the
    // block says has no pages.
    expect((await page(orderRows(2), 3, 1)).complete).toBe(false);
    expect((await page([{ id: 1 }, { id: 1 }], 2, 1)).complete).toBe(false);
    expect((await page(orderRows(2), 2, 0)).complete).toBe(false);
    // Rows and totals that agree, for contrast.
    expect((await page(orderRows(2), 2, 1)).complete).toBe(true);
  });

  it("does not call a page complete when it is not page 0, or the block names a second page", async () => {
    // Each page holds total-items orders, once each, so only the page number
    // or total-pages can say it is not the whole result.
    const page = (offset: number, pages: number) =>
      recordingClient(() => pageOf(orderRows(2), 2, pages)).client.searchOrders(
        ACCOUNT,
        {
          ...params535,
          "page-offset": offset,
          "per-page": 5,
        },
      );
    expect(await page(1, 1)).toMatchObject({
      complete: false,
      page_offset: 1,
    });
    expect(await page(0, 2)).toMatchObject({
      complete: false,
      next_page_offset: 1,
    });
    expect((await page(0, 1)).complete).toBe(true);
  });

  it("refuses one page with no pagination block", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: orderRows(3) },
    }));
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { ...params535, "page-offset": 2 }),
    );
    expect(err).toMatchObject({
      code: "upstream_error",
      retryable: false,
      hint: SEARCH_HINT,
    });
    expect(err.message).toBe(
      `The tastytrade API answered page 2 of ${SEARCH_PATH} without a pagination block, so it cannot be told whether more pages follow. No partial list is returned and no state was changed.`,
    );
    expect(seen).toHaveLength(1);
  });

  it("refuses one page holding more than 200 orders", async () => {
    const { client } = recordingClient(() => pageOf(orderRows(201), 201, 1));
    const err = await errorOf(
      client.searchOrders(ACCOUNT, { ...params535, "per-page": 200 }),
    );
    expect(err.code).toBe("upstream_error");
    expect(err.message).toMatch(/with 201 orders, more than the 200 per page/);
  });

  it("returns a page past the end as empty and incomplete, with no next page", async () => {
    const { client } = listServer(orderRows(535));
    const result = await client.searchOrders(ACCOUNT, {
      ...params535,
      "page-offset": 5,
    });
    expect(result).toEqual({
      items: [],
      complete: false,
      total_items: 535,
      total_pages: 3,
      page_offset: 5,
      per_page: 200,
      next_page_offset: null,
    });
  });

  it("reports an offset sent as text as the page the API says it answered", async () => {
    const { client } = listServer(orderRows(535));
    const result = await client.searchOrders(ACCOUNT, {
      ...params535,
      "page-offset": "1",
    });
    expect(result).toMatchObject({ page_offset: 1, next_page_offset: 2 });

    // And refuses the page when the API does not say which page it is.
    const bare = recordingClient(() => pageOf(orderRows(3), 535, 3));
    const err = await errorOf(
      bare.client.searchOrders(ACCOUNT, { ...params535, "page-offset": "1" }),
    );
    expect(err.code).toBe("upstream_error");
    expect(err.message).toMatch(/without saying which page it is/);
  });

  it("leaves per_page out when neither the caller nor the API names one", async () => {
    const { client } = recordingClient(() => pageOf(orderRows(3), 3, 1));
    const result = await client.searchOrders(ACCOUNT, {
      ...params535,
      "page-offset": 0,
    });
    expect(result).not.toHaveProperty("per_page");
    expect(result.complete).toBe(true);
  });
});

describe("complex orders", () => {
  it("reads every page of the complex-order list at per-page=200", async () => {
    const { client, seen } = listServer(orderRows(201));
    const result = await client.getComplexOrders(ACCOUNT);
    expect(result).toEqual({
      items: orderRows(201),
      complete: true,
      total_items: 201,
    });
    expect(seen.map((c) => c.url)).toEqual([COMPLEX_PATH, COMPLEX_PATH]);
    expect(seen.map(params)).toEqual([
      { "per-page": 200, "page-offset": 0 },
      { "per-page": 200, "page-offset": 1 },
    ]);
  });

  it("sends a one-page complex read with the params as given", async () => {
    const { client, seen } = recordingClient(() =>
      pageOf(orderRows(5), 12, 3, { "per-page": 5 }),
    );
    const result = await client.getComplexOrders(ACCOUNT, {
      "page-offset": 0,
      "per-page": 5,
    });
    expect(params(seen[0])).toEqual({ "page-offset": 0, "per-page": 5 });
    expect(result).toEqual({
      items: orderRows(5),
      complete: false,
      total_items: 12,
      total_pages: 3,
      page_offset: 0,
      per_page: 5,
      next_page_offset: 1,
    });
  });

  it("gives a complex-order list error the complex-order hint", async () => {
    const { client } = recordingClient(() => ({ data: {} }));
    const err = await errorOf(client.getComplexOrders(ACCOUNT));
    expect(err.hint).toBe(COMPLEX_HINT);
    expect(err.message).toBe(
      `The tastytrade API answered page 0 of ${COMPLEX_PATH} without an items array, so the complex orders could not be read. No state was changed.`,
    );
  });
});

describe("today's complex orders", () => {
  it("returns the list from one response with no pagination block", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: [{ id: "a" }, { id: "b" }] },
    }));
    expect(await client.getLiveComplexOrders(ACCOUNT)).toEqual([
      { id: "a" },
      { id: "b" },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(LIVE_COMPLEX_PATH);
    expect(params(seen[0])).toEqual({});
  });

  it("refuses an answer with no items array instead of returning it", async () => {
    const { client, seen } = recordingClient(() => ({ data: {} }));
    const err = await errorOf(client.getLiveComplexOrders(ACCOUNT));
    expect(err).toMatchObject({
      code: "upstream_error",
      retryable: false,
      hint: LIVE_COMPLEX_HINT,
    });
    expect(err.message).toBe(
      `The tastytrade API answered ${LIVE_COMPLEX_PATH} without an items array, so the complex orders could not be read. No state was changed.`,
    );
    expect(seen).toHaveLength(1);
  });

  it("refuses a pagination block naming more than one page", async () => {
    const { client } = recordingClient(() => pageOf([{ id: "a" }], 2, 2));
    const err = await errorOf(client.getLiveComplexOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(
      `The tastytrade API answered ${LIVE_COMPLEX_PATH} with 2 pages, although this list is read in one response. No partial list is returned and no state was changed.`,
    );
  });

  it("refuses a list holding one complex order twice on every read", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: [{ id: "a" }, { id: "a" }] },
    }));
    const err = await errorOf(client.getLiveComplexOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(
      `The tastytrade API listed order a twice in one response, the same on each of 3 reads of ${LIVE_COMPLEX_PATH}, so it cannot be told which copy is current. No partial list is returned and no state was changed.`,
    );
    expect(seen).toHaveLength(3);
  });
});

describe("the result limit, read as the pages arrive", () => {
  const START = { "start-date": "2026-01-01" };
  const BIG = 1024 * 1024 * 1024;
  const SEARCH_CAP_HINT =
    "Ask for less: a narrower start_date and end_date, a status or underlying_symbol filter, or one page at a time with page_offset and per_page.";
  const fmt = (n: number) => n.toLocaleString("en-US");
  /** The compact-JSON bytes of a full read's result holding `rows`. */
  const fullBytes = (rows: unknown[], total: number) =>
    Buffer.byteLength(
      JSON.stringify({ items: rows, complete: true, total_items: total }),
      "utf8",
    );
  /** `n` rows of 50 JSON values each: the row, its id, legs and 47 numbers. */
  const wideRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: i,
      legs: new Array<number>(47).fill(0),
    }));

  it("stops a search at the page whose orders pass the byte limit", async () => {
    const all = orderRows(535);
    const limit = fullBytes(all.slice(0, 400), 535) - 1;
    const { client, seen } = listServer(all, 535, { bytes: limit, nodes: BIG });
    const err = await errorOf(client.searchOrders(ACCOUNT, START));
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: `${NO_CHANGE} ${SEARCH_CAP_HINT}`,
    });
    expect(err.message).toBe(
      `${SEARCH_PATH} has 535 orders on 3 pages, and a result holding the 400 on pages 0 to 1 already comes to ${fmt(limit + 1)} bytes as compact JSON, over the ${fmt(limit)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. The remaining pages were not read, and no partial list is returned. No state was changed.`,
    );
    // Page 2 is never asked for, and no second pass starts.
    expect(offsets(seen)).toEqual([0, 1]);
  });

  it("returns a search at exactly the byte limit, and refuses it one byte under", async () => {
    const all = orderRows(535);
    const exact = fullBytes(all, 535);
    const fits = listServer(all, 535, { bytes: exact, nodes: BIG });
    expect(await fits.client.searchOrders(ACCOUNT, START)).toEqual({
      items: all,
      complete: true,
      total_items: 535,
    });
    const over = listServer(all, 535, { bytes: exact - 1, nodes: BIG });
    const err = await errorOf(over.client.searchOrders(ACCOUNT, START));
    expect(err.code).toBe("result_too_large");
    expect(err.message).toBe(
      `${SEARCH_PATH} has 535 orders on 3 pages, and a result holding the 535 on pages 0 to 2 already comes to ${fmt(exact)} bytes as compact JSON, over the ${fmt(exact - 1)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. No partial list is returned. No state was changed.`,
    );
    expect(offsets(over.seen)).toEqual([0, 1, 2]);
  });

  it("stops at the page whose orders pass the node budget, however high the byte limit", async () => {
    const all = wideRows(535);
    // The result, its items array, complete and total_items, then 50 a row;
    // the walk that bounds every result agrees on the count.
    const exact = 4 + 535 * 50;
    const whole = { items: all, complete: true, total_items: 535 };
    const dropped = (budget: number) =>
      boundedDeep(whole, { nodeBudget: budget }).tally.nodesDroppedByBudget;
    expect([dropped(exact), dropped(exact - 1) > 0]).toEqual([0, true]);

    const fits = listServer(all, 535, { bytes: BIG, nodes: exact });
    expect(await fits.client.searchOrders(ACCOUNT, START)).toEqual(whole);

    const limit = 4 + 400 * 50 - 1;
    const { client, seen } = listServer(all, 535, { bytes: BIG, nodes: limit });
    const err = await errorOf(client.searchOrders(ACCOUNT, START));
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: `${NO_CHANGE} ${SEARCH_CAP_HINT}`,
    });
    expect(err.message).toBe(
      `${SEARCH_PATH} has 535 orders on 3 pages, and a result holding the 400 on pages 0 to 1 already comes to 20,004 JSON values, over the 20,003 one tool result can carry. The remaining pages were not read, and no partial list is returned. No state was changed.`,
    );
    expect(offsets(seen)).toEqual([0, 1]);
  });

  it("holds the complex-order list to the limit, with the complex-order hint", async () => {
    const all = orderRows(201);
    const limit = fullBytes(all.slice(0, 200), 201) - 1;
    const { client, seen } = listServer(all, 201, { bytes: limit, nodes: BIG });
    const err = await errorOf(client.getComplexOrders(ACCOUNT));
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: `${NO_CHANGE} Ask for less: read one page at a time with page_offset and per_page.`,
    });
    expect(err.message).toBe(
      `${COMPLEX_PATH} has 201 complex orders on 2 pages, and a result holding the 200 on page 0 already comes to ${fmt(limit + 1)} bytes as compact JSON, over the ${fmt(limit)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. The remaining pages were not read, and no partial list is returned. No state was changed.`,
    );
    expect(offsets(seen)).toEqual([0]);
  });

  it("refuses one page over the node budget instead of letting it be cut short", async () => {
    // The result, items and six paging fields, then 50 values a row.
    const exact = 8 + 200 * 50;
    const page = (nodes: number) =>
      recordingClient(() => pageOf(wideRows(200), 535, 3), {
        bytes: BIG,
        nodes,
      }).client.searchOrders(ACCOUNT, {
        ...START,
        "page-offset": 0,
        "per-page": 200,
      });
    expect((await page(exact)).items).toHaveLength(200);
    const err = await errorOf(page(exact - 1));
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: `${NO_CHANGE} Ask for less: a smaller per_page.`,
    });
    expect(err.message).toBe(
      `Page 0 of ${SEARCH_PATH}, with its totals, holds 10,008 JSON values, over the 10,007 one tool result can carry. No partial list is returned and no state was changed.`,
    );
  });

  it("refuses today's complex orders over the node budget, after one read", async () => {
    // The array, then 50 values a row.
    const rows = wideRows(10);
    const read = (nodes: number) =>
      recordingClient(() => ({ data: { items: rows } }), { bytes: BIG, nodes });
    expect(await read(501).client.getLiveComplexOrders(ACCOUNT)).toEqual(rows);
    const { client, seen } = read(500);
    const err = await errorOf(client.getLiveComplexOrders(ACCOUNT));
    expect(err).toMatchObject({
      code: "result_too_large",
      retryable: false,
      hint: `${NO_CHANGE} ${LIVE_COMPLEX_INSTEAD}`,
    });
    expect(err.message).toBe(
      `${LIVE_COMPLEX_PATH} has 10 complex orders on 1 page, and a result holding the 10 on page 0 already comes to 501 JSON values, over the 500 one tool result can carry. No partial list is returned. No state was changed.`,
    );
    expect(seen).toHaveLength(1);
  });

  describe("on today's orders", () => {
    const LIVE_PATH = `/accounts/${ACCOUNT}/orders/live`;
    const LIVE_TOO_LARGE = `${NO_CHANGE} To check for a particular order, search instead: tastytrade_search_orders for one account or tastytrade_search_customer_orders across accounts, with a start_date on or before the day the order was placed and a status or underlying_symbol that narrows it, and no page_offset or per_page.`;
    /** The compact-JSON bytes of `rows` as a bare array, as they come back. */
    const bareBytes = (rows: unknown[]) =>
      Buffer.byteLength(JSON.stringify(rows), "utf8");

    it("stops at the page whose orders pass the node budget, counting the bare array", async () => {
      const all = wideRows(535);
      // The array, then 50 values a row; the bounding walk agrees.
      const exact = 1 + 535 * 50;
      const dropped = (budget: number) =>
        boundedDeep(all, { nodeBudget: budget }).tally.nodesDroppedByBudget;
      expect([dropped(exact), dropped(exact - 1) > 0]).toEqual([0, true]);

      const fits = listServer(all, 535, { bytes: BIG, nodes: exact });
      expect(await fits.client.getLiveOrders(ACCOUNT)).toEqual(all);

      const limit = 1 + 400 * 50 - 1;
      const { client, seen } = listServer(all, 535, {
        bytes: BIG,
        nodes: limit,
      });
      const err = await errorOf(client.getLiveOrders(ACCOUNT));
      expect(err).toMatchObject({
        code: "result_too_large",
        retryable: false,
        hint: LIVE_TOO_LARGE,
      });
      expect(err.message).toBe(
        `${LIVE_PATH} has 535 live orders on 3 pages, and a result holding the 400 on pages 0 to 1 already comes to 20,001 JSON values, over the 20,000 one tool result can carry. The remaining pages were not read, and no partial list is returned. No state was changed.`,
      );
      expect(offsets(seen)).toEqual([0, 1]);
    });

    it("returns them at exactly the byte limit, and refuses them one byte under", async () => {
      const all = orderRows(535);
      const exact = bareBytes(all);
      const fits = listServer(all, 535, { bytes: exact, nodes: BIG });
      expect(await fits.client.getLiveOrders(ACCOUNT)).toEqual(all);
      const over = listServer(all, 535, { bytes: exact - 1, nodes: BIG });
      const err = await errorOf(over.client.getLiveOrders(ACCOUNT));
      expect(err.code).toBe("result_too_large");
      expect(err.message).toBe(
        `${LIVE_PATH} has 535 live orders on 3 pages, and a result holding the 535 on pages 0 to 2 already comes to ${fmt(exact)} bytes as compact JSON, over the ${fmt(exact - 1)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. No partial list is returned. No state was changed.`,
      );
      expect(offsets(over.seen)).toEqual([0, 1, 2]);
    });

    it("measures the one response the customer endpoint sends before 20261012", async () => {
      const previous = process.env.TASTYTRADE_ACCEPT_VERSION;
      process.env.TASTYTRADE_ACCEPT_VERSION = "20250813";
      try {
        const rows = orderRows(300);
        const exact = bareBytes(rows);
        const answer = () => ({ data: { items: rows } });
        const fits = recordingClient(answer, { bytes: exact, nodes: BIG });
        expect(await fits.client.getCustomerLiveOrders("me")).toEqual(rows);
        const { client, seen } = recordingClient(answer, {
          bytes: exact - 1,
          nodes: BIG,
        });
        const err = await errorOf(client.getCustomerLiveOrders("me"));
        expect(err).toMatchObject({
          code: "result_too_large",
          retryable: false,
          hint: LIVE_TOO_LARGE,
        });
        expect(err.message).toBe(
          `/customers/me/orders/live has 300 live orders on 1 page, and a result holding the 300 on page 0 already comes to ${fmt(exact)} bytes as compact JSON, over the ${fmt(exact - 1)}-byte limit for one tool result set by TASTYTRADE_MAX_RESULT_BYTES. No partial list is returned. No state was changed.`,
        );
        // One request, and no re-read.
        expect(seen).toHaveLength(1);
        expect(params(seen[0])).toEqual({});
      } finally {
        if (previous === undefined)
          delete process.env.TASTYTRADE_ACCEPT_VERSION;
        else process.env.TASTYTRADE_ACCEPT_VERSION = previous;
      }
    });
  });
});
