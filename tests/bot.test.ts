import { describe, expect, it } from 'vitest';
import { botCommands, chooseRoute, HAULER_AFTER, ICE_RESERVE } from '../scripts/bot';
import { runBot } from '../scripts/harness';
import { runTicks, send } from './helpers';
import { contractReward } from '../src/sim/contracts';
import { isVariant, type Tier } from '../src/data/components';
import { GATE_STAGES } from '../src/data/gate';
import { HULLS } from '../src/data/hulls';
import { TUNING } from '../src/data/tuning';
import { newGame } from '../src/sim/create';
import { makeOutpost } from '../src/sim/automation';
import { anomalies } from '../src/sim/exploration';
import { cometPathEscape, inFlareZone } from '../src/sim/hazards';
import { warpCost } from '../src/sim/economy';
import { marketPrices } from '../src/sim/market';
import { routeValue, warpRoutes } from '../src/sim/routes';
import { droneCount, fleetCap, flagship, makeShip, shipStats } from '../src/sim/ships';
import type { Command } from '../src/sim/commands';
import type { Contract, GameState, Rock } from '../src/sim/types';

/** Bot commands without the free sensor ping, which rides along with every order. */
const orders = (cmds: Command[]): Command[] => cmds.filter((c) => c.t !== 'ping');

/** A deliverCrystal offer with a fixed id, for the bot's serviceability check. */
const crystalOffer = (id: number): Contract => {
  const { reward, data } = contractReward('deliverCrystal', 6);
  return {
    id,
    kind: 'deliverCrystal',
    faction: 'survey',
    target: 6,
    progress: 0,
    timeLimit: 360,
    timeLeft: 100,
    reward,
    data,
  };
};

/** A bare rock at `(x, z)`, for controlling which target the bot picks. */
const rock = (id: number, kind: Rock['kind'], x: number, z: number): Rock => ({
  id,
  kind,
  size: 1,
  pos: { x, z },
  vel: { x: 0, z: 0 },
  radius: 20,
  hp: 10,
  maxHp: 10,
  units: 10,
  belt: 0,
});

/** A game in system 4 whose bank can pay for the warp. */
const ready = (seed: number): GameState => {
  const s = newGame(seed);
  s.profile.warps = 3;
  s.run.bank.fuel = 1e6;
  return s;
};

describe('balance bot route choice', () => {
  it('warps to the route with the most rock value', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const s = ready(seed);
      const values = warpRoutes(s.profile).map(routeValue);
      expect(botCommands(s)).toEqual([
        { t: 'fundGate', data: false },
        { t: 'warp', route: values.indexOf(Math.max(...values)) },
      ]);
      expect(chooseRoute(s)).toBe(values.indexOf(Math.max(...values)));
    }
  });

  it('takes route 0 under the first policy', () => {
    expect(botCommands(ready(4), { route: 'first' })).toEqual([
      { t: 'fundGate', data: false },
      { t: 'warp', route: 0 },
    ]);
  });
});

/** A game ready to warp with `warps` behind it, `data` Horizon Data and nothing paid to the gate. */
const gateReady = (seed: number, warps: number, data: number): GameState => {
  const s = newGame(seed);
  s.profile.warps = warps;
  s.profile.data = data;
  s.run.bank.fuel = 1e6;
  return s;
};

/** A game whose first gate stage wants Horizon Data and nothing else. */
const gateAwaitingData = (seed: number, warps: number, data: number): GameState => {
  const s = gateReady(seed, warps, data);
  s.profile.gate.paid = { ...GATE_STAGES[0]!.cost, data: 0 };
  return s;
};

describe('balance bot gate data priority', () => {
  it('pays the data a finished stage still wants before buying a perk', () => {
    expect(botCommands(gateAwaitingData(4, 6, 2))).toEqual([{ t: 'fundGate', data: true }]);
  });

  it('spends Horizon Data on perks while the stage still wants a resource', () => {
    expect(botCommands(gateReady(4, 6, 1))).toEqual([{ t: 'buyPerk', perk: 'yield' }]);
  });

  it('spends Horizon Data on perks before it pays the gate any', () => {
    expect(botCommands(gateAwaitingData(4, 5, 2))).toEqual([{ t: 'buyPerk', perk: 'yield' }]);
  });

  it('spends Horizon Data on perks again once the gate is open', () => {
    const s = gateAwaitingData(4, 6, 2);
    s.profile.gate.stage = GATE_STAGES.length;
    expect(botCommands(s)).toEqual([{ t: 'buyPerk', perk: 'yield' }]);
  });
});

