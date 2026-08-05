/**
 * Regression tests for connection storage semantics.
 *
 * THE BUG (primary cause of the daily re-login):
 *
 *   saveConnection was a full replace —
 *     const { accessToken, ...rest } = data;
 *     connections[provider] = rest;
 *
 *   and every failure path called
 *     saveConnection('google', { connected: false })
 *
 *   which therefore wiped `email`, `authMode`, `connectedAt` AND `refreshToken`.
 *   Silent re-authorisation then became IMPOSSIBLE rather than merely having
 *   failed, so the only recovery was a human clicking Connect. A single
 *   transient blip cost the user their credentials.
 */
import { jest } from '@jest/globals';
import { CalendarAPI } from '../src/utils/calendar-api.js';

/** In-memory chrome.storage double that behaves like the real thing. */
function installStorage(initialLocal = {}, initialSession = {}) {
  const local = { ...initialLocal };
  const session = { ...initialSession };

  const reader = store => keys => {
    if (typeof keys === 'string') return Promise.resolve({ [keys]: store[keys] });
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) out[k] = store[k];
      return Promise.resolve(out);
    }
    return Promise.resolve({ ...store });
  };

  global.chrome.storage.local.get = jest.fn(reader(local));
  global.chrome.storage.local.set = jest.fn(data => {
    Object.assign(local, data);
    return Promise.resolve();
  });
  global.chrome.storage.local.remove = jest.fn(keys => {
    for (const k of [].concat(keys)) delete local[k];
    return Promise.resolve();
  });

  global.chrome.storage.session = {
    get: jest.fn(reader(session)),
    set: jest.fn(data => {
      Object.assign(session, data);
      return Promise.resolve();
    }),
    remove: jest.fn(keys => {
      for (const k of [].concat(keys)) delete session[k];
      return Promise.resolve();
    }),
  };

  return { local, session };
}

/** Fresh deep copy per test — jsdom here has no structuredClone. */
function freshConnection() {
  return JSON.parse(JSON.stringify(CONNECTED_GOOGLE));
}

const CONNECTED_GOOGLE = {
  calendarConnection: {
    google: {
      connected: true,
      email: 'user@example.com',
      authMode: 'advanced',
      refreshToken: 'precious-refresh-token',
      expiresAt: Date.now() + 3600_000,
      connectedAt: '2026-01-01T00:00:00.000Z',
    },
  },
};

describe('saveConnection — merge, never replace', () => {
  afterEach(() => jest.clearAllMocks());

  it('does NOT destroy the refresh token when marking disconnected', async () => {
    // This is the exact call every old failure path made.
    const { local } = installStorage(freshConnection());

    await CalendarAPI.saveConnection('google', { connected: false });

    const google = local.calendarConnection.google;
    expect(google.connected).toBe(false);
    // The whole point: credentials survive.
    expect(google.refreshToken).toBe('precious-refresh-token');
    expect(google.authMode).toBe('advanced');
    expect(google.email).toBe('user@example.com');
  });

  it('merges a partial patch without clobbering untouched fields', async () => {
    const { local } = installStorage(freshConnection());

    await CalendarAPI.saveConnection('google', { expiresAt: 999 });

    const google = local.calendarConnection.google;
    expect(google.expiresAt).toBe(999);
    expect(google.refreshToken).toBe('precious-refresh-token');
    expect(google.connected).toBe(true);
  });

  it('never writes the access token to local storage', async () => {
    const { local, session } = installStorage(freshConnection());

    await CalendarAPI.saveConnection('google', { accessToken: 'ya29.secret' });

    expect(local.calendarConnection.google.accessToken).toBeUndefined();
    expect(session.session_access_token_google).toBe('ya29.secret');
  });

  it('does not clear a live access token just because a patch omits it', async () => {
    // Marking a provider degraded legitimately omits the token; the old code
    // treated "no accessToken in patch" as "remove the session token".
    const { session } = installStorage(freshConnection(), {
      session_access_token_google: 'still-good',
    });

    await CalendarAPI.saveConnection('google', { connected: true, authHealth: 'degraded' });

    expect(session.session_access_token_google).toBe('still-good');
  });

  it('ignores undefined values in a patch rather than nulling stored fields', async () => {
    const { local } = installStorage(freshConnection());

    await CalendarAPI.saveConnection('google', { email: undefined, connected: true });

    expect(local.calendarConnection.google.email).toBe('user@example.com');
  });
});

describe('markDegraded / markNeedsReauth', () => {
  afterEach(() => jest.clearAllMocks());

  it('markDegraded keeps the connection alive AND keeps credentials', async () => {
    const { local } = installStorage(freshConnection());

    await CalendarAPI.markDegraded('google', { code: 'network', detail: 'Failed to fetch' });

    const google = local.calendarConnection.google;
    // Stays connected so background sync keeps retrying — the user is never
    // asked to log in for a network blip.
    expect(google.connected).toBe(true);
    expect(google.needsReauth).toBe(false);
    expect(google.authHealth).toBe('degraded');
    expect(google.refreshToken).toBe('precious-refresh-token');
    expect(google.lastAuthErrorCode).toBe('network');
  });

  it('markNeedsReauth still preserves authMode and email for targeted reconnect', async () => {
    const { local } = installStorage(freshConnection());

    await CalendarAPI.markNeedsReauth('google', {
      code: 'invalid_grant',
      detail: 'Token revoked',
    });

    const google = local.calendarConnection.google;
    expect(google.connected).toBe(false);
    expect(google.needsReauth).toBe(true);
    // Needed so the UI can offer "Reconnect user@example.com" via the right
    // mechanism instead of a generic login.
    expect(google.authMode).toBe('advanced');
    expect(google.email).toBe('user@example.com');
  });

  it('markHealthy clears the error state', async () => {
    const { local } = installStorage({
      calendarConnection: {
        google: {
          ...CONNECTED_GOOGLE.calendarConnection.google,
          authHealth: 'degraded',
          needsReauth: true,
          lastAuthErrorCode: 'network',
        },
      },
    });

    await CalendarAPI.markHealthy('google');

    const google = local.calendarConnection.google;
    expect(google.authHealth).toBe('valid');
    expect(google.needsReauth).toBe(false);
    expect(google.lastAuthErrorCode).toBeNull();
  });
});

describe('clearConnection — the ONLY path allowed to destroy credentials', () => {
  afterEach(() => jest.clearAllMocks());

  it('removes the refresh token and the session access token', async () => {
    const { local, session } = installStorage(freshConnection(), {
      session_access_token_google: 'ya29.secret',
    });

    await CalendarAPI.clearConnection('google');

    const google = local.calendarConnection.google;
    expect(google.connected).toBe(false);
    expect(google.refreshToken).toBeUndefined();
    expect(google.email).toBeUndefined();
    expect(session.session_access_token_google).toBeUndefined();
  });
});

describe('invalidateAccessToken', () => {
  afterEach(() => jest.clearAllMocks());

  it('drops only the access token and lapses the expiry, keeping credentials', async () => {
    const { local, session } = installStorage(freshConnection(), {
      session_access_token_google: 'stale',
    });

    await CalendarAPI.invalidateAccessToken('google');

    expect(session.session_access_token_google).toBeUndefined();
    expect(local.calendarConnection.google.expiresAt).toBe(0);
    expect(local.calendarConnection.google.refreshToken).toBe('precious-refresh-token');
  });
});
