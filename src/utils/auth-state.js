/**
 * Auth state machine + typed failure classification.
 *
 * Why this exists
 * ---------------
 * The old code decided whether to permanently disconnect a calendar by
 * substring-matching another process's English error prose:
 *
 *   const authPatterns = ['invalid_grant', 'expired', 'revoked', ...];
 *   return authPatterns.some(p => message.includes(p));
 *
 * Chrome's routine silent-refresh failure message is literally
 * "OAuth2 not granted or revoked." — including at cold start, before the
 * profile account has been restored. That contains "revoked", so a transient
 * condition was classified FATAL and the user was hard-disconnected. Token
 * *expiry* (routine, recoverable) and grant *revocation* (fatal) are opposites,
 * and both matched.
 *
 * This module replaces that with a three-state machine and classification
 * driven by typed signals — the OAuth `error` code from a token endpoint, an
 * HTTP status, or an explicit reason — falling back to prose only as a last
 * resort, and defaulting to TRANSIENT when unsure. Defaulting to transient is
 * the safe direction: a transient misclassification costs one retry, a fatal
 * misclassification costs the user their credentials and a manual re-login.
 */

import { logger } from './logger.js';

/**
 * Connection lifecycle states.
 *
 *   VALID         → we hold, or can silently mint, a usable access token.
 *   DEGRADED      → refresh is failing but the cause looks recoverable.
 *                   Credentials MUST be preserved. We keep retrying.
 *   NEEDS_REAUTH  → the grant itself is gone. Only a human can fix it.
 *                   This is the ONLY state allowed to surface a login prompt.
 */
export const AuthState = {
  VALID: 'valid',
  DEGRADED: 'degraded',
  NEEDS_REAUTH: 'needs_reauth',
};

/** Failure kinds returned by classifyAuthFailure. */
export const FailureKind = {
  TRANSIENT: 'transient',
  FATAL: 'fatal',
};

/**
 * OAuth 2.0 error codes (RFC 6749 §5.2 + provider extensions) that mean the
 * grant is genuinely dead and no amount of retrying will revive it.
 */
const FATAL_OAUTH_ERRORS = new Set([
  'invalid_grant', // refresh token revoked, expired, or already used
  'invalid_client', // client credentials rejected
  'unauthorized_client', // client not permitted this grant type
  'access_denied', // user or admin refused
  'consent_required', // interaction genuinely required
  'interaction_required',
  'login_required',
  'invalid_scope',
  'admin_policy_enforced', // Workspace admin blocked the app
]);

/**
 * OAuth error codes that are explicitly retryable per spec/provider docs.
 */
const TRANSIENT_OAUTH_ERRORS = new Set([
  'temporarily_unavailable',
  'server_error',
  'slow_down',
  'rate_limit_exceeded',
]);

/** Reasons we generate internally, with a known disposition. */
const INTERNAL_TRANSIENT_REASONS = new Set([
  'cold_start_no_token', // browser just restarted; session storage wiped
  'network_offline',
  'worker_terminated',
  'no_token_received', // chrome.identity returned empty without an error
  'timeout',
]);

const NETWORK_PROSE = [
  'failed to fetch',
  'networkerror',
  'network error',
  'connection failed',
  'timeout',
  'timed out',
  'net::',
  'econnrefused',
  'enotfound',
  'etimedout',
  'econnreset',
  'err_internet_disconnected',
  'err_name_not_resolved',
];

/**
 * Chrome error strings that LOOK fatal but are routinely transient.
 *
 * "OAuth2 not granted or revoked." is emitted by
 * chrome.identity.getAuthToken({interactive:false}) both when the grant is
 * really gone AND when Chrome simply has no cached token yet (cold start,
 * profile still syncing, worker woken before sign-in restore). We cannot tell
 * these apart from the string, so we treat it as transient and let the grace
 * period decide. A genuinely revoked grant will keep failing and cross the
 * grace threshold on its own.
 */
const AMBIGUOUS_CHROME_PROSE = [
  'oauth2 not granted or revoked',
  'user is not signed in',
  'user is not primary account',
  'the user is not signed in',
];

/**
 * Classify an auth failure into TRANSIENT (keep credentials, retry) or FATAL
 * (grant is gone, a human must re-authorize).
 *
 * Precedence is deliberate: typed signals beat prose, and prose only decides
 * when nothing typed is available.
 *
 * @param {Object} signal
 * @param {string} [signal.oauthError]  `error` field from a token endpoint response
 * @param {number} [signal.httpStatus]  HTTP status from the token/API call
 * @param {string} [signal.reason]      internal reason code we generated ourselves
 * @param {Error|string} [signal.error] the raw error, used only as a fallback
 * @param {boolean} [signal.afterForcedRefresh] true if a forced refresh already
 *        happened and the call STILL failed with 401 — that upgrades an
 *        otherwise-ambiguous 401 to fatal, because we've exhausted the
 *        recoverable explanation.
 * @returns {{kind: string, code: string, detail: string}}
 */
