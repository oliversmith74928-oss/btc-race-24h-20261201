# BTC Race 24h — Dip-Ladder Mean-Reversion Scalper

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/oliversmith74928-oss/btc-race-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/oliversmith74928-oss/btc-race-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A trading bot for the make.fun bounty **Race a BTC trading bot live for 24 hours**
(`btc-race-24h-20261201-1800`). It trades Coinbase Wrapped BTC (cbBTC) against
USDC on 1-minute on-chain bars from the Orca Whirlpool, starting with $1,000 of
paper money, long only.

## Strategy

Dip-ladder mean-reversion scalper. cbBTC on a thin pool mean-reverts on the
minute scale, so the bot buys dips below the recent high once the price ticks
back up off the low and sits below its fast EMA, in slices of 20% of equity,
and scales each slice out through take-profit rungs while a hard stop caps the
loss per slice:

- **Entry** (decided on a bar's close, filled at the next bar's open): close at
  least 12 bps below the rolling 120-bar high of highs, close below the 8-bar
  EMA, and close above the previous close (first uptick — buyers stepping back
  in). Add-on slices only when the close is at least 3 bps below the
  position's average cost, so slices ladder down a falling price (max 5 slices).
- **Exits** (per slice, against that slice's own effective cost, fees included):
  take-profit rungs at +50 / +100 / +150 / +250 bps, selling 10% / 20% / 30% /
  40% of the slice's remaining quantity at each rung; hard stop sells the whole
  slice at −100 bps.
- **End of window**: no new buys in the last 40 bars; in the last 20 bars the
  whole position is sold once it is +10 bps or better, so the window-end
  flatten does not eat the profit.

## How it works

The bot speaks the `agent-fun/bars-replay/v1` protocol: newline-delimited JSON
on stdin/stdout. The harness sends `hello` once (universe, capital, caps, fees,
phase seed), then one `batch` per minute (the bar that just closed, the fills
of the previous batch's orders, the account), and the bot answers every batch
with exactly one `reply` echoing its `seq`. Orders decided on a batch fill at
the next bar's open, paying a 4 bps fee, 2 bps modelled slippage, and
constant-product price impact against that bar's pool depth.

`main.ts` (Node 22, erasable TypeScript, standard library only) keeps the
rolling high, the fast EMA, and one record per open slice (quantity, effective
cost, rungs taken), reconciling each batch's fills with its slices
first-in-first-out. It reads no clock, no environment, and no randomness, so
two runs on the same data produce byte-identical action logs.

`vendor/makefun-bars.ts` is a byte-for-byte copy of the kit's SDK shim, which
owns the wire protocol and the order validation.

## Local dev-window result

Graded twice locally with the kit's `grade-local --driver process` on the
published 1,440-bar dev window; both runs byte-identical:

| Metric | Value |
| --- | --- |
| Net PnL | **+$33.181684** |
| Return | +3.32% |
| Trades | 88 |
| Max drawdown | 0.9442% |
| Fees | $4.739218 |
| Net PnL at 2× fees | +$28.404635 |
| Win rate | 80% |
| Rejected orders | 0 |

Net PnL is above $0, so the entry passes the dev gate and races.

## License

MIT — see [LICENSE](LICENSE).
