/**
 * Caption capture content script.
 *
 * Runs on Google Meet, and the Zoom / Teams WEB clients. Watches the page's own
 * live-caption DOM and streams finalised lines to the service worker, which
 * buffers them and asks the user's configured LLM for action items when the
 * meeting ends.
 *
 * What this deliberately does NOT do:
 *   - capture audio or video (no tabCapture, no getUserMedia, no recording)
 *   - enable captions on the user's behalf — that changes what other
 *     participants see, so it stays a human decision
 *   - run without explicit opt-in (see requestPermissionState below)
 *
 * NOTE ON MODULE STYLE: no `import` here. MV3 classic content scripts have no
 * ESM support and this repo has no bundler. caption-adapters.js is listed before
 * this file in the manifest and hands us `globalThis.PingMeetCaptions`.
 */

(() => {
  const NS = globalThis.PingMeetCaptions;
  if (!NS) {
    console.warn('PingMeet: caption adapters missing; capture disabled');
    return;
  }

  const adapter = NS.getAdapter();
  if (!adapter) return; // not a supported meeting surface

  /** How often to push buffered lines to the service worker. */
  const FLUSH_INTERVAL_MS = 10_000;

  /**
   * A caption line is treated as final once its text has stopped changing for
   * this long. Captions are progressive — text grows in place as speech is
   * recognised — so emitting immediately would produce overlapping fragments.
   */
  const LINE_SETTLE_MS = 2_500;

  /** Poll interval for the caption root appearing (user turns CC on late). */
  const ROOT_POLL_MS = 5_000;

  /** How often to re-ask on a page that isn't a call yet. */
  const RECHECK_MS = 60_000;

  /** Lines kept while the service worker is unreachable. */
  const MAX_PENDING = 2_000;

  const state = {
    enabled: false, // set only after the SW confirms opt-in
    meetingKey: null,
    observer: null,
    url: location.href,
    // key -> { text, speaker, lastChanged, sentText }
    lines: new Map(),
    pending: [], // finalised lines awaiting flush
    flushTimer: null,
    pollTimer: null,
    indicator: null,
    lastRoot: null,
  };

  // ==================== opt-in gate ====================

  /**
   * Ask the service worker whether capture is permitted for this meeting.
   *
   * Capture is off unless the user has both enabled the feature AND opted this
   * meeting in. We never infer consent from the fact that a meeting is open.
   */
  async function requestPermissionState() {
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'CAPTURE_PERMISSION_CHECK',
        platform: adapter.platform,
        url: location.href,
      });
      return response || { allowed: false };
    } catch {
      // Service worker asleep or extension reloading — stay off. Failing closed
      // is the only acceptable default for capturing conversation.
      return { allowed: false };
    }
  }

  // ==================== capture ====================

  function start(meetingKey) {
    if (state.enabled) return;
    state.enabled = true;
    state.meetingKey = meetingKey;

    showIndicator();
    attachObserver();

    state.flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
    // Captions may be switched on after the meeting starts, and the caption
    // container is recreated when toggled — so keep looking for it.
    state.pollTimer = setInterval(attachObserver, ROOT_POLL_MS);
  }

  /** @returns {Promise<void>} once the last lines have been delivered */
  async function stop() {
    if (!state.enabled) return;
    scan(); // changes the observer hasn't reported yet
    state.enabled = false;

    state.observer?.disconnect();
    state.observer = null;
    state.lastRoot = null;
    clearInterval(state.flushTimer);
    clearInterval(state.pollTimer);
    removeIndicator();

    // Commitments cluster at the end of a call, so don't drop the unsettled tail.
    finaliseAll();
    await flush(true);
    state.lines.clear();
    state.pending = [];
  }

  function attachObserver() {
    if (!state.enabled) return;

    const root = adapter.findRoot();
    if (!root) {
      updateIndicator('waiting');
      return;
    }
    // Already watching this exact node.
    if (root === state.lastRoot && state.observer) {
      updateIndicator('active');
      return;
    }

    state.observer?.disconnect();
    state.lastRoot = root;
    state.observer = new MutationObserver(scan);
    state.observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    updateIndicator('active');
    scan(); // capture whatever is already on screen
  }

  /**
   * Read the current caption lines and record changes.
   *
   * Keyed by element identity (see caption-adapters lineKey), so a line whose
   * text grows is UPDATED rather than duplicated.
   */
  function scan() {
    if (!state.enabled) return;

    let lines = [];
    try {
      lines = adapter.readLines(state.lastRoot) || [];
    } catch (error) {
      console.warn('PingMeet: caption read failed', error?.message);
      return;
    }

    const now = Date.now();
    for (const line of lines) {
      if (!line?.text) continue;
      const existing = state.lines.get(line.key);

      if (!existing) {
        state.lines.set(line.key, {
          text: line.text,
          speaker: line.speaker,
          lastChanged: now,
          sentText: '',
        });
      } else if (existing.text !== line.text) {
        existing.text = line.text;
        // A speaker label can arrive a beat after the text.
        existing.speaker = line.speaker || existing.speaker;
        existing.lastChanged = now;
      }
    }

    finaliseSettled(now);
  }

  /**
   * Queue the part of a line that hasn't been sent yet.
   *
   * Platforms keep appending to one node through a speaker's pauses, so a line
   * is never finished for good. If earlier words were corrected and the text no
   * longer lines up, send the whole thing: a repeat beats a gap.
   */
  function queueNewText(line) {
    const alreadySent = line.sentText && line.text.startsWith(line.sentText);
    const text = (alreadySent ? line.text.slice(line.sentText.length) : line.text).trim();
    line.sentText = line.text;
    if (text) {
      state.pending.push({ speaker: line.speaker || null, text, at: line.lastChanged });
    }
  }

  /** Queue lines that have stopped changing for now. */
  function finaliseSettled(now = Date.now()) {
    for (const line of state.lines.values()) {
      if (line.text === line.sentText) continue;
      if (now - line.lastChanged >= LINE_SETTLE_MS) queueNewText(line);
    }
  }

  /** Queue everything, ignoring the settle window. Used on teardown. */
  function finaliseAll() {
    for (const line of state.lines.values()) {
      if (line.text !== line.sentText) queueNewText(line);
    }
  }

  /** Forget nodes the page has removed, so a long call doesn't pile up. */
  function pruneLines() {
    if (state.lines.size < 500) return;
    const settled = [...state.lines].filter(([, line]) => line.text === line.sentText);
    for (const [key] of settled.slice(0, state.lines.size - 250)) state.lines.delete(key);
  }

  /** Send buffered lines to the service worker. */
  async function flush(final = false) {
    finaliseSettled();
    pruneLines();
    const batch = state.pending.splice(0, state.pending.length);
    if (batch.length === 0) return;

    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'CAPTION_SEGMENTS',
        meetingKey: state.meetingKey,
        platform: adapter.platform,
        url: location.href,
        segments: batch,
        final,
      });
      // Permission is gone: the pill must not keep claiming to read captions.
      if (reply?.revoked) await stop();
    } catch (error) {
      if (!chrome.runtime?.id) {
        // The extension was updated under this page; nobody is listening.
        await stop();
        return;
      }
      // Put them back so a sleeping service worker doesn't cost us the lines.
      state.pending = [...batch, ...state.pending].slice(-MAX_PENDING);
      console.warn('PingMeet: caption flush failed, will retry', error?.message);
    }
  }

  // ==================== visible indicator ====================

  /**
   * An always-visible pill while capture is running.
   *
   * Non-negotiable for a feature that reads what people say: the user must never
   * be unsure whether it is on. It also gives a one-click stop that does not
   * require finding the popup.
   */
  function showIndicator() {
    if (state.indicator) return;

    const pill = document.createElement('div');
    pill.id = 'pingmeet-capture-indicator';
    pill.setAttribute('role', 'status');
    pill.style.cssText = [
      'position:fixed',
      'bottom:16px',
      'left:16px',
      'z-index:2147483647',
      'display:flex',
      'align-items:center',
      'gap:8px',
      'padding:8px 12px',
      'border-radius:999px',
      'background:#14232c',
      'color:#fff',
      'font:500 12px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      'box-shadow:0 4px 12px rgba(0,0,0,.3)',
      'cursor:default',
      'user-select:none',
    ].join(';');

    const dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#34d399;flex:0 0 auto';

    const label = document.createElement('span');
    label.id = 'pingmeet-capture-label';
    label.textContent = 'PingMeet: reading captions';

    const stopBtn = document.createElement('button');
    stopBtn.textContent = 'Stop';
    stopBtn.style.cssText = [
      'all:unset',
      'cursor:pointer',
      'padding:8px 12px',
      'border-radius:999px',
      'background:rgba(255,255,255,.16)',
      'color:#fff',
      'font:500 11px/1.4 inherit',
    ].join(';');
    stopBtn.addEventListener('click', async () => {
      await stop();
      try {
        await chrome.runtime.sendMessage({
          type: 'CAPTURE_STOP_REQUESTED',
          meetingKey: state.meetingKey,
        });
      } catch {
        // best effort
      }
    });

    pill.append(dot, label, stopBtn);
    document.documentElement.appendChild(pill);
    state.indicator = { pill, dot, label };
  }

  function updateIndicator(mode) {
    if (!state.indicator) return;
    const { dot, label } = state.indicator;
    if (mode === 'waiting') {
      dot.style.background = '#fbbf24';
      label.textContent = 'PingMeet: turn on captions to capture';
    } else {
      dot.style.background = '#34d399';
      label.textContent = 'PingMeet: reading captions';
    }
  }

  function removeIndicator() {
    state.indicator?.pill.remove();
    state.indicator = null;
  }

  // ==================== lifecycle ====================

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'CAPTURE_START') {
      start(message.meetingKey);
      sendResponse({ started: true });
      return false;
    }
    if (message?.type === 'CAPTURE_STOP') {
      stop().then(() => sendResponse({ stopped: true }));
      return true; // answered once the last lines are in
    }
    if (message?.type === 'CAPTURE_STATUS') {
      sendResponse({
        active: state.enabled,
        platform: adapter.platform,
        captionsDetected: !!adapter.findRoot(),
        bufferedLines: state.pending.length,
      });
    }
    return false;
  });

  // Flush on the way out — leaving the call is exactly when the tail of the
  // conversation matters most.
  window.addEventListener('pagehide', () => {
    if (state.enabled) {
      finaliseAll();
      flush(true);
    }
  });

  // Ask whether we're allowed to run. Nothing is observed before this resolves.
  let recheckTimer = null;
  async function checkPermission() {
    clearTimeout(recheckTimer);
    const url = location.href;
    const result = await requestPermissionState();
    if (url !== location.href) return checkPermission(); // moved on while asking
    if (result?.allowed && result.meetingKey) {
      start(result.meetingKey);
    } else if (result?.reason === 'not_in_meeting') {
      // Teams on the web enters a call without changing its URL.
      recheckTimer = setTimeout(checkPermission, RECHECK_MS);
    }
  }
  checkPermission();

  // These are single-page apps: moving from one call to the next doesn't reload
  // this script, and permission for the first says nothing about the second.
  setInterval(async () => {
    if (location.href === state.url) return;
    const wasCall = state.url.split(/[?#]/)[0];
    state.url = location.href;
    if (wasCall === state.url.split(/[?#]/)[0]) return; // only the query changed
    await stop();
    await checkPermission();
  }, 1_000);
})();
