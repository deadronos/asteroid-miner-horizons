import { describe, expect, it } from 'vitest';
import {
  CONTRACTS,
  CONTRACT_KINDS,
  FACTIONS,
  FACTION_IDS,
  MAX_REPUTATION,
  defaultFaction,
  reputationBonusData,
  reputationRank,
  reputationRewardMul,
  reputationTimeMul,
  type ContractKind,
} from '../src/data/contracts';
import { CREDITS_PER_VALUE } from '../src/data/market';
import { RESOURCES, RESOURCE_INFO, walletValue } from '../src/data/resources';
import { TUNING } from '../src/data/tuning';
import { collectWorldLabels, type WorldLabel } from '../src/render/explorationView';
import { collectBlips, type Blip } from '../src/render/mapBlips';
import type { Command } from '../src/sim/commands';
import {
  contractProgress,
  contractReward,
  describeContract,
  escortInRange,
  fillBoard,
  newBoard,
  rollContract,
  updateContracts,
} from '../src/sim/contracts';
import { newGame } from '../src/sim/create';
import { makeRock } from '../src/sim/generate';
import { SimIndex } from '../src/sim/index';
import { destroyRock } from '../src/sim/mining';
import { sellGood } from '../src/sim/market';
import { queueRefine } from '../src/sim/refining';
import { deserialize, serialize } from '../src/sim/save';
import { flagship } from '../src/sim/ships';
import type { Contract, GameState } from '../src/sim/types';
import { tick } from '../src/sim/update';
import { activeTimerText, factionTag, factionTip, offerMeta, progressLabel } from '../src/ui/panels/ContractsPanel';

const DT = 1 / 60;
const INPUT = { thrust: { x: 0, z: 0 }, commands: [] as Command[] };

/** Puts a hand-built active contract on the board, replacing any existing one. */
function setActive(state: GameState, kind: ContractKind, target: number, faction = defaultFaction(kind)): Contract {
  const { reward, data } = contractReward(kind, target, state.profile.reputation[faction]);
  const c: Contract = {
    id: 999,
    kind,
    faction,
    target,
    progress: 0,
    timeLimit: 300,
    timeLeft: 300,
    reward,
    data,
    ...(kind === 'escort'
      ? {
          escort: {
            pos: { ...state.run.system.station.pos },
            waypoint: { x: state.run.system.station.pos.x + 600, z: state.run.system.station.pos.z },
            outbound: true,
          },
        }
      : {}),
  };
  state.run.contracts.active = c;
  return c;
}

describe('contracts data', () => {
  it('defines a def for every kind, keyed by its own kind', () => {
    for (const kind of CONTRACT_KINDS) {
      expect(CONTRACTS[kind].kind).toBe(kind);
    }
    const keys = Object.keys(CONTRACTS);
    expect(keys).toHaveLength(CONTRACT_KINDS.length);
    for (const key of keys) {
      expect(CONTRACT_KINDS).toContain(key);
    }
  });

  it('gives resource kinds a resource and non-resource kinds a unitValue', () => {
    const resourceKinds: ContractKind[] = [
      'deliverOre',
      'deliverIce',
      'deliverCrystal',
      'supplyRefined',
      'tradeOre',
      'tradeIce',
      'tradeAlloy',
      'tradeFuel',
      'tradeCrystal',
    ];
    const nonResourceKinds = CONTRACT_KINDS.filter((k) => !resourceKinds.includes(k));
    for (const kind of resourceKinds) expect(CONTRACTS[kind].resource).toBeDefined();
    for (const kind of nonResourceKinds) {
      expect(CONTRACTS[kind].resource).toBeUndefined();
      expect(CONTRACTS[kind].unitValue).toBeGreaterThan(0);
    }
  });

  it('assigns at least one known faction to every contract kind', () => {
    for (const kind of CONTRACT_KINDS) {
      expect(CONTRACTS[kind].factions.length).toBeGreaterThan(0);
      for (const f of CONTRACTS[kind].factions) expect(FACTION_IDS).toContain(f);
    }
  });

  it('only offers crystal and raider bounty contracts from system 2', () => {
    expect(CONTRACTS.deliverCrystal.minSystem).toBeGreaterThanOrEqual(2);
    expect(CONTRACTS.clearRaiders.minSystem).toBeGreaterThanOrEqual(2);
  });

  it('describes the target in the goal text for every kind', () => {
    for (const kind of CONTRACT_KINDS) {
      expect(CONTRACTS[kind].describe(6)).toContain('6');
    }
    expect(CONTRACTS.breakLarge.describe(6)).toBe('Break 6 large asteroids');
  });

  it('has a positive timer, target and reward for every kind', () => {
    for (const kind of CONTRACT_KINDS) {
      const def = CONTRACTS[kind];
      expect(def.timeLimit).toBeGreaterThan(0);
      expect(def.base).toBeGreaterThan(0);
      expect(def.pays.length > 0 || Boolean(def.trade)).toBe(true);
    }
  });
});

