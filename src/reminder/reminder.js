/** Reminder window: how long is left, what the meeting is, and what you can do. */

import { $, clock, h, htmlToText } from '../ui/dom.js';
import { countdownParts, endOf, setLight, splitMinutes, startOf } from '../ui/scene.js';
import { logger } from '../utils/logger.js';
import { composeUrl, recipientsOf } from './compose.js';
import { parseEventParam, webOpenableUrl } from './event-param.js';

/** An unattended window goes away on its own this long after the start. */
const AUTO_CLOSE_MS = 60_000;
const FEEDBACK_MS = 1_500;

class ReminderWindow {
  constructor(event) {
    this.event = event;
    this.start = startOf(event);
    this.touched = false;
    // Opened by a snooze or a late reminder: the start is already behind us,
    // so the auto-close would shut the window as it appears.
    this.openedLate = Date.now() >= this.start;
    this.joinUrl = webOpenableUrl(event.meetingLink);
  }

  show() {
    const { event } = this;
    document.title = event.title || 'Meeting reminder';
    $('eventTitle').textContent = event.title || 'Untitled meeting';
    $('eventWhen').textContent = `${clock(event.startTime)} to ${clock(endOf(event))}`;
    this.showPeople();
    this.showDetails();
    this.wire();

    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    if (this.joinUrl) {
      $('joinBtn').classList.remove('hidden');
      $('joinBtn').focus();
    }
  }

  wire() {
    $('joinBtn').addEventListener('click', () => this.join());
    $('lateBtn').addEventListener('click', () => this.runningLate());
    $('declineBtn').addEventListener('click', () => this.decline());
    $('dismissBtn').addEventListener('click', () => window.close());
    for (const button of document.querySelectorAll('[data-snooze]')) {
      button.addEventListener('click', () => this.snooze(Number(button.dataset.snooze)));
    }
    document.addEventListener('keydown', e => e.key === 'Escape' && window.close());
    for (const type of ['pointerdown', 'keydown']) {
      document.addEventListener(type, () => (this.touched = true));
    }
  }

  // ==================== countdown ====================

