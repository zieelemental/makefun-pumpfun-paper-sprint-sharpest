// "First-Minute Scalp" — a selective, defensive paper-trading bot for
// pump.fun bonding curves.
//
// Idea, from backtesting the published dev window: chasing coins that have
// already pumped loses money after fees, and so does buying every new coin.
// The one pocket that paid was very early, still-calm launches: a coin in its
// first ~2 minutes, up no more than ~30% from its create price, with at
// least half a dozen trades from 3-6 distinct buyers and almost no sell
// volume yet. Those are bought once, small, with a tight slippage guard so
// the fill only happens if the price barely moved during the latency, and
// scalped out fast: take profit at +8%, a 2% trailing stop once up 3%, a
// hard stop at -30%, and a quick time exit if nothing happens within
// ~18 seconds. Everything else is left in cash.
//
// Sizing is deliberately small: at most 0.05 SOL per coin and never more
// than 90% of the harness per-order cap (1% of the coin's real SOL
// reserve), at most 5 coins at once, one attempt per coin, ever. The bot is
// deterministic: no randomness, no clock, no network, no environment reads —
// only the harness protocol on stdin/stdout via the vendored SDK.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (slots are the only clock; ~4.7 slots/sec in the dev data)
const MAX_AGE_SLOTS = 560; // only enter in roughly the first 2 minutes
const MAX_GAIN_FROM_CREATE = 0.3; // still early: <= +30% over create price
const MIN_TRADES = 6; // some real activity, not just the creator
const MIN_BUYERS = 3;
const MAX_BUYERS = 6; // crowded launches were worse, not better
const MAX_SELL_RATIO = 0.3; // sell volume <= 30% of buy volume so far
const MIN_REAL_RESERVE_LAMPORTS = 1_000_000_000n; // >= 1 SOL really in the curve
const TARGET_BUY_LAMPORTS = 50_000_000n; // 0.05 SOL per coin, hard ceiling
const MIN_BUY_LAMPORTS = 10_500_000n; // below this, fees eat the trade
const MAX_TOTAL_BUYS = 400; // safety brake, far above the expected pace
const BUY_SLIPPAGE_BPS = 50; // fill only if price barely moved in latency
const SELL_SLIPPAGE_BPS = 2_000; // exits must fill even in a fast drop

const TAKE_PROFIT = 0.08; // sell everything at +8%
const TRAIL_ARM = 0.03; // trailing stop arms once up +3%
const TRAIL_DROP = 0.02; // ...and exits 2% below the peak
const HARD_STOP = -0.3;
const STALL_SLOTS = 84; // ~18s with < +3% to show: leave
const STALL_MIN_RETURN = 0.03;
const MAX_HOLD_SLOTS = 560; // ~2 minutes, whatever happens

interface CoinStats {
  createdSlot: number;
  createPrice: number; // lamports per raw token, at creation
  lastPrice: number;
  realReserve: bigint;
  trades: number;
  buyers: Set<string>;
  buyVolume: bigint;
  sellVolume: bigint;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number; // best price / entry price seen while held
}

const coins = new Map<string, CoinStats>();
const attempted = new Set<string>();
const held = new Map<string, HeldInfo>();
let totalBuys = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number): CoinStats {
  let s = coins.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: slot,
      createPrice: 0,
      lastPrice: 0,
      realReserve: 0n,
      trades: 0,
      buyers: new Set<string>(),
      buyVolume: 0n,
      sellVolume: 0n,
    };
    coins.set(mint, s);
  }
  return s;
}

/** Fold this batch's events into per-coin stats, in chain order. */
function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const s = statsFor(e.mint, e.slot);
      s.createdSlot = e.slot;
      s.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      s.lastPrice = s.createPrice;
    } else if (e.event === 'TradeEvent') {
      const s = statsFor(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (s.createPrice === 0) s.createPrice = price;
      s.lastPrice = price;
      s.realReserve = BigInt(e.real_quote_reserves);
      s.trades += 1;
      const amount = BigInt(e.quote_amount);
      if (e.is_buy) {
        s.buyers.add(e.user);
        s.buyVolume += amount;
      } else {
        s.sellVolume += amount;
      }
    }
  }
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === side) out.add(p.order.mint);
  }
  return out;
}

/** Exit rules for everything currently held. Returns sell orders. */
function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');

  // Forget coins we no longer hold; remember when each holding first appeared.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: batch.slot, peakRatio: 1 });
  }

  for (const [mint, position] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const info = held.get(mint);
    if (info === undefined) continue;

    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const entryPrice = Number(position.cost_lamports) / Number(position.token_amount);
    if (price <= 0 || entryPrice <= 0) continue;
    const ratio = price / entryPrice;
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    const ret = ratio - 1;
    const holdSlots = batch.slot - info.entrySlot;

    const shouldExit =
      ret >= TAKE_PROFIT ||
      ret <= HARD_STOP ||
      (info.peakRatio - 1 >= TRAIL_ARM && price <= entryPrice * info.peakRatio * (1 - TRAIL_DROP)) ||
      (holdSlots >= STALL_SLOTS && ret < STALL_MIN_RETURN) ||
      holdSlots >= MAX_HOLD_SLOTS;

    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

/** Entry rules: at most one small buy per coin, only in the calm first minutes. */
function entryOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (totalBuys >= MAX_TOTAL_BUYS) return orders;

  const buying = pendingMints(state, 'buy');
  let committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  let freeCash = state.freeCashLamports();

  // Candidates are the coins that traded in this batch, in first-seen order,
  // so the choice is deterministic when several qualify at once.
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (committed >= maxPositions || totalBuys >= MAX_TOTAL_BUYS) break;
    if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
    seen.add(e.mint);
    const mint = e.mint;
    if (attempted.has(mint) || buying.has(mint) || state.positions.has(mint)) continue;

    const s = coins.get(mint);
    if (s === undefined || s.createPrice <= 0 || s.lastPrice <= 0) continue;
    if (batch.slot - s.createdSlot > MAX_AGE_SLOTS) continue;
    if (s.lastPrice / s.createPrice - 1 > MAX_GAIN_FROM_CREATE) continue;
    if (s.trades < MIN_TRADES) continue;
    if (s.buyers.size < MIN_BUYERS || s.buyers.size > MAX_BUYERS) continue;
    if (s.realReserve < MIN_REAL_RESERVE_LAMPORTS) continue;
    // Almost no selling yet: sell volume at most 30% of buy volume.
    if (s.sellVolume * 10n > s.buyVolume * 3n) continue;

    const cap = state.maxBuyLamports(mint);
    if (cap === 0n) continue;
    let size = TARGET_BUY_LAMPORTS;
    const capShare = (cap * 9n) / 10n;
    if (size > capShare) size = capShare;
    if (size < MIN_BUY_LAMPORTS) continue;
    if (size + state.txFeeLamports() > freeCash) continue;

    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
    attempted.add(mint);
    totalBuys += 1;
    committed += 1;
    freeCash -= size + state.txFeeLamports();
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const exits = exitOrders(state, batch);
    const entries = entryOrders(state, batch);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
