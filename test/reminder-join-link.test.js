/**
 * Reported symptom: "the Join Meeting button on the reminder popup does not
 * open the meeting link in the browser".
 *
 * Cause: the background page builds the reminder URL as
 * `?event=${encodeURIComponent(JSON.stringify(event))}`, and the reminder read
 * it back with `decodeURIComponent(params.get('event'))`. URLSearchParams.get
 * already decodes, so the payload was decoded twice. Any percent-sequence in
 * the original data — every Teams join URL, an `authuser` with `+`/`@`, or a
 * description containing "50%" — was then corrupted or made JSON.parse throw,
 * leaving `this.event` null so Join silently just closed the window.
 */
import { parseEventParam, webOpenableUrl } from '../src/reminder/event-param.js';

/** Mirror of NotificationManager.showReminderWindow's encoding. */
function reminderSearch(event) {
  return `?event=${encodeURIComponent(JSON.stringify(event))}`;
}

describe('parseEventParam — reminder URL round-trip', () => {
  const TEAMS =
    'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0' +
    '?context=%7b%22Tid%22%3a%22t%22%2c%22Oid%22%3a%22o%22%7d';

  test.each([
    ['Teams link with percent-encoded JSON context', TEAMS],
    [
      'Meet link with encoded authuser',
      'https://meet.google.com/abc-defg-hij?authuser=a%2Bb%40x.com',
    ],
    ['Zoom link with pwd', 'https://us02web.zoom.us/j/123456789?pwd=Ab%2Fcd'],
    ['plain Meet link', 'https://meet.google.com/abc-defg-hij'],
  ])('preserves the meeting link exactly: %s', (_label, meetingLink) => {
    const event = { startTime: '2026-12-09T10:00:00Z', meetingLink };
    expect(parseEventParam(reminderSearch(event)).meetingLink).toBe(meetingLink);
  });

  test('a literal % in the description does not break parsing', () => {
    const event = {
      startTime: '2026-12-09T10:00:00Z',
      description: 'Target: 50% of pipeline',
      meetingLink: 'https://meet.google.com/abc-defg-hij',
    };
    expect(parseEventParam(reminderSearch(event))).toEqual(event);
  });

  test('throws when the event param is missing', () => {
    expect(() => parseEventParam('')).toThrow(/missing/i);
  });

  test('throws when startTime is missing', () => {
    expect(() => parseEventParam(reminderSearch({ title: 'x' }))).toThrow(/startTime/);
  });
});

describe('webOpenableUrl — only open links a tab can load', () => {
  test.each(['https://meet.google.com/abc-defg-hij', 'http://example.com/join'])(
    'accepts %s',
    link => {
      expect(webOpenableUrl(link)).toBe(new URL(link).href);
    }
  );

  test.each([
    'tel:+1-555-0100',
    'sip:room@example.com',
    'javascript:alert(1)',
    'meet.google.com/abc-defg-hij',
    '',
    null,
    undefined,
  ])('rejects %p', link => {
    expect(webOpenableUrl(link)).toBeNull();
  });
});
