/**
 * The argument checks made before anything is sent, the advice after a cancel
 * whose outcome is unknown, and what a token says when it is presented again
 * after its call was refused before sending. "Nothing sent" means the call left
 * `h.requests` unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { createHarness, callOk } from "./harness.js";
import type { Harness, Route, RouteReply } from "./harness.js";
import {
  STRICT_ARGUMENT_TOOLS,
  TOOL_ANNOTATIONS,
  undeclaredArgument,
} from "../../src/mcp-server/index.js";
import { _resetRateLimitsForTest } from "../../src/safety/rate-limit.js";
import { _resetTokensForTest } from "../../src/safety/confirmation.js";

const ACCT = "5WX00001";
const ORDERS = `/accounts/${ACCT}/orders`;

let h: Harness | undefined;
beforeEach(() => _resetTokensForTest());
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The call's error envelope (undefined on success) and what it sent. */
async function call(name: string, args: Record<string, unknown>) {
  _resetRateLimitsForTest();
  const before = h!.requests.length;
  const res: any = await h!.client.callTool({ name, arguments: args });
  const sent = h!.requests.slice(before).map((r) => `${r.method} ${r.url}`);
  const error = res.isError ? JSON.parse(res.content[0].text) : undefined;
  return { error, sent };
}

async function schemas(filter: (name: string) => boolean = () => true) {
  const { tools } = await h!.client.listTools();
  return tools
    .filter((t) => filter(t.name))
    .map((t) => [t.name, t.inputSchema as any] as const);
}

const LEG = {
  symbol: "AAPL",
  instrument_type: "Equity",
  action: "Buy to Open",
  quantity: 1,
};
const PLACE_ARGS = {
  account_number: ACCT,
  order_type: "Limit",
  time_in_force: "Day",
  price: "10.00",
  price_effect: "Debit",
  legs: [LEG],
};
const SIZE = 100_000;

/** Dry-run and place routes; `submit` answers the live POST. */
function placeRoutes(
  o: { frozen?: boolean; onChecks?: () => void; submit?: RouteReply } = {},
): Route[] {
  const bp = {
    "change-in-buying-power": "10.00",
    "change-in-buying-power-effect": "Debit",
  };
  const status = {
    "account-number": ACCT,
    "is-frozen": o.frozen === true,
    "is-closing-only": false,
    "is-in-margin-call": false,
  };
  const limits = {
    "account-number": ACCT,
    "equity-order-size": SIZE,
    "equity-option-order-size": SIZE,
    "future-order-size": SIZE,
    "future-option-order-size": SIZE,
  };
  const dryRun = {
    order: { id: 1, status: "Received" },
    warnings: [],
    "buying-power-effect": bp,
  };
  return [
    { matcher: `${ORDERS}/dry-run`, method: "POST", reply: { data: dryRun } },
    { matcher: `/accounts/${ACCT}/position-limit`, reply: { data: limits } },
    {
      matcher: `/accounts/${ACCT}/trading-status`,
      reply: () => {
        o.onChecks?.();
        return { data: status };
      },
    },
    {
      matcher: ORDERS,
      method: "POST",
      reply: o.submit ?? { data: { order: { id: 9, status: "Received" } } },
    },
  ];
}

const livePosts = () =>
  h!.requests.filter((r) => r.method === "POST" && r.url === ORDERS);

async function dryRunToken(): Promise<string> {
  const dry: any = await callOk(h!, "tastytrade_dry_run_order", PLACE_ARGS);
  return dry.confirmation_token;
}

const place = (token: string, extra: object = {}) =>
  call("tastytrade_place_order", {
    ...PLACE_ARGS,
    ...extra,
    confirmation_token: token,
  });