describe('balance bot', () => {
  it('mines, unloads and buys a drone in the first system', () => {
    const s = newGame(1000);
    runBot(s, { seconds: 600, after: (st) => droneCount(st.run) > 0 });
    expect(s.run.runValue).toBeGreaterThan(0);
    expect(droneCount(s.run)).toBeGreaterThan(0);
  });

  it('makes its first purchase within seconds of the start', () => {
    const s = newGame(1000);
    // An install raises the flagship's slot tier sum; the drone counts too.
    const tiers = (): number => flagship(s.run).slots.reduce((n, f) => n + (f?.tier ?? 0), 0);
    const start = tiers();
    let at = -1;
    runBot(s, {
      seconds: 5,
      after: (st) => {
        if (tiers() > start || droneCount(st.run) > 0) at = st.run.time;
        return at >= 0;
      },
    });
    expect(tiers()).toBeGreaterThan(start);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThanOrEqual(5);
  });

  it('installs the default variant into the one empty slot', () => {
    const s = newGame(1000);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos };
    fs.order = null;
    fs.hullId = 'excavator'; // six slots, so every install but the laser is filled
    fs.slots = [
      { type: 'cargo', variant: 'standard', tier: 1 },
      { type: 'sensor', variant: 'standard', tier: 1 },
      { type: 'engine', variant: 'ion', tier: 1 },
      { type: 'armor', variant: 'standard', tier: 1 },
      { type: 'shield', variant: 'standard', tier: 1 },
      null,
    ];
    fs.hull = shipStats(fs, s.profile).maxHull;
    s.run.contracts.active = null;
    s.run.contracts.offers = [];
    s.run.pickups = [];
    // Funded for the install (31 ore) but not for the 80-ore drone it would buy first.
    s.run.bank = { ore: 40, ice: 0, crystal: 0, alloy: 0, fuel: 0 };

    const cmd = only(botCommands(s, { warp: false }));
    expect(cmd).toEqual({ t: 'install', shipId: fs.id, slot: 5, comp: 'laser', variant: 'focused' });
    if (cmd.t !== 'install') throw new Error(`expected an install, got ${cmd.t}`);
    expect(isVariant(cmd.comp, cmd.variant)).toBe(true);
  });

  it('refines fuel without skipping the flagship order', () => {
    const s = newGame(1000);
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 0 };
    fs.order = null;
    fs.cargo = { ore: 0, ice: 0, crystal: 0, alloy: 0, fuel: 0 };
    s.run.contracts.active = null;
    s.run.contracts.offers = [];
    s.run.pickups = [];
    s.run.rocks = [rock(1, 'ore', 120, 0)];
    s.run.bank = { ore: 0, ice: 10, crystal: 0, alloy: 0, fuel: 0 };
    s.run.exploration.claimed.push(-1);

    // 10 ice queues 2 fuel; the mine order still comes back in the same cycle.
    expect(orders(botCommands(s, { warp: false }))).toEqual([
      { t: 'refine', recipe: 'fuel', count: 2 },
      { t: 'mine', shipId: fs.id, rockId: 1 },
    ]);
  });

  it('completes a contract in the first system', () => {
    const s = newGame(1000);
    runBot(s, { seconds: 600, warp: false, after: (st) => st.run.contracts.completed >= 1 });
    expect(s.run.contracts.completed).toBeGreaterThanOrEqual(1);
  });

  it('does not accept a deliverCrystal offer when the system has no crystal', () => {
    const s = newGame(1000);
    s.run.rocks = s.run.rocks.filter((r) => r.kind !== 'crystal');
    s.run.contracts.active = null;
    s.run.contracts.offers = [crystalOffer(1), crystalOffer(2)];

    const cmds = botCommands(s, { warp: false });
    expect(cmds.some((c) => c.t === 'acceptContract')).toBe(false);
  });

  it('accepts the first serviceable offer when no contract is active', () => {
    const s = newGame(1000);
    s.run.bank.fuel = 1000; // covered for the next warp, so the bot doesn't refine first
    expect(s.run.contracts.active).toBeNull();
    const first = s.run.contracts.offers[0]!;

    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'acceptContract', contractId: first.id }]);
  });

  it('mines the contract resource for an active deliverIce contract', () => {
    const s = newGame(1000);
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 0 };
    fs.order = null;
    fs.cargo = { ore: 0, ice: 0, crystal: 0, alloy: 0, fuel: 0 };
    s.run.bank.fuel = 1000; // covered for the next warp, so the bot doesn't refine first
    s.run.pickups = [];
    s.run.exploration.claimed.push(-1);
    // Ore is nearest; the ice rock is farther but scores as half distance for the contract.
    s.run.rocks = [rock(1, 'ore', 100, 0), rock(2, 'ice', 0, 150)];
    s.run.contracts.active = {
      id: 9,
      kind: 'deliverIce',
      faction: 'foundry',
      target: 90,
      progress: 0,
      timeLimit: 300,
      timeLeft: 300,
      reward: {},
      data: 0,
    };

    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'mine', shipId: fs.id, rockId: 2 }]);
  });

  it('refines fuel and reaches the first warp from seed 1000', () => {
    const s = newGame(1000);
    let fuelMade = 0;
    runBot(s, {
      seconds: 1800,
      before: (st) => {
        fuelMade = Math.max(fuelMade, st.run.refinery.produced.fuel);
      },
      after: (st) => st.profile.warps > 0,
    });
    expect(s.profile.warps).toBe(1);
    expect(fuelMade).toBeGreaterThan(0);
  });

  it('smelts alloy for a tier-3 upgrade when only alloy is short', () => {
    const s = newGame(1000);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos };
    fs.slots = [
      { type: 'laser', variant: 'focused', tier: 3 },
      { type: 'cargo', variant: 'standard', tier: 2 },
      { type: 'sensor', variant: 'standard', tier: 3 },
      { type: 'armor', variant: 'standard', tier: 3 },
    ];
    fs.hull = shipStats(fs, s.profile).maxHull;
    // Fill the fleet so the drone isn't the next purchase (a hauler too, or it would be), and fill drone slots.
    const hauler = makeShip(s.run, s.profile, 'hauler', 'Hauler-0', { ...s.run.system.station.pos });
    hauler.slots = [
      { type: 'engine', variant: 'ion', tier: 3 },
      { type: 'cargo', variant: 'standard', tier: 3 },
    ];
    s.run.ships.push(hauler);
    for (let i = 0; i < fleetCap(s.profile) - 1; i++) {
      const d = makeShip(s.run, s.profile, 'drone', `Drone-${i}`, { ...s.run.system.station.pos });
      d.slots = [
        { type: 'cargo', variant: 'standard', tier: 2 },
        { type: 'cargo', variant: 'standard', tier: 2 },
      ];
      s.run.ships.push(d);
    }
    s.run.contracts.active = null;
    s.run.contracts.offers = [];
    s.run.bank = { ore: 10000, ice: 10000, crystal: 100, alloy: 0, fuel: 1000 };

    // Tier-3 cargo costs 80 ore, 64 alloy, 128 ice, 14 crystal; the ore covers the shortfall.
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'refine', recipe: 'alloy', count: 64 }]);
  });

  it('smelts the alloy a hauler is short of instead of skipping it', () => {
    const s = newGame(1000);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos };
    fs.slots[0] = { type: 'laser', variant: 'focused', tier: 2 };
    for (let i = 0; i < HAULER_AFTER; i++)
      s.run.ships.push(makeShip(s.run, s.profile, 'drone', `Drone-${i}`, { ...s.run.system.station.pos }));
    s.run.ships.push(makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', { ...s.run.system.station.pos }));
    s.run.contracts.active = null;
    s.run.contracts.offers = [];
    s.run.bank = { ore: 10000, ice: 10000, crystal: 0, alloy: 0, fuel: 1000 };
    expect(orders(botCommands(s, { warp: false }))).toEqual([
      { t: 'refine', recipe: 'alloy', count: HULLS.hauler.cost.alloy },
    ]);
    s.run.bank.alloy = HULLS.hauler.cost.alloy!;
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'buyHull', hullId: 'hauler' }]);
  });

  it('a refine cycle while docked also buys an affordable item', () => {
    const s = newGame(1000);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos };
    s.run.contracts.active = null;
    s.run.contracts.offers = [];
    // The ice cracks down to the fuel reserve (5 ice per fuel) and still leaves
    // 75 ice, so the drone is affordable in the same cycle the refine fires.
    const reserve = ICE_RESERVE * warpCost(s);
    s.run.bank = { ore: 200, ice: reserve * 5 + 75, crystal: 0, alloy: 0, fuel: 0 };

    expect(orders(botCommands(s, { warp: false }))).toEqual([
      { t: 'refine', recipe: 'fuel', count: reserve },
      { t: 'buyHull', hullId: 'drone' },
    ]);
  });

  it('buys an ice-priced upgrade before the refine that would spend its ice', () => {
    const s = docked(1, 1);
    // 35 ice worth of fuel still to crack: a 175-ice refine would leave the laser's
    // 50-ice price unaffordable, so the refine keeps that ice back (here, too little
    // is left above the reserve to refine at all).
    s.run.bank = { ore: 442, ice: 202, crystal: 0, alloy: 0, fuel: 35 };
    const cmds = botCommands(s, { warp: false });
    expect(orders(cmds)).toEqual([{ t: 'upgrade', shipId: flagship(s.run).id, slot: 0 }]);
    // Applied, this cycle and the next few go through without a rejected command.
    for (const c of cmds) send(s, c);
    expect(flagship(s.run).slots[0]?.tier).toBe(2);
    for (let i = 0; i < 4; i++) for (const c of botCommands(s, { warp: false })) send(s, c);
    expect(s.out.log.filter((l) => l.level === 'warn')).toEqual([]);
  });

  it('leaves an affordable upgrade its ice when refining on the approach', () => {
    const s = docked(1, 1);
    const fs = flagship(s.run);
    const st = s.run.system.station.pos;
    fs.pos = { x: st.x + 400, z: st.z };
    s.run.bank = { ore: 442, ice: 202, crystal: 0, alloy: 0, fuel: 35 };
    for (const c of botCommands(s, { warp: false })) send(s, c);
    // Docking a tick later, the laser is still affordable.
    fs.pos = { ...st };
    expect(botCommands(s, { warp: false })).toContainEqual({ t: 'upgrade', shipId: fs.id, slot: 0 });
  });

  it('keeps an affordable upgrade its ice through a contract accept', () => {
    const s = docked(1, 1);
    s.run.bank = { ore: 442, ice: 202, crystal: 0, alloy: 0, fuel: 35 };
    const { reward, data } = contractReward('deliverIce', 6);
    s.run.contracts.offers = [
      {
        id: 9,
        kind: 'deliverIce',
        faction: 'foundry',
        target: 6,
        progress: 0,
        timeLimit: 360,
        timeLeft: 100,
        reward,
        data,
      },
    ];
    const cmds = botCommands(s, { warp: false });
    expect(orders(cmds)).toEqual([{ t: 'acceptContract', contractId: 9 }]);
    for (const c of cmds) send(s, c);
    // The contract takes this cycle; the laser is still affordable on the next.
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'upgrade', shipId: flagship(s.run).id, slot: 0 }]);
  });

  it('prefers volatile rocks for hazardBounty, smelts alloy for supplyRefined, and follows escort shuttles', () => {
    const s = orderOnly();
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 0 };
    s.run.rocks = [rock(1, 'ore', 100, 0), { ...rock(2, 'ore', 0, 200), trait: 'volatile' }];
    s.run.contracts.active = {
      id: 10,
      kind: 'hazardBounty',
      faction: 'vanguard',
      target: 3,
      progress: 0,
      timeLimit: 360,
      timeLeft: 300,
      reward: {},
      data: 0,
    };
    expect(only(botCommands(s, { warp: false }))).toEqual({ t: 'mine', shipId: fs.id, rockId: 2 });

    // supplyRefined queues alloy smelting alongside mining when bank has ore.
    s.run.bank = { ore: 40, ice: 0, crystal: 0, alloy: 0, fuel: 1000 };
    s.run.contracts.active = {
      id: 11,
      kind: 'supplyRefined',
      faction: 'foundry',
      target: 5,
      progress: 0,
      timeLimit: 300,
      timeLeft: 300,
      reward: {},
      data: 0,
    };
    expect(orders(botCommands(s, { warp: false }))).toContainEqual({ t: 'refine', recipe: 'alloy', count: 5 });

    // escort moves flagship toward shuttle when out of escort comfort range.
    s.run.bank.ore = 0;
    s.run.contracts.active = {
      id: 12,
      kind: 'escort',
      faction: 'survey',
      target: 25,
      progress: 0,
      timeLimit: 300,
      timeLeft: 300,
      reward: {},
      data: 0,
      escort: { pos: { x: 400, z: 0 }, waypoint: { x: 800, z: 0 }, outbound: true },
    };
    expect(only(botCommands(s, { warp: false }))).toEqual({ t: 'move', shipId: fs.id, to: { x: 400, z: 0 } });
  });
});