describe('contract generation', () => {
  it('rolls identical boards from the same seed and system', () => {
    const a = newBoard(123, 2);
    const b = newBoard(123, 2);
    fillBoard(a, 2);
    fillBoard(b, 2);
    expect(a).toEqual(b);
  });

  it('leaves a new run with a full board of offers', () => {
    expect(newGame(1).run.contracts.offers).toHaveLength(TUNING.contractOffers);
  });

  it('never offers a crystal contract in system 1', () => {
    const board = newBoard(1, 1);
    for (let i = 0; i < 200; i++) expect(rollContract(board, 1).kind).not.toBe('deliverCrystal');
  });

  it('never offers the same kind twice on one board while others are eligible', () => {
    for (let seed = 1; seed <= 30; seed++) {
      for (const system of [1, 2, 4]) {
        const board = newBoard(seed, system);
        fillBoard(board, system);
        const kinds = board.offers.map((o) => o.kind);
        expect(new Set(kinds).size).toBe(kinds.length);
      }
    }
  });

  it('skips the active contract kind when refilling the board', () => {
    const state = newGame(3);
    const board = state.run.contracts;
    const active = setActive(state, 'deliverIce', 90);
    board.offers = [];
    fillBoard(board, 2);
    expect(board.offers.map((o) => o.kind)).not.toContain(active.kind);
  });

  it('scales targets by the system growth', () => {
    const board = newBoard(2, 3);
    for (let i = 0; i < 50; i++) {
      const c = rollContract(board, 3);
      expect(c.target).toBe(Math.round(CONTRACTS[c.kind].base * TUNING.contractGrowth ** 2));
    }
  });

  it('prices rewards near contractRewardMul of the target value', () => {
    for (const kind of CONTRACT_KINDS.filter((k) => !CONTRACTS[k].trade)) {
      const def = CONTRACTS[kind];
      const unitValue = def.resource !== undefined ? RESOURCE_INFO[def.resource].value : def.unitValue!;
      const want = def.base * unitValue * TUNING.contractRewardMul;
      const { reward, credits, data } = contractReward(kind, def.base);
      // Each pay resource is rounded to whole units, so its value drifts by at most half a unit.
      const drift = def.pays.reduce((s, r) => s + 0.5 * RESOURCE_INFO[r].value, 0);
      expect(walletValue(reward)).toBeGreaterThanOrEqual(want - drift);
      expect(walletValue(reward)).toBeLessThanOrEqual(want + drift);
      expect(credits).toBe(0);
      expect(data).toBe(def.data);
    }
    for (const kind of CONTRACT_KINDS.filter((k) => CONTRACTS[k].trade)) {
      const def = CONTRACTS[kind];
      const unitValue = RESOURCE_INFO[def.resource!].value;
      const { reward, credits, data } = contractReward(kind, def.base);
      const wantCredits = Math.max(
        1,
        Math.round(def.base * unitValue * CREDITS_PER_VALUE * TUNING.contractTradeRewardMul),
      );
      expect(credits).toBe(wantCredits);
      expect(walletValue(reward)).toBe(0);
      expect(data).toBe(def.data);
    }
  });

  it('prices a rolled contract from its scaled target', () => {
    const board = newBoard(2, 3);
    for (let i = 0; i < 50; i++) {
      const c = rollContract(board, 3);
      expect(c.reward).toEqual(contractReward(c.kind, c.target).reward);
      expect(c.data).toBe(contractReward(c.kind, c.target).data);
    }
  });

  it('keeps rocks and the run rng independent of the board', () => {
    const a = newGame(7);
    const b = newGame(7);
    for (let pass = 0; pass < 2; pass++) {
      b.run.contracts.offers = [];
      fillBoard(b.run.contracts, 1);
      for (let i = 0; i < 50; i++) rollContract(b.run.contracts, 1);
    }
    expect(b.run.rocks).toEqual(a.run.rocks);
    expect(b.run.rng).toEqual(a.run.rng);
    expect(b.run.nextId).toBe(a.run.nextId);

    const input = { thrust: { x: 0, z: 0 }, commands: [] as Command[] };
    const ia = new SimIndex();
    const ib = new SimIndex();
    for (let t = 0; t < 5; t += 1 / 60) {
      tick(a, 1 / 60, input, ia);
      tick(b, 1 / 60, input, ib);
    }
    expect(b.run.rocks).toEqual(a.run.rocks);
    expect(b.run.rng).toEqual(a.run.rng);
  });
});

