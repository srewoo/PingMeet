/** Toolbar badge: minutes to the next meeting inside an hour, else a count. */

import { BADGE_COLORS } from '../utils/constants.js';
import { endOf } from './event-sync.js';

export async function updateBadge(events) {
  const now = Date.now();
  const active = events.filter(e => endOf(e) > now);
  const next = active
    .map(e => new Date(e.startTime).getTime())
    .filter(t => t > now)
    .sort((a, b) => a - b)[0];

  let text = '';
  let color = BADGE_COLORS.DEFAULT;
  if (next !== undefined) {
    const minutes = Math.round((next - now) / 60000);
    if (minutes <= 60) {
      text = `${minutes}m`;
      color = minutes <= 5 ? BADGE_COLORS.URGENT : BADGE_COLORS.WARNING;
    } else {
      text = String(active.length);
      if (active.some(e => e.hasConflict)) color = BADGE_COLORS.WARNING;
    }
  }

  await chrome.action.setBadgeText({ text });
  if (text) await chrome.action.setBadgeBackgroundColor({ color });
}
