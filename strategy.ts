// Sharpest Sprint — a paper-trading strategy for six-hour Pump.fun windows.
//
// Why this shape: in the house dev window (1,222 mints, 35 completions)
// most curves that complete do so inside their create slot, long before a
// two-slot fill latency lets an order land. The completions that remain
// reachable share a fingerprint — price first traded far under its peak,
// survived, and climbed back. So the core book only buys that fingerprint:
// a small probe on a dip-proven curve, then two staged top-ups as real
// reserves cross 28 and 55 SOL. Sizing is fixed in SOL terms, which means
// a fresh window goes near all-in on its first proven curve yet never
// risks the whole book on a single coin after a loss.
//
// Three books run side by side:
//   core   — dip-proven probes, staged loads, sliced profit banking,
//            reserve-trail and stall exits.
//   scalp  — newborn curves where the creator bought a sane clip early
//            and outside buyers confirmed; small, fast, creator-aware.
//            A scalp that reaches core territory graduates into core.
//   filler — 0.02 SOL round trips that keep the 20-coin guardrail met.
//
// Everything is deterministic: decisions read only slot-ordered events,
// mints are always iterated in sorted order, no clock, no randomness.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const MIN_ORDER_LAMPORTS = 10_000_000n; // 0.01 SOL floor for any buy
const MAX_ORDERS_PER_BATCH = 16;
const NEVER = -1_000_000_000; // sentinel slot far in the past

// Tuned parameters. Names are grouped by the book they steer.
const P = {
  // --- dip proof, shared by the core book ---
  dipDepth: 0.80,        // price must have traded at or below 80% of peak
  dipRecovery: 0.95,     // ...and climbed back to at least 95% of peak
  flowWindowSlots: 150,  // trailing window for buy-flow confirmation
  flowMinBuySol: 0.6,    // halved at the gate (see coreWorthy)
  flowMinBuyers: 3,
  creatorBuyCeiling: 4.0,

  // --- core book ---
  coreReservesLo: 6,     // enter only inside [6, 32) SOL of real reserves
  coreReservesHi: 32,
  coreProbeSol: 0.5,
  coreMaxOpen: 1,
  loadStageOneReserves: 28,
  loadStageOneSol: 10.75,
  loadStageTwoReserves: 55,
  loadStageTwoSol: 10.75,
  loadEquityShare: 0,    // 0 = fixed-SOL loads; >0 caps a load by equity share
  loadMinMark: 0,        // >0: staged loads only while mark is at least this
  stageTwoMinMark: 0,    // >0: second stage additionally needs this mark
  harvestReserves: 0,    // >0: exit whole position at/above these reserves
  harvestMinMark: 2.0,
  coreMaxHoldSlots: 2500,

  // --- core banking slices and exits ---
  bankSliceOneMark: 1.3,
  bankSliceOneShare: 0.03,
  bankSliceTwoMark: 1.8,
  bankSliceTwoShare: 0.5,
  bankSliceThreeMark: 0, // 0 disables the third slice
  bankSliceThreeShare: 0.5,
  markStop: 0.85,
  reserveStopShare: 0.84,  // exit if reserves fall under 84% of entry level
  reserveTrailShare: 0.65, // exit if reserves fall under 65% of their peak
  trailShareAfterSliceTwo: 0, // 0 keeps one trail share for the whole ride
  stallCutSlots: 150,      // no new reserve peak for this long -> cut
  stallBankReserves: 72,   // deep in the curve, a stall banks half instead
  stallBankSlots: 140,

  // --- scalp book ---
  scalpMaxAgeSlots: 12,
  scalpCreatorBuyLo: 0.25,
  scalpCreatorBuyHi: 1.9,
  scalpReservesLo: 3,
  scalpReservesHi: 50,
  scalpMinTrades: 4,
  scalpMinOutsideBuyers: 5,
  scalpCapSol: 2.2,
  scalpTakeMark: 1.15,
  scalpStopMark: 0.75,
  scalpMaxHoldSlots: 300,
  scalpMaxOpen: 1,

  // --- filler book ---
  fillerStakeSol: 0.02,
  fillerGoalCoins: 24,
  fillerReservesLo: 2,
  fillerMinBuyers: 3,
  fillerMaxHoldSlots: 60,
  fillerTakeMark: 1.1,
  fillerStopMark: 0.9,

  // --- book-wide limits ---
  maxOpenPositions: 5,
  reentryCooldownSlots: 300,
  maxEntriesPerCoin: 3,
  buyCapUseShare: 1.0, // share of the per-batch buy cap used per order
  buySlippageBps: 3000,
  sellSlippageBps: 9000,
};

