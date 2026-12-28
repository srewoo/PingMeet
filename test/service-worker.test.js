/**
 * Runs the real service worker against an in-memory Chrome.
 *
 * Earlier suites copied worker logic into the test file, so they kept passing
 * while the worker itself was dropping reminders.
 *
 * @jest-environment node
 */
import { jest } from '@jest/globals';
import { createFakeChrome } from './helpers/fake-chrome.js';

const MIN = 60_000;
const env = createFakeChrome();
global.chrome = env.chrome;

let sw, CalendarAPI, NotificationManager, EventSync, key;

const send = message =>
  new Promise(resolve => env.listeners.message(message, {}, resolve) || resolve(undefined));
const settle = async () => {
  await EventSync.queue;
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
};
const meeting = (title, inMinutes, extra = {}) => ({
  id: `id-${title}`,
  title,
  startTime: new Date(Date.now() + inMinutes * MIN).toISOString(),
  endTime: new Date(Date.now() + (inMinutes + 30) * MIN).toISOString(),
  meetingLink: 'https://meet.google.com/abc-defg-hij',
  source: 'google-api',
  ...extra,
});
const titles = () => (env.stores.local.events || []).map(e => e.title).sort();
const connect = conns => {
  env.stores.local.calendarConnection = conns;
};

beforeAll(async () => {
  global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  sw = await import('../src/background/service-worker.js');
  ({ CalendarAPI } = await import('../src/utils/calendar-api.js'));
  ({ NotificationManager } = await import('../src/background/notification-manager.js'));
  ({ EventSync } = await import('../src/background/event-sync.js'));
  ({ meetingKeyFor: key } = sw);
  NotificationManager.sleep = async () => {};
});

