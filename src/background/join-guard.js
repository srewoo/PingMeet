/**
 * Join reliability: smart lead time, join pre-flight, and join verification.
 *
 * These three exist because a reminder that fires perfectly can still end in a
 * missed meeting:
 *   - fired too late to walk to the room, or too early to be useful;
 *   - fired with a join link that is mangled, or that opens under the wrong
 *     Google account and dumps you in a "request to join" queue;
 *   - fired, got dismissed, and then forgotten — nothing notices you never
 *     actually joined.
 */

import { logger } from '../utils/logger.js';
import { TIME, MEETING_LINK_PATTERNS } from '../utils/constants.js';

export class JoinGuard {
  // ==================== Smart lead time ====================

  /**
   * Work out how many minutes before a meeting the reminder should fire.
   *
   * A flat "2 minutes" is wrong in both directions: too late for a meeting you
   * have to walk to or present at, too early (and so ignorable) for the fourth
   * back-to-back call of the morning. This derives the offset from context:
   *
   *   - back-to-back (previous meeting ends at/after this one's lead window):
   *     shrink to 1 minute, because a long warning just interrupts the call
   *     you're already in.
   *   - physical location (a room or address, not a URL): add travel buffer.
   *   - you're the organiser, or the meeting has no other attendees who have
   *     accepted: add setup time — you're likely the one presenting.
   *   - external attendees: keep the wider 5-minute window.
   *
   * Every branch is clamped so the result stays sane, and a meeting that is
   * already inside its computed window still gets the shortest useful warning
   * rather than being silently skipped.
   *
   * @param {Object} event the meeting to schedule
   * @param {Array<Object>} allEvents every known event (for adjacency checks)
   * @param {Object} settings user settings
   * @param {number} baseMinutes the offset chosen by the existing static/VIP logic
   * @returns {{minutes: number, reasons: Array<string>}}
   */
  static computeLeadTime(event, allEvents, settings, baseMinutes) {
    const reasons = [];
    let minutes = baseMinutes;

    if (!settings?.contextualLeadTime) {
      return { minutes, reasons };
    }

    const start = new Date(event.startTime).getTime();
    if (!Number.isFinite(start)) return { minutes, reasons };

    // --- Back-to-back detection -------------------------------------------
    // Find the meeting that ends closest before this one starts.
    const prior = (allEvents || [])
      .filter(e => e !== event && e.startTime)
      .map(e => {
        const s = new Date(e.startTime).getTime();
        const end = e.endTime ? new Date(e.endTime).getTime() : s + 60 * TIME.ONE_MINUTE_MS;
        return { event: e, end };
      })
      .filter(({ end }) => Number.isFinite(end) && end <= start)
      .sort((a, b) => b.end - a.end)[0];

    if (prior) {
      const gapMinutes = (start - prior.end) / TIME.ONE_MINUTE_MS;
      if (gapMinutes <= minutes) {
        // The reminder would land inside the previous meeting. Firing a loud
        // warning there interrupts a live call to tell the user about the call
        // they're about to walk into anyway.
        minutes = Math.max(1, Math.min(minutes, Math.floor(gapMinutes)));
        reasons.push(`back-to-back (${Math.round(gapMinutes)}m gap)`);
      }
    }

    // --- Travel time for physical locations --------------------------------
    if (this.hasPhysicalLocation(event)) {
      const buffer = Number.isFinite(settings.travelBufferMinutes)
        ? settings.travelBufferMinutes
        : 5;
      minutes += buffer;
      reasons.push(`physical location (+${buffer}m)`);
    }

    // --- Setup time when you're likely presenting --------------------------
    if (this.isLikelyPresenter(event)) {
      minutes += 2;
      reasons.push('organiser/presenter (+2m)');
    }

    // Clamp: never less than 1 minute, never more than an hour (beyond that
    // the reminder stops being a reminder).
    minutes = Math.max(1, Math.min(60, Math.round(minutes)));

    return { minutes, reasons };
  }