describe('contract progress', () => {
  it('advances a deliver contract only for its own resource', () => {
    const state = newGame(1);
    const c = setActive(state, 'deliverOre', 100);
    contractProgress(state, { t: 'deliver', resource: 'ore', amount: 25 });
    expect(c.progress).toBe(25);
    contractProgress(state, { t: 'deliver', resource: 'ice', amount: 40 });
    contractProgress(state, { t: 'deliver', resource: 'crystal', amount: 5 });
    expect(c.progress).toBe(25);
  });

  it('advances breakLarge for large rocks only', () => {
    const state = newGame(1);
    const c = setActive(state, 'breakLarge', 6);
    contractProgress(state, { t: 'break', size: 0 });
    contractProgress(state, { t: 'break', size: 0 });
    contractProgress(state, { t: 'break', size: 1 });
    contractProgress(state, { t: 'break', size: 2 });
    expect(c.progress).toBe(2);
  });

  it('advances clearRaiders on kill events only', () => {
    const state = newGame(1);
    const c = setActive(state, 'clearRaiders', 2);
    contractProgress(state, { t: 'break', size: 0 });
    contractProgress(state, { t: 'deliver', resource: 'ore', amount: 10 });
    expect(c.progress).toBe(0);
    contractProgress(state, { t: 'kill' });
    expect(c.progress).toBe(1);
  });

  it('advances supplyRefined only on alloy refining, not ore delivery or fuel refining', () => {
    const state = newGame(1);
    const c = setActive(state, 'supplyRefined', 10);
    contractProgress(state, { t: 'deliver', resource: 'alloy', amount: 10 });
    contractProgress(state, { t: 'refine', resource: 'fuel', amount: 5 });
    expect(c.progress).toBe(0);
    contractProgress(state, { t: 'refine', resource: 'alloy', amount: 4 });
    expect(c.progress).toBe(4);
  });

  it('advances surveyScan on survey events', () => {
    const state = newGame(1);
    const c = setActive(state, 'surveyScan', 3);
    contractProgress(state, { t: 'survey', amount: 1 });
    contractProgress(state, { t: 'deliver', resource: 'ore', amount: 50 });
    expect(c.progress).toBe(1);
  });

  it('advances hazardBounty only on volatile rocks or comets', () => {
    const state = newGame(1);
    const c = setActive(state, 'hazardBounty', 3);
    contractProgress(state, { t: 'break', size: 0 });
    contractProgress(state, { t: 'break', size: 1, trait: 'dense' });
    contractProgress(state, { t: 'break', size: 1, trait: 'magnetic' });
    expect(c.progress).toBe(0);
    contractProgress(state, { t: 'break', size: 1, trait: 'volatile' });
    contractProgress(state, { t: 'break', size: 0, comet: true });
    expect(c.progress).toBe(2);
  });

  it('advances escort on escort events', () => {
    const state = newGame(1);
    const c = setActive(state, 'escort', 25);
    contractProgress(state, { t: 'escort', amount: 5 });
    expect(c.progress).toBe(5);
  });
  it('is a no-op without an active contract', () => {
    const state = newGame(1);
    const before = JSON.stringify(state.run.contracts);
    expect(() => {
      contractProgress(state, { t: 'deliver', resource: 'ore', amount: 10 });
      contractProgress(state, { t: 'break', size: 0 });
      contractProgress(state, { t: 'refine', resource: 'alloy', amount: 5 });
      contractProgress(state, { t: 'survey', amount: 1 });
      contractProgress(state, { t: 'escort', amount: 1 });
    }).not.toThrow();
    expect(state.run.contracts.active).toBeNull();
    expect(JSON.stringify(state.run.contracts)).toBe(before);
  });

  it('ignores events that do not match the active kind', () => {
    const state = newGame(1);
    const c = setActive(state, 'deliverOre', 100);
    contractProgress(state, { t: 'deliver', resource: 'ice', amount: 40 });
    contractProgress(state, { t: 'break', size: 0 });
    contractProgress(state, { t: 'refine', resource: 'alloy', amount: 5 });
    contractProgress(state, { t: 'survey', amount: 2 });
    contractProgress(state, { t: 'escort', amount: 5 });
    expect(c.progress).toBe(0);
  });
});

