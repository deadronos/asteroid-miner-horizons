// The fixed-step simulation tick. Order of operations:
// commands → time and sensor cooldown → orbits → rocks → hazards → outposts → ships (pilot, collide, heat, dock) →
// exploration (derelict salvage) → pickups → belt regrowth → refinery → contracts → achievements.

import { range } from '../core/rng';
import { damp, dist, integrate, len, type Vec2, hypot2 } from '../core/vec';
import { HAZARD_LEVELS, FLARES, type HazardLevel } from '../data/hazards';
import { walletValue, RESOURCES, formatWallet, walletTotal } from '../data/resources';
import { TUNING } from '../data/tuning';
import { updateAchievements } from './achievements';
import { DEFAULT_ASSISTS, DEFAULT_FLEET_AUTO, type Assists, type FleetAuto } from './assists';
import { builderThink } from './builder';
import { haulerThink, updateOutposts } from './automation';
import { applyCommand, type Command } from './commands';
import { contractProgress, updateContracts } from './contracts';
import { isDocked } from './economy';
import { updateExploration } from './exploration';
import { serviceDocked } from './fleetAuto';
import { spawnBeltRock } from './generate';
import { flareExposure, updateHazards } from './hazards';
import type { CollideQuery, PickupShipQuery, SimIndex } from './index';
import { systemEffects } from './modifiers';
import { droneThink, runOrder } from './pilot';
import { fightRaider, nearestThreat, updatePirates } from './pirates';
import { updateRefinery } from './refining';
import { cargoFree, damageShip, isAlive, isBuilder, isFlagship, isHauler, type ShipStats } from './ships';
import { setStatus } from './status';
import { steer, type TickCtx } from './steering';
import { magnetPull } from './traits';
import type { GameState, Rock, Run, Ship } from './types';

export interface TickInput {
  /** WASD vector for the selected ship; (0,0) when idle. */
  thrust: Vec2;
  commands: Command[];
  assists?: Assists;
  /** Autorepair threshold and spending reserve; absent means the defaults. */
  automation?: FleetAuto;
  /** Hazard difficulty; absent means 'off'. */
  hazards?: HazardLevel;
}

/** Applies and clears queued commands. Also used while paused so menus still work. */
export function applyCommands(state: GameState, commands: Command[]): void {
  for (const c of commands) applyCommand(state, c);
  commands.length = 0;
}

export function tick(state: GameState, dt: number, input: TickInput, index: SimIndex): void {
  applyCommands(state, input.commands);

  const { run } = state;
  run.time += dt;
  state.profile.stats.time += dt;
  if (run.exploration.pingCd > 0) run.exploration.pingCd = Math.max(0, run.exploration.pingCd - dt);

  const planets = run.system.planets;
  for (let i = 0; i < planets.length; i++) {
    const p = planets[i]!;
    p.angle += p.speed * dt;
    const moons = p.moons;
    for (let j = 0; j < moons.length; j++) moons[j]!.angle += moons[j]!.speed * dt;
  }

  // Rocks drift on slow circular orbits; fragments settle back into them.
  const settle = 1 - damp(0.25, dt);
  const rocks = run.rocks;
  let shipHashReady = false;
  for (let i = 0; i < rocks.length; i++) {
    const r = rocks[i]!;
    if (r.comet) {
      integrate(r, dt);
      continue;
    }
    const d = len(r.pos) || 1;
    const tx = (-r.pos.z / d) * TUNING.rockOrbitSpeed;
    const tz = (r.pos.x / d) * TUNING.rockOrbitSpeed;
    r.vel.x += (tx - r.vel.x) * settle;
    r.vel.z += (tz - r.vel.z) * settle;

    if (r.trait === 'magnetic') {
      if (!shipHashReady) {
        index.shipHash.rebuild(run.ships);
        shipHashReady = true;
      }
      magnetPull(run, r, dt, index);
    }
    integrate(r, dt);
  }
  const level = input.hazards ?? 'off';
  updateHazards(state, dt, level);
  index.rebuild(state);
  updateOutposts(state, index, dt);

  const ctx = index.beginTick(
    state,
    dt,
    input.assists ?? DEFAULT_ASSISTS,
    input.automation ?? DEFAULT_FLEET_AUTO,
    level,
  );

  // Index-based so a ship removed in `updateShip` (an in-place `removeItem`)
  // does not shift the next ship into an already-visited slot. A volatile blast
  // can remove several ships in one call, so a removal rewinds the scan and
  // `updatedShipIds` keeps an already-ticked ship from running twice.
  try {
    const updated = index.updatedShipIds;
    updated.clear();
    for (let i = 0; i < run.ships.length; i++) {
      const ship = run.ships[i]!;
      if (updated.has(ship.id)) continue;
      updated.add(ship.id);
      const before = run.ships.length;
      updateShip(ctx, ship, index.stats.get(ship.id)!, input.thrust);
      if (run.ships.length !== before) i = -1;
    }
    updatePirates(ctx);
  } finally {
    index.endTick();
  }

  updateExploration(state);
  updatePickups(state, index, dt);
  regrowBelts(state, index, dt);
  updateRefinery(state, dt);
  updateContracts(state, dt, index, level !== 'off');
  updateAchievements(state);
}