beforeEach(async () => {
  await settle();
  for (const store of Object.values(env.stores))
    for (const k of Object.keys(store)) delete store[k];
  env.alarms.clear();
  env.tabs.length = 0;
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('schedule ingestion', () => {
  test('a Google Calendar tab does not wipe a connected Google account', async () => {
    connect({ google: { connected: true } });
    await EventSync.ingest([meeting('Planning', 60)], { authoritativeFor: ['google'] });
    await send({
      type: 'CALENDAR_EVENTS',
      events: [meeting('Scraped', 90, { source: 'google-dom' })],
    });
    expect(titles()).toEqual(['Planning']);
    expect([...env.alarms.keys()].some(n => n.startsWith('meeting_planning'))).toBe(true);
  });

  test('an Outlook tab adds to Google events instead of replacing them', async () => {
    connect({ google: { connected: true } });
    await EventSync.ingest([meeting('Planning', 60)], { authoritativeFor: ['google'] });
    await send({
      type: 'CALENDAR_EVENTS',
      events: [meeting('Client call', 90, { source: 'outlook-dom' })],
    });
    expect(titles()).toEqual(['Client call', 'Planning']);
  });

  test('one provider failing leaves its meetings alone', async () => {
    connect({ google: { connected: true }, outlook: { connected: true } });
    await EventSync.ingest([meeting('Outlook one', 60, { source: 'outlook-api' })], {
      authoritativeFor: ['outlook'],
    });
    jest
      .spyOn(CalendarAPI, 'fetchGoogleEvents')
      .mockResolvedValue({ success: true, events: [meeting('Google one', 70)] });
    jest
      .spyOn(CalendarAPI, 'fetchOutlookEvents')
      .mockResolvedValue({ success: false, error: '503', events: [] });
    await EventSync.syncFromAPI();
    expect(titles()).toEqual(['Google one', 'Outlook one']);
  });

  test('cancelling the only meeting clears it and its alarms', async () => {
    connect({ google: { connected: true } });
    await EventSync.ingest([meeting('Only one', 60)], { authoritativeFor: ['google'] });
    jest.spyOn(CalendarAPI, 'fetchGoogleEvents').mockResolvedValue({ success: true, events: [] });
    await EventSync.syncFromAPI();
    expect(titles()).toEqual([]);
    expect(env.alarms.size).toBe(0);
  });

  test('disconnecting an account drops its meetings', async () => {
    await EventSync.ingest([meeting('Planning', 60)], { authoritativeFor: ['google'] });
    await send({ type: 'CALENDAR_DISCONNECTED', provider: 'google' });
    expect(titles()).toEqual([]);
  });

  test('viewing another week keeps this week’s scraped meetings', async () => {
    const dom = { source: 'google-dom' };
    await EventSync.ingest([meeting('Today', 60, dom)]);
    await EventSync.ingest([meeting('Tomorrow', 60 + 24 * 60, dom)]);
    expect(titles()).toEqual(['Today', 'Tomorrow']);
  });

  test('an event with no title does not lose the rest of the batch', async () => {
    await EventSync.ingest([
      meeting('Fine', 60, { source: 'google-dom' }),
      { ...meeting('x', 80, { source: 'google-dom' }), title: undefined },
    ]);
    expect(titles()).toEqual(['Fine', 'Untitled meeting']);
  });
});

describe('reminder timing', () => {
  test('a meeting added inside its lead time is reminded once, straight away', async () => {
    const deliver = jest.spyOn(NotificationManager, 'triggerAttention').mockResolvedValue();
    const soon = meeting('Quick one', 1);
    await EventSync.ingest([soon], { authoritativeFor: ['google'] });
    await settle();
    await EventSync.ingest([soon], { authoritativeFor: ['google'] });
    await settle();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test('changing the lead time re-times a scheduled reminder', async () => {
    const m = meeting('Planning', 60);
    await EventSync.ingest([m], { authoritativeFor: ['google'] });
    const before = env.alarms.get(key(m)).scheduledTime;
    await chrome.storage.sync.set({ settings: { reminderMinutes: 10 } });
    await settle();
    expect(before - env.alarms.get(key(m)).scheduledTime).toBe(8 * MIN);
  });

  test('a changed join link reaches the scheduled reminder', async () => {
    const m = meeting('Planning', 60);
    await EventSync.ingest([m], { authoritativeFor: ['google'] });
    const meetingLink = 'https://meet.google.com/new-link-now';
    await EventSync.ingest([{ ...m, meetingLink }], { authoritativeFor: ['google'] });
    expect(env.stores.local[`alarm_${key(m)}`].meetingLink).toBe(meetingLink);
  });

  test('snooze all never lands after the meeting starts, and survives a sync', async () => {
    const m = meeting('Planning', 10);
    await EventSync.ingest([m], { authoritativeFor: ['google'] });
    await send({ type: 'SNOOZE_ALL', minutes: 15 });
    const start = new Date(m.startTime).getTime();
    expect(env.alarms.get(key(m)).scheduledTime).toBe(start - MIN);
    await EventSync.ingest([m], { authoritativeFor: ['google'] });
    expect(env.alarms.get(key(m)).scheduledTime).toBe(start - MIN);
  });

  test('the join check runs after the meeting starts', async () => {
    jest.spyOn(NotificationManager, 'triggerAttention').mockResolvedValue();
    const m = meeting('Planning', 2);
    await sw.deliverReminder(m);
    const check = env.alarms.get(`joincheck_${key(m)}`);
    expect(check.scheduledTime).toBeGreaterThan(new Date(m.startTime).getTime());
  });
});

describe('join check', () => {
  const run = async m => {
    env.stores.local[`alarm_joincheck_${key(m)}`] = m;
    await sw.handleAlarm({ name: `joincheck_${key(m)}` });
  };

  test('alerts when nobody joined', async () => {
    const alert = jest.spyOn(NotificationManager, 'triggerAttention').mockResolvedValue();
    await run(meeting('Missed', -2));
    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ _isRealert: true, _quiet: false })
    );
  });

  test('stays quiet after joining from any PingMeet button', async () => {
    const alert = jest.spyOn(NotificationManager, 'triggerAttention').mockResolvedValue();
    const m = meeting('Joined', -2);
    await send({ type: 'JOIN_MEETING', event: m });
    env.tabs.length = 0; // the tab handed over to a desktop app and closed
    await run(m);
    expect(alert).not.toHaveBeenCalled();
  });

  test('only whispers when the user may be in the Zoom app', async () => {
    const alert = jest.spyOn(NotificationManager, 'triggerAttention').mockResolvedValue();
    await run(meeting('Zoomy', -2, { meetingLink: 'https://acme.zoom.us/j/98765432100' }));
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ _quiet: true }));
  });
});

