# mkfn-pump_dec17

[![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/aditisstillalive/mkfn-pump_dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/aditisstillalive/mkfn-pump_dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A paper-trading bot for the make.fun bounty *Pump.fun 6H Paper Sprint (Dec 17)*. It runs on the
house `pumpfun-replay` template (`agent-fun/replay/v2`) and is ranked by net PnL.

Run by the grader as `node /bot/main.ts`. `vendor/makefun-bot.ts` is the kit's SDK shim, unchanged.

## Strategy: fee floor with paired trips

Research on the dev window (24 h, 1/16 of pump.fun's SOL curves, 128k events) found no simple
signal, by coin age, reserve, net flow, buyer count, recent price move, trade size or creator
selling, whose forward return clears the round-trip cost (2 x 1.25% curve fee, 2 x 0.000105 SOL tx
fee, 2-slot latency) in every 6-hour quarter. Holding drifts 10-35% down over ~2000 slots in most
hours, and hour-to-hour drift does not persist (lag-1 autocorrelation ~0). The house's own
momentum, reversion and sniper pilots all lose on the same window.

So the bot pays only what the guardrails require (a buy of >= 0.01 SOL round-tripped on 20 coins,
plus one spare) and holds cash otherwise:

- **Paired orders.** A reply's orders resolve in order at the same fill slot, so each trip sends a
  buy with `max_slippage_bps: 0` and, right behind it, a sell of exactly the tokens the
  decision-time reserves give. If the curve did not move during the latency, the trip opens and
  closes in one slot and costs fees only. If it rose, both orders are rejected at no cost.
- **Quiet curves.** Only curves with 1.2-10 SOL of real reserve and no trade for 8 slots, so the
  latency rarely moves them.
- **Clean-up.** Leftover tokens (the curve fell, so the buy got more) or a failed sell are sold on
  the next batch.

Dev window: net -0.00998 SOL (curve fees 0.00519 + tx fees 0.00483), 21 coins, drawdown 0.0010,
both executions byte-identical.
