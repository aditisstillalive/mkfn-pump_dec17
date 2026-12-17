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
// (the curve fell, so the buy got more than expected) or a failed sell are sold on the next batch,
// unless they are worth less than a tx fee (see settleFills).
//
// Safeguards for a thinner window: the paired sell is sized for whichever fee schedule the buy can
// land on (pairedSellTokens), an abandoned coin is retried after a cooldown, and if fewer than
// TARGET_COINS are counted 2 h in, the quiet filter loosens (behindSchedule).
//
// Dev window: -0.0097 SOL, which is the fee floor of 21 trips; -0.01 SOL on all 20 of the kit's
// rebuilt copies of the window. The entry is built to qualify as cheaply as any window allows, not
// to bet on one.
//
// Deterministic: no clock, no randomness; every loop walks insertion-ordered maps fed by the batch
// stream, so both graded executions write the same action log.

import { BPS, LAMPORTS_PER_SOL, runBot, type BotState, type Batch, type Curve, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Coins that must hold a counted round trip (guardrails.min_distinct_mints) plus one spare. */
const TARGET_COINS = 21;
/**
 * A counted round trip needs buy fills of at least 0.01 SOL, fees included. An exact-in fill pays
 * the spend less at most a few lamports of fee rounding, so 100 lamports over is enough.
 */
const TRIP_BUY_LAMPORTS = 10_000_100n;
/** Curve window: the 1% size cap needs ~1 SOL of real reserve; far from completion. */
const MIN_RESERVE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 10n;
const MAX_RESERVE_LAMPORTS = LAMPORTS_PER_SOL * 10n;
/** Quiet curves only: no recorded trade for this many slots, so the latency rarely moves them. */
const QUIET_SLOTS = 30;
/** Clean-up sells of leftovers must go through. */
const CLEANUP_SLIPPAGE_BPS = 10_000;
/** Trips in flight at once (the harness allows 5 open positions). */
const MAX_ACTIVE = 3;
/** Coins whose sub-tx-fee leftovers are kept to the end instead of sold (each holds a slot). */
const MAX_DUST_COINS = 2;
/** An abandoned coin (both orders rejected or failed) may be tried again after this many slots. */
const RETRY_COOLDOWN_SLOTS = 300;
const MAX_ATTEMPTS = 3;
/** Fallback if the window is short of quiet curves: after 2 h of block time, loosen the filter. */
const RELAX_AFTER_SEC = 7200;
const RELAXED_QUIET_SLOTS = 3;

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
  /** At least one of its sells filled. */
  sold: boolean;
  /** A sell was rejected zero_amount: what is left cannot be sold and waits for the end-of-data close. */
  unsellable: boolean;
  /** Slot it settled at, and how many times the coin was tried (an abandoned coin is retried). */
  settledSlot: number;
  attempts: number;
}

const trips = new Map<Pubkey, Trip>();
let countedCoins = 0;

/**
 * Each coin's latest recorded fee bps (TradeEvent fee_basis_points, creator_fee_basis_points). A fill
 * uses the bps of the trade it lands on, else hello's fallbacks; the paired sell is sized for both.
 */
const feeBps = new Map<Pubkey, { protocol: bigint; creator: bigint }>();

/** Coins left holding dust worth less than a tx fee; the replay's end-of-data close settles them. */
let dustCoins = 0;

/** What selling `tokens` now would pay, curve fees deducted (sim/curve.ts quoteSell). */
function sellProceeds(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined) return 0n;
  const fees = state.hello.fees;
  const q = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  return q - feeOf(q, BigInt(fees.protocol_bps_fallback)) - feeOf(q, BigInt(fees.creator_bps_fallback));
}

/**
 * Fold the batch's fills into the ledger; a trip is settled once nothing is in flight. A leftover
 * worth less than one tx fee is kept as dust: selling it would cost more than it returns, and the
 * replay's close at the end of data (a write-off when it cannot cover its tx fee) still closes the
 * round trip, so the coin counts. Dust holds a position slot, so only MAX_DUST_COINS are kept.
 */
function settleFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const trip = trips.get(f.mint);
    if (trip === undefined || !trip.inflight.delete(f.client_id)) continue;
    if (f.status === 'filled') {
      if (f.side === 'buy') trip.bought = true;
      else trip.sold = true;
    } else if (f.side === 'sell' && f.reason === 'zero_amount') {
      trip.unsellable = true;
    }
  }
  for (const [mint, trip] of trips) {
    if (trip.inflight.size > 0 || trip.state === 'done' || trip.state === 'abandoned') continue;
    if (!trip.bought) {
      trip.state = 'abandoned';
      trip.settledSlot = state.slot;
      continue;
    }
    const held = state.positions.get(mint);
    // Dust only after a sell of ours filled: the leftover of a trip the paired sell closed.
    const dust =
      held !== undefined && trip.sold && dustCoins < MAX_DUST_COINS && sellProceeds(state, mint, held.token_amount) <= state.txFeeLamports();
    if (held !== undefined && !dust && !trip.unsellable) {
      trip.state = 'cleanup';
      continue;
    }
    if (held !== undefined) dustCoins += 1;
    trip.state = 'done';
    trip.settledSlot = state.slot;
    countedCoins += 1;
  }
}

