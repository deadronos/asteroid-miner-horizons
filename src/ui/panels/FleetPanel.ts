// Fleet list (status, hull and cargo bars, AI mode, autorepair/autoupgrade), the outposts list and the shipyard.

import { HULLS, HULL_IDS } from '../../data/hulls';
import { formatCost, walletTotal } from '../../data/resources';
import { TUNING } from '../../data/tuning';
import { hullBlock, isDocked } from '../../sim/economy';
import { droneCount, findShip, fleetCap, isAlive, isBuilder, isFlagship, isHauler, shipStats } from '../../sim/ships';
import type { IdleReason, ShipStatus } from '../../sim/status';
import type { Command } from '../../sim/commands';
import type { GameState, Ship } from '../../sim/types';
import { keyLabel } from '../../settings';
import { Panel, bar, h, setBlocked, setText } from '../dom';
import type { InputMode } from '../goals';
import type { PanelCtx } from './context';

const REASONS: Record<IdleReason, string> = {
  noRocks: 'no safe rocks in range',
  outpostLimit: 'outpost limit reached',
  noBuildSite: 'no build site',
  buildWaiting: 'waiting to build',
  belowReserve: 'bank below reserve',
  repairMoney: 'waiting for repair money',
  nothingToHaul: 'nothing to haul',
  holdLoaded: 'hold loaded, waiting for a dock order',
};

/** The line a brain's status shows in the fleet list; `holdShare` is cargo over capacity (0..1). */
export function formatStatus(st: ShipStatus, holdShare: number): string {
  const rock = st.rockKind ? `${st.large ? 'large ' : ''}${st.rockKind} rock` : '';
  const why = st.reason ? ` · ${REASONS[st.reason]}` : '';
  const hold = ` · hold ${Math.round(holdShare * 100)}%`;
  switch (st.kind) {
    case 'mining':
      return `Mining ${rock || 'rock'}${hold}`;
    case 'heading':
      return rock ? `Heading to ${rock}` : 'Repositioning';
    case 'collecting':
      return 'Collecting pickups';
    case 'returning':
      return `Returning to dock${holdShare >= 1 ? ' · hold full' : ''}`;
    case 'docked':
      return 'Docked';
    case 'repairing':
      return 'Docked · repairing';
    case 'unloading':
      return 'Docked · unloading';
    case 'haulOutpost':
      return st.reason ? `Hauling${why}` : 'Collecting from outpost';
    case 'haulMiner':
      return st.reason ? `Hauling${why}` : 'Collecting from drone';
    case 'buildHeading':
      return 'Heading to build an outpost';
    case 'building':
      return `Building outpost${rock ? ` on ${rock}` : ''}`;
    case 'avoidComet':
      return 'Avoiding comet';
    case 'flare':
      return 'Sheltering from flare';
    case 'fighting':
      return 'Fighting';
    case 'fleeing':
      return 'Fleeing';
    case 'escorting':
      return 'Escorting';
    case 'manual':
      return 'Flying manually';
    case 'idle':
      return `Idle${why || (holdShare >= 1 ? ' · hold full' : '')}`;
  }
}

export type FleetControl = 'mode' | 'repair' | 'upgrade' | 'build';

/** The control buttons a fleet row shows, in order: none for the flagship, no ASSIST/AUTO for haulers and builders. */
export function fleetControls(ship: Ship): FleetControl[] {
  if (isFlagship(ship)) return [];
  const out: FleetControl[] = [];
  if (!isHauler(ship) && !isBuilder(ship)) out.push('mode');
  out.push('repair', 'upgrade');
  if (isBuilder(ship)) out.push('build');
  return out;
}

/** The command a REPAIR / UPGRADE / BUILD button sends: flips that flag on `ship`. */
export function autoToggleCommand(ship: Ship, kind: 'repair' | 'upgrade' | 'build'): Command {
  const cur = kind === 'repair' ? ship.autoRepair : kind === 'upgrade' ? ship.autoUpgrade : ship.autoBuild;
  return { t: 'shipAuto', shipId: ship.id, kind, on: !cur };
}

/** The line the fleet list shows for a ship; exported so its precedence can be tested without the DOM. */
export function fleetStatus(state: GameState, s: Ship, cargoCap?: number): string {
  if (!isAlive(s)) return `Rebuilding ${Math.ceil(s.respawn)}s`;
  if (isDocked(state.run, s) && !s.order && isFlagship(s)) return 'Docked';
  if (s.order?.kind === 'mine') return s.beamOn ? 'Mining' : 'Approaching';
  if (s.order?.kind === 'attack') return 'Attacking';
  if (s.order?.kind === 'dock') return 'Returning';
  if (s.order?.kind === 'move') return 'Moving';
  const st = state.out.status.get(s.id);
  if (st?.kind === 'manual') return formatStatus(st, 0);
  if (isFlagship(s)) return s.beamOn ? 'Mining' : 'Idle';
  if (!st) return 'Standby';
  const cap = cargoCap ?? shipStats(s, state.profile).cargoCap;
  return formatStatus(st, cap > 0 ? walletTotal(s.cargo) / cap : 0);
}

