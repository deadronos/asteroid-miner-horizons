// Station market: deterministic per-system buy/sell prices derived from
// (seed, system, modifiers) and buy/sell validation and execution. Pure;
// never touches run.rng so market queries and trades never shift rock rolls.

import { makeRng, range } from '../core/rng';
import { CREDITS_PER_VALUE, MARKET_BIAS, MARKET_MUL_MAX, MARKET_MUL_MIN, MARKET_SPREAD } from '../data/market';
import { RECIPES } from '../data/refining';
import { RESOURCES, RESOURCE_INFO, type Resource } from '../data/resources';
import { contractProgress } from './contracts';
import type { GameState, StarSystem } from './types';

export interface GoodPrice {
  readonly buy: number;
  readonly sell: number;
  readonly base: number;
}

export type MarketPrices = Readonly<Record<Resource, GoodPrice>>;

export type MarketSystemKey = Pick<StarSystem, 'name' | 'number' | 'starClass' | 'modifiers'>;

/** Deterministic 32-bit hash of `(seed, system)` for the market RNG stream. */
export function marketSeed(seed: number, system: MarketSystemKey): number {
  let h = (seed ^ 0x4b1d2f93 ^ Math.imul(system.number, 0x9e3779b1)) >>> 0;
  const tag = `${system.name}:${system.starClass}:${system.modifiers.join(',')}`;
  for (let i = 0; i < tag.length; i++) h = Math.imul(h ^ tag.charCodeAt(i), 0x85ebca6b) >>> 0;
  return h;
}

let cachedSeed = -1;
let cachedSys: MarketSystemKey | null = null;
let cachedPrices: MarketPrices | null = null;

/**
 * Per-system buy and sell prices for every resource, derived purely from `(seed, system)`.
 * Enforces strict spread (`1 <= sell < buy`) and refinery anti-arbitrage (`sell(refined) < input * buy(raw)`).
 */
export function marketPrices(seed: number, system: MarketSystemKey): MarketPrices {
  if (cachedPrices && seed === cachedSeed && system === cachedSys) return cachedPrices;

  const rng = makeRng(marketSeed(seed, system));
  const out = {} as Record<Resource, GoodPrice>;

  for (const r of RESOURCES) {
    const base = Math.round(RESOURCE_INFO[r].value * CREDITS_PER_VALUE);
    let mul = MARKET_BIAS[system.starClass][r] ?? 1;
    for (const mod of system.modifiers) mul *= MARKET_BIAS[mod][r] ?? 1;
    mul = Math.min(MARKET_MUL_MAX, Math.max(MARKET_MUL_MIN, mul * range(rng, 0.84, 1.18)));

    const mid = base * mul;
    let sell = Math.max(1, Math.floor(mid * (1 - MARKET_SPREAD)));
    let buy = Math.max(sell + 2, Math.ceil(mid * (1 + MARKET_SPREAD)));

    if (r === 'alloy' || r === 'fuel') {
      const def = RECIPES[r];
      let inputBuyCost = 0;
      for (const inp of RESOURCES) {
        const qty = def.input[inp] ?? 0;
        if (qty > 0) inputBuyCost += qty * out[inp].buy;
      }
      const maxSell = Math.floor(inputBuyCost / def.output) - 1;
      if (sell > maxSell) sell = Math.max(1, maxSell);
      buy = Math.max(sell + 2, buy);
    }

    out[r] = Object.freeze({ buy, sell, base });
  }

  cachedSeed = seed;
  cachedSys = system;
  return (cachedPrices = Object.freeze(out));
}

/** Percentage shift of a good's mid price vs its base price, rounded to whole percent. */
export function priceShiftPct(price: GoodPrice): number {
  return Math.round((((price.buy + price.sell) / 2 - price.base) / price.base) * 100);
}

/** Concise one-line market summary for warp route cards (cheapest buy and highest sell vs base). */
export function marketHighlight(seed: number, system: MarketSystemKey): string {
  const prices = marketPrices(seed, system);
  let low: Resource = 'ore';
  let high: Resource = 'ore';
  for (const r of RESOURCES) {
    const p = prices[r];
    if (p.buy / p.base < prices[low].buy / prices[low].base) low = r;
    if (p.sell / p.base > prices[high].sell / prices[high].base) high = r;
  }
  const tag = (r: Resource): string => {
    const pct = priceShiftPct(prices[r]);
    return `${RESOURCE_INFO[r].icon} ${RESOURCE_INFO[r].name.toLowerCase()} (${pct >= 0 ? '+' : '−'}${Math.abs(pct)}%)`;
  };
  return low === high ? `Market: ${tag(low)}` : `Market: low ${tag(low)} · high ${tag(high)}`;
}

/** Largest whole unit count of `resource` the player's credits can buy right now. */
export const maxBuy = (state: GameState, resource: Resource): number =>
  Math.max(0, Math.floor(state.run.credits / marketPrices(state.profile.seed, state.run.system)[resource].buy));

/** Largest whole unit count of `resource` currently in the station bank to sell. */
export const maxSell = (state: GameState, resource: Resource): number =>
  Math.max(0, Math.floor(state.run.bank[resource] + 1e-9));

function parseCount(resource: unknown, count: number): number | string {
  if (typeof resource !== 'string' || !(RESOURCES as readonly string[]).includes(resource)) return 'Unknown resource.';
  const n = Math.floor(count);
  return !Number.isFinite(n) || n < 1 ? 'Invalid amount.' : n;
}

/** Validates buying `count` units of `resource` without mutating state. */
export function buyBlock(
  state: GameState,
  resource: Resource,
  count: number,
): { n: number; cost: number } | { error: string } {
  const n = parseCount(resource, count);
  if (typeof n === 'string') return { error: n };
  const cost = n * marketPrices(state.profile.seed, state.run.system)[resource].buy;
  if (state.run.credits < cost) return { error: `Need ${cost} ¤ (have ${state.run.credits} ¤).` };
  return { n, cost };
}

/** Validates selling `count` units of `resource` without mutating state. */
export function sellBlock(
  state: GameState,
  resource: Resource,
  count: number,
): { n: number; revenue: number } | { error: string } {
  const n = parseCount(resource, count);
  if (typeof n === 'string') return { error: n };
  if (state.run.bank[resource] + 1e-9 < n) {
    return { error: `Not enough ${RESOURCE_INFO[resource].name.toLowerCase()} in bank.` };
  }
  return { n, revenue: n * marketPrices(state.profile.seed, state.run.system)[resource].sell };
}

/** Buys `count` units of `resource` using `run.credits`, adding to `run.bank`. */
export function buyGood(
  state: GameState,
  resource: Resource,
  count: number,
): { n: number; cost: number } | { error: string } {
  const check = buyBlock(state, resource, count);
  if ('error' in check) return check;
  state.run.credits -= check.cost;
  state.run.bank[resource] += check.n;
  return check;
}

/** Sells `count` units of `resource` from `run.bank`, adding `run.credits` and advancing trade contracts. */
export function sellGood(
  state: GameState,
  resource: Resource,
  count: number,
): { n: number; revenue: number } | { error: string } {
  const check = sellBlock(state, resource, count);
  if ('error' in check) return check;
  state.run.bank[resource] = Math.max(0, state.run.bank[resource] - check.n);
  state.run.credits += check.revenue;
  contractProgress(state, { t: 'trade', resource, amount: check.n });
  return check;
}
