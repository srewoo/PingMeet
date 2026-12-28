/**
 * Google Calendar API Service
 * Handles OAuth authentication and calendar event fetching
 * All data stays in browser - no external servers
 * Tokens stay in this browser
 */

import { logger } from './logger.js';
import {
  AuthState,
  FailureKind,
  classifyAuthFailure,
  signalFromTokenResponse,
  recordForcedReauth,
  detectReauthCadence,
  clearReauthHistory,
  explainAuthFailure,
} from './auth-state.js';
import {
  planSync,
  recordSyncToken,
  invalidateSyncToken,
  applySyncBatch,
  readCache,
  resetAllSyncState,
} from './sync-window.js';

export class CalendarAPI {
  // Google API endpoints
  static GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
  static GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
  static GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
  static GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
  static GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

  /**
   * Scopes requested for Google. Kept in ONE place because the manifest's
   * oauth2.scopes (used by simple mode) and the launchWebAuthFlow URL (used by
   * advanced mode) previously disagreed: the manifest asked for
   * calendar.calendarlist.readonly but the advanced flow did not, so the
   * multi-calendar picker 403'd for anyone on custom credentials.
   */
  static GOOGLE_SCOPES = [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ];

  // Microsoft Graph API endpoints
  static MS_GRAPH_API = 'https://graph.microsoft.com/v1.0';
  static MS_AUTH_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
  static MS_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';

  // Pre-configured Outlook Client ID for one-click auth
  // This is a multi-tenant app registered by the developer
  // Users can connect with any Microsoft account without creating their own app
  static OUTLOOK_CLIENT_ID = '95657014-019b-42bc-b0c1-23719004637c';

  static STORAGE_KEY = 'calendarConnection';
  static CREDENTIALS_KEY = 'calendarCredentials';
  static FAILURE_TRACKING_KEY = 'calendarFailureTracking';

  // Grace period before disconnecting (48 hours in milliseconds)
  // Extended to handle longer network outages, laptop sleep, travel, etc.
  static DISCONNECT_GRACE_PERIOD = 48 * 60 * 60 * 1000;

  // Token refresh buffer - refresh 15 minutes before expiry to ensure freshness
  static TOKEN_REFRESH_BUFFER_MS = 15 * 60 * 1000;

  // Maximum retry attempts for network errors
  static MAX_RETRY_ATTEMPTS = 5;

  /**
   * How far ahead to fetch events. Must be >= the alarm horizon in the service
   * worker, otherwise a meeting can become reminder-eligible before it is ever
   * fetched. 36h covers "late tonight" and "early tomorrow" from any time of
   * day, which the old midnight-clamped window did not.
   */
  static FETCH_HORIZON_MS = 36 * 60 * 60 * 1000;

  /**
   * Small lookback so an in-progress meeting stays visible (and its duration
   * trackable) rather than disappearing the moment it starts.
   */
  static FETCH_LOOKBACK_MS = 2 * 60 * 60 * 1000;

  /**
   * How much further than the horizon a full sync reaches. The sync token only
   * covers its original window, so without this headroom the very next sync has
   * already drifted past it and incremental sync never runs.
   */
  static BASELINE_HEADROOM_MS = 12 * 60 * 60 * 1000;

  /** Page ceiling per calendar per sync, so a bad token can't loop forever. */
  static MAX_PAGES = 10;

  // ==================== Authenticated fetch ====================

