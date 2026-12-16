// Selective relay-momentum strategy for the pump.fun 6h paper replay.
//
// Idea: most bonding-curve coins die quietly, a minority relay upward in
// legs driven by many distinct buyers. We only buy a leg that is already
// confirmed by flow (buy volume dominates, several unique buyers, price up
// over a short window but not yet exhausted), size to the harness cap
// (100 bps of real reserve), and exit fast: take-profit, trailing stop,
// hard stop, time stop, or flow death. Round-trip curve fees are about
// 2.5%, so entries must promise materially more than that and exits must
// not give a leg back.
//
// Everything is a pure function of the hello/batch stream: no clock, no
// randomness, no network. Orders are decided per batch on that slot's
// events; fills arrive a couple of slots later, so pending orders are
// tracked and never duplicated.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FEE_BPS = 125; // protocol 95 + creator 30 fallback, per side

// Entry filters.
const MIN_REAL_SOL = 1.5; // below this the 1%-of-reserve cap is dust
const MAX_REAL_SOL = 60.0; // near graduation the leg is usually spent
const MIN_TRADES_SEEN = 8;
const MIN_SPAN_SLOTS = 6;
const FLOW_WINDOW = 140; // slots of flow we judge
const MIN_BUY_SOL_WINDOW = 0.4;
const MIN_BUY_SHARE = 0.55;
const MIN_UNIQUE_BUYERS = 4;
const MIN_MOMENTUM = 0.01; // price change over ~70 slots
const MAX_MOMENTUM = 0.35;
const MAX_RUN_FROM_BASE = 1.6; // price vs ~300 slots ago, cap exhaustion
const MAX_DRAWDOWN_FROM_PEAK = 0.14;
const SCORE_THRESHOLD = 0.55;
const MAX_ENTRIES_PER_MINT = 2;
const REENTRY_COOLDOWN = 700; // slots after an exit before the same mint again
const MAX_BUY_SOL = 0.6;

// Exit rules (pnl is estimated net of sell-side curve fee, vs cost).
const TAKE_PROFIT = 0.07;
const TRAIL_ARM = 0.035; // trailing stop arms once peak pnl reaches this
const TRAIL_GIVEBACK = 0.028;
const STOP_LOSS = -0.045;
const TIME_STOP_SLOTS = 500; // ~3.3 minutes at 400ms slots
const HARD_AGE_SLOTS = 1400;
const FLOW_DEATH_SLOTS = 180;

interface Sample {
  slot: number;
  price: number;
  realSol: number;
}

interface FlowTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  firstSlot: number;
  lastTradeSlot: number;
  tradesSeen: number;
  peakPrice: number;
  samples: Sample[];
  flow: FlowTrade[];
  entries: number;
  lastExitSlot: number;
  lastEntrySlot: number;
}

interface HeldMeta {
  entrySlot: number;
  peakPnl: number;
}

const coins = new Map<string, Coin>();
const heldMeta = new Map<string, HeldMeta>();
const sellPending = new Set<string>();
const buyPending = new Set<string>();
let firstBatchSlot: number | null = null;
let distinctEntered = 0;
const enteredMints = new Set<string>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstSlot: slot,
      lastTradeSlot: slot,
      tradesSeen: 0,
      peakPrice: 0,
      samples: [],
      flow: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      lastEntrySlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

// Fold this batch's events into per-coin history. The SDK state already
// holds latest reserves; we keep the time series it does not.
function ingest(batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coinFor(e.mint, e.slot);
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.tradesSeen += 1;
      c.lastTradeSlot = e.slot;
      if (price > c.peakPrice) c.peakPrice = price;
      c.samples.push({
        slot: e.slot,
        price,
        realSol: Number(BigInt(e.real_quote_reserves)) / LAMPORTS,
      });
      if (c.samples.length > 600) c.samples.splice(0, c.samples.length - 600);
      c.flow.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        isBuy: e.is_buy,
        user: e.user,
      });
      if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
      traded.add(e.mint);
    }
  }
  return traded;
}

