import { describe, it, expect } from "@jest/globals";
import {
  validateLegActions,
  validateComplexOrderLegActions,
  buildOrderBody,
  buildComplexOrderBody,
  snakeToKebabParams,
} from "../../src/mcp-server/index.js";
import { TOOL_METADATA } from "../../src/mcp-server/tool-metadata.js";

/**
 * Mirrors MCP_ORDER_SOURCE in src/mcp-server/index.ts, which is now
 * `tastytrade-mcp/${PACKAGE_VERSION}`. Held as a literal here on purpose, so
 * changing the stamp stays a deliberate two-sided edit: this value is reported
 * to tastytrade and read back off their order flow, and a version bump that
 * silently changed it on both sides at once is exactly what this literal is for.
 * A release that bumps package.json therefore has to bump this value by hand
 * too (1.1.1 as of the 1.1.1 release), and the test fails until it does.
 */
const MCP_ORDER_SOURCE = "tastytrade-mcp/1.1.1";

describe("validateLegActions — instrument/action pairing", () => {
  it("returns null for non-array input", () => {
    expect(validateLegActions(undefined)).toBeNull();
    expect(validateLegActions(null)).toBeNull();
  });

  it("accepts outright Future legs with Buy/Sell", () => {
    expect(
      validateLegActions([
        { instrument_type: "Future", action: "Buy", symbol: "/ESZ4" },
      ]),
    ).toBeNull();
    expect(
      validateLegActions([
        { instrument_type: "Future", action: "Sell", symbol: "/ESZ4" },
      ]),
    ).toBeNull();
  });

  it("rejects a Future leg using open/close actions", () => {
    const err = validateLegActions([
      { instrument_type: "Future", action: "Buy to Open", symbol: "/ESZ4" },
    ]);
    expect(err).not.toBeNull();
    expect(err?.legIndex).toBe(0);
    expect(err?.message).toMatch(/Buy.*Sell/);
  });

  it("accepts open/close instrument types with open/close actions", () => {
    for (const t of [
      "Equity",
      "Equity Option",
      "Future Option",
      "Cryptocurrency",
    ]) {
      expect(
        validateLegActions([
          { instrument_type: t, action: "Buy to Open", symbol: "X" },
        ]),
      ).toBeNull();
    }
  });

  it("rejects a Future Option using Buy/Sell — must use open/close (the key pairing rule)", () => {
    const err = validateLegActions([
      {
        instrument_type: "Future Option",
        action: "Buy",
        symbol: "./ESZ4 EW4U4",
      },
    ]);
    expect(err).not.toBeNull();
    expect(err?.message).toMatch(/Open|Close/);
  });

  it("rejects an Equity leg using Buy/Sell", () => {
    expect(
      validateLegActions([
        { instrument_type: "Equity", action: "Buy", symbol: "AAPL" },
      ]),
    ).not.toBeNull();
  });

  it("falls through (null) for unknown instrument types", () => {
    expect(
      validateLegActions([
        { instrument_type: "Bond", action: "Whatever", symbol: "X" },
      ]),
    ).toBeNull();
  });

  it("reports the index of the first offending leg", () => {
    const err = validateLegActions([
      { instrument_type: "Equity", action: "Buy to Open", symbol: "AAPL" },
      { instrument_type: "Future", action: "Buy to Open", symbol: "/ESZ4" },
    ]);
    expect(err?.legIndex).toBe(1);
  });
});

describe("validateComplexOrderLegActions", () => {
  it("tags errors from the trigger_order with its location", () => {
    const err = validateComplexOrderLegActions({
      trigger_order: {
        legs: [{ instrument_type: "Future", action: "Buy to Open" }],
      },
    });
    expect(err?.location).toBe("trigger_order");
  });

  it("tags errors from a component order with its index", () => {
    const err = validateComplexOrderLegActions({
      orders: [
        { legs: [{ instrument_type: "Equity", action: "Buy to Open" }] },
        { legs: [{ instrument_type: "Equity", action: "Buy" }] },
      ],
    });
    expect(err?.location).toBe("orders[1]");
  });

  it("returns null when all legs are valid", () => {
    expect(
      validateComplexOrderLegActions({
        orders: [
          { legs: [{ instrument_type: "Equity", action: "Sell to Close" }] },
        ],
      }),
    ).toBeNull();
  });
});