  tick() {
    const left = this.start - Date.now();
    setLight($('scene'), left / 60_000);

    if (left > 0) {
      const seconds = Math.ceil(left / 1000);
      $('countdownLabel').textContent = 'Starts in';
      if (seconds >= 3600) {
        $('countdown').replaceChildren(...countdownParts(splitMinutes(seconds / 60)));
      } else {
        $('countdown').textContent =
          `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      }
      return;
    }

    const late = Math.floor(-left / 60_000);
    $('countdownLabel').textContent = late ? 'Started' : 'Starting';
    $('countdown').replaceChildren(
      ...(late ? countdownParts([[String(late), 'min ago']]) : ['Now'])
    );
    if (!this.openedLate && !this.touched && -left > AUTO_CLOSE_MS) window.close();
  }

  // ==================== content ====================

  showPeople() {
    const names = (this.event.attendees || [])
      .filter(a => !a.self)
      .map(a => a.name || a.email?.split('@')[0])
      .filter(Boolean);
    const place = this.event.location;
    const parts = [];
    if (names.length) {
      const extra = names.length - 3;
      parts.push(`With ${names.slice(0, 3).join(', ')}${extra > 0 ? ` and ${extra} more` : ''}`);
    }
    if (place && !/^https?:/i.test(place)) parts.push(place);
    $('eventWho').textContent = parts.join('. ');
  }

  showDetails() {
    const { event } = this;
    const { dialIn } = event;
    const phones = [...(event.phoneNumbers || []), ...(dialIn?.phoneNumbers || [])]
      .map(p => p?.number || p)
      .concat(dialIn?.phoneNumber || [])
      .filter(p => typeof p === 'string');
    const calendarUrl = webOpenableUrl(event.htmlLink);
    const placeUrl = webOpenableUrl(event.location);
    const link = (url, text) => h('a', { href: url, target: '_blank', rel: 'noopener' }, text);

    const rows = [
      ['Organizer', event.organizer?.name || event.organizer?.email || event.organizerName],
      ['Location', placeUrl && link(placeUrl, event.location)],
      ['Dial-in', phones[0] && this.copyable(phones[0])],
      ['Meeting ID', this.copyable(event.conferenceId || dialIn?.conferenceId)],
      ['PIN', this.copyable(event.pin || dialIn?.pin)],
      ['Passcode', this.copyable(event.passcode)],
      ['Notes', htmlToText(event.description).slice(0, 600)],
      ['Calendar', calendarUrl && link(calendarUrl, 'Open in calendar')],
    ].filter(([, value]) => value);

    $('details').classList.toggle('hidden', !rows.length);
    $('detailList').replaceChildren(
      ...rows.flatMap(([name, value]) => [h('dt', { class: 'muted' }, name), h('dd', {}, value)])
    );
  }

  copyable(value) {
    if (!value) return null;
    const button = h('button', { class: 'copy', title: 'Copy' }, String(value));
    button.addEventListener('click', async () => {
      await navigator.clipboard.writeText(String(value));
      this.say('Copied.');
    });
    return button;
  }

  say(text) {
    $('feedback').textContent = text;
    $('feedback').classList.remove('hidden');
  }

  /** Say it, leave time to read it, then get out of the way. */
  sayAndClose(text, ms = FEEDBACK_MS) {
    this.say(text);
    setTimeout(() => window.close(), ms);
  }

  // ==================== actions ====================

  async join() {
    const reply = await chrome.runtime.sendMessage({
      type: 'JOIN_MEETING',
      event: { ...this.event, meetingLink: this.joinUrl },
    });
    if (reply?.joined) window.close();
    else this.say(reply?.error || 'Could not open the meeting. Try it from your calendar.');
  }

  async snooze(minutes) {
    await chrome.runtime.sendMessage({ type: 'SNOOZE', event: this.event, minutes });
    window.close();
  }

  async runningLate() {
    const opened = await this.draftEmail(
      `Running late: ${this.event.title}`,
      `Hi all,\n\nI'm running a few minutes late for this meeting and will join soon.`
    );
    this.say(opened ? 'Draft opened. It is sent when you press Send.' : 'Message copied.');
  }

  async decline() {
    $('declineBtn').disabled = true;
    const reply = await chrome.runtime.sendMessage({
      type: 'DECLINE_MEETING',
      eventId: this.event.id,
      event: this.event,
    });
    if (reply?.rsvp) {
      this.sayAndClose('Declined. The organizer has been told.');
      return;
    }
    // No calendar access for this one: a drafted note is the next best thing.
    const opened = await this.draftEmail(
      `Can't attend: ${this.event.title}`,
      `Hi,\n\nI won't be able to attend "${this.event.title}".`
    );
    this.sayAndClose(
      opened
        ? 'Reminder removed. Send the draft to tell the others.'
        : 'Reminder removed. A message for the organizer is copied.',
      4000
    );
  }

  /** @returns {Promise<boolean>} false when it went to the clipboard instead */
  async draftEmail(subject, body) {
    const to = recipientsOf(this.event);
    if (!to.length) {
      await navigator.clipboard.writeText(body);
      return false;
    }
    const provider = String(this.event.source).startsWith('outlook') ? 'outlook' : 'google';
    await chrome.tabs.create({ url: composeUrl(provider, { to, subject, body }), active: true });
    return true;
  }
}

try {
  new ReminderWindow(parseEventParam(window.location.search)).show();
} catch (error) {
  logger.error('Could not show the reminder', error);
  $('countdownLabel').textContent = 'A meeting is about to start';
  $('eventTitle').textContent = 'Its details could not be loaded';
  $('eventWhen').textContent = 'Open your calendar to see which one.';
  $('dismissBtn').addEventListener('click', () => window.close());
}
