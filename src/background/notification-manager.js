/**
 * Notification Manager - Handles all attention-grabbing mechanisms
 * OS notifications, popup windows, sounds, and badge flashing
 */

import { StorageManager } from '../utils/storage.js';
import { logger } from '../utils/logger.js';
import { MESSAGE_TYPES, NOTIFICATION_PREFIX, BADGE_COLORS } from '../utils/constants.js';
import { isSameMeeting } from '../utils/meeting-url.js';
import { MeetingJoiner } from './meeting-joiner.js';

/** How many times to retry an offscreen creation that a close() interrupted. */
const OFFSCREEN_CREATE_RETRIES = 2;

export class NotificationManager {
  /**
   * Trigger all configured attention mechanisms
   * @param {Object} event - Meeting event object
   */
  static async triggerAttention(event) {
    const settings = await StorageManager.getSettings();

    logger.debug(`Triggering attention for "${event.title}"`);

    // Re-alerts we can't be sure about stay a plain notification.
    if (event._quiet) {
      await this.showOSNotification(event);
      return;
    }

    // Auto-snooze: if the user already has a tab open for this meeting's
    // join URL, they're either already in or about to be. Skip the loud
    // surfaces so we don't interrupt with a redundant popup over the meeting.
    const inMeeting = await this.isMeetingTabOpen(event);
    if (inMeeting) {
      logger.debug(`Meeting tab already open for "${event.title}" — auto-snoozing loud surfaces`);
    }

    // Quiet time (manual, scheduled, or outside working hours) silences every
    // loud surface unless the organizer is a VIP. Someone already in the
    // meeting needs no popup over it either.
    const suppressLoud = inMeeting || (!event._vip && this.isQuiet(settings));

    // Idle / lock awareness. A passive OS notification is nearly useless when
    // the screen is locked or the user has walked away — those are exactly the
    // moments a meeting gets missed. Conversely, when the user is actively at
    // the keyboard a quieter nudge is enough.
    //
    // It never overrides quiet time: being idle is exactly what presenting or
    // sleeping looks like, and the user asked for silence.
    const presence = await this.getPresence(settings);
    const escalate =
      settings.escalateWhenIdle !== false && presence.shouldEscalate && !suppressLoud;

    // 1. OS Notification (always — silent visual, respects OS DND if user has it)
    await this.showOSNotification(event, { escalate, presence });

    if (suppressLoud) return;

    // 2. Popup Window (brings Chrome forward!)
    if (settings.showPopup !== false) await this.showReminderWindow(event);

    // 3. Sound
    if (settings.playSound !== false) {
      await this.playSound();
      // A single chime is easy to miss from another room. Repeat once for an
      // escalated alert, but only once — this is a reminder, not an alarm clock.
      if (escalate) {
        await this.sleep(1200);
        await this.playSound();
      }
    }

    // 4. Voice Reminder — the one surface that works when you're not looking at
    //    the screen at all, so it's worth enabling on escalation even if the
    //    user left it off for normal reminders.
    if (settings.voiceReminder || escalate) {
      await this.speakReminder(event, settings);
    }

    // 5. Auto-open meeting (optional)
    if (settings.autoOpen && event.meetingLink) {
      await MeetingJoiner.join(event).catch(error => logger.error('Auto-open failed', error));
    }

    // 6. Flash Badge
    await this.flashBadge(this.minutesUntil(event));
  }

  /** Whole minutes until the start; negative once it has begun. */
  static minutesUntil(event) {
    return Math.round((new Date(event.startTime).getTime() - Date.now()) / 60000);
  }

  /** Has the user asked not to be disturbed right now, by any of the three routes? */
  static isQuiet(settings) {
    return (
      Date.now() < (settings?.dndUntil || 0) ||
      this.isInScheduledDnd(settings) ||
      this.isOutsideWorkingHours(settings)
    );
  }

  /**
   * Determine whether the user is present at the machine.
   *
   * chrome.idle reports 'active' | 'idle' | 'locked'. Both 'idle' and 'locked'
   * mean a passive notification is likely to go unseen, which is precisely when
   * a meeting gets missed — so both warrant escalation.
   *
   * Degrades gracefully: if the idle API is unavailable (older Chrome, missing
   * permission, test environment) we report 'unknown' and do NOT escalate,
   * because escalating on no evidence would just be noise.
   *
   * @param {Object} settings
   * @returns {Promise<{state: string, shouldEscalate: boolean}>}
   */
  static async getPresence(settings) {
    try {
      if (!chrome.idle?.queryState) {
        return { state: 'unknown', shouldEscalate: false };
      }
      const threshold = Number.isFinite(settings?.idleThresholdSeconds)
        ? Math.max(15, settings.idleThresholdSeconds) // chrome.idle requires >= 15
        : 60;

      const state = await new Promise(resolve => {
        chrome.idle.queryState(threshold, resolve);
      });

      return {
        state: state || 'unknown',
        shouldEscalate: state === 'idle' || state === 'locked',
      };
    } catch (error) {
      logger.debug('Could not query idle state', error?.message);
      return { state: 'unknown', shouldEscalate: false };
    }
  }

