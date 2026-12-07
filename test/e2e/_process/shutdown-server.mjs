// The built server on this process's own stdin, stdout, signals and exit, with
// a fake broker in place of the network. The order submit is held until the
// parent sends "release" on the IPC channel, so the test decides when the order
// on the wire comes back. Run by test/e2e/shutdown-process.test.ts.

import { TastytradeMCPServer } from "../../../dist/mcp-server/index.js";

// The test waits for this line on stderr before it sends the signal.
const ORDER_ON_THE_WIRE = "[fixture] order request received";

const ACCT = "5WX00001";

let release;
const released = new Promise((resolve) => (release = resolve));
process.on("message", (message) => {
  if (message === "release") release();
});

const replies = {
  "GET /customers/me/accounts": {
    items: [{ account: { "account-number": ACCT } }],
  },
  "GET /instruments/equities/AAPL": {
    "tick-sizes": [{ threshold: "1.0", value: "0.0001" }, { value: "0.01" }],
    "option-tick-sizes": [
      { threshold: "3.0", value: "0.01" },
      { value: "0.05" },
    ],
  },
  [`GET /accounts/${ACCT}/trading-status`]: {
    "account-number": ACCT,
    "is-frozen": false,
    "is-closing-only": false,
    "is-in-margin-call": false,
    "is-risk-reducing-only": false,
  },
  [`GET /accounts/${ACCT}/position-limit`]: {
    "account-number": ACCT,
    "equity-order-size": 1000000,
    "equity-option-order-size": 1000000,
    "future-order-size": 1000000,
    "future-option-order-size": 1000000,
  },
  [`POST /accounts/${ACCT}/orders/dry-run`]: {
    order: { id: 1, status: "Received" },
    warnings: [],
    "buying-power-effect": {
      "change-in-buying-power": "100.00",
      "change-in-buying-power-effect": "Debit",
    },
  },
  [`POST /accounts/${ACCT}/orders`]: {
    order: { id: 9001, status: "Received" },
  },
};

const adapter = async (config) => {
  const base = config.baseURL ?? "";
  const full = config.url ?? "";
  const route = `${(config.method ?? "get").toUpperCase()} ${
    full.startsWith(base) ? full.slice(base.length) : full
  }`;
  if (route === `POST /accounts/${ACCT}/orders`) {
    process.stderr.write(`${ORDER_ON_THE_WIRE}\n`);
    await released;
  }
  return {
    data: { data: replies[route] ?? {} },
    status: 200,
    statusText: "200",
    headers: {},
    config,
  };
};

const server = new TastytradeMCPServer(
  { apiUrl: "https://api.cert.tastyworks.com" },
  { adapter, tokenProvider: () => "test-access-token" },
);
await server.run();
