/**
 * Owns the stored schedule. Everything that brings in events goes through
 * EventSync.ingest(), which replaces only what a batch actually speaks for.
 *
 * Replacing the whole list with each batch is what used to cancel Google
 * reminders whenever an Outlook tab, or a filtered-out scrape, reported in.
 */

import { StorageManager } from '../utils/storage.js';
import { logger } from '../utils/logger.js';
import { ALARM_HORIZON_HOURS, TIME } from '../utils/constants.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { ConflictDetector } from '../utils/conflict-detector.js';
import { localDateKey } from '../utils/local-date.js';
import { MeetingMarks, meetingKeyFor } from '../utils/meeting-marks.js';
import { forceFullSync } from '../utils/sync-window.js';
import { ReminderScheduler } from './reminder-scheduler.js';

const FALLBACK_LENGTH_MS = 60 * TIME.ONE_MINUTE_MS;

export function endOf(event) {
  const end = event.endTime ? new Date(event.endTime).getTime() : NaN;
  return Number.isFinite(end) ? end : new Date(event.startTime).getTime() + FALLBACK_LENGTH_MS;
}

export class EventSync {
  /** Ingests run one at a time: each is a read-modify-write of the schedule. */
  static queue = Promise.resolve();

  static providerOf(event) {
    const source = String(event?.source || '');
    if (source.startsWith('google')) return 'google';
    if (source.startsWith('outlook')) return 'outlook';
    return null;
  }

  /**
   * @param {Array<Object>} events
   * @param {Object} [opts]
   * @param {string[]} [opts.authoritativeFor] providers this batch fully
   *        describes, so an empty batch means "no meetings left". Omit for
   *        scraped batches, which only cover the days on screen.
   * @returns {Promise<Array<Object>>} the stored schedule afterwards
   */
  static ingest(events, opts = {}) {
    const run = this.queue.catch(() => {}).then(() => this.apply(events || [], opts));
    this.queue = run;
    return run;
  }

  static async apply(events, { authoritativeFor = null }) {
    const status = await CalendarAPI.getConnectionStatus();
    const valid = events.filter(
      e => e && typeof e === 'object' && Number.isFinite(new Date(e.startTime).getTime())
    );
    // With an account connected the API is the source of truth for it.
    const incoming = authoritativeFor
      ? valid
      : valid.filter(e => this.providerOf(e) && !status[this.providerOf(e)]);

    const old = await StorageManager.getEvents();
    if (!authoritativeFor && incoming.length === 0) return old;

    const kept = old.filter(this.keepPredicate(incoming, authoritativeFor));
    const upcoming = await this.eligible([...incoming, ...kept]);
    const unique = this.withConflicts(this.dedupe(upcoming));

    await ReminderScheduler.clearRemoved(old, unique);
    await StorageManager.saveEvents(unique);
    await ReminderScheduler.scheduleAll(unique);
    return unique;
  }

  /** Which already-stored events does this batch NOT speak for? */
  static keepPredicate(incoming, authoritativeFor) {
    if (authoritativeFor) return e => !authoritativeFor.includes(this.providerOf(e));
    const covered = new Set(
      incoming.map(e => `${this.providerOf(e)}|${localDateKey(e.startTime)}`)
    );
    return e => !covered.has(`${this.providerOf(e)}|${localDateKey(e.startTime)}`);
  }

  /** Not over, inside the reminder horizon, and not something the user declined. */
  static async eligible(events) {
    const now = Date.now();
    const horizon = now + ALARM_HORIZON_HOURS * TIME.ONE_HOUR_MS;
    const marks = await MeetingMarks.all();
    return events
      .map(e => ({ ...e, title: e.title || 'Untitled meeting' }))
      .filter(
        e =>
          endOf(e) > now &&
          new Date(e.startTime).getTime() <= horizon &&
          !ReminderScheduler.isDeclinedOrCancelled(e) &&
          !marks[meetingKeyFor(e)]?.declined
      );
  }

  /** Collapse the same meeting seen through two calendars, keeping the richer copy. */
  static dedupe(events) {
    const byKey = new Map();
    for (const event of events) {
      const key = meetingKeyFor(event);
      const seen = byKey.get(key);
      if (!seen || this.detail(event) > this.detail(seen)) byKey.set(key, event);
    }
    return [...byKey.values()];
  }

  static detail(e) {
    return (
      (e.meetingLink ? 1000 : 0) +
      (e.attendees?.length || 0) +
      (e.description?.length || 0) +
      (e.location?.length || 0)
    );
  }

  static withConflicts(events) {
    return events.map(event => {
      const count = ConflictDetector.getConflictingEvents(event, events).length;
      return { ...event, hasConflict: count > 0, conflictCount: count };
    });
  }

  // ==================== sources ====================

  /** @param {{full?: boolean}} [opts] full: ignore sync tokens and refetch */
  static async syncFromAPI({ full = false } = {}) {
    const status = await CalendarAPI.getConnectionStatus();
    if (full) await forceFullSync();

    const succeeded = [];
    const events = [];
    const errors = [];
    const sources = [
      ['google', () => CalendarAPI.fetchGoogleEvents()],
      ['outlook', () => CalendarAPI.fetchOutlookEvents()],
    ];
    for (const [provider, fetchEvents] of sources) {
      if (!status[provider]) continue;
      const result = await fetchEvents();
      if (result.success) {
        succeeded.push(provider);
        events.push(...result.events);
      } else {
        errors.push({ provider, error: result.error });
        logger.warn(`${provider} sync failed`, result.error);
      }
    }

    if (succeeded.length) {
      await this.ingest(events, { authoritativeFor: succeeded });
      await CalendarAPI.updateLastSync();
    }
    return { synced: succeeded, errors };
  }

  /** Ask open calendar tabs to re-read, for providers without an account. */
  static async triggerDOMSync() {
    const status = await CalendarAPI.getConnectionStatus();
    const url = [
      ...(status.google ? [] : ['https://calendar.google.com/*']),
      ...(status.outlook ? [] : ['https://outlook.office.com/*', 'https://outlook.live.com/*']),
    ];
    if (!url.length) return;
    for (const tab of await chrome.tabs.query({ url })) {
      await chrome.tabs.sendMessage(tab.id, { type: 'TRIGGER_DOM_SYNC' }).catch(() => {});
    }
  }

  /** Drop everything from a provider the user just disconnected. */
  static forgetProvider(provider) {
    return this.ingest([], { authoritativeFor: [provider] });
  }

  /**
   * Remove one meeting now. `remember` keeps later syncs from bringing it back,
   * for when the calendar itself doesn't know the user declined.
   */
  static async dismiss(event, { remember = true } = {}) {
    if (remember) await MeetingMarks.set(event, 'declined');
    await ReminderScheduler.clearFor(event);
    const key = meetingKeyFor(event);
    const run = this.queue
      .catch(() => {})
      .then(async () => {
        const events = await StorageManager.getEvents();
        await StorageManager.saveEvents(events.filter(e => meetingKeyFor(e) !== key));
      });
    this.queue = run;
    return run;
  }
}
