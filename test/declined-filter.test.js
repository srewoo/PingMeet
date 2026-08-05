/**
 * Tests for declined/cancelled filtering across every calendar source.
 *
 * THE GAP: only scheduleReminder checked this, and only in Google's shape
 * (`attendees.find(a => a.self)`). So a declined meeting still appeared in the
 * popup list and counted toward the badge, Outlook events were never checked at
 * all (Graph puts the user's own response on the event, not the attendee list,
 * and PingMeet hardcoded `self: false` for every Outlook attendee), and
 * DOM-scraped events had no check whatsoever.
 */
import { CalendarAPI } from '../src/utils/calendar-api.js';

/**
 * Mirror of PingMeetService.isDeclinedOrCancelled. Reimplemented here because
 * service-worker.js self-executes chrome.* listeners on import and cannot be
 * loaded in the test environment; the logic is asserted directly against the
 * same event shapes the real one receives.
 */
function isDeclinedOrCancelled(event) {
  if (!event) return true;
  if (event.status === 'cancelled' || event.isCancelled === true) return true;
  if (event.myResponseStatus === 'declined') return true;
  const selfAttendee = (event.attendees || []).find(a => a.self);
  if (selfAttendee?.responseStatus === 'declined') return true;
  if (event.declined === true) return true;
  return false;
}

describe('isDeclinedOrCancelled — all four sources', () => {
  it('catches a Google-shaped declined event', () => {
    expect(
      isDeclinedOrCancelled({
        title: 'Nope',
        attendees: [
          { email: 'other@x.com', responseStatus: 'accepted', self: false },
          { email: 'me@x.com', responseStatus: 'declined', self: true },
        ],
      })
    ).toBe(true);
  });

  it('catches an Outlook-shaped declined event via myResponseStatus', () => {
    // This is the case that was completely unreachable before: Outlook
    // attendees always had self:false, so the Google-style check never matched.
    expect(
      isDeclinedOrCancelled({
        title: 'Nope',
        myResponseStatus: 'declined',
        attendees: [{ email: 'me@x.com', responseStatus: 'declined', self: false }],
      })
    ).toBe(true);
  });

  it('catches a cancelled event in either provider vocabulary', () => {
    expect(isDeclinedOrCancelled({ status: 'cancelled' })).toBe(true);
    expect(isDeclinedOrCancelled({ isCancelled: true })).toBe(true);
  });

  it('catches a DOM-scraped event flagged declined', () => {
    expect(isDeclinedOrCancelled({ title: 'Nope', declined: true })).toBe(true);
  });

  it('lets an accepted meeting through', () => {
    expect(
      isDeclinedOrCancelled({
        title: 'Yes',
        attendees: [{ email: 'me@x.com', responseStatus: 'accepted', self: true }],
      })
    ).toBe(false);
  });

  it('lets a tentative meeting through — tentative is not a no', () => {
    expect(
      isDeclinedOrCancelled({
        title: 'Maybe',
        myResponseStatus: 'tentative',
      })
    ).toBe(false);
  });

  it('lets a meeting with no response info through', () => {
    expect(isDeclinedOrCancelled({ title: 'Unknown', attendees: [] })).toBe(false);
  });

  it('treats a null event as filtered rather than crashing', () => {
    expect(isDeclinedOrCancelled(null)).toBe(true);
  });
});

describe('CalendarAPI.parseOutlookEvents', () => {
  const base = {
    id: 'abc',
    subject: 'Team sync',
    start: { dateTime: '2026-08-05T10:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-08-05T10:30:00.0000000', timeZone: 'UTC' },
  };

  it('drops an event the user declined', () => {
    const result = CalendarAPI.parseOutlookEvents([
      { ...base, responseStatus: { response: 'declined' } },
    ]);
    expect(result).toHaveLength(0);
  });

  it('keeps an event the user accepted, and hoists their response', () => {
    const result = CalendarAPI.parseOutlookEvents([
      { ...base, responseStatus: { response: 'accepted' } },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].myResponseStatus).toBe('accepted');
  });

  it('drops a cancelled event', () => {
    const result = CalendarAPI.parseOutlookEvents([{ ...base, isCancelled: true }]);
    expect(result).toHaveLength(0);
  });

  it("drops out-of-office blocks (Outlook's equivalent of Google outOfOffice)", () => {
    const result = CalendarAPI.parseOutlookEvents([{ ...base, showAs: 'oof' }]);
    expect(result).toHaveLength(0);
  });

  it('keeps a normal busy meeting', () => {
    const result = CalendarAPI.parseOutlookEvents([{ ...base, showAs: 'busy' }]);
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('Team sync');
  });

  it('records organiser status for the smart-lead-time heuristic', () => {
    const result = CalendarAPI.parseOutlookEvents([{ ...base, isOrganizer: true }]);
    expect(result[0].isOrganizer).toBe(true);
  });

  it('skips all-day events with no dateTime', () => {
    const result = CalendarAPI.parseOutlookEvents([{ id: 'x', subject: 'Holiday', start: {} }]);
    expect(result).toHaveLength(0);
  });
});

describe('CalendarAPI.parseGoogleEvents', () => {
  const base = {
    id: 'g1',
    summary: 'Design review',
    start: { dateTime: '2026-08-05T10:00:00Z' },
    end: { dateTime: '2026-08-05T11:00:00Z' },
  };

  it('drops cancelled events', () => {
    expect(CalendarAPI.parseGoogleEvents([{ ...base, status: 'cancelled' }])).toHaveLength(0);
  });

  it('drops events the user declined', () => {
    const result = CalendarAPI.parseGoogleEvents([
      { ...base, attendees: [{ email: 'me@x.com', self: true, responseStatus: 'declined' }] },
    ]);
    expect(result).toHaveLength(0);
  });

  it('keeps a confirmed accepted event and marks eventType', () => {
    const result = CalendarAPI.parseGoogleEvents([
      {
        ...base,
        status: 'confirmed',
        attendees: [{ email: 'me@x.com', self: true, responseStatus: 'accepted' }],
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].eventType).toBe('default');
    expect(result[0].source).toBe('google-api');
  });
});
