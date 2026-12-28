/** Drives the real caption content script with a scripted caption source. */
import { jest } from '@jest/globals';

let lines = [{ key: 'l1', speaker: 'Priya', text: 'we should ship' }];
let intervals, onMessage, reply;
let clock = 1_000_000;
const sent = () =>
  chrome.runtime.sendMessage.mock.calls
    .map(([m]) => m)
    .filter(m => m.type === 'CAPTION_SEGMENTS')
    .flatMap(m => m.segments.map(s => s.text));
const flush = () => intervals.find(i => i.ms === 10_000).fn();
const pill = () => document.getElementById('pingmeet-capture-indicator');
const tick = () => new Promise(r => queueMicrotask(() => queueMicrotask(r)));

beforeAll(async () => {
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  intervals = [];
  global.setInterval = jest.fn((fn, ms) => intervals.push({ fn, ms }));
  reply = { stored: 1 };
  global.chrome = {
    runtime: {
      id: 'x',
      sendMessage: jest.fn(async m =>
        m.type === 'CAPTURE_PERMISSION_CHECK'
          ? { allowed: false, reason: 'awaiting_consent' }
          : reply
      ),
      onMessage: { addListener: fn => (onMessage = fn) },
    },
  };
  const root = document.createElement('div');
  globalThis.PingMeetCaptions = {
    getAdapter: () => ({ platform: 'google-meet', findRoot: () => root, readLines: () => lines }),
  };
  await import('../src/content/caption-reader.js');
  await tick();
});

test('nothing is shown or read before approval', () => {
  expect(pill()).toBeNull();
});

test('words added to a line after a pause are still captured, without repeats', async () => {
  onMessage({ type: 'CAPTURE_START', meetingKey: 'm1' }, {}, () => {});
  expect(pill()).not.toBeNull();
  clock += 3000;
  await flush();
  expect(sent()).toEqual(['we should ship']);

  lines = [{ key: 'l1', speaker: 'Priya', text: 'we should ship on Friday' }];
  intervals.find(i => i.ms === 5_000).fn(); // root poll
  const observerCallback = () => onMessage({ type: 'CAPTURE_STATUS' }, {}, () => {});
  observerCallback();
  const answered = jest.fn();
  // Stop collects whatever is on screen last.
  expect(onMessage({ type: 'CAPTURE_STOP' }, {}, answered)).toBe(true);
  await tick();
  await tick();
  expect(pill()).toBeNull();
  expect(answered).toHaveBeenCalledWith({ stopped: true });
  expect(sent()).toEqual(['we should ship', 'on Friday']);
});

test('the pill goes away as soon as the worker says permission is gone', async () => {
  lines = [{ key: 'l2', speaker: null, text: 'something new' }];
  reply = { stored: 0, revoked: true };
  onMessage({ type: 'CAPTURE_START', meetingKey: 'm1' }, {}, () => {});
  clock += 3000;
  await flush();
  await tick();
  expect(pill()).toBeNull();
});
