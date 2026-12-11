// Station panel (#refinery): tabbed between Refinery (recipes + live queue)
// and Market (per-system buy/sell prices, spread and batch trading).

import { RECIPES, RECIPE_IDS } from '../../data/refining';
import { RESOURCES, RESOURCE_INFO, type Resource } from '../../data/resources';
import { buyBlock, marketPrices, maxBuy, maxSell, priceShiftPct, sellBlock, type GoodPrice } from '../../sim/market';
import { describeRecipe, findJob, jobProgress, maxBatches, refineBlock } from '../../sim/refining';
import type { GameState } from '../../sim/types';
import { Panel, bar, h, setBlocked, setText, slotRow } from '../dom';
import type { PanelCtx } from './context';

export type StationTab = 'refinery' | 'market';
export type MarketQty = 1 | 10 | 'max';

const STATION_TABS: readonly StationTab[] = ['refinery', 'market'];
const QTYS: readonly MarketQty[] = [1, 10, 'max'];

/**
 * Structure key for the refinery tab: seed, system number and the queue's
 * `id:recipe:total` list. Seed+system tell runs apart because job ids restart per
 * run, like contract board ids.
 */
export function refineryKey(state: GameState): string {
  const { profile, run } = state;
  return `${profile.seed}:${run.system.number}|${run.refinery.queue.map((j) => `${j.id}:${j.recipe}:${j.total}`).join(',')}`;
}

/** Structure key for the active station tab. */
export function stationPanelKey(state: GameState, tab: StationTab): string {
  if (tab === 'refinery') return `refinery|${refineryKey(state)}`;
  const { profile, run } = state;
  return `market|${profile.seed}:${run.system.number}:${run.system.name}:${run.system.modifiers.join(',')}`;
}

/** Pure text summary for one market row: spread label, non-trivial shift badge and direction. */
export function marketRowText(price: GoodPrice): { spread: string; shift: string; dir: -1 | 0 | 1 } {
  const pct = priceShiftPct(price);
  const shift = Math.abs(pct) >= 5 ? ` ${pct > 0 ? '+' : '−'}${Math.abs(pct)}%` : '';
  const dir = Math.abs(pct) >= 5 ? (pct > 0 ? 1 : -1) : 0;
  return { spread: `Buy ${price.buy}¤ · Sell ${price.sell}¤`, shift, dir };
}

/** Unit count a market Buy or Sell action targets for the chosen batch size. */
export function marketQtyCount(state: GameState, resource: Resource, side: 'buy' | 'sell', qty: MarketQty): number {
  if (qty !== 'max') return qty;
  return side === 'buy' ? maxBuy(state, resource) : maxSell(state, resource);
}

