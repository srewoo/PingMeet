/** Popup entry point: loads state, hands it to each section, and keeps it fresh. */

import { $ } from '../ui/dom.js';
import { duration } from '../ui/scene.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { DurationTracker } from '../utils/duration-tracker.js';
import { logger } from '../utils/logger.js';
import { ReportGenerator } from '../utils/report-generator.js';
import { Retention } from '../utils/retention.js';
import { StorageManager } from '../utils/storage.js';
import { TranscriptStore } from '../utils/transcript-store.js';
import { Accounts } from './accounts.js';
import { Agenda } from './agenda.js';
import { AIProvider } from './ai-provider.js';
import { QuickCreate } from './quick-create.js';
import { Recaps } from './recaps.js';
import { SettingsView } from './settings-view.js';
import { confirmOnButton, toast } from './toast.js';

const send = message => chrome.runtime.sendMessage(message);

/** "just now", "12m ago", "3h ago" */
function ago(date) {
  const minutes = Math.floor((Date.now() - new Date(date).getTime()) / 60000);
  return minutes < 1 ? 'just now' : `${duration(minutes)} ago`;
}

class Popup {
  constructor() {
    const refresh = () => this.refresh();
    this.agenda = new Agenda(refresh);
    this.accounts = new Accounts(refresh);
    this.recaps = new Recaps();
    this.ai = new AIProvider();
    this.create = new QuickCreate(refresh);
    this.settingsView = new SettingsView();
    this.wire();
  }

  async init() {
    await this.refresh();
    await this.ai.renderNotes(this.events);
    setInterval(() => this.agenda.renderHero(), 1000);
    setInterval(() => this.refresh(), 30_000);
  }

  async refresh() {
    try {
      this.settings = await StorageManager.getSettings();
      this.events = await StorageManager.getEvents();
      const health = await CalendarAPI.getHealthSnapshot();
      const connected = health.providers.some(p => !p.needsReauth);
      this.agenda.render(this.events, connected || this.events.length > 0);
      this.renderSyncStatus(health, connected);
      this.renderAuthNotice(health.providers);
      this.renderQuiet();
      await this.renderTotals();
      await this.recaps.render(this.events, this.settings);
    } catch (error) {
      logger.error('Popup refresh failed', error);
      toast('PingMeet could not load your meetings. Close and reopen this window to try again.');
    }
  }

  // ==================== wiring ====================

  wire() {
    $('settingsBtn').addEventListener('click', () => this.showSettings());
    $('backBtn').addEventListener('click', () => this.showMain());
    $('saveBtn').addEventListener('click', () => this.saveSettings());
    $('syncNowBtn').addEventListener('click', () => this.syncNow());
    $('authCardRetry').addEventListener('click', () => this.syncNow());
    $('weeklyReportBtn').addEventListener('click', () => ReportGenerator.openReport());
    $('dndOffBtn').addEventListener('click', () => this.setQuiet('off'));
    for (const button of document.querySelectorAll('[data-dnd-minutes]')) {
      button.addEventListener('click', () => this.setQuiet(button.dataset.dndMinutes));
    }
    $('snoozeAllBtn').addEventListener('click', async () => {
      const { snoozed = 0 } = (await send({ type: 'SNOOZE_ALL', minutes: 15 })) || {};
      toast(
        snoozed
          ? `${snoozed} reminder${snoozed === 1 ? '' : 's'} moved back.`
          : 'No reminder is due in the next 15 minutes.'
      );
    });

    // Applies at once: withdrawing consent shouldn't wait for Save.
    $('captureConsentMode').addEventListener('change', async e => {
      const reply = await send({ type: 'SET_CAPTURE_CONSENT_MODE', mode: e.target.value });
      if (reply?.stopped) toast('Stopped capturing the call that was running.');
      await this.renderConsentMode();
    });

    confirmOnButton($('purgeTranscriptsBtn'), 'Delete captions?', async () => {
      const count = await TranscriptStore.purgeAll();
      toast(count ? `Deleted captions from ${count} call(s).` : 'No captions were stored.');
    });
    confirmOnButton($('purgeAllDataBtn'), 'Delete everything?', async () => {
      await send({ type: 'PURGE_ALL_MEETING_DATA' });
      toast('All meeting data is deleted. Your accounts and settings are kept.');
      await this.refresh();
      await this.renderRetention();
    });
  }

  // ==================== status ====================

  renderSyncStatus({ lastSync, providers }, connected) {
    $('syncStatus').textContent = connected
      ? lastSync
        ? `Synced ${ago(lastSync)}`
        : 'Not synced yet'
      : providers.length
        ? 'Signed out'
        : this.events.length
          ? 'Reading your calendar tab'
          : '';
  }

