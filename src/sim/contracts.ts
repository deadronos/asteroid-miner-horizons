// Station contracts: seeded offer generation, progress tracking, escort
// shuttle progression, faction reputation and timers. Rolls draw from the
// board's own RNG stream so contract offers never shift run.rng.

import { chance, makeRng, next, pick, range, type Rng } from '../core/rng';
import { distSq, fromAngle, hypot2 } from '../core/vec';
import {
  CONTRACTS,
  CONTRACT_KINDS,
  FACTIONS,
  clampReputation,
  emptyReputation,
  reputationBonusData,
  reputationRewardMul,
  reputationTimeMul,
  type ContractKind,
  type FactionId,
  type FactionReputation,
} from '../data/contracts';
import { CREDITS_PER_VALUE } from '../data/market';
import {
  credit,
  formatCost,
  RESOURCE_INFO,
  walletValue,
  type Cost,
  type RefinedResource,
  type Resource,
} from '../data/resources';
import type { RockTrait } from '../data/traits';
import { TUNING } from '../data/tuning';
import type { SimIndex } from './index';
import { isAlive, shipStats } from './ships';
import type { Contract, ContractBoard, EscortRoute, GameState, Profile, RockSize, StarSystem } from './types';

const DELIVER_KINDS: ReadonlySet<ContractKind> = new Set(['deliverOre', 'deliverIce', 'deliverCrystal']);

/** Picks one item from non-empty `items` with probability proportional to `weight(item)`. */
function pickWeighted<T>(rng: Rng, items: readonly T[], weight: (item: T) => number): T {
  let total = 0;
  for (let i = 0; i < items.length; i++) total += Math.max(0, weight(items[i]!));
  if (total <= 0) return pick(rng, items);
  let r = next(rng) * total;
  for (let i = 0; i < items.length - 1; i++) {
    r -= Math.max(0, weight(items[i]!));
    if (r < 0) return items[i]!;
  }
  return items[items.length - 1]!;
}

/** Fresh board with an RNG stream derived from the run seed and system number. */
export function newBoard(seed: number, system: number): ContractBoard {
  return {
    rng: makeRng((seed ^ 0x5bd1e995) + system * 104729),
    nextId: 1,
    offers: [],
    active: null,
    completed: 0,
    failed: 0,
    rewardValue: 0,
  };
}

/** Shifts `profile.reputation[faction]` by `delta`, clamped to [0, MAX_REPUTATION], returning the applied change. */
export function adjustReputation(profile: Profile, faction: FactionId, delta: number): number {
  const prev = profile.reputation[faction] ?? 0;
  const nextRep = clampReputation(prev + delta);
  profile.reputation[faction] = nextRep;
  return nextRep - prev;
}

/**
 * Reward for completing `target` units of `kind` at faction standing `rep`, split evenly by
 * value over pay resources (or unscaled market credits for trade contracts so sell+bonus < buy holds).
 */
export function contractReward(
  kind: ContractKind,
  target: number,
  rep = 0,
): { reward: Cost; credits: number; data: number } {
  const def = CONTRACTS[kind];
  const unitValue =
    def.resource !== undefined ? RESOURCE_INFO[def.resource].value : (def.unitValue ?? TUNING.contractRockValue);
  const data = def.data + reputationBonusData(rep);
  if (def.trade) {
    const credits = Math.max(1, Math.round(target * unitValue * CREDITS_PER_VALUE * TUNING.contractTradeRewardMul));
    return { reward: {}, credits, data };
  }
  const share = (target * unitValue * TUNING.contractRewardMul * reputationRewardMul(rep)) / def.pays.length;
  const reward: Cost = {};
  for (const r of def.pays) reward[r] = Math.round(share / RESOURCE_INFO[r].value);
  return { reward, credits: 0, data };
}

/**
 * Roll one offer for `system`, consuming only `board.rng` and `board.nextId`.
 * Kinds already offered or active are skipped while any other kind is eligible.
 * Faction reputation weights contractor selection and boosts rewards, timers and HD.
 */
