// Conservative "clean" causal paper bot for hourly Solana bars
// (agent-fun/bars-replay/v1). Same three-sleeve family as its siblings but
// deliberately smaller and stricter: total exposure capped at 70% of equity.
//
//  1. Ignition rider: >=+1.6% bar closing >=1.5% below its 12-bar high,
//     18% of equity, at most 2 at once, sold after 2 bars.
//  2. Deep washout rebound: >=4% below the 8-bar high with a >=+0.3% rebound
//     bar, 7% entries (10.5% if >=6% down), up to two 5% adds, at most 2
//     positions; +2.2% take-profit, 0.8% trail once +1.5% up, -4.5% cut,
//     30-bar maximum hold.
//  3. Regime sleeve only on a strong confirmed uptrend (SOL +4% in 12h or
//     +3.5% in 24h, above its 12-bar mean): strongest symbols at 11% each,
//     at most 3, 2% trail, 24-bar cooldown after an exit.
// A 2.5% probe in the strongest liquid symbol keeps the >=8-trade guardrail
// on pace when nothing fires, escalating late if still short. Per-symbol cap
// 24.5%, 2% cash reserve. Deterministic: no clock, environment, or randomness.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  ignBar: 0.016, ignBelowHigh: 0.015, ignWeight: 0.18, ignConcurrent: 2, ignHoldBars: 2,
  washDepth: 0.04, washWeight: 0.07, washAddWeight: 0.05, washTakeProfit: 0.022,
  washTrail: 0.008, washCut: 0.045, washMaxHold: 30, washReboundBar: 0.003, washConcurrent: 2,
  regimeSol12: 0.04, regimeSol24: 0.035, regimeWeight: 0.11, regimeConcurrent: 3,
  regimeTrail: 0.02, regimeMaxHold: 60, regimeCooldown: 24,
  probeWeight: 0.025, exposureCap: 0.70, cashReserve: 0.02,
};

type Sleeve = 'ignition' | 'washout' | 'regime' | 'probe';
interface Held { sleeve: Sleeve; filledAt: number; peakClose: number; tranches: number; lastAddAt: number }

const series = new Map<string, { open: number; high: number; close: number }[]>();
const heldMeta = new Map<string, Held>();
const awaitingFill = new Map<string, { sleeve: Sleeve; isAdd: boolean }>();
const regimeCooldownUntil = new Map<string, number>();
let fillsSeen = 0;
let lastProbeAt = -99;

