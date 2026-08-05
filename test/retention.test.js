/**
 * Tests for unified data retention.
 *
 * Three of these lock down real leaks found while auditing every storage key:
 *
 *  1. `meeting_durations` pruned only inside recordMeeting(), so the cleanup was
 *     write-triggered — a user who stopped having meetings kept the history forever.
 *  2. `alarm_*` payloads (full event objects with attendee names and emails) were
 *     only deleted when their alarm fired; any alarm that never fired orphaned
 *     its payload permanently.
 *  3. `captureConsent.approved` grew one entry per approved meeting and was never
 *     cleaned, so consent grants outlived the meetings they applied to.
 */
import { jest } from '@jest/globals';
import { Retention } from '../src/utils/retention.js';

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = n => Date.now() - n * DAY;
const isoDaysAgo = n => new Date(daysAgo(n)).toISOString();

function installStorage(initial = {}, settings = { dataRetentionDays: 30 }) {
  const store = JSON.parse(JSON.stringify(initial));

  global.chrome.storage.local.get = jest.fn(keys => {
    if (keys === null || keys === undefined) return Promise.resolve({ ...store });
    if (typeof keys === 'string') return Promise.resolve({ [keys]: store[keys] });
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) out[k] = store[k];
      return Promise.resolve(out);
    }
    return Promise.resolve({ ...store });
  });
  global.chrome.storage.local.set = jest.fn(d => {
    Object.assign(store, JSON.parse(JSON.stringify(d)));
    return Promise.resolve();
  });
  global.chrome.storage.local.remove = jest.fn(keys => {
    for (const k of [].concat(keys)) delete store[k];
    return Promise.resolve();
  });
  global.chrome.storage.sync.get = jest.fn(() => Promise.resolve({ settings }));
  global.chrome.alarms.getAll = jest.fn(() => Promise.resolve([]));
  global.chrome.alarms.clear = jest.fn(() => Promise.resolve(true));

  return store;
}

describe('Retention.getRetentionDays', () => {
  afterEach(() => jest.clearAllMocks());

  it('defaults to 30 days', async () => {
    installStorage({}, {});
    expect(await Retention.getRetentionDays()).toBe(30);
  });

  it('honours a valid configured window', async () => {
    installStorage({}, { dataRetentionDays: 7 });
    expect(await Retention.getRetentionDays()).toBe(7);
  });

  it('honours 0 as "never delete" rather than treating it as unset', async () => {
    installStorage({}, { dataRetentionDays: 0 });
    expect(await Retention.getRetentionDays()).toBe(0);
  });

  it('falls back to 30 for a nonsense value', async () => {
    installStorage({}, { dataRetentionDays: 4242 });
    expect(await Retention.getRetentionDays()).toBe(30);
    installStorage({}, { dataRetentionDays: -5 });
    expect(await Retention.getRetentionDays()).toBe(30);
  });
});

describe('Retention.sweep — recaps', () => {
  afterEach(() => jest.clearAllMocks());

  it('deletes recaps older than the window and keeps newer ones', async () => {
    const store = installStorage({
      meetingRecaps: [
        { meetingKey: 'old', generatedAt: daysAgo(45) },
        { meetingKey: 'edge', generatedAt: daysAgo(31) },
        { meetingKey: 'recent', generatedAt: daysAgo(3) },
      ],
    });

    const result = await Retention.sweep();
    expect(result.removed.recaps).toBe(2);
    expect(store.meetingRecaps.map(r => r.meetingKey)).toEqual(['recent']);
  });

  it('respects a shorter 7-day window', async () => {
    const store = installStorage(
      { meetingRecaps: [{ meetingKey: 'a', generatedAt: daysAgo(10) }] },
      { dataRetentionDays: 7 }
    );
    await Retention.sweep();
    expect(store.meetingRecaps).toEqual([]);
  });
});

describe('Retention.sweep — meeting duration history (leak #1)', () => {
  afterEach(() => jest.clearAllMocks());

  it('deletes duration records older than the window on a SCHEDULE, not only on write', async () => {
    // The bug: the only prune lived inside recordMeeting(). Stop having meetings
    // and nothing ever ran.
    const store = installStorage({
      meeting_durations: [
        { title: 'Ancient', startTime: isoDaysAgo(200), durationMinutes: 30 },
        { title: 'Old', startTime: isoDaysAgo(40), durationMinutes: 30 },
        { title: 'Recent', startTime: isoDaysAgo(2), durationMinutes: 30 },
      ],
    });

    const result = await Retention.sweep();
    expect(result.removed.durations).toBe(2);
    expect(store.meeting_durations.map(d => d.title)).toEqual(['Recent']);
  });
});

