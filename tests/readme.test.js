const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

test('README separates release and unsigned installs and discloses Worktrees lookup', () => {
  const readme = readFileSync(require.resolve('../README.md'), 'utf8');
  const section = heading => readme.split(heading)[1]?.split(/^## /m)[0] || '';
  const install = section('## Install');
  assert.match(install, /signed and notarized/i);
  assert.doesNotMatch(install, /quarantine|xattr/);
  assert.match(section('Building locally / unsigned builds'), /xattr.*com\.apple\.quarantine/);
  assert.match(section('## Build from source'), /Tauri CLI/);
  const privacy = section('## Privacy');
  for (const detail of [/Worktrees/, /merged pull requests/i, /base branch/, /five minutes/]) {
    assert.match(privacy, detail);
  }
});

test('README changes run tests and the agent job has a time limit', () => {
  const workflow = readFileSync(require.resolve('../.github/workflows/test.yml'), 'utf8');
  const triggers = workflow.split(/^permissions:/m)[0];
  assert.doesNotMatch(triggers, /paths-ignore:.*['"](?:\*\*\/)?(?:\*\.md|README\.md)['"]/);
  const agent = workflow.split(/^  agent:$/m)[1];
  assert.match(agent, /^    timeout-minutes: [1-9]\d*$/m);
});
