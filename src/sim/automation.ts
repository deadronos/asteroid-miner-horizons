// Automation tier (#39): mining outposts on large rocks and the hauler AI that
// ferries cargo from miners and outposts back to the station. Nothing here
// draws from an RNG, so the run's rock and pickup sequence is untouched.

import { damp, dist, type Vec2 } from '../core/vec';
import { HULLS } from '../data/hulls';
import { RESOURCES, canAfford, emptyWallet, pay, walletTotal, type Wallet } from '../data/resources';
import { TUNING } from '../data/tuning';
import { isDocked } from './economy';
import { needsRepair } from './fleetAuto';
import type { SimIndex } from './index';
import { yieldMul } from './mining';
import { defendOrFlee, dodgeBlast, dodgeHazards, formationSlot, unsafe } from './pilot';
import { nearestThreat } from './pirates';
import { setStatus, type IdleReason } from './status';
import { arrive, brakeForRocks, type TickCtx } from './steering';
import {
  cargoFree,
  findShip,
  isAlive,
  isBuilder,
  isDrone,
  isFlagship,
  isHauler,
  isHoldFull,
  type ShipStats,
} from './ships';
import type { Automation, GameState, Outpost, Rock, Ship } from './types';

export const newAutomation = (): Automation => ({ outposts: [], extracted: 0 });

export const outpostAt = (state: GameState, rockId: number): Outpost | undefined =>
  state.run.automation.outposts.find((o) => o.rockId === rockId);

/** Why an outpost can't be deployed on `rock` right now, or null if it can. */
export function outpostBlock(state: GameState, rock: Rock | undefined, by: Ship): string | null {
  const { run } = state;
  if (!rock) return 'That rock is gone.';
  if (rock.size !== 0 || rock.comet) return 'Outposts need a large asteroid.';
  if (outpostAt(state, rock.id)) return 'That rock already hosts an outpost.';
  if (run.automation.outposts.length >= TUNING.outpostMax) return `Outpost limit reached (${TUNING.outpostMax}).`;
  const gap = dist(by.pos, rock.pos) - rock.radius - HULLS[by.hullId].size;
  if (!isAlive(by) || gap > TUNING.outpostDeployGap)
    return `Fly ${isFlagship(by) ? 'the flagship' : by.name} next to the rock to deploy an outpost.`;
  if (!canAfford(run.bank, TUNING.outpostCost)) return 'Not enough resources in the station bank';
  return null;
}

/**
 * Pays for and records an outpost on `rock`, counts it, frees every ship that was working the rock and logs it. The
 * caller has already checked `outpostBlock` (and, for builders, the reserve).
 */
export function deployOutpostAt(state: GameState, rock: Rock): Outpost {
  const { run, out } = state;
  pay(run.bank, TUNING.outpostCost);
  const outpost = makeOutpost(rock);
  run.automation.outposts.push(outpost);
  state.profile.stats.outposts += 1;
  // Nobody keeps cutting or building on a rock that now hosts an outpost.
  for (const s of run.ships) {
    if ((s.order?.kind === 'mine' || s.order?.kind === 'build') && s.order.rockId === rock.id) s.order = null;
    if (s.aiTargetId === rock.id) s.aiTargetId = null;
  }
  out.log.push({
    level: 'info',
    text: `Outpost deployed on a large ${rock.kind} asteroid (${Math.round(outpost.reserve)} units in reserve).`,
    event: 'outpost',
  });
  return outpost;
}

/** A fresh outpost on `rock`, its reserve sized from the rock's own units. */
export function makeOutpost(rock: Rock): Outpost {
  return {
    rockId: rock.id,
    kind: rock.kind,
    pos: { ...rock.pos },
    stored: emptyWallet(),
    reserve: rock.units * TUNING.outpostReserveMul,
  };
}

/** Moves up to `budget` units from `from` into `to`, resource by resource. Returns the units moved. */
export function transfer(from: Wallet, to: Wallet, budget: number): number {
  let moved = 0;
  for (const r of RESOURCES) {
    const n = Math.min(from[r], budget - moved);
    if (n <= 0) continue;
    from[r] -= n;
    to[r] += n;
    moved += n;
  }
  return moved;
}