describe("buildOrderBody — snake_case → kebab-case", () => {
  it("maps order fields and legs to the API shape", () => {
    const body = buildOrderBody({
      time_in_force: "Day",
      order_type: "Limit",
      price: "1.50",
      price_effect: "Debit",
      legs: [
        {
          instrument_type: "Equity",
          symbol: "AAPL",
          action: "Buy to Open",
          quantity: 10,
        },
      ],
    });
    expect(body).toMatchObject({
      "time-in-force": "Day",
      "order-type": "Limit",
      price: "1.50",
      "price-effect": "Debit",
    });
    expect(body.legs?.[0]).toEqual({
      "instrument-type": "Equity",
      symbol: "AAPL",
      action: "Buy to Open",
      quantity: 10,
    });
  });

  it("omits price/price-effect when no price is set (e.g. Market orders)", () => {
    const body = buildOrderBody({
      time_in_force: "Day",
      order_type: "Market",
      legs: [],
    });
    expect(body.price).toBeUndefined();
    expect(body["price-effect"]).toBeUndefined();
  });

  it("defaults legs to an empty array when omitted", () => {
    const body = buildOrderBody({ time_in_force: "Day", order_type: "Market" });
    expect(body.legs).toEqual([]);
  });

  // The dispatcher refuses undeclared keys on the order tools; the builder
  // still copies only the fields it knows, so neither layer relies on the other.
  it("copies only the fields it knows, at the top and in a leg", () => {
    const leg = {
      instrument_type: "Equity",
      symbol: "AAPL",
      action: "Buy to Open",
      quantity: 1,
    };
    const base = { time_in_force: "Day", order_type: "Market", legs: [leg] };
    const extra = {
      ...base,
      quantity: 9999,
      "order-type": "Limit",
      legs: [{ ...leg, price: "0.01", "remaining-quantity": 500 }],
    };
    expect(buildOrderBody(extra)).toEqual(buildOrderBody(base));
  });

  it("sends external_identifier as external-identifier, and no key without one", () => {
    const base = { time_in_force: "Day", order_type: "Market", legs: [] };
    expect(
      buildOrderBody({ ...base, external_identifier: "intent-7f3c" })[
        "external-identifier"
      ],
    ).toBe("intent-7f3c");
    expect("external-identifier" in buildOrderBody(base)).toBe(false);
  });

  it("stamps the MCP order source, which the caller cannot override", () => {
    // Server-side attribution: `source` is a documented optional field on the
    // order request body (open-api-spec/orders.md). It is set here rather than
    // taken from the caller so the tag cannot be forged or suppressed — and it
    // is set inside the shared builder so the dry-run and live paths produce
    // the same body, which is what the confirmation argsHash binds.
    const base = { time_in_force: "Day", order_type: "Market", legs: [] };
    expect(buildOrderBody(base).source).toBe(MCP_ORDER_SOURCE);
    expect(buildOrderBody({ ...base, source: "forged" }).source).toBe(
      MCP_ORDER_SOURCE,
    );
  });

  it("reports automated-source as false, and will not let a caller flip it", () => {
    // THE VALUE IS A COMPLIANCE DECISION. tastytrade compliance directed `false`
    // on 2026-08-31: the flag triggers additional regulatory reporting whose
    // treatment is unsettled, and tastytrade's standing position is to report
    // false pending guidance. See the note above MCP_ORDER_SOURCE.
    //
    // Pinned on both sides deliberately. A value with regulatory meaning should
    // not move because someone thought it looked wrong, in either direction — so
    // changing it is a two-sided edit with this comment in the diff.
    const base = { time_in_force: "Day", order_type: "Market", legs: [] };
    expect(buildOrderBody(base)["automated-source"]).toBe(false);
    // Server-side and non-overridable, for the same reason `source` is: a field
    // with regulatory meaning that a caller can switch is not a statement about
    // anything. `automated_source` is not an input property on any tool, so the
    // spoofs below are what an argument-injected caller would try, not something
    // the schema invites.
    expect(
      buildOrderBody({ ...base, automated_source: true })["automated-source"],
    ).toBe(false);
    expect(
      buildOrderBody({ ...base, "automated-source": true })["automated-source"],
    ).toBe(false);
  });
});