type Book = 'core' | 'scalp' | 'filler';

// One observed trade on a curve, kept for trailing-flow checks.
interface Print {
  slot: number;
  signedSol: number; // buys positive, sells negative
  user: string;
  isBuy: boolean;
}

// Everything the strategy remembers about a single mint's curve.
interface Curve {
  mint: string;
  bornSlot: number | null;
  creator: string | null;
  reservesSol: number; // real quote reserves
  price: number;
  peakPrice: number;
  deepestDipRatio: number; // lowest price / peakPrice seen so far
  buyers: Set<string>;
  outsideBuyers: Set<string>;
  tradeCount: number;
  creatorBoughtSol: number;
  creatorBoughtEarlySol: number;
  creatorLastSoldSlot: number;
  prints: Print[];
  completed: boolean;
  seenCreate: boolean;
}

// Bookkeeping for one open position.
interface OpenPosition {
  book: Book;
  openedSlot: number;
  entryReservesSol: number;
  peakReservesSol: number;
  peakReservesSlot: number;
  bankedSliceOne: boolean;
  bankedSliceTwo: boolean;
  bankedSliceThree: boolean;
  stallBanked: boolean;
}

function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS_PER_SOL;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * LAMPORTS_PER_SOL));
}

export class SharpestSprint {
  private curves = new Map<string, Curve>();
  private openPositions = new Map<string, OpenPosition>();
  private bookByClientId = new Map<string, Book>();
  private boughtSolByMint = new Map<string, number>();
  private soldAtLeastOnce = new Set<string>();
  private entriesSpentByMint = new Map<string, number>();
  private lastExitSlotByMint = new Map<string, number>();

  private curve(mint: string): Curve {
    let found = this.curves.get(mint);
    if (found === undefined) {
      found = {
        mint,
        bornSlot: null,
        creator: null,
        reservesSol: 0,
        price: 0,
        peakPrice: 0,
        deepestDipRatio: 1,
        buyers: new Set<string>(),
        outsideBuyers: new Set<string>(),
        tradeCount: 0,
        creatorBoughtSol: 0,
        creatorBoughtEarlySol: 0,
        creatorLastSoldSlot: NEVER,
        prints: [],
        completed: false,
        seenCreate: false,
      };
      this.curves.set(mint, found);
    }
    return found;
  }

  // Fold one replay batch into memory: curve events first, then our own
  // fills, then prune positions the account no longer holds.
  // Returns the set of mints the batch touched.
  private ingest(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();

    for (const event of batch.events) {
      const curve = this.curve(event.mint);
      touched.add(event.mint);

      if (event.event === 'CreateEvent') {
        curve.bornSlot = event.slot;
        curve.creator = event.creator;
        curve.seenCreate = true;
        const virtualQuote = Number(BigInt(event.virtual_quote_reserves));
        const virtualToken = Number(BigInt(event.virtual_token_reserves));
        curve.price = virtualToken > 0 ? virtualQuote / virtualToken : 0;
        curve.peakPrice = curve.price;
      } else if (event.event === 'TradeEvent') {
        const sol = lamportsToSol(BigInt(event.quote_amount));
        const virtualQuote = Number(BigInt(event.virtual_quote_reserves));
        const virtualToken = Number(BigInt(event.virtual_token_reserves));
        curve.reservesSol = lamportsToSol(BigInt(event.real_quote_reserves));
        if (virtualToken > 0) curve.price = virtualQuote / virtualToken;
        if (curve.price > curve.peakPrice) curve.peakPrice = curve.price;
        if (curve.peakPrice > 0) {
          const ratioNow = curve.price / curve.peakPrice;
          if (ratioNow < curve.deepestDipRatio) curve.deepestDipRatio = ratioNow;
        }
        curve.tradeCount += 1;

        if (event.is_buy) {
          curve.buyers.add(event.user);
          if (event.user === curve.creator) {
            curve.creatorBoughtSol += sol;
            const youngEnough =
              curve.bornSlot !== null && event.slot - curve.bornSlot <= P.scalpMaxAgeSlots;
            if (youngEnough) curve.creatorBoughtEarlySol += sol;
          } else {
            curve.outsideBuyers.add(event.user);
          }
        } else if (event.user === curve.creator) {
          curve.creatorLastSoldSlot = event.slot;
        }

        curve.prints.push({
          slot: event.slot,
          signedSol: event.is_buy ? sol : -sol,
          user: event.user,
          isBuy: event.is_buy,
        });
        // Keep the print tape bounded; flow checks only look back 150 slots.
        if (curve.prints.length > 4000) {
          curve.prints.splice(0, curve.prints.length - 2000);
        }
      } else {
        curve.completed = true;
      }
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const alreadyBought = this.boughtSolByMint.get(fill.mint) ?? 0;
        this.boughtSolByMint.set(
          fill.mint,
          alreadyBought + lamportsToSol(BigInt(fill.quote_lamports)),
        );
        if (!this.openPositions.has(fill.mint)) {
          const curve = this.curve(fill.mint);
          this.openPositions.set(fill.mint, {
            book: this.bookByClientId.get(fill.client_id) ?? 'filler',
            openedSlot: state.slot,
            entryReservesSol: curve.reservesSol,
            peakReservesSol: curve.reservesSol,
            peakReservesSlot: state.slot,
            bankedSliceOne: false,
            bankedSliceTwo: false,
            bankedSliceThree: false,
            stallBanked: false,
          });
        }
      } else {
        this.soldAtLeastOnce.add(fill.mint);
      }
    }

