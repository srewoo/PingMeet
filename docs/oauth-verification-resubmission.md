# Google OAuth Verification — Resubmission Pack

Project **77484681356** (`pingmeeting-srewoo`). The previous request was closed on
2026-09-10 as an administrative timeout: no response for 90 days. Nothing in the app
was found non-compliant, so this is a fresh submission rather than an appeal.

The single substantive change since then: the consent screen still lists
`.../auth/calendar` (full read/write on every calendar), which the extension no longer
requests. `manifest.json:19-23` and `src/utils/calendar-api.js:43-46` agree on a
narrower set. Fix that before resubmitting — a scope you don't use is the easiest thing
for a reviewer to reject you on.

---

## 1. Console cleanup

Google Cloud Console -> project `pingmeeting-srewoo` -> APIs & Services.

### 1.1 Data access (scopes)

Remove:

- `https://www.googleapis.com/auth/calendar`

Keep exactly these three:

| Scope | Sensitivity |
|---|---|
| `https://www.googleapis.com/auth/calendar.events` | Sensitive |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | Sensitive |
| `https://www.googleapis.com/auth/userinfo.email` | Non-sensitive |

All three are *sensitive* at worst, never *restricted*. That means no CASA third-party
security assessment and no annual assessment fee. Do not add any Gmail or Drive scope
later without re-reading this line.

### 1.2 Branding -- BLOCKED, needs a domain you own

The Console's **Branding -> View issues** panel lists three findings from the last
review. All three are the same root problem, and none can be fixed from inside Console:

1. `https://sharaj.pages.dev/pingmeet` "is not registered to you."
2. That home page "does not include a link to your privacy policy."
3. `https://srewoo.github.io/PingMeet/src/popup/privacy-policy.html` "is not a valid
   domain."

Both `pages.dev` and `github.io` are shared hosting domains on the Public Suffix List.
You control a path on them, not the registrable domain, so Search Console cannot certify
either as "registered to you" -- which is precisely what Google is asking for. No amount
of re-verifying will clear findings 1 and 3 on these hosts.

**The fix is a real domain.** Register one (e.g. `pingmeet.app`), then:

- verify it in Search Console under **srewoo@gmail.com** -- the same account that owns
  this Cloud project;
- add it under **Authorised domains** in Console;
- host **both** the home page and the privacy policy on it. They must share the domain;
  the current split across `pages.dev` and `github.io` fails on its own;
- link the privacy policy **from** the home page. `index.html` already has the link, but
  it points at the relative path `src/popup/privacy-policy.html`, which only resolves if
  the whole repo is served. Make it an absolute URL on the new domain;
- set **Application home page** and **Application privacy policy link** in Console to the
  new URLs.

Also worth changing while you are here:

- **App name** currently reads `PingMeet-srewoo`. This string is what users see on the
  consent screen. Set it to `PingMeet` to match the extension and the Store listing.
- **User support email:** srewoo@gmail.com -- correct, leave it.
- **App logo:** already uploaded, matches the extension icon. Leave it.

### 1.3 Publishing status

Set to **In production**. A submission from "Testing" is not reviewable.

---

## 2. Per-scope justifications (paste-ready)

Google's form asks what the *user* sees, not what the permission does. Each answer below
names a feature a reviewer can find in the demo video.

### `calendar.events`

> PingMeet is a meeting-reminder extension. It reads the user's upcoming events so it can
> fire a desktop notification, sound and countdown window shortly before each meeting
> starts, and so the popup can show the next meeting with a one-click join link. Read
> access alone is not sufficient: two user-initiated actions write back. "Create Event" in
> the popup creates a calendar event, optionally with a Google Meet link. "Decline" on a
> listed meeting sets the user's own attendee response to declined on that event. Both are
> triggered only by an explicit click and act only on the event the user selected. The
> extension never modifies events on its own, and never touches other attendees' responses.

### `calendar.calendarlist.readonly`

> Most users keep several calendars on one account, and want reminders from some of them
> but not all. PingMeet shows a calendar picker in Settings so the user chooses which
> calendars to watch. This scope is used solely to list the calendars on the account so
> they can be displayed as checkboxes; it reads calendar names and IDs and cannot read
> event contents. Without it the extension can only watch the primary calendar, which
> silently drops reminders for anyone whose work meetings live on a secondary calendar.

