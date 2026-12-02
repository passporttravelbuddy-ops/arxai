// Overnight swap, from the broker's own symbol specification.
//
// The input is the file the read-only MT5 script `ARX_SwapRates_ReadOnly.mq5`
// writes (schema "arx.swap-rates.v1"). That script only reads SymbolInfo*; it
// places nothing. This module turns one symbol's spec into a swap per lot per
// night in the ACCOUNT currency, or says why it cannot.
//
// Honesty rules:
//   - A mode this module cannot convert to the account currency is
//     "unconvertible" with a reason. It is never read as 0.
//   - A disabled swap is measured 0 (the broker says there is none).
//   - The figure is a snapshot: tick value and price move, and the broker can
//     change its swap table. The export time travels with every reading.
//
// Sign convention follows MT5: a positive swap is credited to the account, a
// negative swap is charged. `costPerLotNight` is the charge (>= 0); a credit
// is a cost of 0, never a negative cost.
//
// Pure, IO-free.

export const SWAP_RATES_SCHEMA = "arx.swap-rates.v1";

export interface SwapSymbolSpec {
  symbol: string;
  /** EnumToString(ENUM_SYMBOL_SWAP_MODE), e.g. "SYMBOL_SWAP_MODE_POINTS". */
  swapMode: string;
  swapLong: number | null;
  swapShort: number | null;
  /** EnumToString(ENUM_DAY_OF_WEEK) of the triple-swap day, e.g. "WEDNESDAY". */
  rollover3days: string | null;
  point: number | null;
  tickSize: number | null;
  /** Account-currency value of one tickSize move for 1 lot. */
  tickValue: number | null;
  contractSize: number | null;
  currencyBase: string | null;
  currencyProfit: string | null;
  currencyMargin: string | null;
  bid: number | null;
  ask: number | null;
}

export interface SwapRatesExport {
  schema: typeof SWAP_RATES_SCHEMA;
  readOnly: true;
  exportedAtUtc: string;
  accountCurrency: string;
  symbols: SwapSymbolSpec[];
}

export type SwapSide = "long" | "short";

export type SwapReading =
  | {
      status: "measured";
      symbol: string;
      side: SwapSide;
      /** Signed, account currency, per 1 lot per ordinary night (+ credit, − charge). */
      perLotNight: number;
      /** The charge, >= 0. A credit is 0. */
      costPerLotNight: number;
      /** Nights charged on the triple day (3 for most brokers). */
      tripleDay: string | null;
      mode: string;
      exportedAtUtc: string;
    }
  | {
      status: "unconvertible" | "missing";
      symbol: string;
      side: SwapSide;
      mode: string | null;
      reason: string;
      exportedAtUtc: string | null;
    };

const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function nullableNum(v: unknown): number | null {
  return isNum(v) ? v : null;
}
function nullableStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** Parse and validate an export. Throws with a reason on a malformed file. */
export function parseSwapRatesExport(raw: unknown): SwapRatesExport {
  if (!raw || typeof raw !== "object") throw new Error("swap export is not an object");
  const o = raw as Record<string, unknown>;
  if (o.schema !== SWAP_RATES_SCHEMA) throw new Error(`swap export schema is ${String(o.schema)}, expected ${SWAP_RATES_SCHEMA}`);
  if (o.readOnly !== true) throw new Error("swap export does not declare readOnly: true");
  const exportedAtUtc = nullableStr(o.exportedAtUtc);
  if (!exportedAtUtc || Number.isNaN(Date.parse(exportedAtUtc))) throw new Error("swap export has no valid exportedAtUtc");
  const accountCurrency = nullableStr(o.accountCurrency);
  if (!accountCurrency) throw new Error("swap export has no accountCurrency");
  if (!Array.isArray(o.symbols)) throw new Error("swap export has no symbols array");
  const seen = new Set<string>();
  const symbols: SwapSymbolSpec[] = o.symbols.map((s, i) => {
    if (!s || typeof s !== "object") throw new Error(`symbols[${i}] is not an object`);
    const r = s as Record<string, unknown>;
    const symbol = nullableStr(r.symbol);
    const swapMode = nullableStr(r.swapMode);
    if (!symbol) throw new Error(`symbols[${i}] has no symbol`);
    if (!swapMode) throw new Error(`${symbol} has no swapMode`);
    if (seen.has(symbol)) throw new Error(`${symbol} appears twice`);
    seen.add(symbol);
    return {
      symbol,
      swapMode,
      swapLong: nullableNum(r.swapLong),
      swapShort: nullableNum(r.swapShort),
      rollover3days: nullableStr(r.rollover3days),
      point: nullableNum(r.point),
      tickSize: nullableNum(r.tickSize),
      tickValue: nullableNum(r.tickValue),
      contractSize: nullableNum(r.contractSize),
      currencyBase: nullableStr(r.currencyBase),
      currencyProfit: nullableStr(r.currencyProfit),
      currencyMargin: nullableStr(r.currencyMargin),
      bid: nullableNum(r.bid),
      ask: nullableNum(r.ask),
    };
  });
  return { schema: SWAP_RATES_SCHEMA, readOnly: true, exportedAtUtc, accountCurrency, symbols };
}

