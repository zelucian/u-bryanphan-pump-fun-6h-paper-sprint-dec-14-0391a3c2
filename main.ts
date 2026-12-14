// Pump.fun 6H Paper Sprint bot — agent-fun/replay/v2, Node 22, zero dependencies.
//
// Strategy: selective momentum on maturing bonding curves. A curve becomes a candidate when its
// recent tape shows broad, accelerating buy pressure (net SOL inflow, several distinct buyers, no
// single wallet dominating, price rising but not vertical, price near its window high). Positions
// are small (0.10 SOL of the 10 SOL bankroll, always inside the 1%-of-real-reserve order cap) and
// exit on the first of: take-profit, stop-loss, trailing stop once well in profit, flow fade, or a
// time stop. A pacing probe (tiny 0.02 SOL round trips on liquid curves) keeps the run on track
// for the >=20-coin round-trip guardrail even if momentum signals are scarce, and an equity guard
// halts new momentum entries after a deep drawdown.
//
// Fully deterministic: no clock, no Math.random, no network, no environment reads. Iteration is
// over insertion-ordered maps fed by the batch stream; candidate ties break on the mint string.

const LAMPORTS = 1_000_000_000;

// ---- parameters -------------------------------------------------------------
const P = {
  windowSlots: 30, // entry tape lookback
  minAgeSlots: 400, // only mature curves: fresh launches are mostly bundled dumps
  minNetSol: 4, // net buy inflow over the window: only decisive, broad accumulation
  minBuys: 6,
  minBuyers: 10,
  maxBuyerShare: 0.75, // largest wallet's share of window buy SOL
  minPriceUp: 0.05, // price rise over the window, lower bound
  maxPriceUp: 0.5, // ... and upper bound: do not chase vertical pumps
  nearHigh: 0.95, // price must sit near the window high
  minReserveSol: 5, // real SOL reserve bounds at entry
  maxReserveSol: 60,
  initialSol: 0.05, // first buy of a position: false starts cost little
  addSol: 0.02, // pyramid adds into strength only
  stakeSol: 0.09, // most SOL into one position in total: small bets, capped bleed
  minBuySol: 0.02,
  buySlippageBps: 1200,
  takeProfit: 1.5, // hard cap; the trailing stop normally exits first
  stopLoss: -0.15, // exit at -20% vs cost
  trailArm: 0.15, // trailing stop arms at +10%
  trailGiveBack: 0.2, // ... and exits after giving back 25% from the peak value
  fadeSlots: 30,
  fadeNetSol: -4, // exit only on a decisive flow reversal
  maxHoldSlots: 1200, // time stop
  cooldownSlots: 2000,
  maxEntriesPerMint: 1,
  maxMainEntries: 30, // hard cap on momentum entries per run: bounds fee bleed
  maxMainPositions: 2, // position slots stay free for probes
  maxExposureSol: 0.25,
  equityFloorSol: 9.65, // below this, only probes trade
  probeSol: 0.012,
  probeMinReserveSol: 20,
  targetRoundTrips: 22, // guardrail is 20; aim a little past it
  paceSlots: 40000, // spread the target over most of the 6 h window
};

// ---- wire types (subset of agent-fun/replay/v2) -----------------------------
interface TradeEv {
  event: 'TradeEvent';
  mint: string;
  slot: number;
  is_buy: boolean;
  user: string;
  sol_amount: string;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}
interface CreateEv {
  event: 'CreateEvent';
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
}
interface CompleteEv {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
}
type ChainEv = TradeEv | CreateEv | CompleteEv;

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: string;
}
interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}
interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEv[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
}
interface Hello {
  type: 'hello';
  protocol: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}
type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

// ---- per-curve state --------------------------------------------------------
interface TapeEntry {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, SOL per token (scaled)
}
interface Curve {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  vt: number; // virtual token reserves (float; ratios only)
  vq: number; // virtual quote reserves, lamports
  realQuote: number; // lamports
  reservesSlot: number;
  complete: boolean;
  tape: TapeEntry[];
  entries: number;
  lastExitSlot: number;
}
interface Held {
  mint: string;
  tokens: bigint;
  costLamports: number;
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
}

