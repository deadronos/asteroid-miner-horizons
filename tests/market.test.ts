import { describe, expect, it } from 'vitest';
import { CREDITS_PER_VALUE } from '../src/data/market';
import { RECIPES } from '../src/data/refining';
import { RESOURCES, RESOURCE_INFO } from '../src/data/resources';
import { TUNING } from '../src/data/tuning';
import { newGame } from '../src/sim/create';
import { generateSystem } from '../src/sim/generate';
import {
  buyBlock,
  buyGood,
  marketHighlight,
  marketPrices,
  maxBuy,
  maxSell,
  sellBlock,
  sellGood,
} from '../src/sim/market';

describe('market prices', () => {
  it('derives identical prices deterministically from (seed, system) without touching run.rng', () => {
    const a = newGame(42);
    const b = newGame(42);
    const rngBefore = a.run.rng.s;

    const p1 = marketPrices(a.profile.seed, a.run.system);
    const p2 = marketPrices(b.profile.seed, b.run.system);
    expect(p1).toEqual(p2);
    expect(a.run.rng.s).toBe(rngBefore);
  });

  it('produces distinct prices across candidate warp routes and modifier profiles', () => {
    const seen = new Set<string>();
    for (let route = 0; route < TUNING.warpRoutes; route++) {
      const sys = generateSystem(77, 4, route);
      seen.add(JSON.stringify(marketPrices(77, sys)));
    }
    expect(seen.size).toBe(TUNING.warpRoutes);

    const baseSys = { name: 'Test', number: 3, starClass: 'G' as const, modifiers: [] };
    const icePoorSys = { ...baseSys, modifiers: ['icePoor' as const] };
    expect(marketPrices(10, icePoorSys).ice.buy).toBeGreaterThan(marketPrices(10, baseSys).ice.buy);
  });

  it('enforces strict spread (1 <= sell < buy) and no-arbitrage across 100 seeds × 10 systems × 3 routes', () => {
    for (let seed = 1; seed <= 100; seed++) {
      for (let num = 1; num <= 10; num++) {
        const routes = num === 1 ? 1 : TUNING.warpRoutes;
        for (let route = 0; route < routes; route++) {
          const sys = generateSystem(seed, num, route);
          const prices = marketPrices(seed, sys);
          for (const r of RESOURCES) {
            const p = prices[r];
            expect(p.sell).toBeGreaterThanOrEqual(1);
            expect(p.sell).toBeLessThan(p.buy);
            // Even with a trade contract bonus, buying and selling back cannot mint credits.
            const bonusPerUnit = RESOURCE_INFO[r].value * CREDITS_PER_VALUE * TUNING.contractTradeRewardMul;
            expect(p.sell + bonusPerUnit).toBeLessThan(p.buy);
          }
          // Buying raw inputs, refining, and selling output cannot mint credits.
          expect(prices.alloy.sell).toBeLessThan((RECIPES.alloy.input.ore ?? 0) * prices.ore.buy);
          expect(prices.fuel.sell).toBeLessThan((RECIPES.fuel.input.ice ?? 0) * prices.ice.buy);
        }
      }
    }
  });

  it('cannot mint value via round-trip buying and selling in any system', () => {
    const s = newGame(15);
    const p = marketPrices(s.profile.seed, s.run.system);
    s.run.credits = 1000;
    for (const r of RESOURCES) {
      const before = s.run.credits;
      const buyRes = buyGood(s, r, 5);
      expect('error' in buyRes).toBe(false);
      const sellRes = sellGood(s, r, 5);
      expect('error' in sellRes).toBe(false);
      expect(s.run.credits).toBe(before - 5 * (p[r].buy - p[r].sell));
      expect(s.run.credits).toBeLessThan(before);
    }
  });
});

describe('market queries and execution', () => {
  it('computes maxBuy, maxSell, buyBlock and sellBlock accurately', () => {
    const s = newGame(5);
    const p = marketPrices(s.profile.seed, s.run.system);
    s.run.credits = p.ore.buy * 7 + 1;
    s.run.bank.ore = 12.9;

    expect(maxBuy(s, 'ore')).toBe(7);
    expect(maxSell(s, 'ore')).toBe(12);
    expect(buyBlock(s, 'ore', 7)).toEqual({ n: 7, cost: 7 * p.ore.buy });
    expect('error' in buyBlock(s, 'ore', 8)).toBe(true);
    expect(sellBlock(s, 'ore', 12)).toEqual({ n: 12, revenue: 12 * p.ore.sell });
    expect('error' in sellBlock(s, 'ore', 13)).toBe(true);
  });

  it('summarizes system market extremes in marketHighlight', () => {
    const sys = generateSystem(9, 4, 0);
    const text = marketHighlight(9, sys);
    expect(text).toMatch(/^Market: /);
  });
});
