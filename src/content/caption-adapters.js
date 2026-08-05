/**
 * Per-platform caption DOM adapters.
 *
 * NOTE ON MODULE STYLE: this file uses a namespace global, not ESM exports.
 * MV3 classic content scripts do not support `import`, and this repo has no
 * bundler (scripts/build.js only validates). Files listed together in a
 * manifest content_scripts `js` array run in order in the SAME isolated world,
 * so caption-reader.js picks this up off `globalThis.PingMeetCaptions`.
 *
 * READ THIS BEFORE DEBUGGING A "captions stopped working" REPORT.
 *
 * These selectors target obfuscated, undocumented markup that Google, Zoom and
 * Microsoft change without notice. That fragility is inherent to reading
 * captions from the DOM — it is the price of not paying for a transcription API
 * — so every adapter is built in layers:
 *
 *   1. a stable-ish semantic hook (data-tid, jsname, aria role)
 *   2. a class-prefix match, which survives hash suffix churn
 *   3. a generic aria-live scan, which survives everything but is noisier
 *
 * If a platform ships a redesign, expect layer 1 to break, layer 2 to degrade,
 * and layer 3 to keep something working. Add the new hook at layer 1 rather
 * than replacing the stack.
 *
 * Kept as a separate module (not inlined in caption-reader.js) so the selector
 * churn lives in one small, obviously-volatile file.
 */

/**
 * @typedef {Object} CaptionAdapter
 * @property {string} platform
 * @property {() => boolean} matches       is this adapter right for this page?
 * @property {() => Element|null} findRoot the container captions render into
 * @property {(root: Element) => Array<{key: string, speaker: string|null, text: string}>} readLines
 * @property {() => boolean} captionsLikelyOff heuristic for "user hasn't enabled CC"
 */

