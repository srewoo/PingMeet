/**
 * Tests for the typed auth-failure classifier.
 *
 * The bug being locked down: the old classifier substring-matched
 * ['invalid_grant','expired','revoked',…] against arbitrary error prose.
 * Chrome's ROUTINE cold-start message from
 * chrome.identity.getAuthToken({interactive:false}) is
 * "OAuth2 not granted or revoked." — which contains "revoked" and was therefore
 * treated as a permanent revocation, hard-disconnecting the user and forcing a
 * manual re-login every morning.
 */
import { jest } from '@jest/globals';
import {
  classifyAuthFailure,
  isFatalFailure,
  isTransientFailure,
  FailureKind,
  detectReauthCadence,
  recordForcedReauth,
  explainAuthFailure,
  REAUTH_HISTORY_KEY,
} from '../src/utils/auth-state.js';

describe('classifyAuthFailure — the daily-relogin regression', () => {
  it('treats Chrome\'s "OAuth2 not granted or revoked." as TRANSIENT', () => {
    // This is THE bug. The word "revoked" in Chrome's prose must not be
    // mistaken for an actual revocation.
    const result = classifyAuthFailure({
      error: new Error('OAuth2 not granted or revoked.'),
    });
    expect(result.kind).toBe(FailureKind.TRANSIENT);
    expect(result.code).toBe('chrome_identity_ambiguous');
    expect(isFatalFailure({ error: new Error('OAuth2 not granted or revoked.') })).toBe(false);
  });

  it('treats "The user is not signed in" as TRANSIENT (profile not restored yet)', () => {
    expect(classifyAuthFailure({ error: new Error('The user is not signed in.') }).kind).toBe(
      FailureKind.TRANSIENT
    );
  });

  it('treats a typed invalid_grant as FATAL', () => {
    const result = classifyAuthFailure({ oauthError: 'invalid_grant' });
    expect(result.kind).toBe(FailureKind.FATAL);
    expect(result.code).toBe('invalid_grant');
  });

  it('treats admin_policy_enforced as FATAL', () => {
    expect(classifyAuthFailure({ oauthError: 'admin_policy_enforced' }).kind).toBe(
      FailureKind.FATAL
    );
  });

  it('treats temporarily_unavailable as TRANSIENT even though it is an OAuth error', () => {
    expect(classifyAuthFailure({ oauthError: 'temporarily_unavailable' }).kind).toBe(
      FailureKind.TRANSIENT
    );
  });

  it('treats an UNKNOWN oauth error code as TRANSIENT, not fatal', () => {
    // Defaulting to transient is the safe direction: a wrong "transient" costs
    // one retry, a wrong "fatal" costs the user their credentials.
    expect(classifyAuthFailure({ oauthError: 'some_new_error_google_invented' }).kind).toBe(
      FailureKind.TRANSIENT
    );
  });

  describe('401 handling', () => {
    it('is TRANSIENT on a first 401 — that is just "refresh your token"', () => {
      const result = classifyAuthFailure({ httpStatus: 401 });
      expect(result.kind).toBe(FailureKind.TRANSIENT);
      expect(result.code).toBe('unauthorized');
    });

    it('is FATAL only once a forced refresh has already been tried', () => {
      const result = classifyAuthFailure({ httpStatus: 401, afterForcedRefresh: true });
      expect(result.kind).toBe(FailureKind.FATAL);
      expect(result.code).toBe('unauthorized_after_refresh');
    });
  });

  it('treats 403 as TRANSIENT (quota/scope, not a dead grant)', () => {
    expect(classifyAuthFailure({ httpStatus: 403 }).kind).toBe(FailureKind.TRANSIENT);
  });

  it('treats 5xx as TRANSIENT', () => {
    expect(classifyAuthFailure({ httpStatus: 503 }).kind).toBe(FailureKind.TRANSIENT);
  });

  it('treats network failures as TRANSIENT', () => {
    expect(isTransientFailure({ error: new Error('Failed to fetch') })).toBe(true);
    expect(isTransientFailure({ error: new Error('net::ERR_INTERNET_DISCONNECTED') })).toBe(true);
  });

  it('treats internal cold-start reason as TRANSIENT', () => {
    expect(classifyAuthFailure({ reason: 'cold_start_no_token' }).kind).toBe(FailureKind.TRANSIENT);
  });

  it('does NOT treat the bare word "expired" in prose as fatal', () => {
    // "expired" was in the old fatal list. Token expiry is the most routine,
    // most recoverable event in OAuth — the exact opposite of fatal.
    expect(isFatalFailure({ error: new Error('Session expired, refreshing') })).toBe(false);
  });

  it('still catches invalid_grant appearing in free text', () => {
    // A machine token, not a word humans use casually — safe to trust.
    expect(isFatalFailure({ error: new Error('Server said invalid_grant') })).toBe(true);
  });

  it('returns TRANSIENT for a null/empty error', () => {
    expect(classifyAuthFailure({}).kind).toBe(FailureKind.TRANSIENT);
    expect(classifyAuthFailure().kind).toBe(FailureKind.TRANSIENT);
  });
});

