// Pirate raiders and combat (#175): deterministic patrol spawning from a
// dedicated RNG stream, target acquisition outside the station perimeter,
// beam combat, and salvage loot drops.

import { removeItem } from '../core/array';
import { makeRng, range } from '../core/rng';
import { damp, dist, distSq, hypot2, integrate, len, type Vec2 } from '../core/vec';
import { HAZARD_LEVELS, type HazardLevel } from '../data/hazards';
import { RAW_RESOURCES, type RawResource } from '../data/resources';
import { TUNING } from '../data/tuning';
import { contractProgress } from './contracts';
import { isDocked } from './economy';
import { yieldMul } from './mining';
import { damageShip, isAlive, type ShipStats } from './ships';
import { arrive, type TickCtx } from './steering';
import type { GameState, PirateState, Raider, Run, Ship } from './types';

export const PIRATE_IDLE_TIMEOUT = 35;
export const PIRATE_SPAWN_EDGE = 2600;
export const RAIDER_BASE_DPS = 8;
const MIN_SYS = 2;
const FIRST_DELAY = 110;
const MIN_INTERVAL = 145;
const MAX_INTERVAL = 225;
const MAX_ACTIVE = 2;
const SAFE_R = 210;
const RAIDER_HULL = 65;
const RAIDER_SIZE = 11;
const RAIDER_RANGE = 160;
const LASER_MUL = 0.65;

/** Fresh pirate subsystem state with an RNG stream derived from `(seed, system)`. */
export function newPirates(seed: number, number: number): PirateState {
  const rng = makeRng(((seed ^ 0x9e3779b1) + number * 2246822519) >>> 0);
  return { rng, nextId: 1, spawnTimer: FIRST_DELAY + range(rng, 0, 40), raiders: [], kills: 0 };
}

const sysScale = (n: number, step: number): number => 1 + step * Math.max(0, n - MIN_SYS);

/** Raider max hull in `systemNumber` (scales gently past `MIN_SYS`). */
export function raiderMaxHp(systemNumber: number): number {
  return RAIDER_HULL * sysScale(systemNumber, 0.12);
}

/** Raider weapon DPS in `systemNumber` at `level`. */
export function raiderDps(systemNumber: number, level: HazardLevel): number {
  return RAIDER_BASE_DPS * sysScale(systemNumber, 0.1) * HAZARD_LEVELS[level].damage;
}

/** Looks up an active raider by id. */
export function findRaider(run: Run, id: number): Raider | undefined {
  for (const r of run.pirates.raiders) if (r.id === id) return r;
  return undefined;
}

/** Nearest raider within `maxRange` of `pos` (or already targeting `shipId`). */
export function nearestThreat(run: Run, pos: Vec2, maxRange: number, shipId = -1): Raider | null {
  let best: Raider | null = null;
  let bestS = Infinity;
  const maxSq = maxRange * maxRange;
  for (const r of run.pirates.raiders) {
    const d2 = distSq(pos, r.pos);
    if (r.targetId !== shipId && d2 > maxSq) continue;
    const s = r.targetId === shipId ? d2 * 0.1 : d2;
    if (s < bestS) {
      bestS = s;
      best = r;
    }
  }
  return best;
}

/** Removes `raider`, drops salvage pickups from `run.pirates.rng`, and updates stats/contracts. */
export function destroyRaider(state: GameState, raider: Raider): void {
  const { run } = state;
  const { pirates, system } = run;
  removeItem(pirates.raiders, raider);
  pirates.kills += 1;
  state.out.fx.push({ t: 'explode', pos: { x: raider.pos.x, z: raider.pos.z } });
  contractProgress(state, { t: 'kill' });

  const sc = sysScale(system.number, 0.15);
  const mul = yieldMul(state);
  for (let i = 0; i < 3; i++) {
    const kind: RawResource = RAW_RESOURCES[i]!;
    const amount = (i < 2 ? (i ? 10 : 18) * sc : 2 + (system.number >> 1)) * mul;
    const a = range(pirates.rng, 0, Math.PI * 2);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const r = range(pirates.rng, 0, RAIDER_SIZE * 0.8);
    const spd = range(pirates.rng, 18, 45);
    run.pickups.push({
      id: run.nextId++,
      kind,
      amount,
      pos: { x: raider.pos.x + ca * r, z: raider.pos.z + sa * r },
      vel: { x: raider.vel.x * 0.3 + ca * spd, z: raider.vel.z * 0.3 + sa * spd },
      age: 0,
    });
  }
}

