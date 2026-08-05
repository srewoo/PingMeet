/**
 * Tests for incremental-sync bookkeeping.
 *
 * Context: sync used to be a FULL day-window refetch of every calendar every
 * two minutes (~720 complete syncs/day/calendar) to detect changes Google will
 * hand over as a delta. These tests cover the three things that make deltas
 * safe: window drift, token expiry (410), and the fact that a delta expresses
 * deletions as status:'cancelled' — so applying one means merge AND remove.
 */
import { jest } from '@jest/globals';
import {
  planSync,
  recordSyncToken,
  invalidateSyncToken,
  applySyncBatch,
  readCache,
  resetAllSyncState,
} from '../src/utils/sync-window.js';

function installStorage(initial = {}) {
  const store = { ...initial };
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
    Object.assign(store, d);
    return Promise.resolve();
  });
  global.chrome.storage.local.remove = jest.fn(keys => {
    for (const k of [].concat(keys)) delete store[k];
    return Promise.resolve();
  });
  return store;
}

const HOUR = 60 * 60 * 1000;

describe('planSync', () => {
  afterEach(() => jest.clearAllMocks());

  it('asks for a full sync when there is no token yet', async () => {
    installStorage();
    const plan = await planSync('primary', Date.now() + 36 * HOUR);
    expect(plan.mode).toBe('full');
    expect(plan.reason).toBe('no_token');
  });

  it('uses the incremental path when the token still covers the horizon', async () => {
    installStorage({
      googleSyncState: {
        primary: {
          syncToken: 'tok-1',
          anchoredUntil: Date.now() + 48 * HOUR,
          baselinedAt: Date.now() - HOUR,
        },
      },
    });

    const plan = await planSync('primary', Date.now() + 36 * HOUR);
    expect(plan.mode).toBe('incremental');
    expect(plan.syncToken).toBe('tok-1');
  });

  it('re-baselines when the anchored window has drifted behind the horizon', async () => {
    // A syncToken inherits the window of its baseline sync, and that window
    // stays frozen while real time moves on. Once "now + horizon" pushes past
    // it, the token can no longer report the events we care about.
    installStorage({
      googleSyncState: {
        primary: {
          syncToken: 'tok-old',
          anchoredUntil: Date.now() + 2 * HOUR,
          baselinedAt: Date.now() - HOUR,
        },
      },
    });

    const plan = await planSync('primary', Date.now() + 36 * HOUR);
    expect(plan.mode).toBe('full');
    expect(plan.reason).toBe('window_drift');
  });

  it('re-baselines a token older than the age ceiling', async () => {
    installStorage({
      googleSyncState: {
        primary: {
          syncToken: 'tok-ancient',
          anchoredUntil: Date.now() + 100 * HOUR,
          baselinedAt: Date.now() - 30 * HOUR,
        },
      },
    });

    const plan = await planSync('primary', Date.now() + 36 * HOUR);
    expect(plan.mode).toBe('full');
    expect(plan.reason).toBe('token_age');
  });
});

describe('recordSyncToken', () => {
  afterEach(() => jest.clearAllMocks());

  it('sets a new anchor on a full sync', async () => {
    const store = installStorage();
    const until = Date.now() + 36 * HOUR;

    await recordSyncToken('primary', 'tok-1', { wasFull: true, anchoredUntil: until });

    expect(store.googleSyncState.primary.syncToken).toBe('tok-1');
    expect(store.googleSyncState.primary.anchoredUntil).toBe(until);
  });

  it('inherits the existing anchor on an incremental sync', async () => {
    const anchor = Date.now() + 40 * HOUR;
    const store = installStorage({
      googleSyncState: {
        primary: { syncToken: 'tok-1', anchoredUntil: anchor, baselinedAt: 1000 },
      },
    });

    await recordSyncToken('primary', 'tok-2', { wasFull: false });

    expect(store.googleSyncState.primary.syncToken).toBe('tok-2');
    // Anchor and baseline must NOT move — an incremental sync doesn't extend
    // the window it operates under.
    expect(store.googleSyncState.primary.anchoredUntil).toBe(anchor);
    expect(store.googleSyncState.primary.baselinedAt).toBe(1000);
  });

  it('ignores an empty token', async () => {
    const store = installStorage();
    await recordSyncToken('primary', null, { wasFull: true });
    expect(store.googleSyncState).toBeUndefined();
  });
});

