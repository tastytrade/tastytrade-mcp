/**
 * A compact, locally authored guide. SDK documentation links point to source
 * rather than vendoring a moving upstream version into the server.
 */
export const PYTHON_SDK_REFERENCE_MD = `# Python SDK strategy reference

Use this as a workflow guide, not as a substitute for the documentation of the
SDK version being used. Verify signatures and pin a compatible version. The
source links below track master and can differ from an installed release.

## SDK documentation sources

- Authentication and sessions: https://github.com/tastyware/tastytrade/blob/master/docs/sessions.rst
- Instruments and option chains: https://github.com/tastyware/tastytrade/blob/master/docs/instruments.rst
- Market data: https://github.com/tastyware/tastytrade/blob/master/docs/market-data.rst
- Quotes and Greeks streaming: https://github.com/tastyware/tastytrade/blob/master/docs/data-streamer.rst
- Orders, including complex orders: https://github.com/tastyware/tastytrade/blob/master/docs/orders.rst
- Order notifications: https://github.com/tastyware/tastytrade/blob/master/docs/account-streamer.rst
- Paper API and examples: https://github.com/tastyware/tastytrade/blob/master/docs/paper.rst
- Market hours: https://github.com/tastyware/tastytrade/blob/master/docs/market-sessions.rst

## Strategy workflow

1. Establish instruments, selection and exit rules, sizing, risk limits, and
   execution environment with the operator. Keep decisions separate from data,
   execution and persistence so they can be tested with fixtures.
2. Authenticate using a normal SDK session and retrieve a current option chain:
   \`chain = await get_option_chain(session, "SPY")\`. Pick actual instruments
   by expiration, type and strike rather than inventing symbols. Refresh chain
   data as appropriate; long-running workers must not assume a startup snapshot
   stays current.
3. Get quotes and, if needed, Greeks. Option \`symbol\` is used for orders;
   \`streamer_symbol\` is for DXLink subscriptions. Do not interchange them.
   Check data is present, finite, timely and usable; handle crossed or missing
   bid/ask, missing Greeks, timeouts, and illiquid contracts explicitly. A mid
   price is an estimate, not an executable fill.
4. Build each leg from its instrument, for example
   \`leg = option.build_leg(1, OrderAction.SELL_TO_OPEN)\`, unless you've
   fetched a nested option chain, in which case building legs manually is fine.
   Verify open/close actions, quantities, ratios, multipliers, expiration and
   tick increments. Multi-leg orders are not the same as conditional
   OTO/OCO/OTOCO orders. The SDK documents negative prices as debits and positive
   prices as credits; confirm the conventions and per-quantity pricing for the
   installed version. Use Decimal for monetary values and avoid guessing tick
   rounding.
5. Validate with a dry run, for example
   \`result = await account.place_order(session, order, dry_run=True)\`.
   Inspect errors, fees and buying-power effects. A dry run neither submits an
   order nor guarantees a fill, execution price, or safety.
6. Track actual order and fill status using account events and/or order reads.
   An accepted order is not a fill; handle partial fills, rejections, cancels,
   timeouts and uncertain submission outcomes. Reconcile orders and positions
   against the broker on restart and before retrying; local state or saved
   closing legs alone are not evidence of current exposure.

## Uncertain submissions and retries

See the tastytrade guide at
https://developer.tastytrade.com/docs/guides/idempotency-and-retries/, but do
not rely on its claim that an absent order is safe to resubmit. Persist a
unique external-identifier for each intended order before submitting and use
it to correlate order reads. It is not a server-enforced idempotency key:
reusing it does not prevent a duplicate. After a timeout or other ambiguous
response, an order absent from a query may still arrive or become visible later.
Do not automatically resubmit solely because the query found nothing; leave the
outcome unresolved and require an explicit recovery decision. Avoiding a retry
can leave the intended order unplaced; it does not guarantee execution.

An MCP confirmation token prevents reuse of that token, not another submission
with a newly minted token. Direct SDK calls do not use the MCP token at all.
For uncertain cancel or replace requests, reconcile current order status before
deciding what to do; status can change concurrently.

## Testing and paper trading

Start with offline tests for deterministic strategy logic and execution failures.
The official sandbox has limited symbols, market data and simulated fills; check
current limitations. The optional tastyware paper API is a separate paid,
proprietary service, not the official sandbox. Verify current pricing and
instrument support. A normal SDK session supplies non-account endpoints such as
option chains and market data; \`paper = PaperSession(api_key)\` is used for
supported paper account operations. Normal market data can require separate
credentials. The paper docs show configurable fill behaviors, including partial
fills, cancellation tests, and temporary accounts; check the installed SDK and
service support before relying on them. Paper outcomes do not establish realistic
execution or profitability.

## Safety and example project

Direct SDK calls bypass this MCP server's confirmation, read-only, account-scope
and other safety controls. Default to offline tests and no live submission; obtain
explicit authorization before placing, changing or canceling live orders. Do not
put credentials in code, logs or chat. Ask before connecting to external services
or creating paid resources.

The pinned example project at
https://github.com/tastyware/tastytrade-cli/tree/843327d9822d56a0e2b15cd427bf60d45284e950/ttcli/data/project_template
illustrates an SDK strategy using option chains, Greeks, paper execution and a
scheduled worker. It is educational, not production-ready: its worker caches a
chain at startup and stores closing legs locally, which must not replace fresh
market data and broker reconciliation. Redis, streaQ and Heroku are optional
example deployment choices, not prerequisites.
`;
