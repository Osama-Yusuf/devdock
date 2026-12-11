const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const base = readFileSync(require.resolve('../../public/js/view-icon.js'), 'utf8');

function loadDashboardBase(context = {}) {
  vm.runInNewContext(base, context);
  return context;
}

function runDashboardScript(source, context) {
  loadDashboardBase(context);
  return vm.runInNewContext(source, context);
}

// CommonJS view tests share Node's realm for strict object comparisons.
function loadDashboardView(path) {
  globalThis.viewIcon = loadDashboardBase().viewIcon;
  return require(path);
}

module.exports = { loadDashboardBase, runDashboardScript, loadDashboardView };
