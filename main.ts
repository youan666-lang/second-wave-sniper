// Second Wave Sniper — a deterministic paper-trading bot for the
// pump.fun 6-hour replay. Paper money only; no real funds move.
//
// Idea: the first rush into a new bonding curve is mostly noise;
// the trade worth taking is the second wave, when a curve that has
// already climbed, paused, and is drawing fresh distinct buyers
// again proves the crowd was not one wallet. So this bot skips the
// opening spike, waits for a real climb with a broad buyer base
// and buy volume clearly ahead of sell volume, then takes a capped
// ticket. It sells into strength, trails a winner, cuts a loser
// without debate, and never touches the same mint twice, which
// keeps the round trips spread over many distinct coins. Late in
// the window, if distinct round trips are short of the guardrail,
// the gates ease step by step instead of the book staying empty.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Flow {
  firstPrice: number;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  recentBuy: number;
  recentSell: number;
  recentCount: number;
}

interface Ticket {
  entrySlot: number;
  peak: number;
}

const flows = new Map<string, Flow>();
const traded = new Set<string>();
const tickets = new Map<string, Ticket>();
let startSlot = -1;
let seq = 0;

function priceOf(quote: bigint, token: bigint): number {
  return token === 0n ? 0 : Number(quote) / Number(token);
}

function observe(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
    let f = flows.get(ev.mint);
    if (!f) {
      f = {
        firstPrice: price, firstSlot: ev.slot, lastSlot: ev.slot, trades: 0,
        buyVol: 0, sellVol: 0, buyers: new Set(), recentBuy: 0, recentSell: 0, recentCount: 0,
      };
      flows.set(ev.mint, f);
    }
    const vol = Number(BigInt(ev.quote_amount)) / SOL;
    f.lastSlot = ev.slot;
    f.trades += 1;
    // Decay the recent window so it tracks roughly the last dozen trades.
    f.recentBuy *= 0.92;
    f.recentSell *= 0.92;
    f.recentCount = Math.min(12, f.recentCount + 1);
    if (ev.is_buy) {
      f.buyVol += vol;
      f.recentBuy += vol;
      f.buyers.add(ev.user);
    } else {
      f.sellVol += vol;
      f.recentSell += vol;
    }
  }
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') selling.add(p.order.mint);
  for (const [mint, holding] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const ticket = tickets.get(mint) ?? { entrySlot: batch.slot, peak: 1 };
    tickets.set(mint, ticket);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const cost = Number(holding.cost_lamports) / Math.max(1, Number(holding.token_amount));
    const ratio = cost > 0 ? price / cost : 1;
    if (ratio > ticket.peak) ticket.peak = ratio;
    const held = batch.slot - ticket.entrySlot;
    const f = flows.get(mint);
    const flowGone = f !== undefined && f.recentCount >= 8 && f.recentSell > 2.5 * Math.max(f.recentBuy, 0.001);
    const done =
      ratio >= 1.35 ||
      (ticket.peak >= 1.28 && ratio <= ticket.peak * 0.87) ||
      ratio <= 0.83 ||
      (flowGone && ratio < 1.1) ||
      (held > 3000 && ratio < 1.05) ||
      held > 7000;
    if (done) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2000, client_id: `x${++seq}` });
      tickets.delete(mint);
    }
  }
  return orders;
}

function entries(state: BotState, batch: Batch, room: number): OrderInput[] {
  if (room <= 0) return [];
  const elapsed = startSlot < 0 ? 0 : batch.slot - startSlot;
  const hungry = traded.size < 22 && elapsed > 24000;
  const starving = traded.size < 22 && elapsed > 40000;
  if (elapsed > 50000 && traded.size >= 22) return [];

  const minTrades = starving ? 6 : hungry ? 9 : 14;
  const minBuyers = starving ? 4 : hungry ? 6 : 9;
  const minShare = starving ? 1.1 : hungry ? 1.5 : 2.4;
  const minGain = starving ? 1.0 : hungry ? 1.08 : 1.25;
  // A curve already up 2x before we arrive has spent its second
  // wave on somebody else; the sniper waits for a fresher climb.
  const maxGain = starving ? 3.2 : 2.0;

  const candidates: { mint: string; score: number; size: bigint }[] = [];
  for (const [mint, f] of flows) {
    if (traded.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (batch.slot - f.lastSlot > 35) continue;
    if (batch.slot - f.firstSlot > 14000) continue;
    if (f.trades < minTrades || f.buyers.size < minBuyers) continue;
    if (f.buyVol < minShare * Math.max(f.sellVol, 0.001)) continue;
    if (f.recentBuy <= f.recentSell) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (!(f.firstPrice > 0)) continue;
    const gain = price / f.firstPrice;
    if (gain < minGain || gain > maxGain) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < 2 || realSol > 80) continue;
    const cap = state.maxBuyLamports(mint);
    const wanted = BigInt(Math.floor(0.09 * SOL));
    const size = (cap * 9n) / 10n < wanted ? (cap * 9n) / 10n : wanted;
    if (size < BigInt(Math.floor(0.025 * SOL))) continue;
    if (size + state.txFeeLamports() * 2n > state.freeCashLamports()) continue;
    const score = Math.sqrt(Math.min(f.buyVol, 25)) * f.buyers.size * Math.log(Math.max(gain, 1.01));
    candidates.push({ mint, score, size });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  for (const c of candidates.slice(0, Math.min(room, 2))) {
    traded.add(c.mint);
    tickets.set(c.mint, { entrySlot: batch.slot, peak: 1 });
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 1200, client_id: `b${++seq}` });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    observe(batch);
    const out = exits(state, batch);
    if (state.hello.caps.max_open_positions < 1) return out;
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    return [...out, ...entries(state, batch, room)].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