describe('new contract kinds end-to-end (headless, pay once, save round-trip)', () => {
  it('surveyScan: pings away from station advance and pay once, pings at station do not', () => {
    const s = newGame(7);
    const fs = flagship(s.run);
    const c = setActive(s, 'surveyScan', 2, 'survey');
    c.reward = { ore: 30 };
    c.data = 1;
    const bankBefore = { ...s.run.bank };
    const dataBefore = s.profile.data;

    // Ping at station: does not count toward surveyScan.
    fs.pos = { ...s.run.system.station.pos };
    tick(s, DT, { thrust: { x: 0, z: 0 }, commands: [{ t: 'ping' }] }, new SimIndex());
    expect(c.progress).toBe(0);

    // Move away from station, clear ping cooldown, ping once and round-trip save.
    fs.pos = { x: s.run.system.station.pos.x + TUNING.surveyMinStationDist + 50, z: s.run.system.station.pos.z };
    s.run.exploration.pingCd = 0;
    tick(s, DT, { thrust: { x: 0, z: 0 }, commands: [{ t: 'ping' }] }, new SimIndex());
    expect(c.progress).toBe(1);

    const reloaded = deserialize(serialize(s))!;
    expect(reloaded.run.contracts.active?.progress).toBe(1);

    // Second ping completes and pays once.
    reloaded.run.exploration.pingCd = 0;
    const idx = new SimIndex();
    tick(reloaded, DT, { thrust: { x: 0, z: 0 }, commands: [{ t: 'ping' }] }, idx);
    expect(reloaded.run.contracts.active).toBeNull();
    expect(reloaded.run.contracts.completed).toBe(1);
    expect(reloaded.run.bank.ore).toBeCloseTo(bankBefore.ore + 30, 9);
    expect(reloaded.profile.data).toBe(dataBefore + 1);
    expect(reloaded.profile.reputation.survey).toBe(1);

    tick(reloaded, DT, INPUT, idx);
    expect(reloaded.run.bank.ore).toBeCloseTo(bankBefore.ore + 30, 9);
    expect(reloaded.run.contracts.completed).toBe(1);
  });

  it('supplyRefined: smelting alloy advances, survives save round-trip, and pays once', () => {
    const s = newGame(7);
    s.run.bank.ore = 100;
    const c = setActive(s, 'supplyRefined', 3, 'foundry');
    c.reward = { ice: 25 };
    c.data = 0;
    const iceBefore = s.run.bank.ice;

    expect(queueRefine(s.run, 'alloy', 3)).toEqual({ queued: 3 });
    const idx = new SimIndex();
    // 1 batch of alloy takes 2s -> run 2.5s to finish 1 batch, then save round-trip.
    for (let i = 0; i < 150; i++) tick(s, DT, INPUT, idx);
    expect(s.run.contracts.active?.progress).toBe(1);

    const reloaded = deserialize(serialize(s))!;
    expect(reloaded.run.contracts.active?.progress).toBe(1);

    for (let i = 0; i < 300; i++) tick(reloaded, DT, INPUT, idx);
    expect(reloaded.run.contracts.active).toBeNull();
    expect(reloaded.run.contracts.completed).toBe(1);
    expect(reloaded.run.bank.ice).toBeCloseTo(iceBefore + 25, 9);
    expect(reloaded.profile.reputation.foundry).toBe(1);

    tick(reloaded, DT, INPUT, idx);
    expect(reloaded.run.bank.ice).toBeCloseTo(iceBefore + 25, 9);
  });

  it('hazardBounty: destroying volatile rocks or comets advances, survives save, and pays once', () => {
    const s = newGame(7);
    const c = setActive(s, 'hazardBounty', 2, 'vanguard');
    c.reward = { ore: 40 };
    c.data = 0;
    const oreBefore = s.run.bank.ore;

    const plain = makeRock(s.run, 'ore', 1, { x: 1000, z: 0 }, 10, 0);
    const vol = makeRock(s.run, 'ore', 1, { x: 1200, z: 0 }, 10, 0, 'volatile');
    const comet = makeRock(s.run, 'ice', 0, { x: 1400, z: 0 }, 10, 0);
    comet.comet = true;
    s.run.rocks.push(plain, vol, comet);

    destroyRock(s, plain);
    expect(c.progress).toBe(0);
    destroyRock(s, vol);
    expect(c.progress).toBe(1);

    const reloaded = deserialize(serialize(s))!;
    expect(reloaded.run.contracts.active?.progress).toBe(1);

    const cometCopy = reloaded.run.rocks.find((r) => r.id === comet.id)!;
    destroyRock(reloaded, cometCopy);
    const idx = new SimIndex();
    tick(reloaded, DT, INPUT, idx);
    expect(reloaded.run.contracts.active).toBeNull();
    expect(reloaded.run.contracts.completed).toBe(1);
    expect(reloaded.run.bank.ore).toBeCloseTo(oreBefore + 40, 9);
    expect(reloaded.profile.reputation.vanguard).toBe(1);

    tick(reloaded, DT, INPUT, idx);
    expect(reloaded.run.bank.ore).toBeCloseTo(oreBefore + 40, 9);
  });

  it('escort: shuttle advances when flagship is in range, pauses when away, survives save, and pays once', () => {
    const s = newGame(7);
    const fs = flagship(s.run);
    const c = setActive(s, 'escort', 2, 'survey');
    c.reward = { ore: 35 };
    c.data = 0;
    const oreBefore = s.run.bank.ore;
    const idx = new SimIndex();

    // Flagship far from shuttle: shuttle pauses and progress stays 0.
    fs.pos = { x: c.escort!.pos.x + TUNING.escortRange + 200, z: c.escort!.pos.z };
    const startPos = { ...c.escort!.pos };
    for (let i = 0; i < 60; i++) tick(s, DT, INPUT, idx);
    expect(c.progress).toBe(0);
    expect(c.escort!.pos).toEqual(startPos);
    expect(escortInRange(s, idx)).toBe(false);

    // Move flagship next to shuttle: shuttle advances and round-trips cleanly.
    fs.pos = { ...c.escort!.pos };
    for (let i = 0; i < 60; i++) tick(s, DT, INPUT, idx);
    expect(c.progress).toBeCloseTo(1, 5);
    expect(c.escort!.pos.x).toBeGreaterThan(startPos.x);

    const reloaded = deserialize(serialize(s))!;
    expect(reloaded.run.contracts.active?.escort).toEqual(c.escort);

    // Keep flagship on shuttle until completion.
    for (let i = 0; i < 70; i++) {
      const active = reloaded.run.contracts.active;
      if (active?.escort) flagship(reloaded.run).pos = { ...active.escort.pos };
      tick(reloaded, DT, INPUT, idx);
    }
    expect(reloaded.run.contracts.active).toBeNull();
    expect(reloaded.run.contracts.completed).toBe(1);
    expect(reloaded.run.bank.ore).toBeCloseTo(oreBefore + 35, 9);
    expect(reloaded.profile.reputation.survey).toBe(1);

    tick(reloaded, DT, INPUT, idx);
    expect(reloaded.run.bank.ore).toBeCloseTo(oreBefore + 35, 9);
  });

  it('survives save round-trip for every contract kind', () => {
    for (const kind of CONTRACT_KINDS) {
      const s = newGame(5);
      const c = setActive(s, kind, 10);
      c.progress = 4;
      const back = deserialize(serialize(s));
      expect(back).not.toBeNull();
      expect(back!.run.contracts.active).toEqual(c);
    }
  });
});

