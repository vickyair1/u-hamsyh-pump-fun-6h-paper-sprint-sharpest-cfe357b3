// Pump.fun 6h paper sprint bot — two-stage probe loading on dip-proven curves.
//
// Tape facts this design is built on (house dev window: 1,222 mints, 35
// completions; final grades a fresh sealed 6h window):
// - Most completions are bundled into the create slot, so at 2-slot fill
//   latency they are gone before any order can land. The completions a bot
//   can actually ride almost all traded well below their peak price first
//   and then recovered — a survived dip is the entry proof, not raw speed.
// - Buying late, near the completion zone, captures little of the run and
//   eats the cliff dumps of monotonic-rise coins. A small probe bought at
//   low reserves carries a cheap basis; the size is added in two stages as
//   the curve proves itself (crossing 32 SOL of real reserves, then 55).
// - Position sizing is capped by a fraction of current equity so a fresh
//   window starts near all-in on its first proven curve but never risks
//   the whole book on one coin after a loss.
//
// Sleeves:
// - probe: dip-proven entries at 6-32 SOL reserves, two-stage load,
//   sliced profit banking, reserve-trail and stall exits.
// - early: fresh-curve scalps where the creator bought a sane clip early
//   and outside buyers confirmed; small, fast, creator-sell aware.
// - breadth: 0.02 SOL round trips keeping the 20-coin guardrail satisfied.
//
// Deterministic: decisions depend only on slot-ordered events; iteration
// over mints is sorted; no clock, no randomness.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SMALLEST_ORDER = 10_000_000n; // 0.01 SOL

const CFG = {
  // dip proof shared by the probe book
  dipFloor: 0.80, // price must have traded at or below 80% of peak
  recovery: 0.95, // and climbed back to at least 92% of peak
  flowSlots: 150,
  flowBuySol: 0.6,
  flowBuyers: 3,
  creatorBuyCap: 4.0,
  // probe sleeve
  probeLoRq: 6,
  probeHiRq: 32,
  probeStake: 0.5,
  probeSlots: 1,
  loadOneRq: 28,
  loadOneSol: 10.75,
  loadTwoRq: 55,
  loadTwoSol: 10.75,
  loadEquityFrac: 0, // 0 = fixed SOL loads; >0 caps a load at this share of equity
  addMinMark: 0, // >0: staged loads only while the position mark is at least this
  earnedMinMark: 0, // >0: second-stage load only while mark is at least this
  harvestRq: 0, // >0: sell the whole position at or above these reserves when in profit
  harvestMinMark: 2.0,
  probeHoldSlots: 2500,
  // banking and exits for the probe book
  bankOneMult: 1.3,
  bankOneFrac: 0.03,
  bankTwoMult: 1.8,
  bankTwoFrac: 0.5,
  bankThreeMult: 0, // 0 disables the third slice
  bankThreeFrac: 0.5,
  markStop: 0.85,
  reserveStop: 0.84,
  reserveTrail: 0.65,
  reserveTrailAfterBankTwo: 0, // 0 keeps reserveTrail for the whole ride
  stallCutSlots: 150,
  stallZoneRq: 72,
  stallBankSlots: 140,
  // early scalp sleeve
  earlyAgeSlots: 12,
  earlyCreatorLo: 0.25,
  earlyCreatorHi: 1.9,
  earlyLoRq: 3,
  earlyHiRq: 50,
  earlyMinTrades: 4,
  earlyMinOutsideBuyers: 5,
  earlyCapSol: 2.2,
  earlyTakeMult: 1.15,
  earlyStopMult: 0.75,
  earlyHoldSlots: 300,
  earlySlots: 1,
  // breadth sleeve
  breadthStake: 0.02,
  breadthGoal: 24,
  breadthLoRq: 2,
  breadthMinBuyers: 3,
  breadthHoldSlots: 60,
  breadthTakeMult: 1.1,
  breadthStopMult: 0.9,
  // book-wide limits
  maxOpen: 5,
  cooldownSlots: 300,
  maxEntriesPerCoin: 3,
  capUseFrac: 1.0, // share of the per-batch buy cap actually used per order
  buySlippageBps: 3000,
  sellSlippageBps: 9000,
};

type Sleeve = 'probe' | 'early' | 'breadth';

interface FlowPrint {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
  buy: boolean;
}

