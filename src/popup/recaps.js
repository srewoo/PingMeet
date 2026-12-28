/** Caption capture consent, transcripts waiting to be processed, and action items. */

import { $, h } from '../ui/dom.js';
import { startOf, endOf } from '../ui/scene.js';
import { ActionItems } from '../utils/action-items.js';
import { confirmOnButton, toast } from './toast.js';

const send = message => chrome.runtime.sendMessage(message);

export class Recaps {
  constructor() {
    confirmOnButton($('recapClearBtn'), 'Delete every recap?', async () => {
      await ActionItems.clearAll();
      await this.renderRecaps();
    });
  }

  async render(events, settings) {
    this.events = events;
    this.settings = settings;
    await Promise.all([this.renderConsent(), this.renderPending(), this.renderRecaps()]);
  }

  // ==================== consent ====================

  async renderConsent() {
    const panel = $('captureConsent');
    const now = Date.now();
    const current = this.events.find(e => now >= startOf(e) - 5 * 60_000 && now <= endOf(e));
    if (!this.settings.captureCaptions || !current) return panel.classList.add('hidden');

    const state = await send({ type: 'ASSESS_CAPTURABILITY', event: current });
    if (!state || state.error || (state.dismissed && !state.approved)) {
      return panel.classList.add('hidden');
    }

    const view = this.consentView(state, current);
    $('captureConsentTitle').textContent = view.title;
    $('captureConsentBody').textContent = view.body;
    $('captureAlwaysWrap').classList.toggle('hidden', !view.approve);
    $('captureApproveBtn').classList.toggle('hidden', !view.approve);
    $('captureApproveBtn').onclick = () => this.approve(state.meetingKey);
    $('captureDismissBtn').textContent = view.dismissLabel;
    $('captureDismissBtn').onclick = e => this.act(e.currentTarget, view.dismissMessage);
    panel.classList.remove('hidden');
  }

  consentView(state, meeting) {
    const dismissMessage = { type: 'DISMISS_CAPTURE', meetingKey: state.meetingKey };
    if (!state.capturable) {
      const reasons = {
        desktop_app: `This ${state.platformLabel} call isn't open in the browser, and its desktop app can't be read. Join in the browser to capture it.`,
        no_meeting_link: 'This meeting has no video link, so there are no captions to read.',
      };
      return {
        title: 'No action items for this call',
        body:
          reasons[state.reason] ||
          'Only Google Meet and the browser versions of Zoom and Teams can be captured.',
        approve: false,
        dismissLabel: 'Hide',
        dismissMessage,
      };
    }
    if (state.approved) {
      return {
        title: `Reading captions in "${meeting.title}"`,
        body: 'Action items appear here when the call ends. If captions are off in the call, there is nothing to read.',
        approve: false,
        dismissLabel: 'Stop capturing',
        dismissMessage: { type: 'CAPTURE_STOP_REQUESTED', meetingKey: state.meetingKey },
      };
    }
    return {
      title: `Capture action items from "${meeting.title}"?`,
      body:
        `PingMeet reads the ${state.platformLabel} captions, sends them to your AI provider when ` +
        'the call ends, then deletes them. Switch captions on in the call first.',
      approve: true,
      dismissLabel: 'Not now',
      dismissMessage,
    };
  }

  async approve(meetingKey) {
    if ($('captureAlwaysChk').checked) {
      await send({ type: 'SET_CAPTURE_CONSENT_MODE', mode: 'always' });
    }
    await this.act($('captureApproveBtn'), { type: 'APPROVE_CAPTURE', meetingKey });
  }

  async act(button, message) {
    button.disabled = true;
    try {
      const reply = await send(message);
      if (reply?.error) toast(reply.error);
    } finally {
      button.disabled = false;
      await this.render(this.events, this.settings);
    }
  }

  // ==================== waiting transcripts ====================

  async renderPending() {
    const { pending = [] } = (await send({ type: 'LIST_PENDING_TRANSCRIPTS' })) || {};
    $('pendingTranscripts').classList.toggle('hidden', !pending.length);
    $('pendingList').replaceChildren(
      ...pending.map(item => {
        const generate = h('button', { class: 'btn' }, 'Get action items');
        generate.addEventListener('click', () => this.generate(generate, item.meetingKey));
        return h(
          'li',
          { class: 'pending' },
          h(
            'div',
            {},
            h('p', { class: 'clip' }, item.title),
            h('p', { class: 'muted small' }, `${item.lines} caption lines`)
          ),
          generate
        );
      })
    );
  }

  async generate(button, meetingKey) {
    button.disabled = true;
    button.textContent = 'Working';
    const result = await send({ type: 'GENERATE_RECAP_NOW', meetingKey });
    if (!result?.success) toast(`No action items yet: ${result?.error || 'unknown error'}`);
    await Promise.all([this.renderPending(), this.renderRecaps()]);
  }

  // ==================== recaps ====================

  async renderRecaps() {
    const recaps = await ActionItems.list();
    $('recapSection').classList.toggle('hidden', !recaps.length && !this.settings.captureCaptions);
    $('recapClearBtn').classList.toggle('hidden', !recaps.length);
    $('recapList').replaceChildren(
      ...(recaps.length
        ? recaps.map(r => this.recap(r))
        : [h('p', { class: 'muted' }, 'None yet. They appear after a call you chose to capture.')])
    );
  }

  recap(recap) {
    const open = (recap.items || []).filter(i => !i.done).length;
    const when =
      recap.startTime &&
      new Date(recap.startTime).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
    const copy = h('button', { class: 'btn' }, 'Copy');
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(ActionItems.toMarkdown(recap));
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy'), 1500);
    });
    const remove = h('button', { class: 'btn' }, 'Delete');
    confirmOnButton(remove, 'Delete it?', async () => {
      await ActionItems.remove(recap.meetingKey);
      await this.renderRecaps();
    });

    return h(
      'article',
      { class: 'recap' },
      h('h3', { class: 'strong' }, recap.title),
      h(
        'p',
        { class: 'muted small' },
        [when, recap.items?.length ? (open ? `${open} open` : 'all done') : null]
          .filter(Boolean)
          .join(', ')
      ),
      recap.transcriptTruncated &&
        h('p', { class: 'small' }, 'Part of this call was not captured, so items may be missing.'),
      recap.summary && h('p', {}, recap.summary),
      recap.items?.length
        ? h('ul', {}, ...recap.items.map((item, i) => this.item(recap.meetingKey, item, i)))
        : h('p', { class: 'muted' }, 'Nobody committed to anything in this call.'),
      h('div', { class: 'row' }, copy, remove)
    );
  }

  item(meetingKey, item, index) {
    const details = [item.owner, item.due && `due ${item.due}`].filter(Boolean).join(', ');
    return h(
      'li',
      { class: item.done ? 'done' : null },
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          checked: !!item.done,
          onChange: async () => {
            await ActionItems.toggleItem(meetingKey, index);
            await this.renderRecaps();
          },
        }),
        h(
          'span',
          {},
          h('span', { class: 'recap-action' }, item.action),
          details && h('small', { class: 'muted' }, details),
          // The quote lets you check a commitment you don't remember making.
          item.quote && h('small', { class: 'muted' }, `“${item.quote}”`)
        )
      )
    );
  }
}
