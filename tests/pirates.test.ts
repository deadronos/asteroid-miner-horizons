import { describe, expect, it } from 'vitest';
import { runBot } from '../scripts/harness';
import type { Command } from '../src/sim/commands';
import { newProfile, newRun, SAVE_VERSION } from '../src/sim/create';
import { SimIndex } from '../src/sim/index';
import {
  findRaider,
  newPirates,
  PIRATE_IDLE_TIMEOUT,
  PIRATE_SPAWN_EDGE,
  RAIDER_BASE_DPS,
  raiderDps,
  raiderMaxHp,
} from '../src/sim/pirates';
import { serialize } from '../src/sim/save';
import { flagship, makeShip, shipStats } from '../src/sim/ships';
import type { GameState, Raider } from '../src/sim/types';
import { runFor, runTicks, send } from './helpers';

function game(seed: number, systemNumber = 2): GameState {
  const profile = { ...newProfile(seed), warps: systemNumber - 1 };
  return {
    version: SAVE_VERSION,
    profile,
    run: newRun(profile),
    out: { fx: [], log: [], status: new Map() },
  };
}

function makeRaider(id: number, x: number, z: number, hp = 75): Raider {
  return {
    id,
    pos: { x, z },
    vel: { x: 0, z: 0 },
    angle: 0,
    hp,
    maxHp: hp,
    targetId: null,
    beamOn: false,
    idleTime: 0,
  };
}

describe('pirates spawning & isolation', () => {
  it('never spawns in system 1 even at harsh hazards', () => {
    const s = game(11, 1);
    const beforeRng = s.run.pirates.rng.s;
    const beforeTimer = s.run.pirates.spawnTimer;
    runTicks(s, 9000, { hazards: 'harsh' });
    expect(s.run.pirates.raiders).toHaveLength(0);
    expect(s.run.pirates.rng.s).toBe(beforeRng);
    expect(s.run.pirates.spawnTimer).toBe(beforeTimer);
  });

  it('never spawns when hazards are off', () => {
    const s = game(11, 2);
    const beforeRng = s.run.pirates.rng.s;
    runTicks(s, 9000, { hazards: 'off' });
    expect(s.run.pirates.raiders).toHaveLength(0);
    expect(s.run.pirates.rng.s).toBe(beforeRng);
  });

  it('spawns deterministically from (seed, system) without touching run.rng', () => {
    const a = game(7, 2);
    const b = game(7, 2);
    a.run.pirates.spawnTimer = 0.5;
    b.run.pirates.spawnTimer = 0.5;
    const rockRng0 = a.run.rng.s;

    runTicks(a, 600, { hazards: 'normal' });
    runTicks(b, 600, { hazards: 'normal' });

    expect(a.run.pirates.raiders.length).toBeGreaterThan(0);
    expect(serialize(a)).toBe(serialize(b));
    // Rock RNG is untouched by raider spawning and combat ticks.
    expect(a.run.rng.s).toBe(rockRng0);
    expect(newPirates(7, 2)).not.toEqual(newPirates(7, 3));
  });
});

