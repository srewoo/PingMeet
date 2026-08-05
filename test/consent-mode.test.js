/**
 * Standing consent ("capture every meeting") must be as reversible as it is
 * grantable.
 *
 * It used to be settable ONLY from a checkbox on the in-call prompt, and nothing
 * anywhere set it back to 'ask' — so a user who ticked it once had no way to
 * return to being asked short of disabling the whole feature or deleting all
 * their data. A consent control that only travels one way is a bug.
 *
 * Withdrawing it also has to stop the calls that were relying on it, and only
 * those: a meeting approved individually is a separate decision and must keep
 * running.
 */
import { jest } from '@jest/globals';
import { RecapController } from '../src/background/recap-controller.js';

function installStorage(initial = {}, settings = { captureCaptions: true }) {
  // The feature also requires a configured LLM, so every scenario here has one
  // unless it is explicitly overridden — otherwise every verdict would come back
  // 'no_api_key' and the consent logic would never be reached.
  const store = JSON.parse(
    JSON.stringify({ aiApiKey: { apiKey: 'sk-test', provider: 'anthropic' }, ...initial })
  );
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
  global.chrome.storage.sync.get = jest.fn(() => Promise.resolve({ settings }));
  return store;
}

describe('setConsentMode round-trips both ways', () => {
  test('grants standing consent', async () => {
    const store = installStorage({ captureConsent: { mode: 'ask', approved: {}, dismissed: {} } });
    await RecapController.setConsentMode('always');
    expect(store.captureConsent.mode).toBe('always');
  });

  test('and withdraws it again — the path that did not exist', async () => {
    const store = installStorage({
      captureConsent: { mode: 'always', approved: {}, dismissed: {} },
    });
    await RecapController.setConsentMode('ask');
    expect(store.captureConsent.mode).toBe('ask');
  });

  test('anything unrecognised is treated as the safer "ask"', async () => {
    const store = installStorage({
      captureConsent: { mode: 'always', approved: {}, dismissed: {} },
    });
    await RecapController.setConsentMode('sure-why-not');
    expect(store.captureConsent.mode).toBe('ask');
  });

  test('withdrawing does not erase individual approvals', async () => {
    const store = installStorage({
      captureConsent: { mode: 'always', approved: { m1: Date.now() }, dismissed: {} },
    });
    await RecapController.setConsentMode('ask');
    expect(store.captureConsent.approved).toHaveProperty('m1');
  });
});

describe('findDisallowedSessions after withdrawing standing consent', () => {
  test('flags a session that was only running on the blanket grant', async () => {
    installStorage({
      captureConsent: { mode: 'ask', approved: {}, dismissed: {} },
      activeCaptureSessions: { 11: { meetingKey: 'meeting_blanket', startedAt: Date.now() } },
    });

    const out = await RecapController.findDisallowedSessions();

    expect(out).toEqual([{ tabId: 11, meetingKey: 'meeting_blanket', reason: 'awaiting_consent' }]);
  });

  test('leaves an individually approved meeting running', async () => {
    installStorage({
      captureConsent: { mode: 'ask', approved: { meeting_approved: Date.now() }, dismissed: {} },
      activeCaptureSessions: { 12: { meetingKey: 'meeting_approved', startedAt: Date.now() } },
    });

    expect(await RecapController.findDisallowedSessions()).toEqual([]);
  });

  test('separates the two when both are capturing at once', async () => {
    installStorage({
      captureConsent: { mode: 'ask', approved: { meeting_ok: Date.now() }, dismissed: {} },
      activeCaptureSessions: {
        20: { meetingKey: 'meeting_ok', startedAt: Date.now() },
        21: { meetingKey: 'meeting_blanket', startedAt: Date.now() },
      },
    });

    const out = await RecapController.findDisallowedSessions();

    expect(out.map(s => s.meetingKey)).toEqual(['meeting_blanket']);
  });

  test('nothing is flagged while standing consent is still in force', async () => {
    installStorage({
      captureConsent: { mode: 'always', approved: {}, dismissed: {} },
      activeCaptureSessions: { 30: { meetingKey: 'meeting_blanket', startedAt: Date.now() } },
    });

    expect(await RecapController.findDisallowedSessions()).toEqual([]);
  });

  test('turning the feature off disallows every session, approved or not', async () => {
    installStorage(
      {
        captureConsent: { mode: 'ask', approved: { meeting_ok: Date.now() }, dismissed: {} },
        activeCaptureSessions: { 40: { meetingKey: 'meeting_ok', startedAt: Date.now() } },
      },
      { captureCaptions: false }
    );

    const out = await RecapController.findDisallowedSessions();

    expect(out).toHaveLength(1);
    expect(out[0].reason).toBe('feature_disabled');
  });

  test('a malformed session entry is skipped rather than throwing', async () => {
    installStorage({
      captureConsent: { mode: 'ask', approved: {}, dismissed: {} },
      activeCaptureSessions: { 50: null, 51: {}, 52: { meetingKey: '' } },
    });

    expect(await RecapController.findDisallowedSessions()).toEqual([]);
  });

  test('no active sessions is not an error', async () => {
    installStorage({ captureConsent: { mode: 'ask', approved: {}, dismissed: {} } });

    expect(await RecapController.findDisallowedSessions()).toEqual([]);
  });
});
