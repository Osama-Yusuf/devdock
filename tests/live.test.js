const test = require('node:test');
const assert = require('node:assert/strict');
const Live = require('../public/js/live.js');

test('paging a sorted, filtered list covers every match once', () => {
  const items = Array.from({ length: 74 }, (_, pid) => pid).filter(pid => pid % 2).reverse();
  const pages = [0, 1, 2, 3].map(i => Live.page(items, i, 12));
  assert.deepEqual(pages.map(p => [p.first, p.last]), [[1, 12], [13, 24], [25, 36], [37, 37]]);
  assert.deepEqual(pages.flatMap(p => p.rows), items);
});

test('empty results and a disappearing last page clamp the index', () => {
  assert.deepEqual(Live.page([], 4, 12), { index: 0, first: 0, last: 0, rows: [] });
  assert.equal(Live.page(Array(12), 1, 12).index, 0);
  assert.equal(Live.page(Array(24), -1, 12).index, 0);
});

test('rank changes refresh values while surviving keys keep their positions', () => {
  const sample = [{ id: 'new', cpu: 90 }, { id: 'b', cpu: 60 }, { id: 'a', cpu: 1 }];
  const key = item => item.id;
  const stable = Live.stableOrder(sample, ['a', 'gone', 'b'], key);
  assert.deepEqual(stable, [sample[2], sample[1], sample[0]]);
  assert.deepEqual(Live.stableOrder(sample, [], key), sample);
  const ascending = (a, b) => a.cpu - b.cpu;
  assert.deepEqual(Live.stableOrder(sample, [], key, ascending), [sample[2], sample[1], sample[0]]);
});

test('reconciling metrics keeps nodes attached, including when an earlier row disappears', () => {
  const children = [];
  let inserts = 0;
  const parent = {
    children,
    get firstElementChild() { return children[0] || null; },
    insertBefore(node, before) {
      inserts++;
      if (children.includes(node)) node.remove();
      children.splice(before ? children.indexOf(before) : children.length, 0, node);
    },
  };
  function patch(node, value) {
    node ||= {
      get nextElementSibling() { return children[children.indexOf(this) + 1] || null; },
      remove() { children.splice(children.indexOf(this), 1); },
    };
    node.value = value;
    return node;
  }
  Live.reconcile(parent, [['a', 1], ['b', 2]], patch);
  const [a, b] = children;
  Live.reconcile(parent, [['b', 3], ['a', 9]], patch, true);
  assert.equal(children[0], a);
  assert.equal(children[1], b);
  assert.equal(a.value, 9);
  Live.reconcile(parent, [['b', 5]], patch);
  assert.equal(children[0], b);
  assert.equal(inserts, 2);
});

test('identical displayed values skip writes and hovered titles update in place', () => {
  const values = new Map([['data-tip', 'old']]);
  let writes = 0;
  const el = {
    hasAttribute: name => values.has(name),
    getAttribute: name => values.get(name),
    setAttribute(name, value) { writes++; values.set(name, value); },
    get textContent() { return '1'; },
    set textContent(_) { assert.fail('unchanged text was replaced'); },
  };
  Live.text(el, 1);
  Live.attr(el, 'title', 'new');
  Live.attr(el, 'title', 'new');
  assert.deepEqual([...values], [['data-tip', 'new']]);
  assert.equal(writes, 1);
});