export function rollContract(
  board: ContractBoard,
  system: number,
  reputation: Partial<FactionReputation> = emptyReputation(),
  allowBounty = true,
): Contract {
  const eligible = CONTRACT_KINDS.filter(
    (k) => CONTRACTS[k].minSystem <= system && (allowBounty || k !== 'clearRaiders'),
  );
  const taken = new Set(board.offers.map((o) => o.kind));
  if (board.active) taken.add(board.active.kind);
  const fresh = eligible.filter((k) => !taken.has(k));
  const pool = fresh.length > 0 ? fresh : eligible;
  const kind = pickWeighted(board.rng, pool, (k) => {
    let best = 0;
    for (const f of CONTRACTS[k].factions) best = Math.max(best, clampReputation(reputation[f] ?? 0));
    return 1 + best * 0.2;
  });
  const def = CONTRACTS[kind];
  const faction =
    def.factions.length === 1
      ? def.factions[0]!
      : pickWeighted(board.rng, def.factions, (f) => 1 + clampReputation(reputation[f] ?? 0) * 0.35);
  const rep = clampReputation(reputation[faction] ?? 0);
  const target = Math.round(def.base * TUNING.contractGrowth ** (system - 1));
  const timeLimit = Math.round(def.timeLimit * reputationTimeMul(rep));
  const { reward, credits, data } = contractReward(kind, target, rep);
  return {
    id: board.nextId++,
    kind,
    faction,
    target,
    progress: 0,
    timeLimit,
    timeLeft: TUNING.contractOfferTtl,
    reward,
    ...(credits > 0 ? { credits } : {}),
    data,
  };
}

/** Top the board up to the target number of offers. */
export function fillBoard(
  board: ContractBoard,
  system: number,
  reputation: Partial<FactionReputation> = emptyReputation(),
  allowBounty = true,
): void {
  while (board.offers.length < TUNING.contractOffers)
    board.offers.push(rollContract(board, system, reputation, allowBounty));
}

/** Builds a shuttle escort route from the station into a belt, clear of the star, drawing only from `board.rng`. */
export function initEscortRoute(board: ContractBoard, system: StarSystem): EscortRoute {
  const belt = pick(board.rng, system.belts);
  const side = chance(board.rng, 0.5) ? 1 : -1;
  const angle = system.station.angle + side * range(board.rng, 0.35, 0.9);
  const radius = range(board.rng, belt.inner, belt.outer);
  return {
    pos: { ...system.station.pos },
    waypoint: fromAngle(angle, radius),
    outbound: true,
  };
}

/** True while an active escort contract has an alive armed ship within `TUNING.escortRange` of the shuttle. */
export function escortInRange(state: GameState, index?: SimIndex): boolean {
  const c = state.run.contracts.active;
  if (c?.kind !== 'escort' || !c.escort) return false;
  const rangeSq = TUNING.escortRange * TUNING.escortRange;
  const ships = state.run.ships;
  for (let i = 0; i < ships.length; i++) {
    const ship = ships[i]!;
    if (!isAlive(ship)) continue;
    const dps = index ? (index.stats.get(ship.id)?.dps ?? 0) : shipStats(ship, state.profile).dps;
    if (dps <= 0) continue;
    if (distSq(ship.pos, c.escort.pos) <= rangeSq) return true;
  }
  return false;
}

/** A finished action the sim reports so a matching active contract can count it. */
export type ContractEvent =
  | { t: 'deliver'; resource: Resource; amount: number }
  | { t: 'trade'; resource: Resource; amount: number }
  | { t: 'break'; size: RockSize; trait?: RockTrait; comet?: true }
  | { t: 'refine'; resource: RefinedResource; amount: number }
  | { t: 'survey'; amount: number }
  | { t: 'escort'; amount: number }
  | { t: 'kill' };

/**
 * Adds one sim event to the active contract's progress when it matches. Payout
 * is not done here: `updateContracts` checks completion in one place.
 */
