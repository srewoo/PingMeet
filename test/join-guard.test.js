/**
 * Tests for the join-reliability features: smart lead time, join pre-flight,
 * and join verification.
 */
import { jest } from '@jest/globals';
import { JoinGuard } from '../src/background/join-guard.js';

const SETTINGS = {
  contextualLeadTime: true,
  travelBufferMinutes: 5,
};

function at(minutesFromNow) {
  return new Date(Date.now() + minutesFromNow * 60_000).toISOString();
}

describe('JoinGuard.computeLeadTime — smart lead time', () => {
  it('returns the base offset untouched when the feature is off', () => {
    const event = { title: 'X', startTime: at(60), location: 'Room 4' };
    const { minutes } = JoinGuard.computeLeadTime(event, [], { contextualLeadTime: false }, 2);
    expect(minutes).toBe(2);
  });

  it('adds travel buffer for a physical location', () => {
    const event = { title: 'Design review', startTime: at(60), location: 'Level 3, Room 4B' };
    const { minutes, reasons } = JoinGuard.computeLeadTime(event, [], SETTINGS, 2);
    expect(minutes).toBe(7); // 2 + 5
    expect(reasons.join()).toMatch(/physical location/);
  });

  it('does NOT add travel buffer when the location is a video link', () => {
    // The classic false positive: both providers dump join URLs into `location`.
    const event = {
      title: 'Sync',
      startTime: at(60),
      location: 'https://zoom.us/j/1234567890',
    };
    const { minutes } = JoinGuard.computeLeadTime(event, [], SETTINGS, 2);
    expect(minutes).toBe(2);
  });

  it('shrinks the lead time for a back-to-back meeting', () => {
    // Previous meeting ends 1 minute before this one starts. A 5-minute warning
    // would fire in the middle of that call.
    const target = { title: 'Second', startTime: at(30) };
    const prior = { title: 'First', startTime: at(-30), endTime: at(29) };

    const { minutes, reasons } = JoinGuard.computeLeadTime(target, [prior, target], SETTINGS, 5);

    expect(minutes).toBeLessThanOrEqual(1);
    expect(minutes).toBeGreaterThanOrEqual(1);
    expect(reasons.join()).toMatch(/back-to-back/);
  });

  it('leaves lead time alone when there is a comfortable gap', () => {
    const target = { title: 'Second', startTime: at(120) };
    const prior = { title: 'First', startTime: at(-60), endTime: at(-30) };

    const { minutes, reasons } = JoinGuard.computeLeadTime(target, [prior, target], SETTINGS, 5);

    expect(minutes).toBe(5);
    expect(reasons.join()).not.toMatch(/back-to-back/);
  });

  it('adds setup time when the user is the organiser', () => {
    const event = {
      title: 'All hands',
      startTime: at(60),
      isOrganizer: true,
    };
    const { minutes, reasons } = JoinGuard.computeLeadTime(event, [], SETTINGS, 2);
    expect(minutes).toBe(4); // 2 + 2
    expect(reasons.join()).toMatch(/organiser/);
  });

  it('never returns less than 1 minute or more than 60', () => {
    const tiny = JoinGuard.computeLeadTime({ startTime: at(10) }, [], SETTINGS, 0);
    expect(tiny.minutes).toBeGreaterThanOrEqual(1);

    const huge = JoinGuard.computeLeadTime(
      { startTime: at(600), location: 'Far away office' },
      [],
      { ...SETTINGS, travelBufferMinutes: 500 },
      100
    );
    expect(huge.minutes).toBeLessThanOrEqual(60);
  });

  it('survives an event with an unparseable start time', () => {
    const { minutes } = JoinGuard.computeLeadTime({ startTime: 'not-a-date' }, [], SETTINGS, 3);
    expect(minutes).toBe(3);
  });
});

