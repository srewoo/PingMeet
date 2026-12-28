/** An in-memory chrome.* good enough to run the real service worker against. */
import { jest } from '@jest/globals';

function area(store, onChange) {
  const pick = keys => {
    if (keys === null || keys === undefined) return { ...store };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in store).map(k => [k, store[k]]));
  };
  const copy = v => JSON.parse(JSON.stringify(v));
  return {
    get: jest.fn(async keys => copy(pick(keys))),
    set: jest.fn(async items => {
      const changes = {};
      for (const [k, v] of Object.entries(copy(items))) {
        changes[k] = { oldValue: store[k], newValue: v };
        store[k] = v;
      }
      onChange?.(changes);
    }),
    remove: jest.fn(async keys => [].concat(keys).forEach(k => delete store[k])),
    clear: jest.fn(async () => Object.keys(store).forEach(k => delete store[k])),
  };
}

export function createFakeChrome() {
  const stores = { local: {}, sync: {}, session: {} };
  const alarms = new Map();
  const listeners = {};
  const event = name => ({ addListener: fn => (listeners[name] = fn) });
  let nextTab = 100;
  const tabs = [];

  const chrome = {
    runtime: {
      id: 'test',
      getURL: p => `chrome-extension://test/${p}`,
      getContexts: jest.fn(async () => []),
      sendMessage: jest.fn(async () => ({})),
      onMessage: event('message'),
      onStartup: event('startup'),
      onInstalled: event('installed'),
    },
    storage: {
      local: area(stores.local, c => listeners.changed?.(c, 'local')),
      sync: area(stores.sync, c => listeners.changed?.(c, 'sync')),
      session: area(stores.session),
      onChanged: event('changed'),
    },
    alarms: {
      create: jest.fn(async (name, info) => {
        alarms.set(name, {
          name,
          scheduledTime: info.when ?? Date.now() + info.periodInMinutes * 60000,
          periodInMinutes: info.periodInMinutes,
        });
      }),
      clear: jest.fn(async name => alarms.delete(name)),
      get: jest.fn(async name => alarms.get(name)),
      getAll: jest.fn(async () => [...alarms.values()]),
      onAlarm: event('alarm'),
    },
    notifications: {
      create: jest.fn(async id => id),
      clear: jest.fn(async () => true),
      onClicked: event('notificationClick'),
      onButtonClicked: event('notificationButton'),
      onClosed: event('notificationClosed'),
    },
    tabs: {
      create: jest.fn(async ({ url }) => {
        const tab = { id: nextTab++, url, windowId: 1 };
        tabs.push(tab);
        return tab;
      }),
      query: jest.fn(async () => tabs),
      get: jest.fn(async id => tabs.find(t => t.id === id)),
      update: jest.fn(async () => ({})),
      sendMessage: jest.fn(async () => ({ ok: true })),
      onRemoved: event('tabRemoved'),
      onUpdated: event('tabUpdated'),
    },
    windows: {
      create: jest.fn(async () => ({ id: 1 })),
      update: jest.fn(async () => ({})),
      getCurrent: jest.fn(async () => ({ left: 0, top: 0, width: 1200, height: 800 })),
    },
    action: {
      setBadgeText: jest.fn(async () => {}),
      setBadgeBackgroundColor: jest.fn(async () => {}),
    },
    offscreen: { createDocument: jest.fn(async () => {}), closeDocument: jest.fn(async () => {}) },
    identity: {},
  };
  return { chrome, stores, alarms, listeners, tabs };
}
