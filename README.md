# Pump.fun 6H Paper Sprint — selective momentum bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/zelucian/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/zelucian/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`): 10 SOL of paper money over a 6-hour Pump.fun bonding-curve
replay, ranked by net PnL after fees. Single file, zero dependencies, Node 22 —
the wire protocol is implemented directly in `main.ts`.

## Strategy

Selective momentum on **maturing** curves only, with small capped bets:

- **Entry signal** (30-slot tape): curve at least 400 slots old (fresh launches are
  mostly bundled dumps), net buy inflow ≥ 4 SOL, ≥ 6 buys from ≥ 10 distinct buyers,
  no single wallet over 75% of buy SOL, price up 5–50% over the window and within
  5% of its window high, newer-half flow not collapsing, real SOL reserve 5–60.
- **Sizing**: first buy 0.05 SOL, pyramid adds of 0.02 SOL only into positions that
  are not underwater and still see net inflow, capped at 0.09 SOL per position,
  2 momentum positions and 0.25 SOL total exposure; every order stays inside the
  1%-of-real-reserve cap. At most 30 momentum entries per run.
- **Exits** (first trigger wins): take-profit +150%, stop-loss −15%, trailing stop
  (arms at +15%, exits after a 20% give-back from peak value), decisive flow fade
  (−4 SOL net over 30 slots), or a 1200-slot time stop. Positions are valued at
  constant-product close value net of curve fees.
- **Guardrails**: pacing probes (0.012 SOL round trips on liquid curves, sold as
  soon as they land) keep the run on track for the ≥20-coin round-trip minimum;
  an equity floor (9.65 SOL) halts momentum entries after a drawdown, so max
  drawdown stays far below the 50% limit.
- **Determinism**: no clock, no `Math.random`, no network, no environment reads;
  iteration over insertion-ordered maps, ties broken on the mint string.

## How to run

The grader runs `node main.ts` and speaks `agent-fun/replay/v2` over stdin/stdout
(one JSON line per message, one reply per batch). Locally, with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## Validation notes

Three pre-submit rounds on the kit's dev window (`grade-local`, process driver):

1. **Round 1 — first working version**: net PnL **−1.350 SOL**, 316 round trips over
   259 coins, max drawdown 14.5%, guardrails met. Diagnosis: entries on fresh
   curves churned fees (0.64 SOL curve fees). Fix: mature curves only (≥400 slots),
   small initial stake with pyramiding into strength.
2. **Round 2 — robustness / parameter sensitivity**: intermediate settings scored
   −1.488 SOL (large stakes, 25.9% drawdown) and −0.607 SOL (smaller stakes), so
   size and entry frequency were cut hard: stricter signal (≥4 SOL net inflow,
   ≥10 buyers), 0.09 SOL position cap, 30-entry cap, equity floor. Result:
   **−0.175 SOL**, max drawdown **2.27%**, 50 round trips over 48 coins
   (guardrail needs 20), fees 0.051 SOL curve + 0.013 SOL tx. The dev window is
   momentum-hostile (the kit's own pilot momentum baseline loses far more on it);
   the bot's bounded bleed keeps it ranked while retaining upside if the final
   6-hour window trends.
3. **Round 3 — determinism + audit**: both executions reproduced byte-for-byte
   (`L1 regrade reproduced byte for byte`); code audited for clock/random/network/
   environment use (none), order caps, pending-order handling, and probe pacing.

**Verdict**: guardrails met with wide margins, drawdown minimal, deterministic.
Dev PnL is negative on a hostile window, but downside is tightly bounded while a
trending final window can still put it above zero — submit.

<sub>Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