describe('faction reputation', () => {
  it('increases reward, timer and bonus HD with standing and clamps to MAX_REPUTATION', () => {
    expect(reputationRank(0)).toEqual({ tier: 0, label: 'Neutral' });
    expect(reputationRank(2)).toEqual({ tier: 1, label: 'Trusted' });
    expect(reputationRank(5)).toEqual({ tier: 2, label: 'Allied' });
    expect(reputationRank(8)).toEqual({ tier: 3, label: 'Honored' });
    expect(reputationRewardMul(5)).toBeCloseTo(1.2, 9);
    expect(reputationTimeMul(10)).toBeCloseTo(1.5, 9);
    expect(reputationBonusData(4)).toBe(0);
    expect(reputationBonusData(5)).toBe(1);

    const base = contractReward('deliverOre', 150, 0);
    const allied = contractReward('deliverOre', 150, 5);
    expect(walletValue(allied.reward)).toBeGreaterThan(walletValue(base.reward));
    expect(allied.data).toBe(base.data + 1);

    const state = newGame(4);
    state.profile.reputation.foundry = MAX_REPUTATION;
    const c = setActive(state, 'deliverOre', 10, 'foundry');
    c.progress = 10;
    updateContracts(state, DT);
    expect(state.profile.reputation.foundry).toBe(MAX_REPUTATION);
  });

  it('shifts rolled offer timers, rewards and faction frequency', () => {
    const lowBoard = newBoard(12, 2);
    const highBoard = newBoard(12, 2);
    const highRep = { foundry: 0, survey: 8, vanguard: 0 };

    let lowSurvey = 0;
    let highSurvey = 0;
    for (let i = 0; i < 60; i++) {
      lowBoard.offers = [];
      highBoard.offers = [];
      const lo = rollContract(lowBoard, 2);
      const hi = rollContract(highBoard, 2, highRep);
      if (lo.faction === 'survey') lowSurvey++;
      if (hi.faction === 'survey') highSurvey++;
    }
    expect(highSurvey).toBeGreaterThan(lowSurvey);

    const b1 = newBoard(7, 1);
    const b2 = newBoard(7, 1);
    const o1 = rollContract(b1, 1);
    const repMap = { foundry: 6, survey: 6, vanguard: 6 };
    const o2 = rollContract(b2, 1, repMap);
    expect(o2.kind).toBe(o1.kind);
    expect(o2.timeLimit).toBeGreaterThan(o1.timeLimit);
    expect(walletValue(o2.reward)).toBeGreaterThan(walletValue(o1.reward));
    expect(o2.data).toBe(o1.data + 1);
  });

  it('persists reputation across warps', () => {
    const s = newGame(2);
    s.profile.reputation.survey = 4;
    s.run.bank.fuel = 1000;
    tick(s, DT, { thrust: { x: 0, z: 0 }, commands: [{ t: 'warp', route: 0 }] }, new SimIndex());
    expect(s.profile.reputation.survey).toBe(4);
  });
});

