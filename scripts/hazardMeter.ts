// Hazard meter for the balance harness (#208). The sim records no damage sources, so the meter diffs each
// ship's hull and shield around every tick and attributes the loss: star heat and flare damage are recomputed
// from the same formulas the tick uses, and what is left is a collision (a comet if one overlaps the ship) or
// "other" (a volatile blast). Nothing here touches GameState, so the save shape is unchanged.

import { FLARES, HAZARD_LEVELS, type HazardLevel } from '../src/data/hazards';
import { TUNING } from '../src/data/tuning';
import { isDocked } from '../src/sim/economy';
import { flareExposure } from '../src/sim/hazards';
import { HULLS } from '../src/data/hulls';
import { shipStats } from '../src/sim/ships';
import type { GameState } from '../src/sim/types';

export const DAMAGE_SOURCES = ['collision', 'heat', 'flare', 'comet', 'pirate', 'other'] as const;
export type DamageSource = (typeof DAMAGE_SOURCES)[number];

/** What one warp's hazards cost. Damage is post-armor hull loss, summed over every ship. */
export interface HazardTally {
  /** Hull lost per source. */
  hull: Record<DamageSource, number>;
  /** Damage before armor, shields and hull took their share (the denominator for the three below). */
  raw: number;
  /** Raw damage armor turned away. */
  armor: number;
  /** Raw damage shields soaked up (post-armor, shield regeneration within the tick is netted off). */
  shield: number;
  /** Collision hull loss split by the ship's role (#174 diagnosis). */
  collisionRole: Record<ShipRole, number>;
  /** Collision hull loss split by what the ship was doing (its status kind; 'none' for the player-flown flagship). */
  collisionStatus: Record<string, number>;
  /** Collisions that did damage, and the sum of the victims' speeds just before the tick. */
  hits: number;
  hitSpeed: number;
  /** Ships destroyed (flagship and drones alike). */
  shipsLost: number;
  /** Ore paid to repair hulls (repair costs ore, not credits). */
  repairOre: number;
}

export type ShipRole = 'flagship' | 'drone' | 'hauler' | 'builder';

export const newTally = (): HazardTally => ({
  hull: { collision: 0, heat: 0, flare: 0, comet: 0, pirate: 0, other: 0 },
  collisionRole: { flagship: 0, drone: 0, hauler: 0, builder: 0 },
  collisionStatus: {},
  hits: 0,
  hitSpeed: 0,
  raw: 0,
  armor: 0,
  shield: 0,
  shipsLost: 0,
  repairOre: 0,
});

/** Total hull damage across sources. */
export const hullTotal = (t: HazardTally): number => DAMAGE_SOURCES.reduce((n, s) => n + t.hull[s], 0);

interface Snap {
  hull: number;
  shield: number;
  maxHull: number;
  dmgMul: number;
  size: number;
  x: number;
  z: number;
  collisionCd: number;
  role: ShipRole;
  speed: number;
}

export interface HazardMeter {
  tally: HazardTally;
  /** Call right before each tick. */
  before(state: GameState): void;
  /** Call right after each tick; a tick that warped (a fresh run) is skipped. */
  after(state: GameState): void;
}

/** A meter for one warp of `state`, played at hazard `level`. */
export function createHazardMeter(state: GameState, level: HazardLevel): HazardMeter {
  const tally = newTally();
  const snaps = new Map<number, Snap>();
  const dt = 1 / TUNING.simHz;
  const lostBase = state.profile.stats.shipsLost;
  let warps = state.profile.warps;

  return {
    tally,
    before(s) {
      snaps.clear();
      warps = s.profile.warps;
      for (const sh of s.run.ships) {
        const st = shipStats(sh, s.profile);
        snaps.set(sh.id, {
          hull: sh.hull,
          shield: sh.shield,
          maxHull: st.maxHull,
          dmgMul: st.dmgMul,
          size: st.size,
          x: sh.pos.x,
          z: sh.pos.z,
          collisionCd: sh.collisionCd,
          role: HULLS[sh.hullId].role as ShipRole,
          speed: Math.hypot(sh.vel.x, sh.vel.z),
        });
      }
    },
    after(s) {
      if (s.profile.warps !== warps) return;
      tally.shipsLost = s.profile.stats.shipsLost - lostBase;
      const { run, profile } = s;
      const sys = run.system;
      const flare = FLARES[sys.starClass];
      for (const [id, prev] of snaps) {
        if (prev.hull <= 0) continue; // waiting to be rebuilt
        const ship = run.ships.find((x) => x.id === id);
        const st = ship ? shipStats(ship, profile) : null;
        const dead = !ship || ship.hull <= 0;
        let hullLoss: number;
        let shieldLoss: number;
        if (dead) {
          hullLoss = prev.hull;
          shieldLoss = prev.shield;
        } else {
          hullLoss = Math.max(0, prev.hull - ship.hull);
          const regen = Math.min(st!.maxShield, prev.shield + st!.shieldRegen * dt);
          shieldLoss = Math.max(0, regen - ship.shield);
          if (ship.hull > prev.hull && ship.hull === st!.maxHull && st!.maxHull === prev.maxHull && isDocked(run, ship))
            tally.repairOre += Math.ceil((st!.maxHull - prev.hull) * TUNING.repairOrePerHull);
        }
        const taken = hullLoss + shieldLoss;
        if (taken <= 0) continue;
        const mul = st?.dmgMul ?? prev.dmgMul;
        const raw = mul > 0 ? taken / mul : taken;
        tally.raw += raw;
        tally.armor += raw - taken;
        tally.shield += shieldLoss;

        // Split the hull loss by source. Heat and flare are recomputed; the rest is a hit or a blast.
        const pos = ship?.pos ?? { x: prev.x, z: prev.z };
        let left = hullLoss;
        if (Math.hypot(pos.x, pos.z) < sys.heatRadius) {
          const d = Math.hypot(pos.x, pos.z);
          const k = 1 - (d - sys.starRadius) / (sys.heatRadius - sys.starRadius);
          const heat = Math.min(left, TUNING.starHeatDps * Math.max(0.2, k) * dt * mul);
          tally.hull.heat += heat;
          left -= heat;
        }
        if (ship && flare) {
          const k = flareExposure(run, ship);
          const fl = Math.min(left, flare.dps * HAZARD_LEVELS[level].damage * k * dt * mul);
          tally.hull.flare += fl;
          left -= fl;
        }
        if (left > 0) {
          const hit = ship ? ship.collisionCd > prev.collisionCd : false;
          let src: DamageSource = hit ? 'collision' : 'other';
          if (!hit && run.pirates.raiders.some((r) => r.beamOn && r.targetId === id)) src = 'pirate';
          // A ship removed this tick has no cooldown to read; a rock touching its last position will do.
          const pad = ship ? 5 : 20;
          const size = st?.size ?? prev.size;
          for (const r of run.rocks) {
            if (Math.hypot(pos.x - r.pos.x, pos.z - r.pos.z) >= r.radius + size + pad) continue;
            if (!ship || hit) src = r.comet ? 'comet' : 'collision';
            if (r.comet) break;
          }
          tally.hull[src] += left;
          if (src === 'collision') {
            tally.collisionRole[prev.role] += left;
            const kind = (ship && s.out.status.get(id)?.kind) || 'none';
            tally.collisionStatus[kind] = (tally.collisionStatus[kind] ?? 0) + left;
            tally.hits += 1;
            tally.hitSpeed += prev.speed;
          }
        }
      }
    },
  };
}
