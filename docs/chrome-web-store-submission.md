# Chrome Web Store — Privacy practices copy

Paste-ready text for the **Privacy practices** tab. Every declared permission needs
its own justification or the submission is blocked.

Keep this file in step with `manifest.json`. A justification that describes a
permission the code no longer exercises is a rejection risk, and so is a
permission declared without being used.

---

## Single purpose

> PingMeet reminds you about upcoming calendar meetings before they start, and
> helps you get into them on time. It reads your Google or Outlook calendar,
> alerts you shortly before each meeting with a notification, sound and a window
> containing the join link, and optionally extracts action items from a meeting's
> own on-screen captions after the call ends.

---

## Permission justifications

### `idle` — **the one currently blocking submission**

> Reminders are escalated when the user is unlikely to see a passive
> notification. `chrome.idle.queryState()` is called at the moment a meeting
> reminder fires to determine whether the screen is locked or the user has been
> away from the keyboard. When the state is "idle" or "locked", PingMeet repeats
> the alert sound once and forces the reminder window to open so it is waiting on
> screen when the user returns; when the state is "active", a quieter single
> notification is used instead. This is the difference between noticing a meeting
> and missing it after stepping away. The permission is only used to read this
> three-value presence state at reminder time — no activity, input or timing data
> is recorded, stored or transmitted. The user can turn the behaviour off with the
> "Louder, repeated alert when the screen is locked or you've been idle" setting.

Implemented in `src/background/notification-manager.js` (`getPresence()`, and the
`escalate` branch in the reminder path).

### `alarms`

> Meeting reminders must fire at an exact time, minutes or hours in the future,
> while the extension's service worker is not running. `chrome.alarms` schedules a
> wake-up per upcoming meeting, plus periodic calendar sync and a daily data
> cleanup sweep. Timers cannot be used instead, because an MV3 service worker is
> terminated after a few seconds of inactivity.

### `notifications`

> The core function of the extension is alerting the user before a meeting
> starts. Notifications are shown only for the user's own upcoming meetings and
> for the daily meeting summary the user has enabled.

### `storage`

> Stores the user's settings, their calendar connection, and locally cached
> upcoming events so reminders still fire when the calendar tab is closed or the
> network is unavailable. All of it stays on the user's machine; no server
> receives it.

### `tabs`

> Three uses. (1) Focus an existing meeting tab instead of opening a duplicate
> when the user clicks "Join meeting". (2) Confirm a meeting tab actually opened
> after a reminder, so a dismissed-and-forgotten reminder can be re-raised. (3) For
> the optional action-items feature, determine whether a Zoom or Teams meeting is
> open in the browser (capturable) or in the desktop app (not capturable). Tab URLs
> are inspected only for meeting hosts and are never stored or transmitted.

### `identity`

> Obtains an OAuth token for the Google Calendar API so upcoming events can be
> fetched reliably, rather than depending on a calendar tab being open. Only
> calendar and email scopes are requested.

### `offscreen`

> An MV3 service worker cannot play audio. An offscreen document is used solely
> to play the reminder chime and, if the user enables it, speak the meeting name.

### `downloads`

> Saves the weekly meeting-time report to a file when the user explicitly clicks
> to export it.

---

## Host permission justification

> `calendar.google.com`, `outlook.office.com`, `outlook.live.com` — read the
> user's upcoming events from an open calendar tab, which is the setup path that
> requires no OAuth configuration.
>
> `www.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`,
> `graph.microsoft.com`, `login.microsoftonline.com` — authenticate with and call
> the Google Calendar and Microsoft Graph APIs to fetch the user's events.
>
> `meet.google.com`, `*.zoom.us`, `*.zoom.com`, `teams.microsoft.com`,
> `teams.live.com` — detect that the user reached the meeting after a reminder,
> and, for the optional and separately-approved action-items feature, read the
> captions the meeting is already displaying on screen. Nothing is read on these
> sites unless the user has enabled the feature and approved that specific
> meeting.

---

## Remote code

**No, I am not using remote code.** All logic ships in the package. The optional
AI features send text to an API endpoint the user configures with their own key
and use the response as data; no code is fetched or executed.

---

## Data collected — disclosures

Select these categories:

| Category | Why |
|---|---|
| **Personally identifiable information** | The connected account's email address is stored to show which account is in use, and attendee email addresses appear in cached events. |
| **Authentication information** | OAuth tokens for Google / Microsoft are stored locally. |
| **Website content** | With the optional action-items feature enabled and per-meeting approval given, caption text is read from the meeting page. |
| **Personal communications** | Meeting captions are what participants said. Disclose this if the action-items feature ships enabled-capable — see the note below. |

Do **not** select: health information, financial information, location, web
history.

### Judgement calls to make before you certify

Two of these deserve your explicit decision rather than my default:

1. **Personal communications.** Caption text is participants' speech. I would
   disclose it. Under-disclosing a communications category is one of the more
   serious policy problems to be found in review, and the cost of disclosing is
   only that reviewers look more closely at a feature that is already off by
   default, consent-gated and self-deleting.

2. **"I do not sell or transfer user data to third parties, outside of the
   approved use cases."** The action-items feature transmits caption text to the
   AI provider the user configured with their own API key. That is a transfer to a
   third party. It is done at the user's direction to deliver the exact function
   they asked for, which is an approved use case — but it is a transfer, so
   confirm the certification wording still holds for your listing before ticking
   it, and make sure the store description names the behaviour as plainly as the
   privacy policy does.

The remaining certifications ("not used for purposes unrelated to the single
purpose", "not used to determine creditworthiness or for lending") hold without
qualification.

---

## Privacy policy URL

The extension ships `src/popup/privacy-policy.html`, which documents the caption
capture, the third-party AI transfer, and the retention and deletion rules. The
store listing needs this content at a **public URL** — an in-package file does not
satisfy the requirement. Host it and put that URL in the listing.
