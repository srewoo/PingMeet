/**
 * Recap controller — consent gating, capture lifecycle, and meeting-end triggering.
 *
 * Keeps the caption/recap flow out of service-worker.js, which is already
 * oversized. The service worker forwards messages and tab events here.
 *
 * The consent model, which is the important part:
 *
 *   settings.captureCaptions      global opt-in, default FALSE
 *   consent.mode = 'ask'|'always' per-use vs standing consent, default 'ask'
 *   consent.approved[meetingKey]  explicit per-meeting approval
 *
 * Capture never starts on inference. A meeting being open, or a link being
 * recognised, is not consent. If the global switch is off, or the meeting has not
 * been approved under 'ask' mode, the content script is told `allowed: false` and
 * observes nothing.
 */

import { logger } from '../utils/logger.js';
import { StorageManager } from '../utils/storage.js';
import { TranscriptStore } from '../utils/transcript-store.js';
import { ActionItems } from '../utils/action-items.js';
import { LLMClient } from '../utils/llm-client.js';
import {
  ALARM_NAMES,
  MEETING_TAB_PATTERNS,
  RECAP_BACKSTOP_GRACE_MINUTES,
  RECAP_BACKSTOP_MAX_HOURS,
  RECAP_GRACE_MINUTES,
} from '../utils/constants.js';

export class RecapController {
  static CONSENT_KEY = 'captureConsent';
  static ACTIVE_KEY = 'activeCaptureSessions';

  /** Platforms whose desktop apps we cannot reach, for honest messaging. */
  static DESKTOP_ONLY_PLATFORMS = { zoom: 'Zoom', 'ms-teams': 'Microsoft Teams' };

  // ==================== consent ====================

  static async getConsent() {
    const data = await chrome.storage.local.get(this.CONSENT_KEY);
    return data[this.CONSENT_KEY] || { mode: 'ask', approved: {} };
  }

  static async setConsentMode(mode) {
    const consent = await this.getConsent();
    consent.mode = mode === 'always' ? 'always' : 'ask';
    await chrome.storage.local.set({ [this.CONSENT_KEY]: consent });
  }

  /**
   * Approve (or revoke) capture for one meeting.
   * @param {string} meetingKey
   * @param {boolean} approved
   */
  static async setMeetingApproval(meetingKey, approved) {
    const consent = await this.getConsent();
    consent.approved = consent.approved || {};
    if (approved) {
      consent.approved[meetingKey] = Date.now();
      // Approving supersedes an earlier "Not now" for the same meeting.
      if (consent.dismissed) delete consent.dismissed[meetingKey];
    } else {
      delete consent.approved[meetingKey];
    }
    await chrome.storage.local.set({ [this.CONSENT_KEY]: consent });
  }

  /**
   * Record that the user chose "Not now" for a meeting.
   *
   * Persisted rather than just hiding the panel: dismissal used to be a
   * cosmetic classList change, so the prompt returned on the next popup open and
   * nagged for the rest of the call.
   *
   * @param {string} meetingKey
   */
  static async dismissMeeting(meetingKey) {
    if (!meetingKey) return;
    const consent = await this.getConsent();
    consent.dismissed = consent.dismissed || {};
    consent.dismissed[meetingKey] = Date.now();
    await chrome.storage.local.set({ [this.CONSENT_KEY]: consent });
  }

  /**
   * Decide whether capture may run right now.
   *
   * @param {string} meetingKey
   * @returns {Promise<{allowed: boolean, reason: string}>}
   */
  static async isCaptureAllowed(meetingKey) {
    const settings = await StorageManager.getSettings();
    if (!settings.captureCaptions) {
      return { allowed: false, reason: 'feature_disabled' };
    }
    // LLM-only feature: capturing conversation we can't turn into anything
    // would be pure privacy cost for zero benefit.
    if (!(await LLMClient.isConfigured())) {
      return { allowed: false, reason: 'no_api_key' };
    }

    const consent = await this.getConsent();
    if (consent.mode === 'always') {
      return { allowed: true, reason: 'standing_consent' };
    }
    if (meetingKey && consent.approved?.[meetingKey]) {
      return { allowed: true, reason: 'meeting_approved' };
    }
    return { allowed: false, reason: 'awaiting_consent' };
  }

  // ==================== session tracking ====================