describe('detectReauthCadence — Workspace session-policy detection', () => {
  const DAY = 24 * 60 * 60 * 1000;

  function mockHistory(entries) {
    const store = { [REAUTH_HISTORY_KEY]: { google: entries } };
    global.chrome.storage.local.get = jest.fn(key => {
      if (typeof key === 'string') return Promise.resolve({ [key]: store[key] });
      return Promise.resolve(store);
    });
    global.chrome.storage.local.set = jest.fn(data => {
      Object.assign(store, data);
      return Promise.resolve();
    });
    return store;
  }

  afterEach(() => jest.clearAllMocks());

  it('does not claim a pattern from fewer than 3 events', async () => {
    mockHistory([{ at: 1000 }, { at: 1000 + DAY }]);
    const result = await detectReauthCadence('google');
    expect(result.detected).toBe(false);
  });

  it('detects a regular ~24h forced re-auth cadence', async () => {
    const base = 1_700_000_000_000;
    mockHistory([{ at: base }, { at: base + DAY }, { at: base + 2 * DAY }, { at: base + 3 * DAY }]);

    const result = await detectReauthCadence('google');
    expect(result.detected).toBe(true);
    expect(result.everyHours).toBeCloseTo(24, 0);
  });

  it('tolerates real-world jitter (user opens Chrome at different times)', async () => {
    const base = 1_700_000_000_000;
    const hour = 60 * 60 * 1000;
    mockHistory([
      { at: base },
      { at: base + DAY + 2 * hour },
      { at: base + 2 * DAY + 1 * hour },
      { at: base + 3 * DAY + 3 * hour },
    ]);

    const result = await detectReauthCadence('google');
    expect(result.detected).toBe(true);
  });

  it('does NOT claim a pattern for irregular failures', async () => {
    const base = 1_700_000_000_000;
    mockHistory([
      { at: base },
      { at: base + 60_000 }, // a minute later
      { at: base + 30 * DAY }, // a month later
      { at: base + 30 * DAY + 5_000 },
    ]);

    const result = await detectReauthCadence('google');
    expect(result.detected).toBe(false);
  });

  it('records forced re-auths without losing prior entries', async () => {
    const store = mockHistory([{ at: 1, code: 'invalid_grant' }]);
    await recordForcedReauth('google', 'unauthorized_after_refresh');
    expect(store[REAUTH_HISTORY_KEY].google).toHaveLength(2);
    expect(store[REAUTH_HISTORY_KEY].google[1].code).toBe('unauthorized_after_refresh');
  });
});

describe('explainAuthFailure', () => {
  it('attributes a detected daily cadence to a Workspace policy, not a bug', () => {
    const text = explainAuthFailure('invalid_grant', { detected: true, everyHours: 24 });
    expect(text).toMatch(/session policy/i);
    expect(text).toMatch(/not a PingMeet fault/i);
    expect(text).toMatch(/about once a day/i);
  });

  it('gives an actionable sentence for a revoked grant', () => {
    expect(explainAuthFailure('invalid_grant')).toMatch(/revoked/i);
  });

  it('reassures rather than alarms for transient network trouble', () => {
    expect(explainAuthFailure('network')).toMatch(/no action needed/i);
  });
});