/**
 * True once `ship` has died or been removed from the run, so the rest of its update must stop. A removed drone
 * always has no hull left (`damageShip` is the only removal during a tick), so no fleet scan is needed.
 */
const shipGone = (ship: Ship): boolean => !isAlive(ship) || ship.hull <= 0;

function updateShip(ctx: TickCtx, ship: Ship, st: ShipStats, thrust: Vec2): void {
  const { state, dt } = ctx;
  const { run } = state;

  if (!isAlive(ship)) {
    ship.respawn -= dt;
    if (ship.respawn <= 0) {
      ship.respawn = 0;
      ship.pos = { ...run.system.station.pos };
      ship.hull = st.maxHull;
      ship.shield = st.maxShield;
      state.out.log.push({ level: 'info', text: `${ship.name} rebuilt at the station.` });
    }
    return;
  }

  ship.beamOn = false;
  ship.beamTargetKind = undefined;
  ship.thrusting = false;
  ship.collisionCd = Math.max(0, ship.collisionCd - dt);

  const manual = ship.id === run.selectedId && (thrust.x !== 0 || thrust.z !== 0);
  if (manual) {
    ship.order = null;
    setStatus(state.out, ship.id, 'manual');
    steer(ctx, ship, st, thrust.x, thrust.z);
  } else if (!runOrder(ctx, ship, st)) {
    if (isHauler(ship)) haulerThink(ctx, ship, st);
    else if (isBuilder(ship)) builderThink(ctx, ship, st);
    else if (!isFlagship(ship)) droneThink(ctx, ship, st);
    else {
      // The flagship has no brain: drop the manual record it left behind, and auto-return fire on raiders in range.
      if (state.out.status.get(ship.id)?.kind === 'manual') state.out.status.delete(ship.id);
      if (run.pirates.raiders.length && !isDocked(run, ship) && st.dps > 0) {
        const threat = nearestThreat(run, ship.pos, st.range);
        if (threat) fightRaider(ctx, ship, st, threat);
      }
    }
  }

  // Inertia with gentle drag so space feels slick but controllable.
  const drag = damp(ship.thrusting ? 0.6 : 1.4, dt);
  ship.vel.x *= drag;
  ship.vel.z *= drag;
  integrate(ship, dt);
  if (!ship.beamOn && len(ship.vel) > 6) {
    const target = Math.atan2(ship.vel.z, ship.vel.x);
    let da = target - ship.angle;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    ship.angle += da * (1 - damp(10, dt));
  }

  collideRocks(ctx, ship, st);
  if (shipGone(ship)) return;

  // Star heat ramps up toward the photosphere.
  const sys = run.system;
  const dStar = len(ship.pos);
  if (dStar < sys.heatRadius) {
    const k = 1 - (dStar - sys.starRadius) / (sys.heatRadius - sys.starRadius);
    damageShip(state, ship, TUNING.starHeatDps * Math.max(0.2, k) * dt);
    if (
      ship.id === run.selectedId &&
      Math.floor(run.time) !== Math.floor(run.time - dt) &&
      Math.floor(run.time) % 3 === 0
    ) {
      state.out.log.push({ level: 'warn', text: `${ship.name} is overheating near the star!` });
    }
    if (shipGone(ship)) return;
  }

  const flareProfile = FLARES[sys.starClass];
  const k = flareProfile ? flareExposure(run, ship) : 0;
  if (flareProfile && k > 0) {
    damageShip(state, ship, flareProfile.dps * HAZARD_LEVELS[ctx.hazards].damage * k * dt);
    if (shipGone(ship)) return;
  }

  ship.shield = Math.min(st.maxShield, ship.shield + st.shieldRegen * dt);

  if (isDocked(run, ship)) {
    if (walletTotal(ship.cargo) > 0) unload(state, ship);
    if (!isFlagship(ship)) serviceDocked(state, ctx.index, ship, st, ctx.auto);
  }
}

