/**
 * Unified data retention.
 *
 * Why one module instead of per-feature pruning:
 *
 * Retention was scattered and partly broken. Auditing every storage key turned
 * up three real leaks:
 *
 *  1. `meeting_durations` pruned to 30 days, but ONLY inside recordMeeting() —
 *     so the prune was write-triggered. Stop having meetings (holiday, job
 *     change, uninstall-in-place) and the history sat on disk forever.
 *  2. `alarm_*` event payloads — full event objects including attendee names and
 *     emails — were only deleted when their alarm fired. Any alarm that never
 *     fired (event cancelled, browser closed over the meeting time, extension
 *     reloaded) orphaned its payload permanently.
 *  3. `captureConsent.approved` accumulated one entry per approved meeting and
 *     was never cleaned, so consent grants outlived the meetings they applied to.
 *
 * Now there is a single retention window, a single setting, and one scheduled
 * sweep that every store is registered with. Adding a new store means adding a
 * target here — not inventing another prune rule somewhere else.
 *
 * Note the deliberate asymmetry: transcripts are NOT governed by this window.
 * They are deleted the moment a recap is generated, with a 6-hour crash-recovery
 * sweep in TranscriptStore. This sweep is only their last-resort backstop.
 */

import { logger } from './logger.js';
import { StorageManager } from './storage.js';
import { TranscriptStore } from './transcript-store.js';
import { STORAGE_KEYS } from './constants.js';

export class Retention {
  static LAST_SWEEP_KEY = 'lastRetentionSweep';

  /** Offered in the UI. 0 means "keep until I delete it myself". */
  static ALLOWED_DAYS = [7, 30, 90, 0];
  static DEFAULT_DAYS = 30;

  /**
   * Resolve the effective retention window.
   * @returns {Promise<number>} days, or 0 for "never auto-delete"
   */
  static async getRetentionDays() {
    const settings = await StorageManager.getSettings();
    const days = Number(settings?.dataRetentionDays);
    if (!Number.isFinite(days) || days < 0) return this.DEFAULT_DAYS;
    return this.ALLOWED_DAYS.includes(days) ? days : this.DEFAULT_DAYS;
  }

  /**
   * Run the sweep across every registered store.
   *
   * @param {Object} [opts]
   * @param {number} [opts.days] override the configured window (for tests/UI)
   * @returns {Promise<{ranAt: number, days: number, removed: Object, total: number, skipped?: boolean}>}
   */
  static async sweep({ days } = {}) {
    const window = Number.isFinite(days) ? days : await this.getRetentionDays();

    // Transcripts are swept regardless of the window — their own much stricter
    // rule always applies, even when the user has chosen "never" for everything
    // else. Conversation text is not something to keep indefinitely by default.
    const transcriptsSwept = await TranscriptStore.sweepStale();

    if (window === 0) {
      await this.recordSweep({ days: 0, removed: { transcripts: transcriptsSwept } });
      return {
        ranAt: Date.now(),
        days: 0,
        removed: { transcripts: transcriptsSwept },
        total: transcriptsSwept,
        skipped: true,
      };
    }

    const cutoff = Date.now() - window * 24 * 60 * 60 * 1000;
    const removed = { transcripts: transcriptsSwept };

    // Each target is independent: one failing must not abort the rest, or a
    // single malformed record would block all future cleanup.
    const targets = [
      ['recaps', () => this.sweepRecaps(cutoff)],
      ['durations', () => this.sweepDurations(cutoff)],
      ['orphanedEventPayloads', () => this.sweepAlarmPayloads(cutoff)],
      ['pastEvents', () => this.sweepEvents(cutoff)],
      ['consentGrants', () => this.sweepConsent(cutoff)],
      ['cachedCalendarEvents', () => this.sweepEventCache(cutoff)],
      ['authHistory', () => this.sweepAuthHistory(cutoff)],
      ['staleTranscriptBackstop', () => this.sweepTranscriptBackstop(cutoff)],
      ['captureSessions', () => this.sweepCaptureSessions(cutoff)],
    ];

    for (const [name, fn] of targets) {
      try {
        removed[name] = await fn();
      } catch (error) {
        logger.warn(`Retention sweep failed for ${name}`, error?.message);
        removed[name] = 0;
      }
    }

    const total = Object.values(removed).reduce((sum, n) => sum + (n || 0), 0);
    await this.recordSweep({ days: window, removed });

    if (total > 0) {
      logger.debug(`Retention sweep (${window}d) removed ${total} item(s)`, removed);
    }

    return { ranAt: Date.now(), days: window, removed, total };
  }

  // ==================== individual targets ====================

