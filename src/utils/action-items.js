/**
 * Action-item extraction from a captured meeting transcript.
 *
 * Runs once, when a meeting ends. Sends the dialogue to the user's own
 * configured LLM (BYO key — PingMeet ships no key and proxies nothing), stores
 * the resulting recap, and then DELETES the raw transcript: the recap is the
 * deliverable, the transcript is working data.
 */

import { LLMClient } from './llm-client.js';
import { StorageManager } from './storage.js';
import { TranscriptStore } from './transcript-store.js';
import { logger } from './logger.js';

export class ActionItems {
  static STORAGE_KEY = 'meetingRecaps';

  /**
   * Fallback retention only. The authoritative window is
   * settings.dataRetentionDays, applied by retention.js — this constant is used
   * when settings are unreadable, so save() can never be the thing that keeps
   * recaps forever.
   */
  static RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

  /** Don't bother the model (or the user's wallet) with a near-empty transcript. */
  static MIN_DIALOGUE_CHARS = 400;

  /**
   * Most recent summary segments kept when a meeting is recapped more than once.
   * Bounds growth without discarding useful context from the call.
   */
  static MAX_SUMMARY_PARTS = 3;

  static SYSTEM_PROMPT = [
    'You extract action items from meeting transcripts.',
    '',
    'The transcript comes from live auto-generated captions, so expect garbled',
    'words, missing punctuation, and misattributed speakers. Work with it; do not',
    'complain about quality.',
    '',
    'Rules:',
    '- Only list commitments that were actually made. Do not invent plausible',
    '  follow-ups, and do not pad the list to look thorough.',
    '- An action item needs a concrete action. "We discussed pricing" is not one.',
    '- owner: the person who committed, exactly as named in the transcript. Use',
    '  null if genuinely unclear — never guess.',
    '- due: an ISO date (YYYY-MM-DD) only if a specific date or clearly resolvable',
    '  relative date was stated. Otherwise null.',
    '- quote: a short verbatim snippet the item came from, so the user can verify it.',
    '- If nothing was committed to, return an empty items array. That is a valid,',
    '  useful answer.',
    '',
    'Return ONLY valid JSON, no markdown fences, in exactly this shape:',
    '{',
    '  "summary": "two or three sentences on what the meeting decided",',
    '  "items": [',
    '    {"action": "...", "owner": "name or null", "due": "YYYY-MM-DD or null", "quote": "..."}',
    '  ],',
    '  "decisions": ["decision made, if any"]',
    '}',
  ].join('\n');

  /**
   * Generate a recap for a finished meeting.
   *
   * @param {string} meetingKey
   * @param {Object} [event] the calendar event, for title/attendee context
   * @returns {Promise<{success: boolean, recap?: Object, error?: string, reason?: string}>}
   */
  static async generate(meetingKey, event = null) {
    if (!(await LLMClient.isConfigured())) {
      // Stated plainly rather than failing silently — this feature is LLM-only
      // by design, and a user with no key deserves to know why nothing appeared.
      return { success: false, reason: 'no_api_key', error: 'No AI provider configured' };
    }

    const dialogue = await TranscriptStore.toDialogue(meetingKey);
    if (!dialogue || dialogue.length < this.MIN_DIALOGUE_CHARS) {
      await TranscriptStore.remove(meetingKey);
      return {
        success: false,
        reason: 'insufficient_transcript',
        error: 'Not enough captured speech to summarise',
      };
    }

    const record = await TranscriptStore.get(meetingKey);
    const userPrompt = this.buildPrompt(dialogue, event, record);

    const result = await LLMClient.complete({
      system: this.SYSTEM_PROMPT,
      user: userPrompt,
      maxTokens: 1500,
      temperature: 0.1, // extraction, not creativity
    });

    if (!result.success) {
      // Keep the transcript on failure so the user can retry rather than losing
      // the meeting entirely. sweepStale() still bounds how long it survives.
      return { success: false, reason: 'llm_error', error: result.error };
    }

    const parsed = LLMClient.parseJSON(result.text);
    if (!parsed || !Array.isArray(parsed.items)) {
      return {
        success: false,
        reason: 'unparseable',
        error: 'Model did not return usable JSON',
      };
    }

    const recap = {
      meetingKey,
      title: event?.title || record?.meta?.title || 'Untitled meeting',
      platform: record?.meta?.platform || null,
      startTime: event?.startTime || record?.meta?.startTime || null,
      generatedAt: Date.now(),
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      decisions: Array.isArray(parsed.decisions)
        ? parsed.decisions.filter(d => typeof d === 'string')
        : [],
      items: this.normaliseItems(parsed.items),
      // Surfaced in the UI: a truncated transcript means the recap may be
      // missing the earlier part of the call, and the user should know.
      transcriptTruncated: !!record?.truncated,
    };

    await this.save(recap);

    // The recap exists, so the raw conversation text has served its purpose.
    await TranscriptStore.remove(meetingKey);

    logger.debug(`Generated recap for "${recap.title}" — ${recap.items.length} action item(s)`);
    return { success: true, recap };
  }

