// Fee-floor guardrail bot for the make.fun pump.fun 6H paper sprint (agent-fun/replay/v2).
//
// Research on the dev window (24 h, 128k events) found no simple signal whose forward return
// clears the round-trip cost (2 x 1.25% curve fee, 2 x 0.000105 SOL tx fee, 2-slot latency), and
// holding drifts strongly negative. So this bot spends as little as the guardrails allow: it opens
// the smallest round trip that counts (a buy of >= 0.01 SOL) on enough distinct coins, sells each
// one as soon as its tokens land, and then holds cash for the rest of the window.
//
// Deterministic: no clock, no randomness; every loop walks insertion-ordered maps fed by the batch
// stream, so both graded executions write the same action log.

import { LAMPORTS_PER_SOL, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Coins that must hold a counted round trip (guardrails.min_distinct_mints) plus a spare. */
const TARGET_COINS = 21;
/** A counted round trip needs buy fills of at least 0.01 SOL; a little over, never under. */
const TRIP_BUY_LAMPORTS = 10_010_000n;
/** Calm, liquid enough curves only: the 1% size cap needs >= ~1 SOL real reserve. */
const MIN_RESERVE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 10n;
const MAX_RESERVE_LAMPORTS = LAMPORTS_PER_SOL * 4n;
/** Skip a coin's launch slots, where bundled launches are dumped. */
const MIN_AGE_SLOTS = 20;
/** A buy is rejected (nothing paid) if the price moved against it by more than this. */
const BUY_SLIPPAGE_BPS = 300;
/** A sell must go through. */
const SELL_SLIPPAGE_BPS = 10_000;
/** Positions open at once; the harness allows 5. */
const MAX_OPEN = 4;

type TripState = 'buying' | 'holding' | 'selling' | 'done' | 'abandoned';

/** Per-coin bookkeeping of the trip ledger. */
interface Trip {
  state: TripState;
  /** client_id of the order in flight on this coin, if any. */
  inflight: string | null;
}

const trips = new Map<Pubkey, Trip>();
let countedCoins = 0;

/** Fold the batch's fills into the trip ledger. */
function settleFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const trip = trips.get(f.mint);
    if (trip === undefined || trip.inflight !== f.client_id) continue;
    trip.inflight = null;
    if (f.side === 'buy') {
      trip.state = f.status === 'filled' ? 'holding' : 'abandoned';
    } else if (f.status === 'filled') {
      if (!state.positions.has(f.mint)) {
        trip.state = 'done';
        countedCoins += 1;
      } else {
        trip.state = 'holding';
      }
    } else {
      trip.state = 'holding';
    }
  }
}

/** A coin fit for a guardrail trip right now. */
function eligible(state: BotState, mint: Pubkey): boolean {
  if (trips.has(mint)) return false;
  const c = state.curves.get(mint);
  if (c === undefined || c.complete || c.created_slot === null) return false;
  if (state.slot - c.created_slot < MIN_AGE_SLOTS) return false;
  if (c.reserves_slot !== state.slot) return false;
  return c.real_quote_reserves >= MIN_RESERVE_LAMPORTS && c.real_quote_reserves <= MAX_RESERVE_LAMPORTS;
}

await runBot({
  onBatch(state, batch) {
    settleFills(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Exits first: every held trip coin is sold whole.
    for (const [mint, trip] of trips) {
      if (orders.length >= cap) break;
      if (trip.state !== 'holding' || trip.inflight !== null) continue;
      const held = state.positions.get(mint);
      if (held === undefined) {
        trip.state = 'done';
        countedCoins += 1;
        continue;
      }
      const client_id = state.clientId();
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id });
      trip.state = 'selling';
      trip.inflight = client_id;
    }

    // Entries: open trips until enough coins are counted or in progress.
    let active = 0;
    for (const t of trips.values()) if (t.state === 'buying' || t.state === 'holding' || t.state === 'selling') active += 1;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const e of batch.events) {
      if (orders.length >= cap || countedCoins + active >= TARGET_COINS || active >= MAX_OPEN) break;
      if (e.event !== 'TradeEvent' || !eligible(state, e.mint)) continue;
      if (state.maxBuyLamports(e.mint) < TRIP_BUY_LAMPORTS || free < TRIP_BUY_LAMPORTS + 2n * tx) continue;
      const client_id = state.clientId();
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: TRIP_BUY_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id });
      trips.set(e.mint, { state: 'buying', inflight: client_id });
      free -= TRIP_BUY_LAMPORTS + tx;
      active += 1;
    }
    return orders;
  },
});
