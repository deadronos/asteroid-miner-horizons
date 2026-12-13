// One named handler per Command variant, dispatched through an exhaustive map
// keyed by Command['t']. Bodies are lifted verbatim from applyCommand so
// behaviour is unchanged; the map type makes a missing variant a compile error.

import { removeItem } from '../core/array';
import { COMPONENTS, isVariant, variantDef, type Tier } from '../data/components';
import { HULLS } from '../data/hulls';
import { FACTIONS } from '../data/contracts';
import {
  DOCTRINE_PAIR_IDS,
  DOCTRINE_PAIRS,
  DOCTRINE_SIDES,
  isDoctrineSide,
  sideCost,
  sideBonus,
  type DoctrinePairId,
} from '../data/doctrines';
import { PERKS } from '../data/perks';
import { credit, formatCost, pay, RESOURCE_INFO } from '../data/resources';
import { TUNING } from '../data/tuning';
import { deployOutpostAt, outpostAt, outpostBlock } from './automation';
import type { Command } from './commands'; // type-only (erased): no runtime cycle
import { adjustReputation, describeContract, fillBoard, initEscortRoute } from './contracts';
import { applyWarp } from './create';
import {
  halve,
  hullBlock,
  doctrineWindowOpen,
  perkCost,
  refitBlock,
  repairCost,
  scrapValue,
  slotCost,
  upgradeCost,
} from './economy';
import { applyPing } from './exploration';
import { findRock } from './generate';
import { applyDismissGate, applyFundGate, applyNewGamePlus } from './gate';
import { buyGood, sellGood } from './market';
import { findRaider } from './pirates';
import { batchCost, cancelRefine, jobLabel, queueRefine } from './refining';
import { applyBuyHull, clampToStats, findShip, flagship, isAlive, isBuilder, isFlagship, shipStats } from './ships';
import { canMine } from './traits';
import type { Fitted, GameState, Ship } from './types';

export type Handler<K extends Command['t']> = (state: GameState, cmd: Extract<Command, { t: K }>) => void;
export type Handlers = { [K in Command['t']]: Handler<K> };

function fail(state: GameState, msg: string): void {
  state.out.log.push({ level: 'warn', text: msg });
}

const refundFitted = (state: GameState, f: Fitted): void => credit(state.run.bank, scrapValue(f));

/** The eleven ship-scoped variants (everything with a shipId). */
type ShipCommand = Extract<Command, { shipId: number }>;

/**
 * Wraps a ship-scoped handler: resolves the ship and is a silent no-op when it
 * is missing (unchanged from the old shared `findShip` guard).
 */
const withShip =
  <K extends ShipCommand['t']>(fn: (state: GameState, ship: Ship, cmd: Extract<ShipCommand, { t: K }>) => void) =>
  (state: GameState, cmd: Extract<ShipCommand, { t: K }>): void => {
    const ship = findShip(state.run, cmd.shipId);
    if (!ship) return;
    fn(state, ship, cmd);
  };

/**
 * Rejects a refit that isn't docked/alive (warn-and-return, like before) and a
 * slot index that is out of bounds or not an integer (silent no-op); otherwise the
 * slot's current fitting, which may be null.
 */
function slotTarget(state: GameState, ship: Ship, slot: number): { cur: Fitted | null } | null {
  const block = refitBlock(state, ship);
  if (block) {
    fail(state, block);
    return null;
  }
  if (!Number.isInteger(slot) || slot < 0 || slot >= ship.slots.length) return null;
  return { cur: ship.slots[slot] ?? null };
}

