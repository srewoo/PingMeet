/**
 * Background Service Worker - Main orchestration for PingMeet
 * Handles event scheduling, alarms, and notification triggering
 */

import { StorageManager } from '../utils/storage.js';
import {
  MESSAGE_TYPES,
  ALARM_NAMES,
  TIME,
  BADGE_COLORS,
  SYNC,
  ALARM_HORIZON_HOURS,
  JOIN_CHECK,
  MEETING_TAB_PATTERNS,
  STORAGE_KEYS,
} from '../utils/constants.js';
import { JoinGuard } from './join-guard.js';
import { RecapController } from './recap-controller.js';
import { TranscriptStore } from '../utils/transcript-store.js';
import { Retention } from '../utils/retention.js';
import { NotificationManager } from './notification-manager.js';
import { ConflictDetector } from '../utils/conflict-detector.js';
import { DailySummary } from './daily-summary.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { logger } from '../utils/logger.js';
import { DurationTracker } from '../utils/duration-tracker.js';

class PingMeetService {
  constructor() {
    // Note: Avoid storing critical state in memory as service worker can be terminated
    // Use chrome.storage or chrome.alarms API for persistence
    this.activeMeetingTabId = null;
    this.isSyncing = false; // Mutex flag for sync operations (acceptable to lose on restart)
  }