  /**
   * Assemble the user turn. Calendar context (title, attendee names) measurably
   * improves owner attribution, because captions often render a display name
   * differently from how colleagues say it aloud.
   */
  static buildPrompt(dialogue, event, record) {
    const parts = [];

    const title = event?.title || record?.meta?.title;
    if (title) parts.push(`Meeting: ${title}`);

    if (event?.startTime) {
      // Give the model a concrete date so "by Friday" can be resolved.
      parts.push(`Date: ${new Date(event.startTime).toISOString().slice(0, 10)}`);
    }

    const attendees = (event?.attendees || [])
      .map(a => a.name || a.email)
      .filter(Boolean)
      .slice(0, 25);
    if (attendees.length) {
      parts.push(`Invited: ${attendees.join(', ')}`);
    }

    if (record?.truncated) {
      parts.push(
        'NOTE: the transcript was truncated and begins mid-meeting; earlier context is missing.'
      );
    }

    parts.push('', 'Transcript:', dialogue);
    return parts.join('\n');
  }

  /**
   * Coerce model output into a predictable shape and drop junk entries.
   * Never trust field types from a model.
   */
  static normaliseItems(items) {
    return items
      .map(raw => {
        if (!raw || typeof raw !== 'object') return null;
        const action = typeof raw.action === 'string' ? raw.action.trim() : '';
        if (!action) return null;

        return {
          action,
          owner: typeof raw.owner === 'string' && raw.owner.trim() ? raw.owner.trim() : null,
          due: this.normaliseDue(raw.due),
          quote: typeof raw.quote === 'string' ? raw.quote.trim().slice(0, 300) : '',
          done: false,
        };
      })
      .filter(Boolean);
  }

  /** Accept only a real ISO date; anything else becomes null rather than a lie. */
  static normaliseDue(due) {
    if (typeof due !== 'string') return null;
    const match = due.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (!match) return null;
    const date = new Date(`${match[1]}T00:00:00`);
    return Number.isNaN(date.getTime()) ? null : match[1];
  }

  // ==================== persistence ====================

  /** @returns {Promise<Array<Object>>} recaps, newest first */
  static async list() {
    const data = await chrome.storage.local.get(this.STORAGE_KEY);
    const recaps = Array.isArray(data[this.STORAGE_KEY]) ? data[this.STORAGE_KEY] : [];
    return recaps.sort((a, b) => (b.generatedAt || 0) - (a.generatedAt || 0));
  }

  /**
   * Cutoff timestamp from the user's retention setting.
   *
   * Read via StorageManager rather than importing Retention, to avoid a circular
   * import (retention.js reads recaps). Returns -Infinity for "never delete", so
   * the filter keeps everything.
   *
   * @returns {Promise<number>}
   */
  static async retentionCutoff() {
    try {
      const settings = await StorageManager.getSettings();
      const days = Number(settings?.dataRetentionDays);
      if (days === 0) return -Infinity;
      const effective = Number.isFinite(days) && days > 0 ? days : 30;
      return Date.now() - effective * 24 * 60 * 60 * 1000;
    } catch {
      return Date.now() - this.RETENTION_MS;
    }
  }

  static async save(recap) {
    const recaps = await this.list();

    // MERGE with any existing recap for this meeting, don't replace it.
    //
    // Replacing was silent data loss. A meeting can legitimately be recapped
    // more than once — the user navigates the tab away and comes back, or the
    // end-time backstop fires while the call runs over. Each pass sees only the
    // transcript captured since the last one, so replacing left the user with
    // just the final segment of their call.
    const existing = recaps.find(r => r.meetingKey === recap.meetingKey);
    const merged = existing ? this.mergeRecaps(existing, recap) : recap;

    const next = recaps.filter(r => r.meetingKey !== recap.meetingKey);
    next.unshift(merged);

    // Prune on write using the user's configured window, so a recap can't
    // outlive it even if the scheduled sweep hasn't run yet.
    const cutoff = await this.retentionCutoff();
    const pruned = next.filter(r => (r.generatedAt || 0) >= cutoff);

    await chrome.storage.local.set({ [this.STORAGE_KEY]: pruned });
  }

