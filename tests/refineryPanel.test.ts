import { describe, expect, it } from 'vitest';
import { newGame } from '../src/sim/create';
import { marketPrices } from '../src/sim/market';
import { queueRefine } from '../src/sim/refining';
import { marketQtyCount, marketRowText, refineryKey, stationPanelKey } from '../src/ui/panels/RefineryPanel';

// The panel rebuilds only when this key changes; distinct states must not collide.
describe('refineryKey', () => {
  it('is stable for identical states', () => {
    expect(refineryKey(newGame(7))).toBe(refineryKey(newGame(7)));
  });

  it('distinguishes seeds', () => {
    expect(refineryKey(newGame(7))).not.toBe(refineryKey(newGame(8)));
  });

  it('distinguishes system numbers', () => {
    const a = newGame(7);
    const b = newGame(7);
    b.run.system.number += 1;
    expect(refineryKey(a)).not.toBe(refineryKey(b));
  });

  it('distinguishes queued recipes', () => {
    const a = newGame(7);
    const b = newGame(7);
    queueRefine(a.run, 'alloy', 1);
    queueRefine(b.run, 'fuel', 1);
    expect(refineryKey(a)).not.toBe(refineryKey(b));
  });

  it('distinguishes job totals', () => {
    const a = newGame(7);
    const b = newGame(7);
    queueRefine(a.run, 'alloy', 1);
    queueRefine(b.run, 'alloy', 2);
    expect(refineryKey(a)).not.toBe(refineryKey(b));
  });

  it('is stable for an identical non-empty queue', () => {
    const a = newGame(7);
    const b = newGame(7);
    queueRefine(a.run, 'alloy', 3);
    queueRefine(b.run, 'alloy', 3);
    expect(refineryKey(a)).toBe(refineryKey(b));
  });
});

describe('station market panel helpers', () => {
  it('stationPanelKey separates refinery and market tabs', () => {
    const s = newGame(7);
    expect(stationPanelKey(s, 'refinery')).not.toBe(stationPanelKey(s, 'market'));
  });

  it('marketRowText formats spread and shift badge', () => {
    const s = newGame(7);
    const p = marketPrices(s.profile.seed, s.run.system).ore;
    const row = marketRowText(p);
    expect(row.spread).toBe(`Buy ${p.buy}¤ · Sell ${p.sell}¤`);
  });

  it('marketQtyCount resolves fixed and max quantities', () => {
    const s = newGame(7);
    const p = marketPrices(s.profile.seed, s.run.system).ore;
    s.run.credits = p.buy * 4;
    s.run.bank.ore = 9;
    expect(marketQtyCount(s, 'ore', 'buy', 10)).toBe(10);
    expect(marketQtyCount(s, 'ore', 'buy', 'max')).toBe(4);
    expect(marketQtyCount(s, 'ore', 'sell', 'max')).toBe(9);
  });
});
