/**
 * Incremental-sync bookkeeping for Google Calendar.
 *
 * Why this exists
 * ---------------
 * The old sync did a FULL day-window refetch of every selected calendar every
 * two minutes: ~720 complete syncs per day per calendar, to notice changes that
 * Google will hand us as a delta for free. That burned battery, kept the MV3
 * service worker permanently awake (defeating the point of the event-driven
 * model), and chewed through API quota.
 *
 * Google's `syncToken` gives us "what changed since last time". The catches,
 * all handled here:
 *
 *   1. A syncToken cannot be combined with timeMin/timeMax/orderBy. The token
 *      inherits the window of the ORIGINAL full sync, and that window stays
 *      anchored while real time moves on. So a token eventually stops covering
 *      the horizon we care about and must be re-baselined.
 *   2. Tokens expire server-side. Google answers 410 GONE, which means "throw
 *      your state away and do a full sync".
 *   3. A delta contains deletions, expressed as items with status
 *      'cancelled'. Applying a delta therefore means merge AND remove — you
 *      cannot just concatenate.
 *
 * This module owns the token/anchor/cache state. The actual HTTP calls stay in
 * calendar-api.js so there is no circular dependency between them.
 */

import { logger } from './logger.js';

const SYNC_STATE_KEY = 'googleSyncState';
const EVENT_CACHE_KEY = 'googleEventCache';

/**
 * Re-baseline (do a fresh full sync) once the anchored window has less than
 * this much of our horizon left to give. Keeps the token useful without
 * re-baselining on every call.
 */
const REBASELINE_MARGIN_MS = 6 * 60 * 60 * 1000;

/** Hard ceiling on token age, so a long-lived token can't drift unnoticed. */
const MAX_TOKEN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Read the whole sync state map: { [calendarId]: {syncToken, anchoredUntil, baselinedAt} }
 * @returns {Promise<Object>}
 */
async function readState() {
  const data = await chrome.storage.local.get(SYNC_STATE_KEY);
  return data[SYNC_STATE_KEY] || {};
}

async function writeState(state) {
  await chrome.storage.local.set({ [SYNC_STATE_KEY]: state });
}

/**
 * Decide how to sync a given calendar.
 *
 * @param {string} calendarId
 * @param {number} horizonEndMs epoch ms we need coverage up to
 * @returns {Promise<{mode: 'full'|'incremental', syncToken: string|null, reason: string}>}
 */
export async function planSync(calendarId, horizonEndMs) {
  const state = await readState();
  const entry = state[calendarId];

  if (!entry?.syncToken) {
    return { mode: 'full', syncToken: null, reason: 'no_token' };
  }

  // The token's window is frozen at baseline time. Once "now + horizon" pushes
  // past what that window covers, the token can no longer tell us about the
  // events we care about.
  if (!entry.anchoredUntil || horizonEndMs > entry.anchoredUntil - REBASELINE_MARGIN_MS) {
    return { mode: 'full', syncToken: null, reason: 'window_drift' };
  }

  if (entry.baselinedAt && Date.now() - entry.baselinedAt > MAX_TOKEN_AGE_MS) {
    return { mode: 'full', syncToken: null, reason: 'token_age' };
  }

  return { mode: 'incremental', syncToken: entry.syncToken, reason: 'fresh_token' };
}

/**
 * Persist the token returned by a successful sync.
 *
 * @param {string} calendarId
 * @param {string} syncToken
 * @param {Object} opts
 * @param {boolean} opts.wasFull true if this came from a full sync
 * @param {number} [opts.anchoredUntil] epoch ms the baseline window extends to
 */
export async function recordSyncToken(calendarId, syncToken, { wasFull, anchoredUntil } = {}) {
  if (!syncToken) return;
  const state = await readState();
  const prev = state[calendarId] || {};

  state[calendarId] = {
    syncToken,
    // Only a full sync establishes a new anchor; an incremental sync inherits
    // the anchor it was already operating under.
    anchoredUntil: wasFull ? anchoredUntil : prev.anchoredUntil,
    baselinedAt: wasFull ? Date.now() : prev.baselinedAt,
  };
  await writeState(state);
}

