/**
 * Constants used throughout the PingMeet extension
 */

// Message types for communication between components
export const MESSAGE_TYPES = {
  CALENDAR_EVENTS: 'CALENDAR_EVENTS',
  CALENDAR_API_DATA: 'CALENDAR_API_DATA',
  PLAY_SOUND: 'PLAY_SOUND',
  SPEAK_REMINDER: 'SPEAK_REMINDER',
  SNOOZE: 'SNOOZE',
};

// Alarm name prefixes
export const ALARM_NAMES = {
  MEETING_PREFIX: 'meeting_',
  // Fires ~30s before start to validate the join link and active account.
  PREFLIGHT_PREFIX: 'preflight_',
  // Fires shortly after a reminder to check the user actually joined.
  JOINCHECK_PREFIX: 'joincheck_',
  // Backstop: fires after a captured meeting's scheduled end so an abandoned
  // tab still produces a recap. Tab-close is the primary trigger, but a tab the
  // user never closes would otherwise never generate one.
  RECAP_DUE_PREFIX: 'recapdue_',
  // Grace timer armed when a capturing tab navigates away. Cancelled if capture
  // resumes for the same meeting, so using the meeting tab to look something up
  // and coming back does not end capture.
  RECAP_GRACE_PREFIX: 'recapgrace_',
  // Stops the meeting timer shortly after the scheduled end.
  AUTO_STOP: 'AUTO_STOP_MEETING_TRACKING',
};

/**
 * How long to wait after a capturing tab navigates away before deciding the
 * meeting is really over.
 *
 * Navigate-away used to recap immediately. That broke the common "use the
 * meeting tab to look something up, then go back" flow: the partial transcript
 * was recapped and deleted, capture restarted empty, and the second recap
 * replaced the first — leaving only the second half of the call.
 */
export const RECAP_GRACE_MINUTES = 2;

/**
 * Tab URL patterns for meeting surfaces we can capture captions from.
 *
 * Single source of truth — this list was duplicated across
 * broadcastCaptureStart, assessCapturability and the purge path, which is
 * exactly how one copy quietly drifts out of step with the manifest.
 */
export const MEETING_TAB_PATTERNS = [
  'https://meet.google.com/*',
  'https://*.zoom.us/*',
  'https://*.zoom.com/*',
  'https://teams.microsoft.com/*',
  'https://teams.live.com/*',
];

/**
 * How long after a meeting's scheduled end to run the recap backstop. Long
 * enough that a call running over doesn't get cut short mid-conversation.
 */
export const RECAP_BACKSTOP_GRACE_MINUTES = 10;

/**
 * Cap for an ad-hoc meeting with no calendar entry, where there is no scheduled
 * end time to work from.
 */
export const RECAP_BACKSTOP_MAX_HOURS = 3;

/**
 * Periodic-work cadences, in minutes.
 *
 * Previously CALENDAR_API_SYNC and DOM_SYNC_TRIGGER both ran every 2 minutes
 * and CONNECTIVITY_CHECK every minute, which kept the MV3 service worker
 * permanently resident. Google sync is now incremental (see sync-window.js), so
 * a delta every 15 minutes gives the same freshness at ~1/7th the requests.
 *
 * BADGE_TICK stays at 1 minute because the countdown badge is only useful at
 * minute granularity — but it performs no network I/O, only local arithmetic.
 */
export const SYNC = {
  API_SYNC_MINUTES: 15,
  DOM_SYNC_MINUTES: 5,
  TOKEN_CHECK_MINUTES: 20,
  CONNECTIVITY_MINUTES: 5,
  BADGE_TICK_MINUTES: 1,
  // Once a day is the right cadence for retention: the window is measured in
  // days, so sweeping more often is pure overhead.
  RETENTION_SWEEP_MINUTES: 24 * 60,
};

/**
 * How far ahead reminders may be scheduled. Must not exceed
 * CalendarAPI.FETCH_HORIZON_MS, or an event could become reminder-eligible
 * before it is ever fetched.
 */
export const ALARM_HORIZON_HOURS = 36;

/** Join reliability timings. */
export const JOIN_CHECK = {
  // How long before start to run the link/account pre-flight.
  PREFLIGHT_LEAD_SECONDS: 30,
  // How long after the meeting starts to check whether the user got in.
  VERIFY_DELAY_SECONDS: 90,
};

// Storage keys
export const STORAGE_KEYS = {
  EVENTS: 'events',
  SETTINGS: 'settings',
  ALARM_PREFIX: 'alarm_',
};