  /** One notice at most: the connection that most needs a person. */
  renderAuthNotice(providers) {
    const rank = p => (p.needsReauth ? 3 : p.state === 'degraded' ? 2 : p.policy ? 1 : 0);
    const worst = [...providers].sort((a, b) => rank(b) - rank(a))[0];
    const show = worst && rank(worst) > 0;
    $('authCard').classList.toggle('hidden', !show);
    if (!show) return;

    $('authCardTitle').textContent = worst.needsReauth
      ? `${worst.label} Calendar is signed out`
      : worst.state === 'degraded'
        ? `${worst.label} Calendar isn't answering`
        : `${worst.label} asks you to sign in regularly`;
    $('authCardReason').textContent = worst.reason || '';
    $('authCardRetry').classList.toggle('hidden', worst.state !== 'degraded');
    const reconnect = $('authCardReconnect');
    reconnect.classList.toggle('hidden', !worst.needsReauth);
    reconnect.onclick = async () => {
      reconnect.disabled = true;
      const result = await CalendarAPI.reconnect(worst.provider, worst.authMode);
      reconnect.disabled = false;
      if (!result?.success) return toast(`Could not reconnect: ${result?.error}`);
      await this.syncNow();
    };
  }

  async syncNow() {
    const button = $('syncNowBtn');
    button.disabled = true;
    button.classList.add('is-busy');
    $('syncStatus').textContent = 'Syncing';
    try {
      const result = await send({ type: 'SYNC_NOW' });
      const failed = result?.errors?.[0];
      if (failed) toast(`${failed.provider === 'google' ? 'Google' : 'Outlook'}: ${failed.error}`);
    } finally {
      button.disabled = false;
      button.classList.remove('is-busy');
      await this.refresh();
    }
  }

  async renderTotals() {
    const stats = await DurationTracker.getStatistics();
    $('todayDuration').textContent = stats.today.formatted;
    $('weekDuration').textContent = stats.week.formatted;
  }

  // ==================== quiet ====================

  async setQuiet(value) {
    let dndUntil = 0;
    if (value === 'today') dndUntil = new Date().setHours(23, 59, 59, 999);
    else if (value !== 'off') dndUntil = Date.now() + Number(value) * 60_000;
    this.settings = { ...(await StorageManager.getSettings()), dndUntil };
    await StorageManager.saveSettings(this.settings);
    this.renderQuiet();
  }

  renderQuiet() {
    const left = (this.settings.dndUntil || 0) - Date.now();
    const quiet = left > 0;
    $('dndStatusText').textContent = quiet
      ? `Quiet for ${duration(Math.ceil(left / 60000))}`
      : 'Alerts are on';
    $('dndOffBtn').classList.toggle('hidden', !quiet);
  }

  // ==================== settings ====================

  async showSettings() {
    this.settings = await StorageManager.getSettings();
    this.settingsView.render(this.settings);
    $('mainView').classList.add('hidden');
    $('settingsView').classList.remove('hidden');
    window.scrollTo(0, 0);
    $('backBtn').focus();
    await Promise.all([
      this.accounts.render(),
      this.ai.render(),
      this.renderConsentMode(),
      this.renderRetention(),
    ]);
  }

  async showMain() {
    $('settingsView').classList.add('hidden');
    $('mainView').classList.remove('hidden');
    window.scrollTo(0, 0);
    $('settingsBtn').focus();
    await this.refresh();
    await this.ai.renderNotes(this.events);
  }

  async saveSettings() {
    // Quiet time and the AI switch change outside this form. Start from what is
    // stored now, or saving would undo them.
    const result = await this.settingsView.save(await StorageManager.getSettings());
    if (!result.ok) return toast(`Not saved. ${result.errors.join(' ')}`);
    this.settings = result.settings;
    await this.showMain();
    toast('Settings saved.');
  }

  async renderConsentMode() {
    const state = await send({ type: 'GET_CAPTURE_CONSENT_MODE' });
    const mode = state?.mode === 'always' ? 'always' : 'ask';
    $('captureConsentMode').value = mode;
    $('captureConsentModeHint').textContent =
      mode === 'always'
        ? 'Calls are captured without asking. You can still stop any one of them.'
        : 'You approve each meeting from this popup while the call is on.';
  }

  async renderRetention() {
    const last = await Retention.getLastSweep();
    const removed = Object.values(last?.removed || {}).reduce((sum, n) => sum + (n || 0), 0);
    $('retentionLastSweep').textContent = last
      ? `Last cleanup ${ago(last.at)}, ${removed} item(s) removed.`
      : 'Cleanup has not run yet.';
  }
}

new Popup().init();