// Price at or before `slot`, from the sample series; null if too early.
function priceAt(c: Coin, slot: number): number | null {
  let found: number | null = null;
  for (const s of c.samples) {
    if (s.slot > slot) break;
    found = s.price;
  }
  return found;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyShare: number;
  uniqueBuyers: number;
  trades: number;
  lastFiveBuys: number;
  biggestRecentSellShare: number;
}

function flowStats(c: Coin, nowSlot: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  let biggestSell = 0;
  let recentVol = 0;
  for (const t of c.flow) {
    if (t.slot < nowSlot - FLOW_WINDOW) continue;
    trades += 1;
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
    if (t.slot >= nowSlot - 35) {
      recentVol += t.sol;
      if (!t.isBuy && t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  const tail = c.flow.slice(-5);
  const lastFiveBuys = tail.filter((t) => t.isBuy).length;
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    uniqueBuyers: buyers.size,
    trades,
    lastFiveBuys,
    biggestRecentSellShare: recentVol > 0 ? biggestSell / recentVol : 0,
  };
}

// Estimated SOL back from selling `tokens` into the curve now, after the
// sell-side curve fee. Constant-product: out = vSol * t / (vToken + t).
function sellProceedsSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  const vSol = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vTok = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  const gross = (vSol * t) / (vTok + t);
  return gross * (1 - FEE_BPS / 10_000);
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (sellPending.has(mint)) continue;
    let meta = heldMeta.get(mint);
    if (!meta) {
      meta = { entrySlot: batch.slot, peakPnl: 0 };
      heldMeta.set(mint, meta);
    }
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const pnl = sellProceedsSol(state, mint, holding.token_amount) / costSol - 1;
    if (pnl > meta.peakPnl) meta.peakPnl = pnl;
    const age = batch.slot - meta.entrySlot;
    const c = coins.get(mint);
    const silentFor = c ? batch.slot - c.lastTradeSlot : 0;

    let sell = false;
    if (pnl >= TAKE_PROFIT) sell = true;
    else if (meta.peakPnl >= TRAIL_ARM && pnl <= meta.peakPnl - TRAIL_GIVEBACK) sell = true;
    else if (pnl <= STOP_LOSS) sell = true;
    else if (age >= HARD_AGE_SLOTS) sell = true;
    else if (age >= TIME_STOP_SLOTS && pnl < 0.035) sell = true;
    else if (age >= 120 && silentFor >= FLOW_DEATH_SLOTS) sell = true;

    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1500,
      });
      sellPending.add(mint);
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  buyLamports: bigint;
}

function scoreCandidate(
  state: BotState,
  c: Coin,
  nowSlot: number,
  loosen: number,
): Candidate | null {
  const curve = state.curves.get(c.mint);
  if (!curve || curve.complete) return null;
  if (state.positions.has(c.mint) || buyPending.has(c.mint)) return null;
  if (c.entries >= MAX_ENTRIES_PER_MINT) return null;
  if (nowSlot - c.lastExitSlot < REENTRY_COOLDOWN) return null;
  if (c.tradesSeen < MIN_TRADES_SEEN) return null;
  if (nowSlot - c.firstSlot < MIN_SPAN_SLOTS) return null;

  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;

  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  if (c.peakPrice > 0 && price < c.peakPrice * (1 - MAX_DRAWDOWN_FROM_PEAK)) return null;

  const flow = flowStats(c, nowSlot);
  if (flow.buySol < MIN_BUY_SOL_WINDOW * (1 - loosen * 0.4)) return null;
  if (flow.buyShare < MIN_BUY_SHARE - loosen * 0.08) return null;
  if (flow.uniqueBuyers < MIN_UNIQUE_BUYERS - Math.floor(loosen * 2)) return null;
  if (flow.lastFiveBuys < 3) return null;
  if (flow.biggestRecentSellShare > 0.45) return null;

  const past70 = priceAt(c, nowSlot - 70);
  if (past70 === null || past70 <= 0) return null;
  const momentum = price / past70 - 1;
  if (momentum < MIN_MOMENTUM - loosen * 0.02 || momentum > MAX_MOMENTUM) return null;

  const past300 = priceAt(c, nowSlot - 300);
  if (past300 !== null && past300 > 0 && price / past300 - 1 > MAX_RUN_FROM_BASE) return null;

  // Reserve must be growing, not just price: real SOL in vs 140 slots ago.
  const oldSample = [...c.samples].reverse().find((s) => s.slot <= nowSlot - FLOW_WINDOW);
  if (oldSample && realSol < oldSample.realSol * 1.02) return null;

  const capLamports = state.maxBuyLamports(c.mint);
  const capSol = Number(capLamports) / LAMPORTS;
  if (capSol < 0.015) return null;

  // Score in [0,1]-ish: flow dominance and breadth matter most, then
  // momentum in the sweet band, then turnover relative to reserve.
  const flowScore = Math.min(1, (flow.buyShare - 0.5) * 2.2);
  const breadthScore = Math.min(1, flow.uniqueBuyers / 14);
  const momScore = momentum < 0.08 ? momentum / 0.08 : Math.max(0, 1 - (momentum - 0.08) / 0.5);
  const turnover = Math.min(1, flow.buySol / Math.max(1, realSol) / 0.35);
  const score = 0.34 * flowScore + 0.24 * breadthScore + 0.24 * momScore + 0.18 * turnover;
  if (score < SCORE_THRESHOLD - loosen * 0.18) return null;

  const targetSol = Math.min(MAX_BUY_SOL, capSol * 0.95);
  const buyLamports = BigInt(Math.floor(targetSol * LAMPORTS));
  if (buyLamports < 15_000_000n) return null;
  return { mint: c.mint, score, buyLamports };
}

