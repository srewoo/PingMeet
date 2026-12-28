/**
 * Background service worker: wires Chrome events to the modules that do the work.
 *
 * MV3 kills and restarts this worker constantly, so two rules hold throughout:
 * listeners are registered synchronously at the top level (an event that wakes
 * the worker is lost otherwise), and one-off startup work runs once per browser
 * session rather than on every wake.
 */

import { StorageManager } from '../utils/storage.js';
import {
  MESSAGE_TYPES,
  ALARM_NAMES,
  SYNC,
  MEETING_TAB_PATTERNS,
  NOTIFICATION_PREFIX,
  STORAGE_KEYS,
} from '../utils/constants.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { logger } from '../utils/logger.js';
import { MeetingMarks, meetingKeyFor } from '../utils/meeting-marks.js';
import { isMeetingUrl, isSameMeeting, platformForUrl } from '../utils/meeting-url.js';
import { Retention } from '../utils/retention.js';
import { TranscriptStore } from '../utils/transcript-store.js';
import { DailySummary } from './daily-summary.js';
import { updateBadge } from './badge.js';
import { EventSync } from './event-sync.js';
import { JoinGuard } from './join-guard.js';
import { MeetingJoiner } from './meeting-joiner.js';
import { NotificationManager } from './notification-manager.js';
import { RecapController } from './recap-controller.js';
import { ReminderScheduler } from './reminder-scheduler.js';

const REAUTH_PREFIX = `${NOTIFICATION_PREFIX}reauth_`;
const BOOT_FLAG = 'bootedThisSession';

const report = what => error => logger.error(what, error);

// ==================== startup ====================

let booting = null;

/** Runs once per browser session, extension load or update. */
function boot() {
  booting ??= (async () => {
    await ensurePeriodicAlarms();
    await DailySummary.init();
    // Recap leftovers before sweeping: the sweep would delete their transcripts.
    await RecapController.recoverOrphanedTranscripts().catch(report('Transcript recovery failed'));
    await Retention.sweep().catch(report('Retention sweep failed'));
    await restoreActiveMeeting();
    // Alarms may not have survived the restart, so rebuild from what's stored
    // before going to the network.
    await ReminderScheduler.scheduleAll(await StorageManager.getEvents());
    await refreshTokens();
    await syncNow();
    await chrome.storage.session.set({ [BOOT_FLAG]: true });
  })().finally(() => {
    booting = null;
  });
  return booting;
}

async function bootIfNeeded() {
  const data = await chrome.storage.session.get(BOOT_FLAG);
  if (!data?.[BOOT_FLAG]) await boot();
}

/**
 * Create each periodic alarm only if it is missing or its cadence changed.
 * chrome.alarms.create() restarts the countdown, so recreating them on every
 * wake kept the longer ones from ever firing.
 */
async function ensurePeriodicAlarms() {
  const wanted = {
    CALENDAR_API_SYNC: SYNC.API_SYNC_MINUTES,
    DOM_SYNC_TRIGGER: SYNC.DOM_SYNC_MINUTES,
    TOKEN_HEALTH_CHECK: SYNC.TOKEN_CHECK_MINUTES,
    CONNECTIVITY_CHECK: SYNC.CONNECTIVITY_MINUTES,
    BADGE_TICK: SYNC.BADGE_TICK_MINUTES,
    DATA_RETENTION_SWEEP: SYNC.RETENTION_SWEEP_MINUTES,
  };
  for (const [name, periodInMinutes] of Object.entries(wanted)) {
    const existing = await chrome.alarms.get(name);
    if (existing?.periodInMinutes !== periodInMinutes) {
      await chrome.alarms.create(name, { periodInMinutes });
    }
  }
}

async function restoreActiveMeeting() {
  const tabId = await MeetingJoiner.activeTabId();
  if (tabId === null) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !isMeetingUrl(tab.url)) await MeetingJoiner.stop();
}

// ==================== sync ====================

