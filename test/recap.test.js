/**
 * Tests for the meeting-recap feature: LLM response parsing, transcript
 * buffering, action-item normalisation, consent gating, and the desktop-app
 * detection that keeps the feature from looking randomly broken.
 */
import { jest } from '@jest/globals';
import { LLMClient } from '../src/utils/llm-client.js';
import { TranscriptStore } from '../src/utils/transcript-store.js';
import { ActionItems } from '../src/utils/action-items.js';
import { RecapController } from '../src/background/recap-controller.js';

function installStorage(initial = {}) {
  const store = JSON.parse(JSON.stringify(initial));
  global.chrome.storage.local.get = jest.fn(keys => {
    if (typeof keys === 'string') return Promise.resolve({ [keys]: store[keys] });
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) out[k] = store[k];
      return Promise.resolve(out);
    }
    return Promise.resolve({ ...store });
  });
  global.chrome.storage.local.set = jest.fn(d => {
    Object.assign(store, JSON.parse(JSON.stringify(d)));
    return Promise.resolve();
  });
  global.chrome.storage.local.remove = jest.fn(keys => {
    for (const k of [].concat(keys)) delete store[k];
    return Promise.resolve();
  });
  return store;
}

// ==================== LLMClient.parseJSON ====================

describe('LLMClient.parseJSON', () => {
  it('parses bare JSON', () => {
    expect(LLMClient.parseJSON('{"items":[]}')).toEqual({ items: [] });
  });

  it('parses JSON wrapped in a markdown fence', () => {
    // Models do this no matter how firmly the prompt says not to.
    const text = 'Here you go:\n```json\n{"items":[{"action":"ship it"}]}\n```\nHope that helps!';
    expect(LLMClient.parseJSON(text)).toEqual({ items: [{ action: 'ship it' }] });
  });

  it('parses JSON surrounded by prose without a fence', () => {
    const text = 'Sure. {"summary":"ok","items":[]} Let me know.';
    expect(LLMClient.parseJSON(text)).toEqual({ summary: 'ok', items: [] });
  });

  it('returns null when there is no JSON at all', () => {
    expect(LLMClient.parseJSON('I cannot help with that.')).toBeNull();
  });

  it('returns null for empty or non-string input', () => {
    expect(LLMClient.parseJSON('')).toBeNull();
    expect(LLMClient.parseJSON(null)).toBeNull();
    expect(LLMClient.parseJSON(undefined)).toBeNull();
  });
});

// ==================== TranscriptStore ====================

describe('TranscriptStore', () => {
  afterEach(() => jest.clearAllMocks());

  const seg = (text, speaker = null, at = 1000) => ({ text, speaker, at });

  it('appends segments and tracks them under the meeting key', async () => {
    installStorage();
    const result = await TranscriptStore.append('meeting_x_1', [seg('hello there')], {
      title: 'Standup',
    });
    expect(result.segmentCount).toBe(1);

    const record = await TranscriptStore.get('meeting_x_1');
    expect(record.meta.title).toBe('Standup');
  });

  it('collapses consecutive lines from the same speaker into one turn', async () => {
    // Captions arrive in fragments; "Alice: we should. Alice: ship it" reads
    // worse and costs more tokens than one merged turn.
    installStorage();
    await TranscriptStore.append('m1', [
      seg('we should', 'Alice'),
      seg('ship it Friday', 'Alice'),
      seg('agreed', 'Bob'),
    ]);

    const dialogue = await TranscriptStore.toDialogue('m1');
    expect(dialogue).toBe('Alice: we should ship it Friday\nBob: agreed');
  });

  it('handles segments with no speaker', async () => {
    installStorage();
    await TranscriptStore.append('m1', [seg('unattributed line')]);
    expect(await TranscriptStore.toDialogue('m1')).toBe('unattributed line');
  });

  it('caps segment count by dropping the OLDEST, and flags truncation', async () => {
    // Dropping oldest is the right bias: commitments cluster at the end of a call.
    installStorage();
    const many = Array.from({ length: TranscriptStore.MAX_SEGMENTS + 50 }, (_, i) =>
      seg(`line ${i}`)
    );
    await TranscriptStore.append('m1', many);

    const record = await TranscriptStore.get('m1');
    expect(record.segments.length).toBe(TranscriptStore.MAX_SEGMENTS);
    expect(record.truncated).toBe(true);
    // The tail survived.
    expect(record.segments[record.segments.length - 1].text).toBe(
      `line ${TranscriptStore.MAX_SEGMENTS + 49}`
    );
  });

  it('caps total characters', async () => {
    installStorage();
    const big = 'x'.repeat(50_000);
    await TranscriptStore.append('m1', [
      seg(big),
      seg(big),
      seg(big),
      seg(big),
      seg(big),
      seg(big),
      seg(big),
      seg(big),
      seg(big),
      seg(big),
    ]);
    const record = await TranscriptStore.get('m1');
    expect(TranscriptStore.charCount(record.segments)).toBeLessThanOrEqual(
      TranscriptStore.MAX_CHARS
    );
  });

  it('removes a transcript and drops it from the index', async () => {
    installStorage();
    await TranscriptStore.append('m1', [seg('hi')]);
    expect(await TranscriptStore.listKeys()).toContain('m1');

    await TranscriptStore.remove('m1');
    expect(await TranscriptStore.get('m1')).toBeNull();
    expect(await TranscriptStore.listKeys()).not.toContain('m1');
  });

  it('purgeAll clears every transcript', async () => {
    installStorage();
    await TranscriptStore.append('m1', [seg('a')]);
    await TranscriptStore.append('m2', [seg('b')]);

    const count = await TranscriptStore.purgeAll();
    expect(count).toBe(2);
    expect(await TranscriptStore.listKeys()).toEqual([]);
  });

  it('sweepStale deletes transcripts from crashed sessions but keeps fresh ones', async () => {
    const store = installStorage();
    await TranscriptStore.append('fresh', [seg('recent')]);
    await TranscriptStore.append('old', [seg('ancient')]);
    // Backdate one beyond the max age, as a crashed tab would leave it.
    store[TranscriptStore.key('old')].updatedAt = Date.now() - (TranscriptStore.MAX_AGE_MS + 1000);

    const swept = await TranscriptStore.sweepStale();
    expect(swept).toBe(1);
    expect(await TranscriptStore.get('old')).toBeNull();
    expect(await TranscriptStore.get('fresh')).not.toBeNull();
  });

  it('ignores an empty append', async () => {
    installStorage();
    const result = await TranscriptStore.append('m1', []);
    expect(result.segmentCount).toBe(0);
  });
});

