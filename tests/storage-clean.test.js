const test = require('node:test');
const assert = require('node:assert/strict');
const CleanProgress = require('../public/js/views/storage.js');

test('last_completed_step_beats_late_stop', () => {
  const run = new CleanProgress(1);
  assert.equal(run.skip(true), false);
  run.stopRequested = true;
  assert.equal(run.label, 'Stopping…');
  run.finishStep(0, 'command', {freed: 256, size: 4096});
  run.done = true;
  assert.equal(run.label, 'Cleaned');
});

test('stop_label_requires_interrupted_or_skipped_work', () => {
  const interrupted = new CleanProgress(1);
  interrupted.finishStep(0, 'command', {stopped: true});
  interrupted.done = true;
  assert.equal(interrupted.label, 'Stopped');
  for (const picked of [true, false]) {
    const run = new CleanProgress(2);
    run.finishStep(0, 'command', {freed: 256, size: 4096});
    run.stopRequested = true;
    assert.equal(run.skip(picked), true);
    run.done = true;
    assert.equal(run.label, picked ? 'Stopped' : 'Cleaned');
  }
});

test('finished_pill_is_full_after_trailing_unpicks', () => {
  const run = new CleanProgress(3);
  run.finishStep(0, 'command', {freed: 256, size: 4096});
  assert.equal(run.freed, 256);
  assert.equal(run.fraction, 1 / 3);
  assert.equal(run.skip(false), true);
  assert.equal(run.skip(false), true);
  run.done = true;
  assert.equal(run.fraction, 1);
  assert.equal(run.label, 'Cleaned');
});

test('finished_projection_uses_reported_bytes', () => {
  for (const freed of [0, 250]) {
    const run = new CleanProgress(2);
    assert.deepEqual(run.projection(1000, 5000, 2000), { freeAfter: 3000, gainPercent: 40 });
    run.finishStep(0, 'command', { freed, size: 1500 });
    run.finishStep(1, 'command', { stopped: true });
    run.done = true;
    assert.deepEqual(run.projection(1000, 5000, 2000), { freeAfter: 1000 + freed, gainPercent: freed / 50 });
  }
});