describe("the docs name the two things production quietly punishes", () => {
  /**
   * Both verified against the live production API, and both are the kind of
   * thing a reader only discovers by being bitten.
   */
  it.each([
    "tastytrade_dry_run_complex_order",
    "tastytrade_place_complex_order",
  ])("%s states the OCO Limit+Stop pairing rule", (name) => {
    // Two Limit orders returns 422 invalid_oco_order_type_combo. Nothing in the
    // description said so, so the obvious OCO an agent builds is the refused one.
    const d = TOOL_METADATA[name]?.description ?? "";
    expect(d).toContain("OCO SHAPE CONSTRAINT");
    expect(d).toMatch(/invalid_oco_order_type_combo/);
  });

  it.each([
    "tastytrade_replace_order",
    "tastytrade_edit_order",
    "tastytrade_dry_run_replace_order",
    "tastytrade_dry_run_edit_order",
  ])("%s says the new order id is at upstream.id", (name) => {
    // place_order wraps (upstream.order.id); replace and edit do not
    // (upstream.id). Reading the wrong one after a cancel-replace leaves a LIVE
    // order nobody is tracking — which is exactly what happened during the
    // production run that produced this test.
    const d = TOOL_METADATA[name]?.description ?? "";
    expect(d).toContain("WHERE THE NEW ORDER ID IS");
    expect(d).toContain("upstream.id");
  });

  it("the asymmetry the note describes is real, not folklore", () => {
    // If the schemas ever converge, the note becomes wrong and should go.
    const wrapped = (n: string) =>
      Object.prototype.hasOwnProperty.call(
        (
          TOOL_METADATA[n]?.outputSchema?.properties?.upstream as
            { properties?: Record<string, unknown> } | undefined
        )?.properties ?? {},
        "order",
      );
    expect(wrapped("tastytrade_place_order")).toBe(true);
    expect(wrapped("tastytrade_replace_order")).toBe(false);
    expect(wrapped("tastytrade_edit_order")).toBe(false);
  });
});

describe("the dry-run docs describe the envelope the broker really sends", () => {
  /**
   * A clean dry-run comes back with `upstream` = {order, buying-power-effect,
   * fee-calculation, notes, warnings} and NO `errors` key — measured against a
   * live cert response, not inferred. Prose that says "if upstream.errors[] is
   * non-empty" reads as though the array is always there, and caller code
   * written to it (`upstream.errors.length`) throws on every success.
   */
  const DRY_RUNS = [
    "tastytrade_dry_run_order",
    "tastytrade_dry_run_replace_order",
    "tastytrade_dry_run_edit_order",
    "tastytrade_dry_run_complex_order",
    "tastytrade_dry_run_edit_complex_order",
  ] as const;

  it.each(DRY_RUNS)("%s says the errors key is omitted when clean", (name) => {
    const d = TOOL_METADATA[name]?.description ?? "";
    expect(d).toContain("OMITS the key entirely");
    // And offers the safe test, not just the warning.
    expect(d).toMatch(/upstream\.errors \?\? \[\]/);
  });

  it.each(DRY_RUNS)("%s does not declare errors as required", (name) => {
    // The schema half. Requiring a key the broker omits would make every clean
    // dry-run fail validation at the client.
    const up = TOOL_METADATA[name]?.outputSchema?.properties?.upstream as
      { required?: string[]; properties?: Record<string, unknown> } | undefined;
    expect(up?.properties).toHaveProperty("errors");
    expect(up?.required ?? []).not.toContain("errors");
  });
});

