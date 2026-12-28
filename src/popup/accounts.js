/** Connecting and disconnecting calendars, and choosing which Google ones sync. */

import { $, h } from '../ui/dom.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { logger } from '../utils/logger.js';
import { toast } from './toast.js';

const CACHE_KEY = 'googleCalendarsCache';
const CACHE_MS = 24 * 60 * 60 * 1000;
/** Bump when the list's post-processing changes, to drop lists cached before it. */
const CACHE_VERSION = 2;

const PROVIDERS = {
  google: {
    label: 'Google Calendar',
    connect: () => CalendarAPI.connectGoogleSimple(),
    connectCustom: (id, secret) => CalendarAPI.connectGoogle(id, secret),
    disconnect: () => CalendarAPI.disconnectGoogle(),
    validId: id => id.endsWith('.apps.googleusercontent.com'),
    badId: 'A Google client ID ends in .apps.googleusercontent.com.',
  },
  outlook: {
    label: 'Outlook Calendar',
    connect: () => CalendarAPI.connectOutlookSimple(),
    connectCustom: id => CalendarAPI.connectOutlook(id),
    disconnect: () => CalendarAPI.disconnectOutlook(),
    validId: id => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id),
    badId: 'An application ID looks like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.',
  },
};

export class Accounts {
  /** @param {() => Promise<void>} onChange refreshes the rest of the popup */
  constructor(onChange) {
    this.onChange = onChange;
    for (const provider of Object.keys(PROVIDERS)) this.wire(provider);
  }

  part(provider, role) {
    return document.querySelector(`[data-provider="${provider}"] [data-role="${role}"]`);
  }

  wire(provider) {
    const { connect, connectCustom, disconnect, validId, badId } = PROVIDERS[provider];
    this.part(provider, 'redirect').textContent = CalendarAPI.getRedirectUri();

    this.part(provider, 'connect').addEventListener('click', e =>
      this.run(provider, e.currentTarget, 'Connecting', connect)
    );
    this.part(provider, 'connectCustom').addEventListener('click', e => {
      const idInput = this.part(provider, 'clientId');
      const id = idInput.value.trim();
      if (!validId(id)) {
        toast(badId);
        idInput.focus();
        return;
      }
      const secret = this.part(provider, 'clientSecret')?.value.trim();
      this.run(provider, e.currentTarget, 'Connecting', () => connectCustom(id, secret));
    });
    this.part(provider, 'disconnect').addEventListener('click', e =>
      this.run(provider, e.currentTarget, 'Disconnecting', async () => {
        const result = await disconnect();
        if (result.success) {
          await chrome.runtime.sendMessage({ type: 'CALENDAR_DISCONNECTED', provider });
        }
        return { ...result, disconnected: true };
      })
    );
  }

  async run(provider, button, busyLabel, action) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
    try {
      const result = await action();
      if (!result.success) {
        toast(`${PROVIDERS[provider].label}: ${result.error}`);
      } else if (!result.disconnected) {
        await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
      }
    } catch (error) {
      logger.error(`${provider} account change failed`, error);
      toast(`${PROVIDERS[provider].label}: ${error.message}`);
    } finally {
      button.disabled = false;
      button.textContent = label;
      await this.render();
      await this.onChange();
    }
  }

  async render() {
    const connections = (await CalendarAPI.getConnections())[CalendarAPI.STORAGE_KEY] || {};
    for (const provider of Object.keys(PROVIDERS)) {
      const conn = connections[provider];
      const on = !!conn?.connected;
      this.part(provider, 'status').textContent = on
        ? conn.email || 'Connected'
        : conn?.needsReauth
          ? 'Signed out. Connect again to keep getting reminders.'
          : 'Not connected';
      this.part(provider, 'connect').classList.toggle('hidden', on);
      this.part(provider, 'disconnect').classList.toggle('hidden', !on);

      const saved = await CalendarAPI.getCredentials(provider);
      const custom = saved?.clientId && saved.clientId !== CalendarAPI.OUTLOOK_CLIENT_ID;
      if (custom) this.part(provider, 'clientId').value = saved.clientId;
    }
    $('googleCalendarList').classList.toggle('hidden', !connections.google?.connected);
    if (connections.google?.connected) await this.renderGoogleCalendars();
  }

  async googleCalendars() {
    const { [CACHE_KEY]: cache } = await chrome.storage.local.get(CACHE_KEY);
    if (cache?.dedupeVersion === CACHE_VERSION && Date.now() - cache.fetchedAt < CACHE_MS) {
      return cache.calendars;
    }
    const result = await CalendarAPI.listGoogleCalendars();
    if (!result.success) throw new Error(result.error);
    await chrome.storage.local.set({
      [CACHE_KEY]: {
        calendars: result.calendars,
        fetchedAt: Date.now(),
        dedupeVersion: CACHE_VERSION,
      },
    });
    return result.calendars;
  }

  async renderGoogleCalendars() {
    const box = $('googleCalendarItems');
    if (!box.childElementCount)
      box.replaceChildren(h('p', { class: 'muted' }, 'Loading calendars'));
    let list;
    try {
      list = await this.googleCalendars();
    } catch (error) {
      box.replaceChildren(
        h(
          'p',
          { class: 'muted' },
          'Could not load your calendar list, so only the main calendar is used.'
        ),
        h('p', { class: 'error-text small' }, error.message)
      );
      return;
    }

    const enabled = new Set(await CalendarAPI.getEnabledGoogleCalendars());
    const rank = c => (c.primary ? 0 : 1);
    const sorted = [...list].sort(
      (a, b) => rank(a) - rank(b) || (a.summary || '').localeCompare(b.summary || '')
    );
    box.replaceChildren(
      ...sorted.map(cal => {
        const id = cal.primary ? 'primary' : cal.id;
        return h(
          'label',
          { class: 'check' },
          h('input', {
            type: 'checkbox',
            value: id,
            checked: enabled.has(id),
            onChange: () => this.saveGoogleCalendars(box),
          }),
          h('span', { class: 'clip' }, cal.summary || cal.id)
        );
      })
    );
  }

  async saveGoogleCalendars(box) {
    const ids = [...box.querySelectorAll('input:checked')].map(i => i.value);
    if (!ids.length) {
      // Zero calendars would mean silence that looks like a free day.
      box.querySelector('input').checked = true;
      ids.push('primary');
      toast('At least one calendar stays on. Disconnect to stop all Google reminders.');
    }
    await CalendarAPI.setEnabledGoogleCalendars(ids);
    await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
    await this.onChange();
  }
}