function visitCollideRock(r: Rock, q: CollideQuery): void {
  const ctx = q.ctx!;
  const ship = q.ship!;
  const st = q.st!;
  if (!ctx.index.rockById.has(r.id) || shipGone(ship)) return;
  const dx = ship.pos.x - r.pos.x;
  const dz = ship.pos.z - r.pos.z;
  const d = hypot2(dx, dz) || 0.01;
  const overlap = r.radius + st.size - d;
  if (overlap <= 0) return;
  const nx = dx / d;
  const nz = dz / d;
  ship.pos.x += nx * overlap;
  ship.pos.z += nz * overlap;
  const rel = (ship.vel.x - r.vel.x) * nx + (ship.vel.z - r.vel.z) * nz;
  if (rel < 0) {
    ship.vel.x -= rel * nx * 1.5;
    ship.vel.z -= rel * nz * 1.5;
    // Small rocks get shoved around by the hit.
    if (!r.comet) {
      const push = (-rel * 8) / (r.radius * r.radius);
      r.vel.x -= nx * push * 10;
      r.vel.z -= nz * push * 10;
    }
    if (-rel > TUNING.collisionMinSpeed && ship.collisionCd <= 0) {
      ship.collisionCd = TUNING.collisionCooldown;
      ctx.state.out.fx.push({ t: 'impact', pos: { x: ship.pos.x - nx * st.size, z: ship.pos.z - nz * st.size } });
      damageShip(ctx.state, ship, (-rel - TUNING.collisionMinSpeed) * 0.35 + 3);
    }
  }
}

function collideRocks(ctx: TickCtx, ship: Ship, st: ShipStats): void {
  const q = ctx.index.qCollide;
  q.ctx = ctx;
  q.ship = ship;
  q.st = st;
  ctx.index.rockHash.queryWith(ship.pos, st.size + 50, q, visitCollideRock);
  q.ctx = null;
  q.ship = null;
  q.st = null;
}

function unload(state: GameState, ship: Ship): void {
  const { run } = state;
  const value = walletValue(ship.cargo);
  const parts = formatWallet(ship.cargo);
  for (const r of RESOURCES)
    if (ship.cargo[r] > 0) contractProgress(state, { t: 'deliver', resource: r, amount: ship.cargo[r] });
  for (const r of RESOURCES) {
    run.bank[r] += ship.cargo[r];
    ship.cargo[r] = 0;
  }
  run.runValue += value;
  if (value > 0 && isFlagship(ship)) state.profile.stats.unloads += 1;
  if (value > 0) state.out.fx.push({ t: 'dock', pos: { ...ship.pos }, shipId: ship.id, value });
  if (isFlagship(ship) && parts) state.out.log.push({ level: 'info', text: `${ship.name} unloaded ${parts}.` });
}