  static async getSessions() {
    const data = await chrome.storage.local.get(this.ACTIVE_KEY);
    return data[this.ACTIVE_KEY] || {};
  }

  /**
   * Record that a tab is capturing for a meeting, so tab-close can trigger the
   * recap even after the service worker has been terminated and restarted.
   */
  static async trackSession(meetingKey, tabId, meta = {}) {
    const sessions = await this.getSessions();
    const isNew = !sessions[String(tabId)];
    sessions[String(tabId)] = { meetingKey, startedAt: Date.now(), ...meta };
    await chrome.storage.local.set({ [this.ACTIVE_KEY]: sessions });

    // Capture resumed for this meeting — cancel any grace timer armed by an
    // earlier navigate-away. This is what makes "look something up, come back"
    // safe rather than silently ending the capture.
    try {
      await chrome.alarms.clear(`${ALARM_NAMES.RECAP_GRACE_PREFIX}${meetingKey}`);
    } catch {
      // non-fatal
    }

    // Arm the end-of-meeting backstop on first track, so a tab the user never
    // closes still produces a recap.
    if (isNew) {
      await this.scheduleRecapBackstop(meetingKey);
    }
  }

  /**
   * Which currently-capturing tabs are no longer permitted to capture?
   *
   * Used when standing consent is withdrawn. A blanket stop would be wrong: a
   * meeting the user approved individually should keep running, and only the
   * calls that were riding on the blanket grant should end. Each session is
   * re-checked against the live consent state rather than assumed.
   *
   * @returns {Promise<Array<{tabId: number, meetingKey: string, reason: string}>>}
   */
  static async findDisallowedSessions() {
    const sessions = await this.getSessions();
    const out = [];
    for (const [tabId, session] of Object.entries(sessions)) {
      if (!session?.meetingKey) continue;
      const verdict = await this.isCaptureAllowed(session.meetingKey);
      if (!verdict.allowed) {
        out.push({ tabId: Number(tabId), meetingKey: session.meetingKey, reason: verdict.reason });
      }
    }
    return out;
  }

  static async untrackSession(tabId) {
    const sessions = await this.getSessions();
    const session = sessions[String(tabId)];
    if (session) {
      delete sessions[String(tabId)];
      await chrome.storage.local.set({ [this.ACTIVE_KEY]: sessions });
    }
    return session || null;
  }

  // ==================== message handling ====================

  /**
   * Content script asking whether it may capture. Also the point where we start
   * tracking the session and resolve which calendar meeting this tab belongs to.
   *
   * @param {Object} message
   * @param {Object} sender
   * @returns {Promise<{allowed: boolean, meetingKey: string|null, reason: string}>}
   */
  static async handlePermissionCheck(message, sender) {
    const meetingKey = await this.resolveMeetingKey(message.url, message.platform);
    const verdict = await this.isCaptureAllowed(meetingKey);

    if (verdict.allowed && sender?.tab?.id) {
      await this.trackSession(meetingKey, sender.tab.id, {
        platform: message.platform,
        url: message.url,
      });
    }

    return { allowed: verdict.allowed, meetingKey, reason: verdict.reason };
  }

  /**
   * Buffer caption segments arriving from a content script.
   */
  static async handleSegments(message) {
    const { meetingKey, segments, platform, final } = message;
    if (!meetingKey || !Array.isArray(segments)) return { stored: 0 };

    // Re-check consent on every flush. If the user revokes mid-meeting, the very
    // next batch must be dropped rather than waiting for the tab to close.
    const verdict = await this.isCaptureAllowed(meetingKey);
    if (!verdict.allowed) {
      logger.debug(`Dropping caption batch — capture no longer allowed (${verdict.reason})`);
      return { stored: 0, revoked: true };
    }

    const event = await this.findEventForMeetingKey(meetingKey);
    const { segmentCount } = await TranscriptStore.append(meetingKey, segments, {
      platform,
      title: event?.title,
      startTime: event?.startTime,
    });

    if (final) {
      logger.debug(`Final caption batch for ${meetingKey} (${segmentCount} total)`);
    }
    return { stored: segments.length, total: segmentCount };
  }

  /**
   * A capturing tab went away — the meeting is over as far as we can tell.
   * @param {number} tabId
   */
  static async handleTabClosed(tabId) {
    const session = await this.untrackSession(tabId);
    if (!session?.meetingKey) return;

    logger.debug(`Capture tab closed for ${session.meetingKey} — generating recap`);
    await this.generateRecap(session.meetingKey);
  }