/** Outposts follow their rock, extract into storage until it is full, and are dismantled once exhausted. */
export function updateOutposts(state: GameState, index: SimIndex, dt: number): void {
  const { run, out } = state;
  const auto = run.automation;
  const mul = yieldMul(state);
  let kept = 0;
  for (let i = 0; i < auto.outposts.length; i++) {
    const o = auto.outposts[i]!;
    const rock = index.rockById.get(o.rockId);
    if (!rock) {
      out.log.push({ level: 'warn', text: 'An outpost was lost with its asteroid.' });
      continue;
    }
    o.pos.x = rock.pos.x;
    o.pos.z = rock.pos.z;
    const stored = walletTotal(o.stored);
    if (o.reserve <= 0 && stored <= 1e-6) {
      out.log.push({ level: 'info', text: `An outpost's ${o.kind} reserve is exhausted; it has been dismantled.` });
      continue;
    }
    const take = Math.min(TUNING.outpostRate * dt, o.reserve, Math.max(0, TUNING.outpostCapacity - stored) / mul);
    if (take > 0) {
      o.reserve -= take;
      o.stored[o.kind] += take * mul;
      auto.extracted += take * mul;
    }
    auto.outposts[kept++] = o;
  }
  auto.outposts.length = kept;
}

/** Something a hauler can load from: a miner's hold or an outpost's storage. */
interface Source {
  /** Ship id or host rock id; both come from `run.nextId`, so they never collide. */
  id: number;
  pos: Vec2;
  vel: Vec2;
  /** Clearance radius: the miner's hull or the host rock. */
  radius: number;
  hold: Wallet;
  /** Rock to exempt from avoidance while approaching. */
  avoidId: number | null;
}

/** The source behind a hauler target id, or null when it has nothing left to give or sits in a hazard. */
function sourceFor(ctx: TickCtx, id: number): Source | null {
  const { run } = ctx.state;
  const o = outpostAt(ctx.state, id);
  if (o) {
    const rock = ctx.index.rockById.get(o.rockId);
    if (!rock || walletTotal(o.stored) <= 1e-6 || unsafe(ctx, rock.pos)) return null;
    return { id, pos: rock.pos, vel: rock.vel, radius: rock.radius, hold: o.stored, avoidId: rock.id };
  }
  const s = findShip(run, id);
  if (!s || !isMiner(ctx, s) || walletTotal(s.cargo) <= 1e-6 || unsafe(ctx, s.pos)) return null;
  return { id, pos: s.pos, vel: s.vel, radius: ctx.index.stats.get(s.id)!.size, hold: s.cargo, avoidId: null };
}

/** Ships that collect from miners and outposts: haulers, and construction drones with nothing to build. */
export const hauls = (ship: Ship): boolean => isHauler(ship) || isBuilder(ship);

/** A live mining drone out in the field (one docked at the station unloads itself). */
const isMiner = (ctx: TickCtx, s: Ship): boolean => isDrone(s) && isAlive(s) && !isDocked(ctx.state.run, s);

/**
 * Picks the fullest worthwhile source per unit of distance, skipping ones another hauler has claimed or that sit in
 * a flare zone or comet path. Miners count
 * within `haulRange` of the station; outposts anywhere, since the player placed them.
 */
function pickSource(ctx: TickCtx, ship: Ship): number | null {
  const { run } = ctx.state;
  const station = run.system.station.pos;
  let best: number | null = null;
  let bestScore = 0;
  const consider = (id: number, pos: Vec2, load: number): void => {
    if (unsafe(ctx, pos) || nearestThreat(run, pos, 300)) return;
    if (run.ships.some((h) => h !== ship && h.aiTargetId === id && hauls(h))) return;
    const score = load / (dist(ship.pos, pos) + 100);
    if (score > bestScore) {
      bestScore = score;
      best = id;
    }
  };
  for (const s of run.ships) {
    if (!isMiner(ctx, s)) continue;
    const load = walletTotal(s.cargo);
    if (load >= ctx.index.stats.get(s.id)!.cargoCap * TUNING.haulMinShare && dist(s.pos, station) <= TUNING.haulRange)
      consider(s.id, s.pos, load);
  }
  for (const o of run.automation.outposts) {
    const load = walletTotal(o.stored);
    if (load >= TUNING.haulMinOutpost) consider(o.rockId, o.pos, load);
  }
  return best;
}

