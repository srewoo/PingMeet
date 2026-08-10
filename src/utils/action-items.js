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
   * Transcript budget for ONE request, in characters.
   *
   * A two-hour call runs to roughly 150k characters of captions — well past the
   * context window of the smaller models people configure, and expensive even on
   * the large ones. Anything above this is extracted chunk by chunk and merged,
   * so a long meeting produces a complete recap instead of a context-length
   * error. ~4 chars/token puts a chunk near 10k input tokens.
   */
  static MAX_PROMPT_CHARS = 40_000;

  /**
   * Characters of the previous chunk replayed at the start of the next one, so a
   * commitment spoken across a chunk boundary isn't lost by the split.
   */
  static CHUNK_OVERLAP_CHARS = 1_200;

  /**
   * Hard ceiling on requests per recap. At MAX_PROMPT_CHARS this covers the
   * whole 400k-character transcript cap, and bounds cost on a pathological one.
   */
  static MAX_CHUNKS = 12;

  /**
   * Most recent summary segments kept when a meeting is recapped more than once.
   * Bounds growth without discarding useful context from the call.
   */
  static MAX_SUMMARY_PARTS = 3;

  static SYSTEM_PROMPT = [
    'You extract action items from meeting transcripts.',
    '',
    'The transcript comes from live auto-generated captions, so expect garbled',
    'words, missing punctuation, merged sentences, and misattributed speakers.',
    'Work with it; do not complain about quality.',
    '',
    'WHAT COUNTS AS AN ACTION ITEM',
    'Someone committed to doing something specific. Either form counts:',
    '- self-assignment — "I\'ll send the deck tonight"',
    '- an accepted request — "Can you review the PR?" ... "Yeah, I\'ll do it today"',
    '',
    'These do NOT count:',
    '- an unanswered request — nobody took it on',
    '- hypotheticals and wishes — "we should probably automate this someday"',
    '- work already finished — "I sent it yesterday"',
    '- topics discussed without a commitment — "we talked about pricing"',
    'When in doubt, leave it out. A short honest list is worth more than a long',
    'speculative one; the user checks these against their own memory of the call.',
    '',
    'FIELDS',
    '- action: imperative and self-contained, so it makes sense a week later out',
    '  of context. "Send Q3 pricing sheet to Priya", not "send it over".',
    '- owner: who committed. Prefer the name as it appears in the invited list',
    '  when it clearly matches the speaker; otherwise use the transcript name.',
    '  Use null when genuinely unclear — never guess, and never write the string',
    '  "null", "unknown", "TBD" or "team".',
    '- due: ISO date (YYYY-MM-DD). Resolve relative dates ("Friday", "end of',
    '  week", "in two weeks") against the meeting date given below. Use null for',
    '  vague timing ("soon", "next sprint") — a wrong date is worse than none.',
    '- quote: a SHORT VERBATIM span copied from the transcript, so the user can',
    '  verify the item. If you cannot quote it, do not report the item.',
    '',
    'OTHER RULES',
    '- One entry per commitment. If the same thing is restated or reconfirmed',
    '  later in the call, merge it into one item with the latest owner and date.',
    '- decisions are choices the group settled on ("we ship Friday, not Monday"),',
    '  not tasks. Do not repeat an action item as a decision.',
    '- Write in the language the meeting was held in.',
    '- If nothing was committed to, return an empty items array. That is a valid,',
    '  useful answer — do not pad it.',
    '',
    'Return ONLY valid JSON, no markdown fences, no commentary, in exactly this shape:',
    '{',
    '  "summary": "two or three sentences: what this covered and what changed as a result",',
    '  "items": [',
    '    {"action": "...", "owner": "name or null", "due": "YYYY-MM-DD or null", "quote": "..."}',
    '  ],',
    '  "decisions": ["decision the group settled on, if any"]',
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
    const chunks = this.splitDialogue(dialogue);

    const extraction =
      chunks.length === 1
        ? await this.extractChunk(chunks[0], event, record, null)
        : await this.extractLongMeeting(chunks, event, record);

    if (!extraction.success) {
      // Keep the transcript on failure so the user can retry rather than losing
      // the meeting entirely. sweepStale() still bounds how long it survives.
      return extraction;
    }

    const parsed = extraction.parsed;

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
      transcriptTruncated: !!record?.truncated || !!extraction.chunksDropped,
      // How many passes a long meeting needed; 1 for an ordinary call.
      chunkCount: chunks.length,
    };

    await this.save(recap);

    // The recap exists, so the raw conversation text has served its purpose.
    await TranscriptStore.remove(meetingKey);

    logger.debug(`Generated recap for "${recap.title}" — ${recap.items.length} action item(s)`);
    return { success: true, recap };
  }

  // ==================== long meetings ====================

  /**
   * Split a transcript into model-sized pieces on line boundaries.
   *
   * Splitting mid-line would cut a caption in half and orphan its speaker
   * label, so pieces end at the last complete line that fits. Consecutive
   * pieces overlap slightly so a commitment spoken across the seam survives.
   *
   * @param {string} dialogue
   * @returns {string[]} one entry for a normal meeting, several for a long one
   */
  static splitDialogue(dialogue) {
    if (dialogue.length <= this.MAX_PROMPT_CHARS) return [dialogue];

    const lines = dialogue.split('\n');
    const chunks = [];
    let current = [];
    let size = 0;

    const flush = () => {
      if (!current.length) return;
      chunks.push(current.join('\n'));
      // Replay the tail of this chunk at the head of the next one.
      const overlap = [];
      let overlapSize = 0;
      for (let i = current.length - 1; i >= 0; i--) {
        if (overlapSize + current[i].length > this.CHUNK_OVERLAP_CHARS) break;
        overlap.unshift(current[i]);
        overlapSize += current[i].length + 1;
      }
      current = overlap;
      size = overlapSize;
    };

    for (const line of lines) {
      // A single line longer than the budget can't be split on a boundary;
      // hard-cut it rather than blowing the request.
      const text =
        line.length > this.MAX_PROMPT_CHARS ? line.slice(0, this.MAX_PROMPT_CHARS) : line;

      if (size + text.length > this.MAX_PROMPT_CHARS) flush();
      current.push(text);
      size += text.length + 1;
    }
    if (current.length) chunks.push(current.join('\n'));

    return chunks.slice(0, this.MAX_CHUNKS);
  }

  /**
   * Extract from one transcript slice.
   *
   * @param {string} dialogue
   * @param {Object} event
   * @param {Object} record
   * @param {{index: number, total: number}|null} part chunk position, when chunked
   * @returns {Promise<{success: boolean, parsed?: Object, reason?: string, error?: string}>}
   */
  static async extractChunk(dialogue, event, record, part) {
    const result = await LLMClient.complete({
      system: this.SYSTEM_PROMPT,
      user: this.buildPrompt(dialogue, event, record, part),
      maxTokens: 1500,
      temperature: 0.1, // extraction, not creativity
    });

    if (!result.success) {
      return { success: false, reason: 'llm_error', error: result.error };
    }

    const parsed = LLMClient.parseJSON(result.text);
    if (!parsed || !Array.isArray(parsed.items)) {
      return { success: false, reason: 'unparseable', error: 'Model did not return usable JSON' };
    }

    return { success: true, parsed };
  }

  /**
   * Map/reduce a long meeting: extract each chunk, then merge.
   *
   * Chunks run sequentially — a two-hour recap is not latency-critical, and
   * firing a dozen parallel requests at a BYO key invites a rate-limit error
   * that would fail the whole recap.
   *
   * One failed chunk doesn't sink the recap: the rest still produce action
   * items, and the gap is flagged so the UI can say the recap is incomplete.
   */
  static async extractLongMeeting(chunks, event, record) {
    logger.debug(`Long meeting: extracting recap from ${chunks.length} transcript chunks`);

    const parts = [];
    const failures = [];

    for (let i = 0; i < chunks.length; i++) {
      const outcome = await this.extractChunk(chunks[i], event, record, {
        index: i + 1,
        total: chunks.length,
      });
      if (outcome.success) {
        parts.push(outcome.parsed);
      } else {
        failures.push(outcome);
        logger.warn(`Chunk ${i + 1}/${chunks.length} failed: ${outcome.error}`);
      }
    }

    // Every chunk failed — report the first real cause rather than an empty recap.
    if (!parts.length) {
      return failures[0] || { success: false, reason: 'llm_error', error: 'Extraction failed' };
    }

    return {
      success: true,
      parsed: this.combineParts(parts),
      chunksDropped: failures.length > 0,
    };
  }

  /**
   * Fold per-chunk extractions into one recap payload.
   *
   * Dedupes on normalised action text because the chunk overlap deliberately
   * shows the same lines to two passes. Summaries are concatenated in order —
   * they describe successive stretches of the same meeting, so sequence is the
   * meaning.
   *
   * @param {Array<Object>} parts
   * @returns {{summary: string, items: Array, decisions: string[]}}
   */
  static combineParts(parts) {
    const norm = text =>
      String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    const items = new Map();
    const decisions = new Map();
    const summaries = [];

    for (const part of parts) {
      for (const item of Array.isArray(part.items) ? part.items : []) {
        const key = norm(item?.action);
        if (!key) continue;
        const prior = items.get(key);
        // Later passes can fill in an owner or due date an earlier one missed.
        items.set(
          key,
          prior ? { ...prior, owner: prior.owner || item.owner, due: prior.due || item.due } : item
        );
      }

      for (const decision of Array.isArray(part.decisions) ? part.decisions : []) {
        const key = norm(decision);
        if (key && !decisions.has(key)) decisions.set(key, decision);
      }

      if (typeof part.summary === 'string' && part.summary.trim()) {
        summaries.push(part.summary.trim());
      }
    }

    return {
      summary: summaries.join(' '),
      items: Array.from(items.values()),
      decisions: Array.from(decisions.values()),
    };
  }

  /**
   * Assemble the user turn. Calendar context (title, attendee names) measurably
   * improves owner attribution, because captions often render a display name
   * differently from how colleagues say it aloud.
   */
  static buildPrompt(dialogue, event, record, part = null) {
    const parts = [];

    const title = event?.title || record?.meta?.title;
    if (title) parts.push(`Meeting: ${title}`);

    const startTime = event?.startTime || record?.meta?.startTime;
    if (startTime) {
      // Anchor relative dates. The weekday matters as much as the date: "by
      // Friday" is only resolvable if the model knows what day the call was on.
      const start = new Date(startTime);
      const weekday = start.toLocaleDateString('en-US', { weekday: 'long' });
      parts.push(`Meeting date: ${start.toISOString().slice(0, 10)} (${weekday})`);
      parts.push('Resolve every relative due date against that date.');
    }

    const attendees = (event?.attendees || [])
      .map(a => a.name || a.email)
      .filter(Boolean)
      .slice(0, 25);
    if (attendees.length) {
      // Captions render display names differently from how colleagues say them
      // aloud ("Priya S." vs "Preeya"), so give the model the canonical spelling
      // to attribute against.
      parts.push(`Invited (use these spellings for owner names where they match):`);
      parts.push(attendees.join(', '));
    }

    if (record?.truncated) {
      parts.push(
        'NOTE: the transcript was truncated and begins mid-meeting; earlier context is missing.'
      );
    }

    if (part) {
      // Without this the model tries to summarise the whole call from a slice
      // of it, and apologises for the missing beginning and end.
      parts.push(
        `NOTE: this is part ${part.index} of ${part.total} of a long meeting. Extract only what` +
          ' this part contains, and summarise only this part. Do not speculate about what was' +
          ' said before or after it.'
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
          owner: this.normaliseOwner(raw.owner),
          due: this.normaliseDue(raw.due),
          quote: typeof raw.quote === 'string' ? raw.quote.trim().slice(0, 300) : '',
          done: false,
        };
      })
      .filter(Boolean);
  }

  /**
   * Placeholders models reach for instead of the null the prompt asks for.
   * Rendering "Owner: unknown" next to an action item is worse than rendering
   * no owner at all — it reads as a real attribution.
   */
  static OWNER_PLACEHOLDERS = new Set([
    'null',
    'none',
    'n/a',
    'na',
    'unknown',
    'unclear',
    'tbd',
    'tba',
    'someone',
    'anyone',
    'team',
    'the team',
    'everyone',
    'all',
    'unassigned',
    'not specified',
    'not stated',
  ]);

  /** @returns {string|null} a real person's name, or null */
  static normaliseOwner(owner) {
    if (typeof owner !== 'string') return null;
    const trimmed = owner.trim();
    if (!trimmed) return null;
    const key = trimmed.toLowerCase().replace(/[.\s]+$/, '');
    return this.OWNER_PLACEHOLDERS.has(key) ? null : trimmed;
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