  /**
   * Show OS notification
   * @param {Object} event - Meeting event object
   * @returns {Promise<string>} Notification ID
   */
  static async showOSNotification(event, opts = {}) {
    const notificationId = `${NOTIFICATION_PREFIX}${event.id}`;
    const minutes = this.minutesUntil(event);

    // A re-alert is a different message from a reminder: the meeting is already
    // running and the user is not in it. Saying "starting in 2 minutes" then
    // would be plainly wrong.
    let title;
    if (event._isRealert) {
      title =
        minutes >= 0
          ? 'Meeting started and you have not joined'
          : `Meeting started ${-minutes}m ago and you have not joined`;
    } else if (minutes < 0) {
      title = `Meeting started ${-minutes}m ago`;
    } else if (minutes === 0) {
      title = 'Meeting starting now';
    } else if (minutes < 60) {
      title = `Meeting starting in ${minutes} minute${minutes === 1 ? '' : 's'}`;
    } else {
      const mins = minutes % 60;
      title = `Meeting starting in ${Math.floor(minutes / 60)}h${mins ? ` ${mins}m` : ''}`;
    }

    // When the screen is locked or the user is away, note it in the body so the
    // notification they eventually see explains why it was so insistent.
    const messageParts = [event.title || 'Untitled Meeting'];
    if (opts.escalate && opts.presence?.state === 'locked') {
      messageParts.push('(alerted loudly because your screen was locked)');
    }
    if (event._quiet) {
      messageParts.push('Already in the desktop app? You can ignore this.');
    }

    const notificationOptions = {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
      title: title,
      message: messageParts.join('\n'),
      priority: 2,
      requireInteraction: true,
    };

    // Add "Join Now" button if meeting link exists
    if (event.meetingLink) {
      notificationOptions.buttons = [{ title: 'Join now' }];
    }

    await chrome.notifications.create(notificationId, notificationOptions);

    logger.debug(`OS notification created for "${event.title}"`);
    return notificationId;
  }

  /**
   * Sanitize event data for JSON serialization
   * Removes complex nested objects that might cause circular references
   */
  static sanitizeEventData(event) {
    return {
      id: event.id,
      title: event.title,
      startTime: event.startTime,
      endTime: event.endTime,
      location: event.location,
      description: event.description,
      meetingLink: event.meetingLink,
      htmlLink: event.htmlLink,
      source: event.source,
      organizer:
        typeof event.organizer === 'string'
          ? { name: event.organizerName || event.organizer, email: event.organizer }
          : event.organizer
            ? { name: event.organizer.name, email: event.organizer.email }
            : null,
      attendees: (event.attendees || []).map(a => ({
        name: a.name,
        email: a.email,
        responseStatus: a.responseStatus,
        self: a.self,
      })),
      dialIn: event.dialIn,
      phoneNumbers: event.phoneNumbers,
      conferenceId: event.conferenceId,
      passcode: event.passcode,
      pin: event.pin,
      calendarId: event.calendarId,
    };
  }

  /**
   * Show reminder popup window (key mechanism for bringing Chrome forward)
   * @param {Object} event - Meeting event object
   */
  static async showReminderWindow(event) {
    // Sanitize event data to avoid JSON serialization issues
    const sanitizedEvent = this.sanitizeEventData(event);
    const eventData = encodeURIComponent(JSON.stringify(sanitizedEvent));

    try {
      // Get all displays to determine optimal positioning
      const windowConfig = await this.calculateOptimalWindowPosition();

      await chrome.windows.create({
        url: chrome.runtime.getURL(`src/reminder/reminder.html?event=${eventData}`),
        type: 'popup',
        width: 480,
        height: 660,
        focused: true,
        top: windowConfig.top,
        left: windowConfig.left,
      });

      logger.debug(`Reminder window opened for "${event.title}"`);
    } catch (error) {
      logger.error('Error creating reminder window', error);
    }
  }

