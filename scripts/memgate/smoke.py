"""UI smoke: tour every tab of the demo server in WKWebView and fail on errors, empty views or overflow."""
import argparse
import json
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

from memgate import PROBE, demo_server, start_probe, wait_log

# Collects uncaught errors, rejections and console.error, and counts in-flight fetches.
PRE = r"""window.__smokeErrors = [];
window.__smokePending = 0;
const smokeText = v => {
    try { return v instanceof Error ? `${v.name}: ${v.message}${v.stack ? '\n' + v.stack : ''}` : String(v); }
    catch { return '[unprintable]'; }
};
addEventListener('error', e => __smokeErrors.push('error: ' + (e.error ? smokeText(e.error) : e.message || e.target?.src || e.type)), true);
addEventListener('unhandledrejection', e => __smokeErrors.push('rejection: ' + smokeText(e.reason)));
const smokeConsole = console.error.bind(console);
console.error = (...a) => {
    try { __smokeErrors.push('console.error: ' + a.map(smokeText).join(' ')); } catch {}
    return smokeConsole(...a);
};
const smokeFetch = fetch.bind(window);
window.fetch = (...a) => {
    __smokePending++;
    return smokeFetch(...a).finally(() => __smokePending--);
};"""

# Returns the problem list as JSON; a thrown exception means the harness itself broke.
TOUR = Path(__file__).with_name("tour.js").read_text() + r"""return await (async () => {
    const problems = [];
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (check, ms) => {
        for (const end = performance.now() + ms; !check(); await sleep(50))
            if (performance.now() >= end) return false;
        return true;
    };
    // Ready once the tab's real content renders and no fetch has been in flight for 500ms.
    const settle = async (label, selector) => {
        await sleep(300);
        if (selector && !await until(() => document.querySelector(selector)?.getBoundingClientRect().width > 0, 15000))
            problems.push(`${label}: never rendered ${selector} (stuck loading?)`);
        let quiet = performance.now();
        await until(() => __smokePending ? (quiet = performance.now(), false) : performance.now() - quiet >= 500, 8000);
    };
    const errors = label => problems.push(...__smokeErrors.splice(0).map(e => `${label}: ${e}`));
    const width = document.documentElement.clientWidth;
    // Containers whose stylesheet asks for horizontal scrolling. Computed overflow-x alone cannot
    // tell, because overflow-y:auto turns a visible overflow-x into auto.
    const sideways = [];
    for (const sheet of document.styleSheets) {
        let rules;
        try { rules = [...sheet.cssRules]; } catch { continue; }
        for (const rule of rules)
            if (['auto', 'scroll'].includes(rule.style?.overflowX)) sideways.push(rule.selectorText);
    }
    const scrollsSideways = node => ['auto', 'scroll'].includes(node.style.overflowX) ||
        sideways.some(selector => { try { return node.matches(selector); } catch { return false; } });
    const SKIP = 'skip';
    const next = node => {
        const pos = getComputedStyle(node).position;
        return pos === 'fixed' ? null : pos === 'absolute' ? node.offsetParent : node.parentElement;
    };
    const overflow = (label, roots) => {
        const memo = new Map();
        // The right edge that clips content laid out from this node, or SKIP inside sideways scrollers.
        const clip = node => {
            if (!node) return width;
            if (memo.has(node)) return memo.get(node);
            const style = getComputedStyle(node);
            let edge;
            if (style.overflowX === 'visible') edge = clip(next(node));
            else if (scrollsSideways(node) || style.textOverflow === 'ellipsis') edge = SKIP;
            else edge = Math.min(node.getBoundingClientRect().left + node.clientLeft + node.clientWidth, width);
            memo.set(node, edge);
            return edge;
        };
        for (const root of roots) for (const el of root.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            // Inline text and SVG internals are clipped on purpose; only the viewport bounds them.
            const inline = getComputedStyle(el).display === 'inline' || (el instanceof SVGElement && el.tagName !== 'svg');
            const right = inline ? width : clip(next(el));
            if (right !== SKIP && r.right > right + 1 && r.left < right) {
                const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
                    (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '');
                problems.push(`${label}: ${name} overflows by ${Math.round(r.right - right)}px`);
                return;
            }
        }
    };
    const check = (label, tab) => {
        const view = document.querySelector(`section[data-view~="${tab}"]`);
        if (!view || view.hidden || !view.innerText.trim()) problems.push(`${label}: view is empty`);
        if (document.documentElement.scrollWidth > width + 1)
            problems.push(`${label}: page scrolls sideways (${document.documentElement.scrollWidth} > ${width})`);
        const header = [...document.querySelectorAll('#viewStats, #viewTools, .filter-group')]
            .filter(el => el.getClientRects().length);
        overflow(label, [view, ...header].filter(Boolean));
    };
    const step = async (label, tab, action, selector) => {
        try { action(); } catch (e) { problems.push(`${label}: render threw: ${smokeText(e)}`); }
        await settle(label, selector);
        check(label, tab);
        errors(label);
    };
    // Dashboard initialization selects the saved tab after fetching settings.
    if (!await until(() => document.body.dataset.tab, 15000)) throw Error('dashboard never initialized');
    errors('startup');
    for (const tab of [...document.querySelectorAll('#tabs [data-tab]')].map(b => b.dataset.tab)) {
        if (!READY[tab]) problems.push(`${tab}: no readiness selector in tour.js`);
        await step(tab, tab, () => setTab(tab), READY[tab]);
    }
    await step('machines', 'machines', () => { setTab('machines'); DevDockViews.machines.open(DEMO_MACHINE); }, '.mtabs');
    const keys = machineTabs();
    if (!keys.length) problems.push('machines: demo machine has no detail tabs');
    for (const key of keys) await step(`machines/${key}`, 'machines', () => DevDockViews.machines.tab(key));
    await step('home (return)', 'home', () => setTab('home'), READY.home);
    return JSON.stringify(problems);
})()"""


def redact(text):
    return re.sub(r"__auth/\S+", "__auth/[redacted]", text)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--res", type=Path, default=Path("."))
    a = p.parse_args()
    started = time.monotonic()
    with demo_server(a.bin, a.res) as (stack, server, url, log):
        probe = start_probe(stack, PROBE, url, TOUR, ["--seconds", "300"], log, PRE)
        line = wait_log(probe, log, r"^result .*$", 280, "UI smoke")
        problems = json.loads(json.loads(line.split(" ", 1)[1])[0])
    elapsed = time.monotonic() - started
    if problems:
        print(f"UI smoke failed after {elapsed:.0f}s:")
        print(redact("\n".join(problems)))
        return 1
    print(f"UI smoke passed in {elapsed:.0f}s")
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(2))
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("UI smoke harness error:", redact(str(exc)), file=sys.stderr)
        sys.exit(2)
