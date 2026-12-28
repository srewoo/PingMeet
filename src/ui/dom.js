/**
 * Build DOM from data without innerHTML. Meeting titles, locations and names
 * are written by whoever sent the invite, so they only ever become text nodes.
 */

export const $ = id => document.getElementById(id);

/**
 * @param {string} tag
 * @param {Object} [props] class, on* handlers, dataset, or plain attributes.
 *        null, undefined and false leave the attribute off.
 * @param {...(Node|string|null|false)} children
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key in el && typeof value === 'boolean') el[key] = value;
    else el.setAttribute(key, value);
  }
  el.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return el;
}

export function clock(date) {
  return new Date(date).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** Invite descriptions are often HTML. Parsed inertly: nothing loads or runs. */
export function htmlToText(html) {
  const text = String(html || '');
  if (!/<[a-z/!]/i.test(text)) return text.trim();
  const doc = new DOMParser().parseFromString(
    text.replace(/<(br|\/p|\/div|\/li)[^>]*>/gi, '$&\n'),
    'text/html'
  );
  return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}