/** A game where the bot's only decision is the flagship's order: no offers, perks, fuel or affordable purchases. */
function orderOnly(): GameState {
  const s = newGame(1000);
  s.run.contracts.offers = [];
  s.run.bank = { ore: 0, ice: 0, crystal: 0, alloy: 0, fuel: 0 };
  s.run.pickups = [];
  s.run.rocks = [];
  flagship(s.run).order = null;
  // A sentinel claim marks the sensor sweep as over, so these cases start on the flagship's order.
  s.run.exploration.claimed.push(-1);
  return s;
}

/** Puts a flare warning on an M star. */
function flareWarning(s: GameState): void {
  s.run.system.starClass = 'M';
  s.run.hazards.flare = { phase: 'warning', timeLeft: TUNING.flareWarning };
}

const only = (cmds: Command[]): Command => {
  const rest = orders(cmds);
  expect(rest).toHaveLength(1);
  return rest[0]!;
};

/** The target of a move command; throws on anything else. */
const moveTo = (cmd: Command): { x: number; z: number } => {
  if (cmd.t !== 'move') throw new Error(`expected a move, got ${cmd.t}`);
  return cmd.to;
};

describe('balance bot hazard reflexes', () => {
  it('docks during a flare warning when the station is close', () => {
    const s = orderOnly();
    flareWarning(s);
    const st = s.run.system.station.pos;
    const fs = flagship(s.run);
    fs.pos = { x: st.x * 1.14, z: st.z * 1.14 };
    s.run.rocks.push(rock(500, 'ore', fs.pos.x + 40, fs.pos.z));
    expect(only(botCommands(s))).toEqual({ t: 'dock', shipId: fs.id });
  });

  it('flees past the flare reach when the station is the long way round', () => {
    const s = orderOnly();
    flareWarning(s);
    const st = s.run.system.station.pos;
    const fs = flagship(s.run);
    fs.pos = { x: -st.x * 1.2, z: -st.z * 1.2 };
    expect(inFlareZone(s.run, moveTo(only(botCommands(s))))).toBe(false);
  });

  it('stays docked through a flare', () => {
    const s = orderOnly();
    flareWarning(s);
    const fs = flagship(s.run);
    fs.pos = { ...s.run.system.station.pos };
    s.run.rocks.push(rock(500, 'ore', fs.pos.x + 200, fs.pos.z));
    fs.order = { kind: 'mine', rockId: 500 };
    expect(only(botCommands(s))).toEqual({ t: 'stop', shipId: fs.id });
    fs.order = null;
    expect(orders(botCommands(s))).toEqual([]);
  });

  it('moves out of a comet path', () => {
    const s = orderOnly();
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 610 };
    s.run.hazards.comet = { from: { x: -3200, z: 600 }, vel: { x: 130, z: 0 }, belt: 0, timeLeft: 8 };
    const to = moveTo(only(botCommands(s)));
    expect(to.z).toBeGreaterThan(fs.pos.z);
    expect(cometPathEscape(s.run, [], to, TUNING.cometDodgePad, { x: 0, z: 0 })).toBe(false);
  });

  it('skips a dense rock its tier-1 laser cannot cut, and mines a plain one', () => {
    const s = orderOnly();
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 0 };
    s.run.rocks = [{ ...rock(500, 'ore', 100, 0), trait: 'dense' }, rock(501, 'ore', 0, 200)];
    expect(only(botCommands(s))).toEqual({ t: 'mine', shipId: fs.id, rockId: 501 });
  });

  it('skips a rock in a comet path, and drops a mine order on one', () => {
    const s = orderOnly();
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 300 };
    s.run.hazards.comet = { from: { x: -3200, z: 0 }, vel: { x: 130, z: 0 }, belt: 0, timeLeft: 8 };
    s.run.rocks.push(rock(500, 'ore', 0, 60), rock(501, 'ore', 0, 600));
    expect(only(botCommands(s))).toEqual({ t: 'mine', shipId: fs.id, rockId: 501 });
    fs.order = { kind: 'mine', rockId: 500 };
    expect(only(botCommands(s))).toEqual({ t: 'mine', shipId: fs.id, rockId: 501 });
    s.run.rocks.pop();
    expect(only(botCommands(s))).toEqual({ t: 'stop', shipId: fs.id });
  });

  it('mines around an outpost rock rather than into it', () => {
    const s = orderOnly();
    const fs = flagship(s.run);
    fs.pos = { x: 0, z: 300 };
    s.run.rocks.push(rock(500, 'ore', 0, 320), rock(501, 'ore', 0, 600));
    s.run.automation.outposts.push(makeOutpost(s.run.rocks[0]!));
    expect(only(botCommands(s))).toEqual({ t: 'mine', shipId: fs.id, rockId: 501 });
  });
});

