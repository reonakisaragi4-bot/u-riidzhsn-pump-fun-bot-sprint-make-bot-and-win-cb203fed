// TideRunner — a deterministic paper-trading bot for pump.fun-style bonding curves.
//
// Idea: most new curves bleed out, but a coin that is actively being bought up
// tends to keep running for a short while. TideRunner rides only that short
// surge and gets out fast, with hard exits on both sides:
//
//   * ENTRY — a coin qualifies only while it is demonstrably heating up:
//     at least 8 trades seen, at least 4 of the last 6 trades are buys,
//     at least 0.5 SOL of buy volume in the last 10 trades, price up at
//     least 15% over the last 8 trades, but no more than 60% above the
//     first price we ever saw (never chase a vertical top), and at least
//     2 SOL of real SOL reserve so the 1%-of-reserve size cap still lets
//     us put a real stake on. One round trip per coin, ever: breadth
//     across many coins matters more than doubling down on one.
//   * STAKE — 0.05 SOL per coin (capped by the harness size cap, floored
//     at 0.01 SOL so every round trip counts toward the guardrail).
//     At most 2 new buys per batch; at most 5 open positions (harness cap).
//   * EXITS — take profit at +40% over filled cost, stop loss at -10%,
//     a trailing exit once the position has been +20% (sell if it falls
//     8% from its peak mark), and a time stop: out after 2000 slots
//     (~10 minutes) no matter what. Exits sell the whole position.
//     Buys use 500 bps slippage, sells 1500 bps: an exit that never
//     executes is worse than an exit at a slightly worse price.
//
// Determinism: every decision comes from the replayed events, the slot
// number and integer (bigint) arithmetic. No clock, no environment, no
// unseeded randomness, so two runs produce byte-identical action logs.
//
// Fees honesty: a 0.05 SOL round trip pays ~1.25% of curve fees each way
// plus two 105,000-lamport transaction fees, roughly 3% all-in. The
// +40% / -10% exit pair needs a win rate above ~28% to break even, so
// the entry filters are deliberately strict about confirmed buying.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

/** SOL staked on each new coin. */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
/** Smallest buy that counts as a guardrail round trip (0.01 SOL). */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** A curve needs this much real SOL before we trust its size cap. */
const MIN_REAL_SOL_LAMPORTS = 2n * LAMPORTS_PER_SOL;
/** Trades a coin must have shown before it can qualify. */
const MIN_TRADES = 8;
/** Buys among the last 6 trades required for an entry. */
const MIN_RECENT_BUYS = 4;
/** Buy SOL volume (lamports) in the last 10 trades required for an entry. */
const MIN_BUY_VOLUME_LAMPORTS = 500_000_000n; // 0.5 SOL
/** Price rise (bps) over the last 8 trades required for an entry. */
const ENTRY_RISE_BPS = 1_500n; // +15%
/** Price rise (bps) over the first price seen above which we refuse to chase. */
const MAX_CHASE_BPS = 6_000n; // +60%
/** Take profit: mark vs filled cost, in bps. */
const TAKE_PROFIT_BPS = 4_000n; // +40%
/** Stop loss: mark vs filled cost, in bps. */
const STOP_LOSS_BPS = -1_000n; // -10%
/** Trailing exit arms once the peak mark reaches this gain over cost. */
const TRAIL_ARM_BPS = 2_000n; // +20%
/** Trailing exit fires when the mark falls this far below the peak. */
const TRAIL_DROP_BPS = 800n; // -8%
/** Maximum hold, in slots, before the time stop sells. */
const MAX_HOLD_SLOTS = 2_000;
/** New buys allowed per batch (pacing: spread entries across the window). */
const MAX_BUYS_PER_BATCH = 2;
/** Slippage allowed on buys / sells, in bps. */
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1_500;
/** Trades kept per coin for the entry tape. */
const TAPE_LEN = 12;
/** Trades kept per coin for the volume / buy-count window. */
const WINDOW_LEN = 10;

// ---------------------------------------------------------------- price math (bigint only)

/** A price as a ratio: virtual quote reserves over virtual token reserves. */
interface Ratio {
  q: bigint;
  t: bigint;
}

/**
 * Gain of `to` over `from` in basis points, truncated toward zero.
 * (to.q / to.t - from.q / from.t) / (from.q / from.t) * 10000
 */
function gainBps(from: Ratio, to: Ratio): bigint {
  if (from.q <= 0n || from.t <= 0n || to.t <= 0n) return 0n;
  const num = (to.q * from.t - from.q * to.t) * 10_000n;
  const den = from.q * to.t;
  return num / den;
}

/** Mark value (lamports) of `tokens` at the curve's current reserves. */
function markValue(tokens: bigint, q: bigint, t: bigint): bigint {
  if (t <= 0n || tokens <= 0n) return 0n;
  return (tokens * q) / t;
}

// ---------------------------------------------------------------- per-coin tape

interface TapeTrade {
  price: Ratio;
  isBuy: boolean;
  sol: bigint;
}

interface CoinTape {
  /** Last TAPE_LEN trade prices, oldest first. */
  prices: Ratio[];
  /** Last WINDOW_LEN trades, oldest first. */
  recent: TapeTrade[];
  /** First price ever seen on this coin. */
  firstPrice: Ratio | null;
  /** Trades seen on this coin. */
  trades: number;
}

