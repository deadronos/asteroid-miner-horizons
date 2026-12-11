// Station contract definitions. Pure data: each kind's eligibility, target,
// timer and reward shape; the sim rolls instances of these from its own RNG.

import { RESOURCE_INFO, type Resource } from './resources';

export type ContractKind =
  | 'deliverOre'
  | 'deliverIce'
  | 'deliverCrystal'
  | 'breakLarge'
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
  'tradeOre',
  'tradeIce',
  'tradeAlloy',
  'tradeFuel',
  'tradeCrystal',
];

export interface ContractDef {
  kind: ContractKind;
  /** First system number this contract can be offered in. */
  minSystem: number;
  /** Delivered or traded resource; absent for breakLarge. */
  resource?: Resource;
  /** True when fulfilled by selling goods on the station market rather than unloading cargo. */
  trade?: true;
  /** Target at system 1 (units, or rocks for breakLarge); scaled per system. */
  base: number;
  /** Seconds to complete once accepted. */
  timeLimit: number;
  /** Resource kind(s) the reward is paid in; split evenly by value (empty for credit-paying trade contracts). */
  pays: readonly Resource[];
  /** Horizon Data paid on completion. */
  data: number;
  /** Player-facing goal text, e.g. `Deliver 150 ⬢ ore`. */
  describe: (target: number) => string;
}

/** Goal text for delivering or selling `target` units of one resource. */
const goal =
  (verb: string, resource: Resource) =>
  (target: number): string =>
    `${verb} ${target} ${RESOURCE_INFO[resource].icon} ${RESOURCE_INFO[resource].name.toLowerCase()}`;

const mkTrade = (kind: ContractKind, resource: Resource, base: number, data = 0): ContractDef => ({
  kind,
  minSystem: 2,
  resource,
  trade: true,
  base,
  timeLimit: 360,
  pays: [],
  data,
  describe: goal('Sell', resource),
});

const mkDeliver = (
  kind: ContractKind,
  minSystem: number,
  resource: Resource,
  base: number,
  timeLimit: number,
  pays: readonly Resource[],
  data = 0,
): ContractDef => ({
  kind,
  minSystem,
  resource,
  base,
  timeLimit,
  pays,
  data,
  describe: goal('Deliver', resource),
});

export const CONTRACTS: Record<ContractKind, ContractDef> = {
  deliverOre: mkDeliver('deliverOre', 1, 'ore', 150, 300, ['ice']),
  deliverIce: mkDeliver('deliverIce', 1, 'ice', 90, 300, ['ore']),
  deliverCrystal: mkDeliver('deliverCrystal', 2, 'crystal', 6, 360, ['ore', 'ice'], 1),
  breakLarge: {
    kind: 'breakLarge',
    minSystem: 1,
    base: 5,
    timeLimit: 360,
    pays: ['ore', 'ice'],
    data: 0,
    describe: (target) => `Break ${target} large asteroids`,
  },
  tradeOre: mkTrade('tradeOre', 'ore', 80),
  tradeIce: mkTrade('tradeIce', 'ice', 50),
  tradeAlloy: mkTrade('tradeAlloy', 'alloy', 18),
  tradeFuel: mkTrade('tradeFuel', 'fuel', 10),
  tradeCrystal: mkTrade('tradeCrystal', 'crystal', 6, 1),
};
