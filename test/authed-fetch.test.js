/**
 * Regression tests for authedFetch's refresh-and-retry.
 *
 * THE BUG: a 401 is the normal way a server says "your access token is stale".
 * The old fetchGoogleEvents responded to it by immediately hard-disconnecting
 * the account — skipping the retry loop and the 48h grace period, and (via the
 * old full-replace saveConnection) destroying the refresh token on the way out.
 * One stale token therefore cost a manual re-login.
 */
import { jest } from '@jest/globals';
import { CalendarAPI } from '../src/utils/calendar-api.js';

function installStorage(initialLocal, initialSession = {}) {
  const local = JSON.parse(JSON.stringify(initialLocal));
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
  global.chrome.storage.local.set = jest.fn(d => {
    Object.assign(local, d);
    return Promise.resolve();
  });
  global.chrome.storage.local.remove = jest.fn(keys => {
    for (const k of [].concat(keys)) delete local[k];
    return Promise.resolve();
  });
  global.chrome.storage.session = {
    get: jest.fn(reader(session)),
    set: jest.fn(d => {
      Object.assign(session, d);
      return Promise.resolve();
    }),
    remove: jest.fn(keys => {
      for (const k of [].concat(keys)) delete session[k];
      return Promise.resolve();
    }),
  };

  return { local, session };
}

const CONNECTED = () => ({
  calendarConnection: {
    google: {
      connected: true,
      email: 'user@example.com',
      authMode: 'advanced',
      refreshToken: 'refresh-me',
      expiresAt: Date.now() + 3600_000,
    },
  },
  calendarCredentials: { google: { clientId: 'cid', clientSecret: 'sec' } },
  calendarFailureTracking: {},
});

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

describe('authedFetch — 401 refresh-and-retry', () => {
  afterEach(() => jest.clearAllMocks());

  it('refreshes and retries once on 401, then succeeds', async () => {
    const { local } = installStorage(CONNECTED(), { session_access_token_google: 'stale-token' });

    const calls = [];
    global.fetch = jest.fn(url => {
      calls.push(String(url));
      if (String(url).includes('/token')) {
        // Token refresh succeeds with a new access token.
        return Promise.resolve(jsonResponse(200, { access_token: 'fresh', expires_in: 3600 }));
      }
      // First API call 401s, second (post-refresh) succeeds.
      const apiCalls = calls.filter(c => c.includes('/calendar/v3')).length;
      return apiCalls === 1
        ? Promise.resolve(jsonResponse(401, { error: { message: 'Invalid Credentials' } }))
        : Promise.resolve(jsonResponse(200, { items: [{ id: 'e1' }] }));
    });

    const result = await CalendarAPI.authedFetch(
      'google',
      'https://www.googleapis.com/calendar/v3/calendars/primary/events'
    );

    expect(result.ok).toBe(true);
    expect(result.data.items).toHaveLength(1);
    // The retry happened.
    expect(calls.filter(c => c.includes('/calendar/v3'))).toHaveLength(2);
    // And crucially, the account was NOT disconnected.
    expect(local.calendarConnection.google.connected).toBe(true);
    expect(local.calendarConnection.google.refreshToken).toBe('refresh-me');
  });

  it('reports authFailed only when a FRESH token is also rejected', async () => {
    installStorage(CONNECTED(), { session_access_token_google: 'stale-token' });

    global.fetch = jest.fn(url => {
      if (String(url).includes('/token')) {
        return Promise.resolve(jsonResponse(200, { access_token: 'fresh', expires_in: 3600 }));
      }
      return Promise.resolve(jsonResponse(401, { error: { message: 'Invalid Credentials' } }));
    });

    const result = await CalendarAPI.authedFetch(
      'google',
      'https://www.googleapis.com/calendar/v3/calendars/primary/events'
    );

    expect(result.authFailed).toBe(true);
    expect(result.classification.code).toBe('unauthorized_after_refresh');
    expect(result.classification.kind).toBe('fatal');
  });

  it('does not treat a network error as an auth failure', async () => {
    installStorage(CONNECTED(), { session_access_token_google: 'good-token' });

    global.fetch = jest.fn(() => Promise.reject(new Error('Failed to fetch')));

    const result = await CalendarAPI.authedFetch(
      'google',
      'https://www.googleapis.com/calendar/v3/calendars/primary/events'
    );

    expect(result.ok).toBe(false);
    expect(result.authFailed).toBe(false);
    expect(result.classification.code).toBe('network');
  });

  it('surfaces 404 without touching auth state when allow404 is set', async () => {
    const { local } = installStorage(CONNECTED(), { session_access_token_google: 'good-token' });

    global.fetch = jest.fn(() => Promise.resolve(jsonResponse(404, { error: 'Not Found' })));

    const result = await CalendarAPI.authedFetch(
      'google',
      'https://www.googleapis.com/calendar/v3/calendars/gone/events',
      {},
      { allow404: true }
    );

    expect(result.status).toBe(404);
    expect(result.authFailed).toBe(false);
    expect(local.calendarConnection.google.connected).toBe(true);
  });
});

describe('applyAuthFailure — grace period gating', () => {
  afterEach(() => jest.clearAllMocks());

  it('marks DEGRADED (not disconnected) for a transient failure inside the grace period', async () => {
    const { local } = installStorage(CONNECTED());

    const needsReauth = await CalendarAPI.applyAuthFailure('google', {
      kind: 'transient',
      code: 'network',
      detail: 'Failed to fetch',
    });

    expect(needsReauth).toBe(false);
    expect(local.calendarConnection.google.connected).toBe(true);
    expect(local.calendarConnection.google.authHealth).toBe('degraded');
    expect(local.calendarConnection.google.refreshToken).toBe('refresh-me');
  });

  it('escalates to NEEDS_REAUTH once failures persist past the grace period', async () => {
    const state = CONNECTED();
    // First failure recorded 49 hours ago — beyond the 48h grace period.
    state.calendarFailureTracking = {
      google: {
        firstFailure: Date.now() - 49 * 60 * 60 * 1000,
        failureCount: 200,
      },
    };
    const { local } = installStorage(state);

    const needsReauth = await CalendarAPI.applyAuthFailure('google', {
      kind: 'transient',
      code: 'network',
      detail: 'Failed to fetch',
    });

    expect(needsReauth).toBe(true);
    expect(local.calendarConnection.google.needsReauth).toBe(true);
  });

  it('goes straight to NEEDS_REAUTH for a fatal failure', async () => {
    const { local } = installStorage(CONNECTED());

    const needsReauth = await CalendarAPI.applyAuthFailure('google', {
      kind: 'fatal',
      code: 'invalid_grant',
      detail: 'Token has been revoked',
    });

    expect(needsReauth).toBe(true);
    expect(local.calendarConnection.google.needsReauth).toBe(true);
    expect(local.calendarConnection.google.lastAuthErrorCode).toBe('invalid_grant');
  });
});