async function refreshTokens() {
  const status = await CalendarAPI.getConnectionStatus();
  if (status.google) await CalendarAPI.getValidToken().catch(report('Google refresh failed'));
  if (status.outlook) {
    await CalendarAPI.getValidOutlookToken().catch(report('Outlook refresh failed'));
  }
}

async function syncNow(opts) {
  const result = await EventSync.syncFromAPI(opts);
  await updateBadge(await StorageManager.getEvents());
  return result;
}

/** Offline to online: catch up immediately rather than at the next interval. */
async function checkConnectivity() {
  const { lastConnectivityState } = await chrome.storage.local.get('lastConnectivityState');
  const online = await fetch('https://www.googleapis.com/generate_204', {
    method: 'HEAD',
    mode: 'no-cors',
  }).then(
    () => true,
    () => false
  );
  await chrome.storage.local.set({ lastConnectivityState: online });
  if (online && lastConnectivityState === false) {
    await refreshTokens();
    await syncNow();
  }
}

// ==================== reminders ====================

/** Open Meet links as the account the calendar belongs to. */
async function withRightAccount(event) {
  if (!String(event.source).startsWith('google')) return event;
  if (platformForUrl(event.meetingLink) !== 'google-meet') return event;
  const connections = (await CalendarAPI.getConnections())[CalendarAPI.STORAGE_KEY] || {};
  const email = connections.google?.email;
  if (!email) return event;
  return { ...event, meetingLink: JoinGuard.withAuthUser(event.meetingLink, email) };
}

async function deliverReminder(rawEvent) {
  const settings = await StorageManager.getSettings();
  await MeetingMarks.set(rawEvent, 'reminded');
  const event = {
    ...(await withRightAccount(rawEvent)),
    _vip: ReminderScheduler.isVip(rawEvent, settings),
  };
  // Kept under the notification's own id so its Join button can find the link
  // after this alarm's payload is gone.
  await StorageManager.saveEvent(`${NOTIFICATION_PREFIX}${event.id}`, event);
  await ReminderScheduler.scheduleJoinCheck(event, settings);
  await NotificationManager.triggerAttention(event);
}
ReminderScheduler.deliverNow = deliverReminder;