/** Account-currency value of 1 unit of the profit currency, from the broker's own tick value. */
function profitToAccount(s: SwapSymbolSpec): number | null {
  if (!isNum(s.tickValue) || !isNum(s.tickSize) || !isNum(s.contractSize)) return null;
  if (s.tickValue <= 0 || s.tickSize <= 0 || s.contractSize <= 0) return null;
  return s.tickValue / (s.tickSize * s.contractSize);
}

function mid(s: SwapSymbolSpec): number | null {
  if (isNum(s.bid) && isNum(s.ask) && s.bid > 0 && s.ask > 0) return (s.bid + s.ask) / 2;
  return null;
}

/**
 * Account-currency value of 1 unit of `ccy`, using only the symbol's own spec.
 * Account currency → 1. Profit currency → tick value rate. Base/margin currency
 * of a currency pair (base ≠ profit) → price × profit rate. Anything else needs
 * an outside FX rate, which this module does not guess.
 */
function toAccountRate(s: SwapSymbolSpec, ccy: string | null, accountCurrency: string): number | null {
  if (!ccy) return null;
  if (ccy === accountCurrency) return 1;
  const pr = profitToAccount(s);
  if (ccy === s.currencyProfit) return pr;
  if (ccy === s.currencyBase && s.currencyBase !== s.currencyProfit) {
    const m = mid(s);
    return pr != null && m != null ? m * pr : null;
  }
  return null;
}

/** Swap per 1 lot per ordinary night, in the account currency. */
export function swapPerLotNight(spec: SwapSymbolSpec, side: SwapSide, exp: Pick<SwapRatesExport, "accountCurrency" | "exportedAtUtc">): SwapReading {
  const base = { symbol: spec.symbol, side, exportedAtUtc: exp.exportedAtUtc };
  const mode = spec.swapMode;
  const fail = (status: "unconvertible" | "missing", reason: string): SwapReading => ({ ...base, status, mode, reason });
  const done = (perLotNight: number): SwapReading => {
    const v = perLotNight === 0 ? 0 : perLotNight; // no -0
    return { ...base, status: "measured", mode, perLotNight: v, costPerLotNight: v < 0 ? -v : 0, tripleDay: spec.rollover3days };
  };

  if (mode === "SYMBOL_SWAP_MODE_DISABLED") return done(0);
  const rate = side === "long" ? spec.swapLong : spec.swapShort;
  if (!isNum(rate)) return fail("missing", `no ${side} swap rate in the export`);

  switch (mode) {
    case "SYMBOL_SWAP_MODE_POINTS":
    case "SYMBOL_SWAP_MODE_REOPEN_CURRENT":
    case "SYMBOL_SWAP_MODE_REOPEN_BID": {
      // A swap of N points is worth N × point of price; tickValue/tickSize turns
      // a price move into account money per lot. The REOPEN modes shift the
      // reopen price by the same number of points, which is the same money.
      if (!isNum(spec.point) || !isNum(spec.tickSize) || !isNum(spec.tickValue) || spec.tickSize <= 0) {
        return fail("missing", "point, tick size or tick value missing");
      }
      return done((rate * spec.point / spec.tickSize) * spec.tickValue);
    }
    case "SYMBOL_SWAP_MODE_CURRENCY_DEPOSIT":
      return done(rate);
    case "SYMBOL_SWAP_MODE_CURRENCY_PROFIT":
    case "SYMBOL_SWAP_MODE_CURRENCY_SYMBOL":
    case "SYMBOL_SWAP_MODE_CURRENCY_MARGIN": {
      const ccy = mode === "SYMBOL_SWAP_MODE_CURRENCY_PROFIT" ? spec.currencyProfit
        : mode === "SYMBOL_SWAP_MODE_CURRENCY_SYMBOL" ? spec.currencyBase
        : spec.currencyMargin;
      const r = toAccountRate(spec, ccy, exp.accountCurrency);
      if (r == null) return fail("unconvertible", `swap is in ${ccy ?? "an unnamed currency"}; no rate to ${exp.accountCurrency} from this symbol's spec`);
      return done(rate * r);
    }
    case "SYMBOL_SWAP_MODE_INTEREST_CURRENT":
    case "SYMBOL_SWAP_MODE_INTEREST_OPEN": {
      // Annual percent of the position's notional, charged per day on a 360-day
      // year. INTEREST_OPEN uses the open price; the current mid is the
      // pre-trade estimate of it.
      const m = mid(spec);
      const pr = profitToAccount(spec);
      if (m == null || pr == null || !isNum(spec.contractSize)) return fail("missing", "price, tick value or contract size missing");
      return done((rate / 100 / 360) * m * spec.contractSize * pr);
    }
    default:
      return fail("unconvertible", `unknown swap mode ${mode}`);
  }
}

/** Swap for `lots` held over `nights` ordinary rollovers plus `tripleNights` triple-day rollovers. */
export function swapForHold(reading: SwapReading, lots: number, nights: number, tripleNights = 0): number | null {
  if (reading.status !== "measured") return null;
  if (!isNum(lots) || lots < 0 || !isNum(nights) || nights < 0 || !isNum(tripleNights) || tripleNights < 0) return null;
  return reading.perLotNight * lots * (nights + 3 * tripleNights);
}

/** One reading per symbol and side, sorted by symbol. */
export function summarizeSwapExport(exp: SwapRatesExport): SwapReading[] {
  return [...exp.symbols]
    .sort((a, b) => a.symbol.localeCompare(b.symbol))
    .flatMap((s) => [swapPerLotNight(s, "long", exp), swapPerLotNight(s, "short", exp)]);
}