describe('contract payout and timers', () => {
  it('pays the reward exactly once and grants Horizon Data', () => {
    const state = newGame(3);
    const c = setActive(state, 'deliverOre', 10, 'foundry');
    c.progress = 10;
    c.reward = { ice: 40 };
    c.data = 5;
    const bankBefore = { ...state.run.bank };
    const dataBefore = state.profile.data;
    const runValueBefore = state.run.runValue;
    const index = new SimIndex();

    tick(state, DT, INPUT, index);

    expect(state.run.bank.ice).toBeCloseTo(bankBefore.ice + 40, 9);
    expect(state.run.bank.ore).toBeCloseTo(bankBefore.ore, 9);
    expect(state.profile.data).toBe(dataBefore + 5);
    expect(state.profile.dataEarned).toBe(dataBefore + 5);
    expect(state.run.contracts.completed).toBe(1);
    expect(state.run.contracts.active).toBeNull();
    expect(state.run.contracts.rewardValue).toBeCloseTo(walletValue({ ice: 40 }), 9);
    expect(state.profile.reputation.foundry).toBe(1);
    // Contract rewards must never feed the prestige value.
    expect(state.run.runValue).toBe(runValueBefore);

    tick(state, DT, INPUT, index);
    tick(state, DT, INPUT, index);
    expect(state.run.bank.ice).toBeCloseTo(bankBefore.ice + 40, 9);
    expect(state.run.contracts.completed).toBe(1);
    expect(state.run.runValue).toBe(runValueBefore);
  });

  it('pays a multi-resource reward from a real roll into the bank', () => {
    const state = newGame(3);
    const { reward, data } = contractReward('deliverCrystal', 12);
    const c = setActive(state, 'deliverCrystal', 12, 'survey');
    c.reward = reward;
    c.data = data;
    c.progress = c.target;
    const bankBefore = { ...state.run.bank };
    const runValueBefore = state.run.runValue;

    state.out.log.length = 0;
    updateContracts(state, DT);

    expect(state.out.log.at(-1)).toMatchObject({
      level: 'major',
      event: 'contractDone',
    });
    expect(RESOURCES.filter((r) => (reward[r] ?? 0) > 0)).toHaveLength(2);
    for (const r of RESOURCES) expect(state.run.bank[r]).toBeCloseTo(bankBefore[r] + (reward[r] ?? 0), 9);
    expect(state.run.contracts.rewardValue).toBeCloseTo(walletValue(reward), 9);
    expect(state.run.runValue).toBe(runValueBefore);
  });

  it('fails the active contract when its timer runs out, logs a warning, and reduces reputation', () => {
    const state = newGame(3);
    state.profile.reputation.foundry = 2;
    const c = setActive(state, 'deliverIce', 100, 'foundry');
    c.timeLeft = 0.5;
    state.out.log.length = 0;

    updateContracts(state, 1);

    expect(state.run.contracts.failed).toBe(1);
    expect(state.run.contracts.active).toBeNull();
    expect(state.profile.reputation.foundry).toBe(1);
    const failed = state.out.log.find((l) => l.text.includes('Contract failed'))!;
    expect(failed).toMatchObject({ level: 'warn', event: 'contractFail' });
  });

  it('completes on the tick its timer would expire', () => {
    const state = newGame(3);
    const c = setActive(state, 'deliverOre', 10);
    c.progress = 10;
    c.reward = { ore: 1 };
    c.timeLeft = 0.5;

    updateContracts(state, 1);

    expect(state.run.contracts.completed).toBe(1);
    expect(state.run.contracts.failed).toBe(0);
    expect(state.run.contracts.active).toBeNull();
  });

  it('replaces an offer whose time runs out', () => {
    const state = newGame(3);
    const board = state.run.contracts;
    const expiring = board.offers[0]!;
    const idsBefore = board.offers.map((o) => o.id);
    expiring.timeLeft = 0.001;

    updateContracts(state, 0.01);

    const idsAfter = board.offers.map((o) => o.id);
    expect(board.offers).toHaveLength(TUNING.contractOffers);
    expect(idsAfter).not.toContain(expiring.id);
    for (const id of idsBefore.filter((oid) => oid !== expiring.id)) expect(idsAfter).toContain(id);
    expect(idsAfter.some((id) => !idsBefore.includes(id))).toBe(true);
  });

  it('describes a contract from its kind and target', () => {
    const state = newGame(1);
    const c = setActive(state, 'breakLarge', 6);
    expect(describeContract(c)).toBe(CONTRACTS.breakLarge.describe(6));
  });
});

