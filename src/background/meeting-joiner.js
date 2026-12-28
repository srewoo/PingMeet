/**
 * The one way PingMeet opens a meeting.
 *
 * The notification button, auto-open, popup, summary and reminder window each
 * used to open links on their own, so only one of them counted toward meeting
 * time or told join verification that the user had gone in.
 */

import { logger } from '../utils/logger.js';
import { DurationTracker } from '../utils/duration-tracker.js';
import { MeetingMarks } from '../utils/meeting-marks.js';
import { isSameMeeting, webOpenableUrl } from '../utils/meeting-url.js';
import { ALARM_NAMES } from '../utils/constants.js';

const STOP_BUFFER_MS = 5 * 60 * 1000;

export class MeetingJoiner {
  static ACTIVE_TAB_KEY = 'activeMeetingTabId';

  /**
   * @param {Object} event
   * @returns {Promise<{joined: boolean, tabId?: number, error?: string}>}
   */
  static async join(event) {
    const url = webOpenableUrl(event?.meetingLink);
    if (!url) return { joined: false, error: 'This meeting has no link a browser can open.' };

    const tab =
      (await this.focusExisting(url)) || (await chrome.tabs.create({ url, active: true }));
    await this.recordJoin(event, tab.id);
    return { joined: true, tabId: tab.id };
  }

  static async focusExisting(url) {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find(t => t.url && isSameMeeting(t.url, url));
    if (!existing) return null;
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== undefined) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    return existing;
  }

  static async recordJoin(event, tabId) {
    await MeetingMarks.set(event, 'joined');
    await DurationTracker.startTracking(event);
    await chrome.storage.local.set({ [this.ACTIVE_TAB_KEY]: tabId });

    const end = event.endTime ? new Date(event.endTime).getTime() : NaN;
    if (Number.isFinite(end) && end > Date.now()) {
      await chrome.alarms.create(ALARM_NAMES.AUTO_STOP, { when: end + STOP_BUFFER_MS });
    }
    logger.debug(`Joined "${event.title}" in tab ${tabId}`);
  }

  static async activeTabId() {
    const data = await chrome.storage.local.get(this.ACTIVE_TAB_KEY);
    return data?.[this.ACTIVE_TAB_KEY] ?? null;
  }

  static async stop() {
    await DurationTracker.stopTracking();
    await chrome.storage.local.remove(this.ACTIVE_TAB_KEY);
    await chrome.alarms.clear(ALARM_NAMES.AUTO_STOP);
  }
}