function newTape(): CoinTape {
  return { prices: [], recent: [], firstPrice: null, trades: 0 };
}

// ---------------------------------------------------------------- per-position exit state

interface OpenTrade {
  /** Slot the buy fill landed. */
  entrySlot: number;
  /** SOL spent on the tokens still held (fees included). */
  cost: bigint;
  /** Best mark value seen since entry. */
  peakMark: bigint;
}

const tapes = new Map<string, CoinTape>();
/** Coins we have ever bought (one round trip per coin). */
const traded = new Set<string>();
/** Exit state for positions currently open, by mint. */
const open = new Map<string, OpenTrade>();

// ---------------------------------------------------------------- entry test

function qualifies(mint: string, state: BotState): boolean {
  const tape = tapes.get(mint);
  if (tape === undefined || tape.firstPrice === null) return false;
  if (tape.trades < MIN_TRADES) return false;
  if (tape.prices.length < MIN_TRADES) return false;
  if (traded.has(mint)) return false;
  if (state.positions.has(mint)) return false;

  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) return false;

  // Momentum: price now vs 8 trades ago, and vs the first price seen.
  const now = tape.prices[tape.prices.length - 1];
  const eightAgo = tape.prices[tape.prices.length - MIN_TRADES];
  if (gainBps(eightAgo, now) < ENTRY_RISE_BPS) return false;
  if (gainBps(tape.firstPrice, now) > MAX_CHASE_BPS) return false;

  // Flow: recent trades must be dominated by real buying.
  const window = tape.recent;
  let buys = 0;
  let buyVolume = 0n;
  const lastSix = window.slice(-6);
  for (const t of lastSix) if (t.isBuy) buys += 1;
  for (const t of window) if (t.isBuy) buyVolume += t.sol;
  if (buys < MIN_RECENT_BUYS) return false;
  if (buyVolume < MIN_BUY_VOLUME_LAMPORTS) return false;

  // Size: the harness cap must still admit a guardrail-sized stake.
  if (state.maxBuyLamports(mint) < MIN_BUY_LAMPORTS) return false;
  return true;
}

// ---------------------------------------------------------------- exits

function exitOrders(state: BotState): SellInput[] {
  const orders: SellInput[] = [];
  const tx = state.txFeeLamports();
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const trade = open.get(mint);
    if (curve === undefined || trade === undefined) continue;
    if (curve.virtual_token_reserves <= 0n) continue;

    const mark = markValue(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (mark > trade.peakMark) trade.peakMark = mark;
    // A position whose mark cannot even cover its exit transaction fee is
    // left to the harness flatten; selling would only burn the fee.
    if (mark <= tx) continue;

    const gain = ((mark - trade.cost) * 10_000n) / trade.cost;
    const heldSlots = state.slot - trade.entrySlot;
    let reason = '';
    if (gain >= TAKE_PROFIT_BPS) reason = 'take-profit';
    else if (gain <= STOP_LOSS_BPS) reason = 'stop-loss';
    else if (trade.peakMark >= (trade.cost * (10_000n + TRAIL_ARM_BPS)) / 10_000n &&
      mark <= (trade.peakMark * (10_000n - TRAIL_DROP_BPS)) / 10_000n) reason = 'trailing';
    else if (heldSlots >= MAX_HOLD_SLOTS) reason = 'time-stop';
    if (reason === '') continue;

    console.error(`exit ${mint.slice(0, 8)} ${reason} gain_bps=${gain} held=${heldSlots}`);
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// ---------------------------------------------------------------- main loop

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // Fold fills first: record entries, drop state for closed positions.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        traded.add(fill.mint);
        open.set(fill.mint, {
          entrySlot: batch.slot,
          cost: BigInt(fill.quote_lamports),
          peakMark: 0n,
        });
      } else {
        open.delete(fill.mint);
      }
    }
    // Positions the harness closed itself (complete / flatten / writeoff)
    // arrive as fills too, but sweep anyway so stale state never lingers.
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint)) open.delete(mint);
    }

    // Fold this batch's trades into each coin's tape.
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        tapes.delete(e.mint);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let tape = tapes.get(e.mint);
      if (tape === undefined) {
        tape = newTape();
        tapes.set(e.mint, tape);
      }
      const price: Ratio = {
        q: BigInt(e.virtual_quote_reserves),
        t: BigInt(e.virtual_token_reserves),
      };
      if (tape.firstPrice === null) tape.firstPrice = price;
      tape.prices.push(price);
      if (tape.prices.length > TAPE_LEN) tape.prices.shift();
      tape.recent.push({ price, isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
      if (tape.recent.length > WINDOW_LEN) tape.recent.shift();
      tape.trades += 1;
    }

    const orders: OrderInput[] = [];
    // Exits first: freeing a slot matters more than opening a new one.
    orders.push(...exitOrders(state));

    // Entries: scan this batch's events in chain order, freshest first
    // is wrong — chain order is the order the market saw them, so keep it.
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let buys = 0;
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (buys >= MAX_BUYS_PER_BATCH || slots <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      if (seenThisBatch.has(e.mint)) continue;
      seenThisBatch.add(e.mint);
      if (!qualifies(e.mint, state)) continue;
      const cap = state.maxBuyLamports(e.mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      free -= amount + tx;
      slots -= 1;
      buys += 1;
    }
    return orders;
  },
});
