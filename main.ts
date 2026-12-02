// Stocks Race 24h — dip-ladder + Donchian trend rider (NVDAX, TSLAX only).
//
// Research (see RESEARCH.md in the meta folder): the dev window's 1-minute moves are
// tiny (NVDAX 9.4 bps, TSLAX 5.0 bps, QQQX 2.1, SPYX 1.4 stdev) against a ~33 bps
// round trip at $100 size, so scalping is hopeless and the naive house trend bots lose
// (-$31 to -$65 on dev). The money is in multi-hour legs (NVDAX +3.75% in one 4h block)
// plus small dip-recovery wiggles. Two engines, both causal, deterministic, no clock:
//
//   1. Dip ladder (NVDAX, TSLAX): reference = trailing 120-bar high, reset while flat.
//      Buy $100 slices at ref - 40 bps * (slices+1), max 10 slices. Sell HALF at average
//      entry +30 bps (only once 2+ slices are open), sell the rest at entry +60 bps.
//   2. Trend rider (added below): Donchian breakout on the prior 240-bar high.
//
// QQQX/SPYX are never traded: their legs are too small for the 42 bps full-size cost.
// Every order carries max_slippage_bps 200. Sub-positions (dip vs trend) are tracked
// from fills via client_id prefixes, because the account holds one position per symbol.
//
// Exact-sim backtest (bot-faithful simulator, validated byte-for-byte on buy-and-hold
// vs official grade-local +$1.959454): dev +$15.45, 38 trades, max DD 0.82%.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

const MAX_SLIP_BPS = 200;

// Dip ladder.
const DIP_REF_BARS = 120;
const DIP_STEP_BPS = 40;
const DIP_PARTIAL_BPS = 30;
const DIP_EXIT_BPS = 60;
const DIP_MAX_SLICES = 10;
const DIP_SLICE = 100_000_000n; // $100

// Per-symbol books. closes holds every close seen (oldest first); the trend rider
// reads the 240 closes before the current one from the same array.
const closes: Record<Sym, bigint[]> = { NVDAX: [], TSLAX: [] };
const dip: Record<Sym, { ref: bigint; slices: number; cost: bigint; qty: bigint }> = {
  NVDAX: { ref: 0n, slices: 0, cost: 0n, qty: 0n },
  TSLAX: { ref: 0n, slices: 0, cost: 0n, qty: 0n },
};
let dipSeq = 0;

function maxOf(xs: bigint[]): bigint {
  let m = 0n;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: bigint[]): bigint {
  let m = 0n;
  for (const x of xs) if (m === 0n || x < m) m = x;
  return m;
}

// Fold the previous reply's fills into the dip/trend books. Buy fills add spend
// (notional minus fee) and qty; sell fills shrink the cost basis proportionally.
function applyFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const sym = f.symbol as Sym;
    if (sym !== 'NVDAX' && sym !== 'TSLAX') continue;
    const qty = BigInt(f.qty);
    if (f.client_id.startsWith('dip-')) {
      const d = dip[sym];
      if (f.side === 'buy') {
        d.cost += BigInt(f.notional_quote_units) - BigInt(f.fee_quote_units);
        d.qty += qty;
      } else {
        if (d.qty > qty) d.cost = (d.cost * (d.qty - qty)) / d.qty;
        else d.cost = 0n;
        d.qty -= qty;
        if (d.qty === 0n) {
          d.slices = 0;
          d.ref = 0n;
        }
      }
    } else if (f.client_id.startsWith('trend-')) {
      applyTrendFill(state, f.client_id, sym, f.side, qty, BigInt(f.notional_quote_units), BigInt(f.fee_quote_units));
    }
  }
}

// Trend rider book: a breakout position per symbol, with its peak close for the
// trailing stop. Filled by applyTrendFill below (client_id prefix 'trend-').
const trend: Record<Sym, { qty: bigint; cost: bigint; peak: bigint }> = {
  NVDAX: { qty: 0n, cost: 0n, peak: 0n },
  TSLAX: { qty: 0n, cost: 0n, peak: 0n },
};
let trendSeq = 0;

