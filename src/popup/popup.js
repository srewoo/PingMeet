/**
 * Popup UI - Extension popup interface
 * Shows upcoming meetings and settings
 */

import { StorageManager } from '../utils/storage.js';
import { logger } from '../utils/logger.js';
import { DurationTracker } from '../utils/duration-tracker.js';
import { ReportGenerator } from '../utils/report-generator.js';
import { CalendarAPI } from '../utils/calendar-api.js';
import { AIInsights } from '../utils/ai-insights.js';
import { SettingsView } from './settings-view.js';
import { ActionItems } from '../utils/action-items.js';
import { TranscriptStore } from '../utils/transcript-store.js';
import { Retention } from '../utils/retention.js';

/**
 * Bump this whenever the calendar-list post-processing changes (e.g. dedupe
 * rules). Any cached list produced by an older version is discarded on the next
 * popup open rather than being served for up to 24 hours.
 */
const CALENDAR_CACHE_VERSION = 2;

class PopupUI {
  constructor() {
    this.events = [];
    this.settings = null;
    this.currentFilter = 'all'; // Track active calendar filter
    this.settingsView = new SettingsView();
  }

  /**
   * Initialize the popup
   */
  async init() {
    logger.debug('Popup initialized');

    // Load data
    await this.loadSettings();
    await this.loadEvents();

    // Set up event listeners
    this.setupEventListeners();
    this.setupAIEventListeners();
    this.setupQuickCreateListeners();

    // Update display
    this.renderEvents();
    this.populateSettings();
    await this.updateDurationStats();
    await this.updateCalendarConnectionStatus();
    await this.updateAIStatus();
    await this.updateDndBar();
    await this.updateHealthLine();
    await this.renderRecaps();
    await this.renderPendingTranscripts();
    await this.updateCaptureConsent();
    await this.updateRetentionStatus();

    // Auto-refresh every 30 seconds
    setInterval(() => {
      this.loadEvents();
      this.updateDurationStats();
      this.updateDndBar();
      this.updateHealthLine();
      this.renderRecaps();
      this.renderPendingTranscripts();
      this.updateCaptureConsent();
    }, 30000);
  }

  /**
   * Render the diagnostics line: last-sync age + per-provider token health,
   * so a silent token failure is visible to the user instead of mysterious.
   */
  async updateHealthLine() {
    const el = document.getElementById('healthLine');
    if (!el) return;

    try {
      const { lastSync, providers } = await CalendarAPI.getHealthSnapshot();

      // No API providers connected — nothing useful to show here.
      if (providers.length === 0) {
        el.textContent = '';
        el.classList.remove('warning');
        return;
      }

      const parts = [];

      if (lastSync) {
        const ageMin = Math.round((Date.now() - new Date(lastSync).getTime()) / 60000);
        parts.push(ageMin <= 0 ? 'Synced just now' : `Synced ${ageMin}m ago`);
      } else {
        parts.push('Not synced yet');
      }

      let hasWarning = false;
      for (const p of providers) {
        if (p.needsReauth || p.state === 'needs_reauth') {
          parts.push(`${p.label}: ⚠️ reconnect needed`);
          hasWarning = true;
        } else if (p.state === 'refreshing') {
          parts.push(`${p.label}: refreshing…`);
        } else if (p.expiresInMin !== null) {
          parts.push(`${p.label}: valid ${p.expiresInMin}m`);
        } else {
          parts.push(`${p.label}: connected`);
        }
      }

      el.textContent = parts.join(' · ');
      el.classList.toggle('warning', hasWarning);

      this.renderAuthCard(providers);
    } catch (error) {
      logger.error('Error updating health line', error);
      el.textContent = '';
    }
  }

  /**
   * List transcripts that were captured but have no recap yet — almost always a
   * failed LLM call — with a button to retry.
   *
   * This exists because the failure notification says "the transcript is kept so
   * you can retry from the popup", and until now there was nothing in the popup
   * to click. Shipped copy should not promise a control that doesn't exist.
   */
  async renderPendingTranscripts() {
    const section = document.getElementById('pendingTranscripts');
    const list = document.getElementById('pendingList');
    if (!section || !list) return;

    let pending = [];
    try {
      const response = await chrome.runtime.sendMessage({ type: 'LIST_PENDING_TRANSCRIPTS' });
      pending = response?.pending || [];
    } catch {
      section.classList.add('hidden');
      return;
    }

    if (pending.length === 0) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    list.innerHTML = '';

    for (const item of pending) {
      const row = document.createElement('div');
      row.className = 'pending-item';

      const age = Math.max(0, Math.round((Date.now() - item.updatedAt) / 60000));
      const ageText = age < 60 ? `${age}m ago` : `${Math.round(age / 60)}h ago`;

      row.innerHTML = `
        <div class="pending-item-body">
          <div class="pending-item-title">${this.escapeHtml(item.title)}</div>
          <div class="pending-item-meta">${item.lines} caption line(s) · captured ${this.escapeHtml(ageText)}</div>
        </div>`;

      const btn = document.createElement('button');
      btn.className = 'auth-card-btn primary';
      btn.textContent = 'Generate';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Generating…';
        try {
          const result = await chrome.runtime.sendMessage({
            type: 'GENERATE_RECAP_NOW',
            meetingKey: item.meetingKey,
          });
          if (!result?.success) {
            // Say why rather than silently reverting the button.
            btn.textContent = 'Failed';
            btn.title = result?.error || result?.reason || 'Unknown error';
            setTimeout(() => {
              btn.textContent = 'Generate';
              btn.disabled = false;
            }, 2500);
            return;
          }
        } catch (error) {
          logger.warn('Generate recap failed', error?.message);
          btn.textContent = 'Generate';
          btn.disabled = false;
          return;
        }
        await this.renderRecaps();
        await this.renderPendingTranscripts();
      });

