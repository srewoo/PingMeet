/**
 * Reads a meeting's title, date and times out of calendar label text such as
 * "10am to 11:30am, Planning, December 29, 2026".
 *
 * Classic content script, so it hands over a global instead of an export.
 *
 * The rule throughout: return null rather than guess. A reminder at the wrong
 * time costs more trust than a missing one from the fallback reader.
 */
(() => {
  // en, es, fr, de, it, pt, indexed by month.
  const MONTHS = [
    'january enero janvier januar gennaio janeiro',
    'february febrero février februar febbraio fevereiro',
    'march marzo mars märz março',
    'april abril avril aprile',
    'may mayo mai maggio maio',
    'june junio juin juni giugno junho',
    'july julio juillet juli luglio julho',
    'august agosto août',
    'september septiembre septembre settembre setembro',
    'october octubre octobre oktober ottobre outubro',
    'november noviembre novembre novembro',
    'december diciembre décembre dezember dicembre dezembro',
  ].map(names => names.split(' '));

  /** Whole month names or their 3-4 letter forms, so "Marketing" isn't March. */
  function monthIndex(word) {
    const w = word.toLowerCase();
    if (w.length < 3) return -1;
    return MONTHS.findIndex(names =>
      names.some(n => n === w || (w.length <= 4 && n.length > w.length && n.startsWith(w)))
    );
  }

  function makeDate(year, month, day) {
    const d = new Date(year, month, day);
    return d.getFullYear() === year && d.getMonth() === month && d.getDate() === day ? d : null;
  }

  /** No year in the label: take whichever makes the date nearest to now. */
  function nearestYear(month, day, now) {
    const options = [-1, 0, 1]
      .map(offset => makeDate(now.getFullYear() + offset, month, day))
      .filter(Boolean)
      .sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
    return options[0] || null;
  }

  function parseDate(text, now = new Date(), locale = navigator.language || 'en-US') {
    const iso = text.match(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/);
    if (iso) return makeDate(+iso[1], +iso[2] - 1, +iso[3]);

    const found = [];
    const add = (word, day, year) => {
      const month = monthIndex(word);
      if (month < 0) return;
      const date = year ? makeDate(+year, month, +day) : nearestYear(month, +day, now);
      if (date) found.push({ date, hasYear: !!year });
    };
    // "December 29, 2026" / "Dec 29"
    const monthFirst =
      /(?<!\p{L})(\p{L}{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d:])(?:,?\s+(\d{4})(?![\d:]))?/gu;
    // "29 December 2026" / "29. Dezember" / "29 de diciembre de 2026"
    const dayFirst =
      /(?<![\d:])(\d{1,2})\.?\s+(?:de\s+)?(\p{L}{3,})\.?(?:,?\s+(?:de\s+)?(\d{4})(?![\d:]))?/gu;
    for (const m of text.matchAll(monthFirst)) add(m[1], m[2], m[3]);
    for (const m of text.matchAll(dayFirst)) add(m[2], m[1], m[3]);

    if (found.length) {
      // Titles contain dates too ("Dec 15 recap"). Labels spell the real one
      // with a year, or put it last.
      return (found.find(f => f.hasYear) || found[found.length - 1]).date;
    }

    // Numeric dates need a year: "1/2" in a title is a fraction, not January.
    const numeric = text.match(/(?<![\d/])(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?![\d/])/);
    if (numeric) {
      const [a, b] = [+numeric[1], +numeric[2]];
      const year = numeric[3].length === 2 ? 2000 + +numeric[3] : +numeric[3];
      return locale.startsWith('en-US')
        ? makeDate(year, a - 1, b) || makeDate(year, b - 1, a)
        : makeDate(year, b - 1, a) || makeDate(year, a - 1, b);
    }
    return null;
  }

  const MERIDIEM = '([ap])\\.?\\s?m\\b\\.?';
  const CLOCK = `(\\d{1,2})(?:[:.](\\d{2}))?\\s*${MERIDIEM}|(\\d{1,2})[:h](\\d{2})(?!\\d)`;
  const JOINER = '\\s*(?:to|until|till|bis|à|a|al|–|—|-)\\s*';

  /** @returns {number|null} minutes since midnight */
  function minutes(hour, minute, meridiem) {
    let h = +hour;
    const m = +(minute || 0);
    if (m > 59) return null;
    if (meridiem) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0);
    } else if (h > 23) return null;
    return h * 60 + m;
  }

  const fromGroups = g => (g[2] ? minutes(g[0], g[1], g[2]) : minutes(g[3], g[4]));

  function parseTimes(text) {
    const range = text.match(new RegExp(`(?<![\\d:.])(?:${CLOCK})${JOINER}(?:${CLOCK})`, 'i'));
    if (range) {
      const start = fromGroups(range.slice(1, 6));
      const end = fromGroups(range.slice(6, 11));
      if (start !== null && end !== null) return { start, end };
    }

    // "10 - 11:30am": the first time borrows the second one's am/pm.
    const shared = text.match(
      new RegExp(
        `(?<![\\d:.])(\\d{1,2})(?::(\\d{2}))?${JOINER}(\\d{1,2})(?::(\\d{2}))?\\s*${MERIDIEM}`,
        'i'
      )
    );
    if (shared) {
      const end = minutes(shared[3], shared[4], shared[5]);
      let start = minutes(shared[1], shared[2], shared[5]);
      // "11 - 12:30pm" starts in the morning.
      if (start !== null && end !== null && start > end) start -= 12 * 60;
      if (start !== null && start >= 0 && end !== null) return { start, end };
    }

    // A clear am/pm time beats a bare one, so "1:1 with Sam, 3:00 PM" is 3 PM.
    const single =
      text.match(new RegExp(`(?<![\\d:.])(\\d{1,2})(?:[:.](\\d{2}))?\\s*${MERIDIEM}`, 'i')) ||
      text.match(/(?<![\d:.])(\d{1,2})[:h](\d{2})(?!\d)/i);
    if (!single) return null;
    const start = minutes(single[1], single[2], single[3]);
    return start === null ? null : { start, end: null };
  }

  const at = (day, mins) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, mins).toISOString();

  /**
   * @param {string} text
   * @param {Object} [opts]
   * @param {Date|null} [opts.day] the day the element sits under, used when the
   *        text names none
   * @param {Date} [opts.now]
   * @param {string} [opts.locale]
   * @returns {{startTime: string, endTime: string|null}|null} null without both
   *          a date and a time, which also excludes all-day events
   */
  function parseWhen(text, { day = null, now, locale } = {}) {
    if (!text) return null;
    const date = parseDate(text, now, locale) || day;
    const times = parseTimes(text);
    if (!date || !times) return null;
    let end = times.end;
    if (end !== null && end <= times.start) end += 24 * 60; // runs past midnight
    return { startTime: at(date, times.start), endTime: end === null ? null : at(date, end) };
  }

  /** First comma-separated part that isn't itself a time or a date. */
  function titleFromLabel(label) {
    const parts = String(label || '')
      .split(',')
      .map(p => p.trim())
      .filter(Boolean);
    const isWhen = part => {
      const rest = part
        .replace(new RegExp(CLOCK, 'gi'), '')
        .replace(/\b(from|to|until|all day|\d{1,4})\b/gi, '')
        .replace(/\p{L}+/gu, w => (monthIndex(w) >= 0 || /day$/i.test(w) ? '' : w))
        .replace(/[\s–—:.-]/g, '');
      return rest === '';
    };
    const title = parts.find(p => !isWhen(p));
    return title ? title.slice(0, 200) : null;
  }

  /** Google packs a grid column's date into data-datekey. */
  function dayFromDateKey(raw, now = new Date()) {
    const key = parseInt(raw, 10);
    if (!Number.isFinite(key)) return null;
    const date = makeDate((key >> 9) + 1970, ((key >> 5) & 15) - 1, key & 31);
    // Undocumented encoding: distrust it if it lands anywhere implausible.
    return date && Math.abs(date - now) < 400 * 24 * 3600_000 ? date : null;
  }

  const LINK_PATTERNS = [
    /https?:\/\/meet\.google\.com\/[a-z-]+/i,
    /https?:\/\/(?:[\w-]+\.)?zoom\.(?:us|com)\/(?:j|w|wc|s)\/\d+[^\s"'<>]*/i,
    /https?:\/\/teams\.(?:microsoft|live)\.com\/(?:l\/(?:meetup-join|meeting)|meet)[^\s"'<>]*/i,
    /https?:\/\/(?:[\w-]+\.)*webex\.com\/[^\s"'<>]+/i,
    /https?:\/\/(?:www\.)?gotomeeting\.com\/join\/\d+/i,
    /https?:\/\/(?:[\w-]+\.)?slack\.com\/huddle\/[^\s"'<>]*/i,
    /https?:\/\/bluejeans\.com\/\d+/i,
    /https?:\/\/meet\.jit\.si\/[^\s"'<>]+/i,
  ];

  /**
   * Join link inside this element only. Looking at the parent as well handed
   * events in a day column their neighbour's link.
   */
  function meetingLinkIn(el) {
    const candidates = [
      ...[el, ...el.querySelectorAll('a[href]')].map(a => a.href).filter(Boolean),
      el.textContent || '',
      el.getAttribute('aria-label') || '',
    ];
    for (const text of candidates) {
      for (const pattern of LINK_PATTERNS) {
        const match = String(text).match(pattern);
        if (match) return match[0];
      }
    }
    return null;
  }

  /**
   * Events handed over by the page's own scripts. Everything is re-typed and
   * re-labelled: the page doesn't get to choose the source or send markup.
   */
  function sanitizePageEvents(events, source) {
    if (!Array.isArray(events)) return [];
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);
    return events.slice(0, 200).flatMap(raw => {
      const title = str(raw?.title, 300);
      const start = new Date(raw?.startTime);
      // A bare date is an all-day event, not a meeting at midnight UTC.
      if (!title || !/T\d/.test(String(raw.startTime)) || Number.isNaN(start.getTime())) return [];
      const end = new Date(raw.endTime);
      const link = str(raw.meetingLink, 2000);
      return [
        {
          id: str(raw.id, 300) || `${source}-${title}-${start.toISOString()}`,
          title,
          startTime: start.toISOString(),
          endTime: raw.endTime && !Number.isNaN(end.getTime()) ? end.toISOString() : null,
          description: str(raw.description, 5000),
          location: str(raw.location, 500),
          meetingLink: link && LINK_PATTERNS.some(p => p.test(link)) ? link : null,
          status: str(raw.status, 40),
          attendees: [],
          source,
        },
      ];
    });
  }

  /** Same page, same origin, and carrying the token this script handed out. */
  function isFromOurPageScript(event, channel) {
    return (
      event.source === window &&
      event.origin === location.origin &&
      event.data?.channel === channel &&
      typeof event.data?.type === 'string'
    );
  }

  /** @returns {string} the token the injected script must echo */
  function injectPageScript() {
    const channel = crypto.randomUUID();
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('src/content/injected-script.js');
    script.dataset.channel = channel;
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
    return channel;
  }

  globalThis.PingMeetText = {
    parseWhen,
    titleFromLabel,
    dayFromDateKey,
    meetingLinkIn,
    sanitizePageEvents,
    isFromOurPageScript,
    injectPageScript,
  };
})();