/**
 * Drop a calendar's sync token — call this on 410 GONE, or when the user
 * changes calendar selection.
 * @param {string} calendarId
 */
export async function invalidateSyncToken(calendarId) {
  const state = await readState();
  if (state[calendarId]) {
    delete state[calendarId];
    await writeState(state);
    logger.debug(`Invalidated sync token for calendar ${calendarId}`);
  }
  await clearCache(calendarId);
}

/** Reset everything — used when the connection is torn down. */
export async function resetAllSyncState() {
  await chrome.storage.local.remove([SYNC_STATE_KEY, EVENT_CACHE_KEY]);
  logger.debug('Cleared all Google incremental-sync state');
}

/** Forget the tokens but keep cached events, so a failed refetch has a fallback. */
export async function forceFullSync() {
  await chrome.storage.local.remove(SYNC_STATE_KEY);
}

// ==================== Event cache ====================

/**
 * An incremental response only contains what CHANGED, so we must keep the
 * previously-known events to hand or every delta sync would appear to wipe the
 * calendar. Cache is keyed by calendar, then by event id.
 *
 * @param {string} calendarId
 * @returns {Promise<Object<string, Object>>}
 */
export async function readCache(calendarId) {
  const data = await chrome.storage.local.get(EVENT_CACHE_KEY);
  return data[EVENT_CACHE_KEY]?.[calendarId] || {};
}

async function writeCache(calendarId, byId) {
  const data = await chrome.storage.local.get(EVENT_CACHE_KEY);
  const all = data[EVENT_CACHE_KEY] || {};
  all[calendarId] = byId;
  await chrome.storage.local.set({ [EVENT_CACHE_KEY]: all });
}

async function clearCache(calendarId) {
  const data = await chrome.storage.local.get(EVENT_CACHE_KEY);
  const all = data[EVENT_CACHE_KEY] || {};
  if (all[calendarId]) {
    delete all[calendarId];
    await chrome.storage.local.set({ [EVENT_CACHE_KEY]: all });
  }
}

/**
 * Apply a batch of RAW Google API items to a calendar's cache and return the
 * merged, still-relevant set.
 *
 * @param {string} calendarId
 * @param {Array<Object>} rawItems items straight from the API
 * @param {Object} opts
 * @param {boolean} opts.replace true for a full sync (cache is authoritative
 *        from scratch); false for a delta (merge into what we have)
 * @param {number} opts.pruneBeforeMs drop cached events that ended before this
 * @returns {Promise<Array<Object>>} merged raw items, ready for parsing
 */
export async function applySyncBatch(calendarId, rawItems, { replace, pruneBeforeMs }) {
  const byId = replace ? {} : await readCache(calendarId);

  let removed = 0;
  let upserted = 0;

  for (const item of rawItems || []) {
    if (!item?.id) continue;

    // In a delta, a deleted or declined-into-oblivion event arrives as
    // status:'cancelled'. That is a REMOVAL instruction, not an event.
    if (item.status === 'cancelled') {
      if (byId[item.id]) {
        delete byId[item.id];
        removed++;
      }
      continue;
    }

    byId[item.id] = item;
    upserted++;
  }

  // Prune events that are comfortably over, so the cache can't grow forever.
  if (Number.isFinite(pruneBeforeMs)) {
    for (const [id, item] of Object.entries(byId)) {
      const endIso = item.end?.dateTime || item.end?.date;
      const startIso = item.start?.dateTime || item.start?.date;
      const endMs = endIso ? new Date(endIso).getTime() : null;
      const startMs = startIso ? new Date(startIso).getTime() : null;
      const effectiveEnd = endMs ?? (startMs !== null ? startMs + 60 * 60 * 1000 : null);
      if (effectiveEnd !== null && effectiveEnd < pruneBeforeMs) {
        delete byId[id];
      }
    }
  }

  await writeCache(calendarId, byId);

  if (removed || upserted) {
    logger.debug(
      `Sync batch for ${calendarId}: ${upserted} upserted, ${removed} removed, ${Object.keys(byId).length} cached`
    );
  }

  return Object.values(byId);
}