describe('notifications', () => {
  test('Join now opens the meeting and counts the time', async () => {
    const m = meeting('Planning', 2);
    await sw.deliverReminder(m);
    env.tabs.length = 0;
    chrome.tabs.create.mockClear();
    await sw.handleNotificationClick(`pingmeet_${m.id}`);
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: m.meetingLink, active: true });
    expect(env.stores.local.active_meeting.eventId).toBe(m.id);
  });

  test('quiet mode holds even when the user looks idle', async () => {
    chrome.idle = { queryState: (_t, cb) => cb('idle') };
    env.stores.sync.settings = { dndUntil: Date.now() + 60 * MIN };
    await NotificationManager.triggerAttention(meeting('Planning', 2));
    expect(chrome.notifications.create).toHaveBeenCalledTimes(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
    delete chrome.idle;
  });
});

describe('declining', () => {
  test('answers on the event’s own calendar and clears everything local', async () => {
    const decline = jest
      .spyOn(CalendarAPI, 'declineGoogleEvent')
      .mockResolvedValue({ success: true });
    const m = meeting('Planning', 60, { calendarId: 'team@group.calendar.google.com' });
    await EventSync.ingest([m], { authoritativeFor: ['google'] });
    const reply = await send({ type: 'DECLINE_MEETING', eventId: m.id });
    expect(decline).toHaveBeenCalledWith(m.id, 'team@group.calendar.google.com');
    expect(reply).toMatchObject({ declined: true, rsvp: true });
    expect(titles()).toEqual([]);
    expect(env.alarms.size).toBe(0);
  });

  test('a declined scraped meeting does not come back on the next read', async () => {
    const m = meeting('Planning', 60, { source: 'google-dom' });
    await EventSync.ingest([m]);
    const reply = await send({ type: 'DECLINE_MEETING', eventId: m.id });
    expect(reply.rsvp).toBe(false);
    await EventSync.ingest([m]);
    expect(titles()).toEqual([]);
  });
});

describe('caption capture', () => {
  const other = { id: 8, url: 'https://meet.google.com/zzz-yyyy-xxx' };

  beforeEach(() => {
    env.stores.sync.settings = { captureCaptions: true };
    env.stores.local.aiApiKey = { apiKey: 'k', provider: 'openai' };
  });

  test('approving a meeting starts only that meeting’s tab', async () => {
    const m = meeting('Standup', -1);
    env.stores.local.events = [m];
    env.tabs.push({ id: 7, url: m.meetingLink }, other);
    await send({ type: 'APPROVE_CAPTURE', meetingKey: key(m) });
    const started = chrome.tabs.sendMessage.mock.calls
      .filter(([, msg]) => msg.type === 'CAPTURE_START')
      .map(([id]) => id);
    expect(started).toEqual([7]);
  });

  test('stopping from the popup stops the tab and beats standing consent', async () => {
    const m = meeting('Standup', -1);
    env.stores.local.events = [m];
    env.stores.local.captureConsent = { mode: 'always', approved: {} };
    env.stores.local.activeCaptureSessions = { 7: { meetingKey: key(m) } };
    await send({ type: 'CAPTURE_STOP_REQUESTED', meetingKey: key(m) });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'CAPTURE_STOP' });
    const reply = await send({
      type: 'CAPTION_SEGMENTS',
      meetingKey: key(m),
      segments: [{ text: 'still talking' }],
    });
    expect(reply).toEqual({ stored: 0, revoked: true });
  });
});

describe('startup', () => {
  test('waking the worker does not restart the periodic countdowns', async () => {
    env.listeners.startup();
    await settle();
    await new Promise(r => setImmediate(r));
    expect(env.alarms.has('CALENDAR_API_SYNC')).toBe(true);
    chrome.alarms.create.mockClear();
    env.listeners.startup();
    await settle();
    const recreated = chrome.alarms.create.mock.calls.map(c => c[0]);
    expect(recreated).not.toContain('CALENDAR_API_SYNC');
  });

  test('every listener is registered synchronously on load', () => {
    for (const name of ['message', 'alarm', 'tabRemoved', 'tabUpdated', 'notificationClick']) {
      expect(typeof env.listeners[name]).toBe('function');
    }
  });
});