/** Trim and collapse whitespace; return '' for nothing useful. */
function clean(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build a stable-enough identity for a caption line element.
 *
 * Captions are PROGRESSIVE: the same DOM node's text grows as speech is
 * recognised ("we should" → "we should ship" → "we should ship Friday"). So we
 * cannot key on text. We stamp the element with a monotonic id the first time we
 * see it and reuse that, which lets the reader replace a line's text in place
 * instead of emitting three overlapping copies.
 */
let lineCounter = 0;
const LINE_ID_ATTR = 'data-pingmeet-line';

function lineKey(el) {
  let key = el.getAttribute(LINE_ID_ATTR);
  if (!key) {
    key = `l${++lineCounter}`;
    el.setAttribute(LINE_ID_ATTR, key);
  }
  return key;
}

/** Find the first element matching any selector in a list. */
function firstMatch(scope, selectors) {
  for (const sel of selectors) {
    try {
      const el = scope.querySelector(sel);
      if (el) return el;
    } catch {
      // Invalid selector on this browser — skip it.
    }
  }
  return null;
}

/** Collect elements matching any selector, de-duplicated, order preserved. */
function allMatches(scope, selectors) {
  const seen = new Set();
  const out = [];
  for (const sel of selectors) {
    let nodes = [];
    try {
      nodes = Array.from(scope.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const n of nodes) {
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

/**
 * Generic fallback: read text from aria-live regions.
 *
 * All three platforms mark their caption area as a live region for screen
 * readers, which is a far more durable contract than any class name. Noisier
 * (toasts and status text also use aria-live), so it only runs when the
 * platform-specific layers find nothing.
 */
function ariaLiveFallback(root) {
  const regions = allMatches(root, ['[aria-live="polite"]', '[aria-live="assertive"]']);
  const lines = [];
  for (const region of regions) {
    const text = clean(region.textContent);
    // Skip empties and short status strings ("Recording", "Muted", "3 people").
    if (text.length < 12) continue;
    lines.push({ key: lineKey(region), speaker: null, text });
  }
  return lines;
}

// ==================== Google Meet ====================

const GOOGLE_MEET = {
  platform: 'google-meet',
  matches: () => /(^|\.)meet\.google\.com$/.test(location.hostname),

  ROOT_SELECTORS: [
    'div[jsname="dsyhDe"]', // caption scroll container
    'div[role="region"][aria-label*="aption" i]',
    'div.a4cQT', // long-lived legacy wrapper
  ],
  LINE_SELECTORS: [
    'div[jsname="tgaKEf"]', // caption text node
    '[class*="ygicle"]',
    'div.iTTPOb',
  ],
  SPEAKER_SELECTORS: ['div.zs7s8d', '[class*="NWpY1d"]', 'div.KcIKyf'],

  findRoot() {
    return firstMatch(document, this.ROOT_SELECTORS);
  },

  readLines(root) {
    const scope = root || document;
    const nodes = allMatches(scope, this.LINE_SELECTORS);

    if (nodes.length === 0) return ariaLiveFallback(scope);

    return nodes
      .map(node => {
        const text = clean(node.textContent);
        if (!text) return null;

        // Meet nests speaker name and caption text as siblings under a common
        // parent, so walk up one or two levels to find the name.
        let speaker = null;
        let hop = node.parentElement;
        for (let i = 0; i < 3 && hop && !speaker; i++) {
          const nameEl = firstMatch(hop, this.SPEAKER_SELECTORS);
          if (nameEl) speaker = clean(nameEl.textContent) || null;
          hop = hop.parentElement;
        }

        return { key: lineKey(node), speaker, text };
      })
      .filter(Boolean);
  },

  captionsLikelyOff() {
    return !firstMatch(document, this.ROOT_SELECTORS);
  },
};

// ==================== Microsoft Teams (web) ====================

const TEAMS = {
  platform: 'ms-teams',
  matches: () => /(^|\.)teams\.(microsoft|live)\.com$/.test(location.hostname),

  ROOT_SELECTORS: [
    '[data-tid="closed-caption-v2-window"]',
    '[data-tid="closed-caption-renderer-wrapper"]',
    '[class*="closedCaption"]',
  ],
  LINE_SELECTORS: [
    '[data-tid="closed-caption-text"]',
    '[class*="captionText"]',
    '.fui-ChatMessageCompact__body',
  ],
  SPEAKER_SELECTORS: [
    '[data-tid="author"]',
    '[class*="authorName"]',
    '.fui-ChatMessageCompact__author',
  ],

  findRoot() {
    return firstMatch(document, this.ROOT_SELECTORS);
  },

  readLines(root) {
    const scope = root || document;
    const nodes = allMatches(scope, this.LINE_SELECTORS);
    if (nodes.length === 0) return ariaLiveFallback(scope);

    return nodes
      .map(node => {
        const text = clean(node.textContent);
        if (!text) return null;

        let speaker = null;
        let hop = node.parentElement;
        for (let i = 0; i < 3 && hop && !speaker; i++) {
          const nameEl = firstMatch(hop, this.SPEAKER_SELECTORS);
          if (nameEl) speaker = clean(nameEl.textContent) || null;
          hop = hop.parentElement;
        }

        return { key: lineKey(node), speaker, text };
      })
      .filter(Boolean);
  },

  captionsLikelyOff() {
    return !firstMatch(document, this.ROOT_SELECTORS);
  },
};

// ==================== Zoom (web client only) ====================

const ZOOM = {
  platform: 'zoom',
  // Only the WEB client is reachable. The desktop app is a native process and no
  // extension can see inside it — callers must handle that, not paper over it.
  matches: () => /(^|\.)zoom\.(us|com)$/.test(location.hostname),

  ROOT_SELECTORS: [
    '[class*="live-transcription-subtitle"]',
    '[class*="closed-caption-container"]',
    '#live-transcription-subtitle',
  ],
  LINE_SELECTORS: [
    '[class*="live-transcription-subtitle__item"]',
    '[class*="closed-caption__item"]',
    '[class*="subtitle-item"]',
  ],
  SPEAKER_SELECTORS: [
    '[class*="live-transcription-subtitle__name"]',
    '[class*="subtitle-item--name"]',
  ],
  TEXT_SELECTORS: [
    '[class*="live-transcription-subtitle__text"]',
    '[class*="subtitle-item--content"]',
  ],

  findRoot() {
    return firstMatch(document, this.ROOT_SELECTORS);
  },

  readLines(root) {
    const scope = root || document;
    const nodes = allMatches(scope, this.LINE_SELECTORS);
    if (nodes.length === 0) return ariaLiveFallback(scope);

    return nodes
      .map(node => {
        // Zoom splits name and text into labelled children, so prefer those
        // over the node's whole textContent (which would glue them together).
        const textEl = firstMatch(node, this.TEXT_SELECTORS);
        const nameEl = firstMatch(node, this.SPEAKER_SELECTORS);

        const text = clean(textEl ? textEl.textContent : node.textContent);
        if (!text) return null;

        return {
          key: lineKey(node),
          speaker: nameEl ? clean(nameEl.textContent) || null : null,
          text,
        };
      })
      .filter(Boolean);
  },

  captionsLikelyOff() {
    return !firstMatch(document, this.ROOT_SELECTORS);
  },
};

const ADAPTERS = [GOOGLE_MEET, TEAMS, ZOOM];

/**
 * Pick the adapter for the current page, or null if this isn't a supported
 * meeting surface.
 * @returns {CaptionAdapter|null}
 */
function getAdapter() {
  return ADAPTERS.find(a => a.matches()) || null;
}

// Namespace global — see the module-style note at the top of this file.
globalThis.PingMeetCaptions = {
  getAdapter,
  adapters: { GOOGLE_MEET, TEAMS, ZOOM },
  clean,
  LINE_ID_ATTR,
};