describe('applySyncBatch', () => {
  afterEach(() => jest.clearAllMocks());

  const evt = (id, startOffsetHours) => ({
    id,
    status: 'confirmed',
    start: { dateTime: new Date(Date.now() + startOffsetHours * HOUR).toISOString() },
    end: { dateTime: new Date(Date.now() + (startOffsetHours + 1) * HOUR).toISOString() },
  });

  it('replaces the cache wholesale on a full sync', async () => {
    installStorage({
      googleEventCache: { primary: { stale: evt('stale', 5) } },
    });

    const merged = await applySyncBatch('primary', [evt('a', 1), evt('b', 2)], {
      replace: true,
      pruneBeforeMs: Date.now() - HOUR,
    });

    expect(merged.map(e => e.id).sort()).toEqual(['a', 'b']);
    expect(merged.find(e => e.id === 'stale')).toBeUndefined();
  });

  it('merges a delta into the existing cache rather than replacing it', async () => {
    // The whole reason the cache exists: an incremental response contains only
    // what CHANGED, so returning it directly would look like the calendar had
    // emptied.
    installStorage({
      googleEventCache: { primary: { a: evt('a', 1), b: evt('b', 2) } },
    });

    const merged = await applySyncBatch('primary', [evt('c', 3)], {
      replace: false,
      pruneBeforeMs: Date.now() - HOUR,
    });

    expect(merged.map(e => e.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('treats status:cancelled in a delta as a DELETION', async () => {
    installStorage({
      googleEventCache: { primary: { a: evt('a', 1), b: evt('b', 2) } },
    });

    const merged = await applySyncBatch('primary', [{ id: 'a', status: 'cancelled' }], {
      replace: false,
      pruneBeforeMs: Date.now() - HOUR,
    });

    expect(merged.map(e => e.id)).toEqual(['b']);
  });

  it('applies an update to an already-cached event', async () => {
    installStorage({
      googleEventCache: { primary: { a: { ...evt('a', 1), summary: 'Old title' } } },
    });

    const merged = await applySyncBatch('primary', [{ ...evt('a', 1), summary: 'New title' }], {
      replace: false,
      pruneBeforeMs: Date.now() - HOUR,
    });

    expect(merged).toHaveLength(1);
    expect(merged[0].summary).toBe('New title');
  });

  it('prunes events that ended before the window, so the cache cannot grow forever', async () => {
    installStorage({
      googleEventCache: {
        primary: {
          old: evt('old', -10), // ended ~9h ago
          current: evt('current', 1),
        },
      },
    });

    const merged = await applySyncBatch('primary', [], {
      replace: false,
      pruneBeforeMs: Date.now() - 2 * HOUR,
    });

    expect(merged.map(e => e.id)).toEqual(['current']);
  });

  it('ignores items with no id', async () => {
    installStorage();
    const merged = await applySyncBatch('primary', [{ status: 'confirmed' }], {
      replace: true,
      pruneBeforeMs: Date.now() - HOUR,
    });
    expect(merged).toEqual([]);
  });
});

describe('invalidateSyncToken / resetAllSyncState', () => {
  afterEach(() => jest.clearAllMocks());

  it('drops both the token and the cache for a calendar (the 410 GONE path)', async () => {
    const store = installStorage({
      googleSyncState: { primary: { syncToken: 'tok', anchoredUntil: 1, baselinedAt: 1 } },
      googleEventCache: { primary: { a: { id: 'a' } } },
    });

    await invalidateSyncToken('primary');

    expect(store.googleSyncState.primary).toBeUndefined();
    expect(await readCache('primary')).toEqual({});
  });

  it('resetAllSyncState clears everything', async () => {
    const store = installStorage({
      googleSyncState: { primary: { syncToken: 'tok' } },
      googleEventCache: { primary: { a: { id: 'a' } } },
    });

    await resetAllSyncState();

    expect(store.googleSyncState).toBeUndefined();
    expect(store.googleEventCache).toBeUndefined();
  });
});