  /**
   * A capturing tab navigated somewhere else.
   *
   * Tab-close was the only trigger, so navigating a meeting tab away — very
   * common, people reuse the tab rather than closing it — left the transcript
   * buffered with nothing ever consuming it.
   *
   * Must NOT fire on the platforms' own internal navigation: Meet rewrites its
   * URL on join, and Zoom redirects /j/<id> to /wc/<id>/join. So only treat it
   * as "left the meeting" when the tab is no longer on a capture-able meeting
   * host, or has moved to a DIFFERENT meeting.
   *
   * @param {number} tabId
   * @param {string} newUrl
   */
  static async handleTabNavigated(tabId, newUrl) {
    const sessions = await this.getSessions();
    const session = sessions[String(tabId)];
    if (!session?.meetingKey) return;

    if (this.isSameMeetingSurface(newUrl, session)) return;

    // Do NOT recap immediately. Navigating away is an ambiguous signal — the
    // user may be looking something up and about to come back, with the call
    // still running. Arm a short grace timer instead; resuming capture for this
    // meeting cancels it (see trackSession).
    logger.debug(
      `Capture tab navigated away from ${session.meetingKey} — recap in ${RECAP_GRACE_MINUTES}m unless it resumes`
    );
    await this.untrackSession(tabId);
    await chrome.alarms.create(`${ALARM_NAMES.RECAP_GRACE_PREFIX}${session.meetingKey}`, {
      when: Date.now() + RECAP_GRACE_MINUTES * 60_000,
    });
  }

  /**
   * Grace timer expired after a navigate-away. Recap only if the meeting is
   * genuinely not being captured any more.
   *
   * @param {string} alarmName
   */
  static async handleRecapGrace(alarmName) {
    const meetingKey = alarmName.slice(ALARM_NAMES.RECAP_GRACE_PREFIX.length);

    const record = await TranscriptStore.get(meetingKey);
    if (!record) return; // already recapped by another path

    // Belt and braces: even with the alarm uncancelled, don't end capture if a
    // tab is demonstrably still on this meeting.
    if (await this.isMeetingLiveInTab(meetingKey)) {
      logger.debug(`Grace expired for ${meetingKey} but a tab is still on the call — leaving it`);
      return;
    }

    logger.debug(`Grace expired for ${meetingKey} — generating recap`);
    await this.generateRecap(meetingKey);
  }

  /**
   * Is any currently-open tab still on this meeting?
   *
   * Liveness is decided from open tabs rather than the session map because MV3
   * terminates the service worker every ~30s of idle — a worker restart must not
   * look like the meeting ending.
   *
   * Returns false only when we can positively enumerate tabs and find none. If
   * the tab list is unavailable we report LIVE, because the failure mode of
   * guessing wrong is ending capture on a call that's still running.
   *
   * @param {string} meetingKey
   * @returns {Promise<boolean>}
   */
  static async isMeetingLiveInTab(meetingKey) {
    try {
      const tabs = await chrome.tabs.query({ url: MEETING_TAB_PATTERNS });
      for (const tab of tabs) {
        if (!tab.url) continue;
        const key = await this.resolveMeetingKey(tab.url, this.platformForUrl(tab.url));
        if (key === meetingKey) return true;
      }
      return false;
    } catch (error) {
      logger.warn('Could not enumerate meeting tabs; assuming call is live', error?.message);
      return true;
    }
  }

  /**
   * Is this URL still the same meeting we were capturing?
   *
   * @param {string} newUrl
   * @param {{url?: string, platform?: string}} session
   * @returns {boolean}
   */
  static isSameMeetingSurface(newUrl, session) {
    if (!newUrl) return true; // no URL info — don't act on a guess

    let host;
    try {
      host = new URL(newUrl).hostname.toLowerCase();
    } catch {
      return false;
    }

    const isMeetingHost =
      /(^|\.)meet\.google\.com$/.test(host) ||
      /(^|\.)zoom\.(us|com)$/.test(host) ||
      /(^|\.)teams\.(microsoft|live)\.com$/.test(host);

    if (!isMeetingHost) return false;

    // Same host. If both URLs carry a recognisable meeting code and they differ,
    // the user has moved to another call — recap the previous one.
    const wasCode = this.extractMeetingCode(session.url);
    const nowCode = this.extractMeetingCode(newUrl);
    if (wasCode && nowCode && wasCode !== nowCode) return false;

    return true;
  }

