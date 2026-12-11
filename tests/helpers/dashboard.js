const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const base = readFileSync(require.resolve('../../public/js/base.js'), 'utf8');

function loadDashboardBase(context = {}) {
  context.document ??= { getElementById: () => null };
  vm.runInNewContext(base, context, { filename: 'base.js' });
  return context;
}

function runDashboardScript(source, context) {
  const fixtures = { ...context };
  loadDashboardBase(context);
  Object.assign(context, fixtures);
  return vm.runInNewContext(source, context);
}

// CommonJS view tests share Node's realm for strict object comparisons.
function loadDashboardView(path) {
  globalThis.viewIcon = loadDashboardBase().viewIcon;
  return require(path);
}

module.exports = { loadDashboardBase, runDashboardScript, loadDashboardView };