  /** Recaps older than the window. */
  static async sweepRecaps(cutoff) {
    const data = await chrome.storage.local.get('meetingRecaps');
    const recaps = Array.isArray(data.meetingRecaps) ? data.meetingRecaps : [];
    if (recaps.length === 0) return 0;

    const kept = recaps.filter(r => (r.generatedAt || 0) >= cutoff);
    if (kept.length !== recaps.length) {
      await chrome.storage.local.set({ meetingRecaps: kept });
    }
    return recaps.length - kept.length;
  }

  /**
   * Meeting-duration history. This is the leak: the existing prune only ran on
   * write, so it never fired for a user who stopped having meetings.
   */
  static async sweepDurations(cutoff) {
    const data = await chrome.storage.local.get('meeting_durations');
    const durations = Array.isArray(data.meeting_durations) ? data.meeting_durations : [];
    if (durations.length === 0) return 0;

    const kept = durations.filter(d => new Date(d.startTime).getTime() >= cutoff);
    if (kept.length !== durations.length) {
      await chrome.storage.local.set({ meeting_durations: kept });
    }
    return durations.length - kept.length;
  }

  /**
   * Orphaned `alarm_*` event payloads.
   *
   * These hold complete event objects — titles, attendee names and emails — and
   * were only removed when their alarm fired. Sweep any whose meeting is well
   * past, and any with no corresponding alarm still scheduled.
   */
  static async sweepAlarmPayloads(cutoff) {
    const all = await chrome.storage.local.get(null);
    const prefix = STORAGE_KEYS.ALARM_PREFIX;

    const payloadKeys = Object.keys(all).filter(k => k.startsWith(prefix));
    if (payloadKeys.length === 0) return 0;

    let liveAlarmNames = new Set();
    try {
      const alarms = await chrome.alarms.getAll();
      liveAlarmNames = new Set(alarms.map(a => a.name));
    } catch {
      // Without the alarm list we can still act on the date, just less precisely.
    }

    const doomed = [];
    for (const key of payloadKeys) {
      const event = all[key];
      const alarmName = key.slice(prefix.length);
      const start = event?.startTime ? new Date(event.startTime).getTime() : null;

      const tooOld = start !== null && start < cutoff;
      // No live alarm AND the meeting has already started: nothing will ever
      // consume this payload.
      const orphaned =
        liveAlarmNames.size > 0 &&
        !liveAlarmNames.has(alarmName) &&
        start !== null &&
        start < Date.now();

      if (tooOld || orphaned) doomed.push(key);
    }

    if (doomed.length) await chrome.storage.local.remove(doomed);
    return doomed.length;
  }

  /** Past events lingering in the working event list. */
  static async sweepEvents(cutoff) {
    const events = await StorageManager.getEvents();
    if (events.length === 0) return 0;

    const kept = events.filter(e => {
      const start = new Date(e.startTime).getTime();
      if (!Number.isFinite(start)) return false;
      const end = e.endTime ? new Date(e.endTime).getTime() : start + 60 * 60 * 1000;
      return end >= cutoff;
    });

    if (kept.length !== events.length) {
      await StorageManager.saveEvents(kept);
    }
    return events.length - kept.length;
  }

  /**
   * Per-meeting capture approvals.
   *
   * A consent grant should not outlive the meeting it was given for. Left
   * unchecked this map grew by one entry per approved call, forever.
   */
  static async sweepConsent(cutoff) {
    const data = await chrome.storage.local.get('captureConsent');
    const consent = data.captureConsent;
    if (!consent?.approved && !consent?.dismissed) return 0;

    // Both maps: `dismissed` accumulates exactly like `approved` did, so it
    // needs the same sweep or it becomes the same leak.
    let dropped = 0;
    for (const field of ['approved', 'dismissed']) {
      const map = consent[field];
      if (!map || typeof map !== 'object') continue;
      const entries = Object.entries(map);
      const kept = entries.filter(([, at]) => Number(at) >= cutoff);
      dropped += entries.length - kept.length;
      consent[field] = Object.fromEntries(kept);
    }

    if (dropped) await chrome.storage.local.set({ captureConsent: consent });
    return dropped;
  }

  /** Incremental-sync event cache entries whose meetings are long over. */
  static async sweepEventCache(cutoff) {
    const data = await chrome.storage.local.get('googleEventCache');
    const cache = data.googleEventCache;
    if (!cache || typeof cache !== 'object') return 0;

    let dropped = 0;
    for (const [calendarId, byId] of Object.entries(cache)) {
      if (!byId || typeof byId !== 'object') continue;
      for (const [id, item] of Object.entries(byId)) {
        const iso = item?.end?.dateTime || item?.end?.date || item?.start?.dateTime;
        const end = iso ? new Date(iso).getTime() : null;
        if (end !== null && end < cutoff) {
          delete cache[calendarId][id];
          dropped++;
        }
      }
    }

    if (dropped) await chrome.storage.local.set({ googleEventCache: cache });
    return dropped;
  }