/** Input-aware hint shown under Outposts when none have been deployed yet. */
export function outpostHintText(
  outpostKeys: readonly (string | null)[] | undefined,
  mode: InputMode = 'pointer',
): string {
  if (mode === 'touch') {
    return 'Fly next to a large asteroid, tap Outpost, then tap the asteroid. Haulers collect the output.';
  }
  if (mode === 'gamepad') {
    return 'Fly next to a large asteroid and press R3 to deploy an outpost. Haulers collect the output.';
  }
  const bound = outpostKeys?.filter(Boolean).map(keyLabel).join('/');
  const key = bound ? bound : 'the outpost key';
  return `Fly next to a large asteroid and press ${key} over it. Haulers collect the output.`;
}

export function createFleetPanel(el: HTMLElement, ctx: PanelCtx): Panel {
  const st = ctx.getState;
  let head: HTMLElement | null = null;
  const updateHead = (): void => {
    if (head) setText(head, `Fleet · ${droneCount(st().run)}/${fleetCap(st().profile)} drones`);
  };
  return new Panel(
    el,
    () => {
      const s = st();
      const outposts = s.run.automation.outposts.map((o) => o.rockId).join(',');
      return s.run.ships.map((x) => `${x.id}:${x.hullId}`).join(',') + `|${fleetCap(s.profile)}|${outposts}`;
    },
    (bind) => {
      const s0 = st();
      head = h('h3');
      bind(updateHead);
      const rowRefs: {
        id: number;
        row: HTMLElement;
        stat: HTMLElement;
        hb: ReturnType<typeof bar>;
        cb: ReturnType<typeof bar>;
        mode: HTMLButtonElement | null;
        repair: HTMLButtonElement | null;
        upgrade: HTMLButtonElement | null;
        build: HTMLButtonElement | null;
      }[] = [];
      const rows = s0.run.ships.map((ship) => {
        const id = ship.id;
        const name = h('span', { class: 'nm', text: `${isFlagship(ship) ? '★' : '▸'} ${ship.name}` });
        const stat = h('span', { class: 'st' });
        const hb = bar('hull mini');
        const cb = bar('cargo mini');
        const select = (): void => ctx.send({ t: 'select', shipId: id });
        const row = h('div', { class: 'shiprow', onclick: select }, name, stat, hb.el, cb.el);
        row.setAttribute('tabindex', '0');
        row.setAttribute('role', 'button');
        row.addEventListener('keydown', (e) => {
          if (e.target !== row) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            select();
          }
        });
        let mode: HTMLButtonElement | null = null;
        let repair: HTMLButtonElement | null = null;
        let upgrade: HTMLButtonElement | null = null;
        let build: HTMLButtonElement | null = null;
        const controls = fleetControls(ship);
        if (controls.length) {
          const ctl = h('div', { class: 'ctl' });
          if (controls.includes('mode')) {
            const title = 'Assist: work near the flagship · Auto: work near the station';
            mode = h('button', {
              class: 'mode',
              title,
              onclick: (e) => {
                e.stopPropagation();
                const cur = findShip(st().run, id);
                if (cur) ctx.send({ t: 'aiMode', shipId: id, mode: cur.aiMode === 'assist' ? 'auto' : 'assist' });
              },
            });
            mode.dataset.title = title;
            ctl.append(mode);
          }
          const toggle = (kind: 'repair' | 'upgrade' | 'build', text: string, title: string): HTMLButtonElement => {
            const btn = h('button', {
              class: 'mode auto',
              text,
              title,
              onclick: (e) => {
                e.stopPropagation();
                const cur = findShip(st().run, id);
                if (cur) ctx.send(autoToggleCommand(cur, kind));
              },
            });
            btn.dataset.title = title;
            ctl.append(btn);
            return btn;
          };
          repair = toggle(
            'repair',
            'REPAIR',
            'Autorepair: fly home and repair below the hull threshold (Menu → Gameplay)',
          );
          upgrade = toggle(
            'upgrade',
            'UPGRADE',
            'Autoupgrade: while docked, spend the bank above the reserve on slots and tiers',
          );
          if (controls.includes('build'))
            build = toggle(
              'build',
              'BUILD',
              'Autobuild: build outposts on large rocks near the station with the bank above the builder reserve (Menu → Gameplay). Click a large rock to send it there.',
            );
          row.append(ctl);
        }
        rowRefs.push({ id, row, stat, hb, cb, mode, repair, upgrade, build });
        return row;
      });
      // Ships are keyed by id:hullId in order, so a single linear pass updates every row without O(N) findShip scans.
      bind(() => {
        const s = st();
        const ships = s.run.ships;
        for (let i = 0; i < rowRefs.length; i++) {
          const ref = rowRefs[i]!;
          const cur = ships[i];
          if (!cur || cur.id !== ref.id) continue;
          const stt = shipStats(cur, s.profile);
          const selected = s.run.selectedId === cur.id;
          ref.row.classList.toggle('sel', selected);
          if (selected) ref.row.setAttribute('aria-current', 'true');
          else ref.row.removeAttribute('aria-current');
          setText(ref.stat, fleetStatus(s, cur, stt.cargoCap));
          ref.hb.set(cur.hull / stt.maxHull);
          ref.cb.set(walletTotal(cur.cargo) / stt.cargoCap);
          if (ref.mode) {
            setText(ref.mode, cur.aiMode === 'assist' ? 'ASSIST' : 'AUTO');
            ref.mode.setAttribute('aria-pressed', String(cur.aiMode === 'auto'));
          }
          if (ref.repair) {
            ref.repair.classList.toggle('on', cur.autoRepair);
            ref.repair.setAttribute('aria-pressed', String(cur.autoRepair));
          }
          if (ref.upgrade) {
            ref.upgrade.classList.toggle('on', cur.autoUpgrade);
            ref.upgrade.setAttribute('aria-pressed', String(cur.autoUpgrade));
          }
          if (ref.build) {
            ref.build.classList.toggle('on', cur.autoBuild);
            ref.build.setAttribute('aria-pressed', String(cur.autoBuild));
          }
        }
      });

      const outHead = h('h3');
      bind(() => setText(outHead, `Outposts · ${st().run.automation.outposts.length}/${TUNING.outpostMax}`));
      const outRefs: { rockId: number; stat: HTMLElement; sb: ReturnType<typeof bar> }[] = [];
      const outRows = s0.run.automation.outposts.map((o0) => {
        const label = h('span', { class: 'nm', text: `▪ ${o0.kind} outpost` });
        const stat = h('span', { class: 'st' });
        const sb = bar('cargo mini');
        outRefs.push({ rockId: o0.rockId, stat, sb });
        return h('div', { class: 'shiprow outpost' }, label, stat, sb.el);
      });
      if (outRefs.length) {
        bind(() => {
          const outposts = st().run.automation.outposts;
          for (let i = 0; i < outRefs.length; i++) {
            const ref = outRefs[i]!;
            const o = outposts[i];
            if (!o || o.rockId !== ref.rockId) continue;
            setText(ref.stat, `${Math.floor(o.reserve)} left`);
            ref.sb.set(walletTotal(o.stored) / TUNING.outpostCapacity);
          }
        });
      }
      const outHint = h('div', { class: 'dim small' });
      if (!outRows.length) {
        bind(() =>
          setText(outHint, outpostHintText(ctx.settings?.value?.keys?.outpost, ctx.inputMode?.() ?? 'pointer')),
        );
      }

      const yard = h('h3', { text: 'Shipyard' });
      const buys = HULL_IDS.filter((id) => id !== 'prospector').map((hid) => {
        const def = HULLS[hid];
        const btn = h('button', { class: 'buy', onclick: () => ctx.send({ t: 'buyHull', hullId: hid }) });
        const note =
          def.role === 'flagship'
            ? ' — replaces your flagship hull, keeps fitted parts'
            : def.role === 'hauler'
              ? ' — ferries cargo from drones and outposts to the station; does not mine'
              : def.role === 'builder'
                ? ' — builds outposts on large asteroids; does not mine'
                : '';
        btn.dataset.title = `${def.name}: ${def.slots} slots (up to ${def.maxSlots}), ${def.hull} hull, ${def.cargo} cargo${note}`;
        btn.append(
          h('span', { text: `${def.role === 'flagship' ? 'Refit flagship → ' : '+ '}${def.name}` }),
          h('small', { text: formatCost(def.cost) }),
        );
        bind(() => {
          setBlocked(btn, hullBlock(st(), hid));
          btn.classList.toggle('hidden', def.role === 'flagship' && st().run.ships.some((x) => x.hullId === hid));
        });
        return btn;
      });
      return [head, ...rows, outHead, ...outRows, ...(outRows.length ? [] : [outHint]), yard, ...buys];
    },
    updateHead,
  );
}
