/** The New meeting form. */

import { $, h } from '../ui/dom.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { localDateKey } from '../utils/local-date.js';
import { toast } from './toast.js';

const timeValue = date => date.toTimeString().slice(0, 5);

export class QuickCreate {
  constructor(onChange) {
    this.onChange = onChange;
    $('quickCreateBtn').addEventListener('click', () => this.open());
    $('cancelCreateBtn').addEventListener('click', () => this.close());
    $('quickCreateForm').addEventListener('submit', e => {
      e.preventDefault();
      this.submit();
    });
  }

  async open() {
    const status = await CalendarAPI.getConnectionStatus();
    const options = [
      status.google && h('option', { value: 'google' }, 'Google Calendar'),
      status.outlook && h('option', { value: 'outlook' }, 'Outlook Calendar'),
    ].filter(Boolean);
    if (!options.length) {
      toast('Connect a calendar in Settings first. Meetings are created there.');
      return;
    }
    $('eventCalendar').replaceChildren(...options);

    // Next full hour, on whichever day that falls.
    const start = new Date();
    start.setHours(start.getHours() + 1, 0, 0, 0);
    $('eventDate').value = localDateKey(start);
    $('eventStartTime').value = timeValue(start);
    $('eventEndTime').value = timeValue(new Date(start.getTime() + 30 * 60_000));

    $('quickCreateForm').classList.remove('hidden');
    $('eventTitle').focus();
  }

  close() {
    $('quickCreateForm').reset();
    $('createError').textContent = '';
    $('quickCreateForm').classList.add('hidden');
  }

  /** @returns {{error: string}|{data: Object}} */
  read() {
    const title = $('eventTitle').value.trim();
    const date = $('eventDate').value;
    const from = $('eventStartTime').value;
    const to = $('eventEndTime').value;
    if (!title) return { error: 'Give the meeting a title.' };
    if (!date || !from || !to) return { error: 'Pick a date, a start and an end.' };
    if (from === to) return { error: 'The end has to be after the start.' };

    // 23:30 to 00:30 ends the next day.
    const endDay = new Date(`${date}T00:00:00`);
    if (to < from) endDay.setDate(endDay.getDate() + 1);
    return {
      data: {
        title,
        startTime: `${date}T${from}:00`,
        endTime: `${localDateKey(endDay)}T${to}:00`,
        location: $('eventLocation').value.trim(),
        description: $('eventDescription').value.trim(),
        addMeetLink: $('addMeetLink').checked,
      },
    };
  }

  async submit() {
    const { error, data } = this.read();
    $('createError').textContent = error || '';
    if (error) return;

    const button = $('createEventBtn');
    button.disabled = true;
    button.textContent = 'Creating';
    try {
      const result =
        $('eventCalendar').value === 'google'
          ? await CalendarAPI.createGoogleEvent(data)
          : await CalendarAPI.createOutlookEvent(data);
      if (!result.success) {
        $('createError').textContent = `Your calendar said: ${result.error}`;
        return;
      }
      this.close();
      toast(`"${data.title}" is on your calendar.`);
      await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
      await this.onChange();
    } finally {
      button.disabled = false;
      button.textContent = 'Create meeting';
    }
  }
}
