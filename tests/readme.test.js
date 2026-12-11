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
