/**
 * Decides when each meeting's alarms fire and keeps them in step with the
 * calendar: reminder, pre-flight, join check and snooze.
 */

import { StorageManager } from '../utils/storage.js';
import { logger } from '../utils/logger.js';
import { ALARM_NAMES, JOIN_CHECK, TIME } from '../utils/constants.js';
import { MeetingMarks, meetingKeyFor } from '../utils/meeting-marks.js';
import { JoinGuard } from './join-guard.js';

export class ReminderScheduler {
  /**
   * Called when a meeting's reminder time has already gone by but the meeting
   * hasn't started. The service worker supplies this.
   * @type {(event: Object) => Promise<void>}
   */
  static deliverNow = async () => {};

  // ==================== eligibility ====================

  /** Covers Google, Outlook and the scrapers, which each say it differently. */
  static isDeclinedOrCancelled(event) {
    if (!event) return true;
    if (event.status === 'cancelled' || event.isCancelled === true) return true;
    if (event.myResponseStatus === 'declined' || event.declined === true) return true;
    const self = (event.attendees || []).find(a => a.self);
    return self?.responseStatus === 'declined';
  }

  static isBlockedTime(event) {
    return event.eventType === 'outOfOffice' || event.eventType === 'focusTime';
  }

  /** VIP: the organizer matches an email or domain the user flagged. */
  static isVip(event, settings) {
    const list = Array.isArray(settings?.vipOrganizers) ? settings.vipOrganizers : [];
    // Scraped events carry the organizer as a bare string.
    const organizer = event?.organizer;
    const email = String(organizer?.email || organizer || '').toLowerCase();
    if (!email.includes('@')) return false;
    return list.some(entry => {
      const e = String(entry).toLowerCase().trim();
      if (!e) return false;
      if (e.startsWith('@')) return email.endsWith(e);
      if (e.includes('@')) return email === e;
      return email.endsWith('@' + e);
    });
  }

  /** Lead time before contextual adjustments, in minutes. */
  static baseOffset(event, settings) {
    const fallback = Number.isFinite(settings.reminderMinutes) ? settings.reminderMinutes : 2;
    if (this.isVip(event, settings)) return Math.max(fallback, 5);
    if (!settings.smartReminderOffset) return fallback;

    const attendees = Array.isArray(event.attendees) ? event.attendees : [];
    if (attendees.length <= 1) return 1;

    const own = attendees.find(a => a.self)?.email || event.organizer?.email || '';
    const domain = own.toLowerCase().split('@')[1];
    if (!domain) return fallback;
    const hasExternal = attendees.some(a => {
      const other = (a.email || '').toLowerCase().split('@')[1];
      return other && other !== domain;
    });
    return hasExternal ? 5 : 2;
  }

  // ==================== scheduling ====================

  /** @param {Array<Object>} events the full set, also used to spot adjacency */
  static async scheduleAll(events) {
    const settings = await StorageManager.getSettings();
    for (const event of events) await this.schedule(event, events, settings);
  }

  static async schedule(event, siblings, settings) {
    const alarmName = meetingKeyFor(event);
    if (!alarmName || this.isDeclinedOrCancelled(event) || this.isBlockedTime(event)) return;

    const start = new Date(event.startTime).getTime();
    const { minutes } = JoinGuard.computeLeadTime(
      event,
      siblings,
      settings,
      this.baseOffset(event, settings)
    );
    const when = start - minutes * TIME.ONE_MINUTE_MS;
    const existing = await chrome.alarms.get(alarmName);
    const stored = existing ? await StorageManager.getEvent(alarmName) : null;

    if (stored?._snoozedUntil > Date.now()) {
      // The user pushed this one back; refresh its details, not its time.
      await StorageManager.saveEvent(alarmName, { ...event, _snoozedUntil: stored._snoozedUntil });
      return;
    }

    if (when > Date.now()) {
      if (!existing || Math.abs(existing.scheduledTime - when) > 1000) {
        await chrome.alarms.create(alarmName, { when });
      }
      // Always rewritten, so an updated link or title reaches the reminder.
      await StorageManager.saveEvent(alarmName, event);
      await this.schedulePreflight(event, start, settings);
      return;
    }

    if (start <= Date.now() || (await MeetingMarks.has(event, 'reminded'))) return;

    // Lead time already passed: added at the last minute, browser just opened,
    // or lead time raised in settings. A short warning beats none.
    if (existing) await chrome.alarms.clear(alarmName);
    await this.schedulePreflight(event, start, settings);
    logger.debug(`Lead time already passed for "${event.title}", reminding now`);
    this.deliverNow(event).catch(error => logger.error('Late reminder failed', error));
  }

