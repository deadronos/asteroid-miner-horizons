// Station contract definitions and contractor factions. Pure data: each kind's
// eligibility, contractors, target, timer and reward shape; the sim rolls
// instances of these from its own RNG.

import { RESOURCE_INFO, type Resource } from './resources';
import { TUNING } from './tuning';

export type FactionId = 'foundry' | 'survey' | 'vanguard';

export const FACTION_IDS: readonly FactionId[] = ['foundry', 'survey', 'vanguard'];

export interface FactionDef {
  id: FactionId;
  name: string;
  short: string;
  glyph: string;
}

export const FACTIONS: Record<FactionId, FactionDef> = {
  foundry: { id: 'foundry', name: 'CoreWorks Foundry', short: 'Foundry', glyph: '⚒' },
  survey: { id: 'survey', name: 'Horizon Survey', short: 'Survey', glyph: '◎' },
  vanguard: { id: 'vanguard', name: 'Aegis Vanguard', short: 'Vanguard', glyph: '⚑' },
};

export type FactionReputation = Record<FactionId, number>;

export const MAX_REPUTATION = 10;

export const emptyReputation = (): FactionReputation => ({ foundry: 0, survey: 0, vanguard: 0 });

export const clampReputation = (rep: number): number => Math.max(0, Math.min(MAX_REPUTATION, Math.round(rep)));

export interface ReputationRank {
  tier: number;
  label: string;
}

/** Standing rank for `rep` (0..MAX_REPUTATION). */
export function reputationRank(rep: number): ReputationRank {
  const r = clampReputation(rep);
  if (r >= 8) return { tier: 3, label: 'Honored' };
  if (r >= 5) return { tier: 2, label: 'Allied' };
  if (r >= 2) return { tier: 1, label: 'Trusted' };
  return { tier: 0, label: 'Neutral' };
}

/** Resource reward multiplier granted by standing `rep` (+4% per point, up to +40%). */
export const reputationRewardMul = (rep: number): number => 1 + clampReputation(rep) * 0.04;

/** Contract timer multiplier granted by standing `rep` (+5% per point, up to +50%). */
export const reputationTimeMul = (rep: number): number => 1 + clampReputation(rep) * 0.05;

/** Bonus Horizon Data added to offers once standing reaches Allied (rep >= 5). */
export const reputationBonusData = (rep: number): number => (clampReputation(rep) >= 5 ? 1 : 0);

export type ContractKind =
  | 'deliverOre'
  | 'deliverIce'
  | 'deliverCrystal'
  | 'breakLarge'
  | 'clearRaiders'
  | 'surveyScan'
  | 'supplyRefined'
  | 'hazardBounty'
  | 'escort'
  | 'tradeOre'
  | 'tradeIce'
  | 'tradeAlloy'
  | 'tradeFuel'
  | 'tradeCrystal';
export const CONTRACT_KINDS: readonly ContractKind[] = [
  'deliverOre',
  'deliverIce',
  'deliverCrystal',
  'breakLarge',
  'clearRaiders',
  'surveyScan',
  'supplyRefined',
  'hazardBounty',
  'escort',
  'tradeOre',
  'tradeIce',
  'tradeAlloy',
  'tradeFuel',
  'tradeCrystal',
];

export interface ContractDef {
  kind: ContractKind;
  /** Contractors that can issue this contract kind. */
  factions: readonly FactionId[];
  /** First system number this contract can be offered in. */
  minSystem: number;
  /** Delivered, refined or traded resource; absent for non-resource contracts. */
  resource?: Resource;
  /** Value per unit of `target` when `resource` is absent. */
  unitValue?: number;
  /** True when fulfilled by selling goods on the station market rather than unloading cargo. */
  trade?: true;
  /** Target at system 1 (units, rocks, scans, bounties or seconds); scaled per system. */
  base: number;
  /** Seconds to complete once accepted (before reputation bonus). */
  timeLimit: number;
  /** Resource kind(s) the reward is paid in; split evenly by value (empty for credit-paying trade contracts). */
  pays: readonly Resource[];
  /** Base Horizon Data paid on completion. */
  data: number;
  /** Player-facing goal text, e.g. `Deliver 150 ⬢ ore`. */
  describe: (target: number) => string;
}

