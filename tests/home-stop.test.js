const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('Home sends the displayed agent start time as a number', async () => {
  const calls = [];
  const context = {
    viewIcon: require('../public/js/view-icon.js'),
    document: { getElementById() {}, addEventListener() {} }, DevDockViews: {},
    closeAllMenus() {}, confirmDialog: async () => true, showToast() {},
    sourceAction: async (_, __, payload) => { calls.push(payload); return true; },
  };
  vm.runInNewContext(fs.readFileSync('public/js/views/home.js', 'utf8'), context);
  await context.DevDockViews.home.stop('a37:12000,a38');
  assert.equal(calls[0].startedAt, 12000);
  assert.equal(calls[1].startedAt, undefined);
});
