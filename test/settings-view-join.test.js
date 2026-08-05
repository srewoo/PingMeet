/**
 * Round-trip tests for the new join-reliability settings.
 *
 * A setting that renders but doesn't collect (or vice versa) silently resets
 * itself every time the user hits Save — worth locking down.
 */
import { jest } from '@jest/globals';
import { SettingsView } from '../src/popup/settings-view.js';

const JOIN_IDS = ['contextualLeadTime', 'joinPreflight', 'verifyJoin', 'escalateWhenIdle'];

function buildForm() {
  document.body.innerHTML = `
    <input id="reminderMinutes" value="2" />
    <input type="checkbox" id="playSound" />
    <input type="checkbox" id="voiceReminder" />
    <input type="checkbox" id="showPopup" />
    <input type="checkbox" id="autoOpen" />
    <input type="checkbox" id="dailySummary" />
    <input type="checkbox" id="smartReminderOffset" />
    <input type="checkbox" id="respectWorkingHours" />
    <input id="workStartHour" value="9" />
    <input id="workEndHour" value="18" />
    <div id="workDaysRow"></div>
    <textarea id="vipOrganizers"></textarea>
    <textarea id="dndSchedule"></textarea>
    ${JOIN_IDS.map(id => `<input type="checkbox" id="${id}" />`).join('')}
    <input id="travelBufferMinutes" value="5" />
    <input type="checkbox" id="captureCaptions" />
    <select id="dataRetentionDays">
      <option value="7">7</option><option value="30">30</option>
      <option value="90">90</option><option value="0">0</option>
    </select>
  `;
}

describe('SettingsView — join reliability settings', () => {
  let view;

  beforeEach(() => {
    buildForm();
    view = new SettingsView();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    jest.clearAllMocks();
  });

  it('defaults every join-reliability toggle to ON for a fresh install', () => {
    // These make the core promise hold, so opting out should be deliberate.
    view.render({});
    for (const id of JOIN_IDS) {
      expect(document.getElementById(id).checked).toBe(true);
    }
  });

  it('respects an explicit opt-out', () => {
    view.render({ verifyJoin: false, joinPreflight: false });
    expect(document.getElementById('verifyJoin').checked).toBe(false);
    expect(document.getElementById('joinPreflight').checked).toBe(false);
    // Untouched ones stay on.
    expect(document.getElementById('escalateWhenIdle').checked).toBe(true);
  });

  it('round-trips every join setting through render → collect', () => {
    const original = {
      contextualLeadTime: true,
      travelBufferMinutes: 12,
      joinPreflight: false,
      verifyJoin: true,
      escalateWhenIdle: false,
    };

    view.render(original);
    const { settings, errors } = view.collect({});

    expect(errors).toEqual([]);
    expect(settings.contextualLeadTime).toBe(true);
    expect(settings.travelBufferMinutes).toBe(12);
    expect(settings.joinPreflight).toBe(false);
    expect(settings.verifyJoin).toBe(true);
    expect(settings.escalateWhenIdle).toBe(false);
  });

  it('clamps a nonsense travel buffer instead of storing it', () => {
    document.getElementById('travelBufferMinutes').value = '9999';
    let { settings } = view.collect({});
    expect(settings.travelBufferMinutes).toBe(60);

    document.getElementById('travelBufferMinutes').value = '-5';
    ({ settings } = view.collect({}));
    expect(settings.travelBufferMinutes).toBe(0);

    document.getElementById('travelBufferMinutes').value = 'abc';
    ({ settings } = view.collect({}));
    expect(settings.travelBufferMinutes).toBe(5);
  });

  it('renders the travel buffer from stored settings', () => {
    view.render({ travelBufferMinutes: 20 });
    expect(document.getElementById('travelBufferMinutes').value).toBe('20');
  });
});

describe('SettingsView — retention setting', () => {
  let view;

  beforeEach(() => {
    buildForm();
    view = new SettingsView();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    jest.clearAllMocks();
  });

  it('defaults to 30 days', () => {
    view.render({});
    expect(document.getElementById('dataRetentionDays').value).toBe('30');
  });

  it('round-trips a chosen window', () => {
    view.render({ dataRetentionDays: 7 });
    expect(view.collect({}).settings.dataRetentionDays).toBe(7);
  });

  it('preserves 0 ("never") rather than treating it as unset', () => {
    // A truthiness check here would silently re-enable auto-deletion for a user
    // who explicitly opted out of it.
    view.render({ dataRetentionDays: 0 });
    expect(document.getElementById('dataRetentionDays').value).toBe('0');
    expect(view.collect({}).settings.dataRetentionDays).toBe(0);
  });

  it('falls back to 30 for a value outside the offered set', () => {
    document.getElementById('dataRetentionDays').value = '9999';
    expect(view.collect({}).settings.dataRetentionDays).toBe(30);
  });
});