  /**
   * Combine two recaps for the same meeting into one.
   *
   * Rules, and why:
   *  - items: union, deduped on normalised action text. The EARLIER copy wins on
   *    `done`, so ticking something off survives a later regeneration — losing a
   *    user's completed state would be worse than a duplicate.
   *  - decisions: union, deduped.
   *  - summary: each pass covers a different slice of the call, so keep both,
   *    capped so repeated regeneration can't grow it without bound.
   *  - transcriptTruncated: sticky — once true, the combined recap is still
   *    missing something and must keep saying so.
   *
   * @param {Object} existing
   * @param {Object} incoming
   * @returns {Object}
   */
  static mergeRecaps(existing, incoming) {
    const norm = text =>
      String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    const byAction = new Map();
    for (const item of existing.items || []) {
      byAction.set(norm(item.action), item);
    }
    for (const item of incoming.items || []) {
      const key = norm(item.action);
      const prior = byAction.get(key);
      if (!prior) {
        byAction.set(key, item);
        continue;
      }
      // Same action seen twice: keep the richer fields, but never un-tick it.
      byAction.set(key, {
        ...item,
        owner: prior.owner || item.owner,
        due: prior.due || item.due,
        quote: prior.quote || item.quote,
        done: prior.done || item.done,
      });
    }

    const decisions = [];
    const seenDecisions = new Set();
    for (const d of [...(existing.decisions || []), ...(incoming.decisions || [])]) {
      const key = norm(d);
      if (!key || seenDecisions.has(key)) continue;
      seenDecisions.add(key);
      decisions.push(d);
    }

    // Track summary SEGMENTS explicitly rather than capping the joined string.
    //
    // Slicing `[existing.summary, incoming.summary]` could never trim anything —
    // it is always a 2-element array, so the joined text grew by one summary on
    // every regeneration. Keeping the parts as a list makes the cap real.
    const priorParts = Array.isArray(existing.summaryParts)
      ? existing.summaryParts
      : [existing.summary];

    const summaryParts = [...priorParts, incoming.summary]
      .map(s => String(s || '').trim())
      .filter(Boolean)
      .filter((s, i, arr) => arr.indexOf(s) === i)
      .slice(-this.MAX_SUMMARY_PARTS);

    return {
      ...existing,
      ...incoming,
      summaryParts,
      summary: summaryParts.join(' '),
      decisions,
      items: Array.from(byAction.values()),
      transcriptTruncated: !!existing.transcriptTruncated || !!incoming.transcriptTruncated,
      // Surfaced in the UI so the user knows this covers more than one capture.
      partCount: (existing.partCount || 1) + 1,
      generatedAt: Math.max(existing.generatedAt || 0, incoming.generatedAt || 0),
    };
  }

  /** Toggle an item's done state, addressed by meeting + index. */
  static async toggleItem(meetingKey, index) {
    const recaps = await this.list();
    const recap = recaps.find(r => r.meetingKey === meetingKey);
    if (!recap?.items?.[index]) return false;

    recap.items[index].done = !recap.items[index].done;
    await chrome.storage.local.set({ [this.STORAGE_KEY]: recaps });
    return true;
  }

  static async remove(meetingKey) {
    const recaps = await this.list();
    await chrome.storage.local.set({
      [this.STORAGE_KEY]: recaps.filter(r => r.meetingKey !== meetingKey),
    });
  }

  static async clearAll() {
    await chrome.storage.local.remove(this.STORAGE_KEY);
  }

  /**
   * Render a recap as markdown for copy/paste into a ticket or a message.
   * @param {Object} recap
   * @returns {string}
   */
  static toMarkdown(recap) {
    const lines = [`# ${recap.title}`];

    if (recap.startTime) {
      lines.push(`_${new Date(recap.startTime).toLocaleString()}_`);
    }
    if (recap.partCount > 1) {
      lines.push('', `_Combined from ${recap.partCount} capture segments._`);
    }
    if (recap.transcriptTruncated) {
      lines.push('', '> Transcript was truncated — earlier context may be missing.');
    }
    if (recap.summary) {
      lines.push('', '## Summary', recap.summary);
    }
    if (recap.decisions?.length) {
      lines.push('', '## Decisions', ...recap.decisions.map(d => `- ${d}`));
    }

    lines.push('', '## Action items');
    if (!recap.items?.length) {
      lines.push('_No commitments were captured._');
    } else {
      for (const item of recap.items) {
        const bits = [`- [${item.done ? 'x' : ' '}] ${item.action}`];
        if (item.owner) bits.push(`**${item.owner}**`);
        if (item.due) bits.push(`_due ${item.due}_`);
        lines.push(bits.join(' — '));
      }
    }

    return lines.join('\n');
  }
}
