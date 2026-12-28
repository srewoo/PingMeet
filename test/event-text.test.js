let T;
const now = new Date(2026, 11, 28, 11, 0);
const local = iso => {
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const when = (text, opts = {}) => {
  const r = T.parseWhen(text, { now, locale: 'en-US', ...opts });
  return r && [local(r.startTime), r.endTime && local(r.endTime)];
};

beforeAll(async () => {
  await import('../src/content/event-text.js');
  T = globalThis.PingMeetText;
});

describe('dates and times in calendar labels', () => {
  test.each([
    ['10am to 11:30am, Planning, December 29, 2026', '2026-12-29 10:00', '2026-12-29 11:30'],
    ['Kickoff, January 4, 3:00 PM', '2027-01-04 15:00', null],
    ['Review, 15 January 2027, 14:00', '2027-01-15 14:00', null],
    ['Marketing 10 sync, 4:00 PM, December 30', '2026-12-30 16:00', null],
    ['1:1 with Sam, 3:00 PM, December 29, 2026', '2026-12-29 15:00', null],
    ['Dec 15 recap, 2pm to 3pm, December 29, 2026', '2026-12-29 14:00', '2026-12-29 15:00'],
    ['11 – 12:30pm, Lunch, Dec 29', '2026-12-29 11:00', '2026-12-29 12:30'],
    ['Deploy, 11:30 PM to 12:30 AM, December 29, 2026', '2026-12-29 23:30', '2026-12-30 00:30'],
    ['Reunión, 5 de enero de 2027, 9:30', '2027-01-05 09:30', null],
    ['Besprechung, 29. Dezember 2026, 14:00 bis 15:00', '2026-12-29 14:00', '2026-12-29 15:00'],
    ['Sync, 12/29/2026, 9:15 AM', '2026-12-29 09:15', null],
  ])('%s', (text, start, end) => {
    expect(when(text)).toEqual([start, end]);
  });

  test('a time with no date is not guessed', () => {
    expect(when('Standup 9:00 AM')).toBeNull();
    expect(when('Standup 9:00 AM', { day: new Date(2026, 11, 30) })[0]).toBe('2026-12-30 09:00');
  });

  test('an all-day event has no time, so it is skipped', () => {
    expect(when('Holiday, All day, December 29, 2026')).toBeNull();
  });
});

describe('titles, links and page data', () => {
  test('the title is the first part that is not a time or date', () => {
    expect(T.titleFromLabel('10am to 11am, Planning, Priya, December 29, 2026')).toBe('Planning');
    expect(T.titleFromLabel('Kickoff, January 4, 3:00 PM')).toBe('Kickoff');
  });

  test('an event never borrows its neighbour’s join link', () => {
    document.body.innerHTML = `<div><div id="a">Focus</div>
      <div id="b"><a href="https://acme.zoom.us/j/98765432100">Zoom</a></div></div>`;
    expect(T.meetingLinkIn(document.getElementById('a'))).toBeNull();
    expect(T.meetingLinkIn(document.getElementById('b'))).toContain('98765432100');
  });

  test('page-supplied events cannot choose their source or a non-meeting link', () => {
    const [e] = T.sanitizePageEvents(
      [
        {
          title: 'X',
          startTime: '2026-12-29T10:00:00Z',
          meetingLink: 'https://evil.example/login',
          source: 'google-api',
        },
      ],
      'google-dom'
    );
    expect(e).toMatchObject({ source: 'google-dom', meetingLink: null });
    expect(T.sanitizePageEvents([{ title: 'Holiday', startTime: '2026-12-29' }], 'x')).toEqual([]);
  });

  test('messages need the right window, origin and token', () => {
    const data = { type: 'PINGMEET_REACT_STATE', channel: 'secret' };
    const ok = { source: window, origin: location.origin, data };
    expect(T.isFromOurPageScript(ok, 'secret')).toBe(true);
    expect(T.isFromOurPageScript({ ...ok, source: {} }, 'secret')).toBe(false);
    expect(T.isFromOurPageScript({ ...ok, origin: 'https://evil.example' }, 'secret')).toBe(false);
    expect(T.isFromOurPageScript(ok, 'other')).toBe(false);
  });
});
