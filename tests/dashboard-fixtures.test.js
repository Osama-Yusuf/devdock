const test = require('node:test');
const assert = require('node:assert/strict');
const { runDashboardScript } = require('./helpers/dashboard');

test('dashboard fixtures cannot shadow base lexical bindings', () => {
  for (const name of ['searchInput', 'currentSettings', 'menuCloseTimer']) {
    assert.throws(() => runDashboardScript('', { [name]: null }),
      { message: `Fixture "${name}" collides with a base.js lexical binding` });
  }
  assert.equal(runDashboardScript('esc()', { esc: () => 'fixture' }), 'fixture');
});