export const handlers: Handlers = {
  buyPerk: (state, cmd) => {
    const { run, profile, out } = state;
    const cost = perkCost(state, cmd.perk);
    if (cost == null) return fail(state, 'Perk already maxed.');
    if (profile.data < cost) return fail(state, 'Not enough Horizon Data.');
    profile.data -= cost;
    profile.perks[cmd.perk] += 1;
    profile.stats.perks += 1;
    out.log.push({
      level: 'major',
      text: `Researched ${PERKS[cmd.perk].name} ${profile.perks[cmd.perk]}.`,
      event: 'research',
    });
    for (const s of run.ships) clampToStats(state, s);
  },

  chooseDoctrine: (state, cmd) => {
    const { profile, out } = state;
    if (!(DOCTRINE_PAIR_IDS as readonly string[]).includes(cmd.pair)) return fail(state, 'Unknown doctrine.');
    const pair = cmd.pair as DoctrinePairId;
    if (cmd.side !== null && !isDoctrineSide(pair, cmd.side))
      return fail(state, 'That choice is not part of this doctrine.');
    const current = profile.doctrines[pair];
    // Re-affirming the current side is a keep, including after the window has closed.
    if (cmd.side === current) return;
    if (!doctrineWindowOpen(state.run.time)) {
      if (current && cmd.side && isDoctrineSide(pair, cmd.side)) {
        return fail(
          state,
          `${DOCTRINE_SIDES[cmd.side].name} is locked: ${DOCTRINE_SIDES[current].name} is chosen. Respec at warp.`,
        );
      }
      return fail(state, 'Doctrines are locked until you warp.');
    }
    profile.doctrines[pair] = cmd.side;
    const def = DOCTRINE_PAIRS[pair];
    out.log.push(
      cmd.side
        ? {
            level: 'major',
            text: `${current ? 'Swapped to' : 'Chose'} ${DOCTRINE_SIDES[cmd.side].name}: ${sideBonus(DOCTRINE_SIDES[cmd.side])}, ${sideCost(DOCTRINE_SIDES[cmd.side])}.`,
            event: 'research',
          }
        : { level: 'major', text: `Cleared ${def.name}.`, event: 'research' },
    );
    for (const s of state.run.ships) clampToStats(state, s);
  },

  fundGate: (state, cmd) => {
    applyFundGate(state, { data: cmd.data });
  },

  newGamePlus: (state) => {
    applyNewGamePlus(state);
  },

  dismissGate: (state) => {
    applyDismissGate(state);
  },

  warp: (state, cmd) => {
    applyWarp(state, cmd.route);
  },

  refine: (state, cmd) => {
    const result = queueRefine(state.run, cmd.recipe, cmd.count);
    if ('error' in result) return fail(state, result.error);
    state.out.log.push({
      level: 'info',
      text: `Refinery: queued ${jobLabel(cmd.recipe, result.queued)}.`,
    });
  },

  cancelRefine: (state, cmd) => {
    const job = cancelRefine(state.run, cmd.jobId);
    if (!job) return;
    const refundCost = batchCost(job.recipe, job.count);
    state.out.log.push({
      level: 'info',
      text: `Refinery: cancelled ${jobLabel(job.recipe, job.count)}, refunded ${formatCost(refundCost)}.`,
    });
  },

  marketBuy: (state, cmd) => {
    const res = buyGood(state, cmd.resource, cmd.count);
    if ('error' in res) return fail(state, res.error);
    state.out.log.push({
      level: 'info',
      text: `Market: bought ${res.n}${RESOURCE_INFO[cmd.resource].icon} for ${res.cost} ¤.`,
    });
  },

  marketSell: (state, cmd) => {
    const res = sellGood(state, cmd.resource, cmd.count);
    if ('error' in res) return fail(state, res.error);
    state.out.log.push({
      level: 'info',
      text: `Market: sold ${res.n}${RESOURCE_INFO[cmd.resource].icon} for +${res.revenue} ¤.`,
    });
  },

  buyHull: (state, cmd) => {
    const block = hullBlock(state, cmd.hullId);
    if (block) return fail(state, block);
    applyBuyHull(state, cmd.hullId, scrapValue);
  },

  select: withShip((state, ship) => {
    state.run.selectedId = ship.id;
  }),

  move: withShip((state, ship, cmd) => {
    if (isAlive(ship)) ship.order = { kind: 'move', to: { ...cmd.to } };
  }),

  mine: withShip((state, ship, cmd) => {
    if (!isAlive(ship)) return;
    if (isBuilder(ship)) {
      const rock = findRock(state.run, cmd.rockId);
      if (!rock) return;
      if (rock.size !== 0 || rock.comet) return fail(state, 'Construction drones build on large asteroids.');
      if (outpostAt(state, rock.id)) return fail(state, 'That asteroid already hosts an outpost.');
      ship.order = { kind: 'build', rockId: rock.id };
      return;
    }
    const st = shipStats(ship, state.profile);
    if (st.dps <= 0) return fail(state, `${ship.name} has no mining laser fitted.`);
    const rock = findRock(state.run, cmd.rockId);
    if (!rock) return;
    if (outpostAt(state, rock.id)) return fail(state, 'That asteroid hosts an outpost; haulers collect from it.');
    if (!canMine(st, rock)) return fail(state, `Dense rock — needs a tier-${TUNING.denseMinLaserTier} laser.`);
    ship.order = { kind: 'mine', rockId: cmd.rockId };
  }),

  attack: withShip((state, ship, cmd) => {
    if (!isAlive(ship)) return;
    if (shipStats(ship, state.profile).dps <= 0) return fail(state, `${ship.name} has no mining laser fitted.`);
    if (findRaider(state.run, cmd.raiderId)) ship.order = { kind: 'attack', raiderId: cmd.raiderId };
  }),

  dock: withShip((state, ship) => {
    if (isAlive(ship)) ship.order = { kind: 'dock' };
  }),

  stop: withShip((_state, ship) => {
    ship.order = null;
    ship.aiTargetId = null;
  }),

  aiMode: withShip((_state, ship, cmd) => {
    ship.aiMode = cmd.mode;
    ship.aiTargetId = null;
  }),

  shipAuto: withShip((state, ship, cmd) => {
    if (isFlagship(ship)) return fail(state, 'The flagship is flown by hand.');
    if (cmd.kind === 'build') {
      if (!isBuilder(ship)) return fail(state, `${ship.name} cannot build outposts.`);
      ship.autoBuild = cmd.on;
    } else if (cmd.kind === 'repair') ship.autoRepair = cmd.on;
    else ship.autoUpgrade = cmd.on;
  }),

  repair: withShip((state, ship) => {
    const cost = repairCost(state, ship);
    const block = refitBlock(state, ship);
    if (block) return fail(state, block);
    if (cost <= 0) return;
    if (!pay(state.run.bank, { ore: cost })) return fail(state, `Repair needs ${cost} ore.`);
    ship.hull = shipStats(ship, state.profile).maxHull;
    state.out.log.push({ level: 'info', text: `${ship.name} repaired.` });
  }),

  scrap: withShip((state, ship) => {
    if (isFlagship(ship)) return fail(state, 'The flagship cannot be scrapped.');
    const block = refitBlock(state, ship);
    if (block) return fail(state, block);
    credit(state.run.bank, halve(HULLS[ship.hullId].cost));
    for (const f of ship.slots) if (f) refundFitted(state, f);
    removeItem(state.run.ships, ship);
    if (state.run.selectedId === ship.id) state.run.selectedId = flagship(state.run).id;
    state.out.log.push({ level: 'info', text: `${ship.name} scrapped for half value.` });
  }),

  upgrade: withShip((state, ship, cmd) => {
    const t = slotTarget(state, ship, cmd.slot);
    if (!t) return;
    const { cur } = t;
    const cost = upgradeCost(ship, cmd.slot);
    if (!cur || !cost) return;
    if (!pay(state.run.bank, cost)) return fail(state, 'Not enough resources for that upgrade.');
    cur.tier = (cur.tier + 1) as Tier;
    state.out.log.push({
      level: 'info',
      text: `${ship.name}: ${variantDef(cur.type, cur.variant).name} → T${cur.tier}.`,
    });
  }),

  buySlot: withShip((state, ship) => {
    const block = refitBlock(state, ship);
    if (block) return fail(state, block);
    const cost = slotCost(ship);
    if (!cost) return fail(state, `${ship.name} has every slot its hull allows.`);
    if (!pay(state.run.bank, cost)) return fail(state, `A new slot needs ${formatCost(cost)}.`);
    ship.slots.push(null);
    state.out.log.push({ level: 'info', text: `${ship.name}: slot ${ship.slots.length} added.` });
  }),

  remove: withShip((state, ship, cmd) => {
    const t = slotTarget(state, ship, cmd.slot);
    if (!t) return;
    const { cur } = t;
    if (!cur) return;
    refundFitted(state, cur);
    ship.slots[cmd.slot] = null;
    clampToStats(state, ship);
  }),

  install: withShip((state, ship, cmd) => {
    if (!Object.hasOwn(COMPONENTS, cmd.comp) || !isVariant(cmd.comp, cmd.variant))
      return fail(state, 'Unknown component variant.');
    const t = slotTarget(state, ship, cmd.slot);
    if (!t) return;
    const { cur } = t;
    if (cur?.type === cmd.comp) {
      const fitted = variantDef(cur.type, cur.variant).name;
      return fail(
        state,
        cur.variant === cmd.variant
          ? `${ship.name}: slot ${cmd.slot + 1} already holds a ${fitted}.`
          : `${ship.name}: slot ${cmd.slot + 1} already holds a ${fitted}. Remove it before fitting ${variantDef(cmd.comp, cmd.variant).name}.`,
      );
    }
    if (!pay(state.run.bank, variantDef(cmd.comp, cmd.variant).cost(1)))
      return fail(state, 'Not enough resources for that component.');
    if (cur) refundFitted(state, cur);
    ship.slots[cmd.slot] = { type: cmd.comp, variant: cmd.variant, tier: 1 };
    state.profile.stats.installs += 1;
    clampToStats(state, ship);
    state.out.log.push({
      level: 'info',
      text: `${ship.name}: installed ${variantDef(cmd.comp, cmd.variant).name}.`,
    });
  }),

  acceptContract: (state, cmd) => {
    const board = state.run.contracts;
    if (board.active) return fail(state, 'Finish or abandon the current contract first.');
    const offer = board.offers.find((o) => o.id === cmd.contractId);
    if (!offer) return fail(state, 'That contract is no longer offered.');
    board.offers = board.offers.filter((o) => o !== offer);
    board.active = {
      ...offer,
      progress: 0,
      timeLeft: offer.timeLimit,
      ...(offer.kind === 'escort' ? { escort: initEscortRoute(board, state.run.system) } : {}),
    };
    fillBoard(board, state.run.system.number, state.profile.reputation);
    state.out.log.push({ level: 'info', text: `Contract accepted: ${describeContract(offer)}.` });
  },

  deployOutpost: (state, cmd) => {
    const { run } = state;
    const rock = findRock(run, cmd.rockId);
    const block = outpostBlock(state, rock, flagship(run));
    if (block || !rock) return fail(state, block ?? 'That rock is gone.');
    deployOutpostAt(state, rock);
  },

  ping: (state) => {
    applyPing(state);
  },

  dismissGoals: (state) => {
    if (state.profile.goalsDismissed) return;
    state.profile.goalsDismissed = true;
    state.out.log.push({ level: 'info', text: 'First steps hidden. The help box still lists the controls.' });
  },

  abandonContract: (state) => {
    const board = state.run.contracts;
    const c = board.active;
    if (!c) return;
    board.failed++;
    const repLoss = adjustReputation(state.profile, c.faction, -1);
    const repNote = repLoss < 0 ? ` (${FACTIONS[c.faction].short} -1 rep)` : '';
    board.active = null;
    state.out.log.push({ level: 'info', text: `Contract abandoned: ${describeContract(c)}.${repNote}` });
  },
};