describe('Retention.sweep — orphaned alarm payloads (leak #2)', () => {
  afterEach(() => jest.clearAllMocks());

  it('deletes event payloads whose meeting is past the window', async () => {
    // These hold attendee names and emails, and were only removed when the
    // alarm fired.
    const store = installStorage({
      alarm_meeting_old_1: {
        title: 'Old standup',
        startTime: isoDaysAgo(60),
        attendees: [{ email: 'someone@corp.com' }],
      },
      alarm_meeting_recent_2: { title: 'Tomorrow', startTime: isoDaysAgo(-1) },
    });

    const result = await Retention.sweep();
    expect(result.removed.orphanedEventPayloads).toBe(1);
    expect(store.alarm_meeting_old_1).toBeUndefined();
    expect(store.alarm_meeting_recent_2).toBeDefined();
  });

  it('deletes a payload with no live alarm whose meeting has already started', async () => {
    const store = installStorage({
      alarm_meeting_orphan_3: { title: 'Cancelled', startTime: isoDaysAgo(1) },
      alarm_meeting_live_4: { title: 'Scheduled', startTime: isoDaysAgo(-1) },
    });
    // Only the future meeting still has an alarm.
    global.chrome.alarms.getAll = jest.fn(() =>
      Promise.resolve([{ name: 'meeting_live_4', scheduledTime: Date.now() + DAY }])
    );

    const result = await Retention.sweep();
    expect(result.removed.orphanedEventPayloads).toBe(1);
    expect(store.alarm_meeting_orphan_3).toBeUndefined();
    expect(store.alarm_meeting_live_4).toBeDefined();
  });

  it('keeps a past-but-still-alarmed payload (a snoozed reminder)', async () => {
    const store = installStorage({
      alarm_meeting_snoozed_5: { title: 'Snoozed', startTime: isoDaysAgo(0.01) },
    });
    global.chrome.alarms.getAll = jest.fn(() =>
      Promise.resolve([{ name: 'meeting_snoozed_5', scheduledTime: Date.now() + 60_000 }])
    );

    await Retention.sweep();
    expect(store.alarm_meeting_snoozed_5).toBeDefined();
  });
});

describe('Retention.sweep — stale capture consent (leak #3)', () => {
  afterEach(() => jest.clearAllMocks());

  it('drops per-meeting approvals older than the window', async () => {
    // A consent grant should not outlive the meeting it was given for.
    const store = installStorage({
      captureConsent: {
        mode: 'ask',
        approved: { oldMeeting: daysAgo(60), recentMeeting: daysAgo(1) },
      },
    });

    const result = await Retention.sweep();
    expect(result.removed.consentGrants).toBe(1);
    expect(Object.keys(store.captureConsent.approved)).toEqual(['recentMeeting']);
  });

  it('leaves the consent MODE alone — that is a user preference, not data', async () => {
    const store = installStorage({
      captureConsent: { mode: 'always', approved: { old: daysAgo(60) } },
    });
    await Retention.sweep();
    expect(store.captureConsent.mode).toBe('always');
  });
});

describe('Retention.sweep — other stores', () => {
  afterEach(() => jest.clearAllMocks());

  it('drops past events beyond the window', async () => {
    const store = installStorage({
      events: [
        { title: 'Old', startTime: isoDaysAgo(60), endTime: isoDaysAgo(60) },
        { title: 'Upcoming', startTime: isoDaysAgo(-1), endTime: isoDaysAgo(-1) },
      ],
    });
    const result = await Retention.sweep();
    expect(result.removed.pastEvents).toBe(1);
    expect(store.events.map(e => e.title)).toEqual(['Upcoming']);
  });

  it('prunes cached calendar events whose meetings have ended', async () => {
    const store = installStorage({
      googleEventCache: {
        primary: {
          old: { id: 'old', end: { dateTime: isoDaysAgo(50) } },
          recent: { id: 'recent', end: { dateTime: isoDaysAgo(1) } },
        },
      },
    });
    const result = await Retention.sweep();
    expect(result.removed.cachedCalendarEvents).toBe(1);
    expect(Object.keys(store.googleEventCache.primary)).toEqual(['recent']);
  });

  it('trims the reauth cadence history', async () => {
    const store = installStorage({
      authReauthHistory: { google: [{ at: daysAgo(90) }, { at: daysAgo(2) }] },
    });
    const result = await Retention.sweep();
    expect(result.removed.authHistory).toBe(1);
    expect(store.authReauthHistory.google).toHaveLength(1);
  });

  it('drops capture sessions left behind by dead tabs', async () => {
    const store = installStorage({
      activeCaptureSessions: {
        7: { meetingKey: 'm1', startedAt: daysAgo(45) },
        8: { meetingKey: 'm2', startedAt: daysAgo(1) },
      },
    });
    const result = await Retention.sweep();
    expect(result.removed.captureSessions).toBe(1);
    expect(Object.keys(store.activeCaptureSessions)).toEqual(['8']);
  });
});