  /**
   * Perform an authenticated API call with automatic refresh-and-retry.
   *
   * A 401 is the normal, expected way a server says "your access token is
   * stale, get a new one". The old code responded to it by immediately
   * hard-disconnecting the account — bypassing the retry loop and the 48-hour
   * grace period entirely, and (via the old full-replace saveConnection)
   * destroying the refresh token on the way out.
   *
   * Centralising the rule here means it cannot be forgotten at a call site:
   *
   *   401 → invalidate access token → force refresh → retry ONCE
   *       → still 401 → now, and only now, treat as fatal
   *
   * @param {string} provider 'google' | 'outlook'
   * @param {string} url
   * @param {Object} [init] fetch init; Authorization is injected/overwritten
   * @param {Object} [opts]
   * @param {boolean} [opts.allow404] resolve rather than throw on 404
   * @returns {Promise<{ok: boolean, status: number, data: any, authFailed: boolean, classification: Object|null}>}
   */
  static async authedFetch(provider, url, init = {}, opts = {}) {
    const getToken =
      provider === 'google' ? () => this.getValidToken() : () => this.getValidOutlookToken();

    const token = await getToken();
    if (!token) {
      return {
        ok: false,
        status: 0,
        data: null,
        authFailed: true,
        classification: {
          kind: FailureKind.TRANSIENT,
          code: 'no_token',
          detail: 'No token available',
        },
      };
    }

    const doFetch = async bearer =>
      fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${bearer}` },
      });

    let response;
    try {
      response = await doFetch(token);
    } catch (error) {
      // Network-layer failure — never an auth verdict.
      return {
        ok: false,
        status: 0,
        data: null,
        authFailed: false,
        classification: classifyAuthFailure({ error }),
      };
    }

    // The one retry that the old code was missing.
    if (response.status === 401) {
      logger.debug(`${provider} API returned 401 — forcing token refresh and retrying once`);
      await this.invalidateAccessToken(provider);

      const freshToken = await getToken();
      if (freshToken) {
        try {
          response = await doFetch(freshToken);
        } catch (error) {
          return {
            ok: false,
            status: 0,
            data: null,
            authFailed: false,
            classification: classifyAuthFailure({ error }),
          };
        }

        if (response.status !== 401) {
          // Refresh-and-retry worked. This is the common case and it must not
          // leave any lingering "unhealthy" marker behind.
          await this.markHealthy(provider);
        }
      }

      if (response.status === 401) {
        // A freshly minted token was still rejected — the grant really is gone.
        const classification = classifyAuthFailure({
          httpStatus: 401,
          afterForcedRefresh: true,
        });
        return { ok: false, status: 401, data: null, authFailed: true, classification };
      }
    }

    if (!response.ok) {
      if (response.status === 404 && opts.allow404) {
        return { ok: false, status: 404, data: null, authFailed: false, classification: null };
      }
      let detail = `HTTP ${response.status}`;
      try {
        const body = await response.json();
        detail = body?.error?.message || body?.error_description || detail;
      } catch {
        // non-JSON body
      }
      return {
        ok: false,
        status: response.status,
        data: null,
        authFailed: false,
        classification: classifyAuthFailure({ httpStatus: response.status, error: detail }),
      };
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      // Some endpoints (DELETE) return an empty body — that's still success.
    }

    // A successful call is proof of recovery. Without this, a provider marked
    // DEGRADED by an earlier refresh failure would stay flagged in the health
    // card indefinitely once it started working again — telling the user
    // something is wrong when nothing is. Only write when the state actually
    // needs changing, so the happy path stays free of storage churn.
    await this.clearDegradedIfSet(provider);

    return { ok: true, status: response.status, data, authFailed: false, classification: null };
  }

  /**
   * Clear a DEGRADED marker if one is set. No-op (and no write) otherwise.
   * @param {string} provider
   */
  static async clearDegradedIfSet(provider) {
    try {
      const stored = await chrome.storage.local.get(this.STORAGE_KEY);
      const conn = stored[this.STORAGE_KEY]?.[provider];
      if (conn?.authHealth === AuthState.DEGRADED || conn?.needsReauth) {
        await this.markHealthy(provider);
      }
    } catch {
      // Non-fatal — health display is cosmetic relative to the call succeeding.
    }
  }

  /**
   * Apply the outcome of a failed auth attempt to stored state, honouring the
   * grace period for transient failures. This is the single place that decides
   * whether the user gets asked to log in again.
   *
   * @param {string} provider
   * @param {{kind: string, code: string, detail: string}} classification
   * @returns {Promise<boolean>} true if the provider now needs re-auth
   */
  static async applyAuthFailure(provider, classification) {
    const label = provider === 'google' ? 'Google Calendar' : 'Outlook Calendar';
    const connections = await this.getConnections();
    const mode = connections[this.STORAGE_KEY]?.[provider]?.authMode || null;

    if (classification?.kind === FailureKind.FATAL) {
      await this.markNeedsReauth(provider, classification);
      this.notifyTokenExpired(label, mode, classification);
      return true;
    }

    // Transient: keep credentials, keep retrying, and only escalate once the
    // failures have persisted past the grace period.
    const { shouldDisconnect, failureCount } = await this.trackFailure(provider);
    if (shouldDisconnect) {
      logger.debug(`${provider} failures persisted past grace period — escalating to re-auth`);
      await this.markNeedsReauth(provider, {
        ...classification,
        code: classification?.code || 'grace_period_exceeded',
      });
      this.notifyTokenExpired(label, mode, classification);
      return true;
    }

    await this.markDegraded(provider, classification);
    logger.debug(
      `${provider} transient failure #${failureCount} (${classification?.code}) — will retry next sync`
    );
    return false;
  }

  /**
   * Resolve an access token's REAL expiry by asking Google's tokeninfo
   * endpoint, rather than assuming a fixed one hour.
   *
   * chrome.identity.getAuthToken does not report a lifetime, so the old code
   * stored `Date.now() + 3600_000`. That expiry was fiction: whenever Chrome's
   * token was invalidated early — Workspace session-control policy, a password
   * change, profile re-sync — the stored record still claimed ~an hour of
   * validity, the proactive refresh never ran, and the next API call 401'd.
   *
   * On failure we return a deliberately SHORT window (10 min) so the next call
   * re-verifies quickly. Guessing short is safe (a wasted refresh); guessing
   * long is what caused the outage.
   *
   * @param {string} token
   * @returns {Promise<number>} epoch ms at which the token expires
   */
  static async resolveTokenExpiry(token) {
    const SHORT_FALLBACK_MS = 10 * 60 * 1000;
    try {
      const response = await fetch(
        `${this.GOOGLE_TOKENINFO_URL}?access_token=${encodeURIComponent(token)}`
      );
      if (!response.ok) {
        logger.debug(`tokeninfo returned ${response.status}; using short fallback expiry`);
        return Date.now() + SHORT_FALLBACK_MS;
      }
      const info = await response.json();
      const seconds = parseInt(info.expires_in, 10);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        return Date.now() + SHORT_FALLBACK_MS;
      }
      return Date.now() + seconds * 1000;
    } catch (error) {
      logger.debug('tokeninfo check failed; using short fallback expiry', error?.message);
      return Date.now() + SHORT_FALLBACK_MS;
    }
  }

  // ==================== Network Error Detection ====================

  /**
   * Check if an error is a network/connectivity error (should retry later, not disconnect)
   * @param {Error} error - The error to check
   * @returns {boolean} True if this is a network error
   */
  static isNetworkError(error) {
    if (!error) return false;
    const message = error.message?.toLowerCase() || '';
    const networkPatterns = [
      'connection failed',
      'network',
      'fetch',
      'timeout',
      'net::',
      '-106', // Chrome ERR_INTERNET_DISCONNECTED
      '-105', // Chrome ERR_NAME_NOT_RESOLVED
      '-102', // Chrome ERR_CONNECTION_REFUSED
      '-101', // Chrome ERR_CONNECTION_RESET
      '-100', // Chrome ERR_CONNECTION_CLOSED
      '-7', // Chrome ERR_TIMED_OUT
      'failed to fetch',
      'networkerror',
      'econnrefused',
      'enotfound',
      'etimedout',
      'econnreset',
    ];
    return networkPatterns.some(pattern => message.includes(pattern));
  }

  /**
   * Check if an error genuinely requires human re-authorisation.
   *
   * Delegates to the typed classifier in auth-state.js. The previous
   * implementation substring-matched ['invalid_grant','expired','revoked',…]
   * against arbitrary error prose, which meant Chrome's routine
   * "OAuth2 not granted or revoked." cold-start message was treated as a
   * permanent revocation and hard-disconnected the user. See auth-state.js.
   *
   * @param {Error|string} error - The error to check
   * @returns {boolean} True only if the grant is genuinely dead
   */
  static isAuthError(error) {
    if (!error) return false;
    return classifyAuthFailure({ error }).kind === FailureKind.FATAL;
  }

  /**
   * Track a token refresh failure for a provider
   * @param {string} provider - 'google' or 'outlook'
   * @returns {Promise<{shouldDisconnect: boolean, firstFailure: number, failureCount: number}>}
   */
  static async trackFailure(provider) {
    const data = await chrome.storage.local.get(this.FAILURE_TRACKING_KEY);
    const tracking = data[this.FAILURE_TRACKING_KEY] || {};
    const providerTracking = tracking[provider] || { firstFailure: null, failureCount: 0 };

    const now = Date.now();

    if (!providerTracking.firstFailure) {
      providerTracking.firstFailure = now;
    }
    providerTracking.failureCount++;
    providerTracking.lastFailure = now;

    tracking[provider] = providerTracking;
    await chrome.storage.local.set({ [this.FAILURE_TRACKING_KEY]: tracking });

    // Should disconnect only if failures have persisted for more than the grace period
    const shouldDisconnect = now - providerTracking.firstFailure > this.DISCONNECT_GRACE_PERIOD;

    logger.debug(
      `${provider} failure tracked - count: ${providerTracking.failureCount}, ` +
        `first failure: ${new Date(providerTracking.firstFailure).toISOString()}, ` +
        `should disconnect: ${shouldDisconnect}`
    );

    return {
      shouldDisconnect,
      firstFailure: providerTracking.firstFailure,
      failureCount: providerTracking.failureCount,
    };
  }

  /**
   * Clear failure tracking for a provider (call on successful refresh)
   * @param {string} provider - 'google' or 'outlook'
   */
  static async clearFailureTracking(provider) {
    const data = await chrome.storage.local.get(this.FAILURE_TRACKING_KEY);
    const tracking = data[this.FAILURE_TRACKING_KEY] || {};

    if (tracking[provider]) {
      logger.debug(`Clearing ${provider} failure tracking after successful refresh`);
      delete tracking[provider];
      await chrome.storage.local.set({ [this.FAILURE_TRACKING_KEY]: tracking });
    }
  }

  // ==================== PKCE Helper Functions ====================

  /**
   * Generate a cryptographically random code verifier for PKCE
   * @returns {string} Base64URL-encoded random string
   */
  static generateCodeVerifier() {
    const array = new Uint8Array(32);
    crypto.getRandomValues(array);
    return this.base64UrlEncode(array);
  }

  /**
   * Generate code challenge from verifier using SHA-256
   * @param {string} verifier - The code verifier
   * @returns {Promise<string>} Base64URL-encoded SHA-256 hash
   */
  static async generateCodeChallenge(verifier) {
    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return this.base64UrlEncode(new Uint8Array(hash));
  }

  /**
   * Base64URL encode (URL-safe base64 without padding)
   * @param {Uint8Array} buffer
   * @returns {string}
   */
  static base64UrlEncode(buffer) {
    let binary = '';
    for (let i = 0; i < buffer.length; i++) {
      binary += String.fromCharCode(buffer[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  }

  /**
   * Notify user that calendar token has expired
   * @param {string} calendarName - Name of the calendar (Google/Outlook)
   * @param {string} mode - Authentication mode ('simple' or 'advanced')
   */
  static notifyTokenExpired(calendarName, mode = null, classification = null) {
    try {
      // Say WHY, not just "expired". A user who is told "your organisation
      // requires re-authorisation about once a day" stops filing this as a bug
      // and knows who to ask; a user who is told "expired" does not.
      let message = classification?.code
        ? explainAuthFailure(classification.code)
        : `${calendarName} connection expired. Click "Reconnect" below to keep getting meeting reminders.`;

      if (mode === 'simple' && !classification?.code) {
        message =
          `${calendarName} (One-Click Mode) connection expired. This can happen after extended periods. ` +
          `Click "Reconnect" below to restore it.`;
      }

      // Encode the provider + mode into the notification ID so the
      // onButtonClicked handler in the service worker can re-auth the right
      // account in one click — no trip to Settings required.
      const provider = /google/i.test(calendarName) ? 'google' : 'outlook';
      const notificationId = `pingmeet_reauth_${provider}_${mode || 'unknown'}_${Date.now()}`;

      chrome.notifications.create(notificationId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('assets/icons/icon-128.png'),
        title: 'PingMeet: Calendar Disconnected',
        message: message,
        priority: 2,
        requireInteraction: true,
        buttons: [{ title: 'Reconnect' }],
      });
      logger.debug(`${calendarName} token expired notification sent (mode: ${mode || 'unknown'})`);
    } catch (error) {
      logger.error('Error showing token expired notification', error);
    }
  }

  /**
   * Re-authenticate a provider after its connection expired. Used by the
   * one-click "Reconnect" notification button. Picks the right flow based on
   * the auth mode the connection was originally created with.
   * @param {string} provider - 'google' or 'outlook'
   * @param {string} mode - 'simple' or 'advanced'/'unknown'
   * @returns {Promise<{success: boolean, error?: string}>}
   */
  static async reconnect(provider, mode) {
    try {
      // An unknown mode means we lost track of how the user connected (older
      // record, or a wipe by the old destructive failure path). Simple mode is
      // the one-click path that needs no stored credentials, so it's the right
      // default — falling through to advanced would demand a client ID the
      // user may never have had.
      const effectiveMode = mode === 'advanced' ? 'advanced' : 'simple';

      if (provider === 'google') {
        if (effectiveMode === 'simple') return await this.connectGoogleSimple();
        // Advanced mode reuses stored client id/secret (connectGoogle reads
        // them from storage when not passed explicitly).
        return await this.connectGoogle();
      }
      if (provider === 'outlook') {
        if (effectiveMode === 'simple') return await this.connectOutlookSimple();
        return await this.connectOutlook();
      }
      return { success: false, error: `Unknown provider: ${provider}` };
    } catch (error) {
      logger.error('Reconnect failed', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get the redirect URI for OAuth
   */
  static getRedirectUri() {
    return `https://${chrome.runtime.id}.chromiumapp.org/`;
  }

  /**
   * Save user's OAuth credentials
   */
  static async saveCredentials(provider, credentials) {
    const current = await chrome.storage.local.get(this.CREDENTIALS_KEY);
    const allCredentials = current[this.CREDENTIALS_KEY] || {};
    allCredentials[provider] = credentials;
    await chrome.storage.local.set({ [this.CREDENTIALS_KEY]: allCredentials });
  }

  /**
   * Get user's OAuth credentials
   */
  static async getCredentials(provider) {
    const data = await chrome.storage.local.get(this.CREDENTIALS_KEY);
    return data[this.CREDENTIALS_KEY]?.[provider] || null;
  }

  /**
   * Check if user has provided credentials
   */
  static async hasCredentials(provider) {
    const credentials = await this.getCredentials(provider);
    return !!credentials?.clientId;
  }

  /**
   * Check if user is connected to Google Calendar
   */
  static async isConnected() {
    const connection = await this.getConnections();
    return connection[this.STORAGE_KEY]?.google?.connected || false;
  }

  /**
   * Get connection status for all providers
   */
  static async getConnectionStatus() {
    const connection = await this.getConnections();
    return {
      google: connection[this.STORAGE_KEY]?.google?.connected || false,
      outlook: connection[this.STORAGE_KEY]?.outlook?.connected || false,
    };
  }

  /**
   * Connect to Google Calendar using user-provided Client ID and Secret
   * Uses PKCE flow for secure authorization with refresh tokens
   * @param {string} clientId - Google OAuth Client ID
   * @param {string} clientSecret - Google OAuth Client Secret (required for Web Application type)
   */
  static async connectGoogle(clientId, clientSecret) {
    try {
      if (!clientId) {
        // Check if we have stored credentials
        const credentials = await this.getCredentials('google');
        clientId = credentials?.clientId;
        clientSecret = clientSecret || credentials?.clientSecret;
      }

      if (!clientId) {
        return { success: false, error: 'Please enter your Google OAuth Client ID' };
      }

      // Client secret is now OPTIONAL.
      //
      // A "secret" shipped inside a Chrome extension is not a secret — anyone
      // can unzip the CRX and read it. Requiring one was both an OAuth
      // anti-pattern and a Web Store review risk. PKCE (already implemented
      // below) is the correct mechanism for a public client and needs no
      // secret. We still accept one for users whose Google Cloud project was
      // created as a "Web application" client, which mandates it server-side.
      await this.saveCredentials('google', { clientId, clientSecret: clientSecret || null });

      const redirectUri = this.getRedirectUri();
      // Single source of truth — previously this list omitted
      // calendar.calendarlist.readonly that the manifest requested, so the
      // multi-calendar picker 403'd for advanced-mode users.
      const scopes = this.GOOGLE_SCOPES.join(' ');

      // Generate PKCE code verifier and challenge
      const codeVerifier = this.generateCodeVerifier();
      const codeChallenge = await this.generateCodeChallenge(codeVerifier);

      // Build OAuth URL with PKCE (authorization code flow)
      const authParams = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code', // Authorization code, not token
        scope: scopes,
        access_type: 'offline', // Request refresh token
        prompt: 'consent',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });

      const authUrl = `${this.GOOGLE_AUTH_URL}?${authParams.toString()}`;

      // Launch OAuth flow
      const responseUrl = await new Promise((resolve, reject) => {
        chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, response => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (!response) {
            reject(new Error('No response from OAuth flow'));
          } else {
            resolve(response);
          }
        });
      });

      // Extract authorization code from response URL
      const url = new URL(responseUrl);
      const authCode = url.searchParams.get('code');

      if (!authCode) {
        return { success: false, error: 'No authorization code received' };
      }

      // Exchange authorization code for tokens. PKCE's code_verifier is the
      // proof of possession; client_secret is only included when the user's
      // OAuth client type demands it.
      const tokenParams = {
        client_id: clientId,
        code: authCode,
        code_verifier: codeVerifier, // PKCE proof
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      };
      if (clientSecret) {
        tokenParams.client_secret = clientSecret;
      }

      const tokenResponse = await fetch(this.GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(tokenParams),
      });

      if (!tokenResponse.ok) {
        const error = await tokenResponse.json();
        return { success: false, error: error.error_description || 'Token exchange failed' };
      }

      const tokens = await tokenResponse.json();
      const { access_token, refresh_token, expires_in } = tokens;

      if (!access_token) {
        return { success: false, error: 'No access token received' };
      }

      // Calculate expiry time
      const expiresAt = Date.now() + parseInt(expires_in) * 1000;

      // Verify token by fetching user info
      const userInfo = await this.fetchGoogleUserInfo(access_token);

      // Store connection status with tokens (including refresh token!)
      await this.saveConnection('google', {
        connected: true,
        email: userInfo.email,
        accessToken: access_token,
        refreshToken: refresh_token, // Save refresh token for auto-refresh
        expiresAt: expiresAt,
        authMode: 'advanced',
        connectedAt: new Date().toISOString(),
      });
      await this.markHealthy('google');
      // A successful interactive connect resets the failure history — the next
      // forced re-auth (if any) starts a fresh cadence measurement.
      await this.clearFailureTracking('google');

      logger.debug('Connected to Google Calendar with refresh token', userInfo.email);
      return { success: true, email: userInfo.email };
    } catch (error) {
      logger.error('Google Calendar connection failed', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Connect to Google Calendar using chrome.identity (simplified, no credentials needed)
   * This uses the extension's built-in OAuth credentials from manifest.json
   * Tokens are automatically managed by Chrome
   */
  static async connectGoogleSimple() {
    try {
      // Use chrome.identity.getAuthToken for simplified auth
      const token = await new Promise((resolve, reject) => {
        chrome.identity.getAuthToken({ interactive: true }, token => {
          if (chrome.runtime.lastError) {
            logger.error('chrome.identity.getAuthToken error:', chrome.runtime.lastError.message);
            reject(new Error(chrome.runtime.lastError.message));
          } else if (!token) {
            logger.error('No token received from chrome.identity');
            reject(new Error('No token received'));
          } else {
            // Token received — never log token material (length/prefix leak risk)
            resolve(token);
          }
        });
      });

      logger.debug('Attempting to fetch user info with token');
      // Verify token by fetching user info
      const userInfo = await this.fetchGoogleUserInfo(token);

      // Store connection status (no refresh token needed - Chrome manages it).
      // Expiry comes from tokeninfo, not a hardcoded hour — see
      // resolveTokenExpiry for why the guess was harmful.
      await this.saveConnection('google', {
        connected: true,
        email: userInfo.email,
        accessToken: token,
        authMode: 'simple', // Mark as simple auth mode
        expiresAt: await this.resolveTokenExpiry(token),
        connectedAt: new Date().toISOString(),
      });
      await this.markHealthy('google');

      logger.debug('Connected to Google Calendar (Simple Mode)', userInfo.email);
      return { success: true, email: userInfo.email };
    } catch (error) {
      logger.error('Google Calendar simple connection failed', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Refresh Google access token using refresh token with retry logic
   * @param {string} refreshToken - The refresh token
   * @param {string} clientId - The client ID
   * @param {string} clientSecret - The client secret (required for web app OAuth)
   * @param {number} retries - Number of retries (default MAX_RETRY_ATTEMPTS)
   * @returns {Promise<Object>} New tokens
   */
  static async refreshGoogleToken(
    refreshToken,
    clientId,
    clientSecret,
    retries = CalendarAPI.MAX_RETRY_ATTEMPTS
  ) {
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        logger.debug(`Google token refresh attempt ${attempt}/${retries}`);

        const params = {
          client_id: clientId,
          refresh_token: refreshToken,
          grant_type: 'refresh_token',
        };

        // Include client_secret if provided (required for Web Application OAuth clients)
        if (clientSecret) {
          params.client_secret = clientSecret;
        }

        const response = await fetch(this.GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(params),
        });

        if (!response.ok) {
          // Attach the TYPED OAuth error code to the thrown error so callers
          // classify on `invalid_grant` (machine-readable, authoritative)
          // rather than substring-matching error_description prose.
          const signal = await signalFromTokenResponse(response);
          const err = new Error(signal.error || `Token refresh failed: ${response.status}`);
          err.oauthError = signal.oauthError;
          err.httpStatus = signal.httpStatus;
          throw err;
        }

        return response.json();
      } catch (error) {
        lastError = error;
        logger.warn(`Google token refresh attempt ${attempt} failed:`, error.message);

        // Don't retry when the grant itself is dead — retrying an
        // invalid_grant just burns requests. Classification is typed now, so a
        // 500 or a network blip no longer aborts the retry loop.
        const classification = classifyAuthFailure({
          oauthError: error?.oauthError,
          httpStatus: error?.httpStatus,
          error,
        });
        if (classification.kind === FailureKind.FATAL) {
          throw error;
        }

        // Wait before retry (exponential backoff)
        if (attempt < retries) {
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 500));
        }
      }
    }

    throw lastError;
  }

  /**
   * Disconnect from Google Calendar
   */
  static async disconnectGoogle() {
    try {
      const connection = await this.getConnections();
      const googleConnection = connection[this.STORAGE_KEY]?.google;
      const token = googleConnection?.accessToken;
      const isSimpleMode = googleConnection?.authMode === 'simple';

      if (isSimpleMode) {
        // Simple mode holds a token minted from Chrome's own profile-wide grant.
        //
        // The old code hit accounts.google.com/o/oauth2/revoke, which revokes
        // the grant for the WHOLE Chrome profile — while leaving Chrome's local
        // token cache populated with a now-dead token. Reconnecting then
        // behaved erratically because Chrome kept handing back the stale entry.
        //
        // The correct teardown for chrome.identity is to evict Chrome's cache.
        if (token) {
          await new Promise(resolve => {
            chrome.identity.removeCachedAuthToken({ token }, () => resolve());
          });
        }
        if (chrome.identity.clearAllCachedAuthTokens) {
          await new Promise(resolve => {
            try {
              chrome.identity.clearAllCachedAuthTokens(() => resolve());
            } catch {
              resolve();
            }
          });
        }
      } else if (token) {
        // Advanced mode owns its own grant, so revoking it is correct here.
        try {
          await fetch(`${this.GOOGLE_REVOKE_URL}?token=${encodeURIComponent(token)}`, {
            method: 'POST',
          });
        } catch {
          // Revocation is best-effort; local teardown below still happens.
        }
      }

      // Deliberate user action — this is the one place allowed to destroy
      // stored credentials.
      await this.clearConnection('google');

      logger.debug('Disconnected from Google Calendar');
      return { success: true };
    } catch (error) {
      logger.error('Error disconnecting', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Connect to Outlook Calendar using Microsoft Graph API
   * Uses PKCE flow for secure authorization with refresh tokens
   */
  static async connectOutlook(clientId) {
    try {
      if (!clientId) {
        const credentials = await this.getCredentials('outlook');
        clientId = credentials?.clientId;
      }

      if (!clientId) {
        return { success: false, error: 'Please enter your Microsoft Application ID' };
      }

      // Save the client ID
      await this.saveCredentials('outlook', { clientId });

      const redirectUri = this.getRedirectUri();
      const scopes = [
        'openid',
        'profile',
        'email',
        'offline_access', // Required for refresh tokens
        'Calendars.ReadWrite',
      ].join(' ');

      // Generate PKCE code verifier and challenge
      const codeVerifier = this.generateCodeVerifier();
      const codeChallenge = await this.generateCodeChallenge(codeVerifier);

      // Build OAuth URL with PKCE (authorization code flow)
      const authParams = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code', // Authorization code, not token
        scope: scopes,
        response_mode: 'query',
        prompt: 'consent',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });

      const authUrl = `${this.MS_AUTH_URL}?${authParams.toString()}`;

      // Launch OAuth flow
      const responseUrl = await new Promise((resolve, reject) => {
        chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, response => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (!response) {
            reject(new Error('No response from OAuth flow'));
          } else {
            resolve(response);
          }
        });
      });

      // Extract authorization code from response URL
      const url = new URL(responseUrl);
      const authCode = url.searchParams.get('code');

      if (!authCode) {
        const error = url.searchParams.get('error_description') || 'No authorization code received';
        return { success: false, error };
      }

      // Exchange authorization code for tokens (with PKCE - no client_secret needed)
      const tokenResponse = await fetch(this.MS_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          code: authCode,
          code_verifier: codeVerifier, // PKCE proof
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
          scope: scopes,
        }),
      });

      if (!tokenResponse.ok) {
        const error = await tokenResponse.json();
        return { success: false, error: error.error_description || 'Token exchange failed' };
      }

      const tokens = await tokenResponse.json();
      const { access_token, refresh_token, expires_in } = tokens;

      if (!access_token) {
        return { success: false, error: 'No access token received' };
      }

      // Calculate expiry time
      const expiresAt = Date.now() + parseInt(expires_in) * 1000;

      // Try to fetch user info (optional - may fail if User.Read permission not granted)
      let userEmail = 'Connected';
      try {
        const userInfo = await this.fetchOutlookUserInfo(access_token);
        userEmail = userInfo.mail || userInfo.userPrincipalName || 'Connected';
      } catch (error) {
        logger.warn('Could not fetch user info, but connection successful', error);
      }

      // Store connection status with tokens (including refresh token!)
      await this.saveConnection('outlook', {
        connected: true,
        email: userEmail,
        accessToken: access_token,
        refreshToken: refresh_token, // Save refresh token for auto-refresh
        expiresAt: expiresAt,
        authMode: 'advanced',
        connectedAt: new Date().toISOString(),
      });

      logger.debug('Connected to Outlook Calendar with refresh token', userEmail);
      return { success: true, email: userEmail };
    } catch (error) {
      logger.error('Outlook Calendar connection failed', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Connect to Outlook Calendar using pre-configured client ID (one-click)
   * No user setup required - uses developer's multi-tenant Azure AD app
   */
  static async connectOutlookSimple() {
    try {
      // Check if we have a pre-configured client ID
      if (!this.OUTLOOK_CLIENT_ID || this.OUTLOOK_CLIENT_ID === 'YOUR_OUTLOOK_CLIENT_ID_HERE') {
        return {
          success: false,
          error: 'One-click Outlook not configured. Please use Advanced mode.',
          needsAdvanced: true,
        };
      }

      const clientId = this.OUTLOOK_CLIENT_ID;
      const redirectUri = this.getRedirectUri();
      const scopes = [
        'openid',
        'profile',
        'email',
        'offline_access',
        'User.Read',
        'Calendars.ReadWrite',
      ].join(' ');

      // Generate PKCE code verifier and challenge
      const codeVerifier = this.generateCodeVerifier();
      const codeChallenge = await this.generateCodeChallenge(codeVerifier);

      // Build OAuth URL with PKCE
      const authParams = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: scopes,
        response_mode: 'query',
        prompt: 'select_account', // Let user choose account
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });

      const authUrl = `${this.MS_AUTH_URL}?${authParams.toString()}`;

      // Launch OAuth flow
      const responseUrl = await new Promise((resolve, reject) => {
        chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, response => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (!response) {
            reject(new Error('No response from OAuth flow'));
          } else {
            resolve(response);
          }
        });
      });

      // Extract authorization code from response URL
      const url = new URL(responseUrl);
      const authCode = url.searchParams.get('code');

      if (!authCode) {
        const error = url.searchParams.get('error_description') || 'No authorization code received';
        return { success: false, error };
      }

      // Exchange authorization code for tokens (with PKCE - no client_secret needed)
      const tokenResponse = await fetch(this.MS_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          code: authCode,
          code_verifier: codeVerifier,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
          scope: scopes,
        }),
      });

      if (!tokenResponse.ok) {
        const error = await tokenResponse.json();
        return { success: false, error: error.error_description || 'Token exchange failed' };
      }

      const tokens = await tokenResponse.json();
      const { access_token, refresh_token, expires_in } = tokens;

      if (!access_token) {
        return { success: false, error: 'No access token received' };
      }

      // Calculate expiry time
      const expiresAt = Date.now() + parseInt(expires_in) * 1000;

      // Fetch user info
      let userEmail = 'Connected';
      try {
        const userInfo = await this.fetchOutlookUserInfo(access_token);
        userEmail = userInfo.mail || userInfo.userPrincipalName || 'Connected';
      } catch (error) {
        logger.warn('Could not fetch user info, but connection successful', error);
      }

      // Store connection status with tokens
      await this.saveConnection('outlook', {
        connected: true,
        email: userEmail,
        accessToken: access_token,
        refreshToken: refresh_token,
        expiresAt: expiresAt,
        authMode: 'simple', // Mark as simple auth mode
        connectedAt: new Date().toISOString(),
      });

      // Save the client ID used (for token refresh)
      await this.saveCredentials('outlook', { clientId });

      logger.debug('Connected to Outlook Calendar (Simple Mode)', userEmail);
      return { success: true, email: userEmail };
    } catch (error) {
      logger.error('Outlook Calendar simple connection failed', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Refresh Outlook access token using refresh token with retry logic
   * @param {string} refreshToken - The refresh token
   * @param {string} clientId - The client ID
   * @param {number} retries - Number of retries (default MAX_RETRY_ATTEMPTS)
   * @returns {Promise<Object>} New tokens
   */
  static async refreshOutlookToken(
    refreshToken,
    clientId,
    retries = CalendarAPI.MAX_RETRY_ATTEMPTS
  ) {
    const scopes = [
      'openid',
      'profile',
      'email',
      'offline_access',
      'User.Read',
      'Calendars.ReadWrite',
    ].join(' ');

    let lastError;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        logger.debug(`Outlook token refresh attempt ${attempt}/${retries}`);

        const response = await fetch(this.MS_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
            scope: scopes,
          }),
        });

        if (!response.ok) {
          // Surface the typed OAuth error code (Microsoft returns the same
          // {error, error_description} shape) so classification doesn't depend
          // on parsing prose.
          const signal = await signalFromTokenResponse(response);
          const err = new Error(signal.error || `Token refresh failed: ${response.status}`);
          err.oauthError = signal.oauthError;
          err.httpStatus = signal.httpStatus;
          throw err;
        }

        return response.json();
      } catch (error) {
        lastError = error;
        logger.warn(`Outlook token refresh attempt ${attempt} failed:`, error.message);

        // Stop retrying only when the grant is genuinely dead.
        const classification = classifyAuthFailure({
          oauthError: error?.oauthError,
          httpStatus: error?.httpStatus,
          error,
        });
        if (classification.kind === FailureKind.FATAL) {
          throw error;
        }

        // Wait before retry (exponential backoff)
        if (attempt < retries) {
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 500));
        }
      }
    }

    throw lastError;
  }

  /**
   * Disconnect from Outlook Calendar
   */
  static async disconnectOutlook() {
    try {
      // Deliberate user action — the only path allowed to destroy credentials.
      await this.clearConnection('outlook');

      logger.debug('Disconnected from Outlook Calendar');
      return { success: true };
    } catch (error) {
      logger.error('Error disconnecting from Outlook', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Fetch user info from Microsoft Graph
   */
  static async fetchOutlookUserInfo(token) {
    const response = await fetch(`${this.MS_GRAPH_API}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!response.ok) {
      throw new Error('Failed to fetch user info');
    }

    return response.json();
  }

  /**
   * Get valid Outlook access token (auto-refresh if expired using refresh token)
   */
  static async getValidOutlookToken() {
    const connection = await this.getConnections();
    const outlookConnection = connection[this.STORAGE_KEY]?.outlook;

    // Only bail if not connected. As with Google, the access token lives in
    // chrome.storage.session and is wiped on browser restart, so a missing
    // token is the normal cold-start case — recover it via the refresh token.
    if (!outlookConnection?.connected) {
      return null;
    }

    const tokenMissing = !outlookConnection.accessToken;
    const tokenStale =
      outlookConnection.expiresAt &&
      Date.now() > outlookConnection.expiresAt - this.TOKEN_REFRESH_BUFFER_MS;

    if (tokenMissing || tokenStale) {
      logger.debug(
        `Outlook token needs refresh (missing=${tokenMissing}, stale=${!!tokenStale}), attempting auto-refresh...`
      );

      // Try to refresh using refresh token
      if (outlookConnection.refreshToken) {
        try {
          // Get client ID from credentials, or fall back to OUTLOOK_CLIENT_ID for simple mode
          const credentials = await this.getCredentials('outlook');
          const clientId =
            credentials?.clientId ||
            (outlookConnection.authMode === 'simple' ? this.OUTLOOK_CLIENT_ID : null);

          if (!clientId) {
            throw new Error('No client ID found for Outlook token refresh');
          }

          const tokens = await this.refreshOutlookToken(outlookConnection.refreshToken, clientId);

          // Calculate new expiry time
          const expiresAt = Date.now() + parseInt(tokens.expires_in) * 1000;

          // Merge, don't replace — see saveConnection's comment. The old
          // spread-the-whole-record pattern is unnecessary now and was what
          // made a `{connected:false}` patch destroy the refresh token.
          await this.saveConnection('outlook', {
            accessToken: tokens.access_token,
            // Keep existing refresh token if new one not provided
            refreshToken: tokens.refresh_token || outlookConnection.refreshToken,
            expiresAt: expiresAt,
          });
          await this.markHealthy('outlook');

          logger.debug('Outlook token refreshed successfully');
          return tokens.access_token;
        } catch (error) {
          const classification = classifyAuthFailure({
            oauthError: error?.oauthError,
            httpStatus: error?.httpStatus,
            error,
          });
          logger.error(`Outlook token refresh failed (${classification.code})`, error);
          await this.applyAuthFailure('outlook', classification);
          return null;
        }
      } else {
        // No refresh token available — legacy connection with nothing to
        // recover from. This genuinely needs a human.
        logger.debug('No Outlook refresh token, need re-authentication');
        const classification = {
          kind: FailureKind.FATAL,
          code: 'no_credentials',
          detail: 'no_refresh_token',
        };
        await this.markNeedsReauth('outlook', classification);
        this.notifyTokenExpired('Outlook Calendar', outlookConnection.authMode, classification);
        return null;
      }
    }

    return outlookConnection.accessToken;
  }

  /**
   * Fetch calendar events from Outlook/Microsoft Graph API
   */
  static async fetchOutlookEvents() {
    try {
      const status = await this.getConnectionStatus();
      if (!status.outlook) {
        return { success: false, error: 'Not authenticated', events: [] };
      }

      // Rolling horizon, matching the Google path — the old midnight-clamped
      // window meant an early-morning meeting had no reminder the night before.
      const now = new Date();
      const params = new URLSearchParams({
        startDateTime: new Date(now.getTime() - this.FETCH_LOOKBACK_MS).toISOString(),
        endDateTime: new Date(now.getTime() + this.FETCH_HORIZON_MS).toISOString(),
        $orderby: 'start/dateTime',
        $top: '250',
      });

      const result = await this.authedFetch(
        'outlook',
        `${this.MS_GRAPH_API}/me/calendarView?${params}`,
        // Graph returns times in the requested zone; ask for UTC so the
        // "+Z" suffix logic in parseOutlookEvents is always correct.
        { headers: { Prefer: 'outlook.timezone="UTC"' } }
      );

      if (!result.ok) {
        // 401 has already been refreshed-and-retried inside authedFetch. Only
        // a failure that survived that is worth acting on, and even then
        // applyAuthFailure decides whether to bother the user.
        if (result.authFailed) {
          const needsReauth = await this.applyAuthFailure('outlook', result.classification);
          return {
            success: false,
            error: needsReauth
              ? 'Reconnect required. Open Settings to restore Outlook Calendar.'
              : 'Temporary sync problem — retrying automatically.',
            events: [],
          };
        }
        logger.error('Outlook API error', result.classification?.detail);
        return {
          success: false,
          error: result.classification?.detail || `API error: ${result.status}`,
          events: [],
        };
      }

      const events = this.parseOutlookEvents(result.data?.value || []);
      logger.debug(`Fetched ${events.length} events from Outlook Calendar API`);
      return { success: true, events };
    } catch (error) {
      logger.error('Error fetching Outlook events', error);
      return { success: false, error: error.message, events: [] };
    }
  }

  /**
   * Parse Outlook/Microsoft Graph events into PingMeet format
   */
  static parseOutlookEvents(items) {
    return (
      items
        .filter(item => item.start?.dateTime) // Only timed events
        .filter(item => !item.isCancelled) // Skip cancelled meetings — they're not real
        // Parity with the Google path: honour the user's OWN response.
        // Graph exposes it on the event as `responseStatus`, not on the
        // attendee list (Outlook attendees never carried a `self` flag here, so
        // the Google-style declined filter could never have matched). Alarming
        // for a meeting you declined trains people to ignore the extension.
        .filter(item => {
          const mine = this.mapOutlookResponseStatus(item.responseStatus?.response);
          return mine !== 'declined';
        })
        // Outlook's equivalents of Google's outOfOffice / focusTime.
        .filter(item => {
          const showAs = String(item.showAs || '').toLowerCase();
          return showAs !== 'oof' && showAs !== 'workingelsewhere';
        })
        .map(item => ({
          id: `outlook_${item.id}`,
          title: item.subject || 'Untitled Meeting',
          startTime: item.start.dateTime + (item.start.timeZone === 'UTC' ? 'Z' : ''),
          endTime: item.end?.dateTime
            ? item.end.dateTime + (item.end.timeZone === 'UTC' ? 'Z' : '')
            : null,
          location: item.location?.displayName || '',
          description: item.bodyPreview || '',
          meetingLink: this.extractOutlookMeetingLink(item),
          organizer: item.organizer?.emailAddress
            ? {
                name: item.organizer.emailAddress.name,
                email: item.organizer.emailAddress.address,
              }
            : null,
          attendees: (item.attendees || []).map(a => ({
            name: a.emailAddress?.name || a.emailAddress?.address?.split('@')[0],
            email: a.emailAddress?.address,
            responseStatus: this.mapOutlookResponseStatus(a.status?.response),
            // Graph doesn't flag the current user in the attendee array, but
            // downstream code (smart lead time, VIP checks) needs to know which
            // entry is "me". Match against the stored account email instead of
            // hardcoding false for everyone.
            self: false,
          })),
          // The user's own response, hoisted so downstream consumers don't have
          // to know about Graph's shape.
          myResponseStatus: this.mapOutlookResponseStatus(item.responseStatus?.response),
          isOrganizer: !!item.isOrganizer,
          htmlLink: item.webLink,
          source: 'outlook-api',
        }))
    );
  }

  /**
   * Extract meeting link from Outlook event
   */
  static extractOutlookMeetingLink(item) {
    // Priority 1: Online meeting URL
    if (item.onlineMeetingUrl) return item.onlineMeetingUrl;

    // Priority 2: Online meeting join URL
    if (item.onlineMeeting?.joinUrl) return item.onlineMeeting.joinUrl;

    // Priority 3: Look in location and body for meeting links
    const location = item.location?.displayName || '';
    const body = item.bodyPreview || '';
    const combined = location + ' ' + body;

    const linkPatterns = [
      /https:\/\/teams\.microsoft\.com\/l\/meetup-join\/[^\s"<]+/i,
      /https:\/\/meet\.google\.com\/[a-z-]+/i,
      /https:\/\/[\w-]+\.zoom\.us\/j\/\d+[^\s"<]*/i,
      /https:\/\/[\w-]+\.webex\.com\/[^\s"<]+/i,
      /https:\/\/[\w-]+\.my\.webex\.com\/[^\s"<]+/i,
      /https:\/\/meetings\.ringcentral\.com\/[^\s"<]+/i,
      /https:\/\/v\.ringcentral\.com\/[^\s"<]+/i,
    ];

    for (const pattern of linkPatterns) {
      const match = combined.match(pattern);
      if (match) return match[0];
    }

    return null;
  }

  /**
   * Map Outlook response status to standard format
   */
  static mapOutlookResponseStatus(status) {
    const statusMap = {
      accepted: 'accepted',
      tentativelyAccepted: 'tentative',
      declined: 'declined',
      notResponded: 'needsAction',
      none: 'needsAction',
    };
    return statusMap[status] || 'needsAction';
  }

  /**
   * Get valid access token (auto-refresh if expired using refresh token or chrome.identity)
   */
  static async getValidToken() {
    const connection = await this.getConnections();
    const googleConnection = connection[this.STORAGE_KEY]?.google;

    // Only bail if the user isn't connected at all. The access token itself
    // lives in chrome.storage.session and is WIPED on every browser restart —
    // so a missing access token is the normal cold-start case, NOT a reason to
    // report "disconnected". We recover it below via the refresh path. (This
    // is what caused the daily "click Connect again" friction.)
    if (!googleConnection?.connected) {
      return null;
    }

    // Refresh when the token is missing (session wiped on restart) OR is
    // expired/expiring within the proactive buffer.
    const tokenMissing = !googleConnection.accessToken;
    const tokenStale =
      googleConnection.expiresAt &&
      Date.now() > googleConnection.expiresAt - this.TOKEN_REFRESH_BUFFER_MS;

    if (tokenMissing || tokenStale) {
      logger.debug(
        `Google token needs refresh (missing=${tokenMissing}, stale=${!!tokenStale}), attempting auto-refresh...`
      );

      // Simple mode: Use chrome.identity to refresh with retry
      if (googleConnection.authMode === 'simple') {
        const maxRetries = this.MAX_RETRY_ATTEMPTS;
        let lastClassification = null;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          try {
            logger.debug(`Simple mode token refresh attempt ${attempt}/${maxRetries}`);

            // Remove the stale cached token first so Chrome mints a fresh one.
            // After a browser restart there may be no in-memory access token to
            // evict — skip the call rather than passing an undefined token.
            if (googleConnection.accessToken) {
              await new Promise(resolve => {
                chrome.identity.removeCachedAuthToken(
                  { token: googleConnection.accessToken },
                  () => {
                    resolve();
                  }
                );
              });
            }

            // Get fresh token
            const newToken = await new Promise((resolve, reject) => {
              chrome.identity.getAuthToken({ interactive: false }, token => {
                if (chrome.runtime.lastError) {
                  reject(new Error(chrome.runtime.lastError.message));
                } else if (!token) {
                  const err = new Error('No token received');
                  err.reason = 'no_token_received';
                  reject(err);
                } else {
                  resolve(token);
                }
              });
            });

            // Ask Google for the token's ACTUAL lifetime instead of assuming an
            // hour. chrome.identity doesn't tell us, and the old hardcoded
            // `Date.now() + 3600e3` meant a token invalidated early (Workspace
            // session policy, password change, profile re-sync) still looked
            // healthy — so no proactive refresh ran, the API 401'd, and the old
            // 401 handler hard-disconnected the account. Verified expiry closes
            // that hole; if the check fails we degrade to a deliberately short
            // 10-minute assumption so we re-verify soon rather than trusting a
            // guess for an hour.
            const expiresAt = await this.resolveTokenExpiry(newToken);

            await this.saveConnection('google', {
              accessToken: newToken,
              expiresAt,
            });
            await this.markHealthy('google');

            logger.debug('Google token refreshed successfully (Simple Mode)');
            return newToken;
          } catch (error) {
            lastClassification = classifyAuthFailure({ error, reason: error?.reason });
            logger.warn(
              `Simple mode token refresh attempt ${attempt} failed (${lastClassification.code}):`,
              error.message
            );

            // Stop retrying only when the grant is genuinely dead.
            if (lastClassification.kind === FailureKind.FATAL) break;

            if (attempt < maxRetries) {
              await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 500));
            }
          }
        }

        logger.error('Simple mode token refresh failed after retries', lastClassification?.detail);
        await this.applyAuthFailure('google', lastClassification);
        return null;
      }
      // Advanced mode: Try to refresh using refresh token
      else if (googleConnection.refreshToken) {
        try {
          const credentials = await this.getCredentials('google');
          if (!credentials?.clientId) {
            throw new Error('No client ID found');
          }

          const tokens = await this.refreshGoogleToken(
            googleConnection.refreshToken,
            credentials.clientId,
            credentials.clientSecret // Include client secret for Web Application OAuth
          );

          // Calculate new expiry time
          const expiresAt = Date.now() + parseInt(tokens.expires_in) * 1000;

          // Update stored tokens. Merge semantics mean we no longer have to
          // spread the whole previous record back in (and risk re-persisting a
          // stale access token alongside it).
          await this.saveConnection('google', {
            accessToken: tokens.access_token,
            // Google omits refresh_token on refresh responses — keep the old one.
            refreshToken: tokens.refresh_token || googleConnection.refreshToken,
            expiresAt: expiresAt,
          });
          await this.markHealthy('google');

          logger.debug('Google token refreshed successfully (Advanced Mode)');
          return tokens.access_token;
        } catch (error) {
          const classification = classifyAuthFailure({
            oauthError: error?.oauthError,
            httpStatus: error?.httpStatus,
            error,
          });
          logger.error(`Advanced mode token refresh failed (${classification.code})`, error);
          await this.applyAuthFailure('google', classification);
          return null;
        }
      } else if (googleConnection.email || googleConnection.connectedAt) {
        // Connected but with neither a refresh token nor simple mode: a legacy
        // record from before refresh tokens were stored. Chrome's identity
        // cache may still be able to help, so try that before giving up —
        // this is the last remaining path that can strand a user.
        logger.debug('No refresh token; attempting chrome.identity fallback');
        try {
          const token = await new Promise((resolve, reject) => {
            chrome.identity.getAuthToken({ interactive: false }, t => {
              if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
              else if (!t)
                reject(Object.assign(new Error('No token'), { reason: 'no_token_received' }));
              else resolve(t);
            });
          });
          const expiresAt = await this.resolveTokenExpiry(token);
          // Adopt simple mode going forward so future refreshes take the fast path.
          await this.saveConnection('google', {
            accessToken: token,
            expiresAt,
            authMode: 'simple',
          });
          await this.markHealthy('google');
          logger.debug('Recovered legacy Google connection via chrome.identity');
          return token;
        } catch (error) {
          const classification = classifyAuthFailure({ error, reason: error?.reason });
          await this.applyAuthFailure('google', classification);
          return null;
        }
      } else {
        logger.debug('No usable Google credentials, need re-authentication');
        await this.markNeedsReauth('google', {
          kind: FailureKind.FATAL,
          code: 'no_credentials',
          detail: 'no_refresh_token',
        });
        this.notifyTokenExpired('Google Calendar');
        return null;
      }
    }

    return googleConnection.accessToken;
  }

  /**
   * Fetch user info from Google
   */
  static async fetchGoogleUserInfo(token) {
    try {
      const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) {
        const errorText = await response.text();
        logger.error('User info fetch failed', response.status, errorText);
        throw new Error(`Failed to fetch user info: ${response.status} - ${errorText}`);
      }

      return response.json();
    } catch (error) {
      // Handle network errors separately
      if (error.name === 'TypeError' && error.message.includes('fetch')) {
        logger.error('Network error fetching user info', error);
        throw new Error(
          'Network error: Unable to connect to Google. Please check your internet connection.'
        );
      }
      throw error;
    }
  }

  /**
   * List the user's Google Calendars (id, summary, primary, selected).
   * Used by the popup to render multi-calendar checkboxes.
   */
  static async listGoogleCalendars() {
    try {
      const result = await this.authedFetch(
        'google',
        `${this.GOOGLE_CALENDAR_API}/users/me/calendarList`
      );

      if (!result.ok) {
        if (result.authFailed) {
          await this.applyAuthFailure('google', result.classification);
        }
        return {
          success: false,
          error: result.classification?.detail || `API error: ${result.status}`,
          calendars: [],
        };
      }

      const calendars = (result.data?.items || []).map(c => ({
        id: c.id,
        summary: c.summary,
        primary: !!c.primary,
        backgroundColor: c.backgroundColor,
        accessRole: c.accessRole,
        selected: c.selected !== false,
      }));

      return { success: true, calendars: this.dedupeCalendars(calendars) };
    } catch (error) {
      logger.error('listGoogleCalendars failed', error);
      return { success: false, error: error.message, calendars: [] };
    }
  }

  /**
   * Collapse calendars that are the same thing under different IDs, and make
   * any genuinely-distinct same-name calendars distinguishable.
   *
   * Google routinely returns two entries named identically — e.g. the public
   * "Holidays in India" (en.indian#holiday@group.v.calendar.google.com) plus a
   * Workspace-provisioned copy. The picker rendered two indistinguishable
   * checkboxes, users ticked both, and every holiday produced TWO reminders.
   * A `deduplicateStoredEvents()` pass in the service worker existed purely to
   * mop this up downstream; fixing it at the source is cheaper and honest.
   *
   * Strategy:
   *   1. Group by normalised summary.
   *   2. Within a group, if entries are interchangeable (holiday/read-only
   *      feeds), keep the one with the strongest access role and drop the rest.
   *   3. If they are NOT interchangeable (the user really does own two
   *      calendars with the same name), keep both but suffix the label so the
   *      UI is unambiguous.
   *
   * @param {Array<Object>} calendars
   * @returns {Array<Object>}
   */
  static dedupeCalendars(calendars) {
    const ROLE_RANK = { owner: 4, writer: 3, reader: 2, freeBusyReader: 1 };
    const groups = new Map();

    for (const cal of calendars) {
      const key = (cal.summary || cal.id || '').trim().toLowerCase();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(cal);
    }

    const out = [];
    for (const group of groups.values()) {
      if (group.length === 1) {
        out.push(group[0]);
        continue;
      }

      // Primary always survives untouched and is never a duplicate candidate.
      const primary = group.find(c => c.primary);
      const rest = group.filter(c => !c.primary);
      if (primary) out.push(primary);
      if (rest.length === 0) continue;

      // Holiday/birthday style feeds are pure duplicates — the user gains
      // nothing from seeing both, and syncing both double-fires reminders.
      const isReadOnlyFeed = c =>
        /#(holiday|contacts|birthday)@/i.test(c.id || '') ||
        c.accessRole === 'reader' ||
        c.accessRole === 'freeBusyReader';

      if (rest.every(isReadOnlyFeed)) {
        const best = rest.reduce((a, b) =>
          (ROLE_RANK[b.accessRole] || 0) > (ROLE_RANK[a.accessRole] || 0) ? b : a
        );
        out.push(best);
        logger.debug(
          `Collapsed ${rest.length} duplicate "${best.summary}" calendar feeds into one`
        );
        continue;
      }

      // Genuinely distinct calendars sharing a name — keep all, but disambiguate.
      rest.forEach((c, i) => {
        out.push({
          ...c,
          summary: `${c.summary} (${c.accessRole || `#${i + 1}`})`,
          duplicateName: true,
        });
      });
    }

    return out;
  }

  /**
   * Get the list of Google calendar IDs the user has enabled. If unset,
   * defaults to ['primary'] for backwards compatibility.
   */
  static async getEnabledGoogleCalendars() {
    const data = await chrome.storage.local.get('enabledCalendars');
    const enabled = data.enabledCalendars?.google;
    return Array.isArray(enabled) && enabled.length ? enabled : ['primary'];
  }

  static async setEnabledGoogleCalendars(ids) {
    const data = await chrome.storage.local.get('enabledCalendars');
    const all = data.enabledCalendars || {};
    all.google = ids;
    await chrome.storage.local.set({ enabledCalendars: all });

    // Changing the selection invalidates the incremental-sync state: cached
    // events for now-deselected calendars would otherwise linger and keep
    // firing reminders the user just opted out of.
    await resetAllSyncState();
  }

  /**
   * Fetch events from Google Calendar API across all enabled calendars.
   */
  static async fetchGoogleEvents() {
    try {
      // Early bail only when the user genuinely isn't connected. Token
      // acquisition itself is authedFetch's job now, so a cold-start missing
      // access token is no longer mistaken for "not authenticated".
      if (!(await this.isConnected())) {
        return { success: false, error: 'Not authenticated', events: [] };
      }

      // Rolling horizon, NOT today-only.
      //
      // The old window was clamped to local midnight→midnight, which silently
      // broke two real cases: a 00:15 meeting got no reminder at 23:58 the
      // night before (it wasn't in "today" yet), and any meeting spanning
      // midnight vanished from the list. Reminders must be schedulable for
      // anything inside the alarm horizon, so fetch that horizon instead.
      const now = new Date();
      const windowStart = new Date(now.getTime() - this.FETCH_LOOKBACK_MS);
      const windowEnd = new Date(now.getTime() + this.FETCH_HORIZON_MS);

      const calendarIds = await this.getEnabledGoogleCalendars();
      const allEvents = [];
      let authFailure = null;
      let failedCalendars = 0;

      for (const calId of calendarIds) {
        const outcome = await this.syncOneGoogleCalendar(calId, windowStart, windowEnd);

        if (outcome.authFailure) {
          // Note it and stop — but do NOT disconnect here. authedFetch has
          // already refreshed and retried; applyAuthFailure decides whether
          // this is worth bothering the user about.
          authFailure = outcome.authFailure;
          break;
        }

        if (outcome.failed) failedCalendars++;
        allEvents.push(...outcome.events);
      }

      if (authFailure) {
        const needsReauth = await this.applyAuthFailure('google', authFailure);
        return {
          success: false,
          error: needsReauth
            ? 'Reconnect required. Open Settings to restore Google Calendar.'
            : 'Temporary sync problem — retrying automatically.',
          events: [],
        };
      }

      // Nothing could be read and nothing was cached: report failure so callers
      // keep the schedule they have instead of treating this as an empty day.
      if (failedCalendars === calendarIds.length && allEvents.length === 0) {
        return { success: false, error: 'Google Calendar could not be reached', events: [] };
      }

      logger.debug(
        `Fetched ${allEvents.length} events across ${calendarIds.length} Google calendar(s)`
      );
      return { success: true, events: allEvents };
    } catch (error) {
      logger.error('Error fetching Google events', error);
      return { success: false, error: error.message, events: [] };
    }
  }

  /**
   * Sync a single Google calendar, using an incremental delta when we hold a
   * usable sync token and falling back to a full window fetch otherwise.
   *
   * Returns the merged raw-then-parsed events for that calendar, so callers see
   * the same shape regardless of which path ran.
   *
   * @param {string} calId
   * @param {Date} windowStart
   * @param {Date} windowEnd
   * @returns {Promise<{events: Array<Object>, authFailure: Object|null}>}
   */
  static async syncOneGoogleCalendar(calId, windowStart, windowEnd) {
    const plan = await planSync(calId, windowEnd.getTime());

    const baselineEnd = new Date(windowEnd.getTime() + this.BASELINE_HEADROOM_MS);
    const params = new URLSearchParams({ singleEvents: 'true', maxResults: '250' });

    if (plan.mode === 'incremental') {
      // syncToken is mutually exclusive with timeMin/timeMax. The token already
      // carries the window from its baseline sync.
      params.set('syncToken', plan.syncToken);
    } else {
      // No orderBy: Google does not issue a sync token for ordered queries.
      params.set('timeMin', windowStart.toISOString());
      params.set('timeMax', baselineEnd.toISOString());
      logger.debug(`Full sync for calendar ${calId} (${plan.reason})`);
    }

    const items = [];
    let nextSyncToken = null;

    for (let page = 0; page < this.MAX_PAGES; page++) {
      const result = await this.authedFetch(
        'google',
        `${this.GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(calId)}/events?${params}`,
        {},
        { allow404: true }
      );

      if (!result.ok) {
        if (result.authFailed) {
          return { events: [], authFailure: result.classification };
        }

        // 410 GONE means the sync token is too old to be honoured. Google's
        // documented remedy is: discard local state and do a full sync. Retry
        // immediately so this costs one extra request, not a missed sync cycle.
        if (result.status === 410 && plan.mode === 'incremental') {
          logger.debug(`Sync token for ${calId} expired (410), falling back to full sync`);
          await invalidateSyncToken(calId);
          return this.syncOneGoogleCalendar(calId, windowStart, windowEnd);
        }

        if (result.status === 404) {
          logger.warn(`Calendar ${calId} not found, skipping`);
          return { events: [], authFailure: null };
        }

        // Serve the last known events. Returning none would look like every
        // meeting had been cancelled and take their reminders with them.
        logger.warn(`Calendar ${calId} returned ${result.status}, using cached events`);
        const cached = Object.values(await readCache(calId));
        return { events: this.parseGoogleEvents(cached, calId), authFailure: null, failed: true };
      }

      items.push(...(result.data?.items || []));
      nextSyncToken = result.data?.nextSyncToken || null;
      if (!result.data?.nextPageToken) break;
      params.set('pageToken', result.data.nextPageToken);
    }

    // Merge the batch into the per-calendar cache. For an incremental sync this
    // is essential: the response only contains what changed, so returning it
    // directly would look like the calendar had emptied.
    const merged = await applySyncBatch(calId, items, {
      replace: plan.mode === 'full',
      pruneBeforeMs: windowStart.getTime(),
    });

    if (nextSyncToken) {
      await recordSyncToken(calId, nextSyncToken, {
        wasFull: plan.mode === 'full',
        anchoredUntil: baselineEnd.getTime(),
      });
    }

    return { events: this.parseGoogleEvents(merged, calId), authFailure: null };
  }

  /**
   * Parse Google Calendar API events into PingMeet format
   */
  static parseGoogleEvents(items, calendarId = 'primary') {
    return items
      .filter(item => item.start?.dateTime) // Only timed events, not all-day
      .filter(item => item.status !== 'cancelled') // Skip cancelled meetings
      .filter(item => {
        // Skip declined events — user explicitly said no.
        const selfAttendee = (item.attendees || []).find(a => a.self);
        if (selfAttendee?.responseStatus === 'declined') return false;
        return true;
      })
      .map(item => ({
        id: item.id,
        title: item.summary || 'Untitled Meeting',
        startTime: item.start.dateTime,
        endTime: item.end?.dateTime,
        location: item.location || '',
        description: item.description || '',
        meetingLink: this.extractMeetingLink(item),
        organizer: item.organizer
          ? {
              name: item.organizer.displayName || item.organizer.email,
              email: item.organizer.email,
            }
          : null,
        attendees: (item.attendees || []).map(a => ({
          name: a.displayName || a.email?.split('@')[0],
          email: a.email,
          responseStatus: a.responseStatus || 'needsAction',
          self: a.self || false,
        })),
        htmlLink: item.htmlLink,
        conferenceData: item.conferenceData,
        // Extract dial-in info from conference data
        dialIn: this.extractDialInInfo(item.conferenceData),
        // Google's classification: 'default' | 'outOfOffice' | 'focusTime' |
        // 'workingLocation' | 'fromGmail'. Used downstream for OOO/focus
        // suppression of reminders.
        eventType: item.eventType || 'default',
        // Source marker
        source: 'google-api',
        // Needed to decline: the event lives in this calendar, not always primary.
        calendarId,
      }));
  }

  /**
   * Extract meeting link from event
   */
  static extractMeetingLink(item) {
    // Priority 1: Google Meet link from conference data
    if (item.conferenceData?.entryPoints) {
      const videoEntry = item.conferenceData.entryPoints.find(e => e.entryPointType === 'video');
      if (videoEntry?.uri) return videoEntry.uri;
    }

    // Priority 2: hangoutLink
    if (item.hangoutLink) return item.hangoutLink;

    // Priority 3: Look in description for meeting links
    const description = item.description || '';
    const location = item.location || '';
    const combined = description + ' ' + location;

    const linkPatterns = [
      /https:\/\/meet\.google\.com\/[a-z-]+/i,
      /https:\/\/[\w-]+\.zoom\.us\/j\/\d+[^\s"<]*/i,
      /https:\/\/teams\.microsoft\.com\/l\/meetup-join\/[^\s"<]+/i,
      /https:\/\/[\w-]+\.webex\.com\/[^\s"<]+/i,
      /https:\/\/[\w-]+\.my\.webex\.com\/[^\s"<]+/i,
      /https:\/\/meetings\.ringcentral\.com\/[^\s"<]+/i,
      /https:\/\/v\.ringcentral\.com\/[^\s"<]+/i,
    ];

    for (const pattern of linkPatterns) {
      const match = combined.match(pattern);
      if (match) return match[0];
    }

    return null;
  }

  /**
   * Extract dial-in information from conference data
   */
  static extractDialInInfo(conferenceData) {
    if (!conferenceData?.entryPoints) return null;

    const phoneEntry = conferenceData.entryPoints.find(e => e.entryPointType === 'phone');
    if (!phoneEntry) return null;

    return {
      phoneNumber: phoneEntry.uri?.replace('tel:', '') || phoneEntry.label,
      pin: phoneEntry.pin,
      regionCode: phoneEntry.regionCode,
    };
  }

  /**
   * Session storage key prefix for short-lived access tokens.
   * Why: chrome.storage.session is in-memory only — wiped on browser close,
   * never persisted to disk. Refresh tokens stay in local (they survive
   * restart and are needed to silently re-auth) but access tokens have
   * minutes-of-lifetime so the session lifetime is fine.
   */
  static SESSION_TOKEN_PREFIX = 'session_access_token_';

  /**
   * Save connection status by MERGING `patch` into the stored record.
   *
   * This used to be a full replace:
   *
   *   const { accessToken, ...rest } = data;
   *   connections[provider] = rest;        // ← destroyed everything else
   *
   * Every failure path called `saveConnection(provider, { connected: false })`,
   * which therefore wiped `email`, `authMode`, `connectedAt` AND — fatally —
   * `refreshToken`. Silent re-authorisation then became impossible rather than
   * merely having failed, so the only recovery was a human clicking Connect.
   * That was the primary cause of the daily re-login.
   *
   * Merging means a transient blip can no longer cost the user their
   * credentials. Destroying credentials is now only possible through the
   * explicit `clearConnection()` below.
   *
   * Access tokens are still split into chrome.storage.session (in-memory,
   * never written to disk); refresh tokens and metadata live in local.
   *
   * @param {string} provider 'google' | 'outlook'
   * @param {Object} patch fields to merge into the existing record
   */
  static async saveConnection(provider, patch) {
    const current = await chrome.storage.local.get(this.STORAGE_KEY);
    const connections = current[this.STORAGE_KEY] || {};
    const existing = connections[provider] || {};

    if (!patch || typeof patch !== 'object') {
      connections[provider] = patch;
      await chrome.storage.local.set({ [this.STORAGE_KEY]: connections });
      return;
    }

    const sessionKey = `${this.SESSION_TOKEN_PREFIX}${provider}`;
    const { accessToken, ...rest } = patch;

    // Merge, not replace. Undefined values in the patch must not clobber
    // existing values, so strip them before merging.
    const cleanedPatch = Object.fromEntries(
      Object.entries(rest).filter(([, v]) => v !== undefined)
    );
    connections[provider] = { ...existing, ...cleanedPatch };

    try {
      if (accessToken) {
        await chrome.storage.session.set({ [sessionKey]: accessToken });
      }
      // NOTE: absence of accessToken in a patch is NOT a signal to clear it.
      // Most patches (e.g. marking degraded) legitimately omit the token and
      // must leave the live session token alone. Only clearConnection() and
      // invalidateAccessToken() remove it.
    } catch {
      // chrome.storage.session unavailable (older Chrome / odd context) —
      // fall back to keeping the access token in the local blob.
      if (accessToken) {
        connections[provider] = { ...connections[provider], accessToken };
      }
    }

    await chrome.storage.local.set({ [this.STORAGE_KEY]: connections });
  }

  /**
   * Fully tear down a provider's stored credentials. This is the ONLY path
   * that destroys a refresh token, and it must only be reachable from a
   * deliberate user action (clicking Disconnect) — never from a sync failure.
   *
   * @param {string} provider 'google' | 'outlook'
   */
  static async clearConnection(provider) {
    const current = await chrome.storage.local.get(this.STORAGE_KEY);
    const connections = current[this.STORAGE_KEY] || {};

    // Keep only the fields that are meaningful while disconnected.
    connections[provider] = { connected: false, disconnectedAt: new Date().toISOString() };
    await chrome.storage.local.set({ [this.STORAGE_KEY]: connections });

    try {
      await chrome.storage.session.remove(`${this.SESSION_TOKEN_PREFIX}${provider}`);
    } catch {
      // session unavailable — nothing to clear
    }

    // A deliberate logout is not an enforced policy; forget the cadence history
    // so it can't be mistaken for one later.
    await clearReauthHistory(provider);

    // Drop incremental-sync state too, so a later reconnect starts clean rather
    // than resuming a delta stream against a stale cache.
    if (provider === 'google') {
      await resetAllSyncState();
    }

    logger.debug(`Cleared all stored credentials for ${provider}`);
  }

  /**
   * Drop only the (short-lived) access token, forcing the next call to mint a
   * fresh one. Credentials are untouched. Used by the 401 refresh-and-retry
   * path.
   *
   * @param {string} provider 'google' | 'outlook'
   */
  static async invalidateAccessToken(provider) {
    try {
      await chrome.storage.session.remove(`${this.SESSION_TOKEN_PREFIX}${provider}`);
    } catch {
      // ignore
    }
    // Also mark the stored expiry as lapsed so getValidToken refreshes even if
    // the session store was unavailable and the token lives in local.
    await this.saveConnection(provider, { expiresAt: 0 });
  }

  /**
   * Mark a provider as degraded: refresh is failing, but for a reason we
   * believe is recoverable. Stays `connected: true` so background sync keeps
   * retrying, and — critically — keeps the refresh token.
   *
   * @param {string} provider
   * @param {{code: string, detail: string}} classification
   */
  static async markDegraded(provider, classification) {
    await this.saveConnection(provider, {
      connected: true,
      needsReauth: false,
      authHealth: AuthState.DEGRADED,
      lastAuthError: classification?.detail || null,
      lastAuthErrorCode: classification?.code || 'unknown',
      lastAuthErrorAt: Date.now(),
    });
    logger.debug(`${provider} marked DEGRADED (${classification?.code}) — credentials preserved`);
  }

  /**
   * Mark a provider as genuinely needing human re-authorisation. Even here we
   * keep `authMode` and `email` so the UI can offer a targeted one-click
   * reconnect ("Reconnect sharaj@…") rather than a generic login, and so the
   * refresh path knows which mechanism to use.
   *
   * @param {string} provider
   * @param {{code: string, detail: string}} classification
   */
  static async markNeedsReauth(provider, classification) {
    await this.saveConnection(provider, {
      connected: false,
      needsReauth: true,
      authHealth: AuthState.NEEDS_REAUTH,
      lastAuthError: classification?.detail || null,
      lastAuthErrorCode: classification?.code || 'unknown',
      lastAuthErrorAt: Date.now(),
    });
    await recordForcedReauth(provider, classification?.code || 'unknown');
    logger.debug(`${provider} marked NEEDS_REAUTH (${classification?.code})`);
  }

  /**
   * Mark a provider healthy again after a successful token acquisition.
   *
   * @param {string} provider
   */
  static async markHealthy(provider) {
    await this.saveConnection(provider, {
      connected: true,
      needsReauth: false,
      authHealth: AuthState.VALID,
      lastAuthError: null,
      lastAuthErrorCode: null,
    });
    await this.clearFailureTracking(provider);
  }

  /**
   * Read merged connection state for both providers. Combines the persisted
   * metadata in chrome.storage.local with the in-memory access tokens in
   * chrome.storage.session, returning the same shape callers expect.
   */
  static async getConnections() {
    const local = await chrome.storage.local.get(this.STORAGE_KEY);
    const connections = local[this.STORAGE_KEY] || {};

    try {
      const sessionKeys = ['google', 'outlook'].map(p => `${this.SESSION_TOKEN_PREFIX}${p}`);
      const session = await chrome.storage.session.get(sessionKeys);
      for (const provider of ['google', 'outlook']) {
        const sessionKey = `${this.SESSION_TOKEN_PREFIX}${provider}`;
        const token = session[sessionKey];
        if (token && connections[provider]) {
          connections[provider] = { ...connections[provider], accessToken: token };
        }
      }
    } catch {
      // session unavailable — return whatever is in local (back-compat path)
    }

    return { [this.STORAGE_KEY]: connections };
  }

  /**
   * Get last sync time
   */
  static async getLastSync() {
    const data = await chrome.storage.local.get('lastCalendarSync');
    return data.lastCalendarSync || null;
  }

  /**
   * Update last sync time
   */
  static async updateLastSync() {
    await chrome.storage.local.set({ lastCalendarSync: new Date().toISOString() });
  }

  /**
   * Build a lightweight health snapshot for the popup diagnostics line, so a
   * silent token failure is visible instead of mysterious. Reports last sync
   * age and, per connected provider, whether the token is healthy, expiring,
   * or needs reconnection.
   * @returns {Promise<{lastSync: string|null, providers: Array<{provider: string, label: string, state: string, expiresInMin: number|null, needsReauth: boolean}>}>}
   */
  static async getHealthSnapshot() {
    const connection = (await this.getConnections())[this.STORAGE_KEY] || {};
    const lastSync = await this.getLastSync();
    const now = Date.now();

    const providers = [];
    for (const [provider, label] of [
      ['google', 'Google'],
      ['outlook', 'Outlook'],
    ]) {
      const conn = connection[provider];

      // Cadence is computed for connected providers too — that's the whole
      // point. A user being forced to re-auth on a fixed schedule needs to
      // learn it's a policy BEFORE they conclude the extension is broken.
      const cadence = await detectReauthCadence(provider);

      if (!conn?.connected) {
        if (conn?.needsReauth) {
          providers.push({
            provider,
            label,
            email: conn.email || null,
            authMode: conn.authMode || null,
            state: 'needs_reauth',
            expiresInMin: null,
            needsReauth: true,
            code: conn.lastAuthErrorCode || 'unknown',
            reason: explainAuthFailure(conn.lastAuthErrorCode || 'unknown', cadence),
            policy: cadence.detected ? cadence : null,
          });
        }
        continue;
      }

      const expiresInMin = conn.expiresAt ? Math.round((conn.expiresAt - now) / 60000) : null;

      // Three honest states rather than two:
      //   degraded   → refresh is failing but we're retrying and still hold
      //                credentials. Previously invisible, which is exactly how
      //                a silent failure became indistinguishable from
      //                "no meetings today".
      //   refreshing → token has lapsed, renewal in flight.
      //   ok         → healthy; show the real countdown.
      let state = 'ok';
      if (conn.authHealth === AuthState.DEGRADED) {
        state = 'degraded';
      } else if (expiresInMin !== null && expiresInMin <= 0) {
        state = 'refreshing';
      }

      providers.push({
        provider,
        label,
        email: conn.email || null,
        authMode: conn.authMode || null,
        state,
        expiresInMin,
        needsReauth: false,
        code: conn.lastAuthErrorCode || null,
        reason:
          state === 'degraded'
            ? explainAuthFailure(conn.lastAuthErrorCode || 'unknown', cadence)
            : cadence.detected
              ? explainAuthFailure('policy', cadence)
              : null,
        policy: cadence.detected ? cadence : null,
      });
    }

    return { lastSync, providers };
  }

  /**
   * Create a new Google Calendar event
   */
  static async createGoogleEvent(eventData) {
    try {
      const token = await this.getValidToken();
      if (!token) {
        return { success: false, error: 'Not authenticated' };
      }

      // Get timezone with fallback
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

      const event = {
        summary: eventData.title,
        start: {
          dateTime: eventData.startTime,
          timeZone: timeZone,
        },
        end: {
          dateTime: eventData.endTime,
          timeZone: timeZone,
        },
        description: eventData.description || '',
        location: eventData.location || '',
      };

      // Add conference data if meeting link requested
      if (eventData.addMeetLink) {
        event.conferenceData = {
          createRequest: {
            requestId: `pingmeet_${Date.now()}`,
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        };
      }

      const response = await fetch(
        `${this.GOOGLE_CALENDAR_API}/calendars/primary/events?conferenceDataVersion=1`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(event),
        }
      );

      if (!response.ok) {
        const error = await response.json();
        return { success: false, error: error.error?.message || 'Failed to create event' };
      }

      const created = await response.json();
      logger.debug('Created Google Calendar event', created.id);

      return {
        success: true,
        event: {
          id: created.id,
          htmlLink: created.htmlLink,
          // entryPoints[0] is often the phone (tel:) entry; take the video one.
          meetingLink: this.extractMeetingLink(created),
        },
      };
    } catch (error) {
      logger.error('Error creating Google event', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Create a new Outlook Calendar event
   */
  static async createOutlookEvent(eventData) {
    try {
      const token = await this.getValidOutlookToken();
      if (!token) {
        return { success: false, error: 'Not authenticated' };
      }

      // Get timezone with fallback
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

      const event = {
        subject: eventData.title,
        start: {
          dateTime: eventData.startTime,
          timeZone: timeZone,
        },
        end: {
          dateTime: eventData.endTime,
          timeZone: timeZone,
        },
        body: {
          contentType: 'text',
          content: eventData.description || '',
        },
        location: {
          displayName: eventData.location || '',
        },
      };

      // Add Teams meeting if requested
      if (eventData.addMeetLink) {
        event.isOnlineMeeting = true;
        event.onlineMeetingProvider = 'teamsForBusiness';
      }

      const response = await fetch(`${this.MS_GRAPH_API}/me/events`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(event),
      });

      if (!response.ok) {
        const error = await response.json();
        return { success: false, error: error.error?.message || 'Failed to create event' };
      }

      const created = await response.json();
      logger.debug('Created Outlook event', created.id);

      return {
        success: true,
        event: {
          id: created.id,
          webLink: created.webLink,
          meetingLink: created.onlineMeeting?.joinUrl,
        },
      };
    } catch (error) {
      logger.error('Error creating Outlook event', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Decline a Google Calendar event
   */
  static async declineGoogleEvent(eventId, calendarId = 'primary') {
    try {
      const token = await this.getValidToken();
      if (!token) {
        return { success: false, error: 'Not authenticated' };
      }

      // Remove prefix if present (e.g., "outlook_abc123" -> "abc123")
      const cleanEventId = eventId.replace(/^(google_|outlook_)/, '');
      const eventUrl =
        `${this.GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}` +
        `/events/${encodeURIComponent(cleanEventId)}`;

      // First, fetch the event to get current attendees
      const getResponse = await fetch(eventUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!getResponse.ok) {
        const error = await getResponse.json();
        return { success: false, error: error.error?.message || 'Failed to fetch event' };
      }

      const event = await getResponse.json();

      // Find the current user's attendee entry and update their response
      const attendees = event.attendees || [];
      const userAttendee = attendees.find(a => a.self);

      if (!userAttendee) {
        // Adding a made-up entry here would have declined on the organizer's behalf.
        return { success: false, error: 'You are not on the guest list of this event.' };
      }
      userAttendee.responseStatus = 'declined';

      // Update the event with the modified attendees list
      const patchResponse = await fetch(eventUrl, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ attendees }),
      });

      if (!patchResponse.ok) {
        const error = await patchResponse.json();
        return { success: false, error: error.error?.message || 'Failed to decline event' };
      }

      logger.debug('Declined Google Calendar event', cleanEventId);
      return { success: true };
    } catch (error) {
      logger.error('Error declining Google event', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Decline an Outlook Calendar event
   */
  static async declineOutlookEvent(eventId) {
    try {
      const token = await this.getValidOutlookToken();
      if (!token) {
        return { success: false, error: 'Not authenticated' };
      }

      // Remove prefix if present
      const cleanEventId = eventId.replace(/^(google_|outlook_)/, '');

      const response = await fetch(
        `${this.MS_GRAPH_API}/me/events/${encodeURIComponent(cleanEventId)}/decline`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            comment: 'Declined via PingMeet',
            sendResponse: true,
          }),
        }
      );

      if (!response.ok) {
        const error = await response.json();
        return { success: false, error: error.error?.message || 'Failed to decline event' };
      }

      logger.debug('Declined Outlook event', cleanEventId);
      return { success: true };
    } catch (error) {
      logger.error('Error declining Outlook event', error);
      return { success: false, error: error.message };
    }
  }
}
