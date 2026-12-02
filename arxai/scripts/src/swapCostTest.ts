// Test: overnight swap from the broker's own spec (lib/risk/src/swap.ts), the
// read-only export script that produces it, and the mission cost model's
// overnight flag (roadmap C2).
//
// Claims:
//   1. Every MT5 swap mode converts to account money per lot per night using
//      only the symbol's own spec, or is "unconvertible"/"missing" with a
//      reason. Never a silent 0.
//   2. A credit is a cost of 0, not a negative cost.
//   3. ARX_SwapRates_ReadOnly.mq5 is read-only, writes no account number, and
//      emits exactly the fields the parser reads.
//   4. The mission cost model no longer assumes a non-scalp trade is closed
//      before the rollover.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseSwapRatesExport, swapPerLotNight, swapForHold, summarizeSwapExport, SWAP_RATES_SCHEMA,
  type SwapSymbolSpec,
} from "@workspace/risk";
import { computeNetProfitVerdict } from "@workspace/domain/profit-mission";
import { renderSwapReport } from "./swapRatesReport.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXP = { accountCurrency: "USD", exportedAtUtc: "2026-12-02T00:00:00Z" };

function spec(p: Partial<SwapSymbolSpec> & Pick<SwapSymbolSpec, "symbol" | "swapMode">): SwapSymbolSpec {
  return {
    swapLong: null, swapShort: null, rollover3days: "WEDNESDAY", point: null, tickSize: null, tickValue: null,
    contractSize: null, currencyBase: null, currencyProfit: null, currencyMargin: null, bid: null, ask: null, ...p,
  };
}

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

const EURUSD = spec({ symbol: "EURUSD", swapMode: "SYMBOL_SWAP_MODE_POINTS", swapLong: -7.1, swapShort: 2.3,
  point: 0.00001, tickSize: 0.00001, tickValue: 1, contractSize: 100000, currencyBase: "EUR", currencyProfit: "USD", currencyMargin: "EUR", bid: 1.05, ask: 1.0501 });

test("points mode: points x point / tick size x tick value", () => {
  const long = swapPerLotNight(EURUSD, "long", EXP);
  assert.equal(long.status, "measured");
  if (long.status !== "measured") return;
  close(long.perLotNight, -7.1);
  close(long.costPerLotNight, 7.1);
  assert.equal(long.tripleDay, "WEDNESDAY");
  const short = swapPerLotNight(EURUSD, "short", EXP);
  assert.equal(short.status, "measured");
  if (short.status === "measured") { close(short.perLotNight, 2.3); assert.equal(short.costPerLotNight, 0); }
});

test("deposit, profit, base-currency and interest modes convert from the symbol's own spec", () => {
  const xau = swapPerLotNight(spec({ symbol: "XAUUSD", swapMode: "SYMBOL_SWAP_MODE_CURRENCY_DEPOSIT", swapLong: -45 }), "long", EXP);
  assert.ok(xau.status === "measured"); close(xau.perLotNight, -45);

  // DAX in EUR on a USD account: 0.11 USD per 0.1 index point per 1-unit lot -> 1.1 USD/EUR.
  const ger = swapPerLotNight(spec({ symbol: "GER40", swapMode: "SYMBOL_SWAP_MODE_CURRENCY_PROFIT", swapLong: -2,
    tickSize: 0.1, tickValue: 0.11, contractSize: 1, currencyProfit: "EUR" }), "long", EXP);
  assert.ok(ger.status === "measured"); close(ger.perLotNight, -2.2);

  // EURJPY swap in EUR: JPY->USD from tick value (0.0067), EUR->JPY from the mid (160).
  const ej = swapPerLotNight(spec({ symbol: "EURJPY", swapMode: "SYMBOL_SWAP_MODE_CURRENCY_SYMBOL", swapShort: -1.5,
    tickSize: 0.001, tickValue: 0.67, contractSize: 100000, currencyBase: "EUR", currencyProfit: "JPY", bid: 159.99, ask: 160.01 }), "short", EXP);
  assert.ok(ej.status === "measured"); close(ej.perLotNight, -1.5 * 160 * 0.0067);

  // -5% a year on 6000 x 1 over a 360-day year.
  const spx = swapPerLotNight(spec({ symbol: "US500", swapMode: "SYMBOL_SWAP_MODE_INTEREST_CURRENT", swapLong: -5,
    tickSize: 0.01, tickValue: 0.01, contractSize: 1, currencyProfit: "USD", bid: 5999.5, ask: 6000.5 }), "long", EXP);
  assert.ok(spx.status === "measured"); close(spx.perLotNight, -5 / 100 / 360 * 6000);
});