/** Flies `ship` into laser range of `raider` and fires its mining laser as a weapon. Returns true if killed. */
export function fightRaider(ctx: TickCtx, ship: Ship, st: ShipStats, raider: Raider): boolean {
  if (dist(ship.pos, raider.pos) > st.range) {
    arrive(ctx, ship, st, raider.pos, Math.max(40, st.range * 0.8));
    return false;
  }
  ship.beamOn = true;
  ship.beamTargetId = raider.id;
  ship.beamTargetKind = 'raider';
  ship.angle = Math.atan2(raider.pos.z - ship.pos.z, raider.pos.x - ship.pos.x);
  const k = damp(3, ctx.dt);
  ship.vel.x *= k;
  ship.vel.z *= k;
  const dmg = st.dps * LASER_MUL * ctx.dt;
  const killed = (raider.hp -= dmg) <= 0;
  if (killed) destroyRaider(ctx.state, raider);
  if (st.splash > 0) {
    const splashSq = (st.splash + RAIDER_SIZE) ** 2;
    const { raiders } = ctx.state.run.pirates;
    for (let i = raiders.length - 1; i >= 0; i--) {
      const other = raiders[i]!;
      if (
        other.id !== raider.id &&
        distSq(other.pos, raider.pos) <= splashSq &&
        (other.hp -= dmg * TUNING.splashMul) <= 0
      ) {
        destroyRaider(ctx.state, other);
      }
    }
  }
  return killed;
}

function spawnRaider(state: GameState): void {
  const { pirates, system } = state.run;
  const a = range(pirates.rng, 0, Math.PI * 2);
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const maxHp = raiderMaxHp(system.number);
  pirates.raiders.push({
    id: pirates.nextId++,
    pos: { x: ca * PIRATE_SPAWN_EDGE, z: sa * PIRATE_SPAWN_EDGE },
    vel: { x: -ca * 50, z: -sa * 50 },
    angle: a + Math.PI,
    hp: maxHp,
    maxHp,
    targetId: null,
    beamOn: false,
    idleTime: 0,
  });
}

function pickTarget(run: Run, raider: Raider): Ship | null {
  let best: Ship | null = null;
  let bestScore = Infinity;
  const safeSq = SAFE_R ** 2;
  const st = run.system.station.pos;
  for (const s of run.ships) {
    if (!isAlive(s) || isDocked(run, s) || distSq(s.pos, st) <= safeSq) continue;
    const d2 = distSq(raider.pos, s.pos);
    const score = s.id === raider.targetId ? d2 * 0.5 : d2;
    if (score < bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return best;
}

/** Advances pirate patrol spawning, target pursuit, weapon fire, and retreats. */
export function updatePirates(ctx: TickCtx): void {
  const { state, dt, hazards: level } = ctx;
  const { run, out } = state;
  const { pirates, system: sys } = run;
  const { raiders } = pirates;
  const active = level !== 'off' && sys.number >= MIN_SYS;
  if (!active && !raiders.length) return;

  if (active) {
    const scale = HAZARD_LEVELS[level].interval;
    if ((pirates.spawnTimer -= dt) <= 0) {
      pirates.spawnTimer = range(pirates.rng, MIN_INTERVAL, MAX_INTERVAL) * scale;
      if (raiders.length < MAX_ACTIVE) {
        spawnRaider(state);
        out.log.push({ level: 'major', text: '☠ Raider inbound!' });
        out.fx.push({ t: 'hazard', kind: 'pirate', phase: 'warn' });
      }
    }
  }

  const dps = active ? raiderDps(sys.number, level) : 0;
  const drag = damp(2.4, dt);

  for (let i = raiders.length - 1; i >= 0; i--) {
    const r = raiders[i]!;
    r.beamOn = false;
    const target = active ? pickTarget(run, r) : null;
    const rDist = len(r.pos) || 1;
    const retreating = !active || (!target && r.idleTime >= PIRATE_IDLE_TIMEOUT);
    let wx = 0;
    let wz = 0;

    if (target) {
      r.targetId = target.id;
      r.idleTime = 0;
      const dx = target.pos.x - r.pos.x;
      const dz = target.pos.z - r.pos.z;
      const d = hypot2(dx, dz) || 1;
      const close = d > RAIDER_RANGE * 0.72;
      wx = (close ? dx : -dz) / d;
      wz = (close ? dz : dx) / d;
      if (d <= RAIDER_RANGE) {
        r.beamOn = true;
        r.angle = Math.atan2(dz, dx);
        damageShip(state, target, dps * dt);
      }
    } else {
      r.targetId = null;
      r.idleTime += dt;
      if (retreating) {
        wx = r.pos.x;
        wz = r.pos.z;
      } else {
        wx = -r.pos.z;
        wz = r.pos.x;
      }
    }

    if (!retreating && rDist < sys.heatRadius + 90) {
      wx += (r.pos.x / rDist) * 2.5;
      wz += (r.pos.z / rDist) * 2.5;
    }

    const acc = (240 * dt) / (hypot2(wx, wz) || 1);
    r.vel.x += wx * acc;
    r.vel.z += wz * acc;
    r.vel.x *= drag;
    r.vel.z *= drag;
    integrate(r, dt);
    if (!r.beamOn && len(r.vel) > 8) r.angle = Math.atan2(r.vel.z, r.vel.x);
    if (retreating && rDist > PIRATE_SPAWN_EDGE + 100) removeItem(raiders, r);
  }
}