/** Docked at the station with a rich bank, nothing else to decide, and `drones` mining drones. */
/** Docked with a rich bank and `drones` drones; the flagship's laser is at `laserTier` (default past the laser-first rule). */
function docked(drones: number, laserTier: Tier = 2): GameState {
  const s = newGame(1000);
  const st = s.run.system.station.pos;
  const fs = flagship(s.run);
  fs.pos = { ...st };
  fs.slots[0] = { type: 'laser', variant: 'focused', tier: laserTier };
  s.run.exploration.claimed.push(-1);
  s.run.contracts.offers = [];
  s.profile.perks.bay = 1;
  for (let i = 0; i < drones; i++) s.run.ships.push(makeShip(s.run, s.profile, 'drone', `Drone-${i}`, st));
  s.run.bank = { ore: 5000, ice: 5000, crystal: 0, alloy: 500, fuel: 1000 };
  return s;
}

/** Undocked beside a large rock, with nothing to buy; `hauler` adds one to the fleet. */
function besideLarge(hauler: boolean): { s: GameState; large: Rock } {
  const s = orderOnly();
  const fs = flagship(s.run);
  const large: Rock = { ...rock(500, 'ore', 0, 600), size: 0, radius: 36 };
  s.run.rocks.push(large);
  fs.pos = { x: 0, z: 600 - large.radius - 40 };
  s.run.bank = { ...TUNING.outpostCost, crystal: 0, fuel: 1000, ore: TUNING.outpostCost.ore };
  if (hauler) s.run.ships.push(makeShip(s.run, s.profile, 'hauler', 'Hauler-1', s.run.system.station.pos));
  return { s, large };
}

