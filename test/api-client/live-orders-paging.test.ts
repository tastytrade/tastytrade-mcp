/**
 * order-api's API version 20261012 (mounted 2026-10-12) paginates
 * `/customers/{id}/orders/live`, and `/accounts/{n}/orders/live` is paged too.
 * This server sends today's date as Accept-Version, so it is on that version.
 *
 * Both live-orders reads walk every page at per-page=200. They are the
 * reconciliation read after an in-doubt write, so a malformed page or a
 * runaway walk is an upstream_error, never a partial or empty list.
 */

import { describe, it, expect } from "@jest/globals";
import type { InternalAxiosRequestConfig } from "axios";
import { TastytradeClient } from "../../src/api-client.js";
import type { HttpAdapter } from "../../src/api-client.js";
import { adaptError } from "../../src/safety/errors.js";
import type { ToolError } from "../../src/safety/errors.js";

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

describe("live orders paging", () => {
  it("fetches every page at per-page=200 and concatenates them", async () => {
    const pages = [[{ id: 1 }, { id: 2 }], [{ id: 3 }]];
    const { client, seen } = recordingClient((config) => ({
      data: { items: pages[params(config)["page-offset"] as number] },
      pagination: { "total-pages": 2 },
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

  it("treats a response without pagination as the only page", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: [{ id: 1 }] },
    }));
    expect(await client.getCustomerLiveOrders("me")).toEqual([{ id: 1 }]);
    expect(seen).toHaveLength(1);
  });

  it("stops on an empty page and dedupes a row shifted across the page boundary", async () => {
    // An order placed mid-walk pushes id 2 from page 0 onto page 1.
    const pages = [[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }], []];
    const { client, seen } = recordingClient((config) => ({
      data: { items: pages[params(config)["page-offset"] as number] },
      pagination: { "total-pages": 5 },
    }));
    expect(await client.getLiveOrders(ACCOUNT)).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
    expect(seen).toHaveLength(3);
  });

  it("is an upstream_error, not an empty list, when a page has no items array", async () => {
    const { client } = recordingClient(() => ({ data: { items: { id: 1 } } }));
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(err.retryable).toBe(false);
  });

  it("refuses to return a partial list past the page cap", async () => {
    const { client, seen } = recordingClient(() => ({
      data: { items: [{ id: 1 }] },
      pagination: { "total-pages": 1000 },
    }));
    const err = await errorOf(client.getLiveOrders(ACCOUNT));
    expect(err.code).toBe("upstream_error");
    expect(seen).toHaveLength(50);
  });
});