  /**
   * Calculate optimal window position based on available displays
   * @returns {Promise<{top: number, left: number}>}
   */
  static async calculateOptimalWindowPosition() {
    try {
      // Get the current focused window
      const currentWindow = await chrome.windows.getCurrent();

      if (currentWindow && currentWindow.top !== undefined && currentWindow.left !== undefined) {
        // Position relative to current window (centered)
        const windowWidth = 400;
        const windowHeight = 280;

        const left = currentWindow.left + Math.floor((currentWindow.width - windowWidth) / 2);
        const top = currentWindow.top + Math.floor((currentWindow.height - windowHeight) / 3);

        return {
          top: Math.max(50, top), // Ensure minimum distance from top
          left: Math.max(50, left), // Ensure minimum distance from left
        };
      }
    } catch (error) {
      logger.warn('Could not determine optimal window position', error);
    }

    // Fallback to safe default position
    return { top: 100, left: 100 };
  }

  /**
   * Play sound alert via offscreen document
   */
  static async playSound() {
    try {
      await this.sendToOffscreen({ type: MESSAGE_TYPES.PLAY_SOUND });
      logger.debug('Sound alert triggered');
    } catch (error) {
      logger.error('Error playing sound', error);
    }
  }

  /**
   * Deliver a message to the offscreen document, creating it first and
   * recreating it once if it turns out to be dead.
   * @param {Object} message
   */
  static async sendToOffscreen(message) {
    await this.ensureOffscreenDocument();

    // Give a freshly created document a moment to attach its message listener.
    await this.sleep(100);

    try {
      await chrome.runtime.sendMessage(message);
    } catch (msgError) {
      logger.warn('Failed to send message to offscreen document:', msgError.message);

      // The document is unreachable — replace it and try once more.
      await this.recreateOffscreenDocument();
      await this.sleep(150);
      await chrome.runtime.sendMessage(message);
      logger.debug('Offscreen message delivered on retry');
    }
  }

  /**
   * Serialises every offscreen create/close call.
   *
   * A single reminder fires playSound() and speakReminder() at the same time,
   * and each of them can fall back to recreateOffscreenDocument(). Chrome allows
   * exactly one offscreen document, so an unsynchronised close() landing while
   * another create() is still in flight aborts that creation with
   * "Offscreen document closed before fully loading". Funnelling all offscreen
   * lifecycle work through one queue removes the race entirely.
   */
  static offscreenQueue = Promise.resolve();