const HEAVY = { timeout: 30_000 };

/** Fills the fleet to its cap so no construction drone can be bought. */
const fillFleet = (s: GameState): void => {
  while (droneCount(s.run) < fleetCap(s.profile))
    s.run.ships.push(makeShip(s.run, s.profile, 'drone', `Fill-${s.run.ships.length}`, s.run.system.station.pos));
};

describe('balance bot automation', () => {
  it('spends the fleet slot after two drones and a builder on a hauler', () => {
    const s = docked(2);
    s.run.ships.push(makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', s.run.system.station.pos));
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'buyHull', hullId: 'hauler' }]);
  });

  it('still buys a second drone before any hauler', () => {
    expect(orders(botCommands(docked(1), { warp: false }))).toEqual([{ t: 'buyHull', hullId: 'drone' }]);
  });

  it('buys a first drone before the tier-2 laser', () => {
    expect(orders(botCommands(docked(0, 1), { warp: false }))).toEqual([{ t: 'buyHull', hullId: 'drone' }]);
  });

  it('upgrades the flagship laser to tier 2 before a second drone', () => {
    const s = docked(1, 1);
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'upgrade', shipId: flagship(s.run).id, slot: 0 }]);
  });

  it('saves for the tier-2 laser instead of buying a second drone', () => {
    const s = docked(1, 1);
    // Enough for an 80-ore drone above the ice reserve (banked fuel covers it), short of the 150-ore laser.
    s.run.bank = { ore: 100, ice: 60, crystal: 0, alloy: 0, fuel: 25 };
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'buyHull')).toBe(false);
  });

  it('deploys an outpost beside the flagship once it has a hauler, when no construction drone can be bought', () => {
    const { s, large } = besideLarge(true);
    fillFleet(s);
    expect(botCommands(s, { warp: false })).toContainEqual({ t: 'deployOutpost', rockId: large.id });
  });

  it('buys one construction drone once it has two mining drones, ahead of the hauler', HEAVY, () => {
    const s = docked(2);
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'buyHull', hullId: 'constructionDrone' }]);
    s.run.ships.push(makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', s.run.system.station.pos));
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'buyHull' && c.hullId === 'constructionDrone')).toBe(
      false,
    );
  });

  it('stops flagship deploys once a construction drone exists', HEAVY, () => {
    const { s, large } = besideLarge(true);
    fillFleet(s);
    expect(botCommands(s, { warp: false })).toContainEqual({ t: 'deployOutpost', rockId: large.id });
    s.run.ships.pop();
    s.run.ships.push(makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', s.run.system.station.pos));
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'deployOutpost')).toBe(false);
  });

  it('leaves outposts to the construction drone it is about to buy', () => {
    const { s } = besideLarge(true);
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'deployOutpost')).toBe(false);
  });

  it('deploys no outpost without a hauler to service it', () => {
    const { s } = besideLarge(false);
    fillFleet(s);
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'deployOutpost')).toBe(false);
  });
});