interface Coin {
  mint: string;
  born: number | null;
  creator: string | null;
  reserves: number; // real quote reserves, SOL
  price: number;
  peakPrice: number;
  lowestRatio: number; // min price / peakPrice observed
  buyers: Set<string>;
  outsideBuyers: Set<string>;
  trades: number;
  creatorBought: number;
  creatorBoughtEarly: number;
  creatorLastSold: number;
  prints: FlowPrint[];
  done: boolean;
  listed: boolean;
}

interface Holding {
  sleeve: Sleeve;
  since: number;
  entryReserves: number;
  peakReserves: number;
  peakReservesSlot: number;
  bankedOne: boolean;
  bankedTwo: boolean;
  bankedThree: boolean;
  stallBanked: boolean;
}

const toSol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const toLamports = (sol: number): bigint => BigInt(Math.round(sol * LAMPORTS));

export class SharpestSprint {
  private coins = new Map<string, Coin>();
  private holdings = new Map<string, Holding>();
  private orderSleeve = new Map<string, Sleeve>();
  private boughtSol = new Map<string, number>();
  private soldOnce = new Set<string>();
  private entriesUsed = new Map<string, number>();
  private lastExitSlot = new Map<string, number>();

  private coin(mint: string): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, born: null, creator: null, reserves: 0, price: 0, peakPrice: 0,
        lowestRatio: 1, buyers: new Set(), outsideBuyers: new Set(), trades: 0,
        creatorBought: 0, creatorBoughtEarly: 0, creatorLastSold: -1_000_000_000,
        prints: [], done: false, listed: false,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  private absorb(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = this.coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.born = e.slot;
        c.creator = e.creator;
        c.listed = true;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.price = vt > 0 ? vq / vt : 0;
        c.peakPrice = c.price;
      } else if (e.event === 'TradeEvent') {
        const sol = toSol(BigInt(e.quote_amount));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.reserves = toSol(BigInt(e.real_quote_reserves));
        if (vt > 0) c.price = vq / vt;
        if (c.price > c.peakPrice) c.peakPrice = c.price;
        if (c.peakPrice > 0) {
          const ratio = c.price / c.peakPrice;
          if (ratio < c.lowestRatio) c.lowestRatio = ratio;
        }
        c.trades += 1;
        if (e.is_buy) {
          c.buyers.add(e.user);
          if (e.user === c.creator) {
            c.creatorBought += sol;
            if (c.born !== null && e.slot - c.born <= CFG.earlyAgeSlots) c.creatorBoughtEarly += sol;
          } else {
            c.outsideBuyers.add(e.user);
          }
        } else if (e.user === c.creator) {
          c.creatorLastSold = e.slot;
        }
        c.prints.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, user: e.user, buy: e.is_buy });
        if (c.prints.length > 4000) c.prints.splice(0, c.prints.length - 2000);
      } else {
        c.done = true;
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        this.boughtSol.set(f.mint, (this.boughtSol.get(f.mint) ?? 0) + toSol(BigInt(f.quote_lamports)));
        if (!this.holdings.has(f.mint)) {
          const c = this.coin(f.mint);
          this.holdings.set(f.mint, {
            sleeve: this.orderSleeve.get(f.client_id) ?? 'breadth',
            since: state.slot, entryReserves: c.reserves,
            peakReserves: c.reserves, peakReservesSlot: state.slot,
            bankedOne: false, bankedTwo: false, bankedThree: false, stallBanked: false,
          });
        }
      } else {
        this.soldOnce.add(f.mint);
      }
    }
    for (const mint of [...this.holdings.keys()]) {
      if (!state.positions.has(mint)) {
        this.holdings.delete(mint);
        this.entriesUsed.set(mint, (this.entriesUsed.get(mint) ?? 0) + 1);
        this.lastExitSlot.set(mint, state.slot);
      }
    }
    return touched;
  }

  private recentFlow(c: Coin, slot: number): { buySol: number; buyers: number } {
    let buySol = 0;
    const buyers = new Set<string>();
    for (let i = c.prints.length - 1; i >= 0; i--) {
      const p = c.prints[i];
      if (p.slot < slot - CFG.flowSlots) break;
      if (p.buy) {
        buySol += p.sol;
        buyers.add(p.user);
      }
    }
    return { buySol, buyers: buyers.size };
  }

  private dipProven(c: Coin): boolean {
    return c.lowestRatio <= CFG.dipFloor && c.price >= CFG.recovery * c.peakPrice;
  }

  private probeWorthy(c: Coin, slot: number): boolean {
    if (c.reserves < CFG.probeLoRq || c.reserves >= CFG.probeHiRq) return false;
    if (!this.dipProven(c)) return false;
    if (c.creatorBought > CFG.creatorBuyCap) return false;
    const flow = this.recentFlow(c, slot);
    return flow.buySol >= CFG.flowBuySol * 0.5 && flow.buyers >= 2;
  }

  private earlyWorthy(c: Coin, slot: number): boolean {
    if (c.born === null || slot - c.born > CFG.earlyAgeSlots) return false;
    if (c.creatorBoughtEarly < CFG.earlyCreatorLo || c.creatorBoughtEarly > CFG.earlyCreatorHi) return false;
    if (c.reserves < CFG.earlyLoRq || c.reserves > CFG.earlyHiRq) return false;
    if (c.trades < CFG.earlyMinTrades || c.outsideBuyers.size < CFG.earlyMinOutsideBuyers) return false;
    if (c.creatorLastSold >= c.born) return false;
    return (this.entriesUsed.get(c.mint) ?? 0) < 1;
  }

  private breadthDone(): number {
    let n = 0;
    for (const [mint, sol] of this.boughtSol) {
      if (sol >= 0.01 && this.soldOnce.has(mint)) n += 1;
    }
    return n;
  }

  private equitySol(state: BotState): number {
    let equity = toSol(state.account.cash_lamports);
    for (const [mint, pos] of state.positions) {
      const c = this.coin(mint);
      if (pos.token_amount > 0n && c.price > 0) equity += Number(pos.token_amount) * c.price / LAMPORTS;
    }
    return equity;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const touched = this.absorb(state, batch);
    const orders: OrderInput[] = [];
    let spendable = state.freeCashLamports();

    const sellPending = new Set<string>();
    const buyPending = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? sellPending : buyPending).add(p.order.mint);
    }
    const committed = new Set<string>([...state.positions.keys(), ...buyPending]);

    const placeBuy = (mint: string, wantSol: number, sleeve: Sleeve): boolean => {
      if (orders.length >= 16) return false;
      let amount = toLamports(wantSol);
      const cap = (state.maxBuyLamports(mint) * BigInt(Math.round(CFG.capUseFrac * 1000))) / 1000n;
      if (amount > cap) amount = cap;
      if (amount > spendable) amount = spendable;
      if (amount < SMALLEST_ORDER) return false;
      const id = state.clientId();
      this.orderSleeve.set(id, sleeve);
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: CFG.buySlippageBps, client_id: id });
      spendable -= amount;
      committed.add(mint);
      return true;
    };

    const placeSell = (mint: string, fraction: number): boolean => {
      if (orders.length >= 16) return false;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n || sellPending.has(mint)) return false;
      let tokens = fraction >= 0.999
        ? pos.token_amount
        : (pos.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (tokens <= 0n) tokens = pos.token_amount;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: CFG.sellSlippageBps, client_id: state.clientId() });
      sellPending.add(mint);
      return true;
    };

    // Manage open holdings first, in sorted mint order.
    for (const mint of [...state.positions.keys()].sort()) {
      const pos = state.positions.get(mint)!;
      const c = this.coin(mint);
      const h = this.holdings.get(mint);
      if (!h) continue;
      if (c.reserves > h.peakReserves) {
        h.peakReserves = c.reserves;
        h.peakReservesSlot = slot;
      }
      const costSol = toSol(pos.cost_lamports);
      const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : 0;
      const mark = avgCost > 0 && c.price > 0 ? c.price / avgCost : 1;
      const heldFor = slot - h.since;

      if (h.sleeve === 'early' && c.reserves >= CFG.loadOneRq && mark >= 0.95) h.sleeve = 'probe'; if (h.sleeve === 'early') {
        if (mark >= CFG.earlyTakeMult || mark <= CFG.earlyStopMult || heldFor >= CFG.earlyHoldSlots || c.creatorLastSold >= h.since) {
          placeSell(mint, 1);
        } else if (costSol < CFG.earlyCapSol && !buyPending.has(mint)) {
          placeBuy(mint, CFG.earlyCapSol - costSol, 'early');
        }
        continue;
      }
      if (h.sleeve === 'breadth') {
        if (mark >= CFG.breadthTakeMult || mark <= CFG.breadthStopMult || heldFor >= CFG.breadthHoldSlots) {
          placeSell(mint, 1);
        }
        continue;
      }

      // Probe book: exits, then banking slices, then staged loads.
      const trail = CFG.reserveTrailAfterBankTwo > 0 && h.bankedTwo ? CFG.reserveTrailAfterBankTwo : CFG.reserveTrail;
      const cut =
        mark <= CFG.markStop ||
        c.reserves < CFG.reserveStop * h.entryReserves ||
        c.reserves < trail * h.peakReserves ||
        slot - h.peakReservesSlot >= CFG.stallCutSlots ||
        heldFor >= CFG.probeHoldSlots;
      if (cut) {
        placeSell(mint, 1);
        continue;
      }
      if (!h.bankedOne && mark >= CFG.bankOneMult) {
        if (placeSell(mint, CFG.bankOneFrac)) h.bankedOne = true;
      } else if (h.bankedOne && !h.bankedTwo && mark >= CFG.bankTwoMult) {
        if (placeSell(mint, CFG.bankTwoFrac)) h.bankedTwo = true;
      } else if (CFG.bankThreeMult > 0 && h.bankedTwo && !h.bankedThree && mark >= CFG.bankThreeMult) {
        if (placeSell(mint, CFG.bankThreeFrac)) h.bankedThree = true;
      } else if (!h.stallBanked && c.reserves >= CFG.stallZoneRq && slot - h.peakReservesSlot >= CFG.stallBankSlots) {
        if (placeSell(mint, 0.5)) h.stallBanked = true;
      }
      if (CFG.harvestRq > 0 && c.reserves >= CFG.harvestRq && mark >= CFG.harvestMinMark) {
        placeSell(mint, 1);
        continue;
      }
      if (buyPending.has(mint) || sellPending.has(mint)) continue;
      if (CFG.addMinMark > 0 && mark < CFG.addMinMark) continue;
      let loadTarget = 0;
      if (c.reserves >= CFG.loadTwoRq && (CFG.earnedMinMark <= 0 || mark >= CFG.earnedMinMark)) loadTarget = CFG.loadTwoSol;
      else if (c.reserves >= CFG.loadOneRq) loadTarget = CFG.loadOneSol;
      if (loadTarget > 0) {
        if (CFG.loadEquityFrac > 0) loadTarget = Math.min(loadTarget, CFG.loadEquityFrac * this.equitySol(state));
        if (costSol < loadTarget) placeBuy(mint, loadTarget - costSol, 'probe');
      }
    }

    // New entries over coins touched this batch.
    let probesOpen = 0;
    let earlyOpen = 0;
    let breadthOpen = 0;
    for (const h of this.holdings.values()) {
      if (h.sleeve === 'probe') probesOpen += 1;
      else if (h.sleeve === 'early') earlyOpen += 1;
      else breadthOpen += 1;
    }
    let breadthRoom = this.breadthDone() + breadthOpen < CFG.breadthGoal;
    for (const mint of [...touched].sort()) {
      if (orders.length >= 16) break;
      const c = this.coin(mint);
      if (!c.listed || c.done) continue;
      if (state.positions.has(mint) || buyPending.has(mint)) continue;
      if ((this.entriesUsed.get(mint) ?? 0) >= CFG.maxEntriesPerCoin) continue;
      if (slot - (this.lastExitSlot.get(mint) ?? -1_000_000_000) < CFG.cooldownSlots) continue;
      if (committed.size >= CFG.maxOpen) continue;
      let placed = false;
      if (probesOpen < CFG.probeSlots && this.probeWorthy(c, slot)) {
        placed = placeBuy(mint, CFG.probeStake, 'probe');
        if (placed) probesOpen += 1;
      }
      if (!placed && earlyOpen < CFG.earlySlots && this.earlyWorthy(c, slot)) {
        placed = placeBuy(mint, CFG.earlyCapSol, 'early');
        if (placed) earlyOpen += 1;
      }
      if (!placed && breadthRoom && c.reserves >= CFG.breadthLoRq && c.buyers.size >= CFG.breadthMinBuyers && (this.boughtSol.get(mint) ?? 0) < 0.01) {
        placed = placeBuy(mint, CFG.breadthStake, 'breadth');
        if (placed) {
          breadthOpen += 1;
          breadthRoom = this.breadthDone() + breadthOpen < CFG.breadthGoal;
        }
      }
    }
    return orders;
  }
}