// ==================== ActionItems ====================

describe('ActionItems.normaliseItems', () => {
  it('keeps well-formed items and defaults done to false', () => {
    const items = ActionItems.normaliseItems([
      { action: 'Send the deck', owner: 'Alice', due: '2026-08-07', quote: 'I will send it' },
    ]);
    expect(items).toEqual([
      {
        action: 'Send the deck',
        owner: 'Alice',
        due: '2026-08-07',
        quote: 'I will send it',
        done: false,
      },
    ]);
  });

  it('drops entries with no action text', () => {
    expect(ActionItems.normaliseItems([{ owner: 'Bob' }, { action: '   ' }, null, 'nope'])).toEqual(
      []
    );
  });

  it('nulls a non-string owner rather than coercing it', () => {
    const [item] = ActionItems.normaliseItems([{ action: 'do it', owner: 42 }]);
    expect(item.owner).toBeNull();
  });

  it('nulls an unparseable due date rather than inventing one', () => {
    // A fabricated deadline is worse than no deadline.
    for (const due of ['next Friday', 'soon', '', 'TBD', 12345, null]) {
      const [item] = ActionItems.normaliseItems([{ action: 'x', due }]);
      expect(item.due).toBeNull();
    }
  });

  it('accepts a valid ISO date and strips any time portion', () => {
    const [item] = ActionItems.normaliseItems([{ action: 'x', due: '2026-08-07T10:00:00Z' }]);
    expect(item.due).toBe('2026-08-07');
  });

  it('rejects a syntactically-ISO but impossible date', () => {
    const [item] = ActionItems.normaliseItems([{ action: 'x', due: '2026-13-45' }]);
    expect(item.due).toBeNull();
  });

  it('truncates an over-long quote', () => {
    const [item] = ActionItems.normaliseItems([{ action: 'x', quote: 'q'.repeat(500) }]);
    expect(item.quote.length).toBe(300);
  });

  it('nulls placeholder owners rather than showing them as an attribution', () => {
    // Models write these instead of the null the prompt asks for. "Owner:
    // unknown" reads as a real attribution to the user.
    for (const owner of ['null', 'Unknown', 'N/A', 'TBD', 'the team', 'unassigned', 'None.']) {
      const [item] = ActionItems.normaliseItems([{ action: 'x', owner }]);
      expect(item.owner).toBeNull();
    }
  });

  it('keeps a real name that merely looks unusual', () => {
    const [item] = ActionItems.normaliseItems([{ action: 'x', owner: 'Nan Li' }]);
    expect(item.owner).toBe('Nan Li');
  });
});

describe('ActionItems.buildPrompt — grounding the model', () => {
  const event = {
    title: 'Release sync',
    startTime: '2026-08-07T10:00:00.000Z', // a Friday
    attendees: [{ name: 'Priya Sharma' }, { email: 'bob@example.com' }],
  };

  it('anchors relative due dates with the meeting date AND weekday', () => {
    // "by Friday" is unresolvable unless the model knows what day the call was.
    const prompt = ActionItems.buildPrompt('Alice: hi', event, null);
    expect(prompt).toContain('2026-08-07');
    expect(prompt).toContain('Friday');
  });

  it('supplies canonical attendee spellings for owner attribution', () => {
    const prompt = ActionItems.buildPrompt('Alice: hi', event, null);
    expect(prompt).toContain('Priya Sharma');
    expect(prompt).toContain('bob@example.com');
  });

  it('falls back to the captured start time when no calendar event is known', () => {
    const prompt = ActionItems.buildPrompt('Alice: hi', null, {
      meta: { startTime: '2026-08-07T10:00:00.000Z' },
    });
    expect(prompt).toContain('2026-08-07');
  });

  it('says so when the transcript begins mid-meeting', () => {
    const prompt = ActionItems.buildPrompt('Alice: hi', event, { truncated: true });
    expect(prompt).toContain('truncated');
  });
});

describe('ActionItems.generate — gating', () => {
  afterEach(() => jest.clearAllMocks());

  it('reports no_api_key rather than failing silently', async () => {
    installStorage(); // no aiApiKey stored
    const result = await ActionItems.generate('m1');
    expect(result.success).toBe(false);
    expect(result.reason).toBe('no_api_key');
  });

  it('reports insufficient_transcript and discards the buffer for a near-empty call', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });
    await TranscriptStore.append('m1', [{ text: 'hi', speaker: null, at: 1 }]);

    const result = await ActionItems.generate('m1');
    expect(result.reason).toBe('insufficient_transcript');
    // Don't keep conversation text we're never going to use.
    expect(await TranscriptStore.get('m1')).toBeNull();
  });

  it('keeps the transcript when the LLM call fails, so a retry is possible', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });
    await TranscriptStore.append('m1', [
      { text: 'a'.repeat(ActionItems.MIN_DIALOGUE_CHARS + 10), speaker: 'Alice', at: 1 },
    ]);
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
    );

    const result = await ActionItems.generate('m1');
    expect(result.success).toBe(false);
    expect(result.reason).toBe('llm_error');
    expect(await TranscriptStore.get('m1')).not.toBeNull();
  });

  it('stores a recap and DELETES the transcript on success', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });
    await TranscriptStore.append('m1', [
      { text: 'a'.repeat(ActionItems.MIN_DIALOGUE_CHARS + 10), speaker: 'Alice', at: 1 },
    ]);

    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            choices: [
              {
                message: {
                  content:
                    '{"summary":"Agreed to ship.","items":[{"action":"Ship the release","owner":"Alice","due":"2026-08-07","quote":"I will ship it"}],"decisions":["Ship Friday"]}',
                },
              },
            ],
          }),
      })
    );

    const result = await ActionItems.generate('m1', { title: 'Release sync' });
    expect(result.success).toBe(true);
    expect(result.recap.items).toHaveLength(1);
    expect(result.recap.title).toBe('Release sync');
    expect(result.recap.decisions).toEqual(['Ship Friday']);
    // The recap is the deliverable; the raw conversation is not kept.
    expect(await TranscriptStore.get('m1')).toBeNull();
  });
});

// ==================== long meetings ====================

