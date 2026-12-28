/**
 * Pure helpers for the reminder and daily-summary windows, kept separate so
 * they are testable without booting a window.
 */

/**
 * URLSearchParams.get() already percent-decodes, so the value is parsed as-is.
 * Decoding it a second time corrupts any `%xx` inside the data (Teams join
 * URLs, encoded `authuser`, "50%" in a title).
 */
function readJsonParam(search, name) {
  const raw = new URLSearchParams(search).get(name);
  return raw ? JSON.parse(raw) : null;
}

/**
 * @param {string} search window.location.search
 * @returns {Object} the event
 * @throws {Error} when the payload is missing, malformed, or has no startTime
 */
export function parseEventParam(search) {
  const event = readJsonParam(search, 'event');
  if (!event) throw new Error('Invalid event data: missing event parameter');
  if (typeof event !== 'object' || !event.startTime) {
    throw new Error('Invalid event data: missing required field startTime');
  }
  return event;
}

/**
 * @param {string} search window.location.search
 * @returns {Array<Object>} today's events, or [] when none were passed
 */
export function parseEventsParam(search) {
  const events = readJsonParam(search, 'events');
  return Array.isArray(events) ? events : [];
}

export { webOpenableUrl } from '../utils/meeting-url.js';