// Default settings
export const DEFAULT_SETTINGS = {
  reminderMinutes: 2, // Minutes before meeting to alert
  playSound: true, // Play audio alert
  showPopup: true, // Show popup window
  autoOpen: false, // Auto-open meeting link
  soundVolume: 70, // 0-100
  dailySummary: true, // Daily summary at 10 AM
  voiceReminder: false, // Voice/spoken reminder toggle
  aiInsightsEnabled: false, // BETA: AI schedule insights (requires user API key)
  dndUntil: 0, // Epoch ms; suppress non-critical notifications until this time (0 = off)
  respectWorkingHours: false, // When true, suppress loud surfaces outside working hours
  workStartHour: 9, // 0-23, inclusive
  workEndHour: 18, // 0-23, exclusive
  workDays: [1, 2, 3, 4, 5], // 0=Sun, 1=Mon, ... 6=Sat
  smartReminderOffset: false, // When true, override reminderMinutes per meeting:
  //   external (cross-domain attendees) → 5 min
  //   internal multi-attendee            → 2 min
  //   solo / 1-on-1                       → 1 min
  dndSchedule: [], // Array of { days: [0..6], start: "HH:MM", end: "HH:MM" }.
  // When NOW falls in any window, loud surfaces are suppressed.
  // Example: [{ days: [0,6], start: "00:00", end: "23:59" }]
  // would silence weekends entirely.
  vipOrganizers: [], // Array of email addresses or domains. Meetings organized
  // by these get a 5-minute reminder regardless of other
  // settings (overrides smartReminderOffset/DND for popup).

  // ---- Join reliability ----

  // Pre-flight the join link ~30s before start: confirm it resolves and warn if
  // the wrong Google account is active. The classic failure is joining as the
  // wrong profile and being stuck in a "request to join" queue.
  joinPreflight: true,

  // If a reminder fired and no meeting tab opened within JOIN_CHECK
  // .VERIFY_DELAY_SECONDS, re-alert. This closes the loop on the product's
  // actual promise — a reminder you dismissed and then forgot is a missed
  // meeting, and today nothing notices.
  verifyJoin: true,

  // ---- Smart lead time ----

  // Derive the reminder offset from meeting context rather than a flat number:
  // back-to-back meetings need less warning, meetings with a physical location
  // need travel time, and a call where you're presenting needs setup time.
  contextualLeadTime: true,
  // Extra minutes granted when the meeting has a physical (non-URL) location.
  travelBufferMinutes: 5,

  // ---- Meeting recap / action items ----

  // Read the meeting's own live captions to extract action items after the call.
  //
  // Default FALSE and it stays false until the user turns it on. This is the
  // only setting in PingMeet that touches what people actually said, so it is
  // opt-in, and separately requires per-meeting approval unless the user grants
  // standing consent. Requires a BYO API key — see llm-client.js.
  captureCaptions: false,

  // ---- Data retention ----

  // Auto-delete all meeting data older than this many days: recaps, action
  // items, duration history, cached events, stored event payloads, and stale
  // consent grants. 0 means "keep until I delete it myself".
  //
  // Single source of truth — see retention.js. Retention used to be two
  // competing hardcoded numbers (recaps at 14 days, durations at 30) with
  // several stores having no rule at all.
  //
  // Transcripts are NOT governed by this: they are deleted as soon as the recap
  // is generated, with a 6-hour crash-recovery sweep, regardless of this value.
  dataRetentionDays: 30,

  // ---- Idle / lock awareness ----

  // Escalate (louder, repeated) when the screen is locked or the user has been
  // idle — they are least likely to see a passive notification then.
  escalateWhenIdle: true,
  // Seconds of inactivity before chrome.idle reports "idle".
  idleThresholdSeconds: 60,
};

// Meeting link patterns
export const MEETING_LINK_PATTERNS = {
  GOOGLE_MEET: /https?:\/\/meet\.google\.com\/[a-z-]+/i,
  ZOOM: /https?:\/\/([\w-]+\.)?zoom\.(us|com)\/(j|w|wc|s)\/\d+[^\s"<>]*/i, // Extended: j=join, w=webinar, wc=web client, s=share
  TEAMS: /https?:\/\/teams\.microsoft\.com\/l\/(meetup-join|meeting)[^\s"]*/i,
  WEBEX: /https?:\/\/([\w-]+\.)?webex\.com\/(meet|join)\/[^\s"]*/i,
  GOTOMEETING: /https?:\/\/(www\.)?gotomeeting\.com\/join\/\d+/i,
  SLACK: /https?:\/\/([\w-]+\.)?slack\.com\/huddle\/[^\s"]*/i,
  DISCORD: /https?:\/\/discord\.(gg|com)\/[^\s"]*/i,
  SKYPE: /https?:\/\/join\.skype\.com\/[^\s"]*/i,
  BLUEJEANS: /https?:\/\/bluejeans\.com\/\d+/i,
  JITSI: /https?:\/\/meet\.jit\.si\/[^\s"]*/i,
};

// Time constants
export const TIME = {
  ONE_MINUTE_MS: 60 * 1000,
  ONE_HOUR_MS: 60 * 60 * 1000,
  ONE_DAY_MS: 24 * 60 * 60 * 1000,
  SYNC_INTERVAL_SECONDS: 30,
};

// Badge colors
export const BADGE_COLORS = {
  DEFAULT: '#4285F4',
  URGENT: '#FF0000',
  WARNING: '#FF6600',
};

// Notification IDs
export const NOTIFICATION_PREFIX = 'pingmeet_';

// AI Configuration
export const AI_CONFIG = {
  STORAGE_KEY: 'aiApiKey',
  INSIGHTS_CACHE_KEY: 'aiInsightsCache',
  CACHE_DURATION_MS: 30 * 60 * 1000, // 30 minutes
  MAX_MEETINGS_FOR_CONCERN: 6, // Meetings per day threshold
  MIN_FOCUS_BLOCK_HOURS: 2, // Minimum gap to suggest focus block
  DEFAULT_WORK_START_HOUR: 9, // 9 AM
  DEFAULT_WORK_END_HOUR: 18, // 6 PM
};
