// Executed in the WKWebView page by callAsyncJavaScript.
async function profile(tabs, warmup, seconds, gcEvery) {
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const ready = {
        home: '#homeView .hcard',
        servers: '#tableBody .port-link',
        apps: '#appsView .app-twisty',
        // Demo mode reports disk capacity, but does not scan the filesystem.
        storage: '#storageView #stGauge circle[stroke]',
        coding: '#codingView tr[data-key]',
        machines: '#machinesView .mcard',
        sessions: '#sessionsView tr[data-key]',
        containers: '#containersView tr[data-key]',
    };
    async function waitFor(check, description) {
        const deadline = performance.now() + 15000;
        while (!check()) {
            if (performance.now() >= deadline) {
                throw Error(`Timed out waiting for ${description} (tab=${document.body.dataset.tab}, visibility=${document.visibilityState})`);
            }
            await pause(50);
        }
    }
    // Dashboard initialization selects the saved tab after fetching settings.
    await waitFor(() => document.body.dataset.tab, 'dashboard initialization');
    let active;
    for (let tick = 0; tick <= warmup + seconds; tick++) {
        const next = tabs[Math.floor(tick / 2) % tabs.length];
        if (active !== next) {
            setTab(next);
            active = next;
        }
        const selector = ready[active];
        if (!selector) throw Error('Missing readiness selector for ' + active);
        await waitFor(() => {
            if (document.hidden || document.body.dataset.tab !== active) return false;
            return document.querySelector(selector)?.getBoundingClientRect().width > 0;
        }, `rendered ${active} content matching ${selector}`);
        const elapsed = tick - warmup;
        const sampler = window.webkit.messageHandlers.perfSample;
        // The page resumes after WebContent handles the queued collection. Only
        // the following round trip reads the process counters.
        if (elapsed % gcEvery === 0 || elapsed === seconds) await sampler.postMessage('collect');
        await sampler.postMessage('sample');
        if (tick < warmup + seconds) await pause(1000);
    }
    const walker = document.createTreeWalker(document, NodeFilter.SHOW_ALL);
    let nodes = 1;
    while (walker.nextNode()) nodes++;
    return {nodes};
}