      row.appendChild(btn);
      list.appendChild(row);
    }
  }

  /**
   * Show when cleanup last ran and what it removed.
   *
   * A retention promise the user cannot verify is just a claim, so surface the
   * evidence rather than only the setting.
   */
  /**
   * Reflect the stored consent mode into the Settings control.
   *
   * Read from the service worker rather than from a local copy: the mode can
   * also be set from the in-call prompt's "capture every meeting" checkbox, and
   * a stale Settings view would then let the user "confirm" a value that isn't
   * the one in force.
   */
  async updateConsentModeControl() {
    const select = document.getElementById('captureConsentMode');
    const hint = document.getElementById('captureConsentModeHint');
    if (!select) return;

    try {
      const state = await chrome.runtime.sendMessage({ type: 'GET_CAPTURE_CONSENT_MODE' });
      const mode = state?.mode === 'always' ? 'always' : 'ask';
      select.value = mode;
      if (hint) {
        hint.textContent =
          mode === 'always'
            ? 'Every eligible browser meeting is captured without asking. Switch back to "Ask me" at any time — that also stops any call currently being captured under this setting.'
            : 'You will be asked once per meeting. Meetings you already approved individually are unaffected.';
      }
    } catch (error) {
      logger.warn('Could not read capture consent mode', error?.message);
    }
  }

  async updateRetentionStatus() {
    const el = document.getElementById('retentionLastSweep');
    if (!el) return;

    try {
      const last = await Retention.getLastSweep();
      if (!last) {
        el.textContent = 'Cleanup has not run yet.';
        return;
      }

      const ageMin = Math.round((Date.now() - last.at) / 60000);
      const when =
        ageMin < 60
          ? `${Math.max(0, ageMin)}m ago`
          : ageMin < 60 * 24
            ? `${Math.round(ageMin / 60)}h ago`
            : `${Math.round(ageMin / (60 * 24))}d ago`;

      const total = Object.values(last.removed || {}).reduce((sum, n) => sum + (n || 0), 0);
      el.textContent = total
        ? `Last cleanup ${when} — removed ${total} item(s).`
        : `Last cleanup ${when} — nothing was old enough to remove.`;
    } catch {
      el.textContent = '';
    }
  }

  /**
   * Render the "Action Items" list from stored recaps.
   *
   * Hidden entirely when the feature is off and there is nothing to show, so it
   * doesn't occupy space for users who never opted in.
   */
  async renderRecaps() {
    const section = document.getElementById('recapSection');
    const list = document.getElementById('recapList');
    if (!section || !list) return;

    const recaps = await ActionItems.list();
    const settings = this.settings || (await StorageManager.getSettings());

    if (recaps.length === 0) {
      if (!settings.captureCaptions) {
        section.classList.add('hidden');
        return;
      }
      section.classList.remove('hidden');
      list.innerHTML = `<div class="calendar-list-empty">
        No action items yet.
        <span class="setting-hint">Turn on captions during a call and approve capture to get them.</span>
      </div>`;
      return;
    }

    section.classList.remove('hidden');
    list.innerHTML = '';

    for (const recap of recaps) {
      const card = document.createElement('div');
      card.className = 'recap-card';

      const when = recap.startTime
        ? new Date(recap.startTime).toLocaleString([], {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })
        : '';

      const openCount = (recap.items || []).filter(i => !i.done).length;
      // A merged recap covers more than one capture segment — say so, otherwise
      // a user who rejoined a call can't tell why the summary reads oddly.
      const partsNote = recap.partCount > 1 ? ` · ${recap.partCount} segments` : '';

      card.innerHTML = `
        <div class="recap-card-head">
          <div>
            <div class="recap-title">${this.escapeHtml(recap.title)}</div>
            <div class="recap-meta">${this.escapeHtml(when)}${
              openCount ? ` · ${openCount} open` : ' · all done'
            }${partsNote}</div>
          </div>
          <div class="recap-card-actions">
            <button class="recap-icon-btn" data-copy="${this.escapeHtml(recap.meetingKey)}" title="Copy as markdown">Copy</button>
            <button class="recap-icon-btn" data-remove="${this.escapeHtml(recap.meetingKey)}" title="Delete recap">×</button>
          </div>
        </div>
        ${
          recap.transcriptTruncated
            ? '<div class="recap-warning">Transcript was truncated — earlier parts of the call may be missing.</div>'
            : ''
        }
        ${recap.summary ? `<div class="recap-summary">${this.escapeHtml(recap.summary)}</div>` : ''}
      `;

      const itemsWrap = document.createElement('div');
      itemsWrap.className = 'recap-items';

      if (!recap.items?.length) {
        itemsWrap.innerHTML =
          '<div class="recap-empty">No commitments were captured in this call.</div>';
      } else {
        recap.items.forEach((item, index) => {
          const row = document.createElement('label');
          row.className = `recap-item${item.done ? ' done' : ''}`;
          row.innerHTML = `
            <input type="checkbox" ${item.done ? 'checked' : ''}
                   data-toggle="${this.escapeHtml(recap.meetingKey)}" data-index="${index}" />
            <span class="recap-item-body">
              <span class="recap-action">${this.escapeHtml(item.action)}</span>
              ${
                item.owner || item.due
                  ? `<span class="recap-item-meta">${this.escapeHtml(
                      [item.owner, item.due ? `due ${item.due}` : null].filter(Boolean).join(' · ')
                    )}</span>`
                  : ''
              }
              ${
                // The verbatim quote is what makes an extracted item
                // trustworthy — without it the user has to take the model's
                // word for a commitment they may not remember making.
                item.quote
                  ? `<span class="recap-quote">“${this.escapeHtml(item.quote)}”</span>`
                  : ''
              }
            </span>`;
          itemsWrap.appendChild(row);
        });
      }

      card.appendChild(itemsWrap);
      list.appendChild(card);
    }

    this.wireRecapHandlers(list);
  }

  /** Wire up per-recap controls after a render. */
  wireRecapHandlers(list) {
    list.querySelectorAll('input[data-toggle]').forEach(cb => {
      cb.addEventListener('change', async () => {
        await ActionItems.toggleItem(cb.dataset.toggle, parseInt(cb.dataset.index, 10));
        await this.renderRecaps();
      });
    });

    list.querySelectorAll('button[data-copy]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const recaps = await ActionItems.list();
        const recap = recaps.find(r => r.meetingKey === btn.dataset.copy);
        if (!recap) return;
        try {
          await navigator.clipboard.writeText(ActionItems.toMarkdown(recap));
          btn.textContent = 'Copied';
          setTimeout(() => (btn.textContent = 'Copy'), 1200);
        } catch (error) {
          logger.warn('Clipboard write failed', error?.message);
        }
      });
    });

    list.querySelectorAll('button[data-remove]').forEach(btn => {
      btn.addEventListener('click', async () => {
        await ActionItems.remove(btn.dataset.remove);
        await this.renderRecaps();
      });
    });
  }

  /**
   * Show the capture consent prompt when a capturable meeting is open and not
   * yet approved — and, just as importantly, explain when a meeting CANNOT be
   * captured because it's running in a desktop app.
   */
  async updateCaptureConsent() {
    const panel = document.getElementById('captureConsent');
    if (!panel) return;

    const settings = this.settings || (await StorageManager.getSettings());
    if (!settings.captureCaptions) {
      panel.classList.add('hidden');
      return;
    }

    // Find a meeting that is currently in progress.
    const now = Date.now();
    const current = (this.events || []).find(e => {
      const start = new Date(e.startTime).getTime();
      const end = e.endTime ? new Date(e.endTime).getTime() : start + 3600_000;
      return now >= start - 5 * 60_000 && now <= end;
    });

    if (!current) {
      panel.classList.add('hidden');
      return;
    }

    let assessment;
    try {
      assessment = await chrome.runtime.sendMessage({
        type: 'ASSESS_CAPTURABILITY',
        event: current,
      });
    } catch {
      panel.classList.add('hidden');
      return;
    }

    const title = document.getElementById('captureConsentTitle');
    const body = document.getElementById('captureConsentBody');
    const approveBtn = document.getElementById('captureApproveBtn');
    const dismissBtn = document.getElementById('captureDismissBtn');
    const alwaysWrap = document.getElementById('captureAlwaysChk')?.parentElement;

    // The service worker owns the meeting key — never re-derive it here. The two
    // sides disagreeing is what let an approval be recorded under a key the
    // content script never asked about.
    const meetingKey = assessment?.meetingKey;

    // Already handled? Then stop asking. This is the fix for the prompt
    // reappearing on every popup open: dismissing the panel used to be a
    // cosmetic classList change with nothing persisted behind it, so the next
    // render put it straight back.
    if (assessment?.dismissed && !assessment?.approved) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');

    if (!assessment?.capturable) {
      // Say plainly why, rather than letting the feature look broken.
      title.textContent = 'Action items unavailable for this call';
      approveBtn.classList.add('hidden');
      dismissBtn.classList.remove('hidden');
      dismissBtn.textContent = 'Dismiss';
      if (alwaysWrap) alwaysWrap.classList.add('hidden');

      if (assessment?.reason === 'desktop_app') {
        body.textContent =
          `This ${assessment.platformLabel} meeting is running in the desktop app, which ` +
          `no extension can read. Join it in your browser instead to capture action items.`;
      } else if (assessment?.reason === 'no_meeting_link') {
        body.textContent = 'This meeting has no video link, so there are no captions to read.';
      } else {
        body.textContent = 'Capture supports Google Meet plus the Zoom and Teams web clients only.';
      }

      dismissBtn.onclick = async () => {
        await chrome.runtime.sendMessage({ type: 'DISMISS_CAPTURE', meetingKey });
        panel.classList.add('hidden');
      };
      return;
    }

    // Approved and running — show status and a way to stop, not another prompt.
    if (assessment.approved) {
      panel.classList.add('capture-active');
      title.textContent = assessment.standing
        ? 'Capturing — every meeting is approved'
        : 'Capturing this call';
      body.textContent =
        `PingMeet is reading ${assessment.platformLabel} captions for "${current.title}". ` +
        `Action items appear below when the call ends. If nothing is captured, check that ` +
        `captions are switched on in the call.`;

      approveBtn.classList.add('hidden');
      if (alwaysWrap) alwaysWrap.classList.add('hidden');

      dismissBtn.classList.remove('hidden');
      dismissBtn.textContent = 'Stop capturing';
      dismissBtn.onclick = async () => {
        dismissBtn.disabled = true;
        try {
          // Revoke, then recap whatever was captured up to this point.
          await chrome.runtime.sendMessage({ type: 'CAPTURE_STOP_REQUESTED', meetingKey });
          await chrome.runtime.sendMessage({ type: 'DISMISS_CAPTURE', meetingKey });
        } finally {
          dismissBtn.disabled = false;
          await this.renderRecaps();
          await this.updateCaptureConsent();
        }
      };
      return;
    }

    // Not yet approved — ask.
    panel.classList.remove('capture-active');
    approveBtn.classList.remove('hidden');
    dismissBtn.classList.remove('hidden');
    dismissBtn.textContent = 'Not now';
    if (alwaysWrap) alwaysWrap.classList.remove('hidden');

    title.textContent = 'Capture action items from this call?';
    body.textContent =
      `PingMeet will read ${assessment.platformLabel} captions for "${current.title}" and ` +
      `extract action items when the call ends. Turn captions on in the call for this to work. ` +
      `Nothing is recorded, and the transcript is deleted once the action items exist.`;

    approveBtn.onclick = async () => {
      approveBtn.disabled = true;
      const always = document.getElementById('captureAlwaysChk')?.checked;
      try {
        if (always) {
          await chrome.runtime.sendMessage({ type: 'SET_CAPTURE_CONSENT_MODE', mode: 'always' });
        }
        await chrome.runtime.sendMessage({ type: 'APPROVE_CAPTURE', meetingKey });
      } catch (error) {
        logger.warn('Approve capture failed', error?.message);
      } finally {
        approveBtn.disabled = false;
        // Re-render so the panel flips to the "capturing" state immediately.
        await this.updateCaptureConsent();
      }
    };

    dismissBtn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'DISMISS_CAPTURE', meetingKey });
      panel.classList.add('hidden');
    };
  }

  /**
   * Render the auth health card.
   *
   * Shows at most one provider — the most urgent — because two stacked cards in
   * a 400px popup is worse than one clear instruction. Priority:
   *   needs_reauth > degraded > enforced-policy notice.
   * A fully healthy connection renders nothing; the compact health line above
   * already covers that case.
   *
   * @param {Array<Object>} providers from CalendarAPI.getHealthSnapshot()
   */
  renderAuthCard(providers) {
    const card = document.getElementById('authCard');
    if (!card) return;

    const rank = p => {
      if (p.needsReauth || p.state === 'needs_reauth') return 3;
      if (p.state === 'degraded') return 2;
      if (p.policy?.detected) return 1;
      return 0;
    };

    const worst = (providers || []).reduce((acc, p) => (rank(p) > rank(acc || {}) ? p : acc), null);

    if (!worst || rank(worst) === 0) {
      card.classList.add('hidden');
      return;
    }

    const titleEl = document.getElementById('authCardTitle');
    const reasonEl = document.getElementById('authCardReason');
    const reconnectBtn = document.getElementById('authCardReconnect');
    const retryBtn = document.getElementById('authCardRetry');

    card.classList.remove('hidden', 'state-degraded', 'state-needs-reauth', 'state-policy');

    const who = worst.email ? `${worst.label} (${worst.email})` : worst.label;
    const needsReauth = worst.needsReauth || worst.state === 'needs_reauth';

    if (needsReauth) {
      card.classList.add('state-needs-reauth');
      titleEl.textContent = `${who} needs reconnecting`;
    } else if (worst.state === 'degraded') {
      card.classList.add('state-degraded');
      titleEl.textContent = `${who} — sync is retrying`;
    } else {
      card.classList.add('state-policy');
      titleEl.textContent = `${who} — enforced re-authorisation`;
    }

    reasonEl.textContent = worst.reason || '';

    // Reconnect only makes sense when a human actually has to act. Offering it
    // during a transient failure invites needless re-logins — the exact habit
    // this whole change set is trying to break.
    if (needsReauth) {
      reconnectBtn.classList.remove('hidden');
      reconnectBtn.textContent = worst.email ? `Reconnect ${worst.email}` : 'Reconnect';
      reconnectBtn.onclick = () => this.handleAuthCardReconnect(worst);
    } else {
      reconnectBtn.classList.add('hidden');
      reconnectBtn.onclick = null;
    }

    if (worst.state === 'degraded') {
      retryBtn.classList.remove('hidden');
      retryBtn.onclick = () => this.handleAuthCardRetry(retryBtn);
    } else {
      retryBtn.classList.add('hidden');
      retryBtn.onclick = null;
    }
  }

  /**
   * One-click reconnect straight from the card — no trip to Settings.
   * @param {Object} provider health-snapshot entry
   */
  async handleAuthCardReconnect(provider) {
    const btn = document.getElementById('authCardReconnect');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Reconnecting…';
    }
    try {
      const result = await CalendarAPI.reconnect(provider.provider, provider.authMode);
      if (result?.success) {
        await chrome.runtime.sendMessage({ type: 'TRIGGER_DOM_SYNC' });
      } else {
        logger.warn('Reconnect from auth card failed', result?.error);
      }
    } catch (error) {
      logger.error('Reconnect from auth card threw', error);
    } finally {
      if (btn) btn.disabled = false;
      await this.updateHealthLine();
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Force an immediate sync attempt rather than waiting for the next alarm.
   * @param {HTMLElement} btn
   */
  async handleAuthCardRetry(btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Retrying…';
    }
    try {
      await chrome.runtime.sendMessage({ type: 'TRIGGER_DOM_SYNC' });
    } catch (error) {
      logger.warn('Retry from auth card failed', error?.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Retry now';
      }
      await this.updateHealthLine();
    }
  }

  /**
   * Update duration statistics
   */
  async updateDurationStats() {
    try {
      const stats = await DurationTracker.getStatistics();
      document.getElementById('todayDuration').textContent = stats.today.formatted;
      document.getElementById('weekDuration').textContent = stats.week.formatted;
    } catch (error) {
      logger.error('Error updating duration stats', error);
    }
  }

  /**
   * Set up button event listeners
   * Helper to safely add event listener with null check
   */
  safeAddEventListener(elementId, event, handler) {
    const element = document.getElementById(elementId);
    if (element) {
      element.addEventListener(event, handler);
    } else {
      logger.warn(`Element '${elementId}' not found`);
    }
  }

  setupEventListeners() {
    this.safeAddEventListener('settingsBtn', 'click', () => this.showSettings());
    this.safeAddEventListener('backBtn', 'click', () => this.showMain());
    this.safeAddEventListener('saveBtn', 'click', () => this.saveSettings());

    // Clear all recaps.
    this.safeAddEventListener('recapClearBtn', 'click', async () => {
      await ActionItems.clearAll();
      await this.renderRecaps();
    });

    // Hard purge of any buffered transcripts. Deliberately a single obvious
    // control — a user who changes their mind about capture needs one way out,
    // not a hunt through settings.
    // Nuclear option: forget every meeting immediately. Deliberately confirmed,
    // because unlike the retention window this is not reversible.
    this.safeAddEventListener('purgeAllDataBtn', 'click', async e => {
      const btn = e.currentTarget;
      if (!confirm('Delete all action items, recaps, transcripts and meeting history now?')) {
        return;
      }
      const result = await chrome.runtime.sendMessage({ type: 'PURGE_ALL_MEETING_DATA' });
      btn.textContent = `Deleted (${result?.removedKeys ?? 0} entries)`;
      setTimeout(() => (btn.textContent = 'Delete all meeting data now'), 2500);
      await this.renderRecaps();
      await this.updateRetentionStatus();
    });

    this.safeAddEventListener('purgeTranscriptsBtn', 'click', async e => {
      const btn = e.currentTarget;
      const count = await TranscriptStore.purgeAll();
      btn.textContent = count ? `Deleted ${count} transcript(s)` : 'Nothing stored';
      setTimeout(() => (btn.textContent = 'Delete all stored transcripts now'), 2000);
    });
    // Consent mode applies immediately rather than waiting for Save. Withdrawing
    // consent is the kind of thing that should take effect the moment it is
    // asked for, not after a second confirming click.
    this.safeAddEventListener('captureConsentMode', 'change', async e => {
      const select = e.currentTarget;
      const mode = select.value === 'always' ? 'always' : 'ask';
      const hint = document.getElementById('captureConsentModeHint');
      select.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({
          type: 'SET_CAPTURE_CONSENT_MODE',
          mode,
        });
        await this.updateConsentModeControl();
        if (hint && mode === 'ask' && result?.stopped > 0) {
          hint.textContent = `Stopped capturing ${result.stopped} call(s) that were running under "capture every meeting". ${hint.textContent}`;
        }
      } catch (error) {
        logger.warn('Could not change capture consent mode', error?.message);
        if (hint) hint.textContent = 'Could not save that — try again.';
        // Put the control back to the value actually in force, so it never shows
        // a setting that was not applied.
        await this.updateConsentModeControl();
      } finally {
        select.disabled = false;
      }
    });

    this.safeAddEventListener('weeklyReportBtn', 'click', () => this.viewWeeklyReport());

    // Calendar filter buttons
    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        const filter = e.currentTarget.dataset.filter;
        this.setCalendarFilter(filter);
      });
    });

    // Calendar connection toggle buttons
    this.safeAddEventListener('googleToggleBtn', 'click', () => this.toggleGoogleSetup());
    this.safeAddEventListener('outlookToggleBtn', 'click', () => this.toggleOutlookSetup());

    // Google Calendar connection buttons - Simple mode
    this.safeAddEventListener('googleSimpleConnectBtn', 'click', () =>
      this.handleGoogleSimpleConnect()
    );
    this.safeAddEventListener('googleSimpleDisconnectBtn', 'click', () =>
      this.handleGoogleDisconnect()
    );

    // Google Calendar connection buttons - Advanced mode
    this.safeAddEventListener('googleConnectBtn', 'click', () => this.handleGoogleConnect());
    this.safeAddEventListener('googleDisconnectBtn', 'click', () => this.handleGoogleDisconnect());

    // Simple/Advanced mode toggles
    this.safeAddEventListener('showAdvancedGoogleBtn', 'click', () =>
      this.showGoogleAdvancedMode()
    );
    this.safeAddEventListener('showSimpleGoogleBtn', 'click', () => this.showGoogleSimpleMode());

    // Outlook Calendar buttons - Simple mode
    this.safeAddEventListener('outlookSimpleConnectBtn', 'click', () =>
      this.handleOutlookSimpleConnect()
    );
    this.safeAddEventListener('outlookSimpleDisconnectBtn', 'click', () =>
      this.handleOutlookDisconnect()
    );

    // Outlook Calendar buttons - Advanced mode
    this.safeAddEventListener('outlookConnectBtn', 'click', () => this.handleOutlookConnect());
    this.safeAddEventListener('outlookDisconnectBtn', 'click', () =>
      this.handleOutlookDisconnect()
    );
    this.safeAddEventListener('outlookOpenBtn', 'click', () => this.openOutlookCalendar());

    // Outlook Simple/Advanced mode toggles
    this.safeAddEventListener('showAdvancedOutlookBtn', 'click', () =>
      this.showOutlookAdvancedMode()
    );
    this.safeAddEventListener('showSimpleOutlookBtn', 'click', () => this.showOutlookSimpleMode());

    // Footer help link
    const footerHelp = document.getElementById('footerHelp');
    if (footerHelp) {
      footerHelp.addEventListener('click', e => {
        e.preventDefault();
        this.showSettings();
        // Scroll to help section after a brief delay
        setTimeout(() => {
          const helpSection = document.querySelector('.help-section');
          if (helpSection) {
            helpSection.scrollIntoView({ behavior: 'smooth' });
          }
        }, 100);
      });
    }

    // Display actual extension ID in redirect URI
    this.displayRedirectUri();

    // Event delegation for decline buttons (dynamically created)
    document.addEventListener('click', async e => {
      if (e.target.closest('.event-decline-btn')) {
        const btn = e.target.closest('.event-decline-btn');
        const eventId = btn.dataset.eventId;
        const source = btn.dataset.source;
        await this.handleDeclineMeeting(eventId, source);
      }
    });

    // DND quick-control buttons
    document.querySelectorAll('.dnd-btn[data-dnd-minutes]').forEach(btn => {
      btn.addEventListener('click', () => this.handleDndSet(btn.dataset.dndMinutes));
    });
    this.safeAddEventListener('dndOffBtn', 'click', () => this.handleDndSet('off'));

    // Sync now button
    this.safeAddEventListener('syncNowBtn', 'click', () => this.handleSyncNow());

    // Snooze all button
    this.safeAddEventListener('snoozeAllBtn', 'click', () => this.handleSnoozeAll(15));

    // Calendar list refresh
    this.safeAddEventListener('googleCalRefreshBtn', 'click', () =>
      this.renderGoogleCalendarList(true)
    );
  }

  /**
   * Render the Google calendar selection list. When `forceFetch` is true,
   * we ignore any cached list and re-fetch from Google.
   */
  async renderGoogleCalendarList(forceFetch = false) {
    const items = document.getElementById('googleCalendarItems');
    if (!items) return;
    items.innerHTML = '<div class="calendar-list-empty">Loading…</div>';

    let list;
    if (!forceFetch) {
      const cached = await chrome.storage.local.get('googleCalendarsCache');
      const c = cached.googleCalendarsCache;
      // The cache must record which dedupe version produced it. Without this,
      // an existing user keeps seeing the duplicate "Holidays in India" rows for
      // up to 24 hours after the fix ships, because the stale pre-dedupe list is
      // served straight from storage and CalendarAPI.dedupeCalendars never runs.
      const isFresh = c && Date.now() - c.fetchedAt < 24 * 60 * 60 * 1000;
      if (isFresh && c.dedupeVersion === CALENDAR_CACHE_VERSION) {
        list = c.calendars;
      }
    }
    if (!list) {
      const result = await CalendarAPI.listGoogleCalendars();
      if (!result.success) {
        // Most common failure: insufficient OAuth scope (403). Don't shout —
        // just hide the section. Sync continues working on the primary calendar.
        const err = String(result.error || '');
        const wrapper = document.getElementById('googleCalendarList');
        if (/403/.test(err)) {
          if (wrapper) {
            items.innerHTML = `
              <div class="calendar-list-empty">
                Multi-calendar selection unavailable.
                <span class="setting-hint">Reconnect Google to pick which calendars sync. Currently using your primary calendar.</span>
              </div>`;
          }
        } else {
          items.innerHTML = `<div class="calendar-list-empty">Couldn't load calendars (${this.escapeHtml(err)})</div>`;
        }
        return;
      }
      list = result.calendars;
      await chrome.storage.local.set({
        googleCalendarsCache: {
          calendars: list,
          fetchedAt: Date.now(),
          dedupeVersion: CALENDAR_CACHE_VERSION,
        },
      });
    }

    const enabled = await CalendarAPI.getEnabledGoogleCalendars();
    const enabledSet = new Set(enabled);

    // Sort: primary first, then alphabetical
    list.sort((a, b) => {
      if (a.primary && !b.primary) return -1;
      if (b.primary && !a.primary) return 1;
      return (a.summary || '').localeCompare(b.summary || '');
    });

    items.innerHTML = '';
    for (const cal of list) {
      const id = cal.primary ? 'primary' : cal.id;
      const label = document.createElement('label');
      label.className = 'calendar-list-item';
      const checked = enabledSet.has(id) ? 'checked' : '';
      label.innerHTML = `
        <input type="checkbox" data-cal-id="${this.escapeHtml(id)}" ${checked} />
        <span class="cal-color" style="background:${this.escapeHtml(cal.backgroundColor || '#888')}"></span>
        <span class="cal-name">${this.escapeHtml(cal.summary || cal.id)}</span>
        ${cal.primary ? '<span class="cal-primary">Primary</span>' : ''}
      `;
      items.appendChild(label);
    }

    items.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.addEventListener('change', async () => {
        const checked = Array.from(items.querySelectorAll('input[type="checkbox"]:checked')).map(
          c => c.dataset.calId
        );
        // Always keep at least primary if user unchecks everything.
        const effective = checked.length > 0 ? checked : ['primary'];
        await CalendarAPI.setEnabledGoogleCalendars(effective);
        // Trigger immediate re-sync so UI reflects new selection.
        await this.handleSyncNow();
      });
    });
  }

  async handleSnoozeAll(minutes = 15) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'SNOOZE_ALL', minutes });
      const count = resp?.snoozed || 0;
      const btn = document.getElementById('snoozeAllBtn');
      if (btn) {
        const original = btn.textContent;
        btn.textContent = count > 0 ? `+${minutes}m × ${count}` : 'No alarms';
        setTimeout(() => {
          btn.textContent = original;
        }, 2000);
      }
    } catch (error) {
      logger.error('Snooze all failed', error);
    }
  }

  /**
   * Manual sync trigger. Forces an immediate API + DOM sync regardless of the
   * 2-min periodic alarm cadence.
   */
  async handleSyncNow() {
    const btn = document.getElementById('syncNowBtn');
    if (!btn) return;
    if (btn.classList.contains('spinning')) return; // already in flight
    btn.classList.add('spinning');
    btn.disabled = true;
    try {
      await this.syncCalendarEvents();
      // Also poke the service worker to trigger DOM sync (covers Outlook/Google
      // tabs the user may have open without API auth).
      try {
        await chrome.runtime.sendMessage({ type: 'TRIGGER_DOM_SYNC' });
      } catch {
        /* ignore */
      }
      await this.loadEvents();
      this.renderEvents();
    } catch (error) {
      logger.error('Manual sync failed', error);
    } finally {
      btn.classList.remove('spinning');
      btn.disabled = false;
    }
  }

  /**
   * Set settings.dndUntil to suppress non-critical notifications.
   * @param {string} value - "60" / "240" minutes, "today" (until midnight), or "off"
   */
  async handleDndSet(value) {
    const settings = await StorageManager.getSettings();
    let dndUntil = 0;
    if (value === 'off') {
      dndUntil = 0;
    } else if (value === 'today') {
      const endOfDay = new Date();
      endOfDay.setHours(23, 59, 59, 999);
      dndUntil = endOfDay.getTime();
    } else {
      const minutes = parseInt(value, 10);
      if (Number.isFinite(minutes) && minutes > 0) {
        dndUntil = Date.now() + minutes * 60 * 1000;
      }
    }
    await StorageManager.saveSettings({ ...settings, dndUntil });
    await this.updateDndBar();
  }

  /**
   * Refresh the DND bar's visible state from settings.
   */
  async updateDndBar() {
    const bar = document.getElementById('dndBar');
    const text = document.getElementById('dndStatusText');
    const offBtn = document.getElementById('dndOffBtn');
    if (!bar || !text) return;

    const settings = await StorageManager.getSettings();
    const dndUntil = settings.dndUntil || 0;
    const active = dndUntil > Date.now();

    bar.classList.toggle('active', active);
    if (offBtn) offBtn.classList.toggle('hidden', !active);

    if (active) {
      const remainingMs = dndUntil - Date.now();
      const minutes = Math.round(remainingMs / 60000);
      let label;
      if (minutes >= 60) {
        const hours = Math.floor(minutes / 60);
        const mins = minutes % 60;
        label = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
      } else {
        label = `${minutes}m`;
      }
      text.textContent = `🔕 Quiet for ${label}`;
    } else {
      text.textContent = 'Notifications: ON';
    }
  }

  /**
   * Display the actual redirect URI for OAuth setup
   */
  displayRedirectUri() {
    const extensionId = chrome.runtime.id;
    const redirectUri = `https://${extensionId}.chromiumapp.org/`;

    const googleRedirectUriEl = document.getElementById('redirectUri');
    if (googleRedirectUriEl) {
      googleRedirectUriEl.textContent = redirectUri;
    }

    const outlookRedirectUriEl = document.getElementById('outlookRedirectUri');
    if (outlookRedirectUriEl) {
      outlookRedirectUriEl.textContent = redirectUri;
    }
  }

  /**
   * Toggle Google Calendar setup form visibility
   */
  toggleGoogleSetup() {
    const setup = document.getElementById('googleSetup');
    const toggleBtn = document.getElementById('googleToggleBtn');

    setup.classList.toggle('hidden');
    toggleBtn.classList.toggle('expanded');
  }

  /**
   * Toggle Outlook Calendar setup form visibility
   */
  toggleOutlookSetup() {
    const setup = document.getElementById('outlookSetup');
    const toggleBtn = document.getElementById('outlookToggleBtn');

    setup.classList.toggle('hidden');
    toggleBtn.classList.toggle('expanded');
  }

  /**
   * Open Outlook Calendar in new tab
   */
  openOutlookCalendar() {
    chrome.tabs.create({ url: 'https://outlook.office.com/calendar', active: true });
  }

  /**
   * Handle Outlook Calendar connect
   */
  async handleOutlookConnect() {
    const btn = document.getElementById('outlookConnectBtn');
    const clientIdInput = document.getElementById('outlookClientId');
    const clientId = clientIdInput.value.trim();

    // Validate Client ID
    if (!clientId) {
      alert('Please enter your Microsoft Application (client) ID');
      clientIdInput.focus();
      return;
    }

    // Basic GUID format validation
    const guidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!guidRegex.test(clientId)) {
      alert(
        'Invalid Client ID format. It should be a GUID (e.g., xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)'
      );
      clientIdInput.focus();
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Connecting...';

    try {
      const result = await CalendarAPI.connectOutlook(clientId);
      if (result.success) {
        await this.updateCalendarConnectionStatus();
        // Fetch events from API
        await this.syncCalendarEvents();
      } else {
        alert('Failed to connect: ' + result.error);
      }
    } catch (error) {
      logger.error('Outlook connection error', error);
      alert('Connection error: ' + error.message);
    } finally {
      btn.disabled = false;
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Handle Outlook Calendar disconnect
   */
  async handleOutlookDisconnect() {
    // Get the correct disconnect button based on what's visible
    const advancedBtn = document.getElementById('outlookDisconnectBtn');
    const simpleBtn = document.getElementById('outlookSimpleDisconnectBtn');
    const btn = advancedBtn?.classList.contains('hidden') ? simpleBtn : advancedBtn;

    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Disconnecting...';
    }

    try {
      const result = await CalendarAPI.disconnectOutlook();
      if (result.success) {
        await this.updateCalendarConnectionStatus();
        await this.loadEvents();
      } else {
        alert('Failed to disconnect: ' + result.error);
      }
    } catch (error) {
      logger.error('Outlook disconnect error', error);
      alert('Disconnect error: ' + error.message);
    } finally {
      if (btn) {
        btn.disabled = false;
      }
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Handle Outlook Calendar one-click connect (simple mode)
   */
  async handleOutlookSimpleConnect() {
    const btn = document.getElementById('outlookSimpleConnectBtn');

    btn.disabled = true;
    btn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" class="spinner"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" fill="none" opacity="0.3"/><path fill="currentColor" d="M12 2a10 10 0 0 1 10 10h-2a8 8 0 0 0-8-8V2z"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></path></svg> Connecting...';

    try {
      const result = await CalendarAPI.connectOutlookSimple();
      if (result.success) {
        await this.updateCalendarConnectionStatus();
        // Fetch events from API
        await this.syncCalendarEvents();
      } else {
        // Check if needs advanced mode
        if (result.needsAdvanced) {
          alert(
            'One-click Outlook connection is not configured yet. Please use Advanced mode to enter your Azure App credentials.\n\nOnce the developer configures the app, one-click will work for everyone.'
          );
          this.showOutlookAdvancedMode();
        } else {
          alert('Failed to connect: ' + result.error);
        }
      }
    } catch (error) {
      logger.error('Simple Outlook connection error', error);
      alert('Connection error: ' + error.message);
    } finally {
      btn.disabled = false;
      btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 23 23" style="margin-right: 8px;">
        <path fill="#f25022" d="M0 0h11v11H0z"/>
        <path fill="#00a4ef" d="M0 12h11v11H0z"/>
        <path fill="#7fba00" d="M12 0h11v11H12z"/>
        <path fill="#ffb900" d="M12 12h11v11H12z"/>
      </svg> Connect with Microsoft`;
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Show Outlook Advanced mode (custom Azure App)
   */
  showOutlookAdvancedMode() {
    const simpleSection = document.getElementById('outlookSimpleSection');
    const advancedSection = document.getElementById('outlookAdvancedSection');

    if (simpleSection) simpleSection.classList.add('hidden');
    if (advancedSection) advancedSection.classList.remove('hidden');
  }

  /**
   * Show Outlook Simple mode (one-click connect)
   */
  showOutlookSimpleMode() {
    const simpleSection = document.getElementById('outlookSimpleSection');
    const advancedSection = document.getElementById('outlookAdvancedSection');

    if (advancedSection) advancedSection.classList.add('hidden');
    if (simpleSection) simpleSection.classList.remove('hidden');
  }

  /**
   * Handle Google Calendar connect
   */
  async handleGoogleConnect() {
    const btn = document.getElementById('googleConnectBtn');
    const clientIdInput = document.getElementById('googleClientId');
    const clientSecretInput = document.getElementById('googleClientSecret');
    const clientId = clientIdInput.value.trim();
    const clientSecret = clientSecretInput.value.trim();

    // Validate Client ID
    if (!clientId) {
      alert('Please enter your Google OAuth Client ID');
      clientIdInput.focus();
      return;
    }

    if (!clientId.endsWith('.apps.googleusercontent.com')) {
      alert('Invalid Client ID. It should end with .apps.googleusercontent.com');
      clientIdInput.focus();
      return;
    }

    // Validate Client Secret
    if (!clientSecret) {
      alert('Please enter your Google OAuth Client Secret');
      clientSecretInput.focus();
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Connecting...';

    try {
      const result = await CalendarAPI.connectGoogle(clientId, clientSecret);
      if (result.success) {
        await this.updateCalendarConnectionStatus();
        // Fetch events from API
        await this.syncCalendarEvents();
      } else {
        alert('Failed to connect: ' + result.error);
      }
    } catch (error) {
      logger.error('Calendar connection error', error);
      alert('Connection error: ' + error.message);
    } finally {
      btn.disabled = false;
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Handle Google Calendar disconnect
   */
  async handleGoogleDisconnect() {
    // Get the correct disconnect button based on what's visible
    const advancedBtn = document.getElementById('googleDisconnectBtn');
    const simpleBtn = document.getElementById('googleSimpleDisconnectBtn');
    const btn = advancedBtn?.classList.contains('hidden') ? simpleBtn : advancedBtn;

    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Disconnecting...';
    }

    try {
      const result = await CalendarAPI.disconnectGoogle();
      if (result.success) {
        await this.updateCalendarConnectionStatus();
        // Clear API-sourced events
        await this.loadEvents();
      } else {
        alert('Failed to disconnect: ' + result.error);
      }
    } catch (error) {
      logger.error('Calendar disconnect error', error);
      alert('Disconnect error: ' + error.message);
    } finally {
      if (btn) {
        btn.disabled = false;
      }
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Handle Google Calendar one-click connect (simple mode)
   */
  async handleGoogleSimpleConnect() {
    const btn = document.getElementById('googleSimpleConnectBtn');

    btn.disabled = true;
    btn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" class="spinner"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" fill="none" opacity="0.3"/><path fill="currentColor" d="M12 2a10 10 0 0 1 10 10h-2a8 8 0 0 0-8-8V2z"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></path></svg> Connecting...';

    try {
      const result = await CalendarAPI.connectGoogleSimple();
      if (result.success) {
        await this.updateCalendarConnectionStatus();
        // Fetch events from API
        await this.syncCalendarEvents();
      } else {
        // Check for specific error about client_id
        if (
          result.error.includes('bad client id') ||
          result.error.includes('OAuth2 not granted') ||
          result.error.includes('OAuth2')
        ) {
          const message =
            'One-Click Connect is not configured.\n\n' +
            'To use this feature, the extension needs a configured OAuth2 client in Google Cloud Console.\n\n' +
            'For now, please use Advanced Mode to connect with your own Google OAuth credentials.\n\n' +
            'Click OK to switch to Advanced Mode.';
          alert(message);
          this.showGoogleAdvancedMode();
        } else {
          alert('Failed to connect: ' + result.error);
        }
      }
    } catch (error) {
      logger.error('Simple Google connection error', error);
      if (
        error.message.includes('bad client id') ||
        error.message.includes('OAuth2 not granted') ||
        error.message.includes('OAuth2')
      ) {
        const message =
          'One-Click Connect is not configured.\n\n' +
          'To use this feature, the extension needs a configured OAuth2 client in Google Cloud Console.\n\n' +
          'For now, please use Advanced Mode to connect with your own Google OAuth credentials.\n\n' +
          'Click OK to switch to Advanced Mode.';
        alert(message);
        this.showGoogleAdvancedMode();
      } else {
        alert('Connection error: ' + error.message);
      }
    } finally {
      btn.disabled = false;
      btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" style="margin-right: 8px;">
        <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
        <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
        <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
        <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
      </svg> Connect with Google`;
      await this.updateCalendarConnectionStatus();
    }
  }

  /**
   * Show Google Advanced mode (custom OAuth credentials)
   */
  showGoogleAdvancedMode() {
    const simpleSection = document.getElementById('googleSimpleSection');
    const advancedSection = document.getElementById('googleAdvancedSection');

    if (simpleSection) simpleSection.classList.add('hidden');
    if (advancedSection) advancedSection.classList.remove('hidden');
  }

  /**
   * Show Google Simple mode (one-click connect)
   */
  showGoogleSimpleMode() {
    const simpleSection = document.getElementById('googleSimpleSection');
    const advancedSection = document.getElementById('googleAdvancedSection');

    if (advancedSection) advancedSection.classList.add('hidden');
    if (simpleSection) simpleSection.classList.remove('hidden');
  }

  /**
   * Handle declining a meeting
   */
  async handleDeclineMeeting(eventId, source) {
    if (!confirm('Decline this meeting?')) {
      return;
    }

    try {
      let result;
      if (source.includes('google')) {
        result = await CalendarAPI.declineGoogleEvent(eventId);
      } else if (source.includes('outlook')) {
        result = await CalendarAPI.declineOutlookEvent(eventId);
      } else {
        alert('Cannot decline this event (unsupported source)');
        return;
      }

      if (result.success) {
        // Refresh events to show updated status
        await this.syncCalendarEvents();
        await this.loadEvents();
        this.renderEvents();
      } else if (this.isCancelledMeetingError(result.error)) {
        // The meeting was already cancelled — there's nothing to decline.
        // Quietly drop it from the list instead of showing a scary error.
        await this.removeEventLocally(eventId);
      } else {
        alert('Failed to decline meeting: ' + result.error);
      }
    } catch (error) {
      logger.error('Error declining meeting', error);
      if (this.isCancelledMeetingError(error.message)) {
        await this.removeEventLocally(eventId);
      } else {
        alert('Error declining meeting: ' + error.message);
      }
    }
  }

  /**
   * Detect the "can't respond to a cancelled meeting" class of errors from
   * Google / Microsoft Graph so we can handle them gracefully.
   */
  isCancelledMeetingError(message) {
    if (!message) return false;
    const m = String(message).toLowerCase();
    return m.includes('cancel'); // matches "canceled" and "cancelled"
  }

  /**
   * Remove an event from the stored list and re-render, without a server call.
   * Used when an event is already gone (e.g. cancelled) so the UI stays clean.
   */
  async removeEventLocally(eventId) {
    try {
      const events = await StorageManager.getEvents();
      const filtered = events.filter(e => e.id !== eventId);
      await StorageManager.saveEvents(filtered);
      // Also clear any pending reminder alarm/data for it.
      await chrome.runtime.sendMessage({ type: 'DECLINE_MEETING', eventId });
    } catch (e) {
      logger.warn('Could not remove event locally', e?.message);
    }
    await this.loadEvents();
    this.renderEvents();
  }

  /**
   * Sync calendar events from connected APIs
   */
  async syncCalendarEvents() {
    const status = await CalendarAPI.getConnectionStatus();
    let allEvents = [];

    if (status.google) {
      const result = await CalendarAPI.fetchGoogleEvents();
      if (result.success && result.events.length > 0) {
        allEvents = allEvents.concat(result.events);
      }
    }

    if (status.outlook) {
      const result = await CalendarAPI.fetchOutlookEvents();
      if (result.success && result.events.length > 0) {
        allEvents = allEvents.concat(result.events);
      }
    }

    if (allEvents.length > 0) {
      // Send events to service worker
      await chrome.runtime.sendMessage({
        type: 'CALENDAR_EVENTS',
        events: allEvents,
        source: 'api',
      });
      await CalendarAPI.updateLastSync();
      await this.loadEvents();
    }
  }

  /**
   * Update calendar connection status UI
   */
  async updateCalendarConnectionStatus() {
    const status = await CalendarAPI.getConnectionStatus();
    const connection = await chrome.storage.local.get('calendarConnection');
    const googleCredentials = await CalendarAPI.getCredentials('google');
    const outlookCredentials = await CalendarAPI.getCredentials('outlook');

    // Google connection
    const googleCard = document.getElementById('googleConnection');
    const googleStatus = document.getElementById('googleStatus');
    // Simple mode buttons
    const googleSimpleConnectBtn = document.getElementById('googleSimpleConnectBtn');
    const googleSimpleDisconnectBtn = document.getElementById('googleSimpleDisconnectBtn');
    // Advanced mode buttons
    const googleConnectBtn = document.getElementById('googleConnectBtn');
    const googleDisconnectBtn = document.getElementById('googleDisconnectBtn');
    const googleClientIdInput = document.getElementById('googleClientId');
    const googleClientSecretInput = document.getElementById('googleClientSecret');

    // Populate Google credentials fields if we have stored credentials
    if (googleCredentials?.clientId && googleClientIdInput) {
      googleClientIdInput.value = googleCredentials.clientId;
    }
    if (googleCredentials?.clientSecret && googleClientSecretInput) {
      googleClientSecretInput.value = googleCredentials.clientSecret;
    }

    // Check auth mode to determine which section to show
    const authMode = connection.calendarConnection?.google?.authMode;

    if (status.google) {
      const email = connection.calendarConnection?.google?.email || 'Connected';
      googleCard.classList.add('connected');
      googleStatus.textContent = email;
      googleStatus.classList.add('connected');

      // Reveal calendar selection list
      const listEl = document.getElementById('googleCalendarList');
      if (listEl) {
        listEl.classList.remove('hidden');
        this.renderGoogleCalendarList();
      }

      // Show disconnect button in the appropriate section
      if (authMode === 'simple') {
        // Show simple mode disconnect
        if (googleSimpleConnectBtn) googleSimpleConnectBtn.classList.add('hidden');
        if (googleSimpleDisconnectBtn) {
          googleSimpleDisconnectBtn.classList.remove('hidden');
          googleSimpleDisconnectBtn.textContent = 'Disconnect';
        }
        // Hide advanced section buttons
        if (googleConnectBtn) googleConnectBtn.classList.add('hidden');
        if (googleDisconnectBtn) googleDisconnectBtn.classList.add('hidden');
      } else {
        // Show advanced mode disconnect
        if (googleConnectBtn) googleConnectBtn.classList.add('hidden');
        if (googleDisconnectBtn) {
          googleDisconnectBtn.classList.remove('hidden');
          googleDisconnectBtn.textContent = 'Disconnect';
        }
        // Hide simple section buttons
        if (googleSimpleConnectBtn) googleSimpleConnectBtn.classList.add('hidden');
        if (googleSimpleDisconnectBtn) googleSimpleDisconnectBtn.classList.add('hidden');
        // Switch to advanced mode view
        this.showGoogleAdvancedMode();
      }
    } else {
      googleCard.classList.remove('connected');
      const googleNeedsReauth = !!connection.calendarConnection?.google?.needsReauth;
      googleStatus.textContent = googleNeedsReauth ? '⚠️ Reconnect required' : 'Not connected';
      googleStatus.classList.remove('connected');
      googleStatus.classList.toggle('needs-reauth', googleNeedsReauth);
      googleCard.classList.toggle('needs-reauth', googleNeedsReauth);

      // Hide calendar selection list when disconnected
      const listEl = document.getElementById('googleCalendarList');
      if (listEl) listEl.classList.add('hidden');

      // Reset simple mode buttons
      if (googleSimpleConnectBtn) {
        googleSimpleConnectBtn.classList.remove('hidden');
        if (googleNeedsReauth) {
          googleSimpleConnectBtn.setAttribute(
            'title',
            'Your previous session expired or was revoked. Click to reconnect.'
          );
        }
        googleSimpleConnectBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" style="margin-right: 8px;">
          <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
          <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
          <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
          <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
        </svg> Connect with Google`;
      }
      if (googleSimpleDisconnectBtn) googleSimpleDisconnectBtn.classList.add('hidden');

      // Reset advanced mode buttons
      if (googleConnectBtn) {
        googleConnectBtn.classList.remove('hidden');
        googleConnectBtn.textContent = 'Connect';
      }
      if (googleDisconnectBtn) googleDisconnectBtn.classList.add('hidden');
    }

    // Outlook connection
    const outlookCard = document.getElementById('outlookConnection');
    const outlookStatus = document.getElementById('outlookStatus');
    // Simple mode buttons
    const outlookSimpleConnectBtn = document.getElementById('outlookSimpleConnectBtn');
    const outlookSimpleDisconnectBtn = document.getElementById('outlookSimpleDisconnectBtn');
    // Advanced mode buttons
    const outlookConnectBtn = document.getElementById('outlookConnectBtn');
    const outlookDisconnectBtn = document.getElementById('outlookDisconnectBtn');
    const outlookClientIdInput = document.getElementById('outlookClientId');

    // Populate Outlook Client ID field if we have stored credentials
    if (outlookCredentials?.clientId && outlookClientIdInput) {
      outlookClientIdInput.value = outlookCredentials.clientId;
    }

    // Check auth mode to determine which section to show
    const outlookAuthMode = connection.calendarConnection?.outlook?.authMode;

    if (status.outlook) {
      const email = connection.calendarConnection?.outlook?.email || 'Connected';
      outlookCard.classList.add('connected');
      outlookStatus.textContent = email;
      outlookStatus.classList.add('connected');

      // Show disconnect button in the appropriate section
      if (outlookAuthMode === 'simple') {
        // Show simple mode disconnect
        if (outlookSimpleConnectBtn) outlookSimpleConnectBtn.classList.add('hidden');
        if (outlookSimpleDisconnectBtn) {
          outlookSimpleDisconnectBtn.classList.remove('hidden');
          outlookSimpleDisconnectBtn.textContent = 'Disconnect';
        }
        // Hide advanced section buttons
        if (outlookConnectBtn) outlookConnectBtn.classList.add('hidden');
        if (outlookDisconnectBtn) outlookDisconnectBtn.classList.add('hidden');
      } else {
        // Show advanced mode disconnect
        if (outlookConnectBtn) outlookConnectBtn.classList.add('hidden');
        if (outlookDisconnectBtn) {
          outlookDisconnectBtn.classList.remove('hidden');
          outlookDisconnectBtn.textContent = 'Disconnect';
        }
        // Hide simple section buttons
        if (outlookSimpleConnectBtn) outlookSimpleConnectBtn.classList.add('hidden');
        if (outlookSimpleDisconnectBtn) outlookSimpleDisconnectBtn.classList.add('hidden');
        // Switch to advanced mode view
        this.showOutlookAdvancedMode();
      }
    } else {
      outlookCard.classList.remove('connected');
      const outlookNeedsReauth = !!connection.calendarConnection?.outlook?.needsReauth;
      outlookStatus.textContent = outlookNeedsReauth ? '⚠️ Reconnect required' : 'Not connected';
      outlookStatus.classList.remove('connected');
      outlookStatus.classList.toggle('needs-reauth', outlookNeedsReauth);
      outlookCard.classList.toggle('needs-reauth', outlookNeedsReauth);

      // Reset simple mode buttons
      if (outlookSimpleConnectBtn) {
        outlookSimpleConnectBtn.classList.remove('hidden');
        if (outlookNeedsReauth) {
          outlookSimpleConnectBtn.setAttribute(
            'title',
            'Your previous session expired or was revoked. Click to reconnect.'
          );
        }
        outlookSimpleConnectBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 23 23" style="margin-right: 8px;">
          <path fill="#f25022" d="M0 0h11v11H0z"/>
          <path fill="#00a4ef" d="M0 12h11v11H0z"/>
          <path fill="#7fba00" d="M12 0h11v11H12z"/>
          <path fill="#ffb900" d="M12 12h11v11H12z"/>
        </svg> Connect with Microsoft`;
      }
      if (outlookSimpleDisconnectBtn) outlookSimpleDisconnectBtn.classList.add('hidden');

      // Reset advanced mode buttons
      if (outlookConnectBtn) {
        outlookConnectBtn.classList.remove('hidden');
        outlookConnectBtn.textContent = 'Connect';
      }
      if (outlookDisconnectBtn) outlookDisconnectBtn.classList.add('hidden');
    }

    // Show API warning if neither Google nor Outlook API is connected
    const apiWarning = document.getElementById('apiWarning');
    if (apiWarning) {
      if (!status.google && !status.outlook) {
        apiWarning.classList.remove('hidden');
      } else {
        apiWarning.classList.add('hidden');
      }
    }

    // Update status text to show sync method and last-synced time
    const statusText = document.getElementById('statusText');
    if (statusText) {
      if (status.google || status.outlook) {
        const connectedServices = [];
        if (status.google) connectedServices.push('Google');
        if (status.outlook) connectedServices.push('Outlook');
        const last = await CalendarAPI.getLastSync();
        const ago = last ? this.formatRelativeTime(new Date(last)) : 'never';
        statusText.textContent = `API (${connectedServices.join(' & ')}) • synced ${ago}`;
      } else {
        statusText.textContent = 'Monitoring calendar tabs...';
      }
    }
  }

  /**
   * Format an ISO date or Date as a short "X ago" relative string.
   */
  formatRelativeTime(date) {
    const ms = Date.now() - date.getTime();
    if (ms < 0) return 'just now';
    const sec = Math.floor(ms / 1000);
    if (sec < 10) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    return `${day}d ago`;
  }

  /**
   * View weekly report
   */
  async viewWeeklyReport() {
    try {
      await ReportGenerator.openReport();
    } catch (error) {
      logger.error('Error generating report', error);
      alert('Error generating report. Please try again.');
    }
  }

  /**
   * Load settings from storage
   */
  async loadSettings() {
    this.settings = await StorageManager.getSettings();
  }

  /**
   * Load events from storage
   */
  async loadEvents() {
    this.events = await StorageManager.getEvents();
    this.renderEvents();
  }

  /**
   * Set calendar filter and re-render
   */
  setCalendarFilter(filter) {
    this.currentFilter = filter;

    // Update active button
    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.filter === filter);
    });

    this.renderEvents();
  }

  /**
   * Render events list
   */
  renderEvents() {
    const eventsList = document.getElementById('eventsList');

    if (!this.events || this.events.length === 0) {
      eventsList.innerHTML =
        '<div class="no-events">No upcoming meetings found.<br>Make sure Google Calendar or Outlook is open.</div>';
      return;
    }

    // Apply calendar filter
    let filteredEvents = this.events;
    if (this.currentFilter === 'google') {
      filteredEvents = this.events.filter(
        e => e.source === 'google-api' || e.source === 'google-dom'
      );
    } else if (this.currentFilter === 'outlook') {
      filteredEvents = this.events.filter(
        e => e.source === 'outlook-api' || e.source === 'outlook-dom'
      );
    }

    // Sort by start time
    const sortedEvents = [...filteredEvents].sort((a, b) => {
      return new Date(a.startTime) - new Date(b.startTime);
    });

    // Limit to next 10 events (increased from 5 for unified view)
    const displayEvents = sortedEvents.slice(0, 10);

    if (displayEvents.length === 0) {
      eventsList.innerHTML = '<div class="no-events">No events from this calendar.</div>';
      return;
    }

    eventsList.innerHTML = displayEvents.map(event => this.renderEventItem(event)).join('');
  }

  /**
   * Render a single event item
   */
  renderEventItem(event) {
    const startTime = new Date(event.startTime);
    const now = new Date();
    const diff = startTime - now;

    // Format time
    const timeStr = startTime.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

    // Format countdown
    let countdownStr = '';
    if (diff > 0) {
      const hours = Math.floor(diff / (1000 * 60 * 60));
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

      if (hours > 0) {
        countdownStr = `in ${hours}h ${minutes}m`;
      } else if (minutes > 0) {
        countdownStr = `in ${minutes}m`;
      } else {
        countdownStr = 'starting now!';
      }
    } else {
      // Meeting has started — show that it's in progress and, when we know the
      // end time, how long until it ends.
      const endTime = event.endTime ? new Date(event.endTime) : null;
      const msLeft = endTime ? endTime - now : 0;
      if (msLeft > 0) {
        const minsLeft = Math.ceil(msLeft / (1000 * 60));
        countdownStr =
          minsLeft >= 60
            ? `in progress · ends in ${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m`
            : `in progress · ends in ${minsLeft}m`;
      } else {
        countdownStr = 'in progress';
      }
    }

    // Add conflict warning if present
    const conflictWarning = event.hasConflict
      ? `<span class="conflict-warning" title="Overlaps with ${event.conflictCount} other meeting${event.conflictCount > 1 ? 's' : ''}">!</span>`
      : '';

    // Check user's response status
    const userAttendee = event.attendees?.find(a => a.self);
    const userStatus = userAttendee?.responseStatus || 'needsAction';
    const isDeclined = userStatus === 'declined';

    // Action buttons.
    //
    // Only render the join affordance for a link the browser can actually open.
    // A `tel:`/`sip:`/`callto:` href (which some calendars supply as the first
    // conference entry point) renders a button that appears clickable and then
    // does nothing at all — worse than showing no button. Scheme-relative or
    // scheme-less values are equally bad: they resolve against the popup's own
    // chrome-extension:// origin.
    const joinUrl = this.webOpenableLink(event.meetingLink);
    const meetingLinkHtml =
      joinUrl && !isDeclined
        ? `<a href="${this.escapeHtml(joinUrl)}" class="event-link" target="_blank" rel="noopener noreferrer" title="Join meeting"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 10l4-4M7 4h5v5M4 7v5h5"/></svg></a>`
        : '';

    const declineButtonHtml =
      !isDeclined && (event.source?.includes('google') || event.source?.includes('outlook'))
        ? `<button class="event-decline-btn" data-event-id="${event.id}" data-source="${event.source}" title="Decline meeting"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 4L4 12M4 4l8 8"/></svg></button>`
        : '';

    const actionsHtml =
      meetingLinkHtml || declineButtonHtml
        ? `<div class="event-actions">${meetingLinkHtml}${declineButtonHtml}</div>`
        : '';

    // Attendees preview
    const attendeesHtml = this.renderAttendees(event);

    // Description/location preview
    const detailsHtml = this.renderEventDetails(event);

    // Source badge
    const sourceType = event.source?.includes('google')
      ? 'google'
      : event.source?.includes('outlook')
        ? 'outlook'
        : null;
    const sourceBadge = sourceType
      ? `<span class="event-source-badge ${sourceType}">${sourceType}</span>`
      : '';

    // Declined badge
    const declinedBadge = isDeclined ? `<span class="event-declined-badge">Declined</span>` : '';

    return `
      <div class="event-item ${event.hasConflict ? 'has-conflict' : ''} ${isDeclined ? 'declined' : ''}" data-event-id="${event.id}">
        <div class="event-time">${timeStr}</div>
        <div class="event-details">
          <div class="event-title">
            ${conflictWarning}
            <span class="event-title-text">${this.escapeHtml(event.title || 'Untitled Meeting')}</span>
            ${sourceBadge}
            ${declinedBadge}
          </div>
          <div class="event-countdown">${countdownStr}</div>
          ${attendeesHtml}
          ${detailsHtml}
        </div>
        ${actionsHtml}
      </div>
    `;
  }

  /**
   * Render attendees list
   */
  renderAttendees(event) {
    if (!event.attendees || event.attendees.length === 0) {
      return '';
    }

    const maxDisplay = 3;
    const displayAttendees = event.attendees.slice(0, maxDisplay);
    const remaining = event.attendees.length - maxDisplay;

    const attendeeNames = displayAttendees
      .map(a => {
        const name = a.name || a.email.split('@')[0];
        const statusClass =
          a.responseStatus === 'accepted'
            ? 'accepted'
            : a.responseStatus === 'declined'
              ? 'declined'
              : 'tentative';
        const statusText =
          a.responseStatus === 'accepted' ? 'Y' : a.responseStatus === 'declined' ? 'N' : '?';
        return `<span class="attendee" title="${this.escapeHtml(a.email)} (${a.responseStatus})"><span class="attendee-status ${statusClass}">${statusText}</span> ${this.escapeHtml(name)}</span>`;
      })
      .join('');

    const remainingHtml = remaining > 0 ? ` <span class="attendee-more">+${remaining}</span>` : '';

    return `<div class="event-attendees"><span class="attendees-label">With</span>${attendeeNames}${remainingHtml}</div>`;
  }

  /**
   * Render event details (description, location)
   */
  renderEventDetails(event) {
    const parts = [];

    if (event.location) {
      parts.push(`<span class="meta-location">${this.escapeHtml(event.location)}</span>`);
    }

    if (event.description && event.description.length > 0) {
      const shortDesc =
        event.description.length > 50
          ? event.description.substring(0, 47) + '...'
          : event.description;
      parts.push(`<span class="meta-description">${this.escapeHtml(shortDesc)}</span>`);
    }

    if (parts.length === 0) return '';

    return `<div class="event-meta">${parts.join('<span class="meta-separator">·</span>')}</div>`;
  }

  /**
   * Escape HTML to prevent XSS
   */
  /**
   * Normalise a meeting link to something the browser can open in a new tab, or
   * null if it cannot.
   *
   * Accepts only http/https. Everything else — tel:, sip:, callto:, and the
   * javascript:/data: schemes an attacker-controlled calendar description could
   * smuggle in — is rejected.
   *
   * @param {string|null|undefined} link
   * @returns {string|null}
   */
  webOpenableLink(link) {
    if (typeof link !== 'string') return null;
    const trimmed = link.trim();
    if (!trimmed) return null;
    try {
      const url = new URL(trimmed);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch {
      // Not an absolute URL. Relative values would resolve against the popup's
      // own chrome-extension:// origin, so they are never safe to render.
      return null;
    }
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Populate settings form (delegated to SettingsView).
   */
  populateSettings() {
    this.settingsView.render(this.settings);
  }

  /**
   * Save settings (delegated to SettingsView).
   */
  async saveSettings() {
    const saveBtn = document.getElementById('saveBtn');
    const originalText = saveBtn.textContent;

    const result = await this.settingsView.save(this.settings);

    if (result.ok) {
      this.settings = result.settings;
      saveBtn.textContent = 'Saved';
      saveBtn.style.background = '#28a745';
      setTimeout(() => {
        saveBtn.textContent = originalText;
        saveBtn.style.background = '';
        this.showMain();
      }, 1000);
      return;
    }

    // Save failed — surface errors and flash the button red.
    saveBtn.textContent = 'Error';
    saveBtn.style.background = '#dc3545';
    setTimeout(() => {
      saveBtn.textContent = originalText;
      saveBtn.style.background = '';
    }, 2000);

    if (result.errors?.length) {
      alert('Could not save:\n• ' + result.errors.join('\n• '));
    }
  }

  /**
   * Show settings view
   */
  showSettings() {
    document.getElementById('mainView').classList.add('hidden');
    document.getElementById('settingsView').classList.remove('hidden');
    // Refresh on every open: the mode can change from the in-call prompt while
    // Settings is closed, and showing a stale consent value is worse than
    // showing none.
    this.updateConsentModeControl();
    this.updateRetentionStatus();
  }

  /**
   * Show main view
   */
  showMain() {
    document.getElementById('settingsView').classList.add('hidden');
    document.getElementById('mainView').classList.remove('hidden');
  }

  /**
   * Set up AI-related event listeners
   */
  setupAIEventListeners() {
    document.getElementById('aiSaveKeyBtn').addEventListener('click', () => this.saveAIKey());
    document.getElementById('aiRemoveKeyBtn').addEventListener('click', () => this.removeAIKey());
    document.getElementById('refreshInsightsBtn').addEventListener('click', e => {
      e.stopPropagation(); // Prevent toggling accordion
      e.preventDefault();
      this.loadInsights(true);
    });

    // Provider change handler
    document
      .getElementById('aiProvider')
      .addEventListener('change', e => this.onProviderChange(e.target.value));

    // Temperature slider handler
    const tempSlider = document.getElementById('aiTemperature');
    const tempValue = document.getElementById('temperatureValue');
    tempSlider.addEventListener('input', e => {
      tempValue.textContent = e.target.value;
    });

    // Model change handler - hide temperature for reasoning models
    document
      .getElementById('aiModel')
      .addEventListener('change', e => this.onModelChange(e.target.value));

    // Initialize provider-specific UI
    this.onProviderChange(document.getElementById('aiProvider').value);
  }

  /**
   * Handle provider change
   */
  onProviderChange(provider) {
    const modelSelect = document.getElementById('aiModel');
    const customEndpointGroup = document.getElementById('customEndpointGroup');
    const apiKeyInput = document.getElementById('aiApiKey');

    // Show/hide custom endpoint
    if (provider === 'custom') {
      customEndpointGroup.classList.remove('hidden');
    } else {
      customEndpointGroup.classList.add('hidden');
    }

    // Update model options based on provider
    const modelOptions = {
      openai: [
        { value: 'gpt-5', label: 'GPT-5' },
        { value: 'gpt-5-mini', label: 'GPT-5 Mini' },
        { value: 'gpt-5-nano', label: 'GPT-5 Nano' },
        { value: 'gpt-4.1', label: 'GPT-4.1' },
        { value: 'gpt-4.1-mini', label: 'GPT-4.1 Mini' },
        { value: 'gpt-4.1-nano', label: 'GPT-4.1 Nano' },
        { value: 'o3', label: 'o3 (Reasoning)' },
        { value: 'o4-mini', label: 'o4-mini (Reasoning)' },
      ],
      anthropic: [
        { value: 'claude-opus-4-7', label: 'Claude Opus 4.7' },
        { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
        { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
      ],
      google: [
        { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
        { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
        { value: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
      ],
      custom: [{ value: 'custom-model', label: 'Custom Model (specify in endpoint)' }],
    };

    // Update model dropdown
    modelSelect.innerHTML = '';
    modelOptions[provider].forEach(opt => {
      const option = document.createElement('option');
      option.value = opt.value;
      option.textContent = opt.label;
      modelSelect.appendChild(option);
    });

    // Update placeholder
    const placeholders = {
      openai: 'sk-...',
      anthropic: 'sk-ant-...',
      google: 'AIza...',
      custom: 'Enter your API key',
    };
    apiKeyInput.placeholder = placeholders[provider];

    // Add helper text for custom provider
    const customHelp = document.getElementById('customEndpointGroup');
    if (provider === 'custom' && customHelp) {
      const helpNote = customHelp.querySelector('.custom-help-note');
      if (!helpNote) {
        const note = document.createElement('p');
        note.className = 'custom-help-note';
        note.style.cssText = 'font-size: 11px; color: var(--text-muted); margin-top: 4px;';
        note.textContent =
          'Enter an OpenAI-compatible API endpoint (e.g., Ollama, LM Studio, local LLMs)';
        customHelp.appendChild(note);
      }
    }

    // Trigger model change to update temperature visibility
    this.onModelChange(modelSelect.value);
  }

  /**
   * Handle model change - hide temperature for reasoning models
   */
  onModelChange(model) {
    const temperatureGroup = document.getElementById('temperatureGroup');

    // O1 models don't support temperature parameter
    if (model.startsWith('o1')) {
      temperatureGroup.classList.add('hidden');
    } else {
      temperatureGroup.classList.remove('hidden');
    }
  }

  /**
   * Update AI configuration status
   */
  async updateAIStatus() {
    const config = await AIInsights.getConfig();
    const statusEl = document.getElementById('aiStatus');
    const saveBtn = document.getElementById('aiSaveKeyBtn');
    const removeBtn = document.getElementById('aiRemoveKeyBtn');
    const keyInput = document.getElementById('aiApiKey');
    const insightsCard = document.getElementById('insightsCard');

    if (config) {
      // Load saved configuration
      document.getElementById('aiProvider').value = config.provider || 'openai';
      this.onProviderChange(config.provider || 'openai');
      document.getElementById('aiModel').value = config.model || 'gpt-5-mini';
      document.getElementById('aiTemperature').value = config.temperature || 0.7;
      document.getElementById('temperatureValue').textContent = config.temperature || 0.7;
      if (config.customEndpoint) {
        document.getElementById('aiCustomEndpoint').value = config.customEndpoint;
      }
      this.onModelChange(config.model || 'gpt-5-mini');

      statusEl.classList.add('configured');
      statusEl.querySelector('.ai-status-text').textContent =
        `AI insights enabled (${config.provider})`;
      saveBtn.classList.add('hidden');
      removeBtn.classList.remove('hidden');
      keyInput.value = '••••••••••••••••';
      keyInput.disabled = true;
      insightsCard.classList.remove('hidden');

      // Disable selects
      document.getElementById('aiProvider').disabled = true;
      document.getElementById('aiModel').disabled = true;
      document.getElementById('aiTemperature').disabled = true;

      // Load insights
      await this.loadInsights();
    } else {
      statusEl.classList.remove('configured');
      statusEl.querySelector('.ai-status-text').textContent = 'Not configured';
      saveBtn.classList.remove('hidden');
      removeBtn.classList.add('hidden');
      keyInput.value = '';
      keyInput.disabled = false;
      insightsCard.classList.add('hidden');

      // Enable selects
      document.getElementById('aiProvider').disabled = false;
      document.getElementById('aiModel').disabled = false;
      document.getElementById('aiTemperature').disabled = false;
    }
  }

  /**
   * Save AI configuration
   */
  async saveAIKey() {
    const key = document.getElementById('aiApiKey').value.trim();
    const provider = document.getElementById('aiProvider').value;
    const model = document.getElementById('aiModel').value;
    const temperature = parseFloat(document.getElementById('aiTemperature').value);
    const customEndpoint = document.getElementById('aiCustomEndpoint').value.trim();

    if (!key) {
      alert('Please enter your API key');
      return;
    }

    // Validate key format based on provider
    const keyPatterns = {
      openai: /^sk-/,
      anthropic: /^sk-ant-/,
      google: /^AIza/,
      custom: /.+/, // Any non-empty key for custom
    };

    if (!keyPatterns[provider].test(key)) {
      const examples = {
        openai: 'sk-...',
        anthropic: 'sk-ant-...',
        google: 'AIza...',
        custom: 'valid API key',
      };
      alert(`Please enter a valid ${provider} API key (format: ${examples[provider]})`);
      return;
    }

    // Validate custom endpoint
    if (provider === 'custom' && !customEndpoint) {
      alert('Please enter a custom API endpoint URL');
      return;
    }

    const config = {
      apiKey: key,
      provider,
      model,
      temperature: model.startsWith('o1') ? undefined : temperature, // O1 models don't support temperature
      customEndpoint: provider === 'custom' ? customEndpoint : undefined,
    };

    await AIInsights.saveConfig(config);
    await this.updateAIStatus();
  }

  /**
   * Remove AI API key
   */
  async removeAIKey() {
    if (confirm('Remove AI API key? Insights will no longer be generated.')) {
      await AIInsights.removeApiKey();
      await this.updateAIStatus();
    }
  }

  /**
   * Load and display AI insights
   * @param {boolean} forceRefresh - Whether to force refresh insights (default: false)
   */
  async loadInsights(forceRefresh = false) {
    // Ensure boolean type (fixes Issue #15: type coercion)
    forceRefresh = forceRefresh === true;

    const insightsList = document.getElementById('insightsList');
    const isConfigured = await AIInsights.isConfigured();

    // Show local insights even without AI key
    let insights;
    let isAIPowered = false;

    if (isConfigured) {
      insightsList.innerHTML = '<div class="insights-loading">Analyzing your schedule...</div>';

      if (forceRefresh) {
        await chrome.storage.local.remove('aiInsightsCache');
      }

      const result = await AIInsights.generateInsights(this.events);
      if (result.success) {
        insights = result.insights;
        isAIPowered = true;
      } else {
        // Fallback to local insights
        insights = AIInsights.generateLocalInsights(this.events);
        isAIPowered = false;
      }
    } else {
      // Use local insights only
      insights = AIInsights.generateLocalInsights(this.events);
      isAIPowered = false;

      // Show insights card if there are local insights
      if (insights.length > 0) {
        document.getElementById('insightsCard').classList.remove('hidden');
      }
    }

    this.renderInsights(insights, isAIPowered);
  }

  /**
   * Render insights list
   * @param {Array} insights - Array of insight objects
   * @param {boolean} isAIPowered - Whether insights are AI-generated or local
   */
  renderInsights(insights, isAIPowered = false) {
    const insightsList = document.getElementById('insightsList');

    if (!insights || insights.length === 0) {
      insightsList.innerHTML =
        '<div class="insight-item info"><span>Your schedule looks good!</span></div>';
      return;
    }

    const icons = {
      warning: `<svg class="insight-icon" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd"/>
      </svg>`,
      suggestion: `<svg class="insight-icon" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clip-rule="evenodd"/>
      </svg>`,
      info: `<svg class="insight-icon" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clip-rule="evenodd"/>
      </svg>`,
    };

    // Add source indicator (Issue #27: distinguish AI vs local insights)
    const sourceLabel = isAIPowered
      ? '<div class="insights-source ai-powered"><span class="source-badge">AI</span></div>'
      : '<div class="insights-source local"><span class="source-badge">Local</span></div>';

    insightsList.innerHTML =
      sourceLabel +
      insights
        .map(
          insight => `
      <div class="insight-item ${insight.type || 'info'}">
        ${icons[insight.type] || icons.info}
        <span>${this.escapeHtml(insight.text)}</span>
      </div>
    `
        )
        .join('');
  }

  /**
   * Set up quick create event listeners
   */
  setupQuickCreateListeners() {
    document
      .getElementById('quickCreateBtn')
      .addEventListener('click', () => this.showQuickCreateForm());
    document
      .getElementById('closeFormBtn')
      .addEventListener('click', () => this.hideQuickCreateForm());
    document
      .getElementById('cancelCreateBtn')
      .addEventListener('click', () => this.hideQuickCreateForm());
    document.getElementById('createEventBtn').addEventListener('click', () => this.createEvent());

    // Set default date to today
    const today = new Date().toISOString().split('T')[0];
    document.getElementById('eventDate').value = today;

    // Set default times (next hour to hour after)
    const now = new Date();
    const nextHour = new Date(now.setHours(now.getHours() + 1, 0, 0, 0));
    const hourAfter = new Date(nextHour.getTime() + 60 * 60 * 1000);

    document.getElementById('eventStartTime').value = nextHour.toTimeString().slice(0, 5);
    document.getElementById('eventEndTime').value = hourAfter.toTimeString().slice(0, 5);
  }

  /**
   * Show quick create form
   */
  async showQuickCreateForm() {
    // Update calendar options based on connections
    const status = await CalendarAPI.getConnectionStatus();
    const select = document.getElementById('eventCalendar');

    // Reset options
    select.innerHTML = '<option value="">Select calendar...</option>';

    if (status.google) {
      select.innerHTML += '<option value="google">Google Calendar</option>';
    }
    if (status.outlook) {
      select.innerHTML += '<option value="outlook">Outlook Calendar</option>';
    }

    if (!status.google && !status.outlook) {
      alert('Please connect a calendar first in Settings to create events.');
      return;
    }

    // Auto-select if only one option
    if (status.google && !status.outlook) {
      select.value = 'google';
    } else if (!status.google && status.outlook) {
      select.value = 'outlook';
    }

    document.getElementById('quickCreateBtn').classList.add('hidden');
    document.getElementById('quickCreateForm').classList.remove('hidden');
  }

  /**
   * Hide quick create form
   */
  hideQuickCreateForm() {
    document.getElementById('quickCreateForm').classList.add('hidden');
    document.getElementById('quickCreateBtn').classList.remove('hidden');

    // Reset form
    document.getElementById('eventTitle').value = '';
    document.getElementById('eventLocation').value = '';
    document.getElementById('eventDescription').value = '';
    document.getElementById('addMeetLink').checked = false;
  }

  /**
   * Create new calendar event
   */
  async createEvent() {
    const title = document.getElementById('eventTitle').value.trim();
    const date = document.getElementById('eventDate').value;
    const startTime = document.getElementById('eventStartTime').value;
    const endTime = document.getElementById('eventEndTime').value;
    const calendar = document.getElementById('eventCalendar').value;
    const location = document.getElementById('eventLocation').value.trim();
    const description = document.getElementById('eventDescription').value.trim();
    const addMeetLink = document.getElementById('addMeetLink').checked;

    // Validation
    if (!title) {
      alert('Please enter a meeting title');
      return;
    }
    if (!date || !startTime || !endTime) {
      alert('Please select date and time');
      return;
    }
    if (!calendar) {
      alert('Please select a calendar');
      return;
    }

    // Build datetime strings
    const startDateTime = `${date}T${startTime}:00`;
    const endDateTime = `${date}T${endTime}:00`;

    // Validate times
    if (new Date(endDateTime) <= new Date(startDateTime)) {
      alert('End time must be after start time');
      return;
    }

    const createBtn = document.getElementById('createEventBtn');
    createBtn.disabled = true;
    createBtn.textContent = 'Creating...';

    try {
      const eventData = {
        title,
        startTime: startDateTime,
        endTime: endDateTime,
        location,
        description,
        addMeetLink,
      };

      let result;
      if (calendar === 'google') {
        result = await CalendarAPI.createGoogleEvent(eventData);
      } else {
        result = await CalendarAPI.createOutlookEvent(eventData);
      }

      if (result.success) {
        // Show success
        createBtn.textContent = 'Created!';
        createBtn.style.background = '#28a745';

        // Refresh events list
        await this.syncCalendarEvents();

        setTimeout(() => {
          this.hideQuickCreateForm();
          createBtn.disabled = false;
          createBtn.textContent = 'Create Event';
          createBtn.style.background = '';
        }, 1500);
      } else {
        alert('Failed to create event: ' + result.error);
        createBtn.disabled = false;
        createBtn.textContent = 'Create Event';
      }
    } catch (error) {
      logger.error('Error creating event', error);
      alert('Error creating event: ' + error.message);
      createBtn.disabled = false;
      createBtn.textContent = 'Create Event';
    }
  }
}

// Initialize when DOM is loaded
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    const popup = new PopupUI();
    popup.init();
  });
} else {
  const popup = new PopupUI();
  popup.init();
}