describe('pirate combat & loot', () => {
  it('damages shields first and respects armor dmgMul before hull', () => {
    const s = game(4, 2);
    const fs = flagship(s.run);
    fs.slots = [
      { type: 'shield', variant: 'standard', tier: 1 },
      { type: 'armor', variant: 'standard', tier: 1 },
      null,
      null,
    ];
    const st = shipStats(fs, s.profile);
    fs.hull = st.maxHull;
    fs.shield = st.maxShield;
    fs.pos = { x: s.run.system.station.pos.x + 600, z: s.run.system.station.pos.z };
    const r = makeRaider(1, fs.pos.x + 80, fs.pos.z);
    s.run.pirates.raiders.push(r);

    const shield0 = fs.shield;
    const hull0 = fs.hull;
    runTicks(s, 60, { hazards: 'normal' });
    expect(r.beamOn).toBe(true);
    expect(r.targetId).toBe(fs.id);
    expect(fs.shield).toBeLessThan(shield0);
    expect(fs.hull).toBe(hull0); // shield + armor soaked 1 second of 9 dps
    expect(raiderDps(2, 'normal')).toBe(RAIDER_BASE_DPS);
  });

  it('breaks off pursuit inside the station safe zone', () => {
    const s = game(4, 2);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos };
    const r = makeRaider(1, fs.pos.x + 100, fs.pos.z);
    r.targetId = fs.id;
    s.run.pirates.raiders.push(r);

    runTicks(s, 60, { hazards: 'normal' });
    expect(r.beamOn).toBe(false);
    expect(r.targetId).toBeNull();
    expect(fs.hull).toBe(shipStats(fs, s.profile).maxHull);
  });

  it('flagship destroys a raider via attack command, drops loot, and advances clearRaiders', () => {
    const s = game(5, 2);
    const fs = flagship(s.run);
    fs.pos = { x: s.run.system.station.pos.x + 600, z: s.run.system.station.pos.z };
    const r = makeRaider(42, fs.pos.x + 120, fs.pos.z, 20);
    s.run.pirates.raiders.push(r);
    s.run.contracts.active = {
      id: 1,
      kind: 'clearRaiders',
      faction: 'vanguard',
      target: 1,
      progress: 0,
      timeLimit: 360,
      timeLeft: 360,
      reward: { ore: 50 },
      data: 1,
    };
    const rockRng0 = s.run.rng.s;

    send(s, { t: 'attack', shipId: fs.id, raiderId: 42 });
    runFor(s, 3, { hazards: 'normal' });

    expect(findRaider(s.run, 42)).toBeUndefined();
    expect(s.run.pirates.kills).toBe(1);
    expect(fs.order).toBeNull();
    // Loot pickups were dropped from pirates.rng, leaving run.rng untouched.
    expect(s.run.rng.s).toBe(rockRng0);
    expect(s.run.pickups.length).toBeGreaterThan(0);
    expect(s.run.contracts.completed).toBe(1);
  });

  it('wide beam splash damages a second raider nearby', () => {
    const s = game(5, 2);
    const fs = flagship(s.run);
    fs.pos = { x: s.run.system.station.pos.x + 600, z: s.run.system.station.pos.z };
    fs.slots = [{ type: 'laser', variant: 'wide', tier: 1 }, null, null, null];
    const r1 = makeRaider(1, fs.pos.x + 100, fs.pos.z, 200);
    const r2 = makeRaider(2, fs.pos.x + 115, fs.pos.z + 10, 200);
    s.run.pirates.raiders.push(r1, r2);

    send(s, { t: 'attack', shipId: fs.id, raiderId: 1 });
    runTicks(s, 10, { hazards: 'normal' });
    expect(r1.hp).toBeLessThan(200);
    expect(r2.hp).toBeLessThan(200);
  });

  it('retreats and removes idle raiders in place without reassigning the array', () => {
    const s = game(6, 2);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos }; // safely docked
    const r = makeRaider(1, PIRATE_SPAWN_EDGE + 50, 0);
    r.idleTime = PIRATE_IDLE_TIMEOUT;
    const arr = s.run.pirates.raiders;
    arr.push(r);

    runTicks(s, 60, { hazards: 'normal' });
    expect(s.run.pirates.raiders).toBe(arr);
    expect(arr).toHaveLength(0);
    expect(raiderMaxHp(3)).toBeGreaterThan(raiderMaxHp(2));
  });
});

describe('fleet fight-or-flee AI', () => {
  it('armed healthy mining drone engages nearby raider, damaged drone flees', () => {
    const s = game(8, 2);
    const st = s.run.system.station.pos;
    const healthy = makeShip(s.run, s.profile, 'drone', 'Defender', { x: st.x + 700, z: st.z });
    const hurt = makeShip(s.run, s.profile, 'drone', 'Wounded', { x: st.x + 700, z: st.z + 60 });
    hurt.hull = 10; // below shipFleeHullShare
    const hauler = makeShip(s.run, s.profile, 'hauler', 'Hauler-1', { x: st.x + 700, z: st.z - 60 });
    s.run.ships.push(healthy, hurt, hauler);
    s.run.pirates.raiders.push(makeRaider(1, st.x + 750, st.z, 100));

    const index = new SimIndex();
    tickOnce(s, index);

    expect(s.out.status.get(healthy.id)?.kind).toBe('fighting');
    expect(healthy.beamOn).toBe(true);
    expect(healthy.beamTargetKind).toBe('raider');
    expect(s.out.status.get(hurt.id)?.kind).toBe('fleeing');
    expect(s.out.status.get(hauler.id)?.kind).toBe('fleeing');
  });

  it('balance bot survives system 2 with normal hazards and fights or flees', () => {
    const s = game(1000, 2);
    runBot(s, { seconds: 900, hazards: 'normal', after: (st) => st.profile.warps > 1 });
    expect(s.profile.warps).toBe(2);
  }, 15_000);
});

function tickOnce(state: GameState, index: SimIndex): void {
  state.run.rocks = [];
  const cmds: Command[] = [];
  void runTicks(state, 1, { hazards: 'normal', commands: cmds, index });
}