export function contractProgress(state: GameState, ev: ContractEvent): void {
  const c = state.run.contracts.active;
  if (!c) return;
  const def = CONTRACTS[c.kind];
  if (ev.t === 'deliver') {
    if (!DELIVER_KINDS.has(c.kind) || def.resource !== ev.resource) return;
    c.progress += ev.amount;
  } else if (ev.t === 'trade') {
    if (!def.trade || def.resource !== ev.resource) return;
    c.progress += ev.amount;
  } else if (ev.t === 'refine') {
    if (c.kind !== 'supplyRefined' || CONTRACTS[c.kind].resource !== ev.resource) return;
    c.progress += ev.amount;
  } else if (ev.t === 'break') {
    if (c.kind === 'breakLarge' && ev.size === 0) c.progress += 1;
    else if (c.kind === 'hazardBounty' && (ev.trait === 'volatile' || ev.comet)) c.progress += 1;
  } else if (ev.t === 'survey') {
    if (c.kind === 'surveyScan') c.progress += ev.amount;
  } else if (ev.t === 'escort') {
    if (c.kind === 'escort') c.progress += ev.amount;
  } else if (ev.t === 'kill') {
    if (c.kind === 'clearRaiders') c.progress += 1;
  }
}

function stepEscort(state: GameState, dt: number, index?: SimIndex): void {
  const c = state.run.contracts.active;
  if (c?.kind !== 'escort' || !c.escort || c.progress >= c.target) return;
  if (!escortInRange(state, index)) return;
  const route = c.escort;
  const goal = route.outbound ? route.waypoint : state.run.system.station.pos;
  const dx = goal.x - route.pos.x;
  const dz = goal.z - route.pos.z;
  const d = hypot2(dx, dz);
  const step = TUNING.escortSpeed * dt;
  if (d <= step || d <= 12) {
    route.pos.x = goal.x;
    route.pos.z = goal.z;
    route.outbound = !route.outbound;
  } else {
    route.pos.x += (dx / d) * step;
    route.pos.z += (dz / d) * step;
  }
  contractProgress(state, { t: 'escort', amount: dt });
}

/** Ages offers and the active contract, advances escort shuttles, and completes or fails the active contract. */
export function updateContracts(state: GameState, dt: number, index?: SimIndex, allowBounty = true): void {
  const { run, profile } = state;
  const board = run.contracts;
  let expired = false;
  for (let i = 0; i < board.offers.length; i++) {
    const o = board.offers[i]!;
    o.timeLeft -= dt;
    if (o.timeLeft <= 0) expired = true;
  }
  if (expired) board.offers = board.offers.filter((o) => o.timeLeft > 0);
  fillBoard(board, run.system.number, profile.reputation, allowBounty);

  const c = board.active;
  if (!c) return;

  stepEscort(state, dt, index);

  // Completion is checked before the timer so a last-tick delivery still counts.
  if (c.progress >= c.target) {
    credit(run.bank, c.reward);
    const gainCredits = c.credits ?? 0;
    if (gainCredits > 0) run.credits += gainCredits;
    profile.data += c.data;
    profile.dataEarned += c.data;
    board.completed++;
    profile.stats.contracts += 1;
    board.rewardValue += walletValue(c.reward);
    const repGain = adjustReputation(profile, c.faction, 1);
    const parts: string[] = [];
    const rw = formatCost(c.reward);
    if (rw !== 'free') parts.push(`+${rw}`);
    if (gainCredits > 0) parts.push(`+${gainCredits} ¤`);
    if (c.data > 0) parts.push(`+${c.data} HD`);
    if (repGain > 0) parts.push(`(+1 ${FACTIONS[c.faction].short} rep)`);
    const bonus = parts.length ? ` ${parts.join(' ')}` : '';
    state.out.log.push({
      level: 'major',
      text: `Contract complete: ${describeContract(c)}.${bonus}`,
      event: 'contractDone',
    });
    board.active = null;
    return;
  }

  c.timeLeft -= dt;
  if (c.timeLeft <= 0) {
    board.failed++;
    const repLoss = adjustReputation(profile, c.faction, -1);
    const repNote = repLoss < 0 ? ` (${FACTIONS[c.faction].short} -1 rep)` : '';
    state.out.log.push({
      level: 'warn',
      text: `Contract failed: ${describeContract(c)}.${repNote}`,
      event: 'contractFail',
    });
    board.active = null;
  }
}

/** Player-facing goal text for a contract. */
export function describeContract(c: Contract): string {
  return CONTRACTS[c.kind].describe(c.target);
}