// Trend rider: buy $400 on a Donchian breakout (close above the max close of the
// prior 240 bars); exit the whole trend qty on a 60-bar low or a 200 bps trailing
// stop below the peak close. QQQX/SPYX are never traded: their legs are too small
// for the 42 bps full-size round trip, and their trend entries only bleed fees.
const TREND_LOOKBACK = 240;
const TREND_EXIT_BARS = 60;
const TREND_STOP_BPS = 200;
const TREND_NOTIONAL = 400_000_000n; // $400

function applyTrendFill(state: BarsState, clientId: string, sym: Sym, side: string, qty: bigint, notional: bigint, fee: bigint): void {
  if (!clientId.startsWith('trend-')) return;
  const t = trend[sym];
  if (side === 'buy') {
    t.cost += notional - fee;
    t.qty += qty;
    const close = state.close(sym);
    if (close !== null) t.peak = close;
  } else {
    if (t.qty > qty) t.cost = (t.cost * (t.qty - qty)) / t.qty;
    else t.cost = 0n;
    t.qty -= qty;
    if (t.qty === 0n) {
      t.peak = 0n;
    }
  }
}

function trendOrders(state: BarsState, sym: Sym, close: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  const hist = closes[sym];
  const t = trend[sym];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (t.qty === 0n) {
    if (hist.length >= TREND_LOOKBACK + 1) {
      const prior = hist.slice(-(TREND_LOOKBACK + 1), -1);
      if (close > maxOf(prior)) {
        const spend = [TREND_NOTIONAL, state.cash, state.weightRoom(sym)].reduce((a, b) => (a < b ? a : b));
        if (spend >= minNotional) {
          trendSeq += 1;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: `trend-${sym}-${trendSeq}` });
        }
      }
    }
  } else {
    if (close > t.peak) t.peak = close;
    const prior = hist.slice(-(TREND_EXIT_BARS + 1), -1);
    const lo = prior.length > 0 ? minOf(prior) : 0n;
    if ((prior.length > 0 && close < lo) || close * BPS < t.peak * (BPS - BigInt(TREND_STOP_BPS))) {
      trendSeq += 1;
      orders.push({ side: 'sell', symbol: sym, qty: t.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: `trend-${sym}-${trendSeq}` });
    }
  }
  return orders;
}

// Average entry price of a book, in the symbol's raw price units:
// value(qty, price) = qty*price*10^quote_scale / 10^(qty_scale+price_scale),
// so price = cost * 10^15 / (qty * 10^6) for qty_scale 8, price_scale 7, quote_scale 6.
function avgEntry(cost: bigint, qty: bigint): bigint {
  if (qty === 0n) return 0n;
  return (cost * 10n ** 15n) / (qty * 10n ** 6n);
}

function dipOrders(state: BarsState, sym: Sym, close: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  const d = dip[sym];
  const hist = closes[sym];
  if (d.qty === 0n) {
    d.ref = maxOf(hist.slice(-DIP_REF_BARS));
    d.slices = 0;
    d.cost = 0n;
  }
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (d.slices < DIP_MAX_SLICES && close * BPS <= d.ref * (BPS - BigInt(DIP_STEP_BPS * (d.slices + 1)))) {
    const spend = [DIP_SLICE, state.cash, state.weightRoom(sym)].reduce((a, b) => (a < b ? a : b));
    if (spend >= minNotional) {
      dipSeq += 1;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: `dip-${sym}-${dipSeq}` });
      d.slices += 1;
    }
  } else if (d.qty > 0n) {
    const avg = avgEntry(d.cost, d.qty);
    if (close * BPS >= avg * (BPS + BigInt(DIP_PARTIAL_BPS)) && d.slices >= 2) {
      const q = d.qty / 2n;
      if (state.value(sym, q, close) >= minNotional) {
        dipSeq += 1;
        orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: MAX_SLIP_BPS, client_id: `dip-${sym}-${dipSeq}` });
      }
    } else if (close * BPS >= avg * (BPS + BigInt(DIP_EXIT_BPS))) {
      dipSeq += 1;
      orders.push({ side: 'sell', symbol: sym, qty: d.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: `dip-${sym}-${dipSeq}` });
    }
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    applyFills(state, batch);
    const orders: OrderInput[] = [];
    for (const sym of SYMS) {
      const close = state.close(sym);
      if (close === null) continue;
      closes[sym].push(close);
      orders.push(...dipOrders(state, sym, close));
      orders.push(...trendOrders(state, sym, close));
    }
    return orders;
  },
});