describe("provenance is discoverable from the read side", () => {
  /**
   * Setting `source` on submit is only half of "we can tell where an order came
   * from". The other half is that somebody reading orders back knows the field
   * exists and what value to look for. `source` and `external-identifier` are
   * the only provenance the read side carries, so the note is pinned per tool
   * rather than trusted.
   */
  const ORDER_READS = [
    "tastytrade_search_orders",
    "tastytrade_get_orders",
    "tastytrade_get_live_orders",
    "tastytrade_get_order",
    "tastytrade_search_customer_orders",
    "tastytrade_get_customer_live_orders",
    "tastytrade_get_complex_orders",
    "tastytrade_get_live_complex_orders",
  ] as const;

  it.each(ORDER_READS)("%s documents the source field", (name) => {
    const description = TOOL_METADATA[name]?.description ?? "";
    expect(description).toContain("PROVENANCE:");
    expect(description).toContain("tastytrade-mcp/<version>");
    // And the read side is described as carrying `source` and the caller's
    // identifier, which is absent when none was sent.
    expect(description).toContain(
      "`source` and `external-identifier` are the only provenance the read side carries",
    );
    expect(description).toMatch(
      /`external-identifier` is echoed when the order was placed with one, and absent otherwise/,
    );
  });

  /** Every `external-identifier` property declared anywhere in a schema. */
  function identifierProperties(node: unknown, found: unknown[] = []) {
    if (node !== null && typeof node === "object") {
      const props = (node as { properties?: Record<string, unknown> })
        .properties;
      if (props && "external-identifier" in props) {
        found.push(props["external-identifier"]);
      }
      for (const child of Object.values(node)) {
        identifierProperties(child, found);
      }
    }
    return found;
  }

  it.each([
    ...ORDER_READS,
    "tastytrade_get_complex_order",
    "tastytrade_place_order",
    "tastytrade_dry_run_order",
  ])("%s lists the echoed external-identifier in its output schema", (name) => {
    const found = identifierProperties(TOOL_METADATA[name]?.outputSchema);
    expect(found.length).toBeGreaterThan(0);
    for (const property of found) {
      expect(property).toMatchObject({ type: "string" });
    }
  });

  it("names a value that matches what the builders actually send", () => {
    // The description says orders carry `tastytrade-mcp/<version>`; this is the
    // half that keeps that true if the stamp is ever renamed.
    const base = { time_in_force: "Day", order_type: "Market", legs: [] };
    expect(buildOrderBody(base).source).toMatch(/^tastytrade-mcp\//);
  });
});

describe("the live-order reads say how they know the list is complete", () => {
  /**
   * The unknown-outcome advice tells an agent to read live orders before
   * placing again, and to count an order as absent only after a read of every
   * page. Both reads claim every order. That holds only because the server
   * walks every page, checks the count against total-items and refuses a list
   * it cannot show is complete, so each description must say all three.
   */
  it.each([
    "tastytrade_get_live_orders",
    "tastytrade_get_customer_live_orders",
  ])("%s", (name) => {
    const description = TOOL_METADATA[name]?.description ?? "";
    expect(description).toMatch(/\breturns every order\b/i);
    expect(description).toContain("this server fetches every page");
    expect(description).toContain("total-items the API sends with each page");
    expect(description).toContain("no partial list is ever returned");
    expect(description).not.toMatch(/\bunpaginated\b|\breads one page\b/i);
  });
});

describe("buildComplexOrderBody", () => {
  it("stamps the source and the automated flag, unsuppressably", () => {
    // The complex path is a separate builder, so it is a separate assertion:
    // the two have drifted apart before on exactly this kind of field.
    const body = buildComplexOrderBody({
      type: "OCO",
      orders: [{ time_in_force: "Day", order_type: "Market", legs: [] }],
      source: "forged",
      automated_source: true,
    });
    expect(body.source).toBe(MCP_ORDER_SOURCE);
    expect(body["automated-source"]).toBe(false);
  });

  it("kebab-cases the trigger-order and component orders", () => {
    const body = buildComplexOrderBody({
      type: "OTOCO",
      trigger_order: {
        order_type: "Limit",
        time_in_force: "Day",
        legs: [
          {
            instrument_type: "Equity",
            symbol: "AAPL",
            action: "Buy to Open",
            quantity: 1,
          },
        ],
      },
      orders: [
        {
          order_type: "Limit",
          time_in_force: "GTC",
          legs: [
            {
              instrument_type: "Equity",
              symbol: "AAPL",
              action: "Sell to Close",
              quantity: 1,
            },
          ],
        },
      ],
    });
    expect(body.type).toBe("OTOCO");
    expect(body["trigger-order"]).toMatchObject({
      "order-type": "Limit",
      "time-in-force": "Day",
    });
    expect(Array.isArray(body.orders)).toBe(true);
  });

  it("stamps the MCP order source, which the caller cannot override", () => {
    // `source` is documented on the complex-order request body too, and it
    // would be a pass-through input property. It is now server-controlled:
    // whatever the caller sends is discarded.
    expect(buildComplexOrderBody({ type: "OCO", orders: [] }).source).toBe(
      MCP_ORDER_SOURCE,
    );
    expect(
      buildComplexOrderBody({ type: "OCO", orders: [], source: "forged" })
        .source,
    ).toBe(MCP_ORDER_SOURCE);
  });

  it("copies only the fields it knows, in the trigger and each component", () => {
    const part = { order_type: "Market", time_in_force: "Day", legs: [] };
    const base = { type: "OTO", trigger_order: part, orders: [part] };
    const extra = {
      ...base,
      bogus: 1,
      trigger_order: { ...part, "order-type": "Limit" },
      orders: [{ ...part, quantity: 9999 }],
    };
    expect(buildComplexOrderBody(extra)).toEqual(buildComplexOrderBody(base));
  });

  it("does not stamp the source onto the nested component orders", () => {
    // Attribution rides on the complex order itself; the children carry its
    // complex-order-id, so the strategy's `source` already covers them and
    // repeating it per component would only widen the outbound body.
    const body = buildComplexOrderBody({
      type: "OTO",
      trigger_order: { order_type: "Market", time_in_force: "Day", legs: [] },
      orders: [{ order_type: "Market", time_in_force: "Day", legs: [] }],
    });
    const trigger = body["trigger-order"] as Record<string, unknown>;
    const child = (body.orders as Array<Record<string, unknown>>)[0]!;
    expect(Object.hasOwn(trigger, "source")).toBe(false);
    expect(Object.hasOwn(child, "source")).toBe(false);
  });
});

describe("snakeToKebabParams", () => {
  it("maps known snake_case keys to kebab query params and array params", () => {
    const out = snakeToKebabParams({
      start_date: "2026-01-01",
      end_date: "2026-02-01",
      underlying_symbol: "AAPL",
      per_page: 50,
      page_offset: 0,
      status: ["Live", "Filled"],
      sort: "Desc",
      // `account_numbers` is deliberately NOT in this
      // mapper any more, so it is passed here to prove the mapper DROPS it. It
      // would be translated for every caller, which made
      // `account-numbers[]=…` an accepted filter on tastytrade_search_orders —
      // a tool whose schema declares a single `account_number` and no plural.
      // The two customer tools that do declare it add it themselves, in
      // `customerOrderParams`.
      account_numbers: ["5WX34382"],
    });
    expect(out["start-date"]).toBe("2026-01-01");
    expect(out["end-date"]).toBe("2026-02-01");
    expect(out["underlying-symbol"]).toBe("AAPL");
    expect(out["per-page"]).toBe(50);
    expect(out["page-offset"]).toBe(0);
    expect(out["status[]"]).toEqual(["Live", "Filled"]);
    expect(out.sort).toBe("Desc");
    // Was `toEqual(["5WX34382"])`.
    expect(out["account-numbers[]"]).toBeUndefined();
  });

  it("omits keys that are undefined", () => {
    const out = snakeToKebabParams({ start_date: "2026-01-01" });
    expect(out).toEqual({ "start-date": "2026-01-01" });
  });
});