describe("a call missing a required argument", () => {
  it("is refused by every tool that declares one, before anything is sent", async () => {
    h = await createHarness();
    const tools = (await schemas()).filter(([, s]) => s.required?.length);
    expect(tools.length).toBeGreaterThanOrEqual(60);
    const wrong: string[] = [];
    for (const [name, schema] of tools) {
      const { error, sent } = await call(name, {});
      const list = (schema.required as string[])
        .filter((k) => k !== "confirmation_token")
        .map((k) => `\`${k}\``)
        .join(", ");
      const expected = `Arguments for "${name}" are missing ${list}, which this tool requires, so nothing was sent.`;
      const ok = error?.code === "validation" && error.message === expected;
      if (!ok || sent.length) wrong.push(`${name}: ${error?.message} ${sent}`);
    }
    expect(wrong).toEqual([]);
  });

  it("counts a null argument as missing", async () => {
    h = await createHarness();
    const { error, sent } = await call("tastytrade_get_order", {
      account_number: ACCT,
      order_id: null,
    });
    expect(error).toEqual({
      code: "validation",
      message:
        'Arguments for "tastytrade_get_order" are missing `order_id`, which this tool requires, so nothing was sent.',
      retryable: false,
      hint: "Send every argument tools/list marks required for this tool.",
    });
    expect(sent).toEqual([]);
  });

  it("leaves a missing confirmation token to the token check", async () => {
    h = await createHarness();
    const { error, sent } = await call("tastytrade_place_order", PLACE_ARGS);
    expect(error?.code).toBe("dry_run_required");
    expect(error?.message).toContain("none was passed.");
    expect(sent).toEqual([]);
  });

  it("accepts an argument that is present but empty", async () => {
    h = await createHarness();
    const { error } = await call("tastytrade_search_customer_orders", {
      account_numbers: [],
    });
    expect(error?.message ?? "").not.toContain("which this tool requires");
  });
});

/** One value per required argument, from its schema. */
function requiredArgs(schema: any): Record<string, unknown> {
  const special: Record<string, unknown> = {
    account_number: ACCT,
    account_numbers: [ACCT],
    confirmation_token: "t",
  };
  return Object.fromEntries(
    (schema.required ?? []).map((key: string) => {
      const prop = schema.properties?.[key] ?? {};
      if (key in special) return [key, special[key]];
      if (prop.enum) return [key, prop.enum[0]];
      return [key, prop.type === "array" ? [] : "1"];
    }),
  );
}

/** A value with every declared key filled, at every level. */
function filled(s: any): unknown {
  if (s.enum) return s.enum[0];
  if (s.properties) {
    const entries = Object.entries(s.properties);
    return Object.fromEntries(entries.map(([k, v]) => [k, filled(v)]));
  }
  if (s.type === "array") return s.items ? [filled(s.items)] : [];
  return s.type === "number" || s.type === "integer" ? 1 : "x";
}

describe("an order-tool argument the schema does not declare", () => {
  const strict = (name: string) => STRICT_ARGUMENT_TOOLS.has(name);

  it("is refused by every order tool, before anything is sent", async () => {
    h = await createHarness();
    const tools = await schemas(strict);
    expect(tools).toHaveLength(21);
    const wrong: string[] = [];
    for (const [name, schema] of tools) {
      const args = { ...requiredArgs(schema), zz_not_a_parameter: 1 };
      const { error, sent } = await call(name, args);
      const expected = `${name} has no parameter zz_not_a_parameter, so the call is refused rather than the key ignored. Nothing was sent.`;
      const ok = error?.code === "validation" && error.message === expected;
      if (!ok || sent.length) wrong.push(`${name}: ${error?.message} ${sent}`);
    }
    expect(wrong).toEqual([]);
  });

  it("refuses a filter the customer search does not have, rather than searching without it", async () => {
    h = await createHarness();
    const { error, sent } = await call("tastytrade_search_customer_orders", {
      account_numbers: [ACCT],
      symbol: "AAPL",
    });
    expect(error?.code).toBe("validation");
    expect(error?.message).toContain("has no parameter symbol,");
    expect(error?.hint).toMatch(/^Remove symbol and call again\..*underlying_/);
    expect(sent).toEqual([]);
  });

  it("refuses a misspelled leg field, and its token then places the corrected order", async () => {
    h = await createHarness({ routes: placeRoutes() });
    const token = await dryRunToken();
    const { error, sent } = await place(token, { legs: [{ ...LEG, qty: 1 }] });
    expect(error?.message).toContain("has no parameter legs[0].qty,");
    expect(error?.hint).toBe(
      "Remove legs[0].qty and call again. Parameters at that level: symbol, instrument_type, action, quantity.",
    );
    expect(sent).toEqual([]);
    expect((await place(token)).error).toBeUndefined();
    expect(livePosts()).toHaveLength(1);
  });

  const PART = { order_type: "Limit", time_in_force: "Day", legs: [LEG] };
  it.each([
    [
      "orders[1].legs[0].bogus",
      {
        type: "OCO",
        orders: [PART, { ...PART, legs: [{ ...LEG, bogus: 1 }] }],
      },
    ],
    [
      "trigger_order.bogus",
      { type: "OTO", trigger_order: { ...PART, bogus: 1 }, orders: [PART] },
    ],
  ])("refuses a complex order carrying %s", async (path, body) => {
    h = await createHarness();
    const { error, sent } = await call("tastytrade_dry_run_complex_order", {
      account_number: ACCT,
      ...body,
    });
    expect(error?.code).toBe("validation");
    expect(error?.message).toContain(`has no parameter ${path},`);
    expect(sent).toEqual([]);
  });

  it("accepts every declared key at every level of every order tool", async () => {
    h = await createHarness();
    const refused = (await schemas(strict))
      .map(([name, s]) => [name, undeclaredArgument(s, filled(s))?.path])
      .filter(([, path]) => path !== undefined);
    expect(refused).toEqual([]);
  });

  it("covers every order tool, so a new one cannot be left out", () => {
    const orderTools = Object.keys(TOOL_ANNOTATIONS).filter((n) =>
      n.includes("order"),
    );
    expect(orderTools).toHaveLength(21);
    expect([...STRICT_ARGUMENT_TOOLS].sort()).toEqual(orderTools.sort());
  });
});

