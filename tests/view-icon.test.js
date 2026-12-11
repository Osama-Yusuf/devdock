const test = require('node:test');
const assert = require('node:assert/strict');
const { loadDashboardBase } = require('./helpers/dashboard');
const { viewIcon } = loadDashboardBase();

test('view icons preserve size, stroke and attribute spacing byte for byte', () => {
  const path = '<path d="M0 0h1"/>';
  for (const [size, suffix, strokeWidth] of [
    [12, '', 2], [12, '', 3], [12, '', 2.6], [13, '', 2], [13, '', 2.4],
    [14, '', 2.4], [14, '', 2.6], [15, '', 2], [16, '', 2.4], [16, '', 2.6],
    [14, '', 2], [16, '', 2], [15, '', 1.9], [16, ' ', 2], [13, ' stroke-width="2.6"', 2],
  ]) {
    const expected = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${suffix}>${path}</svg>`;
    assert.equal(viewIcon(path, size, suffix, strokeWidth), expected);
  }
});