function visitPickupShip(s: Ship, q: PickupShipQuery): void {
  if (!isAlive(s)) return;
  const st = q.stats!.get(s.id)!;
  const dx = s.pos.x - q.px;
  const dz = s.pos.z - q.pz;
  if (dx * dx + dz * dz > st.magnet * st.magnet) return;
  const d = hypot2(dx, dz);
  if (
    d < st.magnet &&
    (d < q.bestD || (d === q.bestD && q.best !== null && s.id < q.best.id)) &&
    cargoFree(s, st) > 0.01
  ) {
    q.best = s;
    q.bestD = d;
  }
}

function updatePickups(state: GameState, index: SimIndex, dt: number): void {
  const { run } = state;
  const pickups = run.pickups;
  if (pickups.length === 0) return;
  const stats = index.stats;
  const drag = damp(0.8, dt);
  const maxMagnet = index.maxMagnet;
  const q = index.qPickupShip;
  if (maxMagnet > 0) {
    // Ships moved during the ship loop; refresh shipHash before querying magnet pull.
    index.shipHash.rebuild(run.ships);
    q.stats = stats;
  }
  let kept = 0;
  for (let i = 0; i < pickups.length; i++) {
    const p = pickups[i]!;
    p.age += dt;
    if (p.age > TUNING.pickupLifetime) continue; // dropped: age > lifetime
    p.vel.x *= drag;
    p.vel.z *= drag;

    let best: Ship | null = null;
    let bestD = Infinity;
    if (maxMagnet > 0) {
      q.px = p.pos.x;
      q.pz = p.pos.z;
      q.best = null;
      q.bestD = Infinity;
      index.shipHash.queryWith(p.pos, maxMagnet, q, visitPickupShip);
      best = (q as PickupShipQuery).best;
      bestD = q.bestD;
    }
    if (best) {
      const st = stats.get(best.id)!;
      const pull = TUNING.tractorSpeed * (0.4 + 0.6 * (1 - bestD / st.magnet));
      // A pickup sitting exactly on the ship has no direction to be pulled in (0 / 0), so it just rides along.
      if (bestD < 1e-6) {
        p.vel.x = best.vel.x;
        p.vel.z = best.vel.z;
      } else {
        p.vel.x = best.vel.x + ((best.pos.x - p.pos.x) / bestD) * pull;
        p.vel.z = best.vel.z + ((best.pos.z - p.pos.z) / bestD) * pull;
      }
      if (bestD < TUNING.pickupCollectRadius + st.size) {
        const take = Math.min(cargoFree(best, st), p.amount);
        best.cargo[p.kind] += take;
        state.profile.stats.unitsMined += take;
        p.amount -= take;
        state.out.fx.push({ t: 'collect', pos: { ...best.pos }, kind: p.kind, amount: take, shipId: best.id });
        if (p.amount <= 1e-6) continue; // consumed: dropped
      }
    }
    integrate(p, dt);
    pickups[kept++] = p;
  }
  pickups.length = kept;
  q.best = null;
  q.stats = null;
}

/** Belts slowly regrow so long sessions (and idle drones) never run dry. */
function regrowBelts(state: GameState, index: SimIndex, dt: number): void {
  const { run } = state;
  run.regrowTimer += dt;
  if (run.regrowTimer < TUNING.beltRegrowInterval * systemEffects(run.system.modifiers).regrowInterval) return;
  run.regrowTimer = 0;
  const belts = run.system.belts;
  const counts = index.beltCounts;
  counts.length = belts.length;
  counts.fill(0);
  for (const r of run.rocks) counts[r.belt] = (counts[r.belt] ?? 0) + 1;
  for (let i = 0; i < belts.length; i++) {
    if (counts[i]! >= belts[i]!.initialCount * TUNING.beltRegrowTarget) continue;
    // Spawn out of sight of every ship so rocks don't pop in on screen.
    for (let tries = 0; tries < 6; tries++) {
      const rock = spawnBeltRock(run, state.profile.seed, i, range(run.rng, 0, 1) < 0.5 ? 0 : 1);
      if (clearOfShips(run, rock)) break;
      run.rocks.pop();
    }
  }
}

const clearOfShips = (run: Run, rock: Rock): boolean => {
  for (const s of run.ships) if (dist(s.pos, rock.pos) <= 900) return false;
  return true;
};