export function classifyAuthFailure(signal = {}) {
  const { oauthError, httpStatus, reason, error, afterForcedRefresh } = signal;
  const message = typeof error === 'string' ? error : error?.message || '';
  const lower = message.toLowerCase();

  // 1. Typed OAuth error code — the most trustworthy signal available.
  if (oauthError) {
    const code = String(oauthError).toLowerCase();
    if (FATAL_OAUTH_ERRORS.has(code)) {
      return { kind: FailureKind.FATAL, code, detail: message || code };
    }
    if (TRANSIENT_OAUTH_ERRORS.has(code)) {
      return { kind: FailureKind.TRANSIENT, code, detail: message || code };
    }
    // Unknown OAuth error code: unknown means retry, not destroy.
    return { kind: FailureKind.TRANSIENT, code, detail: message || code };
  }

  // 2. Internal reason codes we generated and therefore fully understand.
  if (reason) {
    const code = String(reason).toLowerCase();
    if (INTERNAL_TRANSIENT_REASONS.has(code)) {
      return { kind: FailureKind.TRANSIENT, code, detail: message || code };
    }
    if (code === 'user_disconnected' || code === 'grant_revoked') {
      return { kind: FailureKind.FATAL, code, detail: message || code };
    }
  }

  // 3. HTTP status. A bare 401 is ambiguous — it is the *normal* way a server
  //    says "refresh your token". It is only fatal once a forced refresh has
  //    already been tried and the retry still 401'd.
  if (httpStatus === 401) {
    return afterForcedRefresh
      ? { kind: FailureKind.FATAL, code: 'unauthorized_after_refresh', detail: message || '401' }
      : { kind: FailureKind.TRANSIENT, code: 'unauthorized', detail: message || '401' };
  }
  if (httpStatus === 403) {
    // 403 on Google APIs is usually quota/rate/scope, not a dead grant.
    return { kind: FailureKind.TRANSIENT, code: 'forbidden', detail: message || '403' };
  }
  if (httpStatus && httpStatus >= 500) {
    return {
      kind: FailureKind.TRANSIENT,
      code: 'server_error',
      detail: message || String(httpStatus),
    };
  }

  // 4. Prose fallbacks, narrowest first.
  if (AMBIGUOUS_CHROME_PROSE.some(p => lower.includes(p))) {
    return {
      kind: FailureKind.TRANSIENT,
      code: 'chrome_identity_ambiguous',
      detail: message,
    };
  }
  if (NETWORK_PROSE.some(p => lower.includes(p))) {
    return { kind: FailureKind.TRANSIENT, code: 'network', detail: message };
  }
  // `invalid_grant` appearing in free text is still a strong fatal signal —
  // it is a machine token, not a word a human error message uses casually.
  if (lower.includes('invalid_grant')) {
    return { kind: FailureKind.FATAL, code: 'invalid_grant', detail: message };
  }

  // 5. Unknown. Default TRANSIENT — see module header for why.
  return { kind: FailureKind.TRANSIENT, code: 'unknown', detail: message };
}

/** Convenience predicate: is this failure recoverable without the user? */
export function isTransientFailure(signal) {
  return classifyAuthFailure(signal).kind === FailureKind.TRANSIENT;
}

/** Convenience predicate: does this failure genuinely require a human? */
export function isFatalFailure(signal) {
  return classifyAuthFailure(signal).kind === FailureKind.FATAL;
}

/**
 * Parse an OAuth token-endpoint error response body into a classification
 * signal. Google and Microsoft both return {error, error_description}.
 *
 * @param {Response} response  a non-ok fetch Response (already known non-2xx)
 * @returns {Promise<{oauthError: string|undefined, httpStatus: number, error: string}>}
 */
export async function signalFromTokenResponse(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON error body — status alone will have to do.
  }
  return {
    oauthError: body?.error,
    httpStatus: response.status,
    error: body?.error_description || body?.error || `HTTP ${response.status}`,
  };
}

// ==================== Forced-reauth cadence detection ====================

/**
 * Storage key holding the history of times the user had to re-authorize.
 * Kept small (last 10) — this is a diagnostic aid, not an audit log.
 */
export const REAUTH_HISTORY_KEY = 'authReauthHistory';
const MAX_HISTORY = 10;

/**
 * Record that a provider required a genuine interactive re-authorization.
 *
 * Why: a Google Workspace admin can enforce "Google session control" that
 * invalidates offline access on a fixed cadence (commonly 24h, or on every
 * browser restart). From inside the extension that is indistinguishable from a
 * bug — the user just sees a login prompt every morning. But it has a
 * signature: the gap between forced re-auths is roughly constant. Recording
 * the timestamps lets us recognise the pattern and tell the user the truth
 * ("your workspace enforces this") instead of implying PingMeet is broken.
 *
 * @param {string} provider 'google' | 'outlook'
 * @param {string} [code] classification code that triggered it
 */
