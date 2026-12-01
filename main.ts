// Dip-ladder mean-reversion scalper for cbBTC/USDC, 1-minute bars.
//
// The idea: cbBTC on a thin Orca pool tends to snap back after a short dip.
// The bot buys a dip when the price ticks back up while still below its fast
// EMA, in slices of 20% of equity (at most five slices), and unwinds each
// slice through a ladder of take-profit rungs while a hard stop limits the
// loss on any slice. Every decision uses only the bars the harness has sent
// (no clock, no environment, no randomness), so two runs on the same data
// produce byte-identical action logs.
//
// Entry, decided on a bar's close and filled at the next bar's open:
//   - close at least DIP_BPS below the rolling HIGH_WINDOW-bar high of highs;
//   - close below the fast EMA (short-term weak);
//   - close above the previous close (first uptick: buyers stepping in);
//   - a further slice only when the close is at least ADD_BPS below the
//     position's average cost, so slices ladder down a falling price.
// Exit, per slice against that slice's own effective cost (fees included):
//   - take-profit rungs at +50 / +100 / +150 / +250 bps, selling 10% / 20% /
//     30% / 40% of the slice's remaining quantity at each rung;
//   - hard stop: sell the whole slice at -100 bps;
//   - in the last LOCK_TAIL bars, sell everything once the position is
//     +10 bps or better, so the window-end flatten does not eat the profit;
//   - no new buys in the last NO_BUY_TAIL bars.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const EMA_BARS = 8;
const HIGH_WINDOW = 120;
const DIP_BPS = 12;
const ADD_BPS = 4; // widened from 3: add-on slices wait for a slightly deeper
// dip below average cost, so each new slice starts from a better price and
// the ladder spends less cash chasing a falling price.
const STOP_BPS = 100;
const TP_BPS = [50, 100, 150, 250];
const TP_FRAC_BPS = [1000, 2000, 3000, 4000];
const SLICE_BPS = 2000; // 20% of equity per slice
const MAX_SLICES = 5;
const NO_BUY_TAIL = 40;
const LOCK_TAIL = 20;
const LOCK_BPS = 10;
const TOTAL_BARS = 1440;
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

interface Slice {
  qty: bigint;
  /** Total notional spent on the slice (fee included): its effective cost. */
  cost: bigint;
  /** How many take-profit rungs this slice has already taken. */
  rungs: number;
}

const slices: Slice[] = [];
const recentHighs: number[] = [];
let prevClose: number | null = null;
let ema: number | null = null;
let barsSeen = 0;

function emaAlpha(bars: number): number {
  return 2 / (bars + 1);
}

/** Return of a slice in bps (truncated toward zero), value vs its cost. */
function sliceRetBps(state: BarsState, slice: Slice): bigint {
  if (slice.cost === 0n) return 0n;
  const value = state.value(SYMBOL, slice.qty);
  return ((value - slice.cost) * 10_000n) / slice.cost;
}

/** Average cost of the whole position as a raw price (price_scale 5). */
function avgCostRaw(state: BarsState): bigint | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  // price_raw = cost * 10^(qty_scale + price_scale) / (qty * 10^quote_scale)
  //           = cost * 10^13 / (qty * 10^6) = cost * 10^7 / qty
  return (held.cost * 10_000_000n) / held.qty;
}

await runBars({
  onBatch(state, batch) {
    // Reconcile the fills this batch reports with our slices. A buy fill
    // opens a slice at its effective cost (notional, fee included); a sell
    // fill shrinks slices first-in first-out. Rejected fills change nothing.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      if (qty === 0n) continue;
      if (fill.side === 'buy') {
        slices.push({ qty, cost: BigInt(fill.notional_quote_units), rungs: 0 });
      } else {
        let left = qty;
        while (left > 0n && slices.length > 0) {
          const first = slices[0]!;
          if (first.qty <= left) {
            left -= first.qty;
            slices.shift();
          } else {
            first.qty -= left;
            left = 0n;
          }
        }
      }
    }

    const bar = batch.bars.find((b: Bar) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const high = Number(bar.h);
    barsSeen++;
    recentHighs.push(high);
    if (recentHighs.length > HIGH_WINDOW) recentHighs.shift();
    if (ema === null) ema = close;
    else ema += (close - ema) * emaAlpha(EMA_BARS);

    const orders: (SellInput | BuyInput)[] = [];
    const held = state.positions.get(SYMBOL);
    const hasPosition = held !== undefined && held.qty > 0n;

    // --- exits: stops and take-profit rungs, per slice, sells first ---
    if (hasPosition) {
      for (const slice of [...slices]) {
        if (slice.qty === 0n) continue;
        const ret = sliceRetBps(state, slice);
        if (ret <= -BigInt(STOP_BPS)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: slice.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        while (slice.rungs < TP_BPS.length && ret >= BigInt(TP_BPS[slice.rungs]!)) {
          const frac = BigInt(TP_FRAC_BPS[slice.rungs]!);
          const qty = (slice.qty * frac) / 10_000n;
          if (qty > 0n && state.value(SYMBOL, qty) >= MIN_NOTIONAL) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          slice.rungs++;
        }
      }
      // Late-window profit lock: sell everything once ahead.
      if (barsSeen > TOTAL_BARS - LOCK_TAIL && held !== undefined) {
        const avg = avgCostRaw(state);
        if (avg !== null) {
          const value = state.value(SYMBOL, held.qty);
          const ret = ((value - held.cost) * 10_000n) / held.cost;
          if (ret >= BigInt(LOCK_BPS)) {
            for (const slice of slices) {
              if (slice.qty > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: slice.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
        }
      }
    }

    // --- entries: dip below the recent high, below the fast EMA, first uptick ---
    const barsLeft = TOTAL_BARS - barsSeen;
    if (barsSeen >= HIGH_WINDOW && barsLeft > NO_BUY_TAIL && slices.length < MAX_SLICES && ema !== null && prevClose !== null) {
      let rollingHigh = 0;
      for (const h of recentHighs) if (h > rollingHigh) rollingHigh = h;
      const dipBps = ((rollingHigh - close) / rollingHigh) * 10_000;
      const belowEma = close < ema;
      const bounce = close > prevClose;
      let addOnOk = true;
      if (hasPosition) {
        const avg = avgCostRaw(state);
        if (avg !== null) {
          // Only add when the close is at least ADD_BPS below average cost.
          addOnOk = BigInt(Math.floor(close)) * 10_000n <= avg * BigInt(10_000 - ADD_BPS);
        }
      }
      if (dipBps >= DIP_BPS && belowEma && bounce && addOnOk) {
        let slice = (state.equity * BigInt(SLICE_BPS)) / 10_000n;
        const room = state.weightRoom(SYMBOL);
        if (slice > room) slice = room;
        if (slice > state.cash) slice = state.cash;
        if (slice >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    prevClose = close;
    return orders;
  },
});