/** Seconds of block time since the first batch that carried one. */
let firstBlockTime: number | null = null;
let elapsedSec = 0;
function trackClock(batch: Batch): void {
  for (const e of batch.events) {
    if (e.block_time === null) continue;
    if (firstBlockTime === null) firstBlockTime = e.block_time;
    elapsedSec = e.block_time - firstBlockTime;
    return;
  }
}

/** Record each coin's latest fee bps from the batch's trades. */
function trackFees(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    feeBps.set(e.mint, { protocol: BigInt(e.fee_basis_points), creator: BigInt(e.creator_fee_basis_points) });
  }
}

/**
 * Behind schedule (fewer than TARGET_COINS counted RELAX_AFTER_SEC into the window), the filter
 * loosens: curves need only RELAXED_QUIET_SLOTS of quiet and may predate the window.
 */
const behindSchedule = (): boolean => countedCoins < TARGET_COINS && elapsedSec >= RELAX_AFTER_SEC;

/** A quiet, liquid curve this bot has not traded, or an abandoned one whose cooldown has passed. */
function eligible(state: BotState, c: Curve): boolean {
  const prior = trips.get(c.mint);
  if (prior !== undefined) {
    if (prior.state !== 'abandoned' || prior.attempts >= MAX_ATTEMPTS) return false;
    if (state.slot - prior.settledSlot < RETRY_COOLDOWN_SLOTS) return false;
  }
  const relaxed = behindSchedule();
  if (c.complete || c.trades < 5 || (c.created_slot === null && !relaxed)) return false;
  if (state.slot - c.reserves_slot < (relaxed ? RELAXED_QUIET_SLOTS : QUIET_SLOTS)) return false;
  return c.real_quote_reserves >= MIN_RESERVE_LAMPORTS && c.real_quote_reserves <= MAX_RESERVE_LAMPORTS;
}

/** Tokens for the paired sell: what the buy gets under either fee schedule it may land on, the fewer. */
function pairedSellTokens(state: BotState, c: Curve): bigint {
  const fees = state.hello.fees;
  let tokens = expectedBuyTokens(TRIP_BUY_LAMPORTS, c, BigInt(fees.protocol_bps_fallback), BigInt(fees.creator_bps_fallback));
  const last = feeBps.get(c.mint);
  if (last !== undefined && last.protocol > 0n) {
    const atLast = expectedBuyTokens(TRIP_BUY_LAMPORTS, c, last.protocol, last.creator);
    if (atLast < tokens) tokens = atLast;
  }
  return tokens;
}

await runBot({
  onBatch(state, batch) {
    trackClock(batch);
    trackFees(batch);
    settleFills(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // Leftovers first: sell whatever a settled trip still holds (its tx fee reserved from cash).
    let active = 0;
    for (const [mint, trip] of trips) {
      if (trip.state === 'open' || trip.state === 'cleanup') active += 1;
      if (trip.state !== 'cleanup' || trip.inflight.size > 0 || orders.length >= cap) continue;
      const held = state.positions.get(mint);
      if (held === undefined) continue;
      const client_id = state.clientId();
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: CLEANUP_SLIPPAGE_BPS, client_id });
      trip.inflight.add(client_id);
      free -= tx;
    }

    // New paired trips until enough coins are counted or in flight. MAX_ACTIVE bounds every trip
    // in flight (open or cleaning up); the position cap counts held dust and pending buys too.
    let room = Math.min(MAX_ACTIVE - active, state.hello.caps.max_open_positions - state.committedPositionCount());
    for (const c of state.curves.values()) {
      if (countedCoins + active >= TARGET_COINS || room <= 0 || orders.length + 2 > cap) break;
      if (!eligible(state, c) || state.maxBuyLamports(c.mint) < TRIP_BUY_LAMPORTS) continue;
      if (free < TRIP_BUY_LAMPORTS + 2n * tx) break;
      const tokens = pairedSellTokens(state, c);
      if (tokens === 0n) continue;
      const buyId = state.clientId();
      const sellId = state.clientId();
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: TRIP_BUY_LAMPORTS, max_slippage_bps: 0, client_id: buyId });
      orders.push({ side: 'sell', mint: c.mint, token_amount: tokens, max_slippage_bps: CLEANUP_SLIPPAGE_BPS, client_id: sellId });
      const attempts = (trips.get(c.mint)?.attempts ?? 0) + 1;
      trips.set(c.mint, { state: 'open', inflight: new Set([buyId, sellId]), bought: false, sold: false, unsellable: false, settledSlot: -1, attempts });
      free -= TRIP_BUY_LAMPORTS + 2n * tx;
      active += 1;
      room -= 1;
    }
    return orders;
  },
});
