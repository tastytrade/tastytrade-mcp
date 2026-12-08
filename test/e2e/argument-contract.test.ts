/**
 * The argument checks made before anything is sent, the advice after a cancel
 * whose outcome is unknown, and what a token says when it is presented again
 * after its call was refused before sending, or on a different account from the
 * one it was used on. "Nothing sent" means the call left `h.requests` unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { createHarness, callOk } from "./harness.js";
import type { Harness, Route } from "./harness.js";
import {
  STRICT_ARGUMENT_TOOLS,
  TOOL_ANNOTATIONS,
  mistypedRequiredArguments,
  undeclaredArgument,
} from "../../src/mcp-server/index.js";
import { _resetRateLimitsForTest } from "../../src/safety/rate-limit.js";
import { _resetTokensForTest } from "../../src/safety/confirmation.js";
import { toolError } from "../../src/safety/errors.js";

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
  o: { frozen?: boolean; onChecks?: () => void; submit?: Route["reply"] } = {},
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

const UNHELD = "5WX77777";
/** Account values the account gate cannot compare, and so must refuse. */
const BAD_ACCOUNT_NUMBER: Array<[string, unknown]> = [
  ["an array", [UNHELD]],
  ["an object", {}],
  ["a number", 0],
  ["an empty string", ""],
  ["a nested array", [[UNHELD]]],
  ["a nested object", { account_number: UNHELD }],
  ["a boolean", true],
];
const BAD_ACCOUNT_NUMBERS: Array<[string, unknown]> = [
  ["a string", UNHELD],
  ["an object", {}],
  ["a number element", [7]],
  ["an empty string element", [""]],
  ["a nested array", [[UNHELD]]],
  ["a null element", [null]],
];

