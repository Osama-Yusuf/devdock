"""UI smoke: tour every tab of the demo server in WKWebView and fail on errors, empty views or overflow."""
import argparse
from pathlib import Path
import signal
import subprocess
import sys
import time

from memgate import PROBE, demo_server, start_probe, wait_log

MARKER = "SMOKE FAIL"
# Collects uncaught errors, rejections and console.error, and counts in-flight fetches.
PRE = r"""window.__smokeErrors = [];
window.__smokePending = 0;
const smokeText = v => { try { return v?.stack || String(v); } catch { return '[unprintable]'; } };
addEventListener('error', e => __smokeErrors.push('error: ' + (e.message || e.target?.src || e.type)), true);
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

TOUR = r"""await (async () => {
    const problems = [];
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    // Ready once no fetch has been in flight for 500ms; long polls give up after 8s.
    const settle = async () => {
        await sleep(500);
        for (let quiet = 0, waited = 0; quiet < 500 && waited < 8000; waited += 100) {
            quiet = __smokePending ? 0 : quiet + 100;
            await sleep(100);
        }
    };
    const errors = label => problems.push(...__smokeErrors.splice(0).map(e => `${label}: ${e}`));
    const width = document.documentElement.clientWidth;
    // Panes built to scroll sideways; any other overflow:auto pane is a vertical pane and clips.
    const SIDEWAYS = 'pre, code, .k8s-tabs, .tabs, .mseg, .mtour-cmd';
    const SKIP = 'skip';
    const next = node => {
        const pos = getComputedStyle(node).position;
        return pos === 'fixed' ? null : pos === 'absolute' ? node.offsetParent : node.parentElement;
    };
    const check = (label, tab) => {
        const view = document.querySelector(`section[data-view~="${tab}"]`);
        if (!view || view.hidden || !view.innerText.trim()) problems.push(`${label}: view is empty`);
        if (document.documentElement.scrollWidth > width + 1)
            problems.push(`${label}: page scrolls sideways (${document.documentElement.scrollWidth} > ${width})`);
        if (!view) return;
        const memo = new Map();
        // The right edge that clips content laid out from this node, or SKIP inside sideways scrollers.
        const clip = node => {
            if (!node) return width;
            if (memo.has(node)) return memo.get(node);
            const style = getComputedStyle(node);
            let edge;
            if (node.matches(SIDEWAYS) && style.overflowX !== 'visible') edge = SKIP;
            else if (style.overflowX === 'visible') edge = clip(next(node));
            else if (style.textOverflow === 'ellipsis') edge = SKIP;
            else edge = Math.min(node.getBoundingClientRect().left + node.clientLeft + node.clientWidth, width);
            memo.set(node, edge);
            return edge;
        };
        for (const el of view.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            // Inline text and SVG internals are clipped on purpose; only the viewport bounds them.
            const inline = getComputedStyle(el).display === 'inline' || (el instanceof SVGElement && el.tagName !== 'svg');
            const right = inline ? width : clip(next(el));
            if (right !== SKIP && r.right > right + 1 && r.left < right) {
                const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
                    (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '');
                problems.push(`${label}: ${name} overflows by ${Math.round(r.right - right)}px`);
                break;
            }
        }
    };
    const step = async (label, tab, action) => {
        try { action(); } catch (e) { problems.push(`${label}: render threw: ${e.message}`); }
        await settle();
        check(label, tab);
        errors(label);
    };
    for (const tab of [...document.querySelectorAll('#tabs [data-tab]')].map(b => b.dataset.tab))
        await step(tab, tab, () => setTab(tab));
    await step('machines', 'machines', () => { setTab('machines'); DevDockViews.machines.open('a1b2c3d4e5f6'); });
    const keys = [...document.querySelectorAll('.mtabs [role=tab]')]
        .map(b => b.getAttribute('onclick')?.match(/machines[.]tab\('([a-z]+)'\)/)?.[1]).filter(Boolean);
    if (!keys.length) problems.push('machines: demo machine has no detail tabs');
    for (const key of keys) await step(`machines/${key}`, 'machines', () => DevDockViews.machines.tab(key));
    await step('home (return)', 'home', () => setTab('home'));
    if (problems.length) throw Error('""" + MARKER + r"""\n' + problems.join('\n'));
})()"""


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--res", type=Path, default=Path("."))
    a = p.parse_args()
    started = time.monotonic()
    with demo_server(a.bin, a.res) as (stack, server, url, log):
        probe = start_probe(stack, PROBE, url, TOUR, ["--seconds", "240"], log, PRE)
        try:
            wait_log(probe, log, "^tour complete$", 220, "UI smoke")
        except RuntimeError:
            text = log.read_text(errors="replace")
            if MARKER not in text:
                raise
            print(f"UI smoke failed after {time.monotonic() - started:.0f}s:")
            print(text.split(MARKER, 1)[1].strip())
            return 1
    print(f"UI smoke passed in {time.monotonic() - started:.0f}s")
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(2))
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("UI smoke harness error:", exc, file=sys.stderr)
        sys.exit(2)
