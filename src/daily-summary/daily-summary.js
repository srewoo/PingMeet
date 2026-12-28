/** Daily summary window: how many meetings today, when they are, and which clash. */

import { parseEventsParam, webOpenableUrl } from '../reminder/event-param.js';
import { $, clock, h } from '../ui/dom.js';
import { countdownParts, duration, endOf, setLight, startOf } from '../ui/scene.js';
import { logger } from '../utils/logger.js';

const minutesOf = event => (endOf(event) - startOf(event)) / 60_000;

function row(event) {
  const join = webOpenableUrl(event.meetingLink);
  const people = (event.attendees || []).length;
  const facts = [
    duration(minutesOf(event)),
    people > 1 && `${people} people`,
    event.hasConflict && 'overlaps another meeting',
  ].filter(Boolean);
  const over = endOf(event) <= Date.now();

  return h(
    'li',
    {},
    h('p', { class: 'strong' }, clock(event.startTime)),
    h(
      'div',
      {},
      h('p', { class: 'clip', title: event.title }, event.title || 'Untitled meeting'),
      h('p', { class: 'muted small' }, facts.join(', '))
    ),
    join &&
      !over &&
      h(
        'button',
        {
          class: 'btn btn-quiet',
          'aria-label': `Join ${event.title}`,
          onClick: () => chrome.runtime.sendMessage({ type: 'JOIN_MEETING', event }),
        },
        'Join'
      )
  );
}

function show(events) {
  const sorted = [...events].sort((a, b) => startOf(a) - startOf(b));
  const next = sorted.find(e => startOf(e) > Date.now());
  const total = sorted.reduce((sum, e) => sum + minutesOf(e), 0);
  const clashes = sorted.filter(e => e.hasConflict).length;

  $('date').textContent = new Date().toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  $('count').replaceChildren(
    ...countdownParts([[String(sorted.length), sorted.length === 1 ? 'meeting' : 'meetings']])
  );
  setLight($('scene'), next ? (startOf(next) - Date.now()) / 60_000 : null);

  if (!sorted.length) {
    $('headline').textContent = 'The day is yours';
    $('subline').textContent = 'New meetings still get a reminder if they turn up.';
  } else {
    $('headline').textContent = next
      ? `Next at ${clock(next.startTime)}: ${next.title}`
      : 'Nothing more to join today';
    $('subline').textContent = [
      `${duration(total)} in meetings`,
      clashes && `${clashes} of them overlap`,
    ]
      .filter(Boolean)
      .join(', ');
  }
  $('meetingsList').replaceChildren(...sorted.map(row));

  const outlook = sorted.length && sorted.every(e => String(e.source).startsWith('outlook'));
  $('openCalendarBtn').addEventListener('click', async () => {
    const url = outlook ? 'https://outlook.office.com/calendar' : 'https://calendar.google.com';
    await chrome.tabs.create({ url, active: true });
    window.close();
  });
}

$('dismissBtn').addEventListener('click', () => window.close());
document.addEventListener('keydown', e => e.key === 'Escape' && window.close());

try {
  show(parseEventsParam(window.location.search));
} catch (error) {
  logger.error('Could not show the summary', error);
  $('date').textContent = 'Today';
  $('headline').textContent = 'Your meetings could not be loaded';
  $('subline').textContent = 'Open PingMeet from the toolbar to see them.';
}