describe('ActionItems.splitDialogue — two-hour meetings', () => {
  /** ~150k characters of captions, roughly what a two-hour call produces. */
  const longDialogue = Array.from(
    { length: 3000 },
    (_, i) => `Speaker ${i % 4}: ${'word '.repeat(9)}line ${i}`
  ).join('\n');

  it('leaves an ordinary meeting as a single request', () => {
    const chunks = ActionItems.splitDialogue('Alice: short call\nBob: agreed');
    expect(chunks).toHaveLength(1);
  });

  it('splits a long meeting into model-sized pieces', () => {
    const chunks = ActionItems.splitDialogue(longDialogue);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(ActionItems.MAX_PROMPT_CHARS);
    }
  });

  it('never cuts a caption line in half', () => {
    for (const chunk of ActionItems.splitDialogue(longDialogue)) {
      for (const line of chunk.split('\n')) {
        expect(longDialogue.includes(line)).toBe(true);
      }
    }
  });

  it('overlaps consecutive chunks so a commitment on the seam survives', () => {
    const chunks = ActionItems.splitDialogue(longDialogue);
    const tail = chunks[0].split('\n').slice(-1)[0];
    expect(chunks[1].split('\n')).toContain(tail);
  });

  it('caps the number of requests one recap can make', () => {
    const huge = Array.from({ length: 40000 }, (_, i) => `Speaker: line ${i}`).join('\n');
    expect(ActionItems.splitDialogue(huge).length).toBeLessThanOrEqual(ActionItems.MAX_CHUNKS);
  });
});

describe('ActionItems.combineParts — merging chunk extractions', () => {
  it('dedupes action items the chunk overlap showed twice', () => {
    const combined = ActionItems.combineParts([
      { summary: 'First half.', items: [{ action: 'Ship the release' }], decisions: ['Ship'] },
      { summary: 'Second half.', items: [{ action: 'ship the release!' }], decisions: ['Ship'] },
    ]);

    expect(combined.items).toHaveLength(1);
    expect(combined.decisions).toEqual(['Ship']);
  });

  it('fills in an owner or due date a later chunk supplied', () => {
    const combined = ActionItems.combineParts([
      { items: [{ action: 'Send the deck', owner: null, due: null }] },
      { items: [{ action: 'Send the deck', owner: 'Bob', due: '2026-08-10' }] },
    ]);

    expect(combined.items[0]).toMatchObject({ owner: 'Bob', due: '2026-08-10' });
  });

  it('keeps the per-chunk summaries in meeting order', () => {
    const combined = ActionItems.combineParts([
      { summary: 'Opened with metrics.', items: [] },
      { summary: 'Closed on pricing.', items: [] },
    ]);

    expect(combined.summary).toBe('Opened with metrics. Closed on pricing.');
  });
});

describe('ActionItems.generate — long meeting end to end', () => {
  afterEach(() => jest.clearAllMocks());

  const respond = content => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ choices: [{ message: { content } }] }),
  });

  async function seedLongTranscript() {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });
    const segments = Array.from({ length: 2500 }, (_, i) => ({
      text: `${'word '.repeat(10)}line ${i}`,
      speaker: `Speaker ${i % 3}`,
      at: i,
    }));
    await TranscriptStore.append('long', segments);
  }

  it('extracts every chunk and merges them into one recap', async () => {
    await seedLongTranscript();

    let call = 0;
    global.fetch = jest.fn(() => {
      call += 1;
      return Promise.resolve(
        respond(
          `{"summary":"Part ${call}.","items":[{"action":"Task ${call}","owner":null,"due":null,"quote":"q"}],"decisions":[]}`
        )
      );
    });

    const result = await ActionItems.generate('long', { title: 'Quarterly review' });

    expect(result.success).toBe(true);
    expect(global.fetch.mock.calls.length).toBeGreaterThan(1);
    expect(result.recap.chunkCount).toBe(global.fetch.mock.calls.length);
    expect(result.recap.items).toHaveLength(global.fetch.mock.calls.length);
    expect(await TranscriptStore.get('long')).toBeNull();
  });

  it('tells the model which part of the meeting it is looking at', async () => {
    await seedLongTranscript();
    global.fetch = jest.fn(() => Promise.resolve(respond('{"summary":"x","items":[]}')));

    await ActionItems.generate('long');

    const firstBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(firstBody.messages[1].content).toContain('part 1 of');
  });

  it('still produces a recap when one chunk fails, and flags the gap', async () => {
    await seedLongTranscript();

    let call = 0;
    global.fetch = jest.fn(() => {
      call += 1;
      if (call === 1) {
        return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
      }
      return Promise.resolve(respond('{"summary":"ok","items":[],"decisions":[]}'));
    });

    const result = await ActionItems.generate('long');

    expect(result.success).toBe(true);
    expect(result.recap.transcriptTruncated).toBe(true);
  });

  it('reports llm_error and keeps the transcript when every chunk fails', async () => {
    await seedLongTranscript();
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
    );

    const result = await ActionItems.generate('long');

    expect(result.success).toBe(false);
    expect(result.reason).toBe('llm_error');
    expect(await TranscriptStore.get('long')).not.toBeNull();
  });
});

// ==================== provider parameter compatibility ====================