### `userinfo.email`

> The extension displays the connected account's email address in the popup so the user can
> confirm which of their accounts is connected, and can tell two accounts apart when
> switching. The address is stored in local browser storage and displayed in the UI only.
> It is never transmitted anywhere -- PingMeet operates no servers.

---

## 3. Limited Use statement

Required for sensitive scopes, and a frequent rejection cause when missing. Added to
`src/popup/privacy-policy.html` under **Google API Services User Data Policy**. It
carries the verbatim adherence sentence, a scope-by-scope table, and the transfer
disclosure below.

---

## 4. Disclose the AI transfer -- do not hide it

`src/utils/ai-insights.js:585` builds a daily summary prompt containing event **titles**,
start times, durations and attendee counts, and `src/utils/llm-client.js` sends it to a
third-party AI provider (OpenAI, Anthropic, Google AI, or a custom endpoint).

Event titles are Google user data. Sending them to a third party is a transfer under
Limited Use, and it is the one part of this submission that can go wrong badly if
handled carelessly. What makes it defensible, and what the submission must state plainly:

- the feature is **off by default** and opt-in;
- it runs only when the user supplies **their own API key**, so the user chooses the
  recipient and holds the commercial relationship;
- the request goes **browser -> provider** directly, with no PingMeet server in the path;
- it is **prominently described** in the privacy policy and in the settings UI.

Say all of this in the submission notes. An undisclosed transfer discovered later is a
suspension, not a rejection.

---

## 5. Demo video shot list

Unlisted YouTube, no edits that cut away from the screen, English narration or captions.
Most resubmissions stall here. Google needs to see the OAuth screen and then each granted
scope actually doing something.

1. **Fresh install.** `chrome://extensions` in developer mode, load PingMeet, show the
   extension ID and confirm no account is connected.
2. **The consent screen, unskipped.** Click Connect -> Google. Hold on the Google consent
   screen long enough to read it, and say out loud which scopes are listed. This shot is
   the one reviewers rewind to; do not speed it up.
3. **`userinfo.email` in use.** Back in the popup, point at the connected account address.
4. **`calendar.calendarlist.readonly` in use.** Open Settings, show the calendar picker
   listing several calendars, tick and untick one.
5. **`calendar.events` reading.** Show the upcoming meetings list. Then show a reminder
   actually firing: notification, sound, countdown window, and the join button.
6. **`calendar.events` writing, part one.** Use Create Event in the popup. Then switch to
   calendar.google.com and show the event that appeared.
7. **`calendar.events` writing, part two.** Click Decline on a listed meeting. Show in
   Google Calendar that only the user's own response changed.
8. **AI Insights, opt-in.** Show the feature switched off by default, the key field empty,
   and the disclosure text. Enable it with a key and show the summary. State on camera
   that titles and times go to the chosen provider.
9. **Revocation.** Disconnect in the extension, and show the grant gone from
   myaccount.google.com/permissions.

---

## 6. Pre-submit checklist

- [ ] `auth/calendar` removed from the consent screen
- [ ] Exactly three scopes listed, matching `manifest.json:19-23`
- [ ] Real domain registered and verified in Search Console under srewoo@gmail.com
- [ ] Domain added under Authorised domains in Console
- [ ] Home page AND privacy policy both hosted on that one domain over HTTPS
- [ ] Home page links to the privacy policy with an absolute URL
- [ ] Limited Use statement present in the published policy
- [ ] App name changed from `PingMeet-srewoo` to `PingMeet`
- [ ] App logo uploaded, publishing status In production
- [ ] Demo video unlisted and playable in an incognito window
- [ ] Per-scope justifications pasted from section 2
- [ ] AI transfer disclosed in the submission notes

## 7. After you submit

The 90-day silence is what killed the last attempt. Google replies to the **project's
support email**, not necessarily a personal inbox -- confirm who receives it and set a
reminder to check weekly. Sensitive-scope review typically runs three to six weeks, most
of it spent in back-and-forth over the video and the justifications. Answer within days;
the clock that closed the last ticket is still running on this one.
