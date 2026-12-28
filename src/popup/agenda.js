/** The hero and the list of meetings after it. */

import { $, h, clock } from '../ui/dom.js';
import {
  countdownParts,
  duration,
  endOf,
  pickHero,
  setLight,
  splitMinutes,
  startOf,
} from '../ui/scene.js';
import { webOpenableUrl } from '../utils/meeting-url.js';
import { localDateKey } from '../utils/local-date.js';
import { confirmOnButton, toast } from './toast.js';

const MAX_ROWS = 10;

export class Agenda {
  /** @param {() => Promise<void>} onChange called after a meeting is declined */
  constructor(onChange) {
    this.onChange = onChange;
    this.events = [];
    this.connected = true;
    this.filter = 'all';
    this.heroKey = null;

    $('calendarFilter').addEventListener('click', e => {
      const filter = e.target.closest('[data-filter]')?.dataset.filter;
      if (!filter) return;
      this.filter = filter;
      for (const b of $('calendarFilter').children) {
        b.setAttribute('aria-pressed', String(b.dataset.filter === filter));
      }
      this.renderList();
    });
  }

  render(events, connected) {
    this.events = events;
    this.connected = connected;
    this.heroKey = null;
    this.renderHero();
    this.renderList();
  }

  /** Runs every second. Rebuilds only when the minute or the meeting changes. */
  renderHero() {
    const hero = pickHero(this.events);
    const key = `${hero.mode}|${hero.event?.id}|${hero.minutes}`;
    if (key === this.heroKey) return;
    const changed = JSON.stringify(this.heroEvent) !== JSON.stringify(hero.event);
    this.heroKey = key;
    this.heroEvent = hero.event;

    setLight($('hero'), hero.mode === 'live' ? 0 : hero.minutes);
    if (hero.mode === 'clear') {
      $('heroBody').replaceChildren(...this.clearHero());
    } else {
      // Rebuilding would reset a half-confirmed Decline, so only when needed.
      if (changed || !$('heroCount')) $('heroBody').replaceChildren(...this.fullHero(hero.event));
      this.updateCount(hero);
    }
    if (changed) this.renderList();
  }

  updateCount({ mode, minutes }) {
    $('heroLabel').textContent = mode === 'live' ? 'In a meeting, ends in' : 'Next meeting in';
    $('heroCount').replaceChildren(...countdownParts(splitMinutes(minutes)));
  }

  fullHero(event) {
    const join = webOpenableUrl(event.meetingLink);
    const decline = h('button', { class: 'btn' }, 'Decline');
    confirmOnButton(decline, 'Decline it?', () => this.decline(event));

    return [
      h('p', { class: 'countdown-label', id: 'heroLabel' }),
      h('p', { class: 'countdown', id: 'heroCount' }),
      h(
        'div',
        { class: 'glass hero-panel' },
        h('h1', { class: 'glass-title' }, event.title),
        h('p', { class: 'muted' }, this.describe(event)),
        event.hasConflict && h('p', {}, this.conflict(event)),
        h(
          'div',
          { class: 'hero-actions' },
          join &&
            h(
              'button',
              { class: 'btn btn-primary', onClick: () => this.join(event) },
              'Join meeting'
            ),
          decline
        )
      ),
    ];
  }

  clearHero() {
    const heading = this.connected ? 'Nothing coming up' : 'Connect a calendar';
    const text = this.connected
      ? 'No meetings in the next 36 hours. New ones appear here after the next sync.'
      : 'PingMeet needs to see your meetings before it can remind you about them.';
    return [
      h(
        'div',
        { class: 'glass hero-panel' },
        h('h1', { class: 'glass-title' }, heading),
        h('p', { class: 'muted' }, text),
        !this.connected &&
          h(
            'div',
            { class: 'hero-actions' },
            h(
              'button',
              { class: 'btn btn-primary', onClick: () => $('settingsBtn').click() },
              'Connect calendar'
            )
          )
      ),
    ];
  }

