const test = require('node:test');
const assert = require('node:assert/strict');
const fresh = () => { delete require.cache[require.resolve('../public/js/rexhint.js')]; return require('../public/js/rexhint.js'); };

const refused = { tab: false, reason: 'remote-control' };

test('rex hint: only for the Remote Control refusal, once per launch', () => {
  const RexHint = fresh();
  assert.equal(RexHint.take({}, {}), false);
  assert.equal(RexHint.take({ here: true }, {}), false);
  assert.equal(RexHint.take({ tab: false, reason: 'other' }, {}), false);
  assert.equal(RexHint.take(null, {}), false);
  assert.equal(RexHint.take(refused, {}), true);
  assert.equal(RexHint.take(refused, {}), false);
});

test('rex hint: "Don\'t show again" setting silences it', () => {
  const RexHint = fresh();
  assert.equal(RexHint.take(refused, { rexHintOff: true }), false);
  assert.equal(RexHint.take(refused, { rexHintOff: false }), true);
});

test('rex hint: turning the tip back on lets it show again this launch', () => {
  const RexHint = fresh();
  assert.equal(RexHint.take(refused, {}), true);
  assert.equal(RexHint.take(refused, {}), false);
  RexHint.rearm();
  assert.equal(RexHint.take(refused, {}), true);
});
