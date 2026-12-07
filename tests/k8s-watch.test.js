const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/views/containers.js'), 'utf8');
function load(over = {}) {
  const sent = [], listeners = {}, timers = new Map(), view = { html: '', addEventListener: (t, fn) => { listeners['view:' + t] = fn; } };
  let nextId = 0;
  const ctx = {
    DevDock: { tab: 'containers', sourceData: { k8s: { kubectl: true, watching: false } } },
    DevDockViews: {},
    document: { visibilityState: 'visible', activeElement: null, getElementById: id => id === 'containersView' ? view : {}, addEventListener: (t, fn) => { listeners[t] = fn; } },
    localStorage: { getItem: () => null, setItem() {} },
    searchInput: { value: '' },
    sourceAction: (src, action, body) => { sent.push([action, body]); return Promise.resolve({}); },
    esc: s => String(s), timeAgo: () => '', setViewResult() {},
    setInterval: fn => { timers.set(++nextId, fn); return nextId; },
    clearInterval: id => timers.delete(id),
    ...over,
  };
  vm.runInNewContext(src, ctx);
  const watches = () => sent.filter(s => s[0] === 'watch').map(s => s[1]);
  return { ctx, v: ctx.DevDockViews.containers, sent, watches, listeners, timers, view };
}

test('k8s watch is a per-page lease renewed only while Kubernetes mode is on screen', () => {
  const { ctx, v, watches, listeners, timers, sent } = load();
  const last = () => watches().at(-1).on;
  v.setMode('k8s');
  assert.equal(last(), true);
  assert.ok(watches().at(-1).page);
  assert.equal(sent.filter(s => s[0] === 'probe').length, 1);
  const n = watches().length;
  v.render(); v.render();
  assert.equal(watches().length, n, 'a render alone posts nothing');
  [...timers.values()][0]();
  assert.equal(watches().length, n + 1, 'each tick renews the lease');
  v.setMode('docker');
  assert.equal(last(), false);
  assert.equal(timers.size, 0);
  v.setMode('k8s');
  ctx.DevDock.tab = 'jobs'; v.leave();
  assert.equal(last(), false);
  const m = watches().length; v.leave();
  assert.equal(watches().length, m, 'nothing more is sent once off');
  ctx.DevDock.tab = 'containers'; v.render();
  assert.equal(last(), true);
  ctx.document.visibilityState = 'hidden'; listeners.visibilitychange();
  assert.equal(last(), false);
});

test('a focused picker stays put while the tables update', () => {
  const body = { html: '' };
  const { ctx, v, view, listeners } = load();
  ctx.localStorage = null;
  ctx.DevDock.sourceData.k8s = { kubectl: true, watching: true, context: 'a', namespace: 'default', contexts: [{ name: 'a' }], namespaces: ['default'], pods: [{ name: 'web-1', phase: 'Running', ready: '1/1', restarts: 0 }], deployments: [] };
  v.setMode('k8s');
  assert.match(view.html, /k8s-bar/);
  view.html = 'kept'; view.querySelector = () => body;
  ctx.document.activeElement = { closest: sel => sel === '.k8s-bar' };
  v.render();
  assert.equal(view.html, 'kept');
  assert.match(body.html, /web-1/);
  ctx.searchInput.value = 'nothing-like-this';
  v.render();
  assert.match(body.html, /No matches/);
  ctx.document.activeElement = null;
  ctx.setTimeout = fn => fn();
  view.html = 'stale';
  listeners['view:focusout']({ target: { closest: () => true }, relatedTarget: null });
  assert.match(view.html, /k8s-bar/, 'leaving the bar re-renders it from the latest data');
});
