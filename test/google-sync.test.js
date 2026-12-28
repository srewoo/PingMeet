/** Google sync against a scripted API: tokens, paging and failures. */
import { jest } from '@jest/globals';
import { createFakeChrome } from './helpers/fake-chrome.js';
import { CalendarAPI } from '../src/utils/calendar-api.js';

const item = (id, h) => ({
  id,
  summary: id,
  start: { dateTime: new Date(Date.now() + h * 3600_000).toISOString() },
  end: { dateTime: new Date(Date.now() + (h + 1) * 3600_000).toISOString() },
});
const ok = data => ({ ok: true, status: 200, data, authFailed: false });
const urls = () => CalendarAPI.authedFetch.mock.calls.map(([, url]) => new URL(url).searchParams);
const ids = r => r.events.map(e => e.id).sort();

beforeEach(() => {
  const env = createFakeChrome();
  global.chrome = env.chrome;
  env.stores.local.calendarConnection = { google: { connected: true } };
  jest.spyOn(CalendarAPI, 'authedFetch').mockReset();
});

test('the second sync asks only for changes and keeps what it already knew', async () => {
  CalendarAPI.authedFetch
    .mockResolvedValueOnce(ok({ items: [item('a', 1)], nextSyncToken: 't1' }))
    .mockResolvedValueOnce(ok({ items: [item('b', 2)], nextSyncToken: 't2' }));
  await CalendarAPI.fetchGoogleEvents();
  const second = await CalendarAPI.fetchGoogleEvents();
  expect(urls()[0].get('orderBy')).toBeNull();
  expect(urls()[1].get('syncToken')).toBe('t1');
  expect(urls()[1].get('timeMin')).toBeNull();
  expect(ids(second)).toEqual(['a', 'b']);
});

test('all pages are read', async () => {
  CalendarAPI.authedFetch
    .mockResolvedValueOnce(ok({ items: [item('a', 1)], nextPageToken: 'p2' }))
    .mockResolvedValueOnce(ok({ items: [item('b', 2)], nextSyncToken: 't' }));
  expect(ids(await CalendarAPI.fetchGoogleEvents())).toEqual(['a', 'b']);
  expect(urls()[1].get('pageToken')).toBe('p2');
});

test('a server error serves the last known events, and a cold failure is a failure', async () => {
  const down = { ok: false, status: 503, authFailed: false };
  CalendarAPI.authedFetch.mockResolvedValueOnce(down);
  expect((await CalendarAPI.fetchGoogleEvents()).success).toBe(false);

  CalendarAPI.authedFetch
    .mockResolvedValueOnce(ok({ items: [item('a', 1)], nextSyncToken: 't1' }))
    .mockResolvedValueOnce(down);
  await CalendarAPI.fetchGoogleEvents();
  const after = await CalendarAPI.fetchGoogleEvents();
  expect(after.success).toBe(true);
  expect(ids(after)).toEqual(['a']);
});