/** Goal text for delivering or selling `target` units of one resource. */
const goal =
  (verb: string, resource: Resource) =>
  (target: number): string =>
    `${verb} ${target} ${RESOURCE_INFO[resource].icon} ${RESOURCE_INFO[resource].name.toLowerCase()}`;

const mkTrade = (
  kind: ContractKind,
  factions: readonly FactionId[],
  resource: Resource,
  base: number,
  data = 0,
): ContractDef => ({
  kind,
  factions,
  minSystem: 2,
  resource,
  trade: true,
  base,
  timeLimit: 360,
  pays: [],
  data,
  describe: goal('Sell', resource),
});

export const CONTRACTS: Record<ContractKind, ContractDef> = {
  deliverOre: {
    kind: 'deliverOre',
    factions: ['foundry', 'vanguard'],
    minSystem: 1,
    resource: 'ore',
    base: 150,
    timeLimit: 300,
    pays: ['ice'],
    data: 0,
    describe: goal('Deliver', 'ore'),
  },
  deliverIce: {
    kind: 'deliverIce',
    factions: ['foundry', 'survey'],
    minSystem: 1,
    resource: 'ice',
    base: 90,
    timeLimit: 300,
    pays: ['ore'],
    data: 0,
    describe: goal('Deliver', 'ice'),
  },
  deliverCrystal: {
    kind: 'deliverCrystal',
    factions: ['survey'],
    minSystem: 2,
    resource: 'crystal',
    base: 6,
    timeLimit: 360,
    pays: ['ore', 'ice'],
    data: 1,
    describe: goal('Deliver', 'crystal'),
  },
  breakLarge: {
    kind: 'breakLarge',
    factions: ['foundry', 'vanguard'],
    minSystem: 1,
    unitValue: TUNING.contractRockValue,
    base: 5,
    timeLimit: 360,
    pays: ['ore', 'ice'],
    data: 0,
    describe: (target) => `Break ${target} large asteroids`,
  },
  clearRaiders: {
    kind: 'clearRaiders',
    factions: ['vanguard'],
    minSystem: 2,
    unitValue: 120,
    base: 1,
    timeLimit: 360,
    pays: ['ore', 'ice'],
    data: 1,
    describe: (target) => `Clear ${target} ${target === 1 ? 'raider' : 'raiders'}`,
  },
  surveyScan: {
    kind: 'surveyScan',
    factions: ['survey'],
    minSystem: 1,
    unitValue: TUNING.contractSurveyValue,
    base: 3,
    timeLimit: 300,
    pays: ['ore', 'ice'],
    data: 1,
    describe: (target) => `Run ${target} belt sensor scans`,
  },
  supplyRefined: {
    kind: 'supplyRefined',
    factions: ['foundry'],
    minSystem: 1,
    resource: 'alloy',
    base: 15,
    timeLimit: 300,
    pays: ['ice'],
    data: 0,
    describe: (target) => `Refine ${target} ${RESOURCE_INFO.alloy.icon} alloy`,
  },
  hazardBounty: {
    kind: 'hazardBounty',
    factions: ['vanguard'],
    minSystem: 1,
    unitValue: TUNING.contractBountyValue,
    base: 3,
    timeLimit: 360,
    pays: ['ore', 'ice'],
    data: 0,
    describe: (target) => `Clear ${target} volatile rocks or comets`,
  },
  escort: {
    kind: 'escort',
    factions: ['survey', 'vanguard'],
    minSystem: 1,
    unitValue: TUNING.contractEscortValue,
    base: 25,
    timeLimit: 300,
    pays: ['ore', 'ice'],
    data: 0,
    describe: (target) => `Escort shuttle for ${target}s`,
  },
  tradeOre: mkTrade('tradeOre', ['foundry', 'vanguard'], 'ore', 80),
  tradeIce: mkTrade('tradeIce', ['foundry', 'survey'], 'ice', 50),
  tradeAlloy: mkTrade('tradeAlloy', ['foundry'], 'alloy', 18),
  tradeFuel: mkTrade('tradeFuel', ['foundry', 'survey'], 'fuel', 10),
  tradeCrystal: mkTrade('tradeCrystal', ['survey'], 'crystal', 6, 1),
};

/** Default contractor for a contract kind (used for legacy save migrations). */
export const defaultFaction = (kind: ContractKind): FactionId => CONTRACTS[kind]?.factions[0] ?? 'foundry';
