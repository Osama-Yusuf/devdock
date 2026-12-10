// Shared page helpers for memgate, perfcheck and the UI smoke, prepended to their scripts.
// A tab is ready once its first real content renders, not a loading placeholder.
const READY = {
    home: '#homeView .hcard',
    servers: '#tableBody .port-link',
    apps: '#appsView .app-twisty',
    // Demo mode reports disk capacity, but does not scan the filesystem.
    storage: '#storageView #stGauge circle[stroke]',
    coding: '#codingView tr[data-key]',
    machines: '#machinesView .mcard',
    sessions: '#sessionsView tr[data-key]',
    containers: '#containersView tr[data-key]',
    jobs: '#jobsView tr[data-key]',
};
const DEMO_MACHINE = 'a1b2c3d4e5f6';
// Detail tab keys of the open machine, from each tab's machines.tab('key') handler.
const machineTabs = () => [...document.querySelectorAll('.mtabs [role=tab]')].map(b => {
    const key = b.getAttribute('onclick')?.match(/machines[.]tab\('([a-z0-9]+)'\)/)?.[1];
    if (!key) throw Error('unparsable machine tab handler: ' + b.getAttribute('onclick'));
    return key;
});
const dashboardTabs = () => [...document.querySelectorAll('#tabs [data-tab]')].filter(b => !b.hidden).map(b => b.dataset.tab);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Polls check every 50ms; resolves false after ms without it passing.
const until = async (check, ms) => {
    for (const end = performance.now() + ms; !check(); await sleep(50))
        if (performance.now() >= end) return false;
    return true;
};
