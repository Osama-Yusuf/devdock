"""Measure two releases under the same WKWebView workload."""
import argparse
import hashlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
from statistics import median
import subprocess
import sys
import tempfile
import threading
import time

PROBE = Path(__file__).with_name("probe").resolve()


BUILT, BUILDING = set(), threading.Lock()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def build_probe(path):
    """Compile probe.swift to path once per process. The stamp holds the hash of source, compiler
    and flags plus the hash of the binary, so a stale or altered binary is rebuilt."""
    path = Path(path)
    with BUILDING:
        if path in BUILT:
            return path
        source, flags = Path(__file__).with_name("probe.swift"), ["-O"]
        version = subprocess.run(["swiftc", "--version"], capture_output=True, check=True).stdout
        key = sha256(source.read_bytes() + version + " ".join(flags).encode())
        stamp = path.with_name(path.name + ".sha256")
        try:
            fresh = stamp.read_text().split() == [key, sha256(path.read_bytes())]
        except OSError:
            fresh = False
        if not fresh:
            # Build and stamp through temp files in the same directory, so concurrent runs never
            # see a half-written binary or a stamp for a different one.
            temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
            result = subprocess.run(["swiftc", *flags, source, "-o", temp], capture_output=True, text=True)
            if result.returncode:
                temp.unlink(missing_ok=True)
                raise RuntimeError("probe build failed:\n" + result.stderr.strip())
            binary = sha256(temp.read_bytes())
            os.replace(temp, path)
            temp.write_text(f"{key} {binary}\n")
            os.replace(temp, stamp)
        BUILT.add(path)
        return path

# The probe may find its WebKit PIDs by elimination, so only one probe starts at a time.
STARTING = threading.Lock()
TOUR = Path(__file__).with_name("tour.js").read_text() + r"""await (async () => {
    const pause = () => new Promise(resolve => setTimeout(resolve, 4000));
    for (const tab of dashboardTabs()) {
        setTab(tab);
        await pause();
    }
    setTab('machines');
    DevDockViews.machines.open(DEMO_MACHINE);
    await pause();
    const keys = machineTabs();
    if (!keys.length) throw Error('missing demo machine tabs');
    for (const key of keys) {
        DevDockViews.machines.tab(key);
        await pause();
    }
    setTab('home');
})()"""


def free_port():
    while True:
        with socket.socket() as sock:
            try:
                sock.bind(("localhost", 0))
            except OSError as exc:
                raise RuntimeError(f"loopback port allocation failed ({exc.strerror})") from exc
            port = sock.getsockname()[1]
            if port != 4045:
                return port