describe('LLMClient — reasoning/thinking model parameters', () => {
  afterEach(() => jest.clearAllMocks());

  const ok = () => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ choices: [{ message: { content: '{"items":[]}' } }] }),
  });

  it('classifies o-series and gpt-5 as reasoning models', () => {
    expect(LLMClient.isReasoningModel('o1-mini')).toBe(true);
    expect(LLMClient.isReasoningModel('o3')).toBe(true);
    expect(LLMClient.isReasoningModel('gpt-5.1')).toBe(true);
    expect(LLMClient.isReasoningModel('gpt-4o')).toBe(false);
  });

  it('sends max_completion_tokens and no temperature for a reasoning model', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'o3' } });
    global.fetch = jest.fn(() => Promise.resolve(ok()));

    await LLMClient.complete({ system: 's', user: 'u', maxTokens: 900, temperature: 0.2 });

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.max_completion_tokens).toBe(900);
    expect(body.max_tokens).toBeUndefined();
    expect(body).not.toHaveProperty('temperature');
  });

  it('sends max_tokens and temperature for an ordinary chat model', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });
    global.fetch = jest.fn(() => Promise.resolve(ok()));

    await LLMClient.complete({ system: 's', user: 'u', maxTokens: 900, temperature: 0.2 });

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.max_tokens).toBe(900);
    expect(body.temperature).toBe(0.2);
  });

  it('retries with max_completion_tokens when the API rejects max_tokens', async () => {
    // The failure the user hit: an unrecognised model name on the old side of
    // the split. One retry beats failing the whole feature.
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'my-custom-alias' } });

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: () =>
          Promise.resolve({
            error: {
              message:
                "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
            },
          }),
      })
      .mockResolvedValueOnce(ok());

    const result = await LLMClient.complete({ system: 's', user: 'u' });

    expect(result.success).toBe(true);
    const retryBody = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(retryBody.max_completion_tokens).toBeDefined();
    expect(retryBody.max_tokens).toBeUndefined();
    expect(retryBody).not.toHaveProperty('temperature');
  });

  it('drops temperature when the model refuses a custom value', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: () =>
          Promise.resolve({
            error: {
              message: "Unsupported value: 'temperature' does not support 0.2 with this model.",
            },
          }),
      })
      .mockResolvedValueOnce(ok());

    const result = await LLMClient.complete({ system: 's', user: 'u' });

    expect(result.success).toBe(true);
    expect(JSON.parse(global.fetch.mock.calls[1][1].body)).not.toHaveProperty('temperature');
  });

  it('surfaces an unrelated API error instead of retrying blindly', async () => {
    installStorage({ aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } });
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: { message: 'Incorrect API key provided' } }),
      })
    );

    const result = await LLMClient.complete({ system: 's', user: 'u' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Incorrect API key');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('ActionItems.toMarkdown', () => {
  it('renders items as a checklist with owner and due date', () => {
    const md = ActionItems.toMarkdown({
      title: 'Release sync',
      summary: 'We agreed to ship.',
      decisions: ['Ship Friday'],
      items: [
        { action: 'Ship the release', owner: 'Alice', due: '2026-08-07', done: false },
        { action: 'Update docs', owner: null, due: null, done: true },
      ],
    });

    expect(md).toContain('# Release sync');
    expect(md).toContain('- [ ] Ship the release — **Alice** — _due 2026-08-07_');
    expect(md).toContain('- [x] Update docs');
    expect(md).toContain('Ship Friday');
  });

  it('says so explicitly when nothing was captured', () => {
    const md = ActionItems.toMarkdown({ title: 'Chat', items: [] });
    expect(md).toContain('No commitments were captured');
  });

  it('flags a truncated transcript so the reader knows context is missing', () => {
    const md = ActionItems.toMarkdown({ title: 'Long call', items: [], transcriptTruncated: true });
    expect(md).toMatch(/truncated/i);
  });
});

// ==================== RecapController ====================

describe('RecapController.extractMeetingCode', () => {
  it('extracts a Google Meet code', () => {
    expect(RecapController.extractMeetingCode('https://meet.google.com/abc-defg-hij')).toBe(
      'meet:abc-defg-hij'
    );
  });

  it('matches the same Meet code despite differing query strings', () => {
    // The calendar link and the live tab URL rarely match exactly.
    const a = RecapController.extractMeetingCode('https://meet.google.com/abc-defg-hij');
    const b = RecapController.extractMeetingCode(
      'https://meet.google.com/abc-defg-hij?authuser=me%40corp.com&hs=1'
    );
    expect(a).toBe(b);
  });

  it('extracts a Zoom meeting id from both /j/ and /wc/ forms', () => {
    expect(RecapController.extractMeetingCode('https://acme.zoom.us/j/98765432100')).toBe(
      'zoom:98765432100'
    );
    expect(RecapController.extractMeetingCode('https://acme.zoom.us/wc/98765432100/join')).toBe(
      'zoom:98765432100'
    );
  });

  it('extracts a Teams thread id', () => {
    const code = RecapController.extractMeetingCode(
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_AbC123-xyz%40thread.v2/0'
    );
    expect(code).toBe('teams:abc123-xyz');
  });

  it('returns null for a non-meeting URL', () => {
    expect(RecapController.extractMeetingCode('https://example.com/hello')).toBeNull();
    expect(RecapController.extractMeetingCode(null)).toBeNull();
  });
});

describe('RecapController.isCaptureAllowed — consent gating', () => {
  afterEach(() => jest.clearAllMocks());

  const withKey = { aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } };

  function mockSettings(settings) {
    global.chrome.storage.sync.get = jest.fn(() => Promise.resolve({ settings }));
  }

  it('refuses when the feature is switched off', async () => {
    installStorage(withKey);
    mockSettings({ captureCaptions: false });
    const verdict = await RecapController.isCaptureAllowed('m1');
    expect(verdict).toEqual({ allowed: false, reason: 'feature_disabled' });
  });

  it('refuses when no API key is configured', async () => {
    // Capturing conversation we cannot turn into anything is pure privacy cost.
    installStorage({});
    mockSettings({ captureCaptions: true });
    const verdict = await RecapController.isCaptureAllowed('m1');
    expect(verdict).toEqual({ allowed: false, reason: 'no_api_key' });
  });

  it('refuses an un-approved meeting in ask mode — an open meeting is not consent', async () => {
    installStorage({ ...withKey, captureConsent: { mode: 'ask', approved: {} } });
    mockSettings({ captureCaptions: true });
    const verdict = await RecapController.isCaptureAllowed('m1');
    expect(verdict).toEqual({ allowed: false, reason: 'awaiting_consent' });
  });

  it('allows an explicitly approved meeting', async () => {
    installStorage({ ...withKey, captureConsent: { mode: 'ask', approved: { m1: Date.now() } } });
    mockSettings({ captureCaptions: true });
    const verdict = await RecapController.isCaptureAllowed('m1');
    expect(verdict.allowed).toBe(true);
    expect(verdict.reason).toBe('meeting_approved');
  });

  it('allows any meeting under standing consent', async () => {
    installStorage({ ...withKey, captureConsent: { mode: 'always', approved: {} } });
    mockSettings({ captureCaptions: true });
    const verdict = await RecapController.isCaptureAllowed('anything');
    expect(verdict.allowed).toBe(true);
    expect(verdict.reason).toBe('standing_consent');
  });

  it('drops a caption batch the moment consent is revoked mid-meeting', async () => {
    installStorage({ ...withKey, captureConsent: { mode: 'ask', approved: {} } });
    mockSettings({ captureCaptions: true });

    const result = await RecapController.handleSegments({
      meetingKey: 'm1',
      segments: [{ text: 'secret', speaker: 'Alice', at: 1 }],
    });
    expect(result).toEqual({ stored: 0, revoked: true });
  });
});