describe("an account number the account gate cannot check", () => {
  const CALLS: Array<[string, Record<string, unknown>]> = [
    ["tastytrade_cancel_order", { order_id: "1" }],
    ["tastytrade_get_balances", {}],
    ["tastytrade_search_orders", {}],
  ];
  it.each(
    CALLS.flatMap(([tool, rest]) =>
      BAD_ACCOUNT_NUMBER.map(([kind, value]) => [tool, kind, rest, value]),
    ),
  )("%s refuses %s, before anything is sent", async (tool, _kind, rest, v) => {
    h = await createHarness();
    const { error, sent } = await call(tool as string, {
      account_number: v,
      ...(rest as object),
    });
    expect(error?.code).toBe("validation");
    expect(error?.message).toContain("`account_number`");
    expect(sent).toEqual([]);
  });

  it("is refused by every tool that takes one, in every form, before anything is sent", async () => {
    h = await createHarness();
    const tools = (await schemas()).filter(
      ([, s]) => s.properties?.account_number || s.properties?.account_numbers,
    );
    expect(tools.length).toBeGreaterThanOrEqual(34);
    const wrong: string[] = [];
    for (const [name, schema] of tools) {
      const field = schema.properties.account_number
        ? "account_number"
        : "account_numbers";
      const forms =
        field === "account_number" ? BAD_ACCOUNT_NUMBER : BAD_ACCOUNT_NUMBERS;
      for (const [kind, value] of forms) {
        const args = { ...requiredArgs(schema), [field]: value };
        const { error, sent } = await call(name, args);
        const ok =
          error?.code === "validation" &&
          String(error.message).includes(`\`${field}`);
        if (!ok || sent.length) {
          wrong.push(`${name} ${kind}: ${error?.message} ${sent}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  // The tool declares no account, so only the gate stands between this value
  // and a call that goes ahead with it unchecked.
  it("is refused on a tool that does not declare one", async () => {
    h = await createHarness();
    const { error, sent } = await call("tastytrade_get_quote", {
      symbols: ["AAPL"],
      account_number: [UNHELD],
    });
    expect(error?.message).toMatch(/^`account_number` is an array, not an/);
    expect(sent).toEqual([]);
  });

  it("is refused in an account_numbers string, which the schema types as an array", async () => {
    h = await createHarness();
    const { error, sent } = await call("tastytrade_search_customer_orders", {
      account_numbers: UNHELD,
    });
    expect(error?.message).toMatch(/^`account_numbers` is a string, not an/);
    expect(sent).toEqual([]);
  });
});

describe("a required string argument sent as something else", () => {
  it.each([
    ["tastytrade_cancel_order", "order_id", {}, "an object"],
    ["tastytrade_cancel_order", "order_id", ["1"], "an array"],
    ["tastytrade_cancel_order", "order_id", true, "a boolean"],
    ["tastytrade_get_order", "order_id", { id: "1" }, "an object"],
    ["tastytrade_cancel_complex_order", "complex_order_id", {}, "an object"],
    ["tastytrade_get_transaction", "transaction_id", ["1"], "an array"],
  ])("%s refuses %s %j", async (tool, key, value, kind) => {
    h = await createHarness();
    const { error, sent } = await call(tool, {
      account_number: ACCT,
      [key]: value,
    });
    expect(error).toEqual({
      code: "validation",
      message: `Arguments for "${tool}" give \`${key}\` as ${kind}, where this tool takes a string, so nothing was sent.`,
      retryable: false,
      hint: 'Send each of these arguments as one string, for example "12345" rather than ["12345"] or {"id": "12345"}.',
    });
    expect(sent).toEqual([]);
  });

  it("names every such argument, in schema order", async () => {
    h = await createHarness();
    const { error } = await call("tastytrade_cancel_order", {
      order_id: [],
      account_number: {},
    });
    expect(error?.message).toContain(
      "give `account_number` as an object, `order_id` as an array,",
    );
  });

  it.each([
    ["tastytrade_cancel_order", "order_id", `${ORDERS}/1075264`],
    [
      "tastytrade_cancel_complex_order",
      "complex_order_id",
      `/accounts/${ACCT}/complex-orders/56544`,
    ],
  ])("%s accepts a numeric %s, sent as its digits", async (tool, key, path) => {
    h = await createHarness();
    const id = Number(path.split("/").pop());
    const { error, sent } = await call(tool, {
      account_number: ACCT,
      [key]: id,
    });
    expect(error).toBeUndefined();
    expect(sent).toEqual([`DELETE ${path}`]);
  });

  it("leaves arguments the schema does not declare as strings alone", () => {
    const schema = {
      properties: {
        symbols: { type: "array" },
        quantity: { type: "number" },
        confirmation_token: { type: "string" },
        symbol: { type: "string" },
      },
      required: ["symbols", "quantity", "confirmation_token", "symbol"],
    };
    expect(
      mistypedRequiredArguments(schema, {
        symbols: "AAPL",
        quantity: "1",
        confirmation_token: {},
        symbol: null,
      }),
    ).toEqual([]);
    expect(mistypedRequiredArguments(schema, { symbol: ["AAPL"] })).toEqual([
      { key: "symbol", got: "an array" },
    ]);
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
      "Read the order's status, or for a complex order the status of each order in it, before sending the cancel again.",
    );
    const hint: string = error?.hint ?? "";
    expect(hint).toContain("tastytrade_get_order");
    expect(hint).toContain("Cancel Requested");
    expect(hint).toContain(
      "if any order is still working, send the cancel again",
    );
    // A complex order has no status of its own: an OTOCO whose trigger filled
    // can still have working brackets, so each component is checked.
    expect(hint).toContain(
      "read it with tastytrade_get_complex_order and check each component order's status",
    );
    expect(hint).toContain(
      "a Filled trigger order does not mean the rest are done",
    );
    expect(`${error?.message} ${hint}`).not.toMatch(
      /duplicate the order|placed again from scratch|was consumed|there was nothing left to cancel/,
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

  // Retryable, but its code does not say the request never left. A token
  // grant that fails with a 5xx arrives as this, so the token keeps the used
  // wording. A 4xx (a 429 included) arrives as a non-retryable `auth_failed`,
  // which sendAfterTokenSpent rethrows before it looks the code up, so that
  // token stays used too. A grant that gets no reply (the endpoint cannot be
  // reached, or a local timeout or size bound ends it) fails as `network`
  // instead, and that token is recorded as refused, because the order request
  // waits for the grant and never left.
  it("still says the order may have been placed, after a retryable upstream_error", async () => {
    const submit = () => {
      throw toolError({
        code: "upstream_error",
        message: "The tastytrade token endpoint failed with HTTP 503.",
        retryable: true,
      });
    };
    h = await createHarness({ routes: placeRoutes({ submit }) });
    const token = await dryRunToken();
    const first = (await place(token)).error;
    expect(first?.message).toContain("The confirmation token was spent");
    const again = (await place(token)).error;
    expect(again?.message).toContain("the order may already have been placed");
  });
});

/** A second account the harness credential holds. */
const OTHER = "5WX00002";

describe("a used token presented again on another account", () => {
  const onOther = (token: string) => place(token, { account_number: OTHER });

  it("names the account the earlier call used, and sends nothing", async () => {
    h = await createHarness({ routes: placeRoutes() });
    const token = await dryRunToken();
    expect((await place(token)).error).toBeUndefined();
    expect(livePosts()).toHaveLength(1);

    const { error, sent } = await onOther(token);
    expect(error?.code).toBe("dry_run_required");
    expect(error?.message).toContain(
      `already used this one, on account ${ACCT}. This call names a different account, ${OTHER}.`,
    );
    expect(error?.message).toContain("the order may already have been placed");
    expect(
      (error?.hint ?? "").startsWith(
        `First read tastytrade_get_live_orders for account ${ACCT}, not ${OTHER}, and look for the order`,
      ),
    ).toBe(true);
    expect(`${error?.message} ${error?.hint}`).not.toContain("this account");
    expect(sent).toEqual([]);
  });

  it("names the account the earlier call used after an unknown outcome", async () => {
    h = await createHarness({
      routes: placeRoutes({ submit: { networkError: "ECONNABORTED" } }),
    });
    const token = await dryRunToken();
    expect((await place(token)).error?.message).toMatch(/outcome is UNKNOWN/);

    const { error, sent } = await onOther(token);
    expect(error?.message).toContain(`on account ${ACCT}.`);
    expect(error?.hint).toContain(`for account ${ACCT}, not ${OTHER},`);
    expect(sent).toEqual([]);
  });

  it("names no account for a token refused before anything was sent", async () => {
    h = await createHarness({ routes: placeRoutes({ frozen: true }) });
    const token = await dryRunToken();
    expect((await place(token)).error?.code).toBe("sanity_check_failed");

    const { error, sent } = await onOther(token);
    expect(error?.message).toBe(REFUSED_AGAIN);
    expect(sent).toEqual([]);
  });
});
