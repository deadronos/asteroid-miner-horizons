// Station contracts: seeded offer generation, progress tracking and timers.
// Rolls draw from the board's own RNG stream so contract offers never shift the
// run's rock/pickup random sequence.

import { makeRng, pick } from '../core/rng';
import { CONTRACTS, CONTRACT_KINDS, type ContractKind } from '../data/contracts';
import { CREDITS_PER_VALUE } from '../data/market';
import { credit, formatCost, RESOURCE_INFO, walletValue, type Cost, type Resource } from '../data/resources';
import { TUNING } from '../data/tuning';
import type { Contract, ContractBoard, GameState, RockSize } from './types';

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

/** Reward for completing `target` units of `kind`, split evenly by value over its pay resources (or credits for trade contracts). */
export function contractReward(kind: ContractKind, target: number): { reward: Cost; credits: number; data: number } {
  const def = CONTRACTS[kind];
  const unitValue = def.resource === undefined ? TUNING.contractRockValue : RESOURCE_INFO[def.resource].value;
  if (def.trade) {
    const credits = Math.max(1, Math.round(target * unitValue * CREDITS_PER_VALUE * TUNING.contractTradeRewardMul));
    return { reward: {}, credits, data: def.data };
  }
  const share = (target * unitValue * TUNING.contractRewardMul) / def.pays.length;
  const reward: Cost = {};
  for (const r of def.pays) reward[r] = Math.round(share / RESOURCE_INFO[r].value);
  return { reward, credits: 0, data: def.data };
}

/**
 * Roll one offer for `system`, consuming only `board.rng` and `board.nextId`.
 * Kinds already offered or active are skipped while any other kind is eligible.
 */
export function rollContract(board: ContractBoard, system: number): Contract {
  const eligible = CONTRACT_KINDS.filter((k) => CONTRACTS[k].minSystem <= system);
  const taken = new Set(board.offers.map((o) => o.kind));
  if (board.active) taken.add(board.active.kind);
  const fresh = eligible.filter((k) => !taken.has(k));
  const kind = pick(board.rng, fresh.length > 0 ? fresh : eligible);
  const def = CONTRACTS[kind];
  const target = Math.round(def.base * TUNING.contractGrowth ** (system - 1));
  const { reward, credits, data } = contractReward(kind, target);
  return {
    id: board.nextId++,
    kind,
    target,
    progress: 0,
    timeLimit: def.timeLimit,
    timeLeft: TUNING.contractOfferTtl,
    reward,
    ...(credits > 0 ? { credits } : {}),
    data,
  };
}

/** Top the board up to the target number of offers. */
export function fillBoard(board: ContractBoard, system: number): void {
  while (board.offers.length < TUNING.contractOffers) board.offers.push(rollContract(board, system));
}

/** A finished action the sim reports so a matching active contract can count it. */
export type ContractEvent =
  | { t: 'deliver'; resource: Resource; amount: number }
  | { t: 'trade'; resource: Resource; amount: number }
  | { t: 'break'; size: RockSize };

/**
 * Adds one sim event to the active contract's progress when it matches. Payout
 * is not done here: `updateContracts` checks completion in one place.
 */
export function contractProgress(state: GameState, ev: ContractEvent): void {
  const c = state.run.contracts.active;
  if (!c) return;
  const def = CONTRACTS[c.kind];
  if (ev.t === 'deliver') {
    if (def.trade || def.resource !== ev.resource) return;
    c.progress += ev.amount;
  } else if (ev.t === 'trade') {
    if (!def.trade || def.resource !== ev.resource) return;
    c.progress += ev.amount;
  } else if (ev.size === 0 && c.kind === 'breakLarge') {
    c.progress += 1;
  }
}

/** Ages offers and the active contract, completing or failing it. Called once per tick. */
export function updateContracts(state: GameState, dt: number): void {
  const { run, profile } = state;
  const board = run.contracts;
  let expired = false;
  for (let i = 0; i < board.offers.length; i++) {
    const o = board.offers[i]!;
    o.timeLeft -= dt;
    if (o.timeLeft <= 0) expired = true;
  }
  if (expired) board.offers = board.offers.filter((o) => o.timeLeft > 0);
  fillBoard(board, run.system.number);

  const c = board.active;
  if (!c) return;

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
    const parts: string[] = [];
    const rw = formatCost(c.reward);
    if (rw !== 'free') parts.push(`+${rw}`);
    if (gainCredits > 0) parts.push(`+${gainCredits} ¤`);
    if (c.data > 0) parts.push(`+${c.data} HD`);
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
    state.out.log.push({
      level: 'warn',
      text: `Contract failed: ${describeContract(c)}.`,
      event: 'contractFail',
    });
    board.active = null;
  }
}

/** Player-facing goal text for a contract. */
export function describeContract(c: Contract): string {
  return CONTRACTS[c.kind].describe(c.target);
}
