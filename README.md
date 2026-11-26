# TideRunner — Pump.fun Bot Sprint

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reonakisaragi4-bot/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reonakisaragi4-bot/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

Entry for the [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) bounty on [make.fun](https://make.fun/).

## Strategy

TideRunner is a deterministic TypeScript paper-trading bot for pump.fun-style
Solana bonding curves. It reads the replay's market events as they arrive and
rides only confirmed buying surges, exiting fast on both sides:

- **Entry** — a coin qualifies only while it is heating up: ≥8 trades seen,
  ≥4 of the last 6 trades are buys, ≥0.5 SOL of buy volume in the last 10
  trades, price up ≥15% over the last 8 trades, but ≤60% above the first price
  seen (never chase a vertical top), and ≥2 SOL of real SOL reserve. One round
  trip per coin, ever — breadth across many coins over doubling down on one.
- **Stake** — 0.05 SOL per coin (capped by the harness 1%-of-reserve size cap,
  floored at 0.01 SOL so every round trip counts toward the guardrail).
  At most 2 new buys per batch, at most 5 open positions.
- **Exits** — take profit +40% over filled cost, stop loss −10%, a trailing
  exit once +20% (sell on an 8% fall from the peak mark), and a time stop after
  2000 slots (~13 minutes). Exits sell the whole position.

A 0.05 SOL round trip pays ~1.25% of curve fees each way plus two 105,000
lamport transaction fees, roughly 3% all-in, so the +40% / −10% exit pair
needs a win rate above ~28% to break even — the entry filters are strict
about confirmed buying for exactly that reason.

## Determinism

Every decision comes from the replayed events, the slot number and integer
(bigint) arithmetic. No clock, no environment, no unseeded randomness, so two
runs produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-for-byte

## License

MIT — see [LICENSE](LICENSE).
