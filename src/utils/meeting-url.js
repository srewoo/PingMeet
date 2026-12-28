/**
 * Meeting URL helpers shared by reminders, join verification and capture.
 */

const HOSTS = {
  'google-meet': /(^|\.)meet\.google\.com$/,
  zoom: /(^|\.)zoom\.(us|com)$/,
  'ms-teams': /(^|\.)teams\.(microsoft|live)\.com$/,
  webex: /(^|\.)webex\.com$/,
  gotomeeting: /(^|\.)gotomeeting\.com$/,
  bluejeans: /(^|\.)bluejeans\.com$/,
};

function parse(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

/** @returns {string} platform id, or 'unknown' */
export function platformForUrl(url) {
  const host = parse(url)?.hostname.toLowerCase();
  if (!host) return 'unknown';
  const hit = Object.entries(HOSTS).find(([, re]) => re.test(host));
  return hit ? hit[0] : 'unknown';
}

export function isMeetingUrl(url) {
  return platformForUrl(url) !== 'unknown';
}

/**
 * The meeting identifier inside a join URL, so a calendar link and the tab it
 * turned into still match after the provider rewrites the URL.
 * @returns {string|null}
 */
export function extractMeetingCode(url) {
  if (!url) return null;
  const str = String(url);

  const meet = str.match(/meet\.google\.com\/([a-z]{3,}-[a-z]{3,}-[a-z]{3,})/i);
  if (meet) return `meet:${meet[1].toLowerCase()}`;

  // /j/<id>, /s/<id>, /w/<id>, /wc/<id>/join and /wc/join/<id>
  const zoom = str.match(/zoom\.(?:us|com)\/(?:j|s|w|wc)\/(?:join\/)?(\d{9,})/i);
  if (zoom) return `zoom:${zoom[1]}`;

  const teams = str.match(/19(?:%3a|:)meeting_([A-Za-z0-9-]+)/i);
  if (teams) return `teams:${teams[1].toLowerCase()}`;

  return null;
}

/** Is `tabUrl` a tab showing the meeting behind `link`? */
export function isSameMeeting(tabUrl, link) {
  const tab = parse(tabUrl);
  const target = parse(link);
  if (!tab || !target) return false;

  const wanted = extractMeetingCode(link);
  if (wanted) return extractMeetingCode(tabUrl) === wanted;

  // No recognisable code. Require the same host and the most specific path
  // segment, since a generic first segment ("meet", "join") matches any call.
  if (tab.hostname.toLowerCase() !== target.hostname.toLowerCase()) return false;
  const key = target.pathname
    .split('/')
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)[0];
  if (!key || key.length < 3) return false;
  return tab.pathname.toLowerCase().includes(key.toLowerCase());
}

/** http(s) links only: tel:, sip: and javascript: can't be opened as a tab. */
export function webOpenableUrl(link) {
  if (typeof link !== 'string') return null;
  const url = parse(link.trim());
  return url && (url.protocol === 'https:' || url.protocol === 'http:') ? link.trim() : null;
}
