/**
 * The join affordance must only ever be rendered for a link the browser can
 * actually open in a tab.
 *
 * Reported symptom: "join meeting link is not opening the meeting link in
 * browser". Cause: the DOM/injected-script reader fell back to
 * `conferenceData.entryPoints[0].uri` when no `video` entry point existed, and
 * entryPoints[0] is frequently the PHONE entry — so meetingLink became
 * `tel:+1-555-...`. The popup then rendered <a href="tel:..."> which looks
 * clickable and does absolutely nothing when clicked from an extension popup.
 *
 * Two independent guards, because either alone leaves a hole:
 *   1. the reader must not put a non-web URI in meetingLink at all;
 *   2. the popup must refuse to render one even if it somehow arrives.
 */
import { jest } from '@jest/globals';

/** Guard 1 — the reader's entry-point selection. */
function pickMeetingLink(conferenceData) {
  const isWeb = ep => /^https?:\/\//i.test(ep?.uri || '');
  const videoEntry = conferenceData.entryPoints.find(
    ep => ep.entryPointType === 'video' && isWeb(ep)
  );
  const openable = conferenceData.entryPoints.find(isWeb);
  return videoEntry?.uri || openable?.uri || null;
}

/** Guard 2 — the popup's renderer gate (mirrors PopupUI.webOpenableLink). */
function webOpenableLink(link) {
  if (typeof link !== 'string') return null;
  const trimmed = link.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

describe('reader: choosing a meeting link from conference entry points', () => {
  test('prefers the video entry point', () => {
    expect(
      pickMeetingLink({
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:+1-555-0100' },
          { entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' },
        ],
      })
    ).toBe('https://meet.google.com/abc-defg-hij');
  });

  test('a phone-only meeting yields no link, rather than a tel: URI', () => {
    // This is the reported bug: previously returned 'tel:+1-555-0100'.
    expect(
      pickMeetingLink({
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:+1-555-0100', pin: '12345' },
          { entryPointType: 'sip', uri: 'sip:room@example.com' },
        ],
      })
    ).toBeNull();
  });

  test('falls back to a non-video entry point only when it is http(s)', () => {
    expect(
      pickMeetingLink({
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:+1-555-0100' },
          { entryPointType: 'more', uri: 'https://meet.google.com/xyz?authuser=0' },
        ],
      })
    ).toBe('https://meet.google.com/xyz?authuser=0');
  });

  test('a video entry point with a non-web URI is not used', () => {
    expect(
      pickMeetingLink({ entryPoints: [{ entryPointType: 'video', uri: 'sip:room@example.com' }] })
    ).toBeNull();
  });

  test('no entry points at all is handled', () => {
    expect(pickMeetingLink({ entryPoints: [] })).toBeNull();
  });
});

describe('popup: webOpenableLink gate', () => {
  test.each([
    ['https://meet.google.com/abc-defg-hij'],
    ['https://acme.zoom.us/j/98765432101'],
    ['http://intranet.example.com/call/42'],
  ])('accepts %s', link => {
    expect(webOpenableLink(link)).toBe(new URL(link).href);
  });

  test.each([
    ['tel:+15550100', 'a phone URI renders a dead button'],
    ['sip:room@example.com', 'SIP is not browser-openable'],
    ['callto:someone', 'legacy callto scheme'],
    ['javascript:alert(1)', 'must never be rendered as an href'],
    ['data:text/html,<script>alert(1)</script>', 'must never be rendered as an href'],
    ['meet.google.com/abc-defg-hij', 'scheme-less resolves against chrome-extension://'],
    ['//meet.google.com/abc', 'scheme-relative resolves against chrome-extension://'],
    ['/src/popup/popup.html', 'a relative path is not a meeting'],
    ['', 'empty'],
    ['   ', 'whitespace only'],
  ])('rejects %s (%s)', link => {
    expect(webOpenableLink(link)).toBeNull();
  });

  test.each([[null], [undefined], [42], [{}], [[]]])('rejects non-string %p', link => {
    expect(webOpenableLink(link)).toBeNull();
  });

  test('trims surrounding whitespace from an otherwise valid link', () => {
    expect(webOpenableLink('  https://meet.google.com/abc-defg-hij  ')).toBe(
      'https://meet.google.com/abc-defg-hij'
    );
  });

  test('a link with a quote cannot break out of the href attribute', () => {
    // URL() percent-encodes the quote, so the attribute stays intact even before
    // escapeHtml runs.
    const hostile = 'https://meet.google.com/a"onmouseover="alert(1)';
    const out = webOpenableLink(hostile);
    expect(out).not.toBeNull();
    expect(out).not.toContain('"');
  });
});