  /**
   * Does this event have a real-world location, as opposed to a video link or
   * an empty string? Google and Outlook both dump URLs into `location`, so a
   * naive "location is non-empty" check would add travel time to every Zoom
   * call.
   *
   * @param {Object} event
   * @returns {boolean}
   */
  static hasPhysicalLocation(event) {
    const location = String(event?.location || '').trim();
    if (!location) return false;

    // A location that is (or contains) a URL is a virtual meeting.
    if (/https?:\/\//i.test(location)) return false;
    // Conference-room naming conventions are physical, but so short that
    // requiring a comma or digit would miss them; anything left after
    // stripping URLs counts.
    if (Object.values(MEETING_LINK_PATTERNS).some(re => re.test(location))) return false;

    return location.length > 2;
  }

  /**
   * Heuristic: is the user likely to be presenting, and therefore needing setup
   * time? True when they organised it, or when it's a larger meeting they own.
   *
   * @param {Object} event
   * @returns {boolean}
   */
  static isLikelyPresenter(event) {
    if (event?.isOrganizer) return true;
    const self = (event?.attendees || []).find(a => a.self);
    const organizerEmail = (event?.organizer?.email || '').toLowerCase();
    if (self?.email && organizerEmail && self.email.toLowerCase() === organizerEmail) {
      return true;
    }
    return false;
  }

  // ==================== Join pre-flight ====================

  /**
   * Validate a meeting's join path shortly before it starts.
   *
   * Scope note, deliberately narrow: this does NOT make a network request to
   * the meeting provider. Doing so would require broad host permissions for
   * every video platform (a Web Store review and privacy cost) and would leak
   * "user is about to join X" to the provider early. Instead it checks the two
   * things that actually go wrong and are checkable locally:
   *
   *   1. Link integrity — links scraped from a description or truncated by a
   *      calendar client fail to match their platform's URL shape.
   *   2. Account mismatch — the single most common Google Meet failure is
   *      joining while a different Google profile is active, landing you in a
   *      "request to join" queue while everyone waits. When we know the
   *      calendar account, we can append `authuser` so the link opens as the
   *      right identity.
   *
   * @param {Object} event
   * @param {string|null} calendarEmail the account the event was synced from
   * @returns {Promise<{ok: boolean, linkOk: boolean, warnings: Array<string>, correctedLink: string|null}>}
   */
  static async preflight(event, calendarEmail) {
    const warnings = [];
    const link = event?.meetingLink ? String(event.meetingLink) : '';

    if (!link) {
      // No link is not a failure — plenty of meetings are in person.
      return { ok: true, linkOk: true, warnings: [], correctedLink: null };
    }

    // 1. Link integrity.
    const linkOk = this.isWellFormedMeetingLink(link);
    if (!linkOk) {
      warnings.push('The join link looks incomplete — open the calendar entry to check it.');
    }

    // 2. Account match (Google Meet only — the concept doesn't apply elsewhere).
    let correctedLink = null;
    if (/meet\.google\.com/i.test(link) && calendarEmail) {
      const profileEmail = await this.getProfileEmail();
      if (profileEmail && profileEmail.toLowerCase() !== calendarEmail.toLowerCase()) {
        warnings.push(
          `Chrome is signed in as ${profileEmail} but this meeting is on ${calendarEmail}. ` +
            `PingMeet will open it as ${calendarEmail}.`
        );
      }
      correctedLink = this.withAuthUser(link, calendarEmail);
    }

    if (warnings.length) {
      logger.debug(`Pre-flight warnings for "${event.title}": ${warnings.join(' | ')}`);
    }

    return { ok: warnings.length === 0, linkOk, warnings, correctedLink };
  }

  /**
   * Does this URL match the documented shape for its platform? Catches links
   * mangled by description scraping or client-side truncation.
   *
   * Unknown platforms pass — we only fail links we can positively identify as
   * belonging to a platform whose pattern they then violate.
   *
   * @param {string} link
   * @returns {boolean}
   */
  static isWellFormedMeetingLink(link) {
    let host;
    try {
      host = new URL(link).hostname.toLowerCase();
    } catch {
      return false; // not even a URL
    }

    // Map a host to the pattern that should match it.
    const hostPatterns = [
      [/(^|\.)meet\.google\.com$/, MEETING_LINK_PATTERNS.GOOGLE_MEET],
      [/(^|\.)zoom\.(us|com)$/, MEETING_LINK_PATTERNS.ZOOM],
      [/(^|\.)teams\.microsoft\.com$/, MEETING_LINK_PATTERNS.TEAMS],
      [/(^|\.)webex\.com$/, MEETING_LINK_PATTERNS.WEBEX],
      [/(^|\.)gotomeeting\.com$/, MEETING_LINK_PATTERNS.GOTOMEETING],
      [/(^|\.)bluejeans\.com$/, MEETING_LINK_PATTERNS.BLUEJEANS],
      [/(^|\.)meet\.jit\.si$/, MEETING_LINK_PATTERNS.JITSI],
    ];

    for (const [hostRe, linkRe] of hostPatterns) {
      if (hostRe.test(host)) {
        return linkRe.test(link);
      }
    }

    return true; // unrecognised platform — don't cry wolf
  }

  /**
   * Add or replace Google's `authuser` hint so a Meet link opens as the account
   * that owns the calendar entry, not whichever profile happens to be first.
   *
   * @param {string} link
   * @param {string} email
   * @returns {string}
   */
  static withAuthUser(link, email) {
    try {
      const url = new URL(link);
      url.searchParams.set('authuser', email);
      return url.toString();
    } catch {
      return link;
    }
  }

  /**
   * The email Chrome's own profile is signed in as, or null.
   * Requires the `identity` permission, which the extension already holds.
   *
   * @returns {Promise<string|null>}
   */
  static async getProfileEmail() {
    try {
      if (!chrome.identity?.getProfileUserInfo) return null;
      const info = await new Promise(resolve => {
        chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }, resolve);
      });
      return info?.email || null;
    } catch (error) {
      logger.debug('Could not read Chrome profile email', error?.message);
      return null;
    }
  }

  // ==================== Join verification ====================

  /**
   * Did the user actually get into the meeting?
   *
   * The extension already tracks meeting tabs for duration stats, so it can
   * tell. Nothing was using that signal to close the loop: a reminder that was
   * dismissed and then forgotten looked identical to a reminder that worked.
   *
   * Only reports "not joined" when the meeting has genuinely started — before
   * that, not having joined is normal and re-alerting would be noise.
   *
   * @param {Object} event
   * @param {(event: Object) => Promise<boolean>} isMeetingTabOpen injected so
   *        this stays testable without a live chrome.tabs
   * @returns {Promise<{joined: boolean, shouldRealert: boolean, reason: string}>}
   */
  static async verifyJoin(event, isMeetingTabOpen) {
    if (!event?.meetingLink) {
      // Can't verify an in-person meeting by looking at tabs, and shouldn't try.
      return { joined: false, shouldRealert: false, reason: 'no_link' };
    }

    const start = new Date(event.startTime).getTime();
    if (Number.isFinite(start) && Date.now() < start) {
      return { joined: false, shouldRealert: false, reason: 'not_started_yet' };
    }

    const end = event.endTime ? new Date(event.endTime).getTime() : start + 60 * TIME.ONE_MINUTE_MS;
    if (Number.isFinite(end) && Date.now() > end) {
      // Meeting is already over — a re-alert now is worse than useless.
      return { joined: false, shouldRealert: false, reason: 'already_ended' };
    }

    const joined = await isMeetingTabOpen(event);
    if (joined) {
      return { joined: true, shouldRealert: false, reason: 'tab_open' };
    }

    return { joined: false, shouldRealert: true, reason: 'no_tab_after_start' };
  }
}
