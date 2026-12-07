/**
 * API version 20261012 (live since 2026-10-12) requires `start-date` or
 * `start-at` on order searches. This server sends today's date as
 * Accept-Version, so it is on that version.
 *
 * Order searches that name no start get one DEFAULT_ORDER_SEARCH_DAYS back,
 * anchored on the end the caller gave, or on now when that end is later.
 * `start-at` is derived from `end-at` because the API ignores `end-at` once
 * `start-date` is present.
 */

import { describe, it, expect, jest, afterEach } from "@jest/globals";
import type { InternalAxiosRequestConfig } from "axios";
import {
  TastytradeClient,
  DEFAULT_ORDER_SEARCH_DAYS,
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
      data: { data: { items: [] } },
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
