// Executed in the WKWebView page by callAsyncJavaScript.
async function profile(tabs, warmup, seconds, gcEvery) {
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    // Dashboard initialization selects the saved tab after fetching settings.
    while (!document.body.dataset.tab) await pause(50);
    let active;
    for (let tick = 0; tick <= warmup + seconds; tick++) {
        const next = tabs[Math.floor(tick / 2) % tabs.length];
        if (active !== next) {
            setTab(next);
            active = next;
        }
        if (document.body.dataset.tab !== active) throw Error('Failed to select ' + active);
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
