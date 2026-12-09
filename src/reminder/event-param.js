/**
 * Pure helpers for the reminder window, kept separate so they are testable
 * without booting the window.
 */

/**
 * Parse the event payload from the reminder window's query string.
 *
 * The background page writes `?event=${encodeURIComponent(JSON.stringify(e))}`.
 * URLSearchParams.get() already percent-decodes, so the value is parsed as-is.
 * Decoding it a second time corrupts any `%xx` inside the data (Teams join
 * URLs, encoded `authuser`, "50%" in a description) and breaks Join.
 *
 * @param {string} search window.location.search
 * @returns {Object} the event
 * @throws {Error} when the payload is missing, malformed, or has no startTime
 */
export function parseEventParam(search) {
  const raw = new URLSearchParams(search).get('event');
  if (!raw) throw new Error('Invalid event data: missing event parameter');

  const event = JSON.parse(raw);
  if (!event || typeof event !== 'object' || !event.startTime) {
    throw new Error('Invalid event data: missing required field startTime');
  }
  return event;
}

/**
 * Return the link normalised if a browser tab can open it (http/https),
 * otherwise null. tel:/sip:/javascript: and scheme-less values are rejected.
 *
 * @param {unknown} link
 * @returns {string|null}
 */
export function webOpenableUrl(link) {
  if (typeof link !== 'string' || !link.trim()) return null;
  try {
    const url = new URL(link.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
