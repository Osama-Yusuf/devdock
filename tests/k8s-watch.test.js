const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('k8s watch is a lease renewed only while Kubernetes mode is on screen', () => {
  const sent = [], listeners = {}, timers = new Map();
  let nextId = 0;
  const el = () => ({});
  const ctx = {
    DevDock: { tab: 'containers', sourceData: { k8s: { kubectl: true, watching: false } } },
    DevDockViews: {},
    document: { visibilityState: 'visible', getElementById: el, addEventListener: (t, fn) => { listeners[t] = fn; } },
    localStorage: { getItem: () => null, setItem() {} },
    searchInput: { value: '' },
    sourceAction: (src, action, body) => { sent.push([src, action, body.on]); return Promise.resolve({}); },
    esc: s => String(s),
    setInterval: fn => { timers.set(++nextId, fn); return nextId; },
    clearInterval: id => timers.delete(id),
    setViewResult() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/views/containers.js'), 'utf8'), ctx);
  const v = ctx.DevDockViews.containers, last = () => sent.at(-1)[2];
  v.setMode('k8s');
  assert.deepEqual(sent.at(-1), ['k8s', 'watch', true]);
  assert.equal(timers.size, 1);
  const n = sent.length; [...timers.values()][0]();
  assert.equal(sent.length, n + 1, 'each tick renews the lease, no dedup');
  v.setMode('docker');
  assert.equal(last(), false);
  v.setMode('k8s');
  assert.equal(last(), true);
  ctx.DevDock.tab = 'jobs'; v.leave();
  assert.equal(last(), false);
  assert.equal(timers.size, 0);
  const m = sent.length; v.leave();
  assert.equal(sent.length, m, 'nothing more is sent once off');
  ctx.DevDock.tab = 'containers'; v.render();
  assert.equal(last(), true);
  ctx.document.visibilityState = 'hidden'; listeners.visibilitychange();
  assert.equal(last(), false);
});

test('k8s view keeps its pickers while one has focus', () => {
  const view = { html: '' };
  const ctx = {
    DevDock: { tab: 'containers', sourceData: { k8s: { kubectl: true, watching: true, context: 'a', namespace: 'default', contexts: [{ name: 'a' }], namespaces: ['default'], pods: [], deployments: [] } } },
    DevDockViews: {}, localStorage: { getItem: () => JSON.stringify({ mode: 'k8s' }), setItem() {} },
    document: { visibilityState: 'visible', activeElement: null, getElementById: id => id === 'containersView' ? view : {}, addEventListener() {} },
    searchInput: { value: '' }, sourceAction: () => Promise.resolve({}), esc: s => String(s), timeAgo: () => '', setViewResult() {},
    setInterval: () => 1, clearInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/views/containers.js'), 'utf8'), ctx);
  ctx.DevDockViews.containers.render();
  assert.match(view.html, /k8s-bar/);
  view.html = 'kept';
  ctx.document.activeElement = { closest: sel => sel === '.k8s-bar' };
  ctx.DevDockViews.containers.render();
  assert.equal(view.html, 'kept');
  ctx.document.activeElement = { closest: () => null };
  ctx.DevDockViews.containers.render();
  assert.match(view.html, /k8s-bar/);
});
