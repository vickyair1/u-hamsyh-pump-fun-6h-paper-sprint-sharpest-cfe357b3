# Pump.fun 6h Paper Sprint — Sharpest Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/vickyair1/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/vickyair1/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

A paper-trading bot built for the Pump.fun six-hour sprint. Most curves that complete do so inside their create slot, so the reachable winners are the ones that first traded far below their peak, survived the dip, and climbed back — that fingerprint is the entry signal.

Three books run side by side: a core book of dip-proven probes with two staged loads as reserves cross 28 and 55 SOL, sliced profit banking, and reserve-trail/stall exits; a scalp book for newborn curves with a sane early creator buy and outside confirmation, graduating into core when it climbs far enough; and a filler book of 0.02 SOL round trips that keeps the 20-coin guardrail satisfied. Entry point is `main.ts` (Node 22 TypeScript, no build step); the strategy lives in `strategy.ts`.