export function decide(state: BotState, batch: Batch): OrderInput[] {
  if (firstBatchSlot === null) firstBatchSlot = batch.slot;
  const elapsed = batch.slot - firstBatchSlot;

  // Reconcile pending orders from fills: a filled buy starts the holding
  // clock, a filled sell frees the mint (with cooldown), failures just
  // clear the pending flag so a later batch may retry.
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      buyPending.delete(f.mint);
      if (f.status === 'filled') {
        heldMeta.set(f.mint, { entrySlot: batch.slot, peakPnl: 0 });
        if (!enteredMints.has(f.mint)) {
          enteredMints.add(f.mint);
          distinctEntered += 1;
        }
      }
    } else {
      sellPending.delete(f.mint);
      if (f.status === 'filled') {
        heldMeta.delete(f.mint);
        const c = coins.get(f.mint);
        if (c) c.lastExitSlot = batch.slot;
      }
    }
  }

  const traded = ingest(batch);
  const orders: OrderInput[] = exitOrders(state, batch);

  // Guardrail pacing: 20 distinct round trips are required. If the window
  // is well advanced and we are short, loosen entry filters step by step
  // rather than failing the bar; early on, stay selective.
  let loosen = 0;
  if (elapsed > 20_000 && distinctEntered < 24) loosen = 0.5;
  if (elapsed > 34_000 && distinctEntered < 22) loosen = 1;
  if (elapsed > 44_000 && distinctEntered < 20) loosen = 1.6;

  // Near the end of a 6h window (~54k slots) new entries have no time to
  // relay; only take them if the distinct-coin bar is still unmet.
  const lateWindow = elapsed > 51_000 && distinctEntered >= 20;

  const freeSlots =
    state.hello.caps.max_open_positions - state.committedPositionCount();
  if (!lateWindow && freeSlots > 0) {
    const candidates: Candidate[] = [];
    for (const mint of traded) {
      const c = coins.get(mint);
      if (!c) continue;
      const cand = scoreCandidate(state, c, batch.slot, loosen);
      if (cand) candidates.push(cand);
    }
    candidates.sort((a, b) =>
      b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );
    let freeCash = state.freeCashLamports();
    let taken = 0;
    for (const cand of candidates) {
      if (taken >= freeSlots || orders.length >= 12) break;
      if (cand.buyLamports > freeCash) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.buyLamports,
        max_slippage_bps: 1200,
      });
      buyPending.add(cand.mint);
      const c = coins.get(cand.mint);
      if (c) {
        c.entries += 1;
        c.lastEntrySlot = batch.slot;
      }
      freeCash -= cand.buyLamports + state.txFeeLamports();
      taken += 1;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}
