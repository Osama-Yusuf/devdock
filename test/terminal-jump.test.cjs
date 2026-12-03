const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

function loadView(name, data) {
  const nodes = {};
  const views = {};
  const file = join(__dirname, '../public/js/views', name + '.js');
  runInNewContext(readFileSync(file, 'utf8'), {
    DevDockViews: views, DevDock: { sourceData: { [name]: data } },
    document: { getElementById: id => (nodes[id] ||= {}) },
    searchInput: { value: '' }, esc: String, setViewResult() {},
    branchChip: () => '', agentStateHTML: () => '',
    DevDockPatterns: { find: () => [], filter: (_, rows) => rows },
  });
  return { view: views[name], nodes };
}

test('Jump needs an app or a supported session with an ID', () => {
  const agent = { pid: '42' };
  const { view } = loadView('coding', { agents: [agent] });
  for (const [where, expected] of [
    [{ app: 'Rex Server' }, true], [{ mux: 'rex', id: 's1' }, true],
    [{ mux: 'tmux', id: 'work' }, true], [{ mux: 'tmux' }, false],
    [{ mux: 'unknown', id: 'work' }, false], [{ detached: true }, false],
  ]) {
    agent.where = where;
    assert.equal(view.canJump(agent.pid), expected, JSON.stringify(where));
  }
});

test('Show in terminal is offered only for an attached viewer', () => {
  const session = { key: 'herdr:t1', name: 'work', mux: 'herdr', state: 'running',
    canOpen: true, canShow: true, agents: [], ports: [] };
  const { view, nodes } = loadView('sessions', { sessions: [session], muxes: [] });
  for (const attached of [true, false, null]) {
    session.attached = attached;
    view.render();
    assert.equal(nodes.sessionsView.html.includes('Show in terminal'), attached === true);
    assert.match(nodes.sessionsView.html, /Open here/);
  }
});
