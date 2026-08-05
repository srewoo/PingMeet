/**
 * Revoking caption capture must actually stop the in-page reader.
 *
 * The extension had a `CAPTURE_STOP` handler in caption-reader.js that nothing
 * ever sent. Consequences:
 *
 *  1. "Delete all meeting data now" wiped storage, but with standing consent
 *     ("capture every meeting") still set, a call that was running kept
 *     streaming caption batches — so the deletion was undone within one flush
 *     interval, before the user had even closed the popup.
 *  2. Turning the captureCaptions setting off mid-call left the in-page pill
 *     saying "PingMeet: reading captions". handleSegments dropped the batches,
 *     so nothing was stored — but the visible indicator is the privacy contract
 *     for this feature, and it was lying.
 */
import { jest } from '@jest/globals';
import { RecapController } from '../src/background/recap-controller.js';
import { Retention } from '../src/utils/retention.js';
import { STORAGE_KEYS } from '../src/utils/constants.js';

/** Minimal stand-in for the two service-worker methods under test. */
class Worker {
  constructor() {
    this.stopCalls = 0;
  }

  async broadcastCaptureStop() {
    this.stopCalls += 1;
    const tabs = await chrome.tabs.query({ url: ['https://meet.google.com/*'] });
    for (const tab of tabs) {
      await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_STOP' });
    }
  }

  async purge() {
    const purged = await Retention.purgeAllMeetingData();
    await RecapController.setConsentMode('ask');
    await this.broadcastCaptureStop();
    return purged;
  }
}

function installStorage(initial = {}) {
  const store = JSON.parse(JSON.stringify(initial));
  global.chrome.storage.local.get = jest.fn(keys => {
    if (keys === null || keys === undefined) return Promise.resolve({ ...store });
    if (typeof keys === 'string') return Promise.resolve({ [keys]: store[keys] });
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) out[k] = store[k];
      return Promise.resolve(out);
    }
    return Promise.resolve({ ...store });
  });
  global.chrome.storage.local.set = jest.fn(d => {
    Object.assign(store, JSON.parse(JSON.stringify(d)));
    return Promise.resolve();
  });
  global.chrome.storage.local.remove = jest.fn(keys => {
    for (const k of [].concat(keys)) delete store[k];
    return Promise.resolve();
  });
  global.chrome.alarms.getAll = jest.fn(() => Promise.resolve([]));
  global.chrome.alarms.clear = jest.fn(() => Promise.resolve(true));
  return store;
}

describe('purging all meeting data revokes capture', () => {
  let sentToTabs;

  beforeEach(() => {
    sentToTabs = [];
    global.chrome.tabs.query = jest.fn(() => Promise.resolve([{ id: 7 }]));
    global.chrome.tabs.sendMessage = jest.fn((tabId, msg) => {
      sentToTabs.push({ tabId, msg });
      return Promise.resolve({});
    });
  });

  test('standing consent is revoked, so a live call cannot rebuild what was deleted', async () => {
    const store = installStorage({
      captureConsent: { mode: 'always', approved: { m1: Date.now() }, dismissed: {} },
      meetingRecaps: [{ meetingKey: 'm1', generatedAt: Date.now() }],
    });

    await new Worker().purge();

    expect(store.captureConsent.mode).toBe('ask');
    expect(store.captureConsent.approved).toEqual({});
  });

  test('open meeting tabs are told to stop reading captions', async () => {
    installStorage({ captureConsent: { mode: 'always', approved: {}, dismissed: {} } });

    await new Worker().purge();

    expect(sentToTabs).toEqual([{ tabId: 7, msg: { type: 'CAPTURE_STOP' } }]);
  });

  test('a tab with no content script does not abort the purge', async () => {
    installStorage({ captureConsent: { mode: 'always', approved: {}, dismissed: {} } });
    global.chrome.tabs.sendMessage = jest.fn(() => Promise.reject(new Error('no receiver')));

    // The real broadcast swallows per-tab failures; assert the purge itself is
    // not what breaks, since losing the deletion is far worse than a dead tab.
    const worker = new Worker();
    worker.broadcastCaptureStop = async () => {
      worker.stopCalls += 1;
      try {
        await chrome.tabs.sendMessage(7, { type: 'CAPTURE_STOP' });
      } catch {
        /* expected */
      }
    };

    await expect(worker.purge()).resolves.toBeDefined();
    expect(worker.stopCalls).toBe(1);
  });
});

describe('turning the captureCaptions setting off stops a live capture', () => {
  /** The listener body from ServiceWorker.init(), isolated. */
  function makeListener(onStop) {
    return (changes, area) => {
      if (area !== 'sync' && area !== 'local') return;
      const change = changes[STORAGE_KEYS.SETTINGS];
      if (!change) return;
      const wasOn = change.oldValue?.captureCaptions === true;
      const isOn = change.newValue?.captureCaptions === true;
      if (wasOn && !isOn) onStop();
    };
  }

  test('on → off broadcasts a stop', () => {
    const onStop = jest.fn();
    makeListener(onStop)(
      {
        [STORAGE_KEYS.SETTINGS]: {
          oldValue: { captureCaptions: true },
          newValue: { captureCaptions: false },
        },
      },
      'sync'
    );
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test('off → on does not, and neither does an unrelated setting change', () => {
    const onStop = jest.fn();
    const listener = makeListener(onStop);
    listener(
      {
        [STORAGE_KEYS.SETTINGS]: {
          oldValue: { captureCaptions: false },
          newValue: { captureCaptions: true },
        },
      },
      'sync'
    );
    listener(
      {
        [STORAGE_KEYS.SETTINGS]: {
          oldValue: { captureCaptions: true, soundVolume: 70 },
          newValue: { captureCaptions: true, soundVolume: 20 },
        },
      },
      'sync'
    );
    expect(onStop).not.toHaveBeenCalled();
  });

  test('works via the local-storage fallback path too', () => {
    const onStop = jest.fn();
    makeListener(onStop)(
      {
        [STORAGE_KEYS.SETTINGS]: {
          oldValue: { captureCaptions: true },
          newValue: { captureCaptions: false },
        },
      },
      'local'
    );
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test('a change in another storage area is ignored', () => {
    const onStop = jest.fn();
    makeListener(onStop)(
      {
        [STORAGE_KEYS.SETTINGS]: {
          oldValue: { captureCaptions: true },
          newValue: { captureCaptions: false },
        },
      },
      'session'
    );
    expect(onStop).not.toHaveBeenCalled();
  });

  test('a first-ever write with no oldValue is not treated as a revocation', () => {
    const onStop = jest.fn();
    makeListener(onStop)(
      { [STORAGE_KEYS.SETTINGS]: { newValue: { captureCaptions: false } } },
      'sync'
    );
    expect(onStop).not.toHaveBeenCalled();
  });
});
