# Strategy

`main.ts` trades ETH, SOL and RAY against BTC on 15-minute candles quoted in
pBTC. It starts with 1 BTC of paper money, may hold any mix, pays 0.3% per
trade, and is scored on final BTC times (1 − worst drawdown). An entry needs
at least one filled trade to be prize-eligible.

## The core idea

Trade rarely, only on confirmed trends. The practice window (Dec 1–4) shows
why: the naive candle-momentum baseline trades 440 times, pays 0.23 BTC in
fees, and scores 0.62. Holding BTC scores 1.00 but takes no prize, because it
never trades. The space between those two is the whole game: a handful of
well-chosen trades.

## Rules

- **Trend filter (per asset).** Keep EMA(12) and EMA(48) of closes in exact
  integer fixed point (scale 1e6, BigInt — no floats, fully deterministic).
  Enter long only when all three hold: EMA12 above EMA48, the close above
  EMA12, and the close at least **2% above EMA48**. The 2% gap is the key
  parameter: it keeps the bot out of chop, where whipsaw exits and fees bleed
  the account. A bounce in a downtrend rarely clears it.
- **Size.** 30% of total holdings per entry, one entry per asset per trend.
- **Exit.** Sell 100% when the trend breaks: EMA12 under EMA48, or the close
  under EMA48.
- **Cooldown.** After an exit, 32 steps (8 hours) before re-entering that
  asset, to stop whipsaw re-entry.
- **Equity drawdown guard.** Track total holdings (BTC balance + positions at
  latest closes). If equity gives back 4% from its peak, sell every position.
  The peak resets on trigger so a fresh entry afterwards is not instantly
  re-exited.
- **Safety trade.** If no trade has filled by step 72 (18 hours in), buy 20%
  (the minimum size) of the relatively strongest asset (highest EMA12/EMA48),
  once only, held at most 8 steps with a 1.5% stop. In a trending window the
  normal entries fire long before step 72, so this only ever triggers in
  flat/down markets — where it converts a prize-ineligible hold into a small,
  bounded, prize-eligible entry.

## Bookkeeping

The bot models its own ledger (BTC balance, positions, pending fills) so it
never sends an order the replay would reject. Fills are at the next candle's
open with the 0.3% fee, exactly as the rules state; an order whose asset has
no candle at the next step is treated as rejected. All decisions use integer
math only, so two runs on the same candles decide identically.

## Practice-window results (local grader, `--driver process`)

- Score **1.0302 BTC** (final 1.0489 BTC, worst drawdown 1.78%), 7 trades,
  0 rejected decisions. The momentum baseline scores 0.6209 on the same data.
- Robustness checks on synthetic windows built from the practice data:
  a mirrored −9% downtrend scores 0.9849 (2 trades, just the safety trade),
  a detrended flat window scores 0.9983. The bot loses little when there is
  no trend to ride, which is the point of the 2% entry gap.