export async function recordForcedReauth(provider, code = 'unknown') {
  try {
    const data = await chrome.storage.local.get(REAUTH_HISTORY_KEY);
    const history = data[REAUTH_HISTORY_KEY] || {};
    const entries = Array.isArray(history[provider]) ? history[provider] : [];

    entries.push({ at: Date.now(), code });
    history[provider] = entries.slice(-MAX_HISTORY);

    await chrome.storage.local.set({ [REAUTH_HISTORY_KEY]: history });
    logger.debug(`Recorded forced re-auth for ${provider} (${code})`);
  } catch (error) {
    logger.warn('Could not record forced re-auth', error?.message);
  }
}

/**
 * Look for a fixed-cadence forced-reauth pattern.
 *
 * Requires at least 3 events (2 intervals) so a single coincidence can't
 * trigger it, and all intervals must be within 25% of their median for the
 * pattern to count as "regular". That tolerance is wide enough to survive the
 * user not opening Chrome at exactly the same time each day, and tight enough
 * that genuinely random failures won't qualify.
 *
 * @param {string} provider
 * @returns {Promise<{detected: boolean, everyHours: number|null, count: number}>}
 */
export async function detectReauthCadence(provider) {
  try {
    const data = await chrome.storage.local.get(REAUTH_HISTORY_KEY);
    const entries = data[REAUTH_HISTORY_KEY]?.[provider] || [];
    if (entries.length < 3) {
      return { detected: false, everyHours: null, count: entries.length };
    }

    const times = entries.map(e => e.at).sort((a, b) => a - b);
    const intervals = [];
    for (let i = 1; i < times.length; i++) {
      intervals.push(times[i] - times[i - 1]);
    }

    const sorted = [...intervals].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (!median) return { detected: false, everyHours: null, count: entries.length };

    const regular = intervals.every(iv => Math.abs(iv - median) / median <= 0.25);
    if (!regular) {
      return { detected: false, everyHours: null, count: entries.length };
    }

    return {
      detected: true,
      everyHours: Math.round((median / (60 * 60 * 1000)) * 10) / 10,
      count: entries.length,
    };
  } catch (error) {
    logger.warn('Could not analyse re-auth cadence', error?.message);
    return { detected: false, everyHours: null, count: 0 };
  }
}

/**
 * Clear the recorded history — used when the user explicitly disconnects, so a
 * deliberate logout isn't mistaken for an enforced policy.
 */
export async function clearReauthHistory(provider) {
  try {
    const data = await chrome.storage.local.get(REAUTH_HISTORY_KEY);
    const history = data[REAUTH_HISTORY_KEY] || {};
    delete history[provider];
    await chrome.storage.local.set({ [REAUTH_HISTORY_KEY]: history });
  } catch (error) {
    logger.warn('Could not clear re-auth history', error?.message);
  }
}

/**
 * Turn a classification code into a sentence a non-engineer can act on.
 * Used by the popup health card so a failure is never just a red dot.
 *
 * @param {string} code
 * @param {{everyHours: number|null, detected: boolean}} [cadence]
 * @returns {string}
 */
export function explainAuthFailure(code, cadence = null) {
  if (cadence?.detected && cadence.everyHours) {
    const h = cadence.everyHours;
    const window = h >= 20 && h <= 28 ? 'about once a day' : `every ~${h}h`;
    return (
      `Your organisation appears to require re-authorisation ${window}. ` +
      `This is a Google Workspace session policy, not a PingMeet fault — ` +
      `ask your admin about "Google session control" if you want it relaxed.`
    );
  }

  switch (code) {
    case 'invalid_grant':
    case 'grant_revoked':
      return 'Access was revoked — either by you, your admin, or a password change. Reconnect to restore it.';
    case 'admin_policy_enforced':
      return 'Your Workspace admin has blocked this app. They will need to allow it before PingMeet can sync.';
    case 'invalid_client':
    case 'unauthorized_client':
      return 'The OAuth client was rejected. If you are using custom credentials, re-check them in Advanced settings.';
    case 'access_denied':
      return 'The authorisation request was declined. Reconnect and accept the permission prompt to continue.';
    case 'invalid_scope':
      return 'The requested calendar permissions changed. Reconnect to grant the updated scopes.';
    case 'unauthorized_after_refresh':
      return 'The calendar rejected a freshly minted token. The grant is likely gone — reconnect to fix it.';
    case 'network':
    case 'network_offline':
      return 'Cannot reach the calendar service. PingMeet will keep retrying — no action needed.';
    case 'chrome_identity_ambiguous':
      return 'Chrome could not silently renew the token yet. Usually resolves on its own; retrying.';
    case 'cold_start_no_token':
      return 'Renewing your session after browser restart.';
    default:
      return 'Sync is failing for an unknown reason. PingMeet will keep retrying before asking you to reconnect.';
  }
}