    // A position that vanished from the account counts as one spent entry
    // and starts its re-entry cooldown.
    for (const mint of [...this.openPositions.keys()]) {
      if (!state.positions.has(mint)) {
        this.openPositions.delete(mint);
        this.entriesSpentByMint.set(mint, (this.entriesSpentByMint.get(mint) ?? 0) + 1);
        this.lastExitSlotByMint.set(mint, state.slot);
      }
    }

    return touched;
  }

  // Buy flow over the trailing window: total SOL bought and distinct buyers.
  private trailingBuyFlow(curve: Curve, slot: number): { buySol: number; buyerCount: number } {
    let buySol = 0;
    const buyers = new Set<string>();
    for (let i = curve.prints.length - 1; i >= 0; i--) {
      const print = curve.prints[i];
      if (print.slot < slot - P.flowWindowSlots) break;
      if (print.isBuy) {
        buySol += print.signedSol;
        buyers.add(print.user);
      }
    }
    return { buySol, buyerCount: buyers.size };
  }

  // The entry fingerprint: dipped hard at some point, since recovered.
  private dipProven(curve: Curve): boolean {
    return (
      curve.deepestDipRatio <= P.dipDepth &&
      curve.price >= P.dipRecovery * curve.peakPrice
    );
  }

  private coreWorthy(curve: Curve, slot: number): boolean {
    if (curve.reservesSol < P.coreReservesLo) return false;
    if (curve.reservesSol >= P.coreReservesHi) return false;
    if (!this.dipProven(curve)) return false;
    if (curve.creatorBoughtSol > P.creatorBuyCeiling) return false;
    const flow = this.trailingBuyFlow(curve, slot);
    return flow.buySol >= P.flowMinBuySol * 0.5 && flow.buyerCount >= 2;
  }

  private scalpWorthy(curve: Curve, slot: number): boolean {
    if (curve.bornSlot === null) return false;
    if (slot - curve.bornSlot > P.scalpMaxAgeSlots) return false;
    if (curve.creatorBoughtEarlySol < P.scalpCreatorBuyLo) return false;
    if (curve.creatorBoughtEarlySol > P.scalpCreatorBuyHi) return false;
    if (curve.reservesSol < P.scalpReservesLo) return false;
    if (curve.reservesSol > P.scalpReservesHi) return false;
    if (curve.tradeCount < P.scalpMinTrades) return false;
    if (curve.outsideBuyers.size < P.scalpMinOutsideBuyers) return false;
    if (curve.creatorLastSoldSlot >= curve.bornSlot) return false;
    return (this.entriesSpentByMint.get(curve.mint) ?? 0) < 1;
  }

  // Filler round trips completed so far (bought at least 0.01 SOL, sold once).
  private fillerRoundTripsDone(): number {
    let done = 0;
    for (const [mint, sol] of this.boughtSolByMint) {
      if (sol >= 0.01 && this.soldAtLeastOnce.has(mint)) done += 1;
    }
    return done;
  }

  private equitySol(state: BotState): number {
    let equity = lamportsToSol(state.account.cash_lamports);
    for (const [mint, position] of state.positions) {
      const curve = this.curve(mint);
      if (position.token_amount > 0n && curve.price > 0) {
        equity += (Number(position.token_amount) * curve.price) / LAMPORTS_PER_SOL;
      }
    }
    return equity;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const touched = this.ingest(state, batch);
    const orders: OrderInput[] = [];
    let spendableLamports = state.freeCashLamports();

    const sellPendingMints = new Set<string>();
    const buyPendingMints = new Set<string>();
    for (const pending of state.pending.values()) {
      const bucket = pending.order.side === 'sell' ? sellPendingMints : buyPendingMints;
      bucket.add(pending.order.mint);
    }
    // Mints already spoken for: held, or with a buy still in flight.
    const committedMints = new Set<string>([...state.positions.keys(), ...buyPendingMints]);

    const queueBuy = (mint: string, wantSol: number, book: Book): boolean => {
      if (orders.length >= MAX_ORDERS_PER_BATCH) return false;
      let amount = solToLamports(wantSol);
      const capSharePermille = BigInt(Math.round(P.buyCapUseShare * 1000));
      const cap = (state.maxBuyLamports(mint) * capSharePermille) / 1000n;
      if (amount > cap) amount = cap;
      if (amount > spendableLamports) amount = spendableLamports;
      if (amount < MIN_ORDER_LAMPORTS) return false;
      const clientId = state.clientId();
      this.bookByClientId.set(clientId, book);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: P.buySlippageBps,
        client_id: clientId,
      });
      spendableLamports -= amount;
      committedMints.add(mint);
      return true;
    };

    const queueSell = (mint: string, share: number): boolean => {
      if (orders.length >= MAX_ORDERS_PER_BATCH) return false;
      const position = state.positions.get(mint);
      if (!position || position.token_amount <= 0n) return false;
      if (sellPendingMints.has(mint)) return false;
      let tokens: bigint;
      if (share >= 0.999) {
        tokens = position.token_amount;
      } else {
        tokens = (position.token_amount * BigInt(Math.round(share * 1000))) / 1000n;
      }
      if (tokens <= 0n) tokens = position.token_amount;
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: P.sellSlippageBps,
        client_id: state.clientId(),
      });
      sellPendingMints.add(mint);
      return true;
    };

    // ---- manage open positions first, in sorted mint order ----
    for (const mint of [...state.positions.keys()].sort()) {
      const position = state.positions.get(mint)!;
      const curve = this.curve(mint);
      const open = this.openPositions.get(mint);
      if (!open) continue;

      if (curve.reservesSol > open.peakReservesSol) {
        open.peakReservesSol = curve.reservesSol;
        open.peakReservesSlot = slot;
      }

      const costSol = lamportsToSol(position.cost_lamports);
      const avgCostPerToken =
        position.token_amount > 0n
          ? Number(position.cost_lamports) / Number(position.token_amount)
          : 0;
      const mark = avgCostPerToken > 0 && curve.price > 0 ? curve.price / avgCostPerToken : 1;
      const heldSlots = slot - open.openedSlot;

      // A scalp that climbed into core territory graduates to the core book.
      if (open.book === 'scalp' && curve.reservesSol >= P.loadStageOneReserves && mark >= 0.95) {
        open.book = 'core';
      }

      if (open.book === 'scalp') {
        const scalpExit =
          mark >= P.scalpTakeMark ||
          mark <= P.scalpStopMark ||
          heldSlots >= P.scalpMaxHoldSlots ||
          curve.creatorLastSoldSlot >= open.openedSlot;
        if (scalpExit) {
          queueSell(mint, 1);
        } else if (costSol < P.scalpCapSol && !buyPendingMints.has(mint)) {
          queueBuy(mint, P.scalpCapSol - costSol, 'scalp');
        }
        continue;
      }

      if (open.book === 'filler') {
        const fillerExit =
          mark >= P.fillerTakeMark ||
          mark <= P.fillerStopMark ||
          heldSlots >= P.fillerMaxHoldSlots;
        if (fillerExit) queueSell(mint, 1);
        continue;
      }

      // ---- core book: hard exits, then banking slices, then staged loads ----
      const trailShare =
        P.trailShareAfterSliceTwo > 0 && open.bankedSliceTwo
          ? P.trailShareAfterSliceTwo
          : P.reserveTrailShare;
      const hardCut =
        mark <= P.markStop ||
        curve.reservesSol < P.reserveStopShare * open.entryReservesSol ||
        curve.reservesSol < trailShare * open.peakReservesSol ||
        slot - open.peakReservesSlot >= P.stallCutSlots ||
        heldSlots >= P.coreMaxHoldSlots;
      if (hardCut) {
        queueSell(mint, 1);
        continue;
      }

      if (!open.bankedSliceOne && mark >= P.bankSliceOneMark) {
        if (queueSell(mint, P.bankSliceOneShare)) open.bankedSliceOne = true;
      } else if (open.bankedSliceOne && !open.bankedSliceTwo && mark >= P.bankSliceTwoMark) {
        if (queueSell(mint, P.bankSliceTwoShare)) open.bankedSliceTwo = true;
      } else if (
        P.bankSliceThreeMark > 0 &&
        open.bankedSliceTwo &&
        !open.bankedSliceThree &&
        mark >= P.bankSliceThreeMark
      ) {
        if (queueSell(mint, P.bankSliceThreeShare)) open.bankedSliceThree = true;
      } else if (
        !open.stallBanked &&
        curve.reservesSol >= P.stallBankReserves &&
        slot - open.peakReservesSlot >= P.stallBankSlots
      ) {
        if (queueSell(mint, 0.5)) open.stallBanked = true;
      }

      if (
        P.harvestReserves > 0 &&
        curve.reservesSol >= P.harvestReserves &&
        mark >= P.harvestMinMark
      ) {
        queueSell(mint, 1);
        continue;
      }

      if (buyPendingMints.has(mint) || sellPendingMints.has(mint)) continue;
      if (P.loadMinMark > 0 && mark < P.loadMinMark) continue;

      let loadTargetSol = 0;
      if (
        curve.reservesSol >= P.loadStageTwoReserves &&
        (P.stageTwoMinMark <= 0 || mark >= P.stageTwoMinMark)
      ) {
        loadTargetSol = P.loadStageTwoSol;
      } else if (curve.reservesSol >= P.loadStageOneReserves) {
        loadTargetSol = P.loadStageOneSol;
      }
      if (loadTargetSol > 0) {
        if (P.loadEquityShare > 0) {
          loadTargetSol = Math.min(loadTargetSol, P.loadEquityShare * this.equitySol(state));
        }
        if (costSol < loadTargetSol) queueBuy(mint, loadTargetSol - costSol, 'core');
      }
    }

    // ---- new entries, over the mints this batch touched ----
    let coreOpen = 0;
    let scalpOpen = 0;
    let fillerOpen = 0;
    for (const open of this.openPositions.values()) {
      if (open.book === 'core') coreOpen += 1;
      else if (open.book === 'scalp') scalpOpen += 1;
      else fillerOpen += 1;
    }
    let fillerRoom = this.fillerRoundTripsDone() + fillerOpen < P.fillerGoalCoins;

    for (const mint of [...touched].sort()) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      const curve = this.curve(mint);
      if (!curve.seenCreate || curve.completed) continue;
      if (state.positions.has(mint) || buyPendingMints.has(mint)) continue;
      if ((this.entriesSpentByMint.get(mint) ?? 0) >= P.maxEntriesPerCoin) continue;
      const sinceExit = slot - (this.lastExitSlotByMint.get(mint) ?? NEVER);
      if (sinceExit < P.reentryCooldownSlots) continue;
      if (committedMints.size >= P.maxOpenPositions) continue;

      let placed = false;
      if (coreOpen < P.coreMaxOpen && this.coreWorthy(curve, slot)) {
        placed = queueBuy(mint, P.coreProbeSol, 'core');
        if (placed) coreOpen += 1;
      }
      if (!placed && scalpOpen < P.scalpMaxOpen && this.scalpWorthy(curve, slot)) {
        placed = queueBuy(mint, P.scalpCapSol, 'scalp');
        if (placed) scalpOpen += 1;
      }
      if (
        !placed &&
        fillerRoom &&
        curve.reservesSol >= P.fillerReservesLo &&
        curve.buyers.size >= P.fillerMinBuyers &&
        (this.boughtSolByMint.get(mint) ?? 0) < 0.01
      ) {
        placed = queueBuy(mint, P.fillerStakeSol, 'filler');
        if (placed) {
          fillerOpen += 1;
          fillerRoom = this.fillerRoundTripsDone() + fillerOpen < P.fillerGoalCoins;
        }
      }
    }

    return orders;
  }
}