  static async schedulePreflight(event, start, settings) {
    if (settings.joinPreflight === false || !event.meetingLink) return;
    const when = start - JOIN_CHECK.PREFLIGHT_LEAD_SECONDS * 1000;
    if (when <= Date.now()) return;
    const name = `${ALARM_NAMES.PREFLIGHT_PREFIX}${meetingKeyFor(event)}`;
    await chrome.alarms.create(name, { when });
    await StorageManager.saveEvent(name, event);
  }

  /**
   * Check after the meeting has started, not after the reminder. Timing it from
   * the reminder put the check before the start, where it could only give up.
   */
  static async scheduleJoinCheck(event, settings) {
    if (settings.verifyJoin === false || !event.meetingLink) return;
    const from = Math.max(Date.now(), new Date(event.startTime).getTime());
    const name = `${ALARM_NAMES.JOINCHECK_PREFIX}${meetingKeyFor(event)}`;
    await chrome.alarms.create(name, { when: from + JOIN_CHECK.VERIFY_DELAY_SECONDS * 1000 });
    await StorageManager.saveEvent(name, event);
  }

  // ==================== removal ====================

  static snoozeName(event) {
    return `${ALARM_NAMES.MEETING_PREFIX}${event.id}_snooze`;
  }

  /** Every alarm and stored payload belonging to one meeting. */
  static async clearFor(event) {
    const name = meetingKeyFor(event);
    const names = [
      name,
      `${ALARM_NAMES.PREFLIGHT_PREFIX}${name}`,
      `${ALARM_NAMES.JOINCHECK_PREFIX}${name}`,
      this.snoozeName(event),
    ];
    for (const n of names) {
      await chrome.alarms.clear(n);
      await StorageManager.removeEvent(n);
    }
  }

  static async clearRemoved(oldEvents, newEvents) {
    const live = new Set(newEvents.map(meetingKeyFor));
    for (const event of oldEvents) {
      // An ended meeting leaves the list on its own and has nothing pending.
      if (!live.has(meetingKeyFor(event))) await this.clearFor(event);
    }
  }

  // ==================== snooze ====================

  static async snooze(event, minutes = 1) {
    const name = this.snoozeName(event);
    await chrome.alarms.create(name, { when: Date.now() + minutes * TIME.ONE_MINUTE_MS });
    await StorageManager.saveEvent(name, event);
  }

  /**
   * Push pending reminders back, but never past one minute before the meeting:
   * "remind me later" must not become "remind me after it started".
   * @returns {Promise<number>} how many moved
   */
  static async snoozeAll(minutes = 15) {
    const target = Date.now() + minutes * TIME.ONE_MINUTE_MS;
    let moved = 0;

    for (const alarm of await chrome.alarms.getAll()) {
      if (!alarm.name.startsWith(ALARM_NAMES.MEETING_PREFIX)) continue;
      if (alarm.scheduledTime >= target) continue;

      const event = await StorageManager.getEvent(alarm.name);
      if (!event) continue;
      const start = new Date(event.startTime).getTime();
      const latest = start > Date.now() ? start - TIME.ONE_MINUTE_MS : target;
      const when = Math.min(target, latest);
      if (when <= alarm.scheduledTime) continue;

      await chrome.alarms.create(alarm.name, { when });
      await StorageManager.saveEvent(alarm.name, { ...event, _snoozedUntil: when });
      moved++;
    }
    return moved;
  }
}