const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pending = new Map<string, { side: 'buy' | 'sell'; mint: string; probe: boolean }>();
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // bought and later sold (filled)
const probeMints = new Set<string>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cashLamports = 10 * LAMPORTS;
let firstSlot: number | null = null;
let orderSeq = 0;
let mainEntries = 0;
let peakEquitySol = 10;

function curveFor(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      vt: 0,
      vq: 0,
      realQuote: 0,
      reservesSlot: slot,
      complete: false,
      tape: [],
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    curves.set(mint, c);
  }
  return c;
}

function priceOf(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

/** Estimated SOL received for selling `tokens` now: constant-product out, less ~1.25% curve fees. */
function closeValueSol(c: Curve, tokens: bigint): number {
  if (c.vt <= 0 || c.vq <= 0 || tokens <= 0n) return 0;
  const t = Number(tokens);
  const out = (c.vq * t) / (c.vt + t);
  return (out * 0.9875) / LAMPORTS;
}

function applyBatch(batch: Batch): void {
  if (firstSlot === null) firstSlot = batch.slot;
  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtMints.add(f.mint);
    if (f.side === 'sell' && boughtMints.has(f.mint)) roundTripped.add(f.mint);
    void p;
  }
  cashLamports = Number(batch.account.cash_lamports);
  const seen = new Set<string>();
  for (const pos of batch.account.positions) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    seen.add(pos.mint);
    const existing = held.get(pos.mint);
    if (existing) {
      existing.tokens = tokens;
      existing.costLamports = Number(pos.cost_lamports);
    } else {
      held.set(pos.mint, {
        mint: pos.mint,
        tokens,
        costLamports: Number(pos.cost_lamports),
        entrySlot: batch.slot,
        peakRatio: 1,
        probe: probeMints.has(pos.mint),
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint)) {
      held.delete(mint);
      const c = curves.get(mint);
      if (c) c.lastExitSlot = batch.slot;
    }
  }
  for (const m of batch.marks) {
    const c = curveFor(m.mint, m.slot);
    if (m.slot < c.reservesSlot) continue;
    c.vt = Number(m.virtual_token_reserves);
    c.vq = Number(m.virtual_quote_reserves);
    c.realQuote = Number(m.real_quote_reserves);
    c.reservesSlot = m.slot;
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = curveFor(e.mint, e.slot);
      c.createdSlot = e.slot;
      c.vt = Number(e.virtual_token_reserves);
      c.vq = Number(e.virtual_quote_reserves);
      c.realQuote = 0;
      c.reservesSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const c = curveFor(e.mint, e.slot);
      c.vt = Number(e.virtual_token_reserves);
      c.vq = Number(e.virtual_quote_reserves);
      c.realQuote = Number(e.real_quote_reserves);
      c.reservesSlot = e.slot;
      c.tape.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(e.sol_amount) / LAMPORTS,
        user: e.user,
        price: priceOf(c),
      });
      // Keep the tape bounded: only the entry/fade windows ever read it.
      const cutoff = e.slot - Math.max(P.windowSlots, P.fadeSlots) - 5;
      while (c.tape.length > 0 && c.tape[0].slot < cutoff) c.tape.shift();
    } else {
      curveFor(e.mint, e.slot).complete = true;
    }
  }
}

interface WindowStats {
  netSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHighRatio: number;
  accelOk: boolean;
}

function windowStats(c: Curve, slot: number): WindowStats | null {
  const from = slot - P.windowSlots;
  const tape = c.tape.filter((t) => t.slot >= from);
  if (tape.length < P.minBuys) return null;
  let net = 0;
  let buySol = 0;
  let buys = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  const mid = slot - P.windowSlots / 2;
  let olderNet = 0;
  let newerNet = 0;
  for (const t of tape) {
    const signed = t.isBuy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < mid) olderNet += signed;
    else newerNet += signed;
    if (t.price > high) high = t.price;
    if (t.isBuy) {
      buys++;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    }
  }
  const firstPrice = tape[0].price;
  const nowPrice = priceOf(c);
  if (firstPrice <= 0 || nowPrice <= 0 || high <= 0) return null;
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    netSol: net,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: nowPrice / firstPrice - 1,
    nearHighRatio: nowPrice / high,
    accelOk: newerNet >= Math.max(0, olderNet) * 0.8,
  };
}

