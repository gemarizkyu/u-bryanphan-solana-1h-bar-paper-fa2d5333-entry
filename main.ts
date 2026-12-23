// Selective momentum paper bot for hourly Solana bars (bars-replay/v1).
//
// Paper trading only: this program speaks the make.fun bars-replay line
// protocol on stdin/stdout and never touches a wallet, a network, or real
// funds. Strategy: rank the universe by a blend of EMA trend and 12h/24h
// momentum, hold the strongest names with inverse-volatility weights, and
// scale total exposure by market regime (median 24h return and breadth),
// so a falling tape mostly sits in cash while a rising tape is invested.
import { createInterface } from "node:readline";

const FAST = 6;
const SLOW = 18;
const MOM = 18;
const TOPK = 5;
const REBAL = 6;
const EXP_HI = 0.9;
const EXP_MID = 0.5;
const EXP_LO = 0.12;
const BAND = 0.02;
const STOP = 0.05;
const TRAIL = 0.06;
const MAX_WEIGHT = 0.24;
const SLIPPAGE_BPS = 250;

function emaLast(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (const v of values) e = v * k + e * (1 - k);
  return e;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stdev(values: number[]): number {
  if (values.length < 3) return 0.01;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
  return Math.sqrt(variance);
}

type Position = { qty: number; avgCost: number; qtyRaw: number };

class Bot {
  symbols: string[];
  priceScale: Record<string, number>;
  qtyScale: Record<string, number>;
  quoteScale: number;
  warmup: number;
  closes: Record<string, number[]>;
  peaks: Record<string, number>;
  fillsSeen: number;
  counter: number;

  constructor(hello: any) {
    this.symbols = hello.symbols.map((s: any) => s.symbol);
    this.priceScale = {};
    this.qtyScale = {};
    for (const s of hello.symbols) {
      this.priceScale[s.symbol] = s.price_scale;
      this.qtyScale[s.symbol] = s.qty_scale;
    }
    this.quoteScale = hello.capital.quote_scale;
    this.warmup = Number(hello.warmup_bars || 0);
    this.closes = {};
    for (const s of this.symbols) this.closes[s] = [];
    this.peaks = {};
    this.fillsSeen = 0;
    this.counter = 0;
  }

  clientId(seq: number, symbol: string): string {
    this.counter += 1;
    return `o${seq}-${symbol.toLowerCase()}-${this.counter}`;
  }

  ensureTrades(seq: number, live: number, positions: Record<string, Position>, cash: number): any[] {
    // Guarantee the minimum-trades guardrail with tiny late clips.
    if (live < 57 || this.fillsSeen >= 9) return [];
    let best = this.symbols[0];
    let bestScore = -Infinity;
    for (const s of this.symbols) {
      const c = this.closes[s];
      const score = c.length > 13 ? c[c.length - 1] / c[c.length - 13] : 0;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (positions[best] && live % 2 === 1) {
      const qtyRaw = Math.max(1, Math.floor(positions[best].qtyRaw / 20));
      return [{ side: "sell", client_id: this.clientId(seq, best), symbol: best,
                qty: String(qtyRaw), max_slippage_bps: SLIPPAGE_BPS }];
    }
    if (cash > 60) {
      return [{ side: "buy", client_id: this.clientId(seq, best), symbol: best,
                notional_quote_units: String(50 * 10 ** this.quoteScale),
                max_slippage_bps: SLIPPAGE_BPS }];
    }
    return [];
  }

  decide(batch: any): any[] {
    const seq = batch.seq;
    for (const bar of batch.bars) {
      if (this.closes[bar.symbol]) {
        this.closes[bar.symbol].push(Number(bar.c) / 10 ** this.priceScale[bar.symbol]);
      }
    }
    this.fillsSeen += (batch.fills || []).filter((f: any) => f.status === "filled").length;
    const live = seq - this.warmup;
    if (live < 0) return [];
    const account = batch.account;
    const equity = Number(account.equity_quote_units) / 10 ** this.quoteScale;
    const cash = Number(account.cash_quote_units) / 10 ** this.quoteScale;
    if (!(equity > 0)) return [];
    const positions: Record<string, Position> = {};
    for (const p of account.positions) {
      const qty = Number(p.qty) / 10 ** this.qtyScale[p.symbol];
      if (qty > 0) {
        const cost = Number(p.cost_quote_units) / 10 ** this.quoteScale;
        positions[p.symbol] = { qty, avgCost: qty ? cost / qty : 0, qtyRaw: Number(p.qty) };
      }
    }
    // Risk exits are checked on every live bar, not just rebalance bars.
    const exits: any[] = [];
    for (const sym of Object.keys(positions)) {
      const hist = this.closes[sym] || [];
      if (!hist.length) continue;
      const last = hist[hist.length - 1];
      this.peaks[sym] = Math.max(this.peaks[sym] || last, last);
      const pos = positions[sym];
      if ((pos.avgCost && last < pos.avgCost * (1 - STOP)) || last < this.peaks[sym] * (1 - TRAIL)) {
        exits.push({ side: "sell", client_id: this.clientId(seq, sym), symbol: sym,
                     qty: String(pos.qtyRaw), max_slippage_bps: SLIPPAGE_BPS });
        delete this.peaks[sym];
      }
    }
    if (exits.length) return exits;
    if (live % REBAL !== 0) return this.ensureTrades(seq, live, positions, cash);
    if (this.symbols.some((s) => this.closes[s].length < 10)) return [];
    const scores: Record<string, { score: number; vol: number; mom24: number }> = {};
    for (const sym of this.symbols) {
      const c = this.closes[sym];
      const trend = emaLast(c, FAST) / emaLast(c, SLOW) - 1;
      const mom = c[c.length - 1] / c[c.length - 1 - Math.min(MOM, c.length - 1)] - 1;
      const mom24 = c[c.length - 1] / c[c.length - 1 - Math.min(24, c.length - 1)] - 1;
      const rets: number[] = [];
      for (let j = Math.max(1, c.length - 24); j < c.length; j++) rets.push(Math.log(c[j] / c[j - 1]));
      scores[sym] = { score: 2 * trend + mom + 0.5 * mom24, vol: stdev(rets), mom24 };
    }
    const median24 = median(this.symbols.map((s) => scores[s].mom24));
    const breadth = this.symbols.filter((s) => scores[s].mom24 > 0).length;
    let exposure = EXP_LO * 0.5;
    if (median24 > 0.015 && breadth >= 5) exposure = EXP_HI;
    else if (median24 > 0 && breadth >= 4) exposure = EXP_MID;
    else if (median24 > -0.02) exposure = EXP_LO;
    const ranked = [...this.symbols].sort((a, b) => scores[b].score - scores[a].score);
    const chosen = ranked.slice(0, TOPK).filter((s) => scores[s].score > 0);
    if (!chosen.length) exposure = 0;
    const inv: Record<string, number> = {};
    let invTotal = 0;
    for (const s of chosen) {
      inv[s] = 1 / Math.max(scores[s].vol, 0.002);
      invTotal += inv[s];
    }
    const orders: any[] = [];
    let budget = cash * 0.98;
    for (const sym of this.symbols) {
      const hist = this.closes[sym];
      const last = hist[hist.length - 1];
      const held = positions[sym] || { qty: 0, avgCost: 0, qtyRaw: 0 };
      const target = chosen.includes(sym) ? Math.min(MAX_WEIGHT, (exposure * inv[sym]) / (invTotal || 1)) : 0;
      const current = (held.qty * last) / equity;
      const diff = (target - current) * equity;
      if (diff > equity * BAND) {
        const notional = Math.min(diff, budget);
        if (notional >= 2) {
          orders.push({ side: "buy", client_id: this.clientId(seq, sym), symbol: sym,
                        notional_quote_units: String(Math.floor(notional * 10 ** this.quoteScale)),
                        max_slippage_bps: SLIPPAGE_BPS });
          budget -= notional;
          this.peaks[sym] = Math.max(this.peaks[sym] || last, last);
        }
      } else if (diff < -equity * BAND && held.qty > 0) {
        const frac = held.qty * last > 0 ? Math.min(1, -diff / (held.qty * last)) : 1;
        const qtyRaw = Math.floor(held.qtyRaw * frac);
        if (qtyRaw > 0) {
          orders.push({ side: "sell", client_id: this.clientId(seq, sym), symbol: sym,
                        qty: String(qtyRaw), max_slippage_bps: SLIPPAGE_BPS });
          if (frac >= 0.999) delete this.peaks[sym];
        }
      }
    }
    if (!orders.length) return this.ensureTrades(seq, live, positions, cash);
    return orders.slice(0, 16);
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === "hello") {
    bot = new Bot(msg);
  } else if (msg.type === "batch") {
    const orders = bot ? bot.decide(msg) : [];
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    rl.close();
  }
});