  /**
   * Recap any buffered transcript that no open tab is still feeding.
   *
   * Closes the crash/quit gap: chrome.tabs.onRemoved is not guaranteed to fire
   * on browser shutdown, so a transcript could sit until sweepStale() deleted it
   * at 6 hours — silently destroying the action items the user actually wanted.
   *
   * Liveness is decided by inspecting OPEN TABS rather than the session map,
   * because MV3 terminates the service worker every ~30s of idle. Treating a
   * worker restart as "meeting over" would cut capture short mid-call.
   *
   * @returns {Promise<{checked: number, recovered: number}>}
   */
  static async recoverOrphanedTranscripts() {
    const pending = await TranscriptStore.listKeys();
    if (pending.length === 0) return { checked: 0, recovered: 0 };

    // Which meetings are still live in a currently-open tab?
    const liveKeys = new Set();
    try {
      const tabs = await chrome.tabs.query({ url: MEETING_TAB_PATTERNS });
      for (const tab of tabs) {
        if (!tab.url) continue;
        const key = await this.resolveMeetingKey(tab.url, this.platformForUrl(tab.url));
        if (key) liveKeys.add(key);
      }
    } catch (error) {
      // Without the tab list we cannot tell live from orphaned. Do nothing
      // rather than risk ending capture on a call that's still running.
      logger.warn('Could not enumerate meeting tabs; skipping orphan recovery', error?.message);
      return { checked: pending.length, recovered: 0 };
    }

    let recovered = 0;
    for (const meetingKey of pending) {
      if (liveKeys.has(meetingKey)) continue;
      // A pending grace timer means a navigate-away is still inside its window —
      // let that timer decide rather than pre-empting it here.
      if (await this.hasPendingGrace(meetingKey)) continue;
      logger.debug(`Orphaned transcript for ${meetingKey} — generating recap`);
      const result = await this.generateRecap(meetingKey);
      if (result?.success) recovered++;
    }

    return { checked: pending.length, recovered };
  }

  /**
   * Is a navigate-away grace timer still counting down for this meeting?
   * @param {string} meetingKey
   * @returns {Promise<boolean>}
   */
  static async hasPendingGrace(meetingKey) {
    try {
      const alarm = await chrome.alarms.get(`${ALARM_NAMES.RECAP_GRACE_PREFIX}${meetingKey}`);
      return !!alarm;
    } catch {
      return false;
    }
  }

  /** Best-guess platform id from a tab URL. */
  static platformForUrl(url) {
    const str = String(url || '');
    if (/meet\.google\.com/i.test(str)) return 'google-meet';
    if (/zoom\.(us|com)/i.test(str)) return 'zoom';
    if (/teams\.(microsoft|live)\.com/i.test(str)) return 'ms-teams';
    return 'unknown';
  }

  /**
   * Schedule the end-of-meeting backstop so an abandoned tab still recaps.
   *
   * @param {string} meetingKey
   */
  static async scheduleRecapBackstop(meetingKey) {
    if (!meetingKey) return;

    const event = await this.findEventForMeetingKey(meetingKey);
    let when;

    if (event?.endTime) {
      when = new Date(event.endTime).getTime() + RECAP_BACKSTOP_GRACE_MINUTES * 60_000;
    } else {
      // Ad-hoc meeting with no calendar entry — no scheduled end to work from.
      when = Date.now() + RECAP_BACKSTOP_MAX_HOURS * 60 * 60_000;
    }

    if (when <= Date.now()) {
      when = Date.now() + RECAP_BACKSTOP_GRACE_MINUTES * 60_000;
    }

    await chrome.alarms.create(`${ALARM_NAMES.RECAP_DUE_PREFIX}${meetingKey}`, { when });
    logger.debug(`Recap backstop for ${meetingKey} at ${new Date(when).toLocaleString()}`);
  }

