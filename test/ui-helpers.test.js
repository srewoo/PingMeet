import { jest } from '@jest/globals';
import { h, htmlToText } from '../src/ui/dom.js';
import { duration, pickHero, setLight, splitMinutes } from '../src/ui/scene.js';
import { composeUrl, recipientsOf } from '../src/reminder/compose.js';
import { parseEventsParam } from '../src/reminder/event-param.js';
import { fromDateKey, localDateKey } from '../src/utils/local-date.js';
import {
  extractMeetingCode,
  isMeetingUrl,
  isSameMeeting,
  platformForUrl,
} from '../src/utils/meeting-url.js';
import { MeetingMarks, meetingKeyFor } from '../src/utils/meeting-marks.js';
import { updateBadge } from '../src/background/badge.js';
import { createFakeChrome } from './helpers/fake-chrome.js';

const now = Date.now();
const ev = (id, from, to) => ({
  id,
  title: id,
  startTime: new Date(now + from * 60_000).toISOString(),
  endTime: new Date(now + to * 60_000).toISOString(),
});

describe('hero', () => {
  test('shows the next meeting, or the live one until the next is close', () => {
    expect(pickHero([ev('later', 90, 120), ev('soon', 30, 60)], now)).toMatchObject({
      mode: 'upcoming',
      minutes: 30,
      event: { id: 'soon' },
    });
    expect(pickHero([ev('live', -10, 20), ev('next', 20, 50)], now).event.id).toBe('live');
    expect(pickHero([ev('live', -10, 20), ev('next', 8, 50)], now).event.id).toBe('next');
    expect(pickHero([ev('over', -60, -30)], now).mode).toBe('clear');
  });

  test('light and sun follow the minutes left', () => {
    const scene = document.createElement('div');
    const read = m => {
      setLight(scene, m);
      return [scene.dataset.light, Number(scene.style.getPropertyValue('--sun'))];
    };
    expect(read(200)).toEqual(['day', 1]);
    expect(read(30)).toEqual(['late', 0.5]);
    expect(read(5)[0]).toBe('dusk');
    expect(read(-3)).toEqual(['dusk', 0]);
    expect(read(null)).toEqual(['day', 1]);
  });

  test('durations', () => {
    expect(splitMinutes(200)).toEqual([
      ['3', 'h'],
      ['20', 'min'],
    ]);
    expect([duration(45), duration(60), duration(90)]).toEqual(['45m', '1h', '1h 30m']);
  });
});

describe('invite text stays text', () => {
  test('h() never parses its children', () => {
    const el = h('p', { class: 'x', hidden: false }, '<img src=x>', null);
    expect(el.children).toHaveLength(0);
    expect(el.textContent).toBe('<img src=x>');
  });

  test('htmlToText keeps line breaks and drops markup', () => {
    expect(htmlToText('<p>One</p><p>Two<img src=x></p>')).toBe('One\n\nTwo'.replace('\n\n', '\n'));
    expect(htmlToText('5 < 6 people')).toBe('5 < 6 people');
  });

  test('a percent sign survives the summary window URL', () => {
    const search = `?events=${encodeURIComponent(JSON.stringify([{ title: '50% review %3a' }]))}`;
    expect(parseEventsParam(search)[0].title).toBe('50% review %3a');
    expect(parseEventsParam('')).toEqual([]);
  });
});

describe('email drafts', () => {
  test('go to the others, not to me or people who declined', () => {
    expect(
      recipientsOf({
        attendees: [
          { email: 'a+b@x.io' },
          { email: 'me@x.io', self: true },
          { email: 'no@x.io', responseStatus: 'declined' },
          { email: null },
        ],
      })
    ).toEqual(['a+b@x.io']);
  });

  test('addresses are encoded for each mail service', () => {
    const mail = { to: ['a+b@x.io', 'c@x.io'], subject: 'S & T', body: 'Hi' };
    expect(composeUrl('google', mail)).toContain('to=a%2Bb%40x.io%2Cc%40x.io&su=S%20%26%20T');
    expect(composeUrl('outlook', mail)).toContain('outlook.office.com');
  });
});

describe('dates and meeting links', () => {
  test('date keys use the local day in both directions', () => {
    const late = new Date(2026, 11, 28, 23, 59);
    expect(localDateKey(late)).toBe('2026-12-28');
    expect(localDateKey(fromDateKey('2026-12-28'))).toBe('2026-12-28');
  });

  test('platforms go by host, not by text in the URL', () => {
    expect(platformForUrl('https://acme.zoom.us/j/98765432100')).toBe('zoom');
    expect(isMeetingUrl('https://google.com/search?q=zoom.us')).toBe(false);
  });

  test('the same call is recognised after a redirect', () => {
    const link = 'https://acme.zoom.us/j/98765432100?pwd=x';
    expect(isSameMeeting('https://app.zoom.us/wc/98765432100/start', link)).toBe(true);
    expect(isSameMeeting('https://acme.zoom.us/j/11111111111', link)).toBe(false);
    expect(isSameMeeting('https://x.webex.com/meet/bob', 'https://x.webex.com/meet/alice')).toBe(
      false
    );
    expect(extractMeetingCode('https://meet.google.com/landing')).toBeNull();
  });
});

describe('marks and badge', () => {
  let env;
  beforeEach(() => {
    env = createFakeChrome();
    global.chrome = env.chrome;
  });

  test('two marks set at once are both kept, and old ones expire', async () => {
    const m = ev('Sync', 10, 40);
    const old = ev('Old', -5000, -4970);
    env.stores.local.meetingMarks = {
      [meetingKeyFor(old)]: { start: new Date(old.startTime).getTime(), joined: true },
    };
    await Promise.all([MeetingMarks.set(m, 'reminded'), MeetingMarks.set(m, 'joined')]);
    expect(await MeetingMarks.has(m, 'reminded')).toBe(true);
    expect(await MeetingMarks.has(m, 'joined')).toBe(true);
    expect(await MeetingMarks.has(old, 'joined')).toBe(false);
  });

  test('the badge counts down inside an hour and is empty otherwise idle', async () => {
    await updateBadge([ev('a', 12, 40)]);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '12m' });
    await updateBadge([ev('a', 90, 120), ev('b', 200, 230)]);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '2' });
    await updateBadge([]);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });
});

test('the reload notice asks and never reloads by itself', async () => {
  global.setTimeout.mockClear();
  global.setInterval = jest.fn();
  await import('../src/content/reload-notice.js');
  globalThis.PingMeetReloadNotice();
  globalThis.PingMeetReloadNotice();
  const boxes = document.querySelectorAll('#pingmeet-reload-notice');
  expect(boxes).toHaveLength(1);
  expect(setTimeout).not.toHaveBeenCalled();
  expect(setInterval).not.toHaveBeenCalled();
  [...boxes[0].querySelectorAll('button')].find(b => b.textContent === 'Later').click();
  expect(document.getElementById('pingmeet-reload-notice')).toBeNull();
});