describe('balance bot defenses and coverage (#275)', () => {
  it('enables autoRepair on live fleet ships once the run is underway', () => {
    const s = docked(2);
    const builder = makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', s.run.system.station.pos);
    s.run.ships.push(builder);
    // At time 0, no autoRepair toggles are emitted.
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'shipAuto')).toBe(false);
    s.run.time = 1;
    const cmds = botCommands(s, { warp: false }).filter((c) => c.t === 'shipAuto');
    expect(cmds).toHaveLength(3);
    expect(cmds.every((c) => c.t === 'shipAuto' && c.kind === 'repair' && c.on)).toBe(true);
    expect(cmds.some((c) => c.t === 'shipAuto' && c.shipId === flagship(s.run).id)).toBe(false);
    for (const c of cmds) send(s, c);
    expect(botCommands(s, { warp: false }).some((c) => c.t === 'shipAuto')).toBe(false);
  });

  it('buys a defensive slot in systems with hazards and installs shields/armor', () => {
    const s = docked(0);
    s.profile.warps = 2;
    const fs = flagship(s.run);
    fs.slots = [
      { type: 'laser', variant: 'focused', tier: 3 },
      { type: 'engine', variant: 'ion', tier: 3 },
      { type: 'cargo', variant: 'standard', tier: 3 },
      { type: 'sensor', variant: 'standard', tier: 3 },
    ];
    fillFleet(s);
    for (const ship of s.run.ships) {
      if (ship === fs) continue;
      ship.pos = { x: 1e5, z: 1e5 }; // undocked so flagship is the only docked ship
    }
    const buy = orders(botCommands(s, { warp: false }));
    expect(buy).toEqual([{ t: 'buySlot', shipId: fs.id }]);
    for (const c of buy) send(s, c);
    // The new empty slot gets a shield on the flagship.
    expect(orders(botCommands(s, { warp: false }))).toEqual([
      { t: 'install', shipId: fs.id, slot: 4, comp: 'shield', variant: 'standard' },
    ]);
  });

  it('fits armor on builders instead of sensors, and vector thrusters on support engines', () => {
    const s = docked(0);
    const fs = flagship(s.run);
    fs.slots = [
      { type: 'laser', variant: 'focused', tier: 3 },
      { type: 'engine', variant: 'ion', tier: 3 },
      { type: 'cargo', variant: 'standard', tier: 3 },
      { type: 'sensor', variant: 'standard', tier: 3 },
    ];
    const b = makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', s.run.system.station.pos);
    b.slots = [{ type: 'cargo', variant: 'standard', tier: 1 }, null];
    s.run.ships.push(b);
    fillFleet(s);
    for (const ship of s.run.ships) if (ship !== fs && ship !== b) ship.pos = { x: 1e5, z: 1e5 };

    expect(orders(botCommands(s, { warp: false }))).toEqual([
      { t: 'install', shipId: b.id, slot: 1, comp: 'armor', variant: 'standard' },
    ]);
    b.slots = [
      { type: 'cargo', variant: 'standard', tier: 1 },
      { type: 'armor', variant: 'standard', tier: 1 },
      { type: 'shield', variant: 'standard', tier: 1 },
      null,
    ];
    expect(orders(botCommands(s, { warp: false }))).toEqual([
      { t: 'install', shipId: b.id, slot: 3, comp: 'engine', variant: 'thruster' },
    ]);
  });

  it('buys a harvester in late systems once the core fleet is fielded', () => {
    const s = docked(2);
    s.profile.warps = 6;
    const st = s.run.system.station.pos;
    s.run.ships.push(makeShip(s.run, s.profile, 'constructionDrone', 'Builder-1', st));
    s.run.ships.push(makeShip(s.run, s.profile, 'hauler', 'Hauler-1', st));
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'buyHull', hullId: 'harvester' }]);
  });
});

