// Usage dashboard. Display only: the server enforces every limit before a request is sent.
import { $, el } from './dom.js';
import { pct, money } from './format.js';

function meter(label, used, cap, remainingText) {
  const p = pct(used, cap);
  const level = p >= 100 ? 'limit' : p >= 80 ? 'warn' : 'ok';
  return el('div', { class: 'meter-card card' },
    el('div', { class: 'meter-head' }, el('span', { class: 'label' }, label), el('strong', {}, `${used} / ${cap}`)),
    el('div', { class: `bar ${level}`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(cap), 'aria-valuenow': String(used), 'aria-label': label }, el('div', { style: `width:${p}%` })),
    el('p', { class: 'muted small' }, remainingText));
}

const warningsList = (snap) => snap.warnings.map((w) => el('div', { class: `callout ${w.level}` }, el('strong', {}, w.level === 'limit' ? 'Limit reached' : 'Approaching limit'), ' ', w.message));

export function renderUsagePanel(snap) {
  const u = snap.usage, l = snap.limits;
  $('usage-panel').replaceChildren(
    ...warningsList(snap),
    el('div', { class: 'meters' },
      meter('This month', u.month, l.monthlyRequestCap, `${u.monthlyRemaining} requests remaining under your cap`),
      meter('Today', u.day, l.dailyRequestCap, `${u.dailyRemaining} requests remaining today`),
      meter('Free allowance', Math.min(u.month, l.freeRequestsPerMonth), l.freeRequestsPerMonth, `${u.freeTierRemaining} free requests remaining this month`)),
    el('div', { class: 'card kv' },
      el('div', {}, el('span', { class: 'label' }, 'Estimated cost beyond the free allowance'), el('strong', {}, money(u.spendToDateUsd))),
      el('div', {}, el('span', { class: 'label' }, 'Spend limit'), el('strong', {}, l.monthlySpendLimitUsd > 0 ? money(l.monthlySpendLimitUsd) : '$0.00 (paid usage is off)')),
      el('div', {}, el('span', { class: 'label' }, 'Per-search request limit'), el('strong', {}, String(l.maxRequestsPerSearch))),
      el('div', {}, el('span', { class: 'label' }, 'Price per request after the free allowance'), el('strong', {}, money(l.usdPerRequest)))),
    el('p', { class: 'muted small' }, snap.note));
}

export function renderUsageStrip(snap) {
  const u = snap.usage, l = snap.limits;
  $('usage-strip').replaceChildren(
    el('span', {}, el('b', {}, `${u.month}`), ` of ${l.monthlyRequestCap} requests this month`),
    el('span', {}, el('b', {}, `${u.day}`), ` of ${l.dailyRequestCap} today`),
    el('span', {}, el('b', {}, money(u.spendToDateUsd)), ' beyond free allowance'),
    ...snap.warnings.map((w) => el('span', { class: `pill ${w.level}` }, w.message)));
  $('usage-dot').hidden = snap.warnings.length === 0;
}
