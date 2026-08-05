/**
 * Tests for calendar-list deduplication.
 *
 * THE BUG (visible in the popup screenshot): Google returns two calendars named
 * identically — the public "Holidays in India" feed plus a Workspace-provisioned
 * copy. The picker rendered two indistinguishable checkboxes, users ticked both,
 * and every holiday produced TWO reminders. deduplicateStoredEvents() in the
 * service worker existed only to mop this up downstream.
 */
import { CalendarAPI } from '../src/utils/calendar-api.js';

describe('CalendarAPI.dedupeCalendars', () => {
  it('collapses duplicate holiday feeds with identical names', () => {
    const input = [
      { id: 'user@example.com', summary: 'user@example.com', primary: true, accessRole: 'owner' },
      {
        id: 'en.indian#holiday@group.v.calendar.google.com',
        summary: 'Holidays in India',
        primary: false,
        accessRole: 'reader',
      },
      {
        id: 'c_abc123#holiday@group.v.calendar.google.com',
        summary: 'Holidays in India',
        primary: false,
        accessRole: 'reader',
      },
    ];

    const result = CalendarAPI.dedupeCalendars(input);

    expect(result).toHaveLength(2);
    const holidays = result.filter(c => c.summary === 'Holidays in India');
    expect(holidays).toHaveLength(1);
  });

  it('always keeps the primary calendar untouched', () => {
    const input = [
      { id: 'me@x.com', summary: 'Work', primary: true, accessRole: 'owner' },
      { id: 'other', summary: 'Work', primary: false, accessRole: 'reader' },
    ];

    const result = CalendarAPI.dedupeCalendars(input);
    const primary = result.find(c => c.primary);
    expect(primary).toBeDefined();
    expect(primary.summary).toBe('Work'); // not renamed or suffixed
  });

  it('keeps genuinely distinct same-name calendars but disambiguates the label', () => {
    // Two calendars the user actually owns/writes to that happen to share a
    // name. Collapsing them would lose real meetings, so keep both — but the
    // user must be able to tell them apart.
    const input = [
      {
        id: 'team-a@group.calendar.google.com',
        summary: 'Standup',
        primary: false,
        accessRole: 'owner',
      },
      {
        id: 'team-b@group.calendar.google.com',
        summary: 'Standup',
        primary: false,
        accessRole: 'writer',
      },
    ];

    const result = CalendarAPI.dedupeCalendars(input);

    expect(result).toHaveLength(2);
    const labels = result.map(c => c.summary);
    expect(new Set(labels).size).toBe(2); // labels are now distinguishable
    expect(labels.every(l => l.startsWith('Standup'))).toBe(true);
  });

  it('leaves a list with no duplicates completely alone', () => {
    const input = [
      { id: 'a', summary: 'Work', primary: true, accessRole: 'owner' },
      { id: 'b', summary: 'Personal', primary: false, accessRole: 'owner' },
      { id: 'c', summary: 'Holidays in India', primary: false, accessRole: 'reader' },
    ];

    const result = CalendarAPI.dedupeCalendars(input);
    expect(result).toHaveLength(3);
    expect(result.map(c => c.summary).sort()).toEqual(['Holidays in India', 'Personal', 'Work']);
  });

  it('handles an empty list', () => {
    expect(CalendarAPI.dedupeCalendars([])).toEqual([]);
  });

  it('prefers the stronger access role when collapsing read-only duplicates', () => {
    const input = [
      {
        id: 'x#holiday@group.v.calendar.google.com',
        summary: 'Company Holidays',
        primary: false,
        accessRole: 'freeBusyReader',
      },
      {
        id: 'y#holiday@group.v.calendar.google.com',
        summary: 'Company Holidays',
        primary: false,
        accessRole: 'reader',
      },
    ];

    const result = CalendarAPI.dedupeCalendars(input);
    expect(result).toHaveLength(1);
    expect(result[0].accessRole).toBe('reader');
  });
});
