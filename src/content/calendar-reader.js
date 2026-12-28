/* global logger, PingMeetText, PingMeetReloadNotice */
// NOTE: no ESM import here. MV3 classic content scripts cannot use
// `import`, and this repo has no bundler — a top-level import threw
// "Cannot use import statement outside a module" and stopped this whole
// file from executing. `logger` is provided as a global by
// content-logger.js, listed before this file in manifest content_scripts.
// event-text.js and reload-notice.js provide PingMeetText and PingMeetReloadNotice.
/**
 * Content Script - Reads calendar events from Google Calendar DOM
 * Runs on calendar.google.com pages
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

class CalendarReader {
  constructor() {
    this.observer = null;
    this.popupObserver = null;
    this.lastEvents = [];
    this.isInitialized = false;
    this.readInterval = null;
    this.contextInvalidated = false;
    this.healthCheckInterval = null;
    this.eventDetailsCache = new Map(); // Cache scraped event details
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
   * Initialize the calendar reader
   */
  init() {
    logger.debug('Calendar reader initializing (Enhanced v2)...');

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
      if (type === 'PINGMEET_CALENDAR_DATA' && source === 'google') this.handleApiData(data);
      if (type === 'PINGMEET_REACT_STATE' || type === 'PINGMEET_STORAGE_DATA') {
        this.mergeAndSend(PingMeetText.sanitizePageEvents(events, 'google-dom'));
      }
    });

    // Wait for calendar to be fully loaded, then read DOM
    this.waitForCalendar().then(() => {
      logger.debug('Calendar DOM ready, reading events...');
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
   * Merge events from multiple sources, preferring richer data
   */
  mergeEventSources(existing, newEvents) {
    const eventMap = new Map();

    // Add existing events
    existing.forEach(e => {
      const key = `${e.title}|${e.startTime}`;
      eventMap.set(key, e);
    });

    // Merge new events, enriching existing data
    newEvents.forEach(e => {
      const key = `${e.title}|${e.startTime}`;
      if (eventMap.has(key)) {
        // Merge: keep existing data but add missing fields from new
        const existing = eventMap.get(key);
        eventMap.set(key, this.mergeEventData(existing, e));
      } else {
        eventMap.set(key, e);
      }
    });

    return Array.from(eventMap.values());
  }

  /**
   * Merge two event objects, preferring non-null values
   */
  mergeEventData(primary, secondary) {
    const merged = { ...primary };

    // Fields to potentially fill from secondary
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
      'colorId',
      'htmlLink',
      'dialIn',
      'conferenceId',
      'attachments',
    ];

    fields.forEach(field => {
      if (!merged[field] && secondary[field]) {
        merged[field] = secondary[field];
      }
      // For arrays, merge if primary is empty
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

    if (data?.items && Array.isArray(data.items)) {
      this.mergeAndSend(this.parseApiEvents(data.items));
    }
  }

  /**
   * Wait for Google Calendar to load
   */
  async waitForCalendar() {
    return new Promise(resolve => {
      let attempts = 0;
      const maxAttempts = 30;

      const checkInterval = setInterval(() => {
        attempts++;

        // Look for various calendar indicators
        const mainElement = document.querySelector('[role="main"]');
        const calendarGrid = document.querySelector('[role="grid"]');
        const hasCalendarContent = mainElement || calendarGrid;

        if (hasCalendarContent) {
          clearInterval(checkInterval);
          logger.debug('Calendar DOM detected');
          resolve();
        } else if (attempts >= maxAttempts) {
          clearInterval(checkInterval);
          logger.debug('Calendar detection timeout, proceeding anyway');
          resolve();
        }
      }, 500);
    });
  }

  /**
   * Read events from the calendar DOM using multiple resilient strategies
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
      // Event chips first, then anything labelled with a time (Schedule view),
      // then links. Overlap between them is removed below.
      const selectors = [
        '[data-eventid]',
        '[data-event-id]',
        '[role="button"][aria-label*=":"]',
        '[role="link"][aria-label*=":"]',
        'a[href*="/eventedit/"]',
        'a[href*="/event?eid="]',
      ];
      for (const el of document.querySelectorAll(selectors.join(','))) {
        const event = this.parseElement(el);
        if (event) events.push(event);
      }

      // Deduplicate and send
      const uniqueEvents = this.deduplicateEvents(events);
      logger.debug(`Total unique events found: ${uniqueEvents.length}`);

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
      logger.error('Error reading events', error);
    }
  }

  /** The day column an event sits in, for labels that name no date. */
  dayOf(el) {
    const column = el.closest('[data-datekey]');
    return column ? PingMeetText.dayFromDateKey(column.getAttribute('data-datekey')) : null;
  }

  /** @returns {Object|null} null when the element has no readable date and time */
  parseElement(el) {
    const label = el.getAttribute('aria-label') || el.textContent || '';
    const when = PingMeetText.parseWhen(label, { day: this.dayOf(el) });
    if (!when) return null;
    const title = PingMeetText.titleFromLabel(label) || this.extractTitle(el);
    if (!title || title.length < 2) return null;
    return {
      id: el.getAttribute('data-eventid') || `google-dom-${title}-${when.startTime}`,
      title,
      ...when,
      meetingLink: PingMeetText.meetingLinkIn(el),
      attendees: [],
      source: 'google-dom',
    };
  }

  /**
   * Extract title from element
   */
  extractTitle(el) {
    // Try various selectors
    const titleEl =
      el.querySelector('[data-eventchip]') ||
      el.querySelector('[role="heading"]') ||
      el.querySelector('span');

    let title =
      titleEl?.textContent?.trim() ||
      el.getAttribute('aria-label')?.split(',')[0]?.trim() ||
      el.textContent?.trim();

    // Clean up title
    if (title) {
      title = title.split('\n')[0].trim();
      if (title.length > 100) title = title.substring(0, 100);
    }

    return title || null;
  }

  /**
   * Parse events from API response (Enhanced with all fields)
   */
  parseApiEvents(items) {
    const events = [];

    for (const item of items) {
      try {
        if (!item.id || !item.summary) continue;

        // Timed events only: an all-day date would become midnight UTC.
        const startTime = item.start?.dateTime;
        if (!startTime) continue;

        // Extract timezone information if available
        const timezone = item.start?.timeZone || null;
        const endTime = item.end?.dateTime || null;

        // Extract attendees with full details
        const attendees = [];
        if (item.attendees && Array.isArray(item.attendees)) {
          for (const attendee of item.attendees) {
            if (attendee.email) {
              attendees.push({
                email: attendee.email,
                name: attendee.displayName || attendee.email.split('@')[0],
                responseStatus: attendee.responseStatus || 'needsAction',
                organizer: attendee.organizer || false,
                self: attendee.self || false,
                optional: attendee.optional || false,
              });
            }
          }
        }

        // Extract meeting link from multiple sources
        let meetingLink = item.hangoutLink || null;
        if (!meetingLink && item.conferenceData?.entryPoints) {
          // Only ever take an entry point the browser can actually open.
          // entryPoints[0] is frequently the PHONE entry (`tel:+1-555-...`) or a
          // SIP address, and a `tel:` href in the popup silently does nothing —
          // which looked exactly like "Join meeting is broken". A `video` entry
          // can be a `sip:` room too, so the scheme is checked there as well.
          //
          // Dial-in details are not lost: they are extracted separately into
          // event.dialIn / event.phoneNumbers just below.
          const isWebUri = ep => /^https?:\/\//i.test(ep?.uri || '');
          const videoEntry = item.conferenceData.entryPoints.find(
            ep => ep.entryPointType === 'video' && isWebUri(ep)
          );
          const openable = item.conferenceData.entryPoints.find(isWebUri);
          meetingLink = videoEntry?.uri || openable?.uri || null;
        }
        // Also check description for meeting links
        if (!meetingLink && item.description) {
          meetingLink = this.extractMeetingLinkFromText(item.description);
        }
        // Check location for meeting links
        if (!meetingLink && item.location) {
          meetingLink = this.extractMeetingLinkFromText(item.location);
        }

        // Extract dial-in information
        const dialIn = this.extractDialInFromConferenceData(item.conferenceData, item.description);

        // Extract additional meeting info from description
        const additionalInfo = this.extractAdditionalMeetingInfo(item.description);

        events.push({
          id: item.id,
          title: item.summary,
          startTime: new Date(startTime).toISOString(),
          endTime: endTime ? new Date(endTime).toISOString() : null,
          timezone: timezone,
          meetingLink: meetingLink,
          attendees: attendees,
          location: item.location || null,
          description: item.description || null,
          // Enhanced fields
          organizer: item.organizer?.email || item.creator?.email || null,
          organizerName: item.organizer?.displayName || item.creator?.displayName || null,
          recurrence: item.recurrence || null,
          recurringEventId: item.recurringEventId || null,
          status: item.status || 'confirmed',
          visibility: item.visibility || 'default',
          colorId: item.colorId || null,
          htmlLink: item.htmlLink || null,
          created: item.created || null,
          updated: item.updated || null,
          // Conference/dial-in info
          dialIn: dialIn,
          conferenceId: item.conferenceData?.conferenceId || additionalInfo.meetingId || null,
          conferenceProvider: item.conferenceData?.conferenceSolution?.name || null,
          // Additional extracted info
          passcode: additionalInfo.passcode || null,
          pin: additionalInfo.pin || null,
          phoneNumbers: dialIn?.phoneNumbers || [],
          // Attachments
          attachments: item.attachments || [],
          // Read from the page, not from a connected account.
          source: 'google-dom',
        });
      } catch (error) {
        continue;
      }
    }

    return events;
  }

  /**
   * Extract dial-in information from conference data and description
   */
  extractDialInFromConferenceData(conferenceData, description) {
    const dialIn = {
      phoneNumbers: [],
      conferenceId: null,
      pin: null,
      provider: null,
      entryPoints: [],
    };

    // From conference data
    if (conferenceData) {
      if (conferenceData.conferenceId) {
        dialIn.conferenceId = conferenceData.conferenceId;
      }

      if (conferenceData.conferenceSolution) {
        dialIn.provider = conferenceData.conferenceSolution.name;
      }

      if (conferenceData.entryPoints && Array.isArray(conferenceData.entryPoints)) {
        conferenceData.entryPoints.forEach(ep => {
          dialIn.entryPoints.push({
            type: ep.entryPointType,
            uri: ep.uri,
            label: ep.label,
            pin: ep.pin,
            regionCode: ep.regionCode,
          });

          if (ep.entryPointType === 'phone') {
            dialIn.phoneNumbers.push({
              number: ep.uri?.replace('tel:', ''),
              label: ep.label,
              regionCode: ep.regionCode,
              pin: ep.pin,
            });
            if (ep.pin) {
              dialIn.pin = ep.pin;
            }
          }
        });
      }
    }

    // Also extract from description text
    if (description) {
      const phoneNumbers = this.extractPhoneNumbers(description);
      phoneNumbers.forEach(num => {
        if (!dialIn.phoneNumbers.find(p => p.number === num)) {
          dialIn.phoneNumbers.push({ number: num, label: 'Extracted', regionCode: null });
        }
      });

      // Extract PIN/passcode from description
      const pinMatch = description.match(/(?:PIN|pin|Pin)[:\s]*(\d{4,})/);
      if (pinMatch && !dialIn.pin) {
        dialIn.pin = pinMatch[1];
      }
    }

    return dialIn.phoneNumbers.length > 0 || dialIn.conferenceId ? dialIn : null;
  }

  /**
   * Extract phone numbers from text using enhanced regex
   */
  extractPhoneNumbers(text) {
    if (!text) return [];

    const phonePatterns = [
      /\+1[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g, // US: +1 (xxx) xxx-xxxx
      /\+44[\s.-]?\d{4}[\s.-]?\d{6}/g, // UK: +44 xxxx xxxxxx
      /\+49[\s.-]?\d{3,4}[\s.-]?\d{6,8}/g, // Germany
      /\+33[\s.-]?\d{1}[\s.-]?\d{2}[\s.-]?\d{2}[\s.-]?\d{2}[\s.-]?\d{2}/g, // France
      /\+61[\s.-]?\d{1}[\s.-]?\d{4}[\s.-]?\d{4}/g, // Australia
      /\+91[\s.-]?\d{5}[\s.-]?\d{5}/g, // India
      /\+\d{1,3}[\s.-]?\d{1,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g, // Generic international
      /\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}/g, // US without country code
      /\d{3}[\s.-]\d{3}[\s.-]\d{4}/g, // Simple US format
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
   * Extract additional meeting info from description (Meeting ID, Passcode, PIN)
   */
  extractAdditionalMeetingInfo(text) {
    const info = {
      meetingId: null,
      passcode: null,
      pin: null,
      dialInNumbers: [],
    };

    if (!text) return info;

    // Meeting ID patterns
    const meetingIdPatterns = [
      /Meeting ID[:\s]*(\d{3}[\s-]?\d{4}[\s-]?\d{4})/i, // Zoom style
      /Meeting ID[:\s]*(\d{9,12})/i, // Generic
      /Conference ID[:\s]*(\d+)/i,
      /Meeting code[:\s]*([a-z]{3}-[a-z]{4}-[a-z]{3})/i, // Google Meet style
      /Webinar ID[:\s]*(\d+)/i,
    ];

    for (const pattern of meetingIdPatterns) {
      const match = text.match(pattern);
      if (match) {
        info.meetingId = match[1];
        break;
      }
    }

    // Passcode/Password patterns
    const passcodePatterns = [
      /Passcode[:\s]*([A-Za-z0-9]+)/i,
      /Password[:\s]*([A-Za-z0-9]+)/i,
      /Access Code[:\s]*(\d+)/i,
      /Participant Code[:\s]*(\d+)/i,
    ];

    for (const pattern of passcodePatterns) {
      const match = text.match(pattern);
      if (match) {
        info.passcode = match[1];
        break;
      }
    }

    // PIN patterns
    const pinPatterns = [/PIN[:\s]*(\d{4,})/i, /Host PIN[:\s]*(\d+)/i, /Attendee PIN[:\s]*(\d+)/i];

    for (const pattern of pinPatterns) {
      const match = text.match(pattern);
      if (match) {
        info.pin = match[1];
        break;
      }
    }

    return info;
  }

  /**
   * Extract meeting link from text content
   */
  extractMeetingLinkFromText(text) {
    if (!text) return null;

    const patterns = [
      /https?:\/\/meet\.google\.com\/[a-z-]+/gi,
      /https?:\/\/([\w-]+\.)?zoom\.(us|com)\/[jw]\/\d+(\?pwd=[A-Za-z0-9]+)?/gi,
      /https?:\/\/teams\.microsoft\.com\/l\/(meetup-join|meeting)[^\s"<>]*/gi,
      /https?:\/\/([\w-]+\.)?webex\.com\/(meet|join)\/[^\s"<>]*/gi,
      /https?:\/\/(www\.)?gotomeeting\.com\/join\/\d+/gi,
      /https?:\/\/([\w-]+\.)?slack\.com\/huddle\/[^\s"<>]*/gi,
      /https?:\/\/discord\.(gg|com)\/[^\s"<>]*/gi,
      /https?:\/\/join\.skype\.com\/[^\s"<>]*/gi,
      /https?:\/\/bluejeans\.com\/\d+/gi,
      /https?:\/\/meet\.jit\.si\/[^\s"<>]*/gi,
      /https?:\/\/chime\.aws\/\d+/gi, // Amazon Chime
      /https?:\/\/[\w-]+\.whereby\.com\/[^\s"<>]*/gi, // Whereby
      /https?:\/\/app\.livestorm\.co\/[^\s"<>]*/gi, // Livestorm
      /https?:\/\/[\w-]+\.webinarjam\.com\/[^\s"<>]*/gi, // WebinarJam
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) {
        return match[0];
      }
    }

    return null;
  }

  /**
   * Observe event popup/dialog for scraping details
   * METHOD 6: EVENT POPUP SCRAPING
   */
  observeEventPopups() {
    if (this.contextInvalidated) return;

    // Watch for event detail popups/dialogs
    this.popupObserver = new MutationObserver(mutations => {
      if (this.contextInvalidated) return;

      mutations.forEach(mutation => {
        mutation.addedNodes.forEach(node => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            // Check if this is an event popup/dialog
            if (
              node.matches('[role="dialog"]') ||
              node.querySelector('[role="dialog"]') ||
              node.matches('[data-eventid]') ||
              node.classList?.contains('event-popup')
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

    logger.debug('Event popup observer active');
  }

  /**
   * Scrape event details from popup/dialog
   */
  scrapeEventPopup(popupElement) {
    try {
      const dialog = popupElement.matches('[role="dialog"]')
        ? popupElement
        : popupElement.querySelector('[role="dialog"]');

      if (!dialog) return;

      // Extract event ID
      const eventIdEl =
        dialog.querySelector('[data-eventid]') || dialog.querySelector('[data-event-id]');
      const eventId =
        eventIdEl?.getAttribute('data-eventid') || eventIdEl?.getAttribute('data-event-id');

      if (!eventId) return;

      // Check if we already have this event's details cached
      if (this.eventDetailsCache.has(eventId)) return;

      logger.debug('Scraping event popup for:', eventId);

      const details = {
        id: eventId,
        source: 'google-dom',
      };

      // Scrape title
      const titleEl =
        dialog.querySelector('[data-eventchip]') ||
        dialog.querySelector('[role="heading"]') ||
        dialog.querySelector('h1, h2, h3');
      if (titleEl) {
        details.title = titleEl.textContent?.trim();
      }

      // Scrape description (usually in a specific section)
      const descriptionSelectors = [
        '[data-description]',
        '[aria-label*="description"]',
        '.event-description',
        '[data-content="description"]',
        'div[dir="ltr"]', // Google Calendar often uses this
      ];

      for (const selector of descriptionSelectors) {
        const descEl = dialog.querySelector(selector);
        if (descEl && descEl.textContent?.length > 10) {
          details.description = descEl.textContent.trim();
          break;
        }
      }

      // Scrape location
      const locationSelectors = [
        '[data-location]',
        '[aria-label*="location"]',
        '[aria-label*="where"]',
        '.event-location',
      ];

      for (const selector of locationSelectors) {
        const locEl = dialog.querySelector(selector);
        if (locEl) {
          details.location = locEl.textContent?.trim();
          break;
        }
      }

      // Scrape attendees/guests
      const attendeeSelectors = [
        '[data-guest-email]',
        '[data-attendee]',
        '[aria-label*="guest"]',
        '.guest-list span',
        '[data-email]',
      ];

      const attendees = [];
      for (const selector of attendeeSelectors) {
        const attendeeEls = dialog.querySelectorAll(selector);
        attendeeEls.forEach(el => {
          const email =
            el.getAttribute('data-guest-email') ||
            el.getAttribute('data-email') ||
            el.textContent?.match(/[\w.-]+@[\w.-]+\.\w+/)?.[0];
          const name = el.textContent?.replace(email || '', '').trim() || email?.split('@')[0];

          if (email || name) {
            attendees.push({
              email: email || null,
              name: name,
              responseStatus: el.getAttribute('data-response') || 'unknown',
            });
          }
        });
        if (attendees.length > 0) break;
      }
      if (attendees.length > 0) {
        details.attendees = attendees;
      }

      // Scrape organizer
      const organizerSelectors = [
        '[data-organizer]',
        '[aria-label*="organizer"]',
        '.organizer-name',
      ];

      for (const selector of organizerSelectors) {
        const orgEl = dialog.querySelector(selector);
        if (orgEl) {
          details.organizerName = orgEl.textContent?.trim();
          const orgEmail =
            orgEl.getAttribute('data-email') ||
            orgEl.textContent?.match(/[\w.-]+@[\w.-]+\.\w+/)?.[0];
          if (orgEmail) details.organizer = orgEmail;
          break;
        }
      }

      // Scrape meeting link
      const linkSelectors = [
        'a[href*="meet.google.com"]',
        'a[href*="zoom"]',
        'a[href*="teams.microsoft"]',
        'a[href*="webex"]',
        '[data-meeting-link]',
      ];

      for (const selector of linkSelectors) {
        const linkEl = dialog.querySelector(selector);
        if (linkEl) {
          details.meetingLink = linkEl.href || linkEl.getAttribute('data-meeting-link');
          break;
        }
      }

      // Scrape time
      const timeSelectors = ['[data-daterange]', '[aria-label*="time"]', 'time', '.event-time'];

      for (const selector of timeSelectors) {
        const timeEl = dialog.querySelector(selector);
        if (timeEl) {
          const timeText =
            timeEl.textContent?.trim() ||
            timeEl.getAttribute('datetime') ||
            timeEl.getAttribute('aria-label');
          if (timeText) {
            Object.assign(details, PingMeetText.parseWhen(timeText));
          }
          break;
        }
      }

      // Cache the scraped details
      if (Object.keys(details).length > 2) {
        this.eventDetailsCache.set(eventId, details);
        logger.debug('Scraped event details:', details);

        // Merge with existing events and send update
        const existingEvent = this.lastEvents.find(e => e.id === eventId);
        if (existingEvent) {
          const merged = this.mergeEventData(existingEvent, details);
          const updatedEvents = this.lastEvents.map(e => (e.id === eventId ? merged : e));
          this.sendToBackground(updatedEvents);
        }
      }
    } catch (error) {
      logger.warn('Error scraping event popup', error);
    }
  }

  /**
   * Observe DOM changes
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

    logger.debug('Observing calendar changes');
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
   * Send events to background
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
            logger.error('Error sending events', chrome.runtime.lastError);
          }
        } else {
          logger.debug(`Sent ${events.length} events to background`);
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
const reader = new CalendarReader();
reader.init();