describe('contracts UI & map helpers', () => {
  it('formats faction tags, tips, offer metadata and escort indicators', () => {
    expect(factionTag('foundry', 0)).toBe(`${FACTIONS.foundry.glyph} Foundry`);
    expect(factionTag('survey', 5)).toBe(`${FACTIONS.survey.glyph} Survey · Allied`);
    expect(factionTip('vanguard', 5)).toContain('Allied (5/10): +20% reward, +25% timer, +1 ✦');
    const s = newGame(1);
    const c = setActive(s, 'escort', 25, 'vanguard');
    c.progress = 12.8;
    c.timeLeft = 90;
    c.data = 1;
    expect(offerMeta(c)).toContain('+1 ✦');
    expect(offerMeta(c)).toContain('⏱');
    expect(activeTimerText(c, true)).toContain('escorting');
    expect(activeTimerText(c, false)).toContain('waiting');
    expect(progressLabel(c)).toBe('12/25s');

    const blips: Blip[] = [];
    const nb = collectBlips(s.run, blips);
    expect(blips.slice(0, nb).some((b) => b.kind === 'escort')).toBe(true);

    const labels: WorldLabel[] = [];
    const nl = collectWorldLabels(s.run, labels);
    expect(labels.slice(0, nl).some((l) => l.kind === 'escort')).toBe(true);
  });
});