  /** "10:30 to 11:00, with Priya, Sam and 3 more" */
  describe(event) {
    const parts = [`${clock(event.startTime)} to ${clock(endOf(event))}`];
    const others = (event.attendees || [])
      .filter(a => !a.self)
      .map(a => a.name || a.email?.split('@')[0])
      .filter(Boolean);
    if (others.length) {
      const shown = others.slice(0, 2).join(', ');
      parts.push(`with ${shown}${others.length > 2 ? ` and ${others.length - 2} more` : ''}`);
    }
    if (event.location && !/^https?:/i.test(event.location)) parts.push(event.location);
    return parts.join(', ');
  }

  conflict(event) {
    const n = event.conflictCount || 1;
    return n === 1 ? 'Overlaps another meeting' : `Overlaps ${n} other meetings`;
  }

  renderList() {
    const now = Date.now();
    const upcoming = this.events
      .filter(e => endOf(e) > now && e.id !== this.heroEvent?.id)
      .sort((a, b) => startOf(a) - startOf(b));

    const sources = new Set(this.events.map(e => String(e.source).split('-')[0]));
    $('calendarFilter').classList.toggle('hidden', sources.size < 2);
    const shown = upcoming.filter(
      e => this.filter === 'all' || String(e.source).startsWith(this.filter)
    );

    if (!shown.length) {
      const text =
        this.filter !== 'all' && upcoming.length
          ? `No other meetings from ${this.filter === 'google' ? 'Google' : 'Outlook'}.`
          : this.heroEvent
            ? 'Nothing after this one in the next 36 hours.'
            : 'Your meetings will be listed here.';
      $('eventsList').replaceChildren(h('li', { class: 'agenda-note muted' }, text));
      return;
    }
    $('eventsList').replaceChildren(
      ...shown.slice(0, MAX_ROWS).map(e => this.row(e)),
      ...(shown.length > MAX_ROWS
        ? [h('li', { class: 'agenda-note muted' }, `${shown.length - MAX_ROWS} more not shown`)]
        : [])
    );
  }

  row(event) {
    const join = webOpenableUrl(event.meetingLink);
    const tomorrow = localDateKey(event.startTime) !== localDateKey();
    const decline = h(
      'button',
      { class: 'btn btn-quiet', 'aria-label': `Decline ${event.title}` },
      'Decline'
    );
    confirmOnButton(decline, 'Sure?', () => this.decline(event));
    const minutes = (endOf(event) - startOf(event)) / 60000;

    return h(
      'li',
      {},
      h(
        'div',
        {},
        h('p', { class: 'strong' }, clock(event.startTime)),
        tomorrow && h('p', { class: 'muted small' }, 'Tomorrow')
      ),
      h(
        'div',
        {},
        h('p', { class: 'wrap' }, event.title),
        h(
          'p',
          { class: 'muted small' },
          [duration(minutes), event.hasConflict && this.conflict(event)].filter(Boolean).join(', ')
        )
      ),
      h(
        'div',
        { class: 'agenda-actions' },
        join &&
          h(
            'button',
            {
              class: 'btn btn-quiet',
              'aria-label': `Join ${event.title}`,
              onClick: () => this.join(event),
            },
            'Join'
          ),
        decline
      )
    );
  }

  async join(event) {
    const reply = await chrome.runtime.sendMessage({ type: 'JOIN_MEETING', event });
    if (!reply?.joined)
      toast(reply?.error || 'Could not open the meeting. Try the calendar entry.');
  }

  async decline(event) {
    const reply = await chrome.runtime.sendMessage({
      type: 'DECLINE_MEETING',
      eventId: event.id,
      event,
    });
    if (reply?.rsvp) toast(`Declined "${event.title}". The organizer has been told.`);
    else if (reply?.error) toast(`Removed here, but your calendar said: ${reply.error}`);
    else toast('Removed from PingMeet. Decline it in your calendar to tell the organizer.');
    await this.onChange();
  }
}