test("no silent zero: unconvertible, missing and unknown modes say why", () => {
  const gbp = swapPerLotNight(spec({ symbol: "X", swapMode: "SYMBOL_SWAP_MODE_CURRENCY_MARGIN", swapLong: -1,
    currencyMargin: "GBP", currencyBase: "GBP", currencyProfit: "GBP", tickSize: 1, tickValue: 1.27, contractSize: 1 }), "long", EXP);
  // GBP is the profit currency here, so the tick value converts it: measured.
  assert.ok(gbp.status === "measured"); close(gbp.perLotNight, -1.27);

  const chf = swapPerLotNight(spec({ symbol: "Y", swapMode: "SYMBOL_SWAP_MODE_CURRENCY_MARGIN", swapLong: -1,
    currencyMargin: "CHF", currencyBase: "EUR", currencyProfit: "EUR", tickSize: 1, tickValue: 1.05, contractSize: 1 }), "long", EXP);
  assert.equal(chf.status, "unconvertible");
  assert.match(chf.status === "unconvertible" ? chf.reason : "", /CHF/);

  const missing = swapPerLotNight({ ...EURUSD, swapShort: null }, "short", EXP);
  assert.equal(missing.status, "missing");
  const noTick = swapPerLotNight({ ...EURUSD, tickValue: null }, "long", EXP);
  assert.equal(noTick.status, "missing");
  assert.equal(swapPerLotNight({ ...EURUSD, swapMode: "SYMBOL_SWAP_MODE_SOMETHING_NEW" }, "long", EXP).status, "unconvertible");
  assert.equal(swapForHold(missing, 1, 1), null, "an unmeasured swap is not a hold cost of 0");

  const off = swapPerLotNight(spec({ symbol: "V75", swapMode: "SYMBOL_SWAP_MODE_DISABLED" }), "long", EXP);
  assert.ok(off.status === "measured"); assert.equal(off.perLotNight, 0); assert.ok(!Object.is(off.perLotNight, -0));
});

test("hold cost counts the triple day three times", () => {
  const long = swapPerLotNight(EURUSD, "long", EXP);
  close(swapForHold(long, 0.5, 2, 1)!, -7.1 * 0.5 * 5);
  assert.equal(swapForHold(long, -1, 1), null);
});

test("the parser rejects a file that is not a read-only v1 export", () => {
  const good = { schema: SWAP_RATES_SCHEMA, readOnly: true, exportedAtUtc: "2026-12-02T00:00:00Z", accountCurrency: "USD", symbols: [EURUSD] };
  assert.equal(parseSwapRatesExport(good).symbols.length, 1);
  assert.throws(() => parseSwapRatesExport({ ...good, schema: "x" }), /schema/);
  assert.throws(() => parseSwapRatesExport({ ...good, readOnly: false }), /readOnly/);
  assert.throws(() => parseSwapRatesExport({ ...good, exportedAtUtc: "nope" }), /exportedAtUtc/);
  assert.throws(() => parseSwapRatesExport({ ...good, symbols: [EURUSD, EURUSD] }), /twice/);
  const readings = summarizeSwapExport(parseSwapRatesExport(good));
  assert.deepEqual(readings.map((r) => `${r.symbol}:${r.side}`), ["EURUSD:long", "EURUSD:short"]);
  assert.match(renderSwapReport(readings, "USD", good.exportedAtUtc), /2\/2 measured\./);
});

test("ARX_SwapRates_ReadOnly.mq5 is read-only and emits exactly the parsed fields", () => {
  const src = readFileSync(join(ROOT, "mt5-bridge", "ARX_SwapRates_ReadOnly.mq5"), "utf8");
  const code = src.replace(/\/\/.*$/gm, "");
  for (const banned of ["OrderSend", "OrderSendAsync", "CTrade", "PositionClose", "OrderModify", "PositionModify",
    "OrderDelete", "WebRequest", "ACCOUNT_LOGIN", "SendNotification", "SendMail", "SendFTP"]) {
    assert.ok(!code.includes(banned), `read-only export must not use ${banned}`);
  }
  assert.match(code, /"\\"schema\\":\\"arx\.swap-rates\.v1\\",";/);
  assert.match(code, /"\\"readOnly\\":true,";/);
  const emitted = [...code.matchAll(/"\\"([a-zA-Z0-9]+)\\":/g)].map((m) => m[1]).sort();
  const parsedSymbolFields = Object.keys(EURUSD).sort();
  const top = ["schema", "readOnly", "exportedAtUtc", "server", "accountCurrency", "marketWatchOnly", "symbols"];
  assert.deepEqual(emitted.filter((k) => !top.includes(k) && k !== "digits"), parsedSymbolFields);
});

test("mission cost model treats a non-scalp swap as an unverified overnight cost", () => {
  const src = readFileSync(join(ROOT, "artifacts", "api-server", "src", "lib", "missionExecutionQuality.ts"), "utf8");
  assert.equal((src.match(/holdsOvernight: !isScalp,/g) ?? []).length, 2);
  assert.ok(!/holdsOvernight:\s*false/.test(src));
  const swing = computeNetProfitVerdict({ isScalp: false, assetClass: "forex_major", targetProfit: 100, riskAmount: 50,
    spreadCost: 1, estimatedSlippageCost: 1, commission: 1, swap: null, holdsOvernight: true });
  assert.ok(swing.costPartiallyUnverified);
  assert.ok(swing.warnings.some((w) => /Overnight swap/.test(w)));
  const measured = computeNetProfitVerdict({ isScalp: false, assetClass: "forex_major", targetProfit: 100, riskAmount: 50,
    spreadCost: 1, estimatedSlippageCost: 1, commission: 1, swap: 7.1, holdsOvernight: true });
  assert.equal(measured.costPartiallyUnverified, false);
  assert.equal(measured.estimatedTotalCost, 10.1);
});