async function runPreflight(event) {
  const connections = (await CalendarAPI.getConnections())[CalendarAPI.STORAGE_KEY] || {};
  const provider = EventSync.providerOf(event);
  const { warnings } = await JoinGuard.preflight(event, connections[provider]?.email || null);
  if (!warnings.length) return;
  await chrome.notifications.create(`${NOTIFICATION_PREFIX}preflight_${Date.now()}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
    title: `Check before joining: ${event.title || 'Meeting'}`,
    message: warnings.join('\n'),
    priority: 2,
  });
}

async function runJoinCheck(event) {
  if (await MeetingMarks.has(event, 'joined')) return;
  if (await MeetingMarks.has(event, 'declined')) return;
  const outcome = await JoinGuard.verifyJoin(event, e => NotificationManager.isMeetingTabOpen(e));
  if (!outcome.shouldRealert) return;

  // Zoom and Teams often run as desktop apps, which are invisible from here.
  // Without proof the user is missing, stay with a quiet notification.
  const maybeInDesktopApp = ['zoom', 'ms-teams'].includes(platformForUrl(event.meetingLink));
  await NotificationManager.triggerAttention({
    ...event,
    _isRealert: true,
    _quiet: maybeInDesktopApp,
  });
}

// ==================== alarms ====================

const ALARM_HANDLERS = {
  CALENDAR_API_SYNC: () => syncNow(),
  DOM_SYNC_TRIGGER: () => EventSync.triggerDOMSync(),
  CONNECTIVITY_CHECK: () => checkConnectivity(),
  DATA_RETENTION_SWEEP: () => Retention.sweep(),
  BADGE_TICK: async () => updateBadge(await StorageManager.getEvents()),
  [ALARM_NAMES.AUTO_STOP]: () => MeetingJoiner.stop(),
  daily_summary: async () => {
    // Re-anchor to 10:00 local; a fixed 24h period drifts across DST changes.
    await DailySummary.scheduleDailySummary();
    await DailySummary.sendDailySummary();
  },
  TOKEN_HEALTH_CHECK: async () => {
    await refreshTokens();
    await RecapController.recoverOrphanedTranscripts().catch(report('Transcript recovery failed'));
    await TranscriptStore.sweepStale();
  },
};

/** Alarms that carry a stored meeting: prefix, then what to do with it. */
const EVENT_ALARMS = [
  [ALARM_NAMES.PREFLIGHT_PREFIX, runPreflight],
  [ALARM_NAMES.JOINCHECK_PREFIX, runJoinCheck],
  [ALARM_NAMES.MEETING_PREFIX, deliverReminder],
];

async function handleAlarm({ name }) {
  if (ALARM_HANDLERS[name]) return ALARM_HANDLERS[name]();
  if (name.startsWith(ALARM_NAMES.RECAP_GRACE_PREFIX)) {
    return RecapController.handleRecapGrace(name);
  }
  if (name.startsWith(ALARM_NAMES.RECAP_DUE_PREFIX)) {
    return RecapController.handleRecapBackstop(name);
  }

  const match = EVENT_ALARMS.find(([prefix]) => name.startsWith(prefix));
  if (!match) return;
  const event = await StorageManager.getEvent(name);
  if (!event) return logger.warn(`No meeting stored for alarm ${name}`);
  await StorageManager.removeEvent(name);
  await match[1](event);
}

// ==================== notifications ====================

async function handleNotificationClick(id) {
  if (id.startsWith(REAUTH_PREFIX)) return reconnectFromNotification(id);
  await chrome.notifications.clear(id);
  if (!id.startsWith(NOTIFICATION_PREFIX)) return;

  const eventId = id.slice(NOTIFICATION_PREFIX.length);
  const event =
    (await StorageManager.getEvent(id)) ||
    (await StorageManager.getEvents()).find(e => e.id === eventId);
  if (event) await MeetingJoiner.join(event);
}

/** id format: pingmeet_reauth_<provider>_<mode>_<timestamp> */
async function reconnectFromNotification(id) {
  await chrome.notifications.clear(id);
  const [provider, mode] = id.slice(REAUTH_PREFIX.length).split('_');
  const result = await CalendarAPI.reconnect(provider, mode);
  if (!result?.success) return logger.warn(`Reconnect for ${provider} failed`, result?.error);
  await syncNow();
  await chrome.notifications.create(`${NOTIFICATION_PREFIX}reconnected_${Date.now()}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
    title: 'PingMeet: reconnected',
    message: `${provider === 'google' ? 'Google' : 'Outlook'} Calendar is back online.`,
    priority: 1,
  });
}

// ==================== declining ====================

/**
 * Decline on the calendar when we have API access, and drop the meeting here
 * either way. `rsvp` tells the caller whether the organizer actually knows.
 */
async function declineMeeting({ eventId, event: passed, localOnly }) {
  const events = await StorageManager.getEvents();
  const event = events.find(e => e.id === eventId) || passed;
  if (!event) return { declined: false, rsvp: false, error: 'Meeting not found.' };

  let result = { success: false };
  if (!localOnly && event.source === 'google-api') {
    result = await CalendarAPI.declineGoogleEvent(event.id, event.calendarId);
  } else if (!localOnly && event.source === 'outlook-api') {
    result = await CalendarAPI.declineOutlookEvent(event.id);
  }

  await EventSync.dismiss(event, { remember: !result.success });
  await updateBadge(await StorageManager.getEvents());
  return { declined: true, rsvp: result.success, error: result.error || null };
}

// ==================== caption capture ====================

async function tellTab(tabId, message) {
  // Rejects when the tab is gone or has no content script; nothing to do then.
  return chrome.tabs.sendMessage(tabId, message).catch(() => null);
}