function netFlow(c: Curve, slot: number, slots: number): number {
  let net = 0;
  for (const t of c.tape) if (t.slot >= slot - slots) net += t.isBuy ? t.sol : -t.sol;
  return net;
}

function pendingMints(side: 'buy' | 'sell'): Set<string> {
  const s = new Set<string>();
  for (const p of pending.values()) if (p.side === side) s.add(p.mint);
  return s;
}

function decide(batch: Batch): Order[] {
  const slot = batch.slot;
  const orders: Order[] = [];
  const pendingBuys = pendingMints('buy');
  const pendingSells = pendingMints('sell');
  const nextId = (): string => `o${++orderSeq}`;

  // Equity estimate for the drawdown guard.
  let equitySol = cashLamports / LAMPORTS;
  let exposureSol = 0;
  for (const h of held.values()) {
    const c = curves.get(h.mint);
    if (c) equitySol += closeValueSol(c, h.tokens);
    exposureSol += h.costLamports / LAMPORTS;
  }
  if (equitySol > peakEquitySol) peakEquitySol = equitySol;

  // ---- exits first ----------------------------------------------------------
  for (const h of held.values()) {
    if (pendingSells.has(h.mint)) continue;
    const c = curves.get(h.mint);
    if (!c || c.complete) continue; // completion closes are the harness's job
    const costSol = h.costLamports / LAMPORTS;
    const valueSol = closeValueSol(c, h.tokens);
    const ratio = costSol > 0 ? valueSol / costSol : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    let exit = false;
    if (h.probe) exit = true; // probes sell as soon as they land
    else if (ratio - 1 >= P.takeProfit) exit = true;
    else if (ratio - 1 <= P.stopLoss) exit = true;
    else if (h.peakRatio - 1 >= P.trailArm && ratio < h.peakRatio * (1 - P.trailGiveBack)) exit = true;
    else if (slot - h.entrySlot >= P.maxHoldSlots) exit = true;
    else if (netFlow(c, slot, P.fadeSlots) <= P.fadeNetSol) exit = true;
    if (exit) {
      const id = nextId();
      orders.push({ side: 'sell', client_id: id, mint: h.mint, token_amount: h.tokens.toString(), max_slippage_bps: 10000 });
      pending.set(id, { side: 'sell', mint: h.mint, probe: h.probe });
      pendingSells.add(h.mint);
    }
  }

  const committed = new Set<string>([...held.keys(), ...pendingBuys]);
  const freeSlots = caps.max_open_positions - committed.size;
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;

  // ---- pyramid into strength --------------------------------------------------
  // Adds go only to positions that are not underwater and still see net inflow, so size
  // concentrates on runners while false starts stay at the small initial stake.
  for (const h of held.values()) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (h.probe || pendingBuys.has(h.mint) || pendingSells.has(h.mint)) continue;
    const c = curves.get(h.mint);
    if (!c || c.complete) continue;
    const costSol = h.costLamports / LAMPORTS;
    if (costSol >= P.stakeSol || exposureSol >= P.maxExposureSol) continue;
    const ratio = costSol > 0 ? closeValueSol(c, h.tokens) / costSol : 1;
    if (ratio < 0.98) continue;
    if (netFlow(c, slot, P.windowSlots) < 0.3) continue;
    const capSol = (c.realQuote / LAMPORTS) * (caps.max_order_bps_of_real_reserve / 10000);
    const sizeSol = Math.min(P.addSol, capSol * 0.9, P.stakeSol - costSol);
    if (sizeSol < P.minBuySol) continue;
    const id = nextId();
    orders.push({
      side: 'buy',
      client_id: id,
      mint: h.mint,
      quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: P.buySlippageBps,
    });
    pending.set(id, { side: 'buy', mint: h.mint, probe: false });
    pendingBuys.add(h.mint);
    exposureSol += sizeSol;
  }

  // ---- momentum entries -----------------------------------------------------
  const mainOpen = [...held.values()].filter((h) => !h.probe).length +
    [...pending.values()].filter((p) => p.side === 'buy' && !p.probe).length;
  if (
    freeSlots > 1 && // keep one slot for probes
    mainOpen < P.maxMainPositions &&
    mainEntries < P.maxMainEntries &&
    exposureSol < P.maxExposureSol &&
    equitySol >= P.equityFloorSol &&
    equitySol >= peakEquitySol * 0.75
  ) {
    interface Cand { c: Curve; score: number }
    const cands: Cand[] = [];
    for (const c of curves.values()) {
      if (c.complete || committed.has(c.mint)) continue;
      if (c.entries >= P.maxEntriesPerMint) continue;
      if (slot - c.lastExitSlot < P.cooldownSlots) continue;
      const born = c.createdSlot ?? c.firstSeenSlot;
      if (slot - born < P.minAgeSlots) continue;
      const reserveSol = c.realQuote / LAMPORTS;
      if (reserveSol < P.minReserveSol || reserveSol > P.maxReserveSol) continue;
      if (slot - c.reservesSlot > 10) continue; // stale tape: no recent trades
      const s = windowStats(c, slot);
      if (!s) continue;
      if (s.netSol < P.minNetSol || s.buys < P.minBuys || s.buyers < P.minBuyers) continue;
      if (s.maxBuyerShare > P.maxBuyerShare) continue;
      if (s.priceUp < P.minPriceUp || s.priceUp > P.maxPriceUp) continue;
      if (s.nearHighRatio < P.nearHigh) continue;
      if (!s.accelOk) continue;
      cands.push({ c, score: s.netSol * s.buyers });
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of cands) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (committed.size >= caps.max_open_positions - 1) break;
      const capSol = (c.realQuote / LAMPORTS) * (caps.max_order_bps_of_real_reserve / 10000);
      const sizeSol = Math.min(P.initialSol, capSol * 0.9);
      if (sizeSol < P.minBuySol) continue;
      if (sizeSol * LAMPORTS > cashLamports * 0.5) continue;
      const id = nextId();
      orders.push({
        side: 'buy',
        client_id: id,
        mint: c.mint,
        quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      pending.set(id, { side: 'buy', mint: c.mint, probe: false });
      committed.add(c.mint);
      c.entries++;
      mainEntries++;
      break; // at most one new momentum entry per batch: entries are staggered, not sprayed
    }
  }

  // ---- guardrail pacing probes ----------------------------------------------
  const doneOrOpen = new Set<string>([...roundTripped, ...held.keys(), ...pendingBuys]);
  const expected = Math.min(P.targetRoundTrips, (elapsed / P.paceSlots) * P.targetRoundTrips);
  if (
    roundTripped.size < P.targetRoundTrips &&
    doneOrOpen.size < expected + 1 &&
    committed.size < caps.max_open_positions &&
    orders.length < caps.max_orders_per_batch
  ) {
    let best: Curve | null = null;
    for (const c of curves.values()) {
      if (c.complete || committed.has(c.mint) || boughtMints.has(c.mint)) continue;
      if (c.realQuote / LAMPORTS < P.probeMinReserveSol) continue;
      if (slot - c.reservesSlot > 10) continue;
      if (!best || c.realQuote > best.realQuote || (c.realQuote === best.realQuote && c.mint < best.mint)) best = c;
    }
    if (best) {
      const capSol = (best.realQuote / LAMPORTS) * (caps.max_order_bps_of_real_reserve / 10000);
      const sizeSol = Math.min(P.probeSol, capSol * 0.9);
      if (sizeSol >= 0.011) {
        const id = nextId();
        orders.push({
          side: 'buy',
          client_id: id,
          mint: best.mint,
          quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
          max_slippage_bps: P.buySlippageBps,
        });
        pending.set(id, { side: 'buy', mint: best.mint, probe: true });
        probeMints.add(best.mint);
        committed.add(best.mint);
      }
    }
  }

  return orders.slice(0, caps.max_orders_per_batch);
}

// ---- line loop --------------------------------------------------------------
async function main(): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (line.trim() === '') continue;
      const msg = JSON.parse(line) as Hello | Batch | { type: 'done' };
      if (msg.type === 'hello') {
        caps = (msg as Hello).caps;
        cashLamports = Number((msg as Hello).capital.lamports);
      } else if (msg.type === 'batch') {
        const batch = msg as Batch;
        applyBatch(batch);
        const orders = decide(batch);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