describe('contracts in the tick', () => {
  it('counts cargo unloaded at the station toward the active contract', () => {
    const state = newGame(7);
    const ship = flagship(state.run);
    ship.pos = { ...state.run.system.station.pos };
    ship.cargo.ore = 30;
    const c = setActive(state, 'deliverOre', 1000);

    tick(state, DT, INPUT, new SimIndex());

    expect(c.progress).toBe(30);
    expect(ship.cargo.ore).toBe(0);
  });

  it('trade contracts advance only on market sales, pay credits once and survive save round-trip', () => {
    const state = newGame(7);
    const { reward, credits, data } = contractReward('tradeAlloy', 10);
    const c = setActive(state, 'tradeAlloy', 10);
    c.reward = reward;
    c.credits = credits;
    c.data = data;

    // Unloading mined alloy does NOT advance a trade contract; selling on the market does.
    contractProgress(state, { t: 'deliver', resource: 'alloy', amount: 10 });
    expect(c.progress).toBe(0);

    state.run.bank.alloy = 10;
    const res = sellGood(state, 'alloy', 4);
    expect('error' in res).toBe(false);
    expect(c.progress).toBe(4);

    // Save round-trip preserves trade contract progress and credit reward.
    const back = deserialize(serialize(state))!;
    expect(back.run.contracts.active?.progress).toBe(4);
    expect(back.run.contracts.active?.credits).toBe(credits);

    const creditsBefore = back.run.credits;
    sellGood(back, 'alloy', 6);
    expect(back.run.contracts.active?.progress).toBe(10);
    const creditsAfterSale = back.run.credits;
    updateContracts(back, DT);
    expect(back.run.contracts.active).toBeNull();
    expect(back.run.contracts.completed).toBe(1);
    expect(back.run.credits).toBe(creditsAfterSale + credits);
    expect(creditsAfterSale).toBeGreaterThan(creditsBefore);

    // Next tick does not pay again.
    updateContracts(back, DT);
    expect(back.run.credits).toBe(creditsAfterSale + credits);
    expect(back.run.contracts.completed).toBe(1);
  });
});