export function createRefineryPanel(el: HTMLElement, ctx: PanelCtx, onExpand?: () => void): Panel {
  const st = ctx.getState;
  let activeTab: StationTab = 'refinery';
  let qty: MarketQty = 1;

  const tabBar = h('div', { class: 'tabs station-tabs' });
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Station panels');

  const content = h('div', { class: 'station-body' });
  content.setAttribute('role', 'tabpanel');

  const tabBtns = STATION_TABS.map((id) => {
    const b = h('button', {
      class: id === activeTab ? 'tab active' : 'tab',
      text: id === 'refinery' ? 'Refinery' : 'Market',
      onclick: () => switchTab(id),
    });
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(id === activeTab));
    tabBar.append(b);
    return b;
  });

  const panel = new Panel(
    content,
    () => stationPanelKey(st(), activeTab),
    (bind) => {
      const s0 = st();
      if (activeTab === 'refinery') {
        const queue0 = s0.run.refinery.queue;
        const nodes: Node[] = [];

        for (const id of RECIPE_IDS) {
          const row = h('div', { class: 'row' });
          const specs: { label: string; n: () => number }[] = [
            { label: '+1', n: () => 1 },
            { label: '+10', n: () => 10 },
            { label: 'Max', n: () => maxBatches(st().run, id) },
          ];
          for (const spec of specs) {
            const btn = h('button', {
              text: spec.label,
              // Max can be 0; validate 1 so the sim rejects nothing (see the disabled check).
              onclick: () => ctx.send({ t: 'refine', recipe: id, count: Math.max(1, spec.n()) }),
            });
            btn.type = 'button';
            row.append(btn);
            bind(() => {
              // Max can be 0; validate 1 so the tooltip names the real blocker.
              const block = refineBlock(st().run, id, Math.max(1, spec.n()));
              setBlocked(btn, 'error' in block ? block.error : null);
            });
          }
          const desc = h('small');
          bind(() => setText(desc, describeRecipe(id, st().profile)));
          nodes.push(slotRow(RECIPES[id].name, desc, row));
        }

        if (queue0.length === 0) {
          nodes.push(h('div', { class: 'dim small', text: 'Queue empty.' }));
        } else {
          for (let i = 0; i < queue0.length; i++) {
            const { id: jobId, recipe: id } = queue0[i]!;
            const done = h('small');
            const cancel = h('button', {
              class: 'danger',
              text: '✕',
              title: 'Cancel and refund',
              onclick: () => ctx.send({ t: 'cancelRefine', jobId }),
            });
            cancel.type = 'button';
            cancel.setAttribute('aria-label', `Cancel ${RECIPES[id].name} job`);
            bind(() => {
              const job = findJob(st().run, jobId);
              if (job) setText(done, `${job.total - job.count}/${job.total}`);
            });
            nodes.push(slotRow(`${RESOURCE_INFO[id].icon} ${RECIPES[id].name}`, done, cancel));
            if (i === 0) {
              const progress = bar('refine');
              nodes.push(progress.el);
              bind(() => {
                const job = st().run.refinery.queue[0];
                if (job) progress.set(jobProgress(job, st().profile));
              });
            }
          }
        }
        return nodes;
      }

      // Market tab
      const creditsEl = h('span', { class: 'market-credits' });
      const qtyBar = h('div', { class: 'row qty-bar' });
      for (const q of QTYS) {
        const btn = h('button', {
          class: 'qty',
          text: q === 'max' ? 'Max' : `×${q}`,
          onclick: () => {
            qty = q;
            panel.refresh();
          },
        });
        btn.type = 'button';
        bind(() => {
          btn.classList.toggle('active', qty === q);
          btn.setAttribute('aria-pressed', String(qty === q));
        });
        qtyBar.append(btn);
      }

      bind(() => setText(creditsEl, `Credits: ${st().run.credits} ¤`));
      const nodes: Node[] = [h('div', { class: 'market-bar' }, creditsEl, qtyBar)];

      const prices = marketPrices(s0.profile.seed, s0.run.system);
      for (const r of RESOURCES) {
        const info = RESOURCE_INFO[r];
        const lower = info.name.toLowerCase();
        const p = prices[r];
        const { spread, shift, dir } = marketRowText(p);
        const shiftEl = shift
          ? h('span', { class: dir > 0 ? 'price-shift high' : 'price-shift low', text: shift })
          : null;
        const btns = (['buy', 'sell'] as const).map((side) => {
          const isBuy = side === 'buy';
          const unit = isBuy ? p.buy : p.sell;
          const btn = h('button', {
            text: isBuy ? 'Buy' : 'Sell',
            onclick: () =>
              ctx.send({
                t: isBuy ? 'marketBuy' : 'marketSell',
                resource: r,
                count: Math.max(1, marketQtyCount(st(), r, side, qty)),
              }),
          });
          btn.type = 'button';
          bind(() => {
            const s = st();
            const n = Math.max(1, marketQtyCount(s, r, side, qty));
            const check = (isBuy ? buyBlock : sellBlock)(s, r, n);
            const tip = `${isBuy ? 'Buy' : 'Sell'} ${n} ${lower} (${isBuy ? '−' : '+'}${n * unit} ¤)`;
            btn.dataset.title = tip;
            btn.setAttribute('aria-label', tip);
            setBlocked(btn, 'error' in check ? check.error : null);
          });
          return btn;
        });

        nodes.push(
          slotRow(
            `${info.icon} ${info.name}`,
            [shiftEl, h('small', { text: spread })].filter((n): n is HTMLElement => n !== null),
            h('div', { class: 'row' }, ...btns),
          ),
        );
      }

      return nodes;
    },
  );

  function switchTab(next: StationTab): void {
    activeTab = next;
    STATION_TABS.forEach((id, i) => {
      const b = tabBtns[i]!;
      const active = id === next;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    onExpand?.();
    panel.refresh();
  }

  tabBar.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = activeTab === 'refinery' ? 'market' : 'refinery';
    switchTab(next);
    tabBtns[next === 'refinery' ? 0 : 1]!.focus();
  });

  el.append(h('h3', { class: 'station-head' }, tabBar), content);
  return panel;
}
