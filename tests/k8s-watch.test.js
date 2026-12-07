const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('k8s watch is on only while Kubernetes mode is on screen', () => {
  const sent = [], listeners = {};
  const el = () => ({});
  const ctx = {
    DevDock: { tab: 'containers', sourceData: { k8s: { kubectl: true, watching: false } } },
    DevDockViews: {},
    document: { visibilityState: 'visible', getElementById: el, addEventListener: (t, fn) => { listeners[t] = fn; } },
    localStorage: { getItem: () => null, setItem() {} },
    searchInput: { value: '' },
    sourceAction: (src, action, body) => { sent.push([src, action, body.on]); return Promise.resolve({}); },
    esc: s => String(s),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/views/containers.js'), 'utf8'), ctx);
  const v = ctx.DevDockViews.containers, last = () => sent.at(-1)[2];
  v.setMode('k8s');
  assert.deepEqual(sent.at(-1), ['k8s', 'watch', true]);
  v.setMode('docker');
  assert.equal(last(), false);
  v.setMode('k8s');
  assert.equal(last(), true);
  ctx.DevDock.tab = 'jobs'; v.leave();
  assert.equal(last(), false);
  ctx.DevDock.tab = 'containers'; v.render();
  assert.equal(last(), true);
  ctx.document.visibilityState = 'hidden'; listeners.visibilitychange();
  assert.equal(last(), false);
});
