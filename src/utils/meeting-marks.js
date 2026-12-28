/**
 * Small per-meeting facts that must survive the service worker being killed:
 * whether a reminder already fired, whether the user joined, whether they said no.
 *
 * Keyed by the meeting's alarm name so every calendar source agrees on it.
 */

import { ALARM_NAMES } from './constants.js';

const KEY = 'meetingMarks';
const MAX_AGE_MS = 48 * 60 * 60 * 1000;

let queue = Promise.resolve();

/** Normalised key for a meeting: title plus start, rounded to the minute. */
export function meetingKeyFor(event) {
  if (!event?.startTime) return null;
  const start = new Date(event.startTime).getTime();
  if (!Number.isFinite(start)) return null;
  const title = (event.title || '').toLowerCase().trim().replace(/\s+/g, '-');
  return `${ALARM_NAMES.MEETING_PREFIX}${title}_${Math.floor(start / 60000) * 60000}`;
}

export class MeetingMarks {
  static async all() {
    const data = await chrome.storage.local.get(KEY);
    return data?.[KEY] || {};
  }

  static async has(event, mark) {
    const key = meetingKeyFor(event);
    if (!key) return false;
    return !!(await this.all())[key]?.[mark];
  }

  /** Writes are queued: two surfaces marking at once must not lose one. */
  static set(event, mark) {
    const key = meetingKeyFor(event);
    if (!key) return Promise.resolve();
    queue = queue
      .catch(() => {})
      .then(async () => {
        const marks = await this.all();
        const cutoff = Date.now() - MAX_AGE_MS;
        for (const [k, v] of Object.entries(marks)) {
          if ((v.start || 0) < cutoff) delete marks[k];
        }
        marks[key] = {
          ...marks[key],
          start: new Date(event.startTime).getTime(),
          [mark]: true,
        };
        await chrome.storage.local.set({ [KEY]: marks });
      });
    return queue;
  }
}