/** Start capture only in the tab that is on the approved meeting. */
async function startCapture(meetingKey) {
  for (const tab of await chrome.tabs.query({ url: MEETING_TAB_PATTERNS })) {
    const key = await RecapController.resolveMeetingKey(tab.url, platformForUrl(tab.url));
    if (key !== meetingKey) continue;
    if (await tellTab(tab.id, { type: 'CAPTURE_START', meetingKey })) {
      await RecapController.trackSession(meetingKey, tab.id, { url: tab.url });
    }
  }
}

async function stopAllCapture() {
  for (const tab of await chrome.tabs.query({ url: MEETING_TAB_PATTERNS })) {
    await tellTab(tab.id, { type: 'CAPTURE_STOP' });
    await RecapController.untrackSession(tab.id);
  }
}

/**
 * Stop one meeting: tab first, so its last lines arrive while they are still
 * allowed, then revoke, then recap.
 */
async function stopCapture(meetingKey) {
  const sessions = await RecapController.getSessions();
  for (const [tabId, session] of Object.entries(sessions)) {
    if (session?.meetingKey !== meetingKey) continue;
    await tellTab(Number(tabId), { type: 'CAPTURE_STOP' });
    await RecapController.untrackSession(tabId);
  }
  await RecapController.setMeetingApproval(meetingKey, false);
  // Recorded as a "no" for this meeting, so standing consent can't restart it.
  await RecapController.dismissMeeting(meetingKey);
  return { stopped: true, recap: await RecapController.generateRecap(meetingKey) };
}

async function stopDisallowedCaptures() {
  const disallowed = await RecapController.findDisallowedSessions();
  for (const { tabId } of disallowed) {
    await tellTab(tabId, { type: 'CAPTURE_STOP' });
    await RecapController.untrackSession(tabId);
  }
  return disallowed.length;
}

// ==================== messages ====================

const MESSAGE_HANDLERS = {
  // Only the calendar content scripts send this; the API path is internal.
  [MESSAGE_TYPES.CALENDAR_EVENTS]: async ({ events }) => {
    const stored = await EventSync.ingest(Array.isArray(events) ? events : []);
    await updateBadge(stored);
    return { received: true, count: events?.length || 0 };
  },
  SYNC_NOW: async () => {
    const result = await syncNow({ full: true });
    await EventSync.triggerDOMSync();
    return result;
  },
  TRIGGER_DOM_SYNC: () => MESSAGE_HANDLERS.SYNC_NOW(),
  CALENDAR_DISCONNECTED: async ({ provider }) => {
    await updateBadge(await EventSync.forgetProvider(provider));
    return { ok: true };
  },

  [MESSAGE_TYPES.SNOOZE]: async ({ event, minutes }) => {
    await ReminderScheduler.snooze(event, minutes);
    return { snoozed: true };
  },
  SNOOZE_ALL: async ({ minutes }) => ({
    snoozed: await ReminderScheduler.snoozeAll(minutes || 15),
  }),
  DECLINE_MEETING: message => declineMeeting(message),
  JOIN_MEETING: ({ event }) => MeetingJoiner.join(event),
  STOP_MEETING_TRACKING: async () => {
    await MeetingJoiner.stop();
    return { stopped: true };
  },
  TEST_DAILY_SUMMARY: async () => {
    await DailySummary.sendDailySummary();
    return { triggered: true };
  },

  CAPTURE_PERMISSION_CHECK: (message, sender) =>
    RecapController.handlePermissionCheck(message, sender),
  CAPTION_SEGMENTS: message => RecapController.handleSegments(message),
  CAPTURE_STOP_REQUESTED: ({ meetingKey }) => stopCapture(meetingKey),
  DISMISS_CAPTURE: async ({ meetingKey }) => {
    await RecapController.dismissMeeting(meetingKey);
    return { dismissed: true };
  },
  APPROVE_CAPTURE: async ({ meetingKey }) => {
    await RecapController.setMeetingApproval(meetingKey, true);
    await startCapture(meetingKey);
    return { approved: true };
  },
  LIST_PENDING_TRANSCRIPTS: async () => ({
    pending: await RecapController.listPendingTranscripts(),
  }),
  GENERATE_RECAP_NOW: ({ meetingKey }) => RecapController.generateRecap(meetingKey),
  ASSESS_CAPTURABILITY: ({ event }) => RecapController.assessCapturability(event),
  GET_CAPTURE_CONSENT_MODE: async () => {
    const consent = await RecapController.getConsent();
    return {
      mode: consent.mode === 'always' ? 'always' : 'ask',
      approvedCount: Object.keys(consent.approved || {}).length,
    };
  },
  SET_CAPTURE_CONSENT_MODE: async ({ mode }) => {
    await RecapController.setConsentMode(mode);
    return { mode, stopped: await stopDisallowedCaptures() };
  },

  RUN_RETENTION_SWEEP: () => Retention.sweep(),
  PURGE_ALL_MEETING_DATA: async () => {
    const purged = await Retention.purgeAllMeetingData();
    // Standing consent goes too, or a live call would rebuild a transcript
    // within one flush of "delete everything".
    await RecapController.setConsentMode('ask');
    await stopAllCapture();
    return purged;
  },
};

