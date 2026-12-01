// Dip-ladder mean-reversion scalper for cbBTC/USDC on 1-minute bars.
//
// Idea: cbBTC on a thin Orca pool mean-reverts on the minute scale. The bot buys
// dips below the recent high once the price ticks back up off the low and sits
// below its fast EMA, in slices of 20% of equity, and scales each lot out through
// take-profit rungs while a hard stop caps the loss per lot. Every parameter was
// tuned on this competition's published dev window (1,440 bars) with a local
// simulator of the harness fill model, then verified with grade-local.
//
// Entry (on a bar's close, filled at the next bar's open):
//   - close at least DIP_BPS below the rolling HIGH_WIN-bar high of highs,
//   - close below the fast EMA (short-term weak), and
//   - close above the previous close (first uptick: buyers stepping back in).
//   - add-ons: a further slice only when the close is at least ADD_BPS below the
//     position's average cost, so slices ladder down a falling price.
// Exit (per lot, against that lot's own effective cost, fees included):
//   - take-profit rungs at +50 / +100 / +150 / +250 bps, selling 10% / 20% /
//     30% / 40% of the lot's remaining quantity at each rung;
//   - hard stop: sell the whole lot at -100 bps;
//   - in the last LOCK_TAIL bars, sell everything once the position is +10 bps
//     or better, so the window-end flatten does not eat the profit;
//   - no new buys in the last NO_BUY_TAIL bars.
// All decisions use only the bars the harness sent (no clock, no environment,
// no randomness), so two runs on the same data produce identical orders.

import { runBars, type BarsState, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const EMA_FAST_BARS = 8;
const HIGH_WIN = 120;
const DIP_BPS = 12;
const ADD_BPS = 3;
const STOP_BPS = 100;
const TP_RUNGS_BPS = [50, 100, 150, 250];
const TP_FRACS_BPS = [1000, 2000, 3000, 4000];
const SLICE_FRAC_BPS = 2000; // 20% of equity per slice
const MAX_LOTS = 5;
const NO_BUY_TAIL = 40;
const LOCK_TAIL = 20;
const LOCK_BPS = 10;
const TOTAL_BARS = 1440;
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units

interface Lot {
  qty: bigint;
  /** Total notional spent on the lot (fee included): its effective cost. */
  cost: bigint;
  /** How many take-profit rungs this lot has already taken. */
  rungs: number;
}

const lots: Lot[] = [];
const highs: number[] = [];
let prevClose: number | null = null;
let emaFast: number | null = null;
let barsSeen = 0;

function emaAlpha(bars: number): number {
  return 2 / (bars + 1);
}

/** Current value of a lot at the latest close, in quote units. */
function lotValue(state: BarsState, lot: Lot): bigint {
  return state.value(SYMBOL, lot.qty);
}

/** Return of a lot in bps (truncated toward zero), value vs its effective cost. */
function lotRetBps(state: BarsState, lot: Lot): bigint {
  if (lot.cost === 0n) return 0n;
  return ((lotValue(state, lot) - lot.cost) * 10_000n) / lot.cost;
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
    // Reconcile the fills this batch reports with our lots. A buy fill opens a
    // lot at its effective cost (notional, fee included); a sell fill shrinks
    // lots first-in first-out. Rejected fills change nothing.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      if (qty === 0n) continue;
      if (fill.side === 'buy') {
        lots.push({ qty, cost: BigInt(fill.notional_quote_units), rungs: 0 });
      } else {
        let left = qty;
        while (left > 0n && lots.length > 0) {
          const lot = lots[0]!;
          if (lot.qty <= left) {
            left -= lot.qty;
            lots.shift();
          } else {
            lot.qty -= left;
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
    highs.push(high);
    if (highs.length > HIGH_WIN) highs.shift();
    if (emaFast === null) emaFast = close;
    else emaFast += (close - emaFast) * emaAlpha(EMA_FAST_BARS);

    const orders: (SellInput | BuyInput)[] = [];
    const held = state.positions.get(SYMBOL);
    const havePosition = held !== undefined && held.qty > 0n;

    // --- exits: stops and take-profit rungs, per lot, sells first ---
    if (havePosition) {
      for (const lot of [...lots]) {
        if (lot.qty === 0n) continue;
        const ret = lotRetBps(state, lot);
        if (ret <= -BigInt(STOP_BPS)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        while (lot.rungs < TP_RUNGS_BPS.length && ret >= BigInt(TP_RUNGS_BPS[lot.rungs]!)) {
          const frac = BigInt(TP_FRACS_BPS[lot.rungs]!);
          const qty = (lot.qty * frac) / 10_000n;
          if (qty > 0n && state.value(SYMBOL, qty) >= MIN_NOTIONAL) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          lot.rungs++;
        }
      }
      // Late-window profit lock: sell everything once ahead.
      if (barsSeen > TOTAL_BARS - LOCK_TAIL && held !== undefined) {
        const avg = avgCostRaw(state);
        if (avg !== null) {
          const value = state.value(SYMBOL, held.qty);
          const ret = ((value - held.cost) * 10_000n) / held.cost;
          if (ret >= BigInt(LOCK_BPS)) {
            for (const lot of lots) {
              if (lot.qty > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
        }
      }
    }

    // --- entries: dip below the recent high, below the fast EMA, first uptick ---
    const barsLeft = TOTAL_BARS - barsSeen;
    if (barsSeen >= HIGH_WIN && barsLeft > NO_BUY_TAIL && lots.length < MAX_LOTS && emaFast !== null && prevClose !== null) {
      let rollingHigh = 0;
      for (const h of highs) if (h > rollingHigh) rollingHigh = h;
      const dipBps = ((rollingHigh - close) / rollingHigh) * 10_000;
      const belowEma = close < emaFast;
      const bounce = close > prevClose;
      let addOnOk = true;
      if (havePosition) {
        const avg = avgCostRaw(state);
        if (avg !== null) {
          // Only add when the close is at least ADD_BPS below average cost.
          addOnOk = BigInt(Math.floor(close)) * 10_000n <= avg * BigInt(10_000 - ADD_BPS);
        }
      }
      if (dipBps >= DIP_BPS && belowEma && bounce && addOnOk) {
        let slice = (state.equity * BigInt(SLICE_FRAC_BPS)) / 10_000n;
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
