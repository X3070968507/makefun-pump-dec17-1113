// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Idea: most new bonding curves die immediately; a minority attract a burst of
// many distinct buyers that pushes real reserves up quickly. This bot only
// buys into that kind of broad, still-young buy flow (never a single whale,
// never after a vertical chase). Orders fill two slots after the decision,
// and by then a hot coin has usually run far above the decision price, so
// buys carry zero slippage tolerance: a fill only happens when the price
// paused or dipped during the latency window, which local replay showed is
// the difference between a losing and a winning entry set. It sizes at the
// harness cap so tx fees stay a
// small fraction, and exits on a trailing give-back, a hard stop, a flow
// reversal, inactivity, or a timeout. A small paced "coverage" sleeve with
// relaxed thresholds guarantees the >=20 round-trip guardrail even in a
// quiet window. Fully deterministic: no clock, no randomness, no network;
// every iteration order is insertion order or an explicit sort.

import { runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

export interface Config {
  // entry signal
  minRealSol: number; // real quote reserves needed before a signal buy
  maxRealSol: number; // too late / near graduation above this
  maxAgeSlots: number; // only young coins for signal buys
  flowWindowSlots: number; // recent-flow lookback
  minFlowTrades: number;
  minFlowBuyers: number;
  minBuyShare: number; // buy volume / total volume in window
  minFlowSol: number; // buy volume in window (SOL)
  minMomentum: number; // price change over window, fraction
  maxMomentum: number; // do not chase beyond this
  maxWhaleShare: number; // largest single buy / window buy volume
  stakeCapSol: number; // max stake per signal buy
  // exits
  takeProfit: number; // estimated net PnL fraction to start trailing
  trailGiveback: number; // give back this fraction from peak PnL, then sell
  hardTakeProfit: number; // sell immediately at/above this net PnL
  stopLoss: number; // sell at/below this net PnL (negative)
  timeoutSlots: number;
  inactiveSlots: number;
  // coverage sleeve
  coverageTarget: number; // distinct round trips to secure
  coverageStakeSol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxAttemptsPerMint: number; // retries after a slippage-rejected/failed buy
  retryCooldownSlots: number;
}

export const CONFIG: Config = {
  minRealSol: 4,
  maxRealSol: 60,
  maxAgeSlots: 6000,
  flowWindowSlots: 400,
  minFlowTrades: 8,
  minFlowBuyers: 5,
  minBuyShare: 0.8,
  minFlowSol: 0.8,
  minMomentum: 0.03,
  maxMomentum: 0.45,
  maxWhaleShare: 0.55,
  stakeCapSol: 0.3,
  takeProfit: 0.1,
  trailGiveback: 0.07,
  hardTakeProfit: 0.45,
  stopLoss: -0.2,
  timeoutSlots: 2500,
  inactiveSlots: 300,
  coverageTarget: 26,
  coverageStakeSol: 0.02,
  buySlippageBps: 0,
  sellSlippageBps: 10_000,
  maxAttemptsPerMint: 2,
  retryCooldownSlots: 40,
};

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, scaled
}

interface MintInfo {
  createdSlot: number | null;
  creator: string | null;
  trades: TradeRec[]; // recent only, pruned
  lastTradeSlot: number;
  creatorSold: boolean;
  attempts: number;
  retryAfterSlot: number;
}

interface HeldInfo {
  entrySlot: number;
  peakPnl: number;
  coverage: boolean;
  sellSentSlot: number; // last slot we sent a sell (avoid duplicates while pending/failed)
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createBot(overrides: Partial<Config> = {}): Bot {
  const cfg: Config = { ...CONFIG, ...overrides };
  const infos = new Map<string, MintInfo>();
  const held = new Map<string, HeldInfo>();
  const completedTrips = new Set<string>();
  let firstSlot = -1;
  let buysSent = 0;

  const infoFor = (mint: string): MintInfo => {
    let info = infos.get(mint);
    if (!info) {
      info = { createdSlot: null, creator: null, trades: [], lastTradeSlot: -1, creatorSold: false, attempts: 0, retryAfterSlot: -1 };
      infos.set(mint, info);
    }
    return info;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const elapsed = slot - firstSlot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      // ---- ingest events into per-mint flow history ----
      for (const e of batch.events) {
        const info = infoFor(e.mint);
        if (e.event === 'CreateEvent') {
          info.createdSlot = e.slot;
          info.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.quote_amount)) / 1e9;
          info.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          info.lastTradeSlot = e.slot;
          if (!e.is_buy && info.creator !== null && e.user === info.creator) info.creatorSold = true;
          // prune old flow records
          const cutoff = slot - cfg.flowWindowSlots * 4;
          while (info.trades.length > 0 && info.trades[0]!.slot < cutoff) info.trades.shift();
          if (info.trades.length > 400) info.trades.splice(0, info.trades.length - 400);
        }
      }