// ==================== listeners (synchronous, top level) ====================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[message?.type];
  // Not ours: the offscreen document answers its own messages.
  if (!handler) return false;
  Promise.resolve(handler(message, sender)).then(sendResponse, error => {
    logger.error(`Error handling ${message.type}`, error);
    sendResponse({ error: error.message });
  });
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
  handleAlarm(alarm).catch(report(`Error handling alarm ${alarm.name}`));
});

chrome.notifications.onClicked.addListener(id => {
  handleNotificationClick(id).catch(report('Error handling notification click'));
});

chrome.notifications.onButtonClicked.addListener((id, buttonIndex) => {
  if (buttonIndex !== 0) return;
  handleNotificationClick(id).catch(report('Error handling notification button'));
});

chrome.notifications.onClosed?.addListener(id => {
  StorageManager.removeEvent(id).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async tabId => {
  if ((await MeetingJoiner.activeTabId()) === tabId) await MeetingJoiner.stop();
  await RecapController.handleTabClosed(tabId).catch(report('Error ending capture'));
});

chrome.tabs.onUpdated.addListener(async (tabId, { url }) => {
  if (!url) return;
  if (isMeetingUrl(url)) {
    // Joined some other way (a chat link, the calendar page). Remember it, so
    // the join check doesn't claim the user is missing.
    const events = await StorageManager.getEvents();
    const match = events.find(e => e.meetingLink && isSameMeeting(url, e.meetingLink));
    if (match) await MeetingMarks.set(match, 'joined');
  } else if ((await MeetingJoiner.activeTabId()) === tabId) {
    await MeetingJoiner.stop();
  }
  await RecapController.handleTabNavigated(tabId, url).catch(report('Error after navigation'));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' && area !== 'local') return;
  const change = changes[STORAGE_KEYS.SETTINGS];
  if (!change) return;
  if (change.oldValue?.captureCaptions === true && change.newValue?.captureCaptions !== true) {
    stopAllCapture().catch(report('Could not stop capture'));
  }
  // Lead times may have changed; re-time what is already scheduled.
  StorageManager.getEvents()
    .then(events => ReminderScheduler.scheduleAll(events))
    .catch(report('Could not reschedule after settings change'));
});

chrome.runtime.onStartup.addListener(() => {
  boot().catch(report('Startup failed'));
});
chrome.runtime.onInstalled.addListener(() => {
  boot().catch(report('Install setup failed'));
});

bootIfNeeded().catch(report('Startup failed'));

export { deliverReminder, handleAlarm, handleNotificationClick, declineMeeting, meetingKeyFor };