  /**
   * Initialize the service worker
   */
  async init() {
    logger.debug('Service worker initialized');

    // Listen for messages from content script
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      this.handleMessage(message, _sender)
        .then(result => sendResponse(result))
        .catch(error => {
          logger.error('Error handling message', error);
          sendResponse({ error: error.message });
        });
      return true; // Keep channel open for async response
    });

    // Notice when the user switches caption capture OFF and stop any call that
    // is being read right now. Watching storage rather than adding a message
    // from the popup covers every path that can change the setting, including a
    // sync from another device.
    chrome.storage.onChanged.addListener((changes, area) => {
      // Settings normally live in `sync`; `local` is StorageManager's fallback.
      if (area !== 'sync' && area !== 'local') return;
      const change = changes[STORAGE_KEYS.SETTINGS];
      if (!change) return;
      const wasOn = change.oldValue?.captureCaptions === true;
      const isOn = change.newValue?.captureCaptions === true;
      if (wasOn && !isOn) {
        this.broadcastCaptureStop().catch(error =>
          logger.warn('Could not stop capture after setting was disabled', error?.message)
        );
      }
    });

    // Listen for alarms
    chrome.alarms.onAlarm.addListener(alarm => {
      this.handleAlarm(alarm).catch(error => {
        logger.error('Error handling alarm', error);
      });
    });

    // Listen for notification clicks
    chrome.notifications.onClicked.addListener(notificationId => {
      this.handleNotificationClick(notificationId).catch(error => {
        logger.error('Error handling notification click', error);
      });
    });

    // Listen for notification button clicks
    chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
      this.handleNotificationButtonClick(notificationId, buttonIndex).catch(error => {
        logger.error('Error handling notification button', error);
      });
    });

    // Load any previously stored events and reschedule
    await this.loadStoredEvents();

    // Initialize daily summary
    await DailySummary.init();

    // ---- Periodic work ----
    //
    // These intervals used to be 2/2/15/1 minutes, which meant the service
    // worker never slept — it defeated MV3's event-driven model entirely and
    // burned battery, while re-fetching whole day windows to detect changes
    // Google now hands us as a delta (see sync-window.js).
    //
    // Sync is now incremental, so it can be much less frequent without losing
    // freshness. The 1-minute tick that remains is purely local arithmetic
    // (badge countdown) with no network I/O.
    chrome.alarms.create('CALENDAR_API_SYNC', { periodInMinutes: SYNC.API_SYNC_MINUTES });
    chrome.alarms.create('DOM_SYNC_TRIGGER', { periodInMinutes: SYNC.DOM_SYNC_MINUTES });
    chrome.alarms.create('TOKEN_HEALTH_CHECK', { periodInMinutes: SYNC.TOKEN_CHECK_MINUTES });
    chrome.alarms.create('CONNECTIVITY_CHECK', { periodInMinutes: SYNC.CONNECTIVITY_MINUTES });
    chrome.alarms.create('BADGE_TICK', { periodInMinutes: SYNC.BADGE_TICK_MINUTES });

    // Daily auto-delete of meeting data past the retention window. Also run once
    // now: a user who leaves Chrome closed for a week must not come back to data
    // that outlived its window waiting for a periodic alarm to tick.
    chrome.alarms.create('DATA_RETENTION_SWEEP', {
      periodInMinutes: SYNC.RETENTION_SWEEP_MINUTES,
    });
    await Retention.sweep().catch(error => logger.error('Retention sweep failed', error));

    // Recover any transcript no open tab is still feeding, BEFORE the retention
    // sweep below can delete it. Closes the browser-quit/crash gap where
    // tabs.onRemoved never fired and the action items were silently discarded.
    await RecapController.recoverOrphanedTranscripts().catch(error =>
      logger.error('Orphan transcript recovery failed', error)
    );

    // Proactively refresh tokens on service worker startup (handles wake from sleep)
    await this.proactiveTokenRefresh();

    // Initial API sync if connected (with deduplication after)
    await this.syncFromCalendarAPI();

    // Deduplicate after initial sync to handle any race condition
    await this.deduplicateStoredEvents();

    // Listen for tab events to track meeting duration
    this.setupMeetingTabTracking();

    // Restore any active meeting tracking from before service worker restart
    await this.restoreActiveTabTracking();
  }

  /**
   * Check network connectivity and handle reconnection
   * Called by CONNECTIVITY_CHECK alarm every minute
   */
  async checkAndHandleConnectivity() {
    try {
      // Get stored connectivity state
      const result = await chrome.storage.local.get('lastConnectivityState');
      const wasOnline = result.lastConnectivityState !== false; // Default to true if not set

      // Check current connectivity
      const isOnline = await this.checkConnectivity();

      // Store current state
      await chrome.storage.local.set({ lastConnectivityState: isOnline });

      // If we just came back online after being offline
      if (isOnline && !wasOnline) {
        logger.debug('Network connectivity restored, refreshing tokens...');
        await this.proactiveTokenRefresh();
        await this.syncFromCalendarAPI();
      }
    } catch (error) {
      logger.error('Error checking connectivity', error);
      await chrome.storage.local.set({ lastConnectivityState: false });
    }
  }

  /**
   * Check if we have network connectivity
   * @returns {Promise<boolean>} True if online
   */
  async checkConnectivity() {
    try {
      // Use a lightweight endpoint to check connectivity
      await fetch('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1', {
        method: 'HEAD',
        mode: 'no-cors',
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Set up tab tracking for meeting duration
   */
  setupMeetingTabTracking() {
    // Track when tabs are closed
    chrome.tabs.onRemoved.addListener(async tabId => {
      if (this.activeMeetingTabId === tabId) {
        logger.debug('Meeting tab closed, stopping duration tracking');
        await DurationTracker.stopTracking();
        this.activeMeetingTabId = null;
      }

      // A closing tab is our most reliable "the call ended" signal, and the one
      // that triggers recap generation. Checked for every tab (not just
      // activeMeetingTabId) because the session map is keyed independently and
      // survives service-worker restarts.
      await RecapController.handleTabClosed(tabId).catch(error =>
        logger.error('Error handling capture tab close', error)
      );
    });

    // Track when user navigates away from meeting
    chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, _tab) => {
      if (this.activeMeetingTabId === tabId && changeInfo.url) {
        // Check if navigated away from meeting platform
        const isMeetingUrl = this.isMeetingUrl(changeInfo.url);
        if (!isMeetingUrl) {
          logger.debug('Navigated away from meeting, stopping duration tracking');
          await DurationTracker.stopTracking();
          this.activeMeetingTabId = null;
        }
      }

      // Navigating a capturing tab elsewhere ends the meeting for our purposes.
      // Previously only tab-CLOSE triggered a recap, so reusing the meeting tab
      // (very common) left the transcript buffered with nothing consuming it.
      if (changeInfo.url) {
        await RecapController.handleTabNavigated(tabId, changeInfo.url).catch(error =>
          logger.error('Error handling capture tab navigation', error)
        );
      }
    });
  }

  /**
   * Check if URL is a meeting platform
   */
  isMeetingUrl(url) {
    if (!url) return false;
    const meetingPatterns = [
      'meet.google.com',
      'zoom.us',
      'teams.microsoft.com',
      'webex.com',
      'gotomeeting.com',
      'bluejeans.com',
    ];
    return meetingPatterns.some(pattern => url.includes(pattern));
  }

  /**
   * Track meeting tab when user joins
   */
  async setActiveMeetingTab(tabId) {
    this.activeMeetingTabId = tabId;
    // Also store in storage in case service worker restarts
    await chrome.storage.local.set({ activeMeetingTabId: tabId });
    logger.debug('Now tracking meeting tab:', tabId);

    // Set up auto-stop based on scheduled meeting end time
    const activeTracking = await DurationTracker.getActiveTracking();
    if (activeTracking?.event?.endTime) {
      const endTime = new Date(activeTracking.event.endTime);
      const now = new Date();
      const msUntilEnd = endTime - now;

      if (msUntilEnd > 0) {
        // Create alarm to auto-stop tracking at meeting end time + 5 min buffer
        chrome.alarms.create('AUTO_STOP_MEETING_TRACKING', {
          when: endTime.getTime() + 5 * 60 * 1000,
        });
        logger.debug('Auto-stop alarm set for', new Date(endTime.getTime() + 5 * 60 * 1000));
      }
    }
  }

  /**
   * Restore active meeting tab tracking on service worker restart
   */
  async restoreActiveTabTracking() {
    const result = await chrome.storage.local.get('activeMeetingTabId');
    if (result.activeMeetingTabId) {
      // Check if tab still exists
      try {
        const tab = await chrome.tabs.get(result.activeMeetingTabId);
        if (tab && this.isMeetingUrl(tab.url)) {
          this.activeMeetingTabId = result.activeMeetingTabId;
          logger.debug('Restored active meeting tab tracking:', this.activeMeetingTabId);
        } else {
          // Tab no longer on meeting site, stop tracking
          await DurationTracker.stopTracking();
          await chrome.storage.local.remove('activeMeetingTabId');
        }
      } catch (e) {
        // Tab no longer exists, stop tracking
        await DurationTracker.stopTracking();
        await chrome.storage.local.remove('activeMeetingTabId');
      }
    }
  }

  /**
   * Sync events from Calendar API (if connected)
   */
  async syncFromCalendarAPI() {
    try {
      const status = await CalendarAPI.getConnectionStatus();
      let allEvents = [];

      if (status.google) {
        logger.debug('Syncing from Google Calendar API...');
        const result = await CalendarAPI.fetchGoogleEvents();

        if (result.success && result.events.length > 0) {
          logger.debug(`Received ${result.events.length} events from Google API`);
          allEvents = allEvents.concat(result.events);
        } else if (!result.success) {
          logger.warn('Google API sync failed:', result.error);
        }
      }

      if (status.outlook) {
        logger.debug('Syncing from Outlook Calendar API...');
        const result = await CalendarAPI.fetchOutlookEvents();

        if (result.success && result.events.length > 0) {
          logger.debug(`Received ${result.events.length} events from Outlook API`);
          allEvents = allEvents.concat(result.events);
        } else if (!result.success) {
          logger.warn('Outlook API sync failed:', result.error);
        }
      }

      if (allEvents.length > 0) {
        await this.handleNewEvents(allEvents);
        await CalendarAPI.updateLastSync();
      }
    } catch (error) {
      logger.error('Error syncing from Calendar API', error);
    }
  }

  /**
   * Trigger DOM sync — but only for providers WITHOUT an active OAuth connection.
   *
   * Why: previously API sync and DOM sync ran in parallel every 2 minutes. When
   * a user has OAuth connected, the API is the source of truth and DOM scraping
   * just produces duplicates and dedup churn. DOM is now strictly a fallback for
   * providers the user hasn't authenticated.
   */
  async triggerDOMSync() {
    try {
      const status = await CalendarAPI.getConnectionStatus();

      const tabQueries = [];
      if (!status.google) {
        tabQueries.push(chrome.tabs.query({ url: 'https://calendar.google.com/*' }));
      }
      if (!status.outlook) {
        tabQueries.push(
          chrome.tabs.query({
            url: ['https://outlook.office.com/*', 'https://outlook.live.com/*'],
          })
        );
      }

      if (tabQueries.length === 0) {
        // Both providers connected via API — DOM sync not needed.
        return;
      }

      const tabGroups = await Promise.all(tabQueries);
      const allCalendarTabs = tabGroups.flat();

      if (allCalendarTabs.length === 0) {
        return;
      }

      for (const tab of allCalendarTabs) {
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'TRIGGER_DOM_SYNC' });
        } catch {
          // Tab might not have content script loaded yet — ignore.
        }
      }
    } catch (error) {
      logger.error('Error triggering DOM sync', error);
    }
  }

  /**
   * Handle messages from content script or other components
   */
  async handleMessage(message, _sender) {
    switch (message.type) {
      case MESSAGE_TYPES.CALENDAR_EVENTS:
        await this.handleNewEvents(message.events);
        return { received: true, count: message.events.length };

      case MESSAGE_TYPES.SNOOZE:
        await this.handleSnooze(message.event, message.minutes);
        return { snoozed: true };

      case 'DECLINE_MEETING':
        await this.handleDecline(message.eventId);
        return { declined: true };

      case 'MEETING_TAB_OPENED':
        this.setActiveMeetingTab(message.tabId);
        return { tracking: true };

      case 'STOP_MEETING_TRACKING':
        await DurationTracker.stopTracking();
        this.activeMeetingTabId = null;
        return { stopped: true };

      case 'TEST_DAILY_SUMMARY':
        // Manual trigger for testing daily summary popup
        logger.debug('Manual daily summary trigger received');
        await DailySummary.sendDailySummary();
        return { triggered: true };

      case 'TRIGGER_DOM_SYNC':
        await this.triggerDOMSync();
        await this.syncFromCalendarAPI();
        return { triggered: true };

      case 'SNOOZE_ALL':
        return { snoozed: await this.handleSnoozeAll(message.minutes || 15) };

      // ---- Caption capture / recap ----
      // The content script asks permission before observing anything; capture
      // never starts on inference.
      case 'CAPTURE_PERMISSION_CHECK':
        return await RecapController.handlePermissionCheck(message, _sender);

      case 'CAPTION_SEGMENTS':
        return await RecapController.handleSegments(message);

      case 'CAPTURE_STOP_REQUESTED':
        // User hit Stop on the in-page pill. Revoke this meeting's approval so
        // it does not silently resume, then recap what we already have.
        await RecapController.setMeetingApproval(message.meetingKey, false);
        if (_sender?.tab?.id) await RecapController.untrackSession(_sender.tab.id);
        return { stopped: true, recap: await RecapController.generateRecap(message.meetingKey) };

      case 'DISMISS_CAPTURE':
        await RecapController.dismissMeeting(message.meetingKey);
        return { dismissed: true };

      case 'APPROVE_CAPTURE':
        await RecapController.setMeetingApproval(message.meetingKey, true);
        await this.broadcastCaptureStart(message.meetingKey);
        return { approved: true };

      case 'LIST_PENDING_TRANSCRIPTS':
        return { pending: await RecapController.listPendingTranscripts() };

      case 'GENERATE_RECAP_NOW':
        return await RecapController.generateRecap(message.meetingKey);

      case 'ASSESS_CAPTURABILITY':
        return await RecapController.assessCapturability(message.event);

      case 'RUN_RETENTION_SWEEP':
        return await Retention.sweep();

      case 'PURGE_ALL_MEETING_DATA': {
        const purged = await Retention.purgeAllMeetingData();
        // Standing consent ("capture every meeting") is itself a decision about
        // meeting data, so a full purge must revoke it. Leaving it set meant
        // "delete everything" was immediately followed by a live call rebuilding
        // a transcript within one flush interval.
        await RecapController.setConsentMode('ask');
        // And tell any call that is running right now to stop reading captions —
        // otherwise the deletion is undone before the user closes the popup.
        await this.broadcastCaptureStop();
        return purged;
      }

      case 'GET_CAPTURE_CONSENT_MODE': {
        const consent = await RecapController.getConsent();
        return {
          mode: consent.mode === 'always' ? 'always' : 'ask',
          approvedCount: Object.keys(consent.approved || {}).length,
        };
      }

      case 'SET_CAPTURE_CONSENT_MODE': {
        await RecapController.setConsentMode(message.mode);
        // Withdrawing the blanket grant has to stop the calls that were relying
        // on it. Without this, every caption batch is silently dropped while the
        // in-page pill still says "reading captions" — the indicator would be
        // lying at the exact moment the user just asked for less capture.
        const stopped = await this.stopDisallowedCaptures();
        return { mode: message.mode, stopped };
      }

      default:
        return { error: 'Unknown message type' };
    }
  }

  /**
   * Handle meeting decline
   */
  async handleDecline(eventId) {
    try {
      // Cancel any pending alarms for this meeting
      await chrome.alarms.clear(`${ALARM_NAMES.MEETING_PREFIX}${eventId}`);

      // Remove from storage
      await StorageManager.removeEvent(eventId);

      logger.debug(`Declined and removed meeting ${eventId}`);
    } catch (error) {
      logger.error('Error handling decline', error);
    }
  }

  /**
   * Handle new events from calendar
   */
  async handleNewEvents(events) {
    if (!events || events.length === 0) {
      logger.debug('No events received');
      return;
    }

    // Get old events before processing new ones (for cleanup comparison)
    const oldEvents = await StorageManager.getEvents();

    // Check which APIs are connected - if connected, prefer API over DOM
    const apiStatus = await CalendarAPI.getConnectionStatus();

    // Filter out DOM events when API is connected for that calendar
    // This prevents duplicate reminders from both sources
    const filteredEvents = events.filter(event => {
      const source = event.source || '';

      // If Google API is connected, skip Google DOM events
      if (apiStatus.google && source === 'google-dom') {
        logger.debug(`Skipping DOM event (API connected): ${event.title}`);
        return false;
      }

      // If Outlook API is connected, skip Outlook DOM events
      if (apiStatus.outlook && source === 'outlook-dom') {
        logger.debug(`Skipping DOM event (API connected): ${event.title}`);
        return false;
      }

      return true;
    });

    // Keep events inside the alarm horizon that have not yet ended.
    //
    // Using end time (not start time) means an in-progress meeting stays in the
    // list until it's actually over — e.g. a 10:00–10:30 meeting remains visible
    // until 10:30 rather than vanishing at 10:00.
    //
    // The horizon is 36h rather than 24h so that late-night and early-morning
    // meetings are reminder-eligible from any time of day. With a 24h horizon
    // and the old midnight-clamped fetch, a 00:15 meeting could not get a
    // reminder at 23:58 the night before.
    const now = new Date();
    const upcoming = filteredEvents.filter(event => {
      if (!event.startTime) return false;
      const startTime = new Date(event.startTime);
      // Fall back to a 60-min assumed duration when an event has no end time.
      const endTime = event.endTime
        ? new Date(event.endTime)
        : new Date(startTime.getTime() + 60 * TIME.ONE_MINUTE_MS);
      const hoursUntilStart = (startTime - now) / TIME.ONE_HOUR_MS;
      return endTime > now && hoursUntilStart <= ALARM_HORIZON_HOURS;
    });

    // Drop meetings the user declined or that were cancelled — from EVERY
    // source, not just the Google API path.
    //
    // Previously only scheduleReminder checked this, and only in Google's
    // shape (`attendees.find(a => a.self)`). So a declined meeting still
    // appeared in the popup list and counted toward the badge, and DOM-scraped
    // or Outlook events were never checked at all. Alarming — or even just
    // showing a countdown — for a meeting you declined trains people to ignore
    // the extension, which undermines every other feature here.
    const attending = upcoming.filter(event => {
      if (this.isDeclinedOrCancelled(event)) {
        logger.debug(`Filtering out declined/cancelled event: ${event.title || 'Untitled'}`);
        return false;
      }
      return true;
    });

    logger.debug(
      `Processing ${attending.length} upcoming events (API status: Google=${apiStatus.google}, Outlook=${apiStatus.outlook})`
    );

    // Deduplicate events from different sources (same event in Google and Outlook)
    const uniqueEvents = this.deduplicateEvents(attending);

    logger.debug(`${uniqueEvents.length} unique events after deduplication`);

    // Detect conflicts
    const conflicts = ConflictDetector.detectConflicts(uniqueEvents);
    if (conflicts.length > 0) {
      logger.warn(`${conflicts.length} scheduling conflicts detected`);

      // Add conflict info to events
      for (const event of uniqueEvents) {
        const eventConflicts = ConflictDetector.getConflictingEvents(event, uniqueEvents);
        if (eventConflicts.length > 0) {
          event.hasConflict = true;
          event.conflictCount = eventConflicts.length;
        }
      }
    }

    // Clean up alarms for removed events (before storing new events)
    await this.cleanupRemovedEventAlarms(oldEvents, uniqueEvents);

    // Store events (with conflict info)
    await StorageManager.saveEvents(uniqueEvents);

    // Schedule alarms for each event. Pass the full set so contextual lead
    // time can spot back-to-back meetings without re-reading storage per event.
    for (const event of uniqueEvents) {
      await this.scheduleReminder(event, uniqueEvents);
    }

    // Update badge with count (show warning color if conflicts)
    await this.updateBadge(uniqueEvents.length, conflicts.length > 0);
  }

  /**
   * Tell any open meeting tab that capture has just been approved, so it can
   * start without the user having to reload the call.
   *
   * @param {string} meetingKey
   */
  async broadcastCaptureStart(meetingKey) {
    try {
      const tabs = await chrome.tabs.query({ url: MEETING_TAB_PATTERNS });
      for (const tab of tabs) {
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_START', meetingKey });
          await RecapController.trackSession(meetingKey, tab.id, { url: tab.url });
        } catch {
          // No content script in that tab yet — it will ask on next load.
        }
      }
    } catch (error) {
      logger.warn('Could not broadcast capture start', error?.message);
    }
  }

  /**
   * Tell every open meeting tab to stop reading captions immediately.
   *
   * The in-page pill is the whole privacy contract for this feature: while it
   * says "reading captions", it must be true, and when the user revokes consent
   * it must stop saying it. handleSegments already drops batches once consent is
   * gone, so no data was being kept — but the reader kept observing the DOM and
   * kept claiming it was capturing, which is the part that matters to trust.
   */
  async broadcastCaptureStop() {
    try {
      const tabs = await chrome.tabs.query({ url: MEETING_TAB_PATTERNS });
      for (const tab of tabs) {
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_STOP' });
          await RecapController.untrackSession(tab.id);
        } catch {
          // No content script in that tab — nothing to stop.
        }
      }
    } catch (error) {
      logger.warn('Could not broadcast capture stop', error?.message);
    }
  }

  /**
   * Stop only the captures that are no longer permitted, leaving individually
   * approved meetings alone.
   *
   * @returns {Promise<number>} how many sessions were stopped
   */
  async stopDisallowedCaptures() {
    let stopped = 0;
    try {
      const disallowed = await RecapController.findDisallowedSessions();
      for (const { tabId, meetingKey, reason } of disallowed) {
        try {
          await chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_STOP' });
        } catch {
          // Tab gone or no content script — untracking below is still correct.
        }
        await RecapController.untrackSession(tabId);
        stopped += 1;
        logger.debug(`Stopped capture for ${meetingKey} (${reason})`);
      }
    } catch (error) {
      logger.warn('Could not stop disallowed captures', error?.message);
    }
    return stopped;
  }

  /**
   * Is this an event the user has declined, or that has been cancelled?
   *
   * Every calendar source expresses this differently, and until now only
   * Google's shape was checked:
   *   - Google API:  attendees[self].responseStatus === 'declined'
   *   - Outlook API: event.responseStatus.response, hoisted to myResponseStatus
   *   - Either API:  status === 'cancelled' / isCancelled
   *   - DOM readers: whatever the scraper managed to capture, if anything
   *
   * Checking all of them in one place means adding a new source can't
   * accidentally reintroduce reminders for meetings the user said no to.
   *
   * @param {Object} event
   * @returns {boolean}
   */
  isDeclinedOrCancelled(event) {
    if (!event) return true;

    // Cancelled, in either provider's vocabulary.
    if (event.status === 'cancelled' || event.isCancelled === true) return true;

    // Outlook: the user's own response, hoisted by parseOutlookEvents.
    if (event.myResponseStatus === 'declined') return true;

    // Google: the attendee entry flagged as the current user.
    const selfAttendee = (event.attendees || []).find(a => a.self);
    if (selfAttendee?.responseStatus === 'declined') return true;

    // DOM scrapers may set an explicit flag; honour it if present.
    if (event.declined === true) return true;

    return false;
  }

  /**
   * Schedule a reminder alarm for an event
   */
  /**
   * @param {Object} event the event to schedule
   * @param {Array<Object>} [siblings] the full event set, for adjacency checks.
   *        Passed in by callers that already hold the list — scheduleReminder is
   *        called in a loop, so reading storage per-event would be an N+1.
   */
  async scheduleReminder(event, siblings = null) {
    if (!event.startTime) {
      logger.warn('Event has no start time', event);
      return;
    }

    // Defence in depth: handleNewEvents already filters these out, but
    // loadStoredEvents replays whatever is on disk (possibly written by an
    // older version), so re-check here rather than trusting the caller.
    if (this.isDeclinedOrCancelled(event)) {
      logger.debug(
        `Skipping reminder for declined/cancelled meeting: ${event.title || 'Untitled'}`
      );
      return;
    }

    // Skip Out-of-Office and Focus Time events — these are user-blocked time,
    // not meetings to be reminded of. Provided by Google Calendar's eventType.
    if (event.eventType === 'outOfOffice' || event.eventType === 'focusTime') {
      logger.debug(`Skipping reminder for ${event.eventType}: ${event.title || 'Untitled'}`);
      return;
    }

    // Use normalized alarm key based on title + rounded start time
    // This prevents duplicate alarms for the same meeting from different sources
    const startTime = new Date(event.startTime);
    const roundedTime = Math.floor(startTime.getTime() / 60000) * 60000; // Round to minute
    const normalizedTitle = (event.title || '').toLowerCase().trim().replace(/\s+/g, '-');
    const alarmName = `${ALARM_NAMES.MEETING_PREFIX}${normalizedTitle}_${roundedTime}`;

    // Check Chrome's actual alarms (survives service worker restart)
    const existingAlarm = await chrome.alarms.get(alarmName);
    if (existingAlarm) {
      logger.debug(`Alarm already scheduled for ${event.title}`);
      return;
    }

    const settings = await StorageManager.getSettings();
    const baseOffset = this.computeReminderOffset(event, settings);

    // Layer contextual adjustments (back-to-back, travel, presenting) on top of
    // the static/VIP offset. Needs the full event set to spot adjacency.
    const context = siblings ?? (await StorageManager.getEvents());
    const { minutes: offsetMinutes, reasons } = JoinGuard.computeLeadTime(
      event,
      context,
      settings,
      baseOffset
    );

    const reminderTime = new Date(startTime.getTime() - offsetMinutes * TIME.ONE_MINUTE_MS);

    // Only schedule if reminder time is in the future
    if (reminderTime > new Date()) {
      await chrome.alarms.create(alarmName, {
        when: reminderTime.getTime(),
      });

      // Store event data using the ALARM NAME as key (not event.id)
      // This ensures we can retrieve it when the alarm fires
      await StorageManager.saveEvent(alarmName, event);

      logger.debug(
        `Scheduled reminder for "${event.title}" at ${reminderTime.toLocaleString()} ` +
          `(${offsetMinutes}m lead${reasons.length ? `: ${reasons.join(', ')}` : ''})`
      );

      await this.schedulePreflight(event, startTime, settings);
    } else {
      logger.debug(`Reminder time already passed for "${event.title}"`);
    }
  }

  /**
   * Schedule the pre-flight check that runs shortly before the meeting starts.
   * Separate from the reminder alarm because it must fire close to start time
   * regardless of how far ahead the reminder was set.
   *
   * @param {Object} event
   * @param {Date} startTime
   * @param {Object} settings
   */
  async schedulePreflight(event, startTime, settings) {
    if (!settings.joinPreflight || !event.meetingLink) return;

    const when = startTime.getTime() - JOIN_CHECK.PREFLIGHT_LEAD_SECONDS * 1000;
    if (when <= Date.now()) return;

    const alarmName = `${ALARM_NAMES.PREFLIGHT_PREFIX}${this.generateAlarmName(event)}`;
    await chrome.alarms.create(alarmName, { when });
    await StorageManager.saveEvent(alarmName, event);
  }

  /**
   * Run the pre-flight checks and, if anything is wrong, tell the user while
   * there's still time to act on it.
   *
   * @param {Object} event
   */
  async runPreflight(event) {
    const connection = await CalendarAPI.getConnections();
    const conns = connection[CalendarAPI.STORAGE_KEY] || {};
    // Use the account matching this event's source, so a Google event isn't
    // checked against an Outlook identity.
    const calendarEmail = String(event.source || '').startsWith('outlook')
      ? conns.outlook?.email || null
      : conns.google?.email || null;

    const result = await JoinGuard.preflight(event, calendarEmail);

    // Persist the corrected link so the Join button and auto-open use the
    // account-scoped URL rather than the raw one.
    if (result.correctedLink && result.correctedLink !== event.meetingLink) {
      const alarmName = this.generateAlarmName(event);
      const stored = await StorageManager.getEvent(alarmName);
      if (stored) {
        stored.meetingLink = result.correctedLink;
        await StorageManager.saveEvent(alarmName, stored);
      }
      const events = await StorageManager.getEvents();
      const match = events.find(e => this.generateAlarmName(e) === alarmName);
      if (match) {
        match.meetingLink = result.correctedLink;
        await StorageManager.saveEvents(events);
      }
    }

    if (result.warnings.length > 0) {
      await chrome.notifications.create(`pingmeet_preflight_${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
        title: `⚠️ Check before joining: ${event.title || 'Meeting'}`,
        message: result.warnings.join('\n'),
        priority: 2,
      });
    }
  }

  /**
   * Schedule the "did you actually join?" check.
   *
   * @param {Object} event
   * @param {Object} settings
   */
  async scheduleJoinVerification(event, settings) {
    if (!settings.verifyJoin || !event.meetingLink) return;

    const alarmName = `${ALARM_NAMES.JOINCHECK_PREFIX}${this.generateAlarmName(event)}`;
    const when = Date.now() + JOIN_CHECK.VERIFY_DELAY_SECONDS * 1000;

    await chrome.alarms.create(alarmName, { when });
    await StorageManager.saveEvent(alarmName, event);
    logger.debug(`Join verification scheduled for "${event.title}"`);
  }

  /**
   * Check whether the user got into the meeting, and re-alert if not.
   *
   * @param {Object} event
   */
  async runJoinVerification(event) {
    const outcome = await JoinGuard.verifyJoin(event, e => NotificationManager.isMeetingTabOpen(e));

    if (!outcome.shouldRealert) {
      logger.debug(`Join verification for "${event.title}": ${outcome.reason}`);
      return;
    }

    logger.debug(`No meeting tab for "${event.title}" after start — re-alerting`);

    // Mark it so the notification copy can be blunter than the first reminder,
    // and so DND suppression is bypassed: this is now a meeting in progress
    // that the user is missing, not an advance warning.
    await NotificationManager.triggerAttention({
      ...event,
      _isRealert: true,
      _vip: true,
    });
  }

  /**
   * Handle alarm firing
   */
  async handleAlarm(alarm) {
    // Handle calendar API sync alarm
    if (alarm.name === 'CALENDAR_API_SYNC') {
      await this.syncFromCalendarAPI();
      return;
    }

    // Handle DOM sync trigger - notify content scripts to re-read calendar
    if (alarm.name === 'DOM_SYNC_TRIGGER') {
      await this.triggerDOMSync();
      return;
    }

    // Handle daily summary alarm
    if (alarm.name === 'daily_summary') {
      logger.debug('Daily summary alarm fired');
      await DailySummary.sendDailySummary();
      return;
    }

    // Handle auto-stop meeting tracking alarm
    if (alarm.name === 'AUTO_STOP_MEETING_TRACKING') {
      logger.debug('Auto-stop meeting tracking alarm fired');
      await DurationTracker.stopTracking();
      this.activeMeetingTabId = null;
      await chrome.storage.local.remove('activeMeetingTabId');
      return;
    }

    // Handle proactive token health check alarm
    if (alarm.name === 'TOKEN_HEALTH_CHECK') {
      logger.debug('Token health check alarm fired');
      await this.proactiveTokenRefresh();
      // Try to RECAP orphans before sweeping them. Sweeping first would delete
      // the transcript — and with it the action items the user wanted — without
      // ever having tried to generate them.
      await RecapController.recoverOrphanedTranscripts().catch(error =>
        logger.warn('Orphan recovery failed', error?.message)
      );
      await TranscriptStore.sweepStale().catch(error =>
        logger.warn('Transcript sweep failed', error?.message)
      );
      return;
    }

    if (alarm.name === 'DATA_RETENTION_SWEEP') {
      const result = await Retention.sweep();
      logger.debug(`Retention sweep removed ${result.total} item(s)`);
      return;
    }

    // Navigate-away grace expired.
    if (alarm.name.startsWith(ALARM_NAMES.RECAP_GRACE_PREFIX)) {
      await RecapController.handleRecapGrace(alarm.name);
      return;
    }

    // End-of-meeting recap backstop, for a tab the user never closed.
    if (alarm.name.startsWith(ALARM_NAMES.RECAP_DUE_PREFIX)) {
      await RecapController.handleRecapBackstop(alarm.name);
      return;
    }

    // Pre-flight: validate the join link/account just before start.
    if (alarm.name.startsWith(ALARM_NAMES.PREFLIGHT_PREFIX)) {
      const event = await StorageManager.getEvent(alarm.name);
      if (event) {
        await this.runPreflight(event);
        await StorageManager.removeEvent(alarm.name);
      }
      return;
    }

    // Join verification: did a meeting tab actually open?
    if (alarm.name.startsWith(ALARM_NAMES.JOINCHECK_PREFIX)) {
      const event = await StorageManager.getEvent(alarm.name);
      if (event) {
        await this.runJoinVerification(event);
        await StorageManager.removeEvent(alarm.name);
      }
      return;
    }

    // Handle connectivity check alarm
    if (alarm.name === 'CONNECTIVITY_CHECK') {
      await this.checkAndHandleConnectivity();
      return;
    }

    // Badge countdown tick — local arithmetic only, no network I/O, which is
    // why it can safely stay at 1-minute granularity while the network-bound
    // alarms backed off.
    if (alarm.name === 'BADGE_TICK') {
      try {
        const events = await StorageManager.getEvents();
        // Count meetings that haven't ended yet (consistent with the list,
        // which keeps in-progress meetings visible until their end time).
        const now = Date.now();
        const upcoming = events.filter(e => {
          const start = new Date(e.startTime).getTime();
          const end = e.endTime ? new Date(e.endTime).getTime() : start + 60 * TIME.ONE_MINUTE_MS;
          return end > now;
        });
        await this.updateBadge(upcoming.length);
      } catch (e) {
        logger.warn('Badge tick failed', e?.message);
      }
      return;
    }

    // Handle meeting reminder alarms
    if (!alarm.name.startsWith(ALARM_NAMES.MEETING_PREFIX)) return;

    // Use the full alarm name as the storage key
    const event = await StorageManager.getEvent(alarm.name);

    if (event) {
      const isSnoozeAlarm = alarm.name.includes('_snooze');
      logger.debug(`Alarm fired for "${event.title}"${isSnoozeAlarm ? ' (snoozed)' : ''}`);
      // Tag VIP so NotificationManager can override DND for these.
      const settings = await StorageManager.getSettings();
      if (this.isVipEvent(event, settings)) {
        event._vip = true;
      }
      await NotificationManager.triggerAttention(event);

      // Close the loop: check shortly afterwards whether the user actually got
      // into the meeting. A dismissed-and-forgotten reminder used to be
      // indistinguishable from one that worked.
      await this.scheduleJoinVerification(event, settings);

      // Cleanup stored event data using alarm name
      await StorageManager.removeEvent(alarm.name);
    } else {
      logger.warn(`No event found for alarm ${alarm.name}`);
    }
  }

  /**
   * Handle notification click
   */
  async handleNotificationClick(notificationId) {
    // One-click reconnect notification — body click also triggers re-auth.
    if (notificationId.startsWith('pingmeet_reauth_')) {
      await this.handleReconnectNotification(notificationId);
      return;
    }

    const eventId = notificationId.replace('pingmeet_', '');
    const event = await StorageManager.getEvent(eventId);

    if (event?.meetingLink) {
      await chrome.tabs.create({ url: event.meetingLink, active: true });
    }

    // Close notification
    await chrome.notifications.clear(notificationId);
  }

  /**
   * Handle notification button click
   */
  async handleNotificationButtonClick(notificationId, buttonIndex) {
    if (notificationId.startsWith('pingmeet_reauth_')) {
      // "Reconnect" button
      await this.handleReconnectNotification(notificationId);
      return;
    }
    if (buttonIndex === 0) {
      // "Join Now" button
      await this.handleNotificationClick(notificationId);
    }
  }

  /**
   * Re-authenticate the provider encoded in a reconnect notification ID
   * (format: pingmeet_reauth_<provider>_<mode>_<timestamp>) and re-sync.
   */
  async handleReconnectNotification(notificationId) {
    await chrome.notifications.clear(notificationId);
    const parts = notificationId.split('_'); // [pingmeet, reauth, provider, mode, ts]
    const provider = parts[2];
    const mode = parts[3];

    logger.debug(`Reconnect requested for ${provider} (mode: ${mode})`);
    const result = await CalendarAPI.reconnect(provider, mode);

    if (result?.success) {
      logger.debug(`Reconnected ${provider} successfully, re-syncing`);
      await this.syncFromCalendarAPI();
      chrome.notifications.create(`pingmeet_reconnected_${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
        title: 'PingMeet: Reconnected',
        message: `${provider === 'google' ? 'Google' : 'Outlook'} Calendar is back online.`,
        priority: 1,
      });
    } else {
      logger.warn(`Reconnect for ${provider} failed: ${result?.error}`);
    }
  }

  /**
   * Handle snooze request
   */
  /**
   * Compute the reminder offset in minutes for an event. When
   * settings.smartReminderOffset is true, classify the meeting:
   *   - external (>=1 attendee whose email domain differs from organizer/self)
   *     → 5 min (more prep time for cross-org calls)
   *   - internal with attendees → 2 min
   *   - solo or 1-on-1 → 1 min
   * Otherwise returns the user's configured static offset.
   */
  computeReminderOffset(event, settings) {
    const fallback = Number.isFinite(settings.reminderMinutes) ? settings.reminderMinutes : 2;
    // VIP override always wins — give the user max prep time for these.
    if (this.isVipEvent(event, settings)) return Math.max(fallback, 5);
    if (!settings.smartReminderOffset) return fallback;

    const attendees = Array.isArray(event.attendees) ? event.attendees : [];
    if (attendees.length <= 1) return 1;

    // Find self / organizer domain to use as the "internal" baseline.
    const selfEmail = (
      attendees.find(a => a.self)?.email ||
      event.organizer?.email ||
      ''
    ).toLowerCase();
    const baseDomain = selfEmail.split('@')[1];
    if (!baseDomain) return fallback;

    const hasExternal = attendees.some(a => {
      const dom = (a.email || '').toLowerCase().split('@')[1];
      return dom && dom !== baseDomain;
    });

    if (hasExternal) return 5;
    return 2;
  }

  /**
   * Decide whether an event is "VIP" — meaning the organizer matches one of
   * the user's flagged emails or domains. VIP events bypass DND for the
   * popup and get a longer reminder offset.
   */
  isVipEvent(event, settings) {
    const list = Array.isArray(settings?.vipOrganizers) ? settings.vipOrganizers : [];
    if (list.length === 0) return false;
    const email = (event?.organizer?.email || '').toLowerCase();
    if (!email) return false;
    return list.some(entry => {
      const e = String(entry).toLowerCase().trim();
      if (!e) return false;
      if (e.startsWith('@')) return email.endsWith(e); // domain match
      if (e.includes('@')) return email === e; // exact email
      return email.endsWith('@' + e); // bare domain
    });
  }

  async handleSnooze(event, minutes = 1) {
    const snoozeTime = Date.now() + minutes * TIME.ONE_MINUTE_MS;
    const alarmName = `${ALARM_NAMES.MEETING_PREFIX}${event.id}_snooze`;

    await chrome.alarms.create(alarmName, {
      when: snoozeTime,
    });

    // Use the full alarm name as storage key (consistent with scheduleReminder)
    await StorageManager.saveEvent(alarmName, event);

    logger.debug(`Snoozed "${event.title}" for ${minutes} minute(s)`);
  }

  /**
   * Snooze ALL pending meeting reminders by `minutes`. Returns the count of
   * alarms shifted. Alarms that would already fire later than the snooze
   * target are left untouched (no point pulling them earlier).
   */
  async handleSnoozeAll(minutes = 15) {
    const target = Date.now() + minutes * TIME.ONE_MINUTE_MS;
    const alarms = await chrome.alarms.getAll();
    let count = 0;
    for (const alarm of alarms) {
      if (!alarm.name.startsWith(ALARM_NAMES.MEETING_PREFIX)) continue;
      if (alarm.scheduledTime >= target) continue;
      // Reschedule by clearing + recreating; preserve the stored event payload.
      await chrome.alarms.clear(alarm.name);
      await chrome.alarms.create(alarm.name, { when: target });
      count++;
    }
    logger.debug(`Snoozed ${count} pending reminders by ${minutes} minute(s)`);
    return count;
  }

  /**
   * Update extension badge
   */
  async updateBadge(count, hasConflicts = false) {
    // Smart badge: when the next event is within an hour, show "Xm" countdown;
    // otherwise show the upcoming-count.
    let text = '';
    let color = BADGE_COLORS.DEFAULT;

    if (count > 0) {
      const events = await StorageManager.getEvents();
      const now = Date.now();
      const upcoming = events
        .map(e => ({ e, t: new Date(e.startTime).getTime() }))
        .filter(({ t }) => t > now)
        .sort((a, b) => a.t - b.t);

      if (upcoming.length) {
        const minsUntil = Math.round((upcoming[0].t - now) / 60000);
        if (minsUntil <= 60) {
          text = `${minsUntil}m`;
          color = minsUntil <= 5 ? BADGE_COLORS.URGENT : BADGE_COLORS.WARNING;
        } else {
          text = String(count);
          color = hasConflicts ? BADGE_COLORS.WARNING : BADGE_COLORS.DEFAULT;
        }
      } else {
        text = '';
      }
    }

    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color });
    }
  }

  /**
   * Load stored events and reschedule alarms
   */
  async loadStoredEvents() {
    const events = await StorageManager.getEvents();
    logger.debug(`Loading ${events.length} stored events`);

    for (const event of events) {
      await this.scheduleReminder(event, events);
    }
  }

  /**
   * Deduplicate events that may appear in both calendars
   * @param {Array} events - Array of events
   * @returns {Array} Deduplicated events
   */
  deduplicateEvents(events) {
    const seen = new Map();
    const result = [];

    for (const event of events) {
      // Create a key based on title and start time (within 1 minute tolerance)
      const startTime = new Date(event.startTime);
      const roundedTime = Math.floor(startTime.getTime() / 60000) * 60000; // Round to nearest minute
      const key = `${event.title.toLowerCase().trim()}_${roundedTime}`;

      if (seen.has(key)) {
        // Duplicate found - keep the one with more details
        const existing = seen.get(key);
        if (this.hasMoreDetails(event, existing)) {
          // Replace with the more detailed version
          const index = result.indexOf(existing);
          if (index !== -1) {
            result[index] = event;
            seen.set(key, event);
          }
        }
        // Skip this duplicate
      } else {
        // New event
        seen.set(key, event);
        result.push(event);
      }
    }

    return result;
  }

  /**
   * Compare two events to determine which has more details
   * @param {Object} a - First event
   * @param {Object} b - Second event
   * @returns {boolean} True if 'a' has more details than 'b'
   */
  hasMoreDetails(a, b) {
    const scoreA =
      (a.meetingLink ? 2 : 0) +
      (a.attendees?.length || 0) +
      (a.description?.length || 0) +
      (a.location?.length || 0);

    const scoreB =
      (b.meetingLink ? 2 : 0) +
      (b.attendees?.length || 0) +
      (b.description?.length || 0) +
      (b.location?.length || 0);

    return scoreA > scoreB;
  }

  /**
   * Generate normalized alarm name for an event
   * Uses the same logic as scheduleReminder to ensure consistency
   * @param {Object} event - Event object
   * @returns {string} Normalized alarm name
   */
  generateAlarmName(event) {
    if (!event.startTime) return null;

    const startTime = new Date(event.startTime);
    const roundedTime = Math.floor(startTime.getTime() / 60000) * 60000; // Round to minute
    const normalizedTitle = (event.title || '').toLowerCase().trim().replace(/\s+/g, '-');
    return `${ALARM_NAMES.MEETING_PREFIX}${normalizedTitle}_${roundedTime}`;
  }

  /**
   * Clean up alarms for events that were removed from calendar
   * @param {Array} oldEvents - Previous events list
   * @param {Array} newEvents - Updated events list
   */
  async cleanupRemovedEventAlarms(oldEvents, newEvents) {
    if (!oldEvents || oldEvents.length === 0) {
      return; // No old events to compare
    }

    // Create a Set of new event alarm names for fast lookup
    const newEventAlarmNames = new Set();
    for (const event of newEvents) {
      const alarmName = this.generateAlarmName(event);
      if (alarmName) {
        newEventAlarmNames.add(alarmName);
      }
    }

    // Find removed events by checking which old events are not in new events
    const removedEvents = [];
    for (const oldEvent of oldEvents) {
      const alarmName = this.generateAlarmName(oldEvent);
      if (alarmName && !newEventAlarmNames.has(alarmName)) {
        removedEvents.push(oldEvent);
      }
    }

    if (removedEvents.length === 0) {
      return; // No events were removed
    }

    logger.debug(`Detected ${removedEvents.length} removed event(s), cleaning up alarms...`);

    // Cancel alarms for removed events — including the pre-flight and
    // join-verification alarms derived from the same name, which would
    // otherwise fire for a meeting that no longer exists.
    let canceledCount = 0;
    for (const event of removedEvents) {
      const alarmName = this.generateAlarmName(event);
      if (!alarmName) continue;

      const derived = [
        alarmName,
        `${ALARM_NAMES.PREFLIGHT_PREFIX}${alarmName}`,
        `${ALARM_NAMES.JOINCHECK_PREFIX}${alarmName}`,
      ];

      for (const name of derived) {
        const wasCleared = await chrome.alarms.clear(name);
        if (wasCleared) {
          canceledCount++;
          await StorageManager.removeEvent(name);
        }
      }
      logger.debug(`Canceled alarms for removed event: ${event.title}`);
    }

    logger.debug(`Cleaned up ${canceledCount} alarm(s) for removed events`);
  }

  /**
   * Deduplicate stored events and clean up duplicate alarms
   * Called after initial sync to handle any race conditions
   */
  async deduplicateStoredEvents() {
    try {
      const events = await StorageManager.getEvents();
      const uniqueEvents = this.deduplicateEvents(events);

      if (events.length !== uniqueEvents.length) {
        logger.debug(`Cleaned up ${events.length - uniqueEvents.length} duplicate events`);

        // Clear and re-save unique events
        await chrome.storage.local.set({ events: uniqueEvents });

        // Clear all existing meeting alarms and reschedule. Includes the
        // derived pre-flight / join-check alarms, which embed the meeting alarm
        // name and would otherwise fire for an event just deduplicated away.
        const alarms = await chrome.alarms.getAll();
        for (const alarm of alarms) {
          const isMeetingAlarm =
            alarm.name.startsWith(ALARM_NAMES.MEETING_PREFIX) ||
            alarm.name.startsWith(ALARM_NAMES.PREFLIGHT_PREFIX) ||
            alarm.name.startsWith(ALARM_NAMES.JOINCHECK_PREFIX);
          if (isMeetingAlarm) {
            await chrome.alarms.clear(alarm.name);
            await StorageManager.removeEvent(alarm.name);
          }
        }

        // Reschedule unique events
        for (const event of uniqueEvents) {
          await this.scheduleReminder(event, uniqueEvents);
        }
      }
    } catch (error) {
      logger.error('Error deduplicating stored events', error);
    }
  }

  /**
   * Proactively refresh tokens to prevent disconnections
   * Called on service worker startup (wake from sleep) and periodically
   * This ensures tokens are always fresh and connections stay alive
   */
  async proactiveTokenRefresh() {
    try {
      logger.debug('Running proactive token refresh...');
      const status = await CalendarAPI.getConnectionStatus();

      // Refresh Google token if connected
      if (status.google) {
        try {
          logger.debug('Proactively refreshing Google token...');
          const token = await CalendarAPI.getValidToken();
          if (token) {
            logger.debug('Google token is valid/refreshed');
          } else {
            logger.warn('Google token refresh returned null (may need reconnection)');
          }
        } catch (error) {
          logger.warn('Proactive Google token refresh failed:', error.message);
          // Don't disconnect - the grace period logic in CalendarAPI handles this
        }
      }

      // Refresh Outlook token if connected
      if (status.outlook) {
        try {
          logger.debug('Proactively refreshing Outlook token...');
          const token = await CalendarAPI.getValidOutlookToken();
          if (token) {
            logger.debug('Outlook token is valid/refreshed');
          } else {
            logger.warn('Outlook token refresh returned null (may need reconnection)');
          }
        } catch (error) {
          logger.warn('Proactive Outlook token refresh failed:', error.message);
          // Don't disconnect - the grace period logic in CalendarAPI handles this
        }
      }

      logger.debug('Proactive token refresh complete');
    } catch (error) {
      logger.error('Error in proactive token refresh:', error);
    }
  }
}