describe("a cancel whose outcome is unknown", () => {
  it.each([
    [
      "tastytrade_cancel_order",
      { order_id: "1075264" },
      `${ORDERS}/1075264`,
      { networkError: "ECONNABORTED" },
    ],
    [
      "tastytrade_cancel_complex_order",
      { complex_order_id: "56544" },
      `/accounts/${ACCT}/complex-orders/56544`,
      { status: 503, data: { error: { code: "unavailable" } }, raw: true },
    ],
  ])("%s says how to check it", async (tool, ids, path, reply) => {
    h = await createHarness({
      routes: [{ matcher: path, method: "DELETE", reply }],
    });
    const { error } = await call(tool, { account_number: ACCT, ...ids });
    expect(error?.retryable).toBe(false);
    expect(error?.message).toMatch(/outcome is UNKNOWN/);
    expect(error?.message).toContain(
      "Read the order's status before sending the cancel again.",
    );
    const hint: string = error?.hint ?? "";
    expect(hint).toContain("tastytrade_get_order");
    expect(hint).toContain("tastytrade_get_complex_order");
    expect(hint).toContain("Cancel Requested");
    expect(hint).toContain("may be sent again");
    expect(`${error?.message} ${hint}`).not.toMatch(
      /duplicate the order|placed again from scratch|was consumed/,
    );
  });
});

const REFUSED_AGAIN =
  "No usable confirmation token for this call: an earlier tastytrade_place_order call presented this one and was refused before anything was sent, so nothing was submitted with it.";

describe("a token presented again after its call was refused before sending", () => {
  it("says nothing was submitted, after a sanity-check refusal", async () => {
    h = await createHarness({ routes: placeRoutes({ frozen: true }) });
    const token = await dryRunToken();
    expect((await place(token)).error?.code).toBe("sanity_check_failed");
    expect(livePosts()).toEqual([]);
    const again = (await place(token)).error;
    expect(again?.code).toBe("dry_run_required");
    expect(again?.message).toBe(REFUSED_AGAIN);
  });

  it("says nothing was submitted, after the caller left during the checks", async () => {
    const caller = new AbortController();
    h = await createHarness({
      routes: placeRoutes({ onChecks: () => caller.abort() }),
    });
    const token = await dryRunToken();
    // dispatchToolCall is where the SDK hands over the request's abort signal.
    const res = await (h.server as any).dispatchToolCall(
      "tastytrade_place_order",
      { ...PLACE_ARGS, confirmation_token: token },
      caller.signal,
    );
    expect(JSON.parse(res.content[0].text).code).toBe("request_cancelled");
    expect(livePosts()).toEqual([]);
    expect((await place(token)).error?.message).toBe(REFUSED_AGAIN);
  });

  it.each([
    ["a refused connection", { networkError: "ECONNREFUSED" }],
    ["a 429", { status: 429, data: { error: { code: "rate" } }, raw: true }],
  ])("says nothing was submitted, after %s", async (_label, submit) => {
    h = await createHarness({ routes: placeRoutes({ submit }) });
    const token = await dryRunToken();
    const first = (await place(token)).error;
    expect(first?.message).toContain("nothing was submitted");
    expect((await place(token)).error?.message).toBe(REFUSED_AGAIN);
  });

  it("still says the order may have been placed, after an unknown outcome", async () => {
    h = await createHarness({
      routes: placeRoutes({ submit: { networkError: "ECONNABORTED" } }),
    });
    const token = await dryRunToken();
    expect((await place(token)).error?.message).toMatch(/outcome is UNKNOWN/);
    expect(livePosts()).toHaveLength(1);
    const again = (await place(token)).error;
    expect(again?.code).toBe("dry_run_required");
    expect(again?.message).toContain("the order may already have been placed");
  });
});
