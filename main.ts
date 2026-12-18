// Breadth-gated risk-adjusted momentum rotation for hourly Solana bars.
//
// Idea: in a 72-bar forward window there is no time to learn a regime, so
// the bot only ever asks three questions every 12 bars:
//   1. Which assets are actually trending?  Score = blended 6h/12h/24h
//      log-return, divided by realised hourly volatility, so a calm
//      steady climber outranks a coin that merely spiked once.
//   2. Is the tape broad or hostile?  If fewer than half the universe
//      has a positive 12h return, exposure is halved (cash brake); if
//      almost nothing is positive, it holds only the single strongest
//      asset at a small weight instead of forcing trades.
//   3. Has a held asset broken?  A position down 10% from its entry cost
//      or 12% from its peak close since entry is sold at the next
//      decision bar, whatever the rotation says (drawdown guardrail).
//
// It holds at most 3 assets, each capped by the harness weight cap,
// rebalances every 12 bars, sells before it buys (sale proceeds only
// land at the next open), and never reads the clock or randomness:
// two runs on the same bars produce byte-identical orders.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REVIEW_EVERY = 12; // bars between rotation reviews (6 churned: fees ate the edge)
const MAX_HELD = 3;
const STOP_FROM_COST = -0.1;
const STOP_FROM_PEAK = -0.12;
/** A challenger must beat a held asset's score by this margin to displace it. */
const HYSTERESIS = 0.6;
const SLIPPAGE_BPS = 300; // generous vs the 5bp model, still bounds a gap
// Liquid majors used only for the very first allocation, before any
// history exists to rank on; rotation takes over from bar 12.
const SEED_ASSETS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];

/** Close history per symbol, one entry per batch (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Peak close seen since each held symbol was (last) bought. */
const peakSinceEntry = new Map<string, number>();
/** Symbols chosen at a review whose buys wait for sale proceeds. */
let pendingBuys: string[] | null = null;
/** Exposure fraction decided at the last review (1, 0.5 or 0.25). */
let exposure = 1;

function logReturn(hist: (number | null)[], seq: number, lookback: number): number | null {
  const now = hist[seq];
  const then = hist[Math.max(0, seq - lookback)];
  if (now == null || then == null || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(hist: (number | null)[], seq: number, window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, seq - window + 1); i <= seq; i++) {
    const a = hist[i - 1];
    const b = hist[i];
    if (a != null && b != null && a > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.02; // neutral prior before enough bars
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const varSum = rets.reduce((s, r) => s + (r - mean) ** 2, 0);
  return Math.max(0.002, Math.sqrt(varSum / rets.length));
}

/** Risk-adjusted momentum score; higher is a stronger, calmer uptrend. */
function score(symbol: string, seq: number): number | null {
  const hist = closes.get(symbol);
  if (!hist) return null;
  const r6 = logReturn(hist, seq, 6);
  const r12 = logReturn(hist, seq, 12);
  const r24 = logReturn(hist, seq, 24);
  if (r6 == null || r12 == null) return null;
  const blended = 0.5 * r6 + 0.35 * r12 + 0.15 * (r24 ?? r12);
  // Penalise a fresh reversal: last 2 bars against the trend cut the score.
  const r2 = logReturn(hist, seq, 2) ?? 0;
  const reversal = r2 < 0 ? r2 * 0.5 : 0;
  return (blended + reversal) / hourlyVol(hist, seq, 24);
}

function ranked(state: BarsState, seq: number): { symbol: string; score: number; r12: number }[] {
  const out: { symbol: string; score: number; r12: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol, seq);
    const hist = closes.get(symbol);
    const r12 = hist ? logReturn(hist, seq, 12) : null;
    if (s != null && r12 != null && state.close(symbol) != null) out.push({ symbol, score: s, r12 });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = MAX_HELD - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) != null).slice(0, Math.max(0, room));
  if (coming.length === 0 || state.cash <= 0n) return [];
  // Spend the exposure fraction of equity, split evenly, weight-capped.
  const targetSpend = (state.equity * BigInt(Math.round(exposure * 1000))) / 1000n;
  const alreadyHeld = state.equity - state.cash;
  const budget = targetSpend > alreadyHeld ? targetSpend - alreadyHeld : 0n;
  const spendable = budget < state.cash ? budget : state.cash;
  const even = spendable / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: SLIPPAGE_BPS,
  }));
}

