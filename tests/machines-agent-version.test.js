const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

function renderSettings(appVersion, agentVersion) {
  const machine = { id: 'test', status: 'online', snap: { version: agentVersion, uptime: 60 } };
  const elements = {
    machinesView: { contains: () => false },
    appVersion: { textContent: appVersion },
    viewStats: {},
    viewTools: {},
  };
  const views = {};
  runInNewContext(readFileSync(require.resolve('../public/js/views/machines.js'), 'utf8'), {
    DevDock: { tab: 'machines', sourceData: { machines: { machines: [machine] } } },
    DevDockViews: views,
    document: { getElementById: id => elements[id], querySelector: () => null, addEventListener() {} },
    window: { addEventListener() {}, scrollTo() {} },
    localStorage: { getItem: key => key === 'devdock:machine-tab' ? 'settings' : null },
    searchInput: { value: '' },
    esc: String,
    setViewResult() {},
  });
  views.machines.open(machine.id);
  return elements.machinesView.html;
}

test('desktop_patch_release_keeps_agent_current', () => {
  assert.match(renderSettings('1.9.2', '1.9.0'), /<dt>Agent<\/dt><dd>v1\.9\.0<\/dd>/);
});

test('newer_desktop_minor_shows_update_available', () => {
  assert.match(renderSettings('1.10.0', '1.9.0'), /v1\.9\.0 · Update available/);
});
