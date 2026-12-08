/**
 * @jest-environment <rootDir>/test/non-utc-environment.mjs
 *
 * API version 20261012 (live since 2026-10-12) requires `start-date` or
 * `start-at` on order searches. This server sends today's date as
 * Accept-Version, so it is on that version.
 *
 * Order searches that name no start get one DEFAULT_ORDER_SEARCH_DAYS back,
 * anchored on the earliest of the ends the caller gave and now. `start-at` is
 * derived when there is an `end-at` because the API ignores `end-at` once
 * `start-date` is present.
 *
 * The file runs at UTC+05:30, so a time read in the process's own zone rather
 * than as UTC gives a different start than the literals below.
 */

import { describe, it, expect, jest, afterEach } from "@jest/globals";
import type { InternalAxiosRequestConfig } from "axios";
import {
  TastytradeClient,
  DEFAULT_ORDER_SEARCH_DAYS,
  withDefaultOrderSearchStart,
} from "../../src/api-client.js";
import type { HttpAdapter } from "../../src/api-client.js";

const ACCOUNT = "5WX00001";

/** A client whose adapter answers each request with an empty search. */
function recordingClient(): {
  client: TastytradeClient;
  seen: InternalAxiosRequestConfig[];
} {
  const seen: InternalAxiosRequestConfig[] = [];
  const adapter: HttpAdapter = (config) => {
    seen.push(config);
    return Promise.resolve({
      data: {
        data: { items: [] },
        pagination: { "total-items": 0, "total-pages": 0 },
      },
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

/**
 * The params of one search request. A search with no page_offset or per_page
 * reads every page, so each request here is page 0 at per-page 200: that is
 * checked, and the rest is returned for the test to compare.
 */
function params(config: InternalAxiosRequestConfig): Record<string, unknown> {
  const {
    "per-page": perPage,
    "page-offset": pageOffset,
    ...rest
  } = (config.params ?? {}) as Record<string, unknown>;
  expect({ perPage, pageOffset }).toEqual({ perPage: 200, pageOffset: 0 });
  return rest;
}

const NOW = Date.parse("2026-03-15T12:00:00.000Z");
/** A clock later than every end the anchoring tests give. */
const LATER = Date.parse("2026-06-01T12:00:00.000Z");

afterEach(() => {
  jest.restoreAllMocks();
});

describe("order search default start", () => {
  it("anchors start-date on end-date when only end-date is given", async () => {
    jest.spyOn(Date, "now").mockReturnValue(LATER);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "end-date": "2026-03-31" });
    expect(params(seen[0])).toEqual({
      "end-date": "2026-03-31",
      "start-date": "2026-03-01",
    });
  });

  it("anchors start-at on end-at, and adds no start-date that would make the API ignore end-at", async () => {
    jest.spyOn(Date, "now").mockReturnValue(LATER);
    const { client, seen } = recordingClient();
    await client.searchCustomerOrders("me", {
      "end-at": "2026-03-31T20:00:00Z",
    });
    expect(params(seen[0])).toEqual({
      "end-at": "2026-03-31T20:00:00Z",
      "start-at": "2026-03-01T20:00:00.000Z",
    });
  });

  it("defaults to DEFAULT_ORDER_SEARCH_DAYS before today, treating a null start as absent", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "start-date": null });
    expect(DEFAULT_ORDER_SEARCH_DAYS).toBe(30);
    expect(params(seen[0])).toEqual({ "start-date": "2026-02-13" });
  });

  it("gives a customer search with no params the same default", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchCustomerOrders("me");
    await client.getOrders(ACCOUNT);
    expect(params(seen[0])).toEqual({ "start-date": "2026-02-13" });
    expect(params(seen[1])).toEqual({ "start-date": "2026-02-13" });
  });

  it("treats an empty-string start as absent instead of sending it", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, {
      "start-date": "",
      "start-at": "",
      "end-at": "2026-03-10T00:00:00Z",
    });
    expect(params(seen[0])).toEqual({
      "end-at": "2026-03-10T00:00:00Z",
      "start-at": "2026-02-08T00:00:00.000Z",
    });
  });

  it("anchors on now, not on a future end-date, so the window still reaches back from today", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "end-date": "2099-12-31" });
    expect(params(seen[0])).toEqual({
      "end-date": "2099-12-31",
      "start-date": "2026-02-13",
    });
  });

  it("anchors on now, not on a future end-at", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchCustomerOrders("me", {
      "end-at": "2099-12-31T20:00:00Z",
    });
    expect(params(seen[0])).toEqual({
      "end-at": "2099-12-31T20:00:00Z",
      "start-at": "2026-02-13T12:00:00.000Z",
    });
  });

  it("drops an empty end-date or end-at instead of sending it", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "end-date": "" });
    await client.searchCustomerOrders("me", { "end-at": "" });
    expect(params(seen[0])).toEqual({ "start-date": "2026-02-13" });
    expect(params(seen[1])).toEqual({ "start-date": "2026-02-13" });
  });

  it("drops an empty start-at or end-date when a start-date is given", async () => {
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, {
      "start-date": "2026-01-01",
      "start-at": "",
      "end-date": "",
    });
    expect(params(seen[0])).toEqual({ "start-date": "2026-01-01" });
  });

  it("treats a blank start or end as absent instead of sending it", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "start-date": "  ", "end-at": " " });
    expect(params(seen[0])).toEqual({ "start-date": "2026-02-13" });
  });

  it("runs in a zone that is not UTC, so a local-time reading would show", () => {
    expect(new Date(NOW).getTimezoneOffset()).toBe(-330);
  });

  it.each([
    ["2026-03-31T20:00:00-05:00", "2026-03-02T01:00:00.000Z"],
    ["2026-03-31T20:00:00+0500", "2026-03-01T15:00:00.000Z"],
    ["2026-03-31 20:00:00+05:30", "2026-03-01T14:30:00.000Z"],
    ["2026-03-31T02:00:00+05:00", "2026-02-28T21:00:00.000Z"],
    ["2026-03-31T20:00Z", "2026-03-01T20:00:00.000Z"],
    ["2026-03-31T20:00:00.250Z", "2026-03-01T20:00:00.250Z"],
    ["2026-03-31T20:00:00.25Z", "2026-03-01T20:00:00.250Z"],
    ["2026-03-31T20:00:00.2509Z", "2026-03-01T20:00:00.250Z"],
    ["2026-03-31t20:00:00z", "2026-03-01T20:00:00.000Z"],
    ["2026-03-31T20:00:00", "2026-03-01T20:00:00.000Z"],
    ["2026-03-31 20:00:00", "2026-03-01T20:00:00.000Z"],
    ["2026-03-31 20:00", "2026-03-01T20:00:00.000Z"],
    ["2026-03-31", "2026-03-01T00:00:00.000Z"],
  ])(
    "anchors start-at on end-at %j, reading no zone as UTC",
    async (end, start) => {
      jest.spyOn(Date, "now").mockReturnValue(LATER);
      const { client, seen } = recordingClient();
      await client.searchCustomerOrders("me", { "end-at": end });
      expect(params(seen[0])).toEqual({ "end-at": end, "start-at": start });
    },
  );

  it("anchors on end-at when two valid ends disagree and end-at is the earlier", async () => {
    jest.spyOn(Date, "now").mockReturnValue(LATER);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, {
      "end-date": "2026-03-31",
      "end-at": "2026-01-31T20:00:00Z",
    });
    await client.searchOrders(ACCOUNT, {
      "end-date": "2026-03-10",
      "end-at": "2026-03-10T20:00:00Z",
    });
    expect(params(seen[0])).toEqual({
      "end-date": "2026-03-31",
      "end-at": "2026-01-31T20:00:00Z",
      "start-at": "2026-01-01T20:00:00.000Z",
    });
    // end-date runs to the end of its day, so an end-at that day is earlier.
    expect(params(seen[1])).toEqual({
      "end-date": "2026-03-10",
      "end-at": "2026-03-10T20:00:00Z",
      "start-at": "2026-02-08T20:00:00.000Z",
    });
  });

  it("anchors on the end of end-date's day when end-date is the earlier end", async () => {
    jest.spyOn(Date, "now").mockReturnValue(LATER);
    const { client, seen } = recordingClient();
    await client.searchCustomerOrders("me", {
      "end-date": "2026-01-31",
      "end-at": "2026-03-31T20:00:00Z",
    });
    // 30 days before 2026-02-01T00:00Z, so the start is inside end-date.
    expect(params(seen[0])).toEqual({
      "end-date": "2026-01-31",
      "end-at": "2026-03-31T20:00:00Z",
      "start-at": "2026-01-02T00:00:00.000Z",
    });
  });

  it("anchors on now when it is earlier than both ends", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, {
      "end-date": "2026-03-31",
      "end-at": "2026-03-31T20:00:00Z",
    });
    expect(params(seen[0])).toEqual({
      "end-date": "2026-03-31",
      "end-at": "2026-03-31T20:00:00Z",
      "start-at": "2026-02-13T12:00:00.000Z",
    });
  });

  it("leaves a search that already names a start alone", async () => {
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "start-at": "2026-01-01T00:00:00Z" });
    await client.searchCustomerOrders("me", {
      "start-date": "2025-01-01",
      "end-date": "2025-06-30",
    });
    expect(params(seen[0])).toEqual({ "start-at": "2026-01-01T00:00:00Z" });
    expect(params(seen[1])).toEqual({
      "start-date": "2025-01-01",
      "end-date": "2025-06-30",
    });
  });
});