  /**
   * Backstop alarm fired. Only acts if a transcript is still buffered — the
   * normal tab-close path will usually have consumed it already.
   *
   * @param {string} alarmName
   */
  static async handleRecapBackstop(alarmName) {
    const meetingKey = alarmName.slice(ALARM_NAMES.RECAP_DUE_PREFIX.length);
    const record = await TranscriptStore.get(meetingKey);
    if (!record) return; // already recapped

    logger.debug(`Recap backstop firing for ${meetingKey}`);
    await this.generateRecap(meetingKey);
  }

  /**
   * Transcripts buffered but not yet turned into a recap, for the popup's
   * "Generate now" control.
   *
   * @returns {Promise<Array<{meetingKey: string, title: string, lines: number, updatedAt: number}>>}
   */
  static async listPendingTranscripts() {
    const keys = await TranscriptStore.listKeys();
    const out = [];
    for (const meetingKey of keys) {
      const record = await TranscriptStore.get(meetingKey);
      if (!record) continue;
      out.push({
        meetingKey,
        title: record.meta?.title || 'Untitled meeting',
        lines: record.segments?.length || 0,
        updatedAt: record.updatedAt || record.createdAt || 0,
        truncated: !!record.truncated,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Generate and store the recap. Safe to call more than once; a second call
   * with no transcript left simply reports insufficient_transcript.
   *
   * @param {string} meetingKey
   */
  static async generateRecap(meetingKey) {
    const event = await this.findEventForMeetingKey(meetingKey);
    const result = await ActionItems.generate(meetingKey, event);

    // The recap exists (or the transcript is gone) — the backstop has no more
    // work to do.
    try {
      await chrome.alarms.clear(`${ALARM_NAMES.RECAP_DUE_PREFIX}${meetingKey}`);
      await chrome.alarms.clear(`${ALARM_NAMES.RECAP_GRACE_PREFIX}${meetingKey}`);
    } catch {
      // non-fatal
    }

    if (result.success) {
      const count = result.recap.items.length;
      await chrome.notifications.create(`pingmeet_recap_${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
        title: count
          ? `${count} action item${count === 1 ? '' : 's'} captured`
          : 'Meeting recap ready',
        message: result.recap.title,
        priority: 1,
      });
      return result;
    }

    // Only tell the user about failures they can act on. "Not enough speech
    // captured" for a call where captions were never enabled is noise.
    if (result.reason === 'llm_error' || result.reason === 'unparseable') {
      await chrome.notifications.create(`pingmeet_recap_fail_${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
        title: 'Could not generate action items',
        message: `${result.error}. The transcript is kept so you can retry from the popup.`,
        priority: 1,
      });
    }

    logger.debug(`Recap not generated for ${meetingKey}: ${result.reason}`);
    return result;
  }

  // ==================== meeting resolution ====================

  /**
   * Map a meeting URL to the stored calendar event's alarm-style key, so a recap
   * can be attached to the right calendar entry.
   *
   * Falls back to a URL-derived key when no calendar event matches — an ad-hoc
   * meeting with no invite still deserves a recap.
   *
   * @param {string} url
   * @param {string} platform
   * @returns {Promise<string>}
   */
  static async resolveMeetingKey(url, platform) {
    const events = await StorageManager.getEvents();
    const now = Date.now();

    // Prefer an event whose join link matches and whose time window contains now.
    const code = this.extractMeetingCode(url);
    let best = null;

    for (const event of events) {
      if (!event.meetingLink) continue;
      const eventCode = this.extractMeetingCode(event.meetingLink);
      if (!eventCode || !code || eventCode !== code) continue;

      const start = new Date(event.startTime).getTime();
      const end = event.endTime ? new Date(event.endTime).getTime() : start + 3600_000;
      // Generous window: people join early and run over.
      const inWindow = now >= start - 15 * 60_000 && now <= end + 60 * 60_000;
      if (inWindow) {
        best = event;
        break;
      }
      if (!best) best = event;
    }

    if (best) return this.eventKey(best);

    // No code match. Before falling back to an ad-hoc key — which would never
    // line up with the key the popup approved — try the meeting that is actually
    // in progress right now. Both sides then agree on one calendar event.
    const inProgress = events.find(event => {
      if (!event.startTime) return false;
      const start = new Date(event.startTime).getTime();
      const end = event.endTime ? new Date(event.endTime).getTime() : start + 3600_000;
      return now >= start - 15 * 60_000 && now <= end + 60 * 60_000;
    });
    if (inProgress) return this.eventKey(inProgress);

    return `adhoc_${platform}_${code || 'unknown'}`;
  }

  /**
   * Pull the meeting identifier out of a join URL, so a calendar link and the
   * actual tab URL match despite differing query strings.
   */
  static extractMeetingCode(url) {
    if (!url) return null;
    const str = String(url);

    // Google Meet: /abc-defg-hij
    const meet = str.match(/meet\.google\.com\/([a-z]{3,}-[a-z]{3,}-[a-z]{3,})/i);
    if (meet) return `meet:${meet[1].toLowerCase()}`;

    // Zoom: /j/<id>, /wc/<id>/join
    const zoom = str.match(/zoom\.(?:us|com)\/(?:j|wc|s)\/(\d{9,})/i);
    if (zoom) return `zoom:${zoom[1]}`;

    // Teams: the meetup-join thread id
    const teams = str.match(/19(?:%3a|:)meeting_([A-Za-z0-9-]+)/i);
    if (teams) return `teams:${teams[1].toLowerCase()}`;

    return null;
  }

  /** Same normalisation the reminder alarms use, so keys line up. */
  static eventKey(event) {
    const start = new Date(event.startTime);
    const rounded = Math.floor(start.getTime() / 60000) * 60000;
    const title = (event.title || '').toLowerCase().trim().replace(/\s+/g, '-');
    return `meeting_${title}_${rounded}`;
  }

  /** Find the stored event a meetingKey refers to, if any. */
  static async findEventForMeetingKey(meetingKey) {
    if (!meetingKey?.startsWith('meeting_')) return null;
    const events = await StorageManager.getEvents();
    return events.find(e => this.eventKey(e) === meetingKey) || null;
  }

  // ==================== desktop-app detection ====================

  /**
   * Report whether an upcoming/current meeting is one we simply cannot capture.
   *
   * Zoom and Teams desktop apps are native processes; no extension can read
   * them. Rather than let the feature look randomly broken, the popup uses this
   * to say so outright.
   *
   * @param {Object} event
   * @returns {Promise<{capturable: boolean, reason: string, platformLabel: string|null}>}
   */
  static async assessCapturability(event) {
    // The canonical key, plus consent state, travels WITH the assessment.
    //
    // The popup used to derive the meeting key itself while the content script
    // got its key from resolveMeetingKey(url). When the URL→event match failed,
    // the popup recorded approval under `meeting_<title>_<ts>` while the content
    // script kept asking about `adhoc_meet_<code>` — so capture never started
    // even though the user had clicked approve. One source of truth fixes that.
    const meetingKey = event ? this.eventKey(event) : null;
    const consent = await this.getConsent();
    const consentState = {
      meetingKey,
      approved: consent.mode === 'always' || !!consent.approved?.[meetingKey],
      dismissed: !!consent.dismissed?.[meetingKey],
      standing: consent.mode === 'always',
    };

    const link = event?.meetingLink || '';
    if (!link) {
      return { capturable: false, reason: 'no_meeting_link', platformLabel: null, ...consentState };
    }

    if (/meet\.google\.com/i.test(link)) {
      // Meet is always in the browser.
      return {
        capturable: true,
        reason: 'browser_meeting',
        platformLabel: 'Google Meet',
        ...consentState,
      };
    }

    const isZoom = /zoom\.(us|com)/i.test(link);
    const isTeams = /teams\.(microsoft|live)\.com/i.test(link);
    if (!isZoom && !isTeams) {
      return {
        capturable: false,
        reason: 'unsupported_platform',
        platformLabel: null,
        ...consentState,
      };
    }

    const label = isZoom ? 'Zoom' : 'Microsoft Teams';

    // If a web-client tab for this meeting is open, we can capture. Otherwise the
    // user is almost certainly in the desktop app.
    const code = this.extractMeetingCode(link);
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({
        url: isZoom
          ? ['https://*.zoom.us/*', 'https://*.zoom.com/*']
          : ['https://teams.microsoft.com/*', 'https://teams.live.com/*'],
      });
    } catch {
      tabs = [];
    }

    const hasWebTab = tabs.some(t => code && this.extractMeetingCode(t.url) === code);
    return hasWebTab
      ? { capturable: true, reason: 'web_client_open', platformLabel: label, ...consentState }
      : { capturable: false, reason: 'desktop_app', platformLabel: label, ...consentState };
  }
}