describe('RecapController.assessCapturability — desktop-app honesty', () => {
  afterEach(() => jest.clearAllMocks());

  it('reports Google Meet as capturable — it is always in the browser', async () => {
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));
    const result = await RecapController.assessCapturability({
      meetingLink: 'https://meet.google.com/abc-defg-hij',
    });
    expect(result.capturable).toBe(true);
    expect(result.platformLabel).toBe('Google Meet');
  });

  it('reports desktop_app for a Zoom meeting with no web-client tab open', async () => {
    // This is the honest-failure case the whole detection exists for.
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));
    const result = await RecapController.assessCapturability({
      meetingLink: 'https://acme.zoom.us/j/98765432100',
    });
    expect(result.capturable).toBe(false);
    expect(result.reason).toBe('desktop_app');
    expect(result.platformLabel).toBe('Zoom');
  });

  it('reports capturable when the matching Zoom web-client tab IS open', async () => {
    global.chrome.tabs.query = jest.fn(() =>
      Promise.resolve([{ id: 7, url: 'https://acme.zoom.us/wc/98765432100/join' }])
    );
    const result = await RecapController.assessCapturability({
      meetingLink: 'https://acme.zoom.us/j/98765432100',
    });
    expect(result.capturable).toBe(true);
    expect(result.reason).toBe('web_client_open');
  });

  it('does not match a DIFFERENT Zoom meeting that happens to be open', async () => {
    global.chrome.tabs.query = jest.fn(() =>
      Promise.resolve([{ id: 7, url: 'https://acme.zoom.us/wc/11111111111/join' }])
    );
    const result = await RecapController.assessCapturability({
      meetingLink: 'https://acme.zoom.us/j/98765432100',
    });
    expect(result.capturable).toBe(false);
    expect(result.reason).toBe('desktop_app');
  });

  it('reports no_meeting_link for an in-person meeting', async () => {
    const result = await RecapController.assessCapturability({ location: 'Room 4' });
    expect(result.reason).toBe('no_meeting_link');
  });

  it('reports unsupported_platform for Webex and friends', async () => {
    const result = await RecapController.assessCapturability({
      meetingLink: 'https://acme.webex.com/meet/alice',
    });
    expect(result.capturable).toBe(false);
    expect(result.reason).toBe('unsupported_platform');
  });
});

describe('LLMClient.parseJSON — bracket ordering regression', () => {
  it("does not mistake an object's inner array for the whole payload", () => {
    // A naive array-first match on this returns [] and silently loses the recap.
    const text = 'Sure. {"summary":"ok","items":[{"action":"x"}]} Done.';
    expect(LLMClient.parseJSON(text)).toEqual({
      summary: 'ok',
      items: [{ action: 'x' }],
    });
  });

  it('still parses a bare top-level array', () => {
    expect(LLMClient.parseJSON('Here: [{"a":1},{"b":2}] ok')).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

describe('RecapController.assessCapturability — consent state travels with the assessment', () => {
  afterEach(() => jest.clearAllMocks());

  const meetEvent = {
    title: 'QE Tooling Sync ', // note the trailing space, as seen in real calendars
    startTime: new Date(Date.now() - 5 * 60_000).toISOString(),
    endTime: new Date(Date.now() + 25 * 60_000).toISOString(),
    meetingLink: 'https://meet.google.com/abc-defg-hij',
  };

  it('reports approved:false before the user has decided', async () => {
    installStorage({ captureConsent: { mode: 'ask', approved: {} } });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));

    const result = await RecapController.assessCapturability(meetEvent);
    expect(result.capturable).toBe(true);
    expect(result.approved).toBe(false);
    expect(result.dismissed).toBe(false);
    // The canonical key must come from the controller, so the popup never
    // derives its own and disagrees.
    expect(result.meetingKey).toBe(RecapController.eventKey(meetEvent));
  });

  it('reports approved:true once the meeting is approved — this is the re-prompt fix', async () => {
    // The prompt reappeared on every popup open because the popup never checked
    // stored consent; hiding the panel was a cosmetic classList change.
    const key = RecapController.eventKey(meetEvent);
    installStorage({ captureConsent: { mode: 'ask', approved: { [key]: Date.now() } } });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));

    const result = await RecapController.assessCapturability(meetEvent);
    expect(result.approved).toBe(true);
  });

  it('reports approved:true under standing consent', async () => {
    installStorage({ captureConsent: { mode: 'always', approved: {} } });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));

    const result = await RecapController.assessCapturability(meetEvent);
    expect(result.approved).toBe(true);
    expect(result.standing).toBe(true);
  });

  it('reports dismissed:true after "Not now", so the prompt stops nagging', async () => {
    const key = RecapController.eventKey(meetEvent);
    installStorage({
      captureConsent: { mode: 'ask', approved: {}, dismissed: { [key]: Date.now() } },
    });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));

    const result = await RecapController.assessCapturability(meetEvent);
    expect(result.dismissed).toBe(true);
    expect(result.approved).toBe(false);
  });

  it('carries consent state on the NOT-capturable paths too', async () => {
    installStorage({ captureConsent: { mode: 'ask', approved: {} } });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));

    const desktop = await RecapController.assessCapturability({
      ...meetEvent,
      meetingLink: 'https://acme.zoom.us/j/98765432100',
    });
    expect(desktop.reason).toBe('desktop_app');
    // Without this the popup can't tell a dismissed unavailable-notice from a new one.
    expect(desktop.meetingKey).toBeDefined();
    expect(desktop.dismissed).toBe(false);
  });
});

describe('RecapController consent bookkeeping', () => {
  afterEach(() => jest.clearAllMocks());

  it('approving clears a prior dismissal for the same meeting', async () => {
    const store = installStorage({
      captureConsent: { mode: 'ask', approved: {}, dismissed: { m1: Date.now() } },
    });

    await RecapController.setMeetingApproval('m1', true);

    expect(store.captureConsent.approved.m1).toBeDefined();
    expect(store.captureConsent.dismissed.m1).toBeUndefined();
  });

  it('dismissMeeting persists rather than only hiding the panel', async () => {
    const store = installStorage({ captureConsent: { mode: 'ask', approved: {} } });
    await RecapController.dismissMeeting('m1');
    expect(store.captureConsent.dismissed.m1).toBeDefined();
  });

  it('ignores a dismissal with no meeting key', async () => {
    const store = installStorage({ captureConsent: { mode: 'ask', approved: {} } });
    await RecapController.dismissMeeting(null);
    expect(store.captureConsent.dismissed).toBeUndefined();
  });
});

