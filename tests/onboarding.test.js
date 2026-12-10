const test = require('node:test');
const assert = require('node:assert/strict');
const TabPrefs = require('../public/js/tabprefs.js');

// The server sets onboarded: false only when there was no settings file (settings.rs).
test('first run: onboarding shows only when the server says onboarded is false', () => {
  assert.equal(TabPrefs.needsOnboarding({ onboarded: false }), true);
  assert.equal(TabPrefs.needsOnboarding({ onboarded: true }), false);
});

test('upgrade path: settings without the flag never show onboarding', () => {
  assert.equal(TabPrefs.needsOnboarding({ theme: 'light', history: [{ port: 3000 }] }), false);
  assert.equal(TabPrefs.needsOnboarding({}), false);
  assert.equal(TabPrefs.needsOnboarding(undefined), false);
});

test('tab visibility: Home always shows, unknown ids drop, defaults hide the niche tabs', () => {
  assert.deepEqual(TabPrefs.clean(['home', 'jobs', 'jobs', 'nope']), ['jobs']);
  assert.deepEqual(TabPrefs.clean(null), []);
  assert.deepEqual(TabPrefs.visible(['home', 'servers', 'jobs']),
    ['home', 'sessions', 'containers', 'apps', 'coding', 'machines', 'storage']);
  assert.deepEqual(TabPrefs.defaultHidden(), ['machines', 'jobs']);
  // what gets saved round-trips through JSON unchanged
  const saved = JSON.parse(JSON.stringify({ hiddenTabs: TabPrefs.clean(['storage', 'machines']) }));
  assert.deepEqual(TabPrefs.visible(saved.hiddenTabs), ['home', 'servers', 'sessions', 'containers', 'apps', 'coding', 'jobs']);
});

test('shortcuts: ⌘n keeps its number, a hidden tab is skipped', () => {
  const hidden = ['sessions', 'jobs'];
  assert.equal(TabPrefs.shortcutTab('servers', hidden), 'servers');
  assert.equal(TabPrefs.shortcutTab('sessions', hidden), null);
  assert.equal(TabPrefs.shortcutTab('jobs', hidden), null);
  assert.equal(TabPrefs.shortcutTab('home', ['home']), 'home');
  assert.equal(TabPrefs.shortcutTab('bogus', []), null);
});
