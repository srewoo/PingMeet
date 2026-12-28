/* global logger, PingMeetText, PingMeetReloadNotice */
// NOTE: no ESM import here. MV3 classic content scripts cannot use
// `import`, and this repo has no bundler — a top-level import threw
// "Cannot use import statement outside a module" and stopped this whole
// file from executing. `logger` is provided as a global by
// content-logger.js, listed before this file in manifest content_scripts.
// event-text.js and reload-notice.js provide PingMeetText and PingMeetReloadNotice.
/**
 * Content Script - Reads calendar events from Outlook Calendar DOM
 * Runs on outlook.office.com and outlook.live.com
 *
 * Enhanced Extraction Methods:
 * 1. API Interception (via injected script)
 * 2. XHR Interception (via injected script)
 * 3. DOM Parsing (multiple strategies)
 * 4. React State Extraction (via injected script)
 * 5. LocalStorage Reading (via injected script)
 * 6. Event Popup Scraping (this file)
 * 7. Enhanced Regex Patterns (this file)
 */

class OutlookReader {
  constructor() {
    this.observer = null;
    this.popupObserver = null;
    this.lastEvents = [];
    this.isInitialized = false;
    this.readInterval = null;
    this.contextInvalidated = false;
    this.healthCheckInterval = null;
    this.eventDetailsCache = new Map();
  }