function brokenPositions(state: BarsState): string[] {
  const broken: string[] = [];
  for (const [symbol, pos] of state.positions) {
    const close = state.close(symbol);
    if (close == null || pos.cost <= 0n) continue;
    const value = state.value(symbol, pos.qty);
    const fromCost = Number(value) / Number(pos.cost) - 1;
    const hist = closes.get(symbol);
    const now = hist?.[state.seq] ?? null;
    const peak = peakSinceEntry.get(symbol);
    const fromPeak = now != null && peak != null && peak > 0 ? now / peak - 1 : 0;
    if (fromCost <= STOP_FROM_COST || fromPeak <= STOP_FROM_PEAK) broken.push(symbol);
  }
  return broken;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      const meta = state.symbols.get(symbol);
      hist.push(c == null || !meta ? null : Number(c) / 10 ** meta.price_scale);
      closes.set(symbol, hist);
      const last = hist[hist.length - 1];
      if (state.positions.has(symbol) && last != null) {
        peakSinceEntry.set(symbol, Math.max(peakSinceEntry.get(symbol) ?? last, last));
      }
    }
    if (state.warmingUp) return [];

    // Buys deferred from a review whose sells have now settled.
    if (pendingBuys !== null) {
      const orders = buys(state, pendingBuys);
      pendingBuys = null;
      for (const o of orders) peakSinceEntry.delete(o.symbol);
      return orders;
    }

    // First tradable bar: seed with liquid majors so the book is never
    // idle while history builds; rotation replaces them from bar 12.
    if (state.positions.size === 0 && batch.seq < REVIEW_EVERY) {
      exposure = 0.6;
      const seed = SEED_ASSETS.filter((s) => state.close(s) != null).slice(0, MAX_HELD + 1);
      // buys() caps held count at MAX_HELD; seed 3 of the majors.
      return buys(state, seed.slice(0, MAX_HELD));
    }

    const isReview = batch.seq > 0 && batch.seq % REVIEW_EVERY === 0;
    const broken = brokenPositions(state);
    if (!isReview && broken.length === 0) return [];

    const board = ranked(state, batch.seq);
    const positive = board.filter((x) => x.r12 > 0).length;
    const breadth = board.length === 0 ? 0 : positive / board.length;
    exposure = breadth >= 0.5 ? 0.95 : breadth >= 0.3 ? 0.45 : 0.2;

    const slots = exposure <= 0.25 ? 1 : MAX_HELD;
    const leaders = board.filter((x) => x.score > 0).slice(0, slots);
    // Hysteresis: keep a held asset that is still trending unless the
    // weakest leader beats it clearly -- swapping near-equal names only
    // pays the 10bp fee and the spread twice.
    const want: string[] = [];
    for (const symbol of state.positions.keys()) {
      const mine = board.find((x) => x.symbol === symbol);
      if (!mine || mine.score <= 0 || broken.includes(symbol)) continue;
      const weakestLeader = leaders[leaders.length - 1];
      if (leaders.some((x) => x.symbol === symbol) || !weakestLeader || weakestLeader.score - mine.score < HYSTERESIS) {
        want.push(symbol);
      }
    }
    for (const x of leaders) {
      if (want.length >= slots) break;
      if (!want.includes(x.symbol)) want.push(x.symbol);
    }
    // Never sit in pure cash after the seed if anything trends at all:
    // keep the single strongest asset even on a hostile tape.
    if (want.length === 0 && board.length > 0) want.push(board[0]!.symbol);

    const sellSymbols = new Set<string>(broken);
    if (isReview) {
      for (const symbol of state.positions.keys()) if (!want.includes(symbol)) sellSymbols.add(symbol);
    }
    const sells: OrderInput[] = [...sellSymbols]
      .filter((s) => state.positions.has(s))
      .map((symbol) => ({
        side: 'sell' as const,
        symbol,
        qty: state.positions.get(symbol)!.qty,
        max_slippage_bps: SLIPPAGE_BPS,
      }));
    for (const s of sellSymbols) peakSinceEntry.delete(s);

    if (sells.length > 0) {
      pendingBuys = want;
      return sells;
    }
    return buys(state, want);
  },
});