  /**
   * Run a task with exclusive access to the offscreen document lifecycle.
   * @param {() => Promise<any>} task
   * @returns {Promise<any>}
   */
  static withOffscreenLock(task) {
    const run = this.offscreenQueue.then(task, task);
    // Keep the queue alive even if this task rejects; the caller still sees it.
    this.offscreenQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Is an offscreen document currently live?
   * @returns {Promise<boolean|null>} null when Chrome can't tell us (pre-116)
   */
  static async offscreenDocumentExists() {
    if (!chrome.runtime.getContexts) return null;
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL('src/offscreen/offscreen.html')],
      });
      return contexts.length > 0;
    } catch (e) {
      return null;
    }
  }

  /**
   * Create the offscreen document, tolerating the two benign lifecycle races.
   *
   * - "single offscreen document": someone else won the create — nothing to do.
   * - "closed before fully loading": a close() clipped this creation. The
   *   document is gone rather than half-built, so retry rather than surfacing
   *   an error the user can do nothing about.
   */
  static async createOffscreenDocument(attempt = 0) {
    try {
      await chrome.offscreen.createDocument({
        url: 'src/offscreen/offscreen.html',
        reasons: ['AUDIO_PLAYBACK'],
        justification: 'Play meeting reminder sound',
      });
      logger.debug('Created offscreen document');
    } catch (error) {
      const message = error?.message || '';

      if (message.includes('single offscreen document')) {
        return; // Already there — that's the state we wanted.
      }

      if (message.includes('closed before fully loading') && attempt < OFFSCREEN_CREATE_RETRIES) {
        logger.debug(`Offscreen creation was interrupted, retrying (${attempt + 1})`);
        await this.sleep(100 * (attempt + 1));

        // Another caller may have finished a successful create in the meantime.
        if ((await this.offscreenDocumentExists()) === true) return;

        return this.createOffscreenDocument(attempt + 1);
      }

      throw error;
    }
  }

  /**
   * Ensure offscreen document exists (create if needed)
   */
  static async ensureOffscreenDocument() {
    return this.withOffscreenLock(async () => {
      if ((await this.offscreenDocumentExists()) === true) return;
      await this.createOffscreenDocument();
    });
  }

  /**
   * Recreate offscreen document (close and create new)
   * Used when the existing document is unresponsive
   */
  static async recreateOffscreenDocument() {
    return this.withOffscreenLock(async () => {
      try {
        await chrome.offscreen.closeDocument();
        logger.debug('Closed existing offscreen document');
      } catch (error) {
        // Ignore error if no document exists
        logger.debug('No offscreen document to close');
      }

      try {
        await this.createOffscreenDocument();
      } catch (error) {
        logger.error('Error creating offscreen document:', error);
        throw error;
      }
    });
  }

  /**
   * Flash the extension badge for attention
   * @param {number} reminderMinutes - Minutes until meeting
   */
  static async flashBadge(reminderMinutes = 2) {
    const colors = [
      BADGE_COLORS.URGENT,
      BADGE_COLORS.WARNING,
      BADGE_COLORS.URGENT,
      BADGE_COLORS.WARNING,
      BADGE_COLORS.URGENT,
    ];

    try {
      for (let i = 0; i < colors.length; i++) {
        await chrome.action.setBadgeText({ text: '!' });
        await chrome.action.setBadgeBackgroundColor({ color: colors[i] });
        await this.sleep(300);
      }

      // Keep the urgent badge with actual reminder time
      await chrome.action.setBadgeText({
        text: reminderMinutes > 0 ? `${reminderMinutes}m` : 'now',
      });
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.URGENT });

      logger.debug('Badge flashed');
    } catch (error) {
      logger.error('Error flashing badge', error);
    }
  }

  /**
   * Speak meeting reminder via Web Speech API
   * @param {Object} event - Meeting event object
   * @param {Object} _settings - User settings (reserved; not currently used)
   */
  static async speakReminder(event, _settings) {
    try {
      const minutes = this.minutesUntil(event);
      const when =
        minutes > 0
          ? `starts in ${minutes} minute${minutes === 1 ? '' : 's'}`
          : minutes === 0
            ? 'is starting now'
            : 'has already started';
      const speechText = `Meeting reminder: ${event.title} ${when}.`;

      await this.sendToOffscreen({
        type: MESSAGE_TYPES.SPEAK_REMINDER,
        text: speechText,
      });
      logger.debug('Voice reminder triggered');
    } catch (error) {
      logger.error('Error speaking reminder', error);
    }
  }

  /**
   * Sleep utility
   * @param {number} ms - Milliseconds to sleep
   * @returns {Promise}
   */
  static sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Is NOW inside any of the user's recurring DND windows?
   * Each window: { days: [0..6], start: "HH:MM", end: "HH:MM" }.
   * Windows where end <= start are interpreted as crossing midnight
   * (e.g. start "22:00" end "07:00" ⇒ active 22:00 today through 07:00 tomorrow).
   */
  static isInScheduledDnd(settings) {
    const windows = Array.isArray(settings?.dndSchedule) ? settings.dndSchedule : [];
    if (windows.length === 0) return false;

    const now = new Date();
    const day = now.getDay();
    const minutes = now.getHours() * 60 + now.getMinutes();

    const parse = hhmm => {
      const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
      if (!m) return null;
      return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    };

    for (const w of windows) {
      const days = Array.isArray(w.days) ? w.days : [];
      const start = parse(w.start);
      const end = parse(w.end);
      if (start === null || end === null) continue;

      if (end > start) {
        if (days.includes(day) && minutes >= start && minutes < end) return true;
      } else {
        // Crosses midnight: active if (today is in days AND minutes >= start)
        // OR (yesterday is in days AND minutes < end)
        const yesterday = (day + 6) % 7;
        if (days.includes(day) && minutes >= start) return true;
        if (days.includes(yesterday) && minutes < end) return true;
      }
    }
    return false;
  }

  /** False when the feature is off, which is the default. */
  static isOutsideWorkingHours(settings) {
    if (!settings?.respectWorkingHours) return false;
    const now = new Date();
    const day = now.getDay();
    const hour = now.getHours();
    const workDays = Array.isArray(settings.workDays) ? settings.workDays : [1, 2, 3, 4, 5];
    const start = Number.isFinite(settings.workStartHour) ? settings.workStartHour : 9;
    const end = Number.isFinite(settings.workEndHour) ? settings.workEndHour : 18;
    if (!workDays.includes(day)) return true;
    if (hour < start || hour >= end) return true;
    return false;
  }

  /** Is a tab already on this meeting? Survives the provider's own redirects. */
  static async isMeetingTabOpen(event) {
    if (!event?.meetingLink) return false;
    try {
      const tabs = await chrome.tabs.query({});
      return tabs.some(t => t.url && isSameMeeting(t.url, event.meetingLink));
    } catch (error) {
      logger.warn('isMeetingTabOpen failed', error?.message);
      return false;
    }
  }
}