describe('JoinGuard.isWellFormedMeetingLink', () => {
  it('accepts valid links for known platforms', () => {
    expect(JoinGuard.isWellFormedMeetingLink('https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(JoinGuard.isWellFormedMeetingLink('https://acme.zoom.us/j/98765432100')).toBe(true);
  });

  it('rejects a truncated Meet link', () => {
    // The kind of mangling that happens when a link is scraped from a
    // description or clipped by a calendar client.
    expect(JoinGuard.isWellFormedMeetingLink('https://meet.google.com/')).toBe(false);
  });

  it('rejects a Zoom link with no meeting id', () => {
    expect(JoinGuard.isWellFormedMeetingLink('https://acme.zoom.us/j/')).toBe(false);
  });

  it('rejects a non-URL', () => {
    expect(JoinGuard.isWellFormedMeetingLink('see calendar invite')).toBe(false);
  });

  it('passes through links for unrecognised platforms rather than crying wolf', () => {
    expect(JoinGuard.isWellFormedMeetingLink('https://internal.acme.dev/room/42')).toBe(true);
  });
});

describe('JoinGuard.withAuthUser', () => {
  it('adds the authuser hint so Meet opens as the right account', () => {
    const out = JoinGuard.withAuthUser('https://meet.google.com/abc-defg-hij', 'me@corp.com');
    expect(out).toContain('authuser=me%40corp.com');
  });

  it('replaces an existing authuser rather than duplicating it', () => {
    const out = JoinGuard.withAuthUser(
      'https://meet.google.com/abc-defg-hij?authuser=old@x.com',
      'new@corp.com'
    );
    expect(out).toContain('authuser=new%40corp.com');
    expect(out).not.toContain('old%40x.com');
  });

  it('returns the input unchanged if it is not a valid URL', () => {
    expect(JoinGuard.withAuthUser('nonsense', 'me@corp.com')).toBe('nonsense');
  });
});

describe('JoinGuard.preflight', () => {
  beforeEach(() => {
    global.chrome.identity = {
      getProfileUserInfo: jest.fn((_opts, cb) => cb({ email: 'personal@gmail.com', id: '1' })),
    };
  });

  afterEach(() => jest.clearAllMocks());

  it('passes silently for an in-person meeting with no link', async () => {
    const result = await JoinGuard.preflight({ title: 'Coffee' }, 'me@corp.com');
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('warns when Chrome is signed in as a different account than the calendar', async () => {
    // The single most common Meet failure: joining as the wrong profile and
    // landing in a "request to join" queue while everyone waits.
    const result = await JoinGuard.preflight(
      { title: 'Standup', meetingLink: 'https://meet.google.com/abc-defg-hij' },
      'me@corp.com'
    );

    expect(result.warnings.join(' ')).toMatch(/personal@gmail\.com/);
    expect(result.warnings.join(' ')).toMatch(/me@corp\.com/);
    expect(result.correctedLink).toContain('authuser=me%40corp.com');
  });

  it('does not warn when the accounts match', async () => {
    global.chrome.identity.getProfileUserInfo = jest.fn((_o, cb) =>
      cb({ email: 'me@corp.com', id: '1' })
    );

    const result = await JoinGuard.preflight(
      { title: 'Standup', meetingLink: 'https://meet.google.com/abc-defg-hij' },
      'me@corp.com'
    );

    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('warns about a malformed link', async () => {
    const result = await JoinGuard.preflight(
      { title: 'Broken', meetingLink: 'https://meet.google.com/' },
      'me@corp.com'
    );
    expect(result.linkOk).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/incomplete/i);
  });

  it('does not attempt account checks for non-Meet platforms', async () => {
    const result = await JoinGuard.preflight(
      { title: 'Zoom call', meetingLink: 'https://acme.zoom.us/j/98765432100' },
      'me@corp.com'
    );
    expect(result.warnings).toEqual([]);
    expect(result.correctedLink).toBeNull();
  });
});

describe('JoinGuard.verifyJoin', () => {
  const tabOpen = () => Promise.resolve(true);
  const tabClosed = () => Promise.resolve(false);

  it('does not re-alert before the meeting has started', async () => {
    const event = {
      title: 'Later',
      startTime: at(10),
      meetingLink: 'https://meet.google.com/a-b-c',
    };
    const result = await JoinGuard.verifyJoin(event, tabClosed);
    expect(result.shouldRealert).toBe(false);
    expect(result.reason).toBe('not_started_yet');
  });

  it('re-alerts when the meeting has started and no tab is open', async () => {
    const event = {
      title: 'Now',
      startTime: at(-2),
      endTime: at(28),
      meetingLink: 'https://meet.google.com/a-b-c',
    };
    const result = await JoinGuard.verifyJoin(event, tabClosed);
    expect(result.shouldRealert).toBe(true);
    expect(result.joined).toBe(false);
  });

  it('stays quiet when the user did join', async () => {
    const event = {
      title: 'Now',
      startTime: at(-2),
      endTime: at(28),
      meetingLink: 'https://meet.google.com/a-b-c',
    };
    const result = await JoinGuard.verifyJoin(event, tabOpen);
    expect(result.joined).toBe(true);
    expect(result.shouldRealert).toBe(false);
  });

  it('does not re-alert for a meeting that is already over', async () => {
    // Re-alerting after the fact is worse than useless.
    const event = {
      title: 'Done',
      startTime: at(-90),
      endTime: at(-60),
      meetingLink: 'https://meet.google.com/a-b-c',
    };
    const result = await JoinGuard.verifyJoin(event, tabClosed);
    expect(result.shouldRealert).toBe(false);
    expect(result.reason).toBe('already_ended');
  });

  it('does not try to verify an in-person meeting by looking at tabs', async () => {
    const event = { title: 'Room 4', startTime: at(-2) };
    const result = await JoinGuard.verifyJoin(event, tabClosed);
    expect(result.shouldRealert).toBe(false);
    expect(result.reason).toBe('no_link');
  });
});