def stop(process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()


def launch(stack, args, log, env=None):
    out = stack.enter_context(log.open("wb"))
    proc = subprocess.Popen(args, stdout=out, stderr=subprocess.STDOUT,
                            env=env, start_new_session=True)
    stack.callback(stop, proc)
    return proc


def redact(text):
    return re.sub(r"__auth/\S+", "__auth/[redacted]", text)


def wait_log(proc, log, pattern, timeout, stage):
    deadline = time.monotonic() + timeout
    while proc.poll() is None and time.monotonic() < deadline:
        match = re.search(pattern, log.read_text(errors="replace"), re.MULTILINE)
        if match:
            return match.group()
        time.sleep(0.2)
    code = proc.poll()
    status = "still running" if code is None else f"exit code {code}"
    details = [f"{stage} failed or timed out ({log.stem}: {status})"]
    if stage == "serve":
        details.append("probe: not started")
    for name in ("probe.log", "serve.log"):
        path = log.with_name(name)
        lines = path.read_text(errors="replace").splitlines()[-20:] if path.exists() else []
        tail = redact("\n".join(lines))
        details.append(f"{name}:\n{tail or '(no output)'}")
    raise RuntimeError("\n".join(details))


def footprint(pid, web):
    args = ["footprint", "-f", "bytes", str(pid)]
    if os.environ.get("GITHUB_ACTIONS") == "true":
        args = ["sudo", "-n", *args]
    result = subprocess.run(args, capture_output=True, text=True, timeout=10)
    total = re.search(r"\bFootprint:[ \t]*(\d+)(?: B)?[ \t]*(?:\(|$)", result.stdout, re.M)
    if result.returncode or not total or "Errors were encountered" in result.stdout:
        raise RuntimeError("footprint could not measure the target")
    js = gfx = 0
    if web:
        for amount, category in re.findall(r"^[ \t]*(\d+)(?: B)?[ \t]+([^\n]+)$", result.stdout, re.M):
            if category.lower().rstrip().endswith("webkit malloc"):
                js += int(amount)
            if category.rstrip().endswith("(graphics)"):
                gfx += int(amount)
        if not js:
            raise RuntimeError("missing WebKit Malloc measurement")
    return tuple(value / 2**20 for value in (int(total[1]), js, gfx))


@contextmanager
def demo_server(binary, resources):
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        root = Path(tmp)
        port = free_port()
        env = dict(os.environ, HOME=tmp, CFFIXED_USER_HOME=tmp, DEVDOCK_DEMO="1", DEVDOCK_DATA=tmp,
                   DEVDOCK_SETTINGS=str(root / "settings.json"), DEVDOCK_STORAGE_ROOT=tmp,
                   DEVDOCK_PORT=str(port), DEVDOCK_RES=str(resources.resolve()))
        server = launch(stack, [binary.resolve(), "serve"], root / "serve.log", env)
        url = wait_log(server, root / "serve.log", rf"http://[^/\s]+:{port}/__auth/\S+", 20, "serve")
        yield stack, server, url, root / "probe.log"


def start_probe(stack, binary, url, script, options, log, pre=""):
    return launch(stack, [build_probe(binary), url, "--pre", "window.__DEVDOCK_APP__=true;" + pre,
                          "--js", script, *options], log)


def measure(binary, resources):
    with demo_server(binary, resources) as (stack, server, url, log):
        with STARTING:
            probe = start_probe(stack, PROBE, url, TOUR, ["--seconds", "480", "--gc", "60"], log)
            ids = json.loads(wait_log(probe, log, r"^\{.*\}$", 45, "WebKit PID discovery"))
        wait_log(probe, log, "^tour complete$", 120, "demo tour")
        wait_log(probe, log, "^gc complete$", 120, "warm-up")
        start = time.monotonic()
        samples = []
        for tick in range(25):
            target = start + tick * 5
            time.sleep(max(0, target - time.monotonic()))
            if server.poll() is not None or probe.poll() is not None:
                raise RuntimeError("target exited during sampling")
            stamp = time.monotonic()
            if stamp - target >= 5:
                raise RuntimeError("footprint missed a sample interval")
            web, js, gfx = footprint(ids["WebContent"], True)
            others = [footprint(pid, False)[0] for pid in (server.pid, ids["GPU"], ids["Networking"])]
            samples.append((stamp, web + sum(others), js, gfx))
        return samples


def growth_rate(samples, column, seconds):
    """Median pairwise growth per time unit, using actual monotonic timestamps."""
    return median(seconds * (b[column] - a[column]) / (b[0] - a[0])
                  for i, a in enumerate(samples) for b in samples[i+1:])


def summarize(runs):
    totals, js, gfx, slopes = [], [], [], []
    for run in runs:
        totals.append(median(s[1] for s in run))
        js.append(median(s[2] for s in run))
        gfx.append(median(s[3] for s in run))
        slopes.append(growth_rate(run, 2, 60))
    samples = [s[1] for run in runs for s in run]
    center = median(samples)
    noise = max(max(totals) - min(totals), 1.4826 * median(abs(x - center) for x in samples))
    return median(totals), median(js), median(gfx), median(slopes), noise


def evaluate(base, head, budget):
    threshold = max(15, 0.1 * base[0], 3 * base[4])
    leak = max(0.5, base[3] + 0.3)
    return [(budget, head[0] > budget), (threshold, head[0] - base[0] > threshold),
            (leak, head[3] > leak)]


def self_test():
    run = [(0, 90, 5, 8), (60, 100, 6, 4), (120, 110, 7, 6), (180, 120, 100, 7),
           (240, 130, 9, 5)]
    side = summarize([run])
    assert side[:4] == (110, 7, 6, 1) and math.isclose(side[4], 14.826)
    assert summarize([run, [(t, v+60, j, g) for t, v, j, g in run]])[4] == 60
    base = (180, 2, 3, 0.3, 0)
    assert evaluate(base, (198, 2, 3, 0.6, 0), 198) == [(198, False), (18, False), (0.6, False)]
    assert all(failed for _, failed in evaluate(base, (201, 2, 3, 0.61, 0), 200))
    assert evaluate(side, side, 200)[1] == (3 * side[4], False)
    print("Memory gate self-test passed")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--self-test", action="store_true")
    for side in ("base", "head"):
        for arg in ("bin", "res"):
            p.add_argument(f"--{side}-{arg}", type=Path)
    p.add_argument("--runs", type=int, default=3)
    p.add_argument("--budget", type=float, default=os.environ.get("MEMGATE_BUDGET_MB", "200"))
    a = p.parse_args()
    if a.self_test:
        self_test()
        return 0
    if not all((a.base_bin, a.base_res, a.head_bin, a.head_res)) or a.runs < 1 or not math.isfinite(a.budget):
        p.error("supply both binaries and resource directories, positive runs and a finite budget")
    base, head = [], []
    # Each pair runs side by side so runner drift lands on both at once; WebKit processes are per app.
    with ThreadPoolExecutor(2) as pool:
        for _ in range(a.runs):
            pair = [pool.submit(measure, a.base_bin, a.base_res), pool.submit(measure, a.head_bin, a.head_res)]
            base.append(pair[0].result())
            head.append(pair[1].result())
    b, h = summarize(base), summarize(head)
    rules = evaluate(b, h, a.budget)
    lines = ["| Metric | Base | Head | Delta | Threshold | Verdict |",
             "|---|---:|---:|---:|---:|---|"]
    for name, index, rule in [("Total budget (MB)", 0, rules[0]), ("Total regression (MB)", 0, rules[1]),
                              ("WebKit Malloc (MB)", 1, None), ("Graphics (MB)", 2, None),
                              ("JS slope (MB/min)", 3, rules[2])]:
        threshold, verdict = ("—", "—") if rule is None else (f"{rule[0]:.2f}", "FAIL" if rule[1] else "PASS")
        lines.append(f"| {name} | {b[index]:.2f} | {h[index]:.2f} | {h[index]-b[index]:+.2f} | {threshold} | {verdict} |")
    table = "\n".join(lines)
    print(table)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a") as file:
            print(table, file=file)
    return int(any(failed for _, failed in rules))


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(2))
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("Memory harness error:", exc, file=sys.stderr)
        sys.exit(2)
