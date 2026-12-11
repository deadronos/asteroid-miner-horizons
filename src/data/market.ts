// Station market pricing tables. Pure data: base prices derive from
// RESOURCE_INFO values and shift by star class and system modifiers.

import type { ModifierId } from './modifiers';
import type { Resource } from './resources';

/** Credits per unit of prestige `walletValue` (1 ore = 10 credits). */
export const CREDITS_PER_VALUE = 10;
export const MARKET_SPREAD = 0.14;
export const MARKET_MUL_MIN = 0.65;
export const MARKET_MUL_MAX = 1.45;

/** Star-class and modifier supply/demand multipliers on market mid prices. */
export const MARKET_BIAS: Record<ModifierId | 'M' | 'G' | 'B', Partial<Record<Resource, number>>> = {
  dense: { ore: 0.92, ice: 0.92, alloy: 1.06, crystal: 1.05 },
  metalRich: { ore: 0.84, alloy: 0.88, ice: 1.08 },
  icePoor: { ice: 1.28, fuel: 1.22, ore: 0.94 },
  nebula: { crystal: 0.9, fuel: 1.1, ice: 1.05 },
  M: { ice: 0.93, crystal: 1.07 },
  G: {},
  B: { fuel: 1.08, crystal: 0.92, ore: 0.96 },
};
