/** Boots the real popup markup and script, then uses it. */
import { jest } from '@jest/globals';
import fs from 'fs';
import { createFakeChrome } from './helpers/fake-chrome.js';

const env = createFakeChrome();
const $ = id => document.getElementById(id);
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const at = min => new Date(Date.now() + min * 60_000).toISOString();
const planning = {
  id: 'g',
  title: 'Planning <b>x</b>',
  startTime: at(30),
  endTime: at(60),
  source: 'google-dom',
  meetingLink: 'https://meet.google.com/abc-defg-hij',
  attendees: [{ name: 'Priya' }, { name: 'Me', self: true }],
};
const call = { ...planning, id: 'o', title: 'Client', startTime: at(90), source: 'outlook-dom' };
const replies = {
  LIST_PENDING_TRANSCRIPTS: { pending: [{ meetingKey: 'k', title: 'Old call', lines: 12 }] },
  GET_CAPTURE_CONSENT_MODE: { mode: 'ask' },
  JOIN_MEETING: { joined: false, error: 'No link' },
  DECLINE_MEETING: { declined: true, rsvp: true },
  SYNC_NOW: { errors: [] },
};
const sent = type =>
  chrome.runtime.sendMessage.mock.calls.map(([m]) => m).filter(m => m.type === type);
const button = (root, text) =>
  [...root.querySelectorAll('button')].find(b => b.textContent === text);

beforeAll(async () => {
  const html = fs.readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  global.setTimeout = jest.fn(() => 1);
  window.scrollTo = jest.fn();
  env.chrome.runtime.sendMessage = jest.fn(async m => replies[m.type] || {});
  env.chrome.permissions = { request: jest.fn(async () => false) };
  global.chrome = env.chrome;
  env.stores.local.events = [planning, call];
  env.stores.local.meetingRecaps = [
    {
      meetingKey: 'r',
      title: 'Retro',
      generatedAt: 1,
      items: [{ action: 'Send notes', owner: 'Tom' }],
    },
  ];
  await import('../src/popup/popup.js');
  await settle();
});

test('the hero shows the next meeting with its title as text', () => {
  expect(document.querySelector('.glass-title').textContent).toBe('Planning <b>x</b>');
  expect($('heroCount').textContent).toBe('30min');
  expect($('hero').dataset.light).toBe('late');
  expect($('heroBody').textContent).toContain('with Priya');
});

test('filters appear with two sources and narrow the list', () => {
  expect($('calendarFilter').classList.contains('hidden')).toBe(false);
  document.querySelector('[data-filter="google"]').click();
  expect($('eventsList').textContent).toContain('No other meetings from Google');
  document.querySelector('[data-filter="all"]').click();
  expect($('eventsList').textContent).toContain('Client');
});

test('join reports why it could not open', async () => {
  button($('heroBody'), 'Join meeting').click();
  await settle();
  expect($('toast').textContent).toBe('No link');
});

test('decline needs a second click', async () => {
  const decline = button($('eventsList'), 'Decline');
  decline.click();
  await settle();
  expect(sent('DECLINE_MEETING')).toHaveLength(0);
  decline.click();
  await settle();
  expect(sent('DECLINE_MEETING')[0].eventId).toBe('o');
  expect($('toast').textContent).toContain('organizer has been told');
});

test('quiet time survives saving settings', async () => {
  document.querySelector('[data-dnd-minutes="60"]').click();
  await settle();
  expect($('dndStatusText').textContent).toBe('Quiet for 1h');
  $('settingsBtn').click();
  await settle();
  $('reminderMinutes').value = '5';
  $('saveBtn').click();
  await settle();
  const saved = env.stores.sync.settings;
  expect(saved.reminderMinutes).toBe(5);
  expect(saved.dndUntil).toBeGreaterThan(Date.now());
});

test('waiting captions and action items are listed', async () => {
  expect($('pendingList').textContent).toContain('Old call');
  expect($('recapList').textContent).toContain('Send notes');
  $('recapList').querySelector('input').click();
  await settle();
  expect(env.stores.local.meetingRecaps[0].items[0].done).toBe(true);
});

test('a new meeting needs a connected calendar, then a title', async () => {
  $('quickCreateBtn').click();
  await settle();
  expect($('toast').textContent).toContain('Connect a calendar');
  env.stores.local.calendarConnection = { google: { connected: true } };
  $('quickCreateBtn').click();
  await settle();
  expect($('eventCalendar').value).toBe('google');
  $('quickCreateForm').dispatchEvent(new Event('submit', { cancelable: true }));
  expect($('createError').textContent).toContain('title');
});

test('account forms refuse a malformed client ID', () => {
  document.querySelector('[data-provider="outlook"] [data-role="connectCustom"]').click();
  expect($('toast').textContent).toContain('application ID');
});

test('AI provider: validates, saves, and turns schedule notes on', async () => {
  const submit = async () => {
    $('aiForm').dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
  };
  $('aiProvider').value = 'openai';
  $('aiProvider').dispatchEvent(new Event('change'));
  await submit();
  expect($('aiStatus').textContent).toContain('Enter an API key');
  $('aiApiKey').value = 'sk-test';
  await submit();
  expect(env.stores.local.aiApiKey).toMatchObject({ provider: 'openai', apiKey: 'sk-test' });
  expect(env.stores.sync.settings.aiInsightsEnabled).toBe(true);
});
