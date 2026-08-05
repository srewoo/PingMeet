/**
 * Logger for content scripts — classic script, no ESM.
 *
 * Why this duplicates utils/logger.js:
 *
 * calendar-reader.js and outlook-reader.js both began with
 *   import { logger } from '../utils/logger.js';
 * but MV3 classic content scripts have no module support and this repo has no
 * bundler, so Chrome threw
 *   "Uncaught SyntaxError: Cannot use import statement outside a module"
 * on the very first line. Neither reader ever executed — the entire DOM-scraping
 * fallback path was dead code in production. It went unnoticed because anyone
 * with OAuth connected takes the API path instead.
 *
 * Files listed together in a manifest content_scripts `js` array run in order in
 * the SAME isolated world, so listing this first gives the readers a `logger`
 * global with the interface they already expect — no changes at ~76 call sites.
 *
 * Keep this behaviourally in step with utils/logger.js (same redaction, same
 * dev gating). It is deliberately a copy rather than a shared import, because
 * sharing is precisely what is not possible here.
 */

(() => {
  const PREFIX = 'PingMeet:';

  let cachedDev = null;
  function isDev() {
    if (cachedDev !== null) return cachedDev;
    if (globalThis.__PINGMEET_DEBUG__) {
      cachedDev = true;
      return true;
    }
    try {
      // Unpacked (dev) installs have no update_url.
      const manifest = chrome?.runtime?.getManifest?.();
      cachedDev = !!manifest && !manifest.update_url;
    } catch {
      cachedDev = false;
    }
    return cachedDev;
  }

  /** Scrub anything token-shaped out of log arguments. */
  function redact(args) {
    return args.map(a => {
      if (typeof a === 'string') {
        return a
          .replace(/ya29\.[A-Za-z0-9_-]+/g, 'ya29.<redacted>')
          .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt-redacted>')
          .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer <redacted>');
      }
      return a;
    });
  }

  globalThis.logger = {
    debug(...args) {
      if (!isDev()) return;
      console.log(PREFIX, ...redact(args));
    },
    info(...args) {
      if (!isDev()) return;
      console.log(PREFIX, ...redact(args));
    },
    warn(...args) {
      console.warn(PREFIX, ...redact(args));
    },
    error(...args) {
      console.error(PREFIX, ...redact(args));
    },
  };
})();