describe('Retention.sweep — "never" mode', () => {
  afterEach(() => jest.clearAllMocks());

  it('keeps everything except transcripts when set to never', async () => {
    const store = installStorage(
      {
        meetingRecaps: [{ meetingKey: 'ancient', generatedAt: daysAgo(500) }],
        meeting_durations: [{ title: 'Ancient', startTime: isoDaysAgo(500) }],
      },
      { dataRetentionDays: 0 }
    );

    const result = await Retention.sweep();
    expect(result.skipped).toBe(true);
    expect(store.meetingRecaps).toHaveLength(1);
    expect(store.meeting_durations).toHaveLength(1);
  });

  it('still sweeps stale transcripts even in never mode', async () => {
    // Conversation text is not something to keep indefinitely by default, so its
    // own stricter rule applies regardless of this setting.
    const store = installStorage(
      {
        transcriptIndex: ['crashed'],
        transcript_crashed: {
          meetingKey: 'crashed',
          createdAt: daysAgo(2),
          updatedAt: daysAgo(2),
          segments: [{ text: 'private conversation' }],
        },
      },
      { dataRetentionDays: 0 }
    );

    const result = await Retention.sweep();
    expect(result.removed.transcripts).toBe(1);
    expect(store.transcript_crashed).toBeUndefined();
  });
});

describe('Retention.sweep — resilience and bookkeeping', () => {
  afterEach(() => jest.clearAllMocks());

  it('records the sweep so the UI can show that cleanup actually runs', async () => {
    const store = installStorage({
      meetingRecaps: [{ meetingKey: 'a', generatedAt: daysAgo(60) }],
    });
    await Retention.sweep();

    const last = store[Retention.LAST_SWEEP_KEY];
    expect(last).toBeDefined();
    expect(last.days).toBe(30);
    expect(last.removed.recaps).toBe(1);

    const viaApi = await Retention.getLastSweep();
    expect(viaApi.days).toBe(30);
  });

  it('does not abort the whole sweep when one target has malformed data', async () => {
    // A single bad record must not block all future cleanup.
    const store = installStorage({
      meetingRecaps: 'not-an-array',
      meeting_durations: [{ title: 'Old', startTime: isoDaysAgo(60) }],
    });

    const result = await Retention.sweep();
    // The healthy target still ran.
    expect(result.removed.durations).toBe(1);
    expect(store.meeting_durations).toEqual([]);
  });

  it('reports zero and writes nothing when everything is fresh', async () => {
    installStorage({
      meetingRecaps: [{ meetingKey: 'a', generatedAt: daysAgo(1) }],
      meeting_durations: [{ title: 'x', startTime: isoDaysAgo(1) }],
    });
    const result = await Retention.sweep();
    expect(result.total).toBe(0);
  });

  it('accepts an explicit days override', async () => {
    const store = installStorage({
      meetingRecaps: [{ meetingKey: 'a', generatedAt: daysAgo(10) }],
    });
    await Retention.sweep({ days: 7 });
    expect(store.meetingRecaps).toEqual([]);
  });
});

describe('Retention.purgeAllMeetingData', () => {
  afterEach(() => jest.clearAllMocks());

  it('removes every meeting store and clears meeting alarms', async () => {
    const store = installStorage({
      meetingRecaps: [{ meetingKey: 'a' }],
      meeting_durations: [{ title: 'x' }],
      events: [{ title: 'y' }],
      googleEventCache: { primary: {} },
      googleSyncState: { primary: {} },
      transcript_abc: { segments: [] },
      transcriptIndex: ['abc'],
      alarm_meeting_x_1: { title: 'payload' },
      activeCaptureSessions: { 7: {} },
      captureConsent: { mode: 'always', approved: { m1: 1 } },
    });
    global.chrome.alarms.getAll = jest.fn(() =>
      Promise.resolve([
        { name: 'meeting_x_1' },
        { name: 'preflight_meeting_x_1' },
        { name: 'CALENDAR_API_SYNC' },
      ])
    );

    const result = await Retention.purgeAllMeetingData();
    expect(result.removedKeys).toBeGreaterThan(0);

    for (const key of [
      'meetingRecaps',
      'meeting_durations',
      'events',
      'googleEventCache',
      'transcript_abc',
      'alarm_meeting_x_1',
      'activeCaptureSessions',
    ]) {
      expect(store[key]).toBeUndefined();
    }

    // Per-meeting grants go, but the user's mode preference stays.
    expect(store.captureConsent.approved).toEqual({});
    expect(store.captureConsent.mode).toBe('always');

    // Meeting alarms cleared; periodic infrastructure alarms untouched.
    const cleared = global.chrome.alarms.clear.mock.calls.map(c => c[0]);
    expect(cleared).toContain('meeting_x_1');
    expect(cleared).toContain('preflight_meeting_x_1');
    expect(cleared).not.toContain('CALENDAR_API_SYNC');
  });

  it('does NOT delete calendar credentials — this is "forget my meetings", not "log me out"', async () => {
    const store = installStorage({
      calendarConnection: { google: { connected: true, refreshToken: 'keep-me' } },
      calendarCredentials: { google: { clientId: 'cid' } },
      settings: { reminderMinutes: 5 },
      meetingRecaps: [{ meetingKey: 'a' }],
    });

    await Retention.purgeAllMeetingData();

    expect(store.calendarConnection.google.refreshToken).toBe('keep-me');
    expect(store.calendarCredentials).toBeDefined();
    expect(store.settings).toBeDefined();
  });
});