/** Maxes the perks that would otherwise undercut the furnace's price. */
function maxCheapPerks(s: GameState): void {
  Object.assign(s.profile.perks, { yield: 10, optics: 10, thrust: 8, kit: 5 });
}

describe('balance bot doctrines', () => {
  it('picks one doctrine pair from the seed once the respec window is underway', () => {
    const haul = newGame(1); // 1 % 3 = haul, odd → courier
    expect(botCommands(haul).some((c) => c.t === 'chooseDoctrine')).toBe(false);
    haul.run.time = 1;
    haul.profile.doctrines.fleet = 'swarm';
    expect(botCommands(haul).filter((c) => c.t === 'chooseDoctrine')).toEqual([
      { t: 'chooseDoctrine', pair: 'haul', side: 'courier' },
    ]);
    const focus = newGame(2); // 2 % 3 = focus, even → survey
    focus.run.time = 1;
    expect(botCommands(focus).filter((c) => c.t === 'chooseDoctrine')).toEqual([
      { t: 'chooseDoctrine', pair: 'focus', side: 'survey' },
    ]);
    const fleet = newGame(6); // 6 % 3 = fleet, even → swarm
    fleet.run.time = 1;
    expect(botCommands(fleet).filter((c) => c.t === 'chooseDoctrine')).toEqual([
      { t: 'chooseDoctrine', pair: 'fleet', side: 'swarm' },
    ]);
    fleet.profile.doctrines.fleet = 'swarm';
    expect(botCommands(fleet).some((c) => c.t === 'chooseDoctrine')).toBe(false);
    fleet.run.time = TUNING.doctrineWindow;
    fleet.profile.doctrines.fleet = null;
    expect(botCommands(fleet).some((c) => c.t === 'chooseDoctrine')).toBe(false);
  });
});

