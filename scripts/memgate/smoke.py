"""UI smoke: tour every tab of the demo server in WKWebView and fail on errors, empty views or overflow."""
import argparse
from pathlib import Path
import signal
import subprocess
import sys
import time

from memgate import PROBE, demo_server, start_probe, wait_log

# Collects uncaught errors, rejections and console.error before any app script runs.
PRE = r"""window.__smokeErrors = [];
addEventListener('error', e => __smokeErrors.push('error: ' + (e.message || e.target?.src || e.type)), true);
addEventListener('unhandledrejection', e => __smokeErrors.push('rejection: ' + (e.reason?.stack || e.reason)));
const smokeConsole = console.error.bind(console);
console.error = (...a) => { __smokeErrors.push('console.error: ' + a.map(String).join(' ')); smokeConsole(...a); };"""

TOUR = r"""await (async () => {
    const problems = [];
    const width = document.documentElement.clientWidth;
    const clips = el => ['hidden', 'clip'].includes(getComputedStyle(el).overflowX);
    for (const tab of [...document.querySelectorAll('#tabs [data-tab]')].map(b => b.dataset.tab)) {
        try { setTab(tab); } catch (e) { problems.push(`${tab}: render threw: ${e.message}`); }
        await new Promise(resolve => setTimeout(resolve, 2500));
        const roots = [...document.querySelectorAll('[data-view]')]
            .filter(el => !el.hidden && el.dataset.view.split(' ').includes(tab) && el.getClientRects().length);
        if (!roots.some(el => el.innerText.trim())) problems.push(`${tab}: view is empty`);
        if (document.documentElement.scrollWidth > width + 1)
            problems.push(`${tab}: page scrolls sideways (${document.documentElement.scrollWidth} > ${width})`);
        for (const el of roots.flatMap(root => [...root.querySelectorAll('*')])) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            // Content inside a scroll container may be wider; boxes must fit their clipping pane.
            // Inline text and SVG internals are clipped on purpose (ellipsis, viewBox).
            const boxed = getComputedStyle(el).display !== 'inline' && !(el instanceof SVGElement && el.tagName !== 'svg');
            let box = null;
            for (let p = el.parentElement; p && !box && boxed; p = p.parentElement) {
                const x = getComputedStyle(p).overflowX;
                if (x === 'auto' || x === 'scroll') break;
                if (clips(p)) box = p.getBoundingClientRect();
            }
            const right = box ? box.right : width;
            if (r.right > right + 1 && r.left < right) {
                const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
                    (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '');
                problems.push(`${tab}: ${name} overflows by ${Math.round(r.right - right)}px`);
                break;
            }
        }
        problems.push(...__smokeErrors.splice(0).map(e => `${tab}: ${e}`));
    }
    setTab('home');
    if (problems.length) throw Error('\n' + problems.join('\n'));
})()"""


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--res", type=Path, default=Path("."))
    a = p.parse_args()
    started = time.monotonic()
    with demo_server(a.bin, a.res) as (stack, server, url, log):
        probe = start_probe(stack, PROBE, url, TOUR, ["--seconds", "120"], log, PRE)
        wait_log(probe, log, "^tour complete$", 100, "UI smoke")
    print(f"UI smoke passed in {time.monotonic() - started:.0f}s")
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(2))
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("UI smoke failed:", exc, file=sys.stderr)
        sys.exit(1)