  /**
   * Check if extension context is valid
   * @returns {boolean}
   */
  isContextValid() {
    try {
      // Check if chrome.runtime exists and has an ID
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (error) {
      return false;
    }
  }

  /**
   * Start health check to detect context invalidation early
   */
  startHealthCheck() {
    // Check every 10 seconds if extension context is still valid
    this.healthCheckInterval = setInterval(() => {
      if (!this.isContextValid() && !this.contextInvalidated) {
        logger.debug('Extension was reloaded, cleaning up...');
        this.handleContextInvalidation();
      }
    }, 10000);
  }

  /**
   * Initialize the Outlook reader
   */
  init() {
    logger.debug('Outlook reader initializing (Enhanced v2)...');

    // Verify context is valid before starting
    if (!this.isContextValid()) {
      logger.error('Extension context is invalid at initialization');
      this.handleContextInvalidation();
      return;
    }

    // Start health check
    this.startHealthCheck();

    // Listen for sync trigger from background service worker
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'TRIGGER_DOM_SYNC') {
        logger.debug('Received DOM sync trigger from background');
        this.readEvents(true);
        sendResponse({ success: true });
      }
      return true;
    });

    const channel = PingMeetText.injectPageScript();
    window.addEventListener('message', event => {
      if (!PingMeetText.isFromOurPageScript(event, channel)) return;
      const { type, source, data, events } = event.data;
      if (type === 'PINGMEET_CALENDAR_DATA' && source === 'outlook') this.handleApiData(data);
      if (type === 'PINGMEET_REACT_STATE' || type === 'PINGMEET_STORAGE_DATA') {
        this.mergeAndSend(PingMeetText.sanitizePageEvents(events, 'outlook-dom'));
      }
    });

    // Wait for calendar to load, then read DOM
    this.waitForCalendar().then(() => {
      logger.debug('Outlook calendar DOM ready, reading events...');
      this.readEvents();
      this.observeChanges();
      this.observeEventPopups(); // NEW: Watch for event detail popups
      this.readInterval = setInterval(() => this.readEvents(), 30000);
      this.isInitialized = true;
    });
  }

  /** Add to what the page shows; on their own these batches are only partial. */
  mergeAndSend(events) {
    if (this.contextInvalidated || !this.isContextValid() || !events.length) return;
    this.sendToBackground(this.mergeEventSources(this.lastEvents, events));
  }

  /**
   * Merge events from multiple sources
   */
  mergeEventSources(existing, newEvents) {
    const eventMap = new Map();

    existing.forEach(e => {
      const key = `${e.title}|${e.startTime}`;
      eventMap.set(key, e);
    });

    newEvents.forEach(e => {
      const key = `${e.title}|${e.startTime}`;
      if (eventMap.has(key)) {
        const existing = eventMap.get(key);
        eventMap.set(key, this.mergeEventData(existing, e));
      } else {
        eventMap.set(key, e);
      }
    });

    return Array.from(eventMap.values());
  }

  /**
   * Merge two event objects
   */
  mergeEventData(primary, secondary) {
    const merged = { ...primary };
    const fields = [
      'description',
      'location',
      'attendees',
      'organizer',
      'organizerName',
      'meetingLink',
      'recurrence',
      'status',
      'visibility',
      'dialIn',
      'conferenceId',
      'passcode',
      'pin',
      'phoneNumbers',
      'htmlLink',
    ];

    fields.forEach(field => {
      if (!merged[field] && secondary[field]) {
        merged[field] = secondary[field];
      }
      if (
        Array.isArray(merged[field]) &&
        merged[field].length === 0 &&
        Array.isArray(secondary[field]) &&
        secondary[field].length > 0
      ) {
        merged[field] = secondary[field];
      }
    });

    return merged;
  }

  /**
   * Handle API data from injected script
   */
  handleApiData(data) {
    // Check context validity before processing
    if (this.contextInvalidated || !this.isContextValid()) {
      if (!this.contextInvalidated) {
        this.handleContextInvalidation();
      }
      return;
    }

    if (data?.value && Array.isArray(data.value)) {
      this.mergeAndSend(this.parseApiEvents(data.value));
    }
  }

  /**
   * Wait for Outlook Calendar to load
   */
  async waitForCalendar() {
    return new Promise(resolve => {
      let attempts = 0;
      const maxAttempts = 30;

      const checkInterval = setInterval(() => {
        attempts++;

        const calendarElement =
          document.querySelector('[role="main"]') ||
          document.querySelector('[data-app-section="CalendarSurface"]') ||
          document.querySelector('[role="grid"]');

        if (calendarElement) {
          clearInterval(checkInterval);
          logger.debug('Outlook calendar DOM detected');
          resolve();
        } else if (attempts >= maxAttempts) {
          clearInterval(checkInterval);
          logger.debug('Outlook detection timeout, proceeding anyway');
          resolve();
        }
      }, 500);
    });
  }

  /**
   * Read events from Outlook DOM
   */
  readEvents(force = false) {
    // Early exit if context is invalidated
    if (this.contextInvalidated || !this.isContextValid()) {
      if (!this.contextInvalidated) {
        this.handleContextInvalidation();
      }
      return;
    }

    const events = [];

    try {
      const selectors = [
        '[data-event-id]',
        '[data-eventid]',
        '[role="listitem"][aria-label]',
        '[role="button"][aria-label*=":"]',
      ];
      for (const el of document.querySelectorAll(selectors.join(','))) {
        const event = this.parseElement(el);
        if (event) events.push(event);
      }

      const uniqueEvents = this.deduplicateEvents(events);
      logger.debug(`Total unique Outlook events: ${uniqueEvents.length}`);

      // Re-reads happen every 30s; only wake the worker when something changed,
      // or every few minutes so a missed message heals.
      const signature = JSON.stringify(
        uniqueEvents.map(e => [e.title, e.startTime, e.endTime, e.meetingLink])
      );
      const stale = Date.now() - (this.lastSentAt || 0) > 5 * 60_000;
      if (uniqueEvents.length > 0 && (force || stale || signature !== this.lastSignature)) {
        this.lastEvents = uniqueEvents;
        this.lastSignature = signature;
        this.lastSentAt = Date.now();
        this.sendToBackground(uniqueEvents);
      }
    } catch (error) {
      logger.error('Error reading Outlook events', error);
    }
  }

  /**
   * Outlook spells the full date in each label. Without one there is no telling
   * which day of the visible week this is, so the event is skipped.
   */
  parseElement(el) {
    const label = el.getAttribute('aria-label') || el.textContent || '';
    const when = PingMeetText.parseWhen(label);
    if (!when) return null;
    const title = PingMeetText.titleFromLabel(label) || this.extractTitle(el);
    if (!title || title.length < 2) return null;
    return {
      id:
        el.getAttribute('data-event-id') ||
        el.getAttribute('data-eventid') ||
        `outlook-dom-${title}-${when.startTime}`,
      title,
      ...when,
      meetingLink: PingMeetText.meetingLinkIn(el),
      attendees: [],
      source: 'outlook-dom',
    };
  }

  /**
   * Extract title
   */
  extractTitle(el) {
    const titleEl =
      el.querySelector('[class*="subject"]') ||
      el.querySelector('[role="heading"]') ||
      el.querySelector('span');

    let title =
      titleEl?.textContent?.trim() ||
      el.getAttribute('aria-label')?.split(',')[0]?.trim() ||
      el.textContent?.trim()?.split('\n')[0];

    if (title && title.length > 100) title = title.substring(0, 100);
    return title || null;
  }

  /** Graph sends UTC times without a Z, which Date would read as local. */
  toIso(dateTime, timeZone) {
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/.test(dateTime);
    return new Date(!zoned && timeZone === 'UTC' ? `${dateTime}Z` : dateTime).toISOString();
  }

  /**
   * Parse API events (Enhanced with all fields)
   */
  parseApiEvents(items) {
    const events = [];

    for (const item of items) {
      try {
        if (!item.id || !item.subject) continue;

        const startTime = item.start?.dateTime;
        if (!startTime) continue;

        // Extract timezone and end time
        const timezone = item.start?.timeZone || null;
        const endTime = item.end?.dateTime || null;

        // Extract attendees with full details
        const attendees = [];
        if (item.attendees && Array.isArray(item.attendees)) {
          for (const attendee of item.attendees) {
            if (attendee.emailAddress?.address) {
              attendees.push({
                email: attendee.emailAddress.address,
                name: attendee.emailAddress.name || attendee.emailAddress.address.split('@')[0],
                responseStatus: attendee.status?.response || 'none',
                type: attendee.type || 'required',
              });
            }
          }
        }

        // Extract meeting link from multiple sources
        let meetingLink = item.onlineMeeting?.joinUrl || null;
        if (!meetingLink && item.body?.content) {
          meetingLink = this.extractMeetingLinkFromText(item.body.content);
        }
        if (!meetingLink && item.location?.displayName) {
          meetingLink = this.extractMeetingLinkFromText(item.location.displayName);
        }

        // Extract dial-in information
        const dialIn = this.extractDialInInfo(item.onlineMeeting, item.body?.content);

        // Extract additional meeting info
        const additionalInfo = this.extractAdditionalMeetingInfo(
          item.body?.content || item.bodyPreview
        );

        events.push({
          id: item.id,
          title: item.subject,
          startTime: this.toIso(startTime, timezone),
          endTime: endTime ? this.toIso(endTime, timezone) : null,
          timezone: timezone,
          meetingLink: meetingLink,
          attendees: attendees,
          location: item.location?.displayName || null,
          description: item.body?.content || item.bodyPreview || null,
          // Enhanced fields
          organizer: item.organizer?.emailAddress?.address || null,
          organizerName: item.organizer?.emailAddress?.name || null,
          recurrence: item.recurrence || null,
          status: item.showAs || 'busy',
          visibility: item.sensitivity || 'normal',
          importance: item.importance || 'normal',
          categories: item.categories || [],
          htmlLink: item.webLink || null,
          created: item.createdDateTime || null,
          updated: item.lastModifiedDateTime || null,
          // Conference/dial-in info
          dialIn: dialIn,
          conferenceId: item.onlineMeeting?.conferenceId || additionalInfo.meetingId || null,
          conferenceProvider: item.onlineMeetingProvider || null,
          isOnlineMeeting: item.isOnlineMeeting || false,
          // Additional extracted info
          passcode: additionalInfo.passcode || null,
          pin: additionalInfo.pin || null,
          phoneNumbers: dialIn?.phoneNumbers || [],
          // Read from the page, not from a connected account.
          source: 'outlook-dom',
        });
      } catch (error) {
        continue;
      }
    }

    return events;
  }

  /**
   * Extract dial-in information from online meeting data
   */
  extractDialInInfo(onlineMeeting, bodyContent) {
    const dialIn = {
      phoneNumbers: [],
      conferenceId: null,
      pin: null,
      provider: null,
    };

    if (onlineMeeting) {
      if (onlineMeeting.conferenceId) {
        dialIn.conferenceId = onlineMeeting.conferenceId;
      }

      if (onlineMeeting.tollNumber) {
        dialIn.phoneNumbers.push({
          number: onlineMeeting.tollNumber,
          type: 'toll',
        });
      }

      if (onlineMeeting.tollFreeNumber) {
        dialIn.phoneNumbers.push({
          number: onlineMeeting.tollFreeNumber,
          type: 'tollFree',
        });
      }

      if (onlineMeeting.phones && Array.isArray(onlineMeeting.phones)) {
        onlineMeeting.phones.forEach(phone => {
          dialIn.phoneNumbers.push({
            number: phone.number,
            type: phone.type,
            region: phone.region,
          });
        });
      }
    }

    // Extract from body content
    if (bodyContent) {
      const phoneNumbers = this.extractPhoneNumbers(bodyContent);
      phoneNumbers.forEach(num => {
        if (!dialIn.phoneNumbers.find(p => p.number === num)) {
          dialIn.phoneNumbers.push({ number: num, type: 'extracted' });
        }
      });

      const pinMatch = bodyContent.match(/(?:PIN|pin|Pin)[:\s]*(\d{4,})/);
      if (pinMatch) {
        dialIn.pin = pinMatch[1];
      }
    }

    return dialIn.phoneNumbers.length > 0 || dialIn.conferenceId ? dialIn : null;
  }

  /**
   * Extract phone numbers from text
   */
  extractPhoneNumbers(text) {
    if (!text) return [];

    const phonePatterns = [
      /\+1[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g,
      /\+44[\s.-]?\d{4}[\s.-]?\d{6}/g,
      /\+\d{1,3}[\s.-]?\d{1,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g,
      /\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}/g,
      /\d{3}[\s.-]\d{3}[\s.-]\d{4}/g,
    ];

    const numbers = new Set();
    phonePatterns.forEach(pattern => {
      const matches = text.match(pattern);
      if (matches) {
        matches.forEach(m => numbers.add(m.trim()));
      }
    });

    return Array.from(numbers);
  }

  /**
   * Extract additional meeting info from text
   */
  extractAdditionalMeetingInfo(text) {
    const info = {
      meetingId: null,
      passcode: null,
      pin: null,
    };

    if (!text) return info;

    // Meeting ID patterns
    const meetingIdPatterns = [
      /Meeting ID[:\s]*(\d{3}[\s-]?\d{4}[\s-]?\d{4})/i,
      /Conference ID[:\s]*(\d+)/i,
    ];

    for (const pattern of meetingIdPatterns) {
      const match = text.match(pattern);
      if (match) {
        info.meetingId = match[1];
        break;
      }
    }

    // Passcode patterns
    const passcodePatterns = [/Passcode[:\s]*([A-Za-z0-9]+)/i, /Password[:\s]*([A-Za-z0-9]+)/i];

    for (const pattern of passcodePatterns) {
      const match = text.match(pattern);
      if (match) {
        info.passcode = match[1];
        break;
      }
    }

    // PIN patterns
    const pinMatch = text.match(/PIN[:\s]*(\d{4,})/i);
    if (pinMatch) {
      info.pin = pinMatch[1];
    }

    return info;
  }

  /**
   * Extract meeting link from text
   */
  extractMeetingLinkFromText(text) {
    if (!text) return null;

    const patterns = [
      /https?:\/\/teams\.microsoft\.com\/l\/(meetup-join|meeting)[^\s"<>]*/gi,
      /https?:\/\/meet\.google\.com\/[a-z-]+/gi,
      /https?:\/\/([\w-]+\.)?zoom\.(us|com)\/[jw]\/\d+(\?pwd=[A-Za-z0-9]+)?/gi,
      /https?:\/\/([\w-]+\.)?webex\.com\/(meet|join)\/[^\s"<>]*/gi,
      /https?:\/\/bluejeans\.com\/\d+/gi,
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return match[0];
    }

    return null;
  }

  /**
   * Observe event popups
   */
  observeEventPopups() {
    if (this.contextInvalidated) return;

    this.popupObserver = new MutationObserver(mutations => {
      if (this.contextInvalidated) return;

      mutations.forEach(mutation => {
        mutation.addedNodes.forEach(node => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (
              node.matches('[role="dialog"]') ||
              node.querySelector('[role="dialog"]') ||
              node.matches('[data-event-id]')
            ) {
              setTimeout(() => this.scrapeEventPopup(node), 100);
            }
          }
        });
      });
    });

    this.popupObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });

    logger.debug('Outlook event popup observer active');
  }

  /**
   * Scrape event details from popup
   */
  scrapeEventPopup(popupElement) {
    try {
      const dialog = popupElement.matches('[role="dialog"]')
        ? popupElement
        : popupElement.querySelector('[role="dialog"]');

      if (!dialog) return;

      const eventIdEl = dialog.querySelector('[data-event-id]');
      const eventId = eventIdEl?.getAttribute('data-event-id');

      if (!eventId || this.eventDetailsCache.has(eventId)) return;

      logger.debug('Scraping Outlook event popup for:', eventId);

      const details = { id: eventId, source: 'outlook-dom' };

      // Scrape title
      const titleEl = dialog.querySelector('[role="heading"]') || dialog.querySelector('h1, h2');
      if (titleEl) {
        details.title = titleEl.textContent?.trim();
      }

      // Scrape description
      const bodyEl = dialog.querySelector('[data-body]') || dialog.querySelector('.event-body');
      if (bodyEl) {
        details.description = bodyEl.textContent.trim();
      }

      // Scrape location
      const locEl =
        dialog.querySelector('[data-location]') || dialog.querySelector('.event-location');
      if (locEl) {
        details.location = locEl.textContent?.trim();
      }

      // Scrape attendees
      const attendeeEls = dialog.querySelectorAll('[data-attendee-email]');
      if (attendeeEls.length > 0) {
        details.attendees = Array.from(attendeeEls).map(el => ({
          email: el.getAttribute('data-attendee-email'),
          name: el.textContent?.trim(),
          responseStatus: el.getAttribute('data-response') || 'unknown',
        }));
      }

      // Cache and merge
      if (Object.keys(details).length > 2) {
        this.eventDetailsCache.set(eventId, details);
        logger.debug('Scraped Outlook event details:', details);

        const existingEvent = this.lastEvents.find(e => e.id === eventId);
        if (existingEvent) {
          const merged = this.mergeEventData(existingEvent, details);
          const updatedEvents = this.lastEvents.map(e => (e.id === eventId ? merged : e));
          this.sendToBackground(updatedEvents);
        }
      }
    } catch (error) {
      logger.warn('Error scraping Outlook event popup', error);
    }
  }

  /**
   * Observe changes
   */
  observeChanges() {
    const target = document.querySelector('[role="main"]') || document.body;

    this.observer = new MutationObserver(() => {
      // Don't proceed if context is invalidated
      if (this.contextInvalidated) {
        return;
      }

      clearTimeout(this.readTimeout);
      this.readTimeout = setTimeout(() => {
        // Double-check before reading
        if (!this.contextInvalidated) {
          this.readEvents();
        }
      }, 1000);
    });

    this.observer.observe(target, {
      childList: true,
      subtree: true,
    });

    logger.debug('Observing Outlook calendar changes');
  }

  /**
   * Deduplicate events
   */
  deduplicateEvents(events) {
    // One event is found by several selectors under different ids, so identity
    // is title plus start. Two "1:1"s at different times both survive.
    const seen = new Map();
    for (const event of events) {
      const key = `${event.title}|${event.startTime}`;
      const prior = seen.get(key);
      if (!prior || (!prior.meetingLink && event.meetingLink)) seen.set(key, event);
    }
    return Array.from(seen.values());
  }

  /**
   * Send to background
   */
  sendToBackground(events) {
    if (events.length === 0) return;

    // Check if context is already invalidated
    if (this.contextInvalidated) {
      return;
    }

    // Check if extension context is still valid
    if (!this.isContextValid()) {
      logger.warn('Extension context invalidated. Please refresh the page.');
      this.handleContextInvalidation();
      return;
    }

    try {
      chrome.runtime.sendMessage({ type: 'CALENDAR_EVENTS', events: events }, _response => {
        // Double-check context validity before checking lastError
        if (!this.isContextValid()) {
          this.handleContextInvalidation();
          return;
        }

        if (chrome.runtime.lastError) {
          const error = chrome.runtime.lastError.message || '';

          // Check if context was invalidated
          if (
            error.includes('Extension context invalidated') ||
            error.includes('message port closed') ||
            error.includes('receiving end does not exist')
          ) {
            logger.warn('Extension context invalidated. Please refresh the page.');
            this.handleContextInvalidation();
          } else {
            logger.error('Error sending Outlook events', chrome.runtime.lastError);
          }
        } else {
          logger.debug(`Sent ${events.length} Outlook events to background`);
        }
      });
    } catch (error) {
      logger.error('Failed to send message', error);
      // Check if it's a context invalidation error
      if (
        error.message &&
        (error.message.includes('Extension context invalidated') ||
          error.message.includes('Cannot access'))
      ) {
        this.handleContextInvalidation();
      }
    }
  }

  /**
   * Handle extension context invalidation
   * Cleanup timers and notify user
   */
  handleContextInvalidation() {
    // Only handle once
    if (this.contextInvalidated) {
      return;
    }

    logger.debug('Handling context invalidation - cleaning up...');
    this.contextInvalidated = true;

    // Clear any running intervals to prevent further errors
    if (this.readInterval) {
      clearInterval(this.readInterval);
      this.readInterval = null;
    }

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }

    if (this.readTimeout) {
      clearTimeout(this.readTimeout);
      this.readTimeout = null;
    }

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }

    // Disconnect popup observer
    if (this.popupObserver) {
      this.popupObserver.disconnect();
      this.popupObserver = null;
    }

    // Clear event details cache
    this.eventDetailsCache.clear();

    // Mark as not initialized
    this.isInitialized = false;

    // Show a subtle notification to user
    PingMeetReloadNotice();
  }
}

// Initialize
const reader = new OutlookReader();
reader.init();