/**
 * An end the helper cannot read gets no default. A start guessed from today
 * could fall after the caller's end, so the search would come back empty with
 * no sign anything was wrong; sent as given, the API refuses it instead.
 */
describe("order search with an end in a form the helper doesn't read", () => {
  const BAD_END_DATES = [
    "2025-01-31T00:00:00Z",
    " 2025-01-31",
    "2025-1-5",
    "20250131",
    "01/31/2025",
    "2025-02-30",
    "2025-13-01",
    "-271821-04-20",
    "+275760-09-13",
  ];
  const BAD_END_ATS = [
    "2026-03-31T20",
    "2026-03-31T2000Z",
    "2026-03-31T20:00:00+05",
    "2026-03-31T20:00:00+05:0",
    "2026-03-31T20:00:00.Z",
    "2026-03-31T20:00:00 Z",
    "2026-03-31T20:00:00GMT",
    "2026-03-31Z",
    "2026-03-31  20:00",
    " 2026-03-31T20:00:00Z",
    "2026-03-31T20:00:00Z\n",
    "2026-02-30",
    "2026-02-29T12:00:00Z",
    "2026-02-30T20:00:00Z",
    "2026-03-31T24:00:00Z",
    "2026-03-31T20:60Z",
    "2026-03-31T20:00:60Z",
    "2026-03-31T20:00:00+24:00",
    "2026-03-31T20:00:00+05:60",
    "-271821-04-20T00:00:00Z",
    "+275761-01-01T00:00:00Z",
  ];

  it.each(BAD_END_DATES)("adds no start for end-date %j", async (end) => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "end-date": end });
    expect(params(seen[0])).toEqual({ "end-date": end });
  });

  it.each(BAD_END_ATS)("adds no start for end-at %j", async (end) => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchCustomerOrders("me", { "end-at": end });
    expect(params(seen[0])).toEqual({ "end-at": end });
  });

  it("adds no start when either end is unreadable, even if the other is fine", async () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, {
      "end-date": "2026-03-10",
      "end-at": "2026-03-10T20:00:00+05",
    });
    await client.searchOrders(ACCOUNT, {
      "end-date": "03/10/2026",
      "end-at": "2026-03-10T20:00:00Z",
    });
    expect(params(seen[0])).toEqual({
      "end-date": "2026-03-10",
      "end-at": "2026-03-10T20:00:00+05",
    });
    expect(params(seen[1])).toEqual({
      "end-date": "03/10/2026",
      "end-at": "2026-03-10T20:00:00Z",
    });
  });

  it("adds no start, and does not throw, for a non-string end", () => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    // Reading { toString: 1 } as a string throws, so a missing type check
    // fails here rather than passing.
    const unprintable = { toString: 1 };
    for (const end of [20250131, unprintable]) {
      expect(withDefaultOrderSearchStart({ "end-date": end })).toEqual({
        "end-date": end,
      });
      expect(withDefaultOrderSearchStart({ "end-at": end })).toEqual({
        "end-at": end,
      });
    }
  });

  it("adds no start when 30 days back would fall before year 0", async () => {
    const { client, seen } = recordingClient();
    await client.searchOrders(ACCOUNT, { "end-date": "0000-01-10" });
    await client.searchOrders(ACCOUNT, { "end-at": "0000-01-10T00:00:00Z" });
    await client.searchOrders(ACCOUNT, { "end-date": "0000-01-31" });
    expect(params(seen[0])).toEqual({ "end-date": "0000-01-10" });
    expect(params(seen[1])).toEqual({ "end-at": "0000-01-10T00:00:00Z" });
    expect(params(seen[2])).toEqual({
      "end-date": "0000-01-31",
      "start-date": "0000-01-01",
    });
  });
});