/**
 * Hauler brain, used when a hauler has no manual order: comet path or flare → get clear · inside a breaking volatile rock's blast → back out · hull
 * below the autorepair threshold → repair at the station (#140) · full → unload at the
 * station · else load from the claimed (or the best) miner or outpost · else unload what it carries · else wait by
 * the station. Haulers never mine.
 */
export function haulerThink(ctx: TickCtx, ship: Ship, st: ShipStats): void {
  const { run } = ctx.state;
  const station = run.system.station.pos;
  const carrying = walletTotal(ship.cargo) > 1e-6;
  const full = isHoldFull(ship, st);
  if (dodgeHazards(ctx, ship, st, full || carrying)) {
    ship.aiTargetId = null;
    return;
  }
  const out = ctx.state.out;
  if (dodgeBlast(ctx, ship, st)) {
    setStatus(out, ship.id, 'heading');
    return;
  }
  if (defendOrFlee(ctx, ship, st, false)) return;
  if (needsRepair(ship, st, ctx.auto)) {
    ship.aiTargetId = null;
    if (!isDocked(run, ship)) {
      setStatus(out, ship.id, 'returning');
      arrive(ctx, ship, st, station, TUNING.dockRadius * 0.5, null);
    } else if (ctx.index.repairWait.has(ship.id)) setStatus(out, ship.id, 'idle', 'repairMoney');
    else setStatus(out, ship.id, 'repairing');
    return;
  }
  haulStep(ctx, ship, st);
}

/**
 * The collecting half of the hauler brain, after the reflexes: load from the claimed (or the best) miner or outpost ·
 * else unload what it carries · else wait by the station. `why` is the reason a construction drone is not building,
 * which the fleet panel shows beside its hauling or idle status.
 */
export function haulStep(ctx: TickCtx, ship: Ship, st: ShipStats, why: IdleReason | null = null): void {
  const { run, out } = ctx.state;
  const station = run.system.station.pos;
  const carrying = walletTotal(ship.cargo) > 1e-6;
  const full = isHoldFull(ship, st);
  let src = !full && ship.aiTargetId != null ? sourceFor(ctx, ship.aiTargetId) : null;
  if (!full && !src) {
    const id = pickSource(ctx, ship);
    src = id != null ? sourceFor(ctx, id) : null;
  }
  if (src) {
    ship.aiTargetId = src.id;
    setStatus(out, ship.id, ctx.index.outpostRocks.has(src.avoidId ?? -1) ? 'haulOutpost' : 'haulMiner', why);
    const reach = st.size + src.radius + TUNING.haulTransferGap;
    if (dist(ship.pos, src.pos) > reach) {
      arrive(ctx, ship, st, src.pos, reach * 0.9, src.avoidId);
      return;
    }
    // Hold station alongside and load, braking for nearby rocks so matching a moving miner never rams an asteroid.
    const k = damp(3, ctx.dt);
    ship.vel.x = src.vel.x + (ship.vel.x - src.vel.x) * k;
    ship.vel.z = src.vel.z + (ship.vel.z - src.vel.z) * k;
    if (ctx.assists.avoid) brakeForRocks(ctx, ship, st);
    transfer(src.hold, ship.cargo, Math.min(TUNING.haulTransferRate * ctx.dt, cargoFree(ship, st)));
    return;
  }

  ship.aiTargetId = null;
  if (carrying && ctx.assists.autoDock) {
    if (!isDocked(run, ship)) {
      setStatus(out, ship.id, 'returning');
      arrive(ctx, ship, st, station, TUNING.dockRadius * 0.5, null);
    } else setStatus(out, ship.id, 'unloading');
    return;
  }
  setStatus(out, ship.id, 'idle', why ?? (carrying ? 'holdLoaded' : 'nothingToHaul'));
  // Idle, or loaded without auto-dock: wait just off the station for work or a manual dock order.
  arrive(ctx, ship, st, formationSlot(station, ship.id, 110), 20, null);
}
