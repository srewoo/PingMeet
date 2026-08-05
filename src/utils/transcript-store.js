/**
 * Transcript buffer for in-progress meetings.
 *
 * Holds caption lines captured from a meeting's DOM until the meeting ends and
 * action items are generated, then discards them.
 *
 * Design constraints that shaped this:
 *
 *  - This is the most sensitive data PingMeet has ever touched: what colleagues
 *    and customers actually said. So it is capped, aggressively pruned, and
 *    deleted as soon as the recap exists. It is never synced (local only, never
 *    chrome.storage.sync), and there is a hard purge the user can reach.
 *  - chrome.storage.local has a real quota. An hour of dense conversation is a
 *    few hundred KB, which is fine, but a forgotten session must not grow
 *    without bound — hence MAX_SEGMENTS and MAX_CHARS.
 *  - MV3 terminates the service worker aggressively, so the buffer cannot live
 *    in memory. Every append is a write.
 */

import { logger } from './logger.js';

export class TranscriptStore {
  static KEY_PREFIX = 'transcript_';
  static INDEX_KEY = 'transcriptIndex';

  /** Hard caps. Oldest segments are dropped first once exceeded. */
  static MAX_SEGMENTS = 4000;
  static MAX_CHARS = 400_000;

  /**
   * Safety net: any transcript older than this is deleted on the next sweep even
   * if its meeting never ended cleanly (browser crash, tab killed). Transcripts
   * are working data, not history.
   */
  static MAX_AGE_MS = 6 * 60 * 60 * 1000;

  static key(meetingKey) {
    return `${this.KEY_PREFIX}${meetingKey}`;
  }

  /**
   * Append caption segments for a meeting.
   *
   * @param {string} meetingKey stable id for the meeting (alarm-name style)
   * @param {Array<{speaker: string|null, text: string, at: number}>} segments
   * @param {Object} [meta] title/startTime/platform, stored once on first write
   * @returns {Promise<{segmentCount: number, charCount: number}>}
   */
  static async append(meetingKey, segments, meta = {}) {
    if (!meetingKey || !Array.isArray(segments) || segments.length === 0) {
      return { segmentCount: 0, charCount: 0 };
    }

    const key = this.key(meetingKey);
    const stored = await chrome.storage.local.get(key);
    const record = stored[key] || {
      meetingKey,
      createdAt: Date.now(),
      meta,
      segments: [],
    };

    // Meta arrives with the first flush; later flushes shouldn't clobber it
    // with an emptier version.
    record.meta = { ...record.meta, ...meta };
    record.updatedAt = Date.now();
    record.segments.push(...segments);

    this.enforceCaps(record);

    await chrome.storage.local.set({ [key]: record });
    await this.addToIndex(meetingKey);

    return {
      segmentCount: record.segments.length,
      charCount: this.charCount(record.segments),
    };
  }

  /**
   * Trim a record in place to stay within caps, dropping the OLDEST segments.
   *
   * Dropping the oldest is the right bias for action items: commitments and
   * next steps cluster at the end of a call, so the tail is the part worth
   * keeping when something has to go.
   *
   * @param {Object} record
   */
  static enforceCaps(record) {
    if (record.segments.length > this.MAX_SEGMENTS) {
      const excess = record.segments.length - this.MAX_SEGMENTS;
      record.segments.splice(0, excess);
      record.truncated = true;
    }

    let chars = this.charCount(record.segments);
    while (chars > this.MAX_CHARS && record.segments.length > 1) {
      const dropped = record.segments.shift();
      chars -= (dropped.text || '').length;
      record.truncated = true;
    }
  }

  static charCount(segments) {
    return segments.reduce((sum, s) => sum + (s.text ? s.text.length : 0), 0);
  }

  /**
   * Read a meeting's transcript record.
   * @param {string} meetingKey
   * @returns {Promise<Object|null>}
   */
  static async get(meetingKey) {
    const key = this.key(meetingKey);
    const stored = await chrome.storage.local.get(key);
    return stored[key] || null;
  }

  /**
   * Render a transcript as plain dialogue text for the model.
   *
   * Collapses consecutive lines from the same speaker — captions arrive in
   * fragments, and "Alice: we should. Alice: ship it Friday" reads worse and
   * costs more tokens than "Alice: we should ship it Friday".
   *
   * @param {string} meetingKey
   * @returns {Promise<string>}
   */
  static async toDialogue(meetingKey) {
    const record = await this.get(meetingKey);
    if (!record?.segments?.length) return '';

    const lines = [];
    let currentSpeaker = null;
    let buffer = [];

    const flush = () => {
      if (buffer.length === 0) return;
      const text = buffer.join(' ').replace(/\s+/g, ' ').trim();
      if (text) lines.push(currentSpeaker ? `${currentSpeaker}: ${text}` : text);
      buffer = [];
    };

    for (const seg of record.segments) {
      const speaker = seg.speaker || null;
      if (speaker !== currentSpeaker) {
        flush();
        currentSpeaker = speaker;
      }
      buffer.push(seg.text || '');
    }
    flush();

    return lines.join('\n');
  }

  /**
   * Delete a meeting's transcript. Called as soon as a recap is generated —
   * the recap is the deliverable, the raw transcript is not kept.
   * @param {string} meetingKey
   */
  static async remove(meetingKey) {
    await chrome.storage.local.remove(this.key(meetingKey));
    await this.removeFromIndex(meetingKey);
    logger.debug(`Discarded transcript for ${meetingKey}`);
  }

  /**
   * Delete every stored transcript. Backs the "purge now" control in settings —
   * a user who changes their mind must have a single, obvious way out.
   * @returns {Promise<number>} how many were removed
   */
  static async purgeAll() {
    const keys = await this.listKeys();
    if (keys.length) {
      await chrome.storage.local.remove(keys.map(k => this.key(k)));
    }
    await chrome.storage.local.remove(this.INDEX_KEY);
    logger.debug(`Purged ${keys.length} transcript(s)`);
    return keys.length;
  }

  /**
   * Drop transcripts whose meeting never ended cleanly. Without this a crashed
   * tab could leave conversation text sitting on disk indefinitely.
   * @returns {Promise<number>} how many were swept
   */
  static async sweepStale() {
    const keys = await this.listKeys();
    let swept = 0;
    for (const meetingKey of keys) {
      const record = await this.get(meetingKey);
      const age = Date.now() - (record?.updatedAt || record?.createdAt || 0);
      if (!record || age > this.MAX_AGE_MS) {
        await this.remove(meetingKey);
        swept++;
      }
    }
    if (swept) logger.debug(`Swept ${swept} stale transcript(s)`);
    return swept;
  }

  // ==================== index ====================
  // An explicit index avoids scanning all of chrome.storage.local to find
  // transcripts, which would also pull every event and setting into memory.

  static async listKeys() {
    const data = await chrome.storage.local.get(this.INDEX_KEY);
    const index = data[this.INDEX_KEY];
    return Array.isArray(index) ? index : [];
  }

  static async addToIndex(meetingKey) {
    const keys = await this.listKeys();
    if (!keys.includes(meetingKey)) {
      keys.push(meetingKey);
      await chrome.storage.local.set({ [this.INDEX_KEY]: keys });
    }
  }

  static async removeFromIndex(meetingKey) {
    const keys = await this.listKeys();
    const next = keys.filter(k => k !== meetingKey);
    if (next.length !== keys.length) {
      await chrome.storage.local.set({ [this.INDEX_KEY]: next });
    }
  }
}
