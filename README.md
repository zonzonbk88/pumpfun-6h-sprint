[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zonzonbk88/pumpfun-6h-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zonzonbk88/pumpfun-6h-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Survivor Breakout — Pump.fun 6H Paper Bot Sprint

A deterministic paper-trading bot for the `pumpfun-replay` template
(`pumpfun-forward-6h`, 10 SOL paper capital). TypeScript, Node 22+, no
dependencies beyond the kit's own protocol shim in `vendor/`.

## Strategy

Most pump.fun coins die within minutes of launch, so buying launches or buying
dips both bleed. This bot only buys **after** a coin has survived its launch
dump and then puts in a genuine second-wave breakout:

- **Entry (first breakout per coin only):** coin is at least 250 slots old,
  price up ≥ 12% over the last 90 slots, sitting within 2% of the window high,
  net buy flow ≥ 0.5 SOL in the window, ≥ 4 distinct buyers, ≥ 5 buys, at
  least one whale-sized buy (≥ 1 SOL) in the window, curve holding 5–50 SOL
  real, creator has never sold, and no single sell ≥ 2 SOL in the window.
- **Sizing:** 0.1 SOL first buy, adds of 0.1 SOL only while the breakout keeps
  rising (never averages down), up to 0.3 SOL per coin; every buy capped at
  97% of the 1%-of-real-reserve per-batch limit; buys refuse fills > 15% worse
  than the decision price.
- **Exits:** sell half at +50% (partial take-profit), sell the rest at +60%
  take-profit, hard stop −15%, tight trailing stop (arms at +1%, exits on an
  8% fall from peak value), 900-slot max hold, and immediate exit on creator
  sell, a single ≥ 3 SOL sell, or net flow < −1.0 SOL over 60 slots.
- **Guardrail pacer:** the run needs ≥ 20 distinct coins with a ≥ 0.01 SOL
  round trip. If coins traded lag the pace for 26 coins over a 6h horizon, entry
  thresholds loosen (up ≥ 7%, flow ≥ 0.25 SOL, ≥ 3 buyers, age ≥ 150 slots)
  until caught up. While behind pace, a sweeper also buys 0.02 SOL of the most
  liquid coin traded (≥ 3 SOL real, one per coin, max 2 open) and sells it whole
  as soon as the buy lands — cheap insurance, since missing the guardrail costs
  the whole run.

## Determinism

Pure function of the batches the harness sends: no clock, no randomness, no
I/O, no environment reads. Iteration is over insertion-ordered maps fed by the
batch stream, so the two graded executions produce byte-identical action logs.

## Run

```
node main.ts
```

The grader runs it as `node main.ts` (Node 22.18+ strips types natively) under
the `agent-fun/replay/v2` protocol on stdin/stdout. `vendor/makefun-bot.ts` is
the kit's own protocol shim, copied unchanged from the competition kit.

## Files

- `main.ts` — the whole strategy (entry, sizing, exits, pacer).
- `vendor/makefun-bot.ts` — kit protocol shim (not strategy code).
- `LICENSE` — MIT.

<sub>Entered on [make.fun](https://make.fun/?ref=zsd0j1r8&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
