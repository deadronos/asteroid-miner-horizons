// Contract board: faction standings, the active contract (contractor, goal,
// progress, timer, Abandon) and the station's open offers (contractor, goal,
// reward, timer, Accept).

import { formatCountdown } from '../../core/format';
import {
  FACTIONS,
  FACTION_IDS,
  MAX_REPUTATION,
  clampReputation,
  reputationBonusData,
  reputationRank,
  reputationRewardMul,
  reputationTimeMul,
  type FactionId,
} from '../../data/contracts';
import { formatCost } from '../../data/resources';
import { describeContract, escortInRange } from '../../sim/contracts';
import type { Contract } from '../../sim/types';
import { Panel, bar, h, setDisabled, setText } from '../dom';
import type { PanelCtx } from './context';

const ACTIVE_REASON = 'Finish or abandon the current contract first';

/** Compact contractor tag shown above a contract goal, e.g. `⚒ Foundry · Trusted`. */
export function factionTag(faction: FactionId, rep: number): string {
  const f = FACTIONS[faction];
  const rank = reputationRank(rep);
  return `${f.glyph} ${f.short}${rank.tier > 0 ? ` · ${rank.label}` : ''}`;
}

/** Detailed tooltip / aria-label for a faction reputation chip. */
export function factionTip(faction: FactionId, rep: number): string {
  const f = FACTIONS[faction];
  const r = clampReputation(rep);
  const rank = reputationRank(r);
  const rewardPct = Math.round((reputationRewardMul(r) - 1) * 100);
  const timePct = Math.round((reputationTimeMul(r) - 1) * 100);
  const hd = reputationBonusData(r);
  const hdNote = hd > 0 ? `, +${hd} ✦` : '';
  return `${f.name} · ${rank.label} (${r}/${MAX_REPUTATION}): +${rewardPct}% reward, +${timePct}% timer${hdNote}`;
}

/** Offer metadata line: payout, bonus HD, active timer and board expiry. */
export function offerMeta(c: Contract): string {
  const parts: string[] = [];
  const rw = formatCost(c.reward);
  if (rw !== 'free') parts.push(rw);
  if (c.credits) parts.push(`+${c.credits} ¤`);
  if (c.data) parts.push(`+${c.data} ✦`);
  return `${parts.join(' ')} · ⏱ ${formatCountdown(c.timeLimit)} · exp ${formatCountdown(c.timeLeft)}`;
}

/** Live countdown line for the active contract. */
export function activeTimerText(c: Contract, inRange: boolean): string {
  const base = `⏱ ${formatCountdown(c.timeLeft)}`;
  if (c.kind !== 'escort') return base;
  return `${base} · ${inRange ? 'escorting' : 'waiting'}`;
}

/** Progress bar label for the active contract. */
export function progressLabel(c: Contract): string {
  const unit = c.kind === 'escort' ? 's' : '';
  return `${Math.floor(c.progress)}/${c.target}${unit}`;
}

export function createContractsPanel(el: HTMLElement, ctx: PanelCtx): Panel {
  const st = ctx.getState;
  return new Panel(
    el,
    () => {
      const s = st();
      const b = s.run.contracts;
      const repKey = FACTION_IDS.map((f) => s.profile.reputation[f] ?? 0).join(',');
      // Board ids restart per run/system, so seed+system are needed to tell boards apart.
      return `${s.profile.seed}:${s.run.system.number}|${repKey}|${b.active?.id ?? '-'}|${b.offers.map((o) => o.id).join(',')}`;
    },
    (bind) => {
      const s0 = st();
      const board0 = s0.run.contracts;
      const rep0 = s0.profile.reputation;
      const repRow = h(
        'div',
        { class: 'rep-row' },
        ...FACTION_IDS.map((fid) => {
          const r = clampReputation(rep0[fid] ?? 0);
          const tier = reputationRank(r).tier;
          const tip = factionTip(fid, r);
          const chip = h('span', {
            class: `rep-chip${tier >= 2 ? ' allied' : tier >= 1 ? ' trusted' : ''}`,
            text: `${FACTIONS[fid].glyph} ${r}`,
            title: tip,
          });
          chip.setAttribute('aria-label', tip);
          return chip;
        }),
      );
      const nodes: Node[] = [h('h3', { text: 'Contracts' }), repRow];

      const active = board0.active;
      if (active) {
        const contractor = h('small', {
          class: 'faction',
          text: factionTag(active.faction, rep0[active.faction] ?? 0),
        });
        const goal = h('b', { text: describeContract(active) });
        const timer = h('small');
        const progress = bar('cargo');
        const abandon = h('button', {
          class: 'danger',
          text: 'Abandon',
          title: 'Abandon contract (-1 faction rep)',
          onclick: () => ctx.send({ t: 'abandonContract' }),
        });
        nodes.push(
          h('div', { class: 'slot' }, h('div', { class: 'nm' }, contractor, goal, timer), abandon),
          progress.el,
        );
        bind(() => {
          const s = st();
          const c = s.run.contracts.active;
          if (!c) return;
          setText(timer, activeTimerText(c, escortInRange(s)));
          progress.set(c.progress / c.target, progressLabel(c));
        });
      }

      for (const offer of board0.offers) {
        const id = offer.id;
        const contractor = h('small', {
          class: 'faction',
          text: factionTag(offer.faction, rep0[offer.faction] ?? 0),
        });
        const goal = h('b', { text: describeContract(offer) });
        const meta = h('small');
        const accept = h('button', {
          text: 'Accept',
          onclick: () => ctx.send({ t: 'acceptContract', contractId: id }),
        });
        nodes.push(h('div', { class: 'slot' }, h('div', { class: 'nm' }, contractor, goal, meta), accept));
        bind(() => {
          const c = st().run.contracts.offers.find((o) => o.id === id);
          if (!c) return;
          setText(meta, offerMeta(c));
          setDisabled(accept, !!st().run.contracts.active, ACTIVE_REASON);
        });
      }

      if (!active && board0.offers.length === 0) {
        nodes.push(h('div', { class: 'dim small', text: 'No offers right now.' }));
      }

      return nodes;
    },
  );
}
