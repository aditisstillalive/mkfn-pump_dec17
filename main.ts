// Baseline: equal weight. It buys each coin once, as soon as the size cap lets it buy a meaningful
// amount, then holds: it never sells. The replay closes a position when its curve completes and
// flattens whatever is left when the data ends (done). A house reference entry, shown on every
// leaderboard and never prize-eligible.
//
// A coin becomes a candidate on the batch that carries its CreateEvent. It is decided once, on the
// first batch from that one on where its size cap (state.maxBuyLamports: hello.caps
// .max_order_bps_of_real_reserve of its real SOL reserve after the batch's trades) is at least
// MIN_BUY_LAMPORTS (0.005 SOL). A fresh curve holds no real SOL, so the decision waits for trades.
// On that batch it buys min(STAKE_LAMPORTS (0.05 SOL), the cap) when
//   - held coins plus coins with a buy in flight stay under hello.caps.max_open_positions,
//   - the reply stays within hello.caps.max_orders_per_batch, and
//   - cash, less what orders in flight will take, covers the buy plus the transaction fees;
// otherwise it skips the coin for good. A coin whose curve completes before its cap gets there is
// dropped. Never more than one buy per coin, so a buy never meets the per-reply size cap of another.
// Coins are taken in the order of the batch's events. Slippage is left wide open (MAX_SLIPPAGE_BPS =
// 10_000) so a buy is never refused for the price moving in the latency: the baseline measures buying
// every coin it can early, whatever the price does next.
//
// Laid out like an entrant's repository: run by the grader as `node /bot/main.ts` with this directory
// mounted at /bot, the SDK shim vendored beside it (vendor/makefun-bot.ts is a byte-identical copy of
// sdk/ts/makefun-bot.ts; tests/unit/baselines.test.ts keeps it so). sdk/python/example_equal_weight.py
// is the same bot in Python and answers byte for byte alike (tests/integration/docker-python-sdk.test.ts).

import { LAMPORTS_PER_SOL, runBot, type BuyInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n;
const MAX_SLIPPAGE_BPS = 10_000;

/** Coins created and not yet decided. */
const candidates = new Set<string>();

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: BuyInput[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') candidates.add(e.mint);
      if (!candidates.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(e.mint);
        continue;
      }
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      candidates.delete(e.mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0 || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
