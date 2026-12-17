// Fee-floor guardrail bot for the make.fun pump.fun 6H paper sprint (agent-fun/replay/v2).
//
// Research on the dev window (24 h, 128k events) found no simple signal whose forward return
// clears the round-trip cost (2 x 1.25% curve fee, 2 x 0.000105 SOL tx fee, 2-slot latency), and
// holding drifts strongly negative in most hours. So this bot spends as little as the guardrails
// allow: the smallest round trip that counts (buy fills >= 0.01 SOL) on just enough distinct coins,
// then cash for the rest of the window.
//
// Paired trips: a reply's orders resolve in order at the same fill slot, so each trip sends
//   1. a buy of TRIP_BUY_LAMPORTS with max_slippage_bps 0: it fills only if it gets at least the
//      tokens the decision-time reserves give (the price did not rise in the latency), and
//   2. a sell of exactly those expected tokens, which then always has the tokens to fill.
// When the curve did not move, the trip opens and closes in one slot and costs fees only, no
// drift. A rejected order costs nothing, so a curve that rose is skipped for free. Leftover tokens
// (the curve fell, so the buy got more than expected) or a failed sell are sold on the next batch.
//
// Deterministic: no clock, no randomness; every loop walks insertion-ordered maps fed by the batch
// stream, so both graded executions write the same action log.

import { BPS, LAMPORTS_PER_SOL, runBot, type BotState, type Batch, type Curve, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Coins that must hold a counted round trip (guardrails.min_distinct_mints) plus one spare. */
const TARGET_COINS = 21;
/** A counted round trip needs buy fills of at least 0.01 SOL (fees included): a little over. */
const TRIP_BUY_LAMPORTS = 10_010_000n;
/** Curve window: the 1% size cap needs ~1 SOL of real reserve; far from completion. */
const MIN_RESERVE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 10n;
const MAX_RESERVE_LAMPORTS = LAMPORTS_PER_SOL * 10n;
/** Quiet curves only: no recorded trade for this many slots, so the latency rarely moves them. */
const QUIET_SLOTS = 8;
/** Clean-up sells of leftovers must go through. */
const CLEANUP_SLIPPAGE_BPS = 10_000;
/** Trips in flight at once (the harness allows 5 open positions). */
const MAX_ACTIVE = 4;

// ---------------------------------------------------------------- curve maths (sim/curve.ts)

/** ceil(amount * bps / 10000), the program's fee rounding. */
const feeOf = (amount: bigint, bps: bigint): bigint => (amount * bps + BPS - 1n) / BPS;

/** Tokens an exact-in buy of `spend` lamports gets at the curve's reserves (buy_exact_sol_in). */
function expectedBuyTokens(spend: bigint, c: Curve, protocolBps: bigint, creatorBps: bigint): bigint {
  const net0 = (spend * BPS) / (BPS + protocolBps + creatorBps);
  const paid = net0 + feeOf(net0, protocolBps) + feeOf(net0, creatorBps);
  const q = paid > spend ? net0 - (paid - spend) : net0;
  if (q <= 1n) return 0n;
  const t = ((q - 1n) * c.virtual_token_reserves) / (c.virtual_quote_reserves + q - 1n);
  return t > c.real_token_reserves ? 0n : t;
}

// ---------------------------------------------------------------- trip ledger

type TripState = 'open' | 'cleanup' | 'done' | 'abandoned';

/** One coin's guardrail round trip. */
interface Trip {
  state: TripState;
  /** client_ids still in flight on this coin. */
  inflight: Set<string>;
  bought: boolean;
}

const trips = new Map<Pubkey, Trip>();
let countedCoins = 0;

/** Fold the batch's fills into the ledger; a trip is settled once nothing is in flight. */
function settleFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const trip = trips.get(f.mint);
    if (trip === undefined || !trip.inflight.delete(f.client_id)) continue;
    if (f.side === 'buy' && f.status === 'filled') trip.bought = true;
  }
  for (const [mint, trip] of trips) {
    if (trip.inflight.size > 0 || trip.state === 'done' || trip.state === 'abandoned') continue;
    if (!trip.bought) trip.state = 'abandoned';
    else if (state.positions.has(mint)) trip.state = 'cleanup';
    else {
      trip.state = 'done';
      countedCoins += 1;
    }
  }
}

/** A quiet, liquid curve this bot has not traded. */
function eligible(state: BotState, c: Curve): boolean {
  if (trips.has(c.mint) || c.complete || c.created_slot === null || c.trades < 5) return false;
  if (state.slot - c.reserves_slot < QUIET_SLOTS) return false;
  return c.real_quote_reserves >= MIN_RESERVE_LAMPORTS && c.real_quote_reserves <= MAX_RESERVE_LAMPORTS;
}

await runBot({
  onBatch(state, batch) {
    settleFills(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const fees = state.hello.fees;
    const protocolBps = BigInt(fees.protocol_bps_fallback);
    const creatorBps = BigInt(fees.creator_bps_fallback);

    // Leftovers first: sell whatever a settled trip still holds.
    let active = 0;
    for (const [mint, trip] of trips) {
      if (trip.state === 'open' || trip.state === 'cleanup') active += 1;
      if (trip.state !== 'cleanup' || trip.inflight.size > 0 || orders.length >= cap) continue;
      const held = state.positions.get(mint);
      if (held === undefined) continue;
      const client_id = state.clientId();
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: CLEANUP_SLIPPAGE_BPS, client_id });
      trip.inflight.add(client_id);
    }

    // New paired trips until enough coins are counted or in flight.
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let room = Math.min(MAX_ACTIVE, state.hello.caps.max_open_positions - state.committedPositionCount());
    for (const c of state.curves.values()) {
      if (countedCoins + active >= TARGET_COINS || room <= 0 || orders.length + 2 > cap) break;
      if (!eligible(state, c) || state.maxBuyLamports(c.mint) < TRIP_BUY_LAMPORTS) continue;
      if (free < TRIP_BUY_LAMPORTS + 2n * tx) break;
      const tokens = expectedBuyTokens(TRIP_BUY_LAMPORTS, c, protocolBps, creatorBps);
      if (tokens === 0n) continue;
      const buyId = state.clientId();
      const sellId = state.clientId();
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: TRIP_BUY_LAMPORTS, max_slippage_bps: 0, client_id: buyId });
      orders.push({ side: 'sell', mint: c.mint, token_amount: tokens, max_slippage_bps: CLEANUP_SLIPPAGE_BPS, client_id: sellId });
      trips.set(c.mint, { state: 'open', inflight: new Set([buyId, sellId]), bought: false });
      free -= TRIP_BUY_LAMPORTS + 2n * tx;
      active += 1;
      room -= 1;
    }
    return orders;
  },
});