// Initialize service
const service = new PingMeetService();
service.init();

// MV3 lifecycle listeners must be registered synchronously at the top level,
// not inside an async init(). Browser launch is the single most important
// moment to refresh tokens: chrome.storage.session (where access tokens live)
// was just wiped, so every connected provider needs a silent refresh before
// the first sync. Without an onStartup listener Chrome may not even spin the
// worker up at launch.
chrome.runtime.onStartup.addListener(() => {
  logger.debug('Browser startup detected — refreshing tokens and re-syncing');
  // Browser launch is the clearest signal that any buffered transcript belongs
  // to a call that is over — tabs.onRemoved may never have fired on shutdown.
  RecapController.recoverOrphanedTranscripts().catch(error =>
    logger.error('Startup orphan recovery failed', error)
  );
  service
    .proactiveTokenRefresh()
    .then(() => service.syncFromCalendarAPI())
    .catch(error => logger.error('Error during onStartup refresh', error));
});

// On install/update, make sure the periodic alarms exist (they survive updates
// but not always a fresh install before init() has run) and tokens are warm.
chrome.runtime.onInstalled.addListener(() => {
  logger.debug('Extension installed/updated — priming connection');
  service
    .proactiveTokenRefresh()
    .catch(error => logger.error('Error during onInstalled refresh', error));
});