      // ---- track fills: entries, completed round trips ----
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          // A zero-slippage buy that was rejected (price ran during latency)
          // or a failed tx costs nothing but the attempt; let the coin
          // re-qualify after a cooldown instead of dropping it for good.
          if (f.side === 'buy' && !state.positions.has(f.mint)) {
            const info = infos.get(f.mint);
            if (info && info.attempts < cfg.maxAttemptsPerMint) {
              info.retryAfterSlot = slot + cfg.retryCooldownSlots;
            }
          }
          continue;
        }
        if (f.side === 'buy') {
          if (!held.has(f.mint)) {
            held.set(f.mint, { entrySlot: f.slot, peakPnl: -Infinity, coverage: false, sellSentSlot: -1 });
          }
        } else if (!f.client_id.startsWith('_')) {
          // our sell filled; if position is gone the trip is complete
          if (!state.positions.has(f.mint)) {
            completedTrips.add(f.mint);
            held.delete(f.mint);
          }
        } else {
          if (!state.positions.has(f.mint)) {
            completedTrips.add(f.mint);
            held.delete(f.mint);
          }
        }
      }
      // drop held records for positions that vanished (complete/flatten)
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          const pendingBuy = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
          if (!pendingBuy) held.delete(mint);
        }
      }

      const pendingSellMints = new Set<string>();
      const pendingBuyMints = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
        else pendingBuyMints.add(p.order.mint);
      }

      // ---- exits ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const h = held.get(mint) ?? { entrySlot: slot, peakPnl: -Infinity, coverage: false, sellSentSlot: -1 };
        held.set(mint, h);
        // estimated net proceeds of selling everything now (curve math, 1.25% fees, tx fee)
        const tokens = pos.token_amount;
        const rawOut = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
        const proceeds = rawOut - (rawOut * 125n) / 10_000n - txFee;
        const cost = pos.cost_lamports + txFee;
        const pnl = cost > 0n ? Number(proceeds - cost) / Number(cost) : 0;
        if (pnl > h.peakPnl) h.peakPnl = pnl;
        const info = infos.get(mint);
        const age = slot - h.entrySlot;
        const inactive = info !== undefined && info.lastTradeSlot > 0 && slot - info.lastTradeSlot > cfg.inactiveSlots;
        // recent flow reversal: sells dominate the last window
        let reversal = false;
        if (info) {
          let b = 0;
          let s = 0;
          for (const t of info.trades) {
            if (t.slot < slot - cfg.flowWindowSlots) continue;
            if (t.buy) b += t.sol;
            else s += t.sol;
          }
          reversal = s > 0.3 && s > b * 1.6;
        }
        const trailing = h.peakPnl >= cfg.takeProfit && pnl <= h.peakPnl - cfg.trailGiveback;
        const shouldSell =
          pnl >= cfg.hardTakeProfit ||
          pnl <= cfg.stopLoss ||
          trailing ||
          age > cfg.timeoutSlots ||
          inactive ||
          (reversal && age > 60);
        if (shouldSell && slot - h.sellSentSlot > 4) {
          h.sellSentSlot = slot;
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: cfg.sellSlippageBps });
        }
      }

      // ---- entries ----
      const committed = state.committedPositionCount();
      const slotsFree = state.hello.caps.max_open_positions - committed;
      if (slotsFree <= 0 || orders.length >= maxOrders) return orders;

      const distinctDone = completedTrips.size + state.positions.size + pendingBuyMints.size;
      // coverage urgency grows with elapsed time if trips are behind pace
      const coverageUrgent =
        distinctDone < cfg.coverageTarget &&
        (elapsed > 20_000 || (elapsed > 8_000 && distinctDone < cfg.coverageTarget / 2));

      interface Candidate {
        mint: string;
        score: number;
        stake: bigint;
        coverage: boolean;
      }
      const candidates: Candidate[] = [];

      const seenThisBatch = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || !e.is_buy) continue;
        const mint = e.mint;
        if (seenThisBatch.has(mint)) continue;
        seenThisBatch.add(mint);
        const info = infos.get(mint);
        if (!info || info.creatorSold) continue;
        if (info.attempts >= cfg.maxAttemptsPerMint || slot < info.retryAfterSlot) continue;
        if (state.positions.has(mint) || pendingBuyMints.has(mint) || completedTrips.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        const cap = state.maxBuyLamports(mint);
        if (cap < 12_000_000n) continue; // need >=0.012 SOL for the round-trip guardrail
        const age = info.createdSlot === null ? Infinity : slot - info.createdSlot;

        // recent flow aggregates
        const winStart = slot - cfg.flowWindowSlots;
        let buyVol = 0;
        let sellVol = 0;
        let trades = 0;
        let biggestBuy = 0;
        const buyers = new Set<string>();
        let firstPrice = 0;
        let lastPrice = 0;
        for (const t of info.trades) {
          if (t.slot < winStart) continue;
          trades++;
          if (firstPrice === 0) firstPrice = t.price;
          lastPrice = t.price;
          if (t.buy) {
            buyVol += t.sol;
            buyers.add(t.user);
            if (t.sol > biggestBuy) biggestBuy = t.sol;
          } else {
            sellVol += t.sol;
          }
        }
        if (trades === 0 || buyVol <= 0) continue;
        const buyShare = buyVol / (buyVol + sellVol);
        const momentum = firstPrice > 0 ? lastPrice / firstPrice - 1 : 0;
        const whaleShare = biggestBuy / buyVol;

        const signalOk =
          realSol >= cfg.minRealSol &&
          realSol <= cfg.maxRealSol &&
          age <= cfg.maxAgeSlots &&
          trades >= cfg.minFlowTrades &&
          buyers.size >= cfg.minFlowBuyers &&
          buyShare >= cfg.minBuyShare &&
          buyVol >= cfg.minFlowSol &&
          momentum >= cfg.minMomentum &&
          momentum <= cfg.maxMomentum &&
          whaleShare <= cfg.maxWhaleShare;

        const coverageOk =
          coverageUrgent &&
          realSol >= 1.2 &&
          realSol <= 80 &&
          trades >= 4 &&
          buyers.size >= 3 &&
          buyShare >= 0.6 &&
          momentum >= -0.02 &&
          momentum <= 0.6;

        if (!signalOk && !coverageOk) continue;
        const coverage = !signalOk;
        const stakeCap = coverage ? BigInt(Math.floor(cfg.coverageStakeSol * 1e9)) : BigInt(Math.floor(cfg.stakeCapSol * 1e9));
        let stake = cap < stakeCap ? cap : stakeCap;
        if (stake < 12_000_000n) stake = 12_000_000n <= cap ? 12_000_000n : cap;
        if (stake < 10_000_000n) continue;
        const score =
          buyShare * 2 + Math.min(buyers.size, 20) / 10 + Math.min(buyVol, 5) / 5 + momentum - whaleShare;
        candidates.push({ mint, score, stake, coverage });
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let free = state.freeCashLamports();
      let room = slotsFree;
      for (const c of candidates) {
        if (room <= 0 || orders.length >= maxOrders) break;
        if (free < c.stake + txFee) continue;
        const info = infos.get(c.mint)!;
        info.attempts++;
        buysSent++;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.stake, max_slippage_bps: cfg.buySlippageBps });
        free -= c.stake + txFee;
        room--;
        if (c.coverage) {
          held.set(c.mint, { entrySlot: slot, peakPnl: -Infinity, coverage: true, sellSentSlot: -1 });
        }
      }
      void buysSent;
      return orders;
    },
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  await runBot(createBot());
}