describe('RecapController.resolveMeetingKey — popup/content-script key agreement', () => {
  afterEach(() => jest.clearAllMocks());

  const event = {
    title: 'QE Tooling Sync ',
    startTime: new Date(Date.now() - 5 * 60_000).toISOString(),
    endTime: new Date(Date.now() + 25 * 60_000).toISOString(),
    meetingLink: 'https://meet.google.com/abc-defg-hij',
  };

  it('returns the same key the popup would approve, when the URL code matches', async () => {
    installStorage({ events: [event] });
    const key = await RecapController.resolveMeetingKey(
      'https://meet.google.com/abc-defg-hij?authuser=0',
      'google-meet'
    );
    expect(key).toBe(RecapController.eventKey(event));
  });

  it('never files an unrelated call under the meeting that is in progress', async () => {
    // The key carries consent: borrowing it captured calls nobody approved.
    installStorage({ events: [event] });
    const key = await RecapController.resolveMeetingKey(
      'https://meet.google.com/zzz-yyyy-xxx',
      'google-meet'
    );
    expect(key).toBe('adhoc_google-meet_meet:zzz-yyyy-xxx');
  });

  it('gives a page that is not a call no key at all', async () => {
    installStorage({ events: [event] });
    expect(
      await RecapController.resolveMeetingKey('https://meet.google.com/landing', 'google-meet')
    ).toBeNull();
  });

  it('matches Teams, whose web URL has no meeting id, only when one meeting fits', async () => {
    const teams = {
      ...event,
      title: 'Teams sync',
      meetingLink: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc123%40thread.v2/0',
    };
    installStorage({ events: [event, teams] });
    const url = 'https://teams.microsoft.com/v2/';
    expect(await RecapController.resolveMeetingKey(url, 'ms-teams')).toBe(
      RecapController.eventKey(teams)
    );
    installStorage({ events: [teams, { ...teams, title: 'Another' }] });
    expect(await RecapController.resolveMeetingKey(url, 'ms-teams')).toBeNull();
  });

  it('only uses an ad-hoc key when there is genuinely no matching meeting', async () => {
    installStorage({ events: [] });
    const key = await RecapController.resolveMeetingKey(
      'https://meet.google.com/xyz-abcd-efg',
      'google-meet'
    );
    expect(key).toBe('adhoc_google-meet_meet:xyz-abcd-efg');
  });

  it('normalises a title with a trailing space consistently', async () => {
    // Real calendar titles have stray whitespace; both sides must agree.
    expect(
      RecapController.eventKey({ title: 'QE Tooling Sync ', startTime: event.startTime })
    ).toBe(RecapController.eventKey({ title: 'qe tooling sync', startTime: event.startTime }));
  });
});

describe('RecapController.isSameMeetingSurface — navigate-away detection', () => {
  const session = { url: 'https://meet.google.com/abc-defg-hij', platform: 'google-meet' };

  it("treats the platform's own internal navigation as still in the meeting", () => {
    // Meet rewrites its URL on join; firing a recap here would end capture
    // seconds after it started.
    expect(
      RecapController.isSameMeetingSurface(
        'https://meet.google.com/abc-defg-hij?authuser=0&hs=1',
        session
      )
    ).toBe(true);
  });

  it('treats a Zoom /j/ to /wc/ redirect as the same meeting', () => {
    const zoom = { url: 'https://acme.zoom.us/j/98765432100', platform: 'zoom' };
    expect(
      RecapController.isSameMeetingSurface('https://acme.zoom.us/wc/98765432100/join', zoom)
    ).toBe(true);
  });

  it('detects leaving the meeting host entirely', () => {
    expect(RecapController.isSameMeetingSurface('https://mail.google.com/', session)).toBe(false);
  });

  it('detects moving to a DIFFERENT meeting on the same host', () => {
    expect(
      RecapController.isSameMeetingSurface('https://meet.google.com/zzz-yyyy-xxx', session)
    ).toBe(false);
  });

  it('does not act on a missing URL rather than guessing', () => {
    expect(RecapController.isSameMeetingSurface('', session)).toBe(true);
    expect(RecapController.isSameMeetingSurface(undefined, session)).toBe(true);
  });
});

describe('RecapController.recoverOrphanedTranscripts — crash/quit gap', () => {
  afterEach(() => jest.clearAllMocks());

  const withKey = { aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' } };

  it('does NOT recap a meeting that is still live in an open tab', async () => {
    // MV3 kills the service worker every ~30s of idle. Treating a worker restart
    // as "meeting over" would cut capture short mid-call.
    const event = {
      title: 'Live call',
      startTime: new Date(Date.now() - 60_000).toISOString(),
      endTime: new Date(Date.now() + 30 * 60_000).toISOString(),
      meetingLink: 'https://meet.google.com/abc-defg-hij',
    };
    const key = RecapController.eventKey(event);

    installStorage({
      ...withKey,
      events: [event],
      transcriptIndex: [key],
      [`transcript_${key}`]: { meetingKey: key, segments: [{ text: 'hi' }], updatedAt: Date.now() },
    });
    global.chrome.tabs.query = jest.fn(() =>
      Promise.resolve([{ id: 1, url: 'https://meet.google.com/abc-defg-hij' }])
    );

    const result = await RecapController.recoverOrphanedTranscripts();
    expect(result.checked).toBe(1);
    expect(result.recovered).toBe(0);
  });

  it('recaps a transcript with no open tab feeding it', async () => {
    const event = {
      title: 'Finished call',
      startTime: new Date(Date.now() - 60 * 60_000).toISOString(),
      endTime: new Date(Date.now() - 30 * 60_000).toISOString(),
      meetingLink: 'https://meet.google.com/abc-defg-hij',
    };
    const key = RecapController.eventKey(event);

    installStorage({
      ...withKey,
      events: [event],
      transcriptIndex: [key],
      [`transcript_${key}`]: {
        meetingKey: key,
        meta: { title: 'Finished call' },
        segments: [{ text: 'a'.repeat(500), speaker: 'Alice' }],
        updatedAt: Date.now(),
      },
    });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([])); // browser restarted

    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            choices: [{ message: { content: '{"summary":"done","items":[],"decisions":[]}' } }],
          }),
      })
    );

    const result = await RecapController.recoverOrphanedTranscripts();
    expect(result.recovered).toBe(1);
  });

  it('does nothing when there are no pending transcripts', async () => {
    installStorage({ ...withKey, transcriptIndex: [] });
    const result = await RecapController.recoverOrphanedTranscripts();
    expect(result).toEqual({ checked: 0, recovered: 0 });
  });

  it('recovers nothing rather than risking a live call when the tab list is unavailable', async () => {
    // Failing closed matters here: guessing wrong ends capture mid-conversation.
    installStorage({
      ...withKey,
      transcriptIndex: ['m1'],
      transcript_m1: { meetingKey: 'm1', segments: [{ text: 'x' }], updatedAt: Date.now() },
    });
    global.chrome.tabs.query = jest.fn(() => Promise.reject(new Error('no permission')));

    const result = await RecapController.recoverOrphanedTranscripts();
    expect(result.recovered).toBe(0);
  });
});

