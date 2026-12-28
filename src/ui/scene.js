/** What the hero says: which meeting, how long, and what light goes with it. */

import { h } from './dom.js';

const MIN = 60_000;
const LATE_MINUTES = 60;
const DUSK_MINUTES = 5;
/** A meeting this close outranks the one still running. */
const TAKEOVER_MINUTES = 10;

export const startOf = e => new Date(e.startTime).getTime();
export const endOf = e => (e.endTime ? new Date(e.endTime).getTime() : startOf(e) + 60 * MIN);

/**
 * @param {Array<Object>} events
 * @param {number} [now]
 * @returns {{event: Object|null, mode: 'upcoming'|'live'|'clear', minutes: number|null}}
 */
export function pickHero(events, now = Date.now()) {
  const active = events.filter(e => endOf(e) > now).sort((a, b) => startOf(a) - startOf(b));
  const next = active.find(e => startOf(e) > now) || null;
  const live = active.filter(e => startOf(e) <= now).pop() || null;
  const untilNext = next ? Math.ceil((startOf(next) - now) / MIN) : null;

  if (live && (untilNext === null || untilNext > TAKEOVER_MINUTES)) {
    return { event: live, mode: 'live', minutes: Math.ceil((endOf(live) - now) / MIN) };
  }
  if (next) return { event: next, mode: 'upcoming', minutes: untilNext };
  return { event: null, mode: 'clear', minutes: null };
}

/** Set the sky and sun for a number of minutes left; null means nothing ahead. */
export function setLight(scene, minutes) {
  const left = minutes === null ? LATE_MINUTES * 2 : Math.max(0, minutes);
  scene.dataset.light = left <= DUSK_MINUTES ? 'dusk' : left <= LATE_MINUTES ? 'late' : 'day';
  scene.style.setProperty('--sun', Math.min(1, left / LATE_MINUTES).toFixed(3));
}

/** 200 → [['3','h'],['20','min']] */
export function splitMinutes(total) {
  const minutes = Math.max(0, Math.round(total));
  if (minutes < 60) return [[String(minutes), 'min']];
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!rest || hours >= 10) return [[String(hours), 'h']];
  return [
    [String(hours), 'h'],
    [String(rest), 'min'],
  ];
}

export function countdownParts(parts) {
  return parts.flatMap(([value, unit]) => [
    h('span', {}, value),
    h('span', { class: 'countdown-unit' }, unit),
  ]);
}

export function duration(minutes) {
  return splitMinutes(minutes)
    .map(([value, unit]) => (unit === 'h' ? `${value}h` : `${value}m`))
    .join(' ');
}