describe('balance bot refinery perks', () => {
  it('researches no refinery perk while the warp fuel refines quickly', () => {
    const s = newGame(1000);
    s.profile.data = 2; // affords only furnace 1 (cost 2) or a cheap perk at level 1
    maxCheapPerks(s);
    expect(orders(botCommands(s, { warp: false }))[0]).not.toEqual({ t: 'buyPerk', perk: 'furnace' });
  });

  it('researches the furnace once refining the warp fuel takes over a minute', () => {
    const s = newGame(1000);
    s.profile.warps = 5; // 50 × 1.3^5 ≈ 186 fuel ≈ 93 s of refining
    s.profile.data = 2;
    maxCheapPerks(s);
    expect(orders(botCommands(s, { warp: false }))[0]).toEqual({ t: 'buyPerk', perk: 'furnace' });
  });
});

describe('balance bot exploration', () => {
  it('pings and claims a derelict, and a claim never pays twice', () => {
    const s = newGame(1);
    let pings = 0;
    runBot(s, {
      seconds: 600,
      warp: false,
      commands: (cmds) => {
        pings += cmds.filter((c) => c.t === 'ping').length;
      },
      after: (st) => st.run.exploration.claimed.length > 0,
    });

    expect(pings).toBeGreaterThan(1);
    expect(s.run.exploration.revealed.length).toBeGreaterThan(0);
    const claimed = s.run.exploration.claimed;
    expect(claimed.length).toBeGreaterThan(0);
    expect(new Set(claimed).size).toBe(claimed.length);

    for (const id of claimed) {
      const dl = anomalies(s.run)[id];
      expect(dl?.kind).toBe('derelict');
      if (dl?.kind !== 'derelict') continue;
      const before = { ...s.run.bank };
      flagship(s.run).pos = { ...dl.pos };
      runTicks(s, 3);
      expect(s.run.bank).toEqual(before);
    }
  });
});

describe('balance bot combat', () => {
  it('fights a nearby raider when healthy and flees to dock when below hull threshold', () => {
    const s = orderOnly();
    const fs = flagship(s.run);
    fs.pos = { x: s.run.system.station.pos.x + 600, z: s.run.system.station.pos.z };
    s.run.pirates.raiders.push({
      id: 7,
      pos: { x: fs.pos.x + 120, z: fs.pos.z },
      vel: { x: 0, z: 0 },
      angle: 0,
      hp: 75,
      maxHp: 75,
      targetId: fs.id,
      beamOn: true,
      idleTime: 0,
    });
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'attack', shipId: fs.id, raiderId: 7 }]);

    fs.hull = 20; // below shipFleeHullShare (50%)
    expect(orders(botCommands(s, { warp: false }))).toEqual([{ t: 'dock', shipId: fs.id }]);
  });
});

describe('balance bot station market trading', () => {
  it('spends credits to buy needed warp ice when fuel is short', () => {
    const s = orderOnly();
    s.profile.warps = 1;
    fillFleet(s);
    for (const ship of s.run.ships) ship.pos = { x: 0, z: 0 };
    s.run.bank.alloy = 30;
    s.run.bank.crystal = 15;
    const p = marketPrices(s.profile.seed, s.run.system);
    s.run.credits = p.ice.buy * 10;
    const cmds = orders(botCommands(s, { warp: false }));
    expect(cmds).toContainEqual({ t: 'marketBuy', resource: 'ice', count: 10 });
  });

  it('sells surplus ore to fulfill an active tradeOre contract', () => {
    const s = orderOnly();
    s.profile.warps = 1;
    fillFleet(s);
    for (const ship of s.run.ships) ship.pos = { x: 0, z: 0 };
    s.run.bank.ore = 260;
    s.run.bank.fuel = 1000;
    s.run.contracts.active = {
      id: 1,
      kind: 'tradeOre',
      faction: 'foundry',
      target: 40,
      progress: 0,
      timeLimit: 360,
      timeLeft: 300,
      reward: {},
      credits: 50,
      data: 0,
    };
    const cmds = orders(botCommands(s, { warp: false }));
    expect(cmds).toContainEqual({ t: 'marketSell', resource: 'ore', count: 40 });
  });
});