describe('RecapController recap backstop', () => {
  afterEach(() => jest.clearAllMocks());

  it('schedules the backstop after the scheduled end plus grace', async () => {
    const end = Date.now() + 30 * 60_000;
    const event = {
      title: 'Sync',
      startTime: new Date(Date.now() - 60_000).toISOString(),
      endTime: new Date(end).toISOString(),
    };
    const key = RecapController.eventKey(event);
    installStorage({ events: [event] });
    global.chrome.alarms.create = jest.fn();

    await RecapController.scheduleRecapBackstop(key);

    const [name, opts] = global.chrome.alarms.create.mock.calls[0];
    expect(name).toBe(`recapdue_${key}`);
    expect(opts.when).toBeGreaterThan(end);
  });

  it('uses a bounded fallback for an ad-hoc meeting with no calendar entry', async () => {
    installStorage({ events: [] });
    global.chrome.alarms.create = jest.fn();

    await RecapController.scheduleRecapBackstop('adhoc_google-meet_meet:xyz');

    const [, opts] = global.chrome.alarms.create.mock.calls[0];
    expect(opts.when).toBeGreaterThan(Date.now());
    expect(opts.when).toBeLessThanOrEqual(Date.now() + 3 * 60 * 60_000 + 1000);
  });

  it('does nothing when the transcript was already consumed', async () => {
    installStorage({ transcriptIndex: [] });
    global.fetch = jest.fn();

    await RecapController.handleRecapBackstop('recapdue_meeting_gone_1');
    // No LLM call — nothing left to summarise.
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('RecapController.listPendingTranscripts', () => {
  afterEach(() => jest.clearAllMocks());

  it('lists buffered transcripts newest first with line counts', async () => {
    installStorage({
      transcriptIndex: ['old', 'new'],
      transcript_old: {
        meetingKey: 'old',
        meta: { title: 'Older call' },
        segments: [{ text: 'a' }],
        updatedAt: Date.now() - 60 * 60_000,
      },
      transcript_new: {
        meetingKey: 'new',
        meta: { title: 'Newer call' },
        segments: [{ text: 'a' }, { text: 'b' }],
        updatedAt: Date.now(),
      },
    });

    const pending = await RecapController.listPendingTranscripts();
    expect(pending.map(p => p.title)).toEqual(['Newer call', 'Older call']);
    expect(pending[0].lines).toBe(2);
  });

  it('returns an empty list when nothing is buffered', async () => {
    installStorage({ transcriptIndex: [] });
    expect(await RecapController.listPendingTranscripts()).toEqual([]);
  });
});

describe('navigate-away grace window', () => {
  afterEach(() => jest.clearAllMocks());

  const event = {
    title: 'Live call',
    startTime: new Date(Date.now() - 60_000).toISOString(),
    endTime: new Date(Date.now() + 30 * 60_000).toISOString(),
    meetingLink: 'https://meet.google.com/abc-defg-hij',
  };

  it('arms a grace timer instead of recapping immediately', async () => {
    // Recapping straight away broke "use the meeting tab to look something up,
    // then come back": the partial transcript was consumed and deleted.
    const key = RecapController.eventKey(event);
    installStorage({
      events: [event],
      activeCaptureSessions: {
        5: { meetingKey: key, url: 'https://meet.google.com/abc-defg-hij', startedAt: Date.now() },
      },
    });
    global.chrome.alarms.create = jest.fn();
    global.fetch = jest.fn();

    await RecapController.handleTabNavigated(5, 'https://mail.google.com/');

    // No recap yet...
    expect(global.fetch).not.toHaveBeenCalled();
    // ...just a timer.
    const [name] = global.chrome.alarms.create.mock.calls[0];
    expect(name).toBe(`recapgrace_${key}`);
  });

  it('cancels the grace timer when capture resumes for the same meeting', async () => {
    installStorage({ events: [event] });
    global.chrome.alarms.clear = jest.fn(() => Promise.resolve(true));
    global.chrome.alarms.create = jest.fn();

    const key = RecapController.eventKey(event);
    await RecapController.trackSession(key, 7, { url: event.meetingLink });

    expect(global.chrome.alarms.clear).toHaveBeenCalledWith(`recapgrace_${key}`);
  });

  it('does nothing on navigate-away for a tab with no capture session', async () => {
    installStorage({ activeCaptureSessions: {} });
    global.chrome.alarms.create = jest.fn();

    await RecapController.handleTabNavigated(99, 'https://example.com/');
    expect(global.chrome.alarms.create).not.toHaveBeenCalled();
  });

  it('grace expiry does NOT recap while a tab is still on the call', async () => {
    const key = RecapController.eventKey(event);
    installStorage({
      aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' },
      events: [event],
      transcriptIndex: [key],
      [`transcript_${key}`]: { meetingKey: key, segments: [{ text: 'x' }], updatedAt: Date.now() },
    });
    // The user came back.
    global.chrome.tabs.query = jest.fn(() =>
      Promise.resolve([{ id: 5, url: 'https://meet.google.com/abc-defg-hij' }])
    );
    global.fetch = jest.fn();

    await RecapController.handleRecapGrace(`recapgrace_${key}`);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('grace expiry recaps once the tab is genuinely gone', async () => {
    const key = RecapController.eventKey(event);
    installStorage({
      aiApiKey: { apiKey: 'k', provider: 'openai', model: 'gpt-4o' },
      events: [event],
      transcriptIndex: [key],
      [`transcript_${key}`]: {
        meetingKey: key,
        meta: { title: 'Live call' },
        segments: [{ text: 'a'.repeat(500), speaker: 'Alice' }],
        updatedAt: Date.now(),
      },
    });
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([]));
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            choices: [{ message: { content: '{"summary":"s","items":[],"decisions":[]}' } }],
          }),
      })
    );

    await RecapController.handleRecapGrace(`recapgrace_${key}`);
    expect(global.fetch).toHaveBeenCalled();
  });

  it('grace expiry does nothing when the transcript was already consumed', async () => {
    installStorage({ transcriptIndex: [] });
    global.fetch = jest.fn();
    await RecapController.handleRecapGrace('recapgrace_meeting_gone_1');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('ActionItems.mergeRecaps — no silent loss on regeneration', () => {
  const first = {
    meetingKey: 'm1',
    title: 'Planning',
    summary: 'First half: scoped the work.',
    decisions: ['Ship in Q3'],
    generatedAt: 1000,
    items: [
      {
        action: 'Draft the spec',
        owner: 'Alice',
        due: '2026-08-10',
        quote: 'I will draft',
        done: true,
      },
    ],
  };

  const second = {
    meetingKey: 'm1',
    title: 'Planning',
    summary: 'Second half: agreed owners.',
    decisions: ['Ship in Q3', 'Bob owns rollout'],
    generatedAt: 2000,
    items: [
      { action: 'Own the rollout', owner: 'Bob', due: null, quote: 'I can own that', done: false },
    ],
  };

  it('keeps items from BOTH passes rather than discarding the earlier ones', () => {
    const merged = ActionItems.mergeRecaps(first, second);
    expect(merged.items.map(i => i.action).sort()).toEqual(['Draft the spec', 'Own the rollout']);
  });

  it('never un-ticks an item the user already completed', () => {
    // Losing a user's completed state would be worse than a duplicate.
    const regenerated = {
      ...second,
      items: [{ action: 'draft the SPEC', owner: null, due: null, quote: '', done: false }],
    };
    const merged = ActionItems.mergeRecaps(first, regenerated);
    const spec = merged.items.find(i => /draft/i.test(i.action));
    expect(spec.done).toBe(true);
  });

  it('dedupes the same action despite casing and punctuation differences', () => {
    const dup = {
      ...second,
      items: [{ action: 'Draft  the spec!', owner: null, due: null, quote: '', done: false }],
    };
    const merged = ActionItems.mergeRecaps(first, dup);
    expect(merged.items).toHaveLength(1);
  });

  it('prefers the richer owner/due when merging a duplicate', () => {
    const sparse = {
      ...first,
      items: [{ action: 'Draft the spec', owner: null, due: null, quote: '', done: false }],
    };
    const rich = {
      ...second,
      items: [
        { action: 'Draft the spec', owner: 'Alice', due: '2026-08-10', quote: 'q', done: false },
      ],
    };
    const merged = ActionItems.mergeRecaps(sparse, rich);
    expect(merged.items[0].owner).toBe('Alice');
    expect(merged.items[0].due).toBe('2026-08-10');
  });

  it('dedupes decisions', () => {
    const merged = ActionItems.mergeRecaps(first, second);
    expect(merged.decisions).toEqual(['Ship in Q3', 'Bob owns rollout']);
  });

  it('keeps both summaries, since each covers a different slice of the call', () => {
    const merged = ActionItems.mergeRecaps(first, second);
    expect(merged.summary).toContain('First half');
    expect(merged.summary).toContain('Second half');
  });

  it('caps summary growth across repeated regeneration', () => {
    let acc = first;
    for (let i = 0; i < 8; i++) {
      acc = ActionItems.mergeRecaps(acc, {
        ...second,
        summary: `Segment ${i}.`,
        generatedAt: 3000 + i,
      });
    }
    // Bounded, not one summary per regeneration.
    expect(acc.summary.split('.').filter(Boolean).length).toBeLessThanOrEqual(3);
  });

  it('keeps transcriptTruncated sticky once set', () => {
    const merged = ActionItems.mergeRecaps({ ...first, transcriptTruncated: true }, second);
    expect(merged.transcriptTruncated).toBe(true);
  });

  it('counts segments so the UI can say the recap spans several captures', () => {
    const merged = ActionItems.mergeRecaps(first, second);
    expect(merged.partCount).toBe(2);
    const again = ActionItems.mergeRecaps(merged, second);
    expect(again.partCount).toBe(3);
  });

  it('takes the newest generatedAt', () => {
    expect(ActionItems.mergeRecaps(first, second).generatedAt).toBe(2000);
  });
});

describe('ActionItems.save — merge integration', () => {
  afterEach(() => jest.clearAllMocks());

  it('merges into an existing recap for the same meeting instead of replacing it', async () => {
    const store = installStorage(
      {
        meetingRecaps: [
          {
            meetingKey: 'm1',
            title: 'Planning',
            summary: 'Part one.',
            items: [{ action: 'Draft the spec', owner: 'Alice', due: null, quote: '', done: true }],
            decisions: [],
            generatedAt: Date.now() - 1000,
          },
        ],
      },
      { dataRetentionDays: 30 }
    );
    global.chrome.storage.sync.get = jest.fn(() =>
      Promise.resolve({ settings: { dataRetentionDays: 30 } })
    );

    await ActionItems.save({
      meetingKey: 'm1',
      title: 'Planning',
      summary: 'Part two.',
      items: [{ action: 'Own the rollout', owner: 'Bob', due: null, quote: '', done: false }],
      decisions: [],
      generatedAt: Date.now(),
    });

    expect(store.meetingRecaps).toHaveLength(1);
    const recap = store.meetingRecaps[0];
    expect(recap.items).toHaveLength(2);
    expect(recap.items.find(i => /Draft/.test(i.action)).done).toBe(true);
    expect(recap.partCount).toBe(2);
  });

  it('stores a brand-new meeting normally', async () => {
    const store = installStorage({ meetingRecaps: [] });
    global.chrome.storage.sync.get = jest.fn(() =>
      Promise.resolve({ settings: { dataRetentionDays: 30 } })
    );

    await ActionItems.save({
      meetingKey: 'new',
      title: 'New',
      items: [],
      decisions: [],
      generatedAt: Date.now(),
    });

    expect(store.meetingRecaps).toHaveLength(1);
    expect(store.meetingRecaps[0].partCount).toBeUndefined();
  });
});