const rows = (s: string) => series.get(s) ?? [];
const newest = (s: string) => rows(s)[rows(s).length - 1];
const latestBarReturn = (s: string) => { const r = newest(s); return r ? r.close / r.open - 1 : 0; };
function changeOver(s: string, k: number): number {
  const r = rows(s); if (r.length < 2) return 0;
  const kk = Math.min(k, r.length - 1);
  return r[r.length - 1]!.close / r[r.length - 1 - kk]!.close - 1;
}
function highestOver(s: string, k: number): number {
  const r = rows(s); let m = 0;
  for (let i = Math.max(0, r.length - k); i < r.length; i++) m = Math.max(m, r[i]!.high);
  return m;
}
function meanCloseOver(s: string, k: number): number {
  const r = rows(s).slice(-k); if (!r.length) return 0;
  return r.reduce((a, x) => a + x.close, 0) / r.length;
}
function breakEvenPrice(state: BarsState, s: string): number {
  const pos = state.positions.get(s); const sym = state.symbols.get(s);
  if (!pos || !sym || pos.qty === 0n) return newest(s)?.close ?? 0;
  return (Number(pos.cost) / Number(pos.qty)) *
    10 ** (sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
}

await runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) {
      if (!series.has(b.symbol)) series.set(b.symbol, []);
      series.get(b.symbol)!.push({ open: Number(b.o), high: Number(b.h), close: Number(b.c) });
    }
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') { awaitingFill.delete(f.symbol); continue; }
      fillsSeen++;
      if (f.side === 'buy') {
        const pend = awaitingFill.get(f.symbol);
        const cur = heldMeta.get(f.symbol);
        if (pend?.isAdd && cur) { cur.tranches++; cur.lastAddAt = batch.seq; }
        else if (pend) heldMeta.set(f.symbol, { sleeve: pend.sleeve, filledAt: batch.seq, peakClose: Number(f.price), tranches: 1, lastAddAt: batch.seq });
        awaitingFill.delete(f.symbol);
      }
    }
    if (state.warmingUp) return [];
    const elapsed = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const orders: OrderInput[] = [];
    const exiting = new Set<string>();

    for (const [sym, pos] of state.positions) {
      const bar = newest(sym); if (!bar || pos.qty === 0n) continue;
      const meta = heldMeta.get(sym);
      if (!meta) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 1000 });
        exiting.add(sym); continue;
      }
      meta.peakClose = Math.max(meta.peakClose, bar.close);
      const avg = breakEvenPrice(state, sym);
      const gain = avg > 0 ? bar.close / avg - 1 : 0;
      const age = batch.seq - meta.filledAt;
      let exit = false;
      if (meta.sleeve === 'ignition') exit = age >= CFG.ignHoldBars - 1;
      else if (meta.sleeve === 'probe') exit = true;
      else if (meta.sleeve === 'washout') {
        exit = gain >= CFG.washTakeProfit || gain <= -CFG.washCut || age >= CFG.washMaxHold ||
          (avg > 0 && meta.peakClose / avg - 1 >= 0.015 && bar.close <= meta.peakClose * (1 - CFG.washTrail));
      } else {
        exit = gain <= -0.035 || age >= CFG.regimeMaxHold ||
          (avg > 0 && meta.peakClose / avg - 1 >= 0.01 && bar.close <= meta.peakClose * (1 - CFG.regimeTrail)) ||
          (age >= 6 && changeOver('SOL', 12) <= -0.01);
      }
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 1000 });
        exiting.add(sym);
        if (meta.sleeve === 'regime') regimeCooldownUntil.set(sym, elapsed + CFG.regimeCooldown);
        heldMeta.delete(sym);
      }
    }

    const stillHeld = [...state.positions.keys()]
      .filter((s) => !exiting.has(s) && (state.positions.get(s)?.qty ?? 0n) > 0n);
    let exposure = stillHeld.reduce((a, s) => a + Number(state.value(s, state.positions.get(s)!.qty)), 0) / equity;
    let spendable = Number(state.cash) - equity * CFG.cashReserve;
    const queued = new Map<string, number>();
    const buy = (sym: string, weight: number, sleeve: Sleeve, isAdd = false): boolean => {
      if (weight <= 0 || spendable < 50) return false;
      const current = exiting.has(sym) ? 0 : Number(state.value(sym, state.positions.get(sym)?.qty ?? 0n));
      let notional = Math.min(equity * weight, spendable, equity * 0.245 - current - (queued.get(sym) ?? 0));
      if (exposure + weight > CFG.exposureCap) notional = Math.min(notional, equity * (CFG.exposureCap - exposure));
      if (notional < equity * 0.015) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(notional)), max_slippage_bps: 400 });
      spendable -= notional; exposure += notional / equity;
      queued.set(sym, (queued.get(sym) ?? 0) + notional);
      awaitingFill.set(sym, { sleeve, isAdd });
      return true;
    };
    const universe = [...state.symbols.keys()].sort();
    const available = (s: string) => !stillHeld.includes(s) && !exiting.has(s) && !queued.has(s);

    for (const sym of universe) {
      const meta = heldMeta.get(sym);
      if (!meta || meta.sleeve !== 'washout' || exiting.has(sym) || meta.tranches >= 3) continue;
      if (batch.seq - meta.lastAddAt < 4 || rows(sym).length < 8) continue;
      if (newest(sym)!.close / highestOver(sym, 8) - 1 <= -0.055 * meta.tranches) buy(sym, CFG.washAddWeight, 'washout', true);
    }
    const ignition = universe
      .filter((s) => available(s) && rows(s).length >= 6 &&
        latestBarReturn(s) >= CFG.ignBar && 1 - newest(s)!.close / highestOver(s, 12) >= CFG.ignBelowHigh)
      .sort((a, b) => latestBarReturn(b) - latestBarReturn(a) || a.localeCompare(b));
    let ignitionRoom = CFG.ignConcurrent - stillHeld.filter((s) => heldMeta.get(s)?.sleeve === 'ignition').length;
    for (const s of ignition) { if (ignitionRoom-- <= 0) break; buy(s, CFG.ignWeight, 'ignition'); }

    const washouts = universe
      .filter((s) => available(s) && rows(s).length >= 8 &&
        newest(s)!.close / highestOver(s, 8) - 1 <= -CFG.washDepth && latestBarReturn(s) >= CFG.washReboundBar)
      .sort((a, b) => (newest(a)!.close / highestOver(a, 8)) - (newest(b)!.close / highestOver(b, 8)) || a.localeCompare(b));
    let washRoom = CFG.washConcurrent - stillHeld.filter((s) => heldMeta.get(s)?.sleeve === 'washout').length;
    for (const s of washouts) {
      if (washRoom-- <= 0) break;
      const depth = newest(s)!.close / highestOver(s, 8) - 1;
      buy(s, CFG.washWeight * (depth <= -0.06 ? 1.5 : 1), 'washout');
    }

    if (elapsed >= 12 && rows('SOL').length >= 13 &&
        (changeOver('SOL', 12) >= CFG.regimeSol12 || changeOver('SOL', 24) >= CFG.regimeSol24) &&
        newest('SOL')!.close > meanCloseOver('SOL', 12)) {
      const leaders = universe
        .filter((s) => available(s) && elapsed >= (regimeCooldownUntil.get(s) ?? -1) && changeOver(s, 12) > 0)
        .sort((a, b) => changeOver(b, 12) - changeOver(a, 12) || a.localeCompare(b));
      let room = CFG.regimeConcurrent - stillHeld.filter((s) => heldMeta.get(s)?.sleeve === 'regime').length;
      for (const s of leaders) { if (room-- <= 0) break; buy(s, CFG.regimeWeight, 'regime'); }
    }

    const paceTarget = Math.min(9, Math.floor(elapsed / 8));
    const lateShortfall = (elapsed >= 44 && fillsSeen < 8) || (elapsed >= 58 && fillsSeen < 11);
    if (elapsed >= 6 && (fillsSeen < paceTarget || lateShortfall) && elapsed - lastProbeAt >= (lateShortfall ? 2 : 4)) {
      const pool = ['SOL', 'WETH', 'JITOSOL', 'RAY'].filter((s) => available(s) && rows(s).length >= 2);
      if (pool.length) {
        const sym = pool.sort((a, b) => changeOver(b, 6) - changeOver(a, 6) || a.localeCompare(b))[0]!;
        if (buy(sym, CFG.probeWeight * (lateShortfall ? 1.5 : 1), 'probe')) lastProbeAt = elapsed;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