  /** Trim the forced-reauth cadence history. */
  static async sweepAuthHistory(cutoff) {
    const data = await chrome.storage.local.get('authReauthHistory');
    const history = data.authReauthHistory;
    if (!history || typeof history !== 'object') return 0;

    let dropped = 0;
    for (const [provider, entries] of Object.entries(history)) {
      if (!Array.isArray(entries)) continue;
      const kept = entries.filter(e => (e?.at || 0) >= cutoff);
      dropped += entries.length - kept.length;
      history[provider] = kept;
    }

    if (dropped) await chrome.storage.local.set({ authReauthHistory: history });
    return dropped;
  }

  /**
   * Last-resort transcript backstop. TranscriptStore.sweepStale() already
   * handles these at 6 hours; this only catches records it somehow missed
   * (e.g. an index that got out of sync with the actual keys).
   */
  static async sweepTranscriptBackstop(cutoff) {
    const all = await chrome.storage.local.get(null);
    const doomed = Object.keys(all).filter(key => {
      if (!key.startsWith(TranscriptStore.KEY_PREFIX)) return false;
      const record = all[key];
      const at = record?.updatedAt || record?.createdAt || 0;
      return at < cutoff;
    });

    if (doomed.length) {
      await chrome.storage.local.remove(doomed);
      // Keep the index honest rather than leaving dangling references.
      for (const key of doomed) {
        await TranscriptStore.removeFromIndex(key.slice(TranscriptStore.KEY_PREFIX.length));
      }
    }
    return doomed.length;
  }

  /** Capture sessions whose tab is long gone. */
  static async sweepCaptureSessions(cutoff) {
    const data = await chrome.storage.local.get('activeCaptureSessions');
    const sessions = data.activeCaptureSessions;
    if (!sessions || typeof sessions !== 'object') return 0;

    const entries = Object.entries(sessions);
    const kept = entries.filter(([, s]) => (s?.startedAt || 0) >= cutoff);
    if (kept.length === entries.length) return 0;

    await chrome.storage.local.set({ activeCaptureSessions: Object.fromEntries(kept) });
    return entries.length - kept.length;
  }

  // ==================== bookkeeping ====================

  static async recordSweep({ days, removed }) {
    await chrome.storage.local.set({
      [this.LAST_SWEEP_KEY]: { at: Date.now(), days, removed },
    });
  }

  /**
   * Last sweep result, for the settings UI. Showing that cleanup actually runs —
   * and what it removed — is the difference between a promise and a claim.
   * @returns {Promise<{at: number, days: number, removed: Object}|null>}
   */
  static async getLastSweep() {
    const data = await chrome.storage.local.get(this.LAST_SWEEP_KEY);
    return data[this.LAST_SWEEP_KEY] || null;
  }

  /**
   * Delete every piece of meeting data immediately, ignoring the window.
   * Backs the "delete everything now" control.
   *
   * Deliberately does NOT touch calendar credentials or user settings — this is
   * "forget my meetings", not "log me out and reset the extension".
   *
   * @returns {Promise<{removedKeys: number}>}
   */
  static async purgeAllMeetingData() {
    const all = await chrome.storage.local.get(null);

    const exactKeys = [
      'meetingRecaps',
      'meeting_durations',
      'events',
      'googleEventCache',
      'googleSyncState',
      'transcriptIndex',
      'activeCaptureSessions',
      'aiInsightsCache',
      'active_meeting',
      'activeMeetingTabId',
      'meetingMarks',
    ];

    const prefixed = Object.keys(all).filter(
      k => k.startsWith(STORAGE_KEYS.ALARM_PREFIX) || k.startsWith(TranscriptStore.KEY_PREFIX)
    );

    const doomed = [...exactKeys.filter(k => k in all), ...prefixed];
    if (doomed.length) await chrome.storage.local.remove(doomed);

    // Per-meeting consent grants go too — they refer to meetings that no longer
    // exist here.
    const consent = all.captureConsent;
    if (consent && (consent.approved || consent.dismissed)) {
      consent.approved = {};
      consent.dismissed = {};
      await chrome.storage.local.set({ captureConsent: consent });
    }

    // Clear the meeting alarms that pointed at the payloads we just deleted.
    try {
      const alarms = await chrome.alarms.getAll();
      for (const alarm of alarms) {
        if (/^(meeting_|preflight_|joincheck_)/.test(alarm.name)) {
          await chrome.alarms.clear(alarm.name);
        }
      }
    } catch {
      // Non-fatal — the payloads are already gone.
    }

    logger.debug(`Purged all meeting data (${doomed.length} storage keys)`);
    return { removedKeys: doomed.length };
  }
}
