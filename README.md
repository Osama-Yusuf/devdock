<p align="center">
  <img src="assets/icon.svg" width="128" alt="DevDock icon" />
</p>

<h1 align="center">DevDock</h1>

<p align="center"><b>Everything running. One dock.</b><br />Servers, sessions, containers, apps and agents. See who started what and who's waiting on you, then jump in or shut it down.</p>

<p align="center">
  <a href="https://github.com/Osama-Yusuf/devdock/releases/latest"><b>Download for macOS</b></a>
</p>

<p align="center"><img src="docs/dashboard.png" alt="DevDock dashboard" /></p>

<p align="center">Built lean: no frontend framework, under 1% CPU at idle, and changes show up within a second.<br />
<sub>Click a port to open it · click a PID or path to copy it · right-click a path to open a terminal there</sub></p>

## Features

- 🔍 **See everything:** port, project, git branch, runtime, CPU, memory, uptime.
- 🧭 **Know who started it:** group by project or by session, coding agents included.
- 🧹 **Clean up fast:** kill one server, a whole group, or every search match.
- 👻 **Catch leftovers:** idle, orphaned and duplicate servers get flagged. Idle ones can auto-stop.
- 🎯 **No noise:** short-lived test listeners stay hidden, and alerts fire only on real changes.
- 🛠️ **Jump in:** open in your editor, open the branch on GitHub, tail logs.
- 🪟 **tmux aware:** see which pane runs each server and work in it without leaving DevDock.
- 🕘 **History:** restart servers you stopped earlier.
- ⌨️ **Feels native:** menu bar count, launch at login, Mac shortcuts with on-screen hints.

Everything else lives in each row's menu: hover a row and click `⋯`.

<p align="center"><img src="docs/menu.png" alt="Row menu: open in editor, open branch on GitHub, logs, copy, restart, kill" /></p>

Click a server's `tmux` badge and its session opens right here, splits and windows included.

<p align="center"><img src="docs/tmux.png" alt="A tmux session with a split pane, open inside DevDock" /></p>

## Tabs

| Tab | What it shows |
|---|---|
| **Home** `⌘1` | Only what needs you: runaway CPU, memory leaks, crash loops, agents waiting or just finished, forgotten and duplicate servers. Each with its fix, nothing else. |
| **Ports** `⌘2` | Every listening port: flat, by project, or by the agent session that started it. |
| **Sessions** `⌘3` | tmux and Herdr sessions with their folders, branches and ports. Open, rename or kill them, and see which Claude Code ones are working, waiting on you, or idle. |
| **Containers** `⌘4` | Docker containers, images, volumes and build cache, with one-click cleanup. |
| **Apps** `⌘5` | Running Mac apps, menu bar apps and background agents, with every PID they own. Quit, force quit, or kill a single process. |
| **Agents** `⌘6` | Every coding agent running (Claude Code, Codex, OpenCode): what it's doing, where it lives, what it started. Click one to jump to its tmux pane, Herdr terminal or Ghostty tab. |

DevDock reads Claude Code's own status, so it doesn't guess whether a session is working, waiting on a permission prompt, or done. Codex and OpenCode don't report this, so they show no state.

<p align="center"><img src="docs/home.png" alt="Home: runaway CPU, a memory leak, a crash loop, an agent waiting, and things to tidy up" /></p>

<p align="center"><img src="docs/agents.png" alt="Agents: every coding agent, its state, folder and where it runs" /></p>

<p align="center"><img src="docs/sessions.png" alt="Sessions: tmux and Herdr sessions with Claude Code state icons" /></p>

<p align="center"><img src="docs/apps.png" alt="Apps: running Mac apps, menu bar apps and their processes" /></p>

<p align="center"><img src="docs/containers.png" alt="Containers: Docker containers, images, volumes and cleanup" /></p>

## Shortcuts

Hold `⌘`, `⌥` or `⌃` and every button you can reach shows the key to press next.

| Keys | Does |
|---|---|
| `⌘1` – `⌘7` | Switch tab |
| `⌥1` – `⌥9` | Switch inside a tab: grouping, multiplexer, container type, app kind, agent state |
| `⌃1` – `⌃9` | Turn a discovered pattern on or off |
| `⌘F` | Search |
| `⇧⌘G` | Next server grouping |
| `⌘⇧↵` | Terminal fills the window |
| `⌘.` | Close the terminal |
| `⌘,` `⌘Y` | Settings, history |
| `⇧⌘L` `⇧⌘E` | Light/dark, export |
| `?` | All shortcuts and tips |

Drag across rows to select them. `⇧` or `⌘` while dragging adds or removes rows.

## Install

1. Download the `.dmg` from the [latest release](https://github.com/Osama-Yusuf/devdock/releases/latest) and drag DevDock to Applications.
2. The app isn't notarized yet, so macOS blocks the first launch. Run this once:

   ```bash
   xattr -dr com.apple.quarantine /Applications/DevDock.app
   ```

   Or open it, then allow it under System Settings → Privacy & Security → Open Anyway.

Requires macOS 13 or later on Apple Silicon.

## Why

1. **"Port 3000 is already in use."**
   - **Before:** `lsof -i :3000`, then `ps` to work out which project that PID belongs to, then `kill`.
   - **With DevDock:** search `3000`, see the project, branch and uptime, kill it from the row.

   <img src="docs/scenario-port.png" alt="Searching 3000 shows the project, branch and uptime" />

2. **The server you forgot.** A terminal closed days ago, and `uvicorn` is still holding :8000.
   - **Before:** you find out when something else can't start, or from the fan.
   - **With DevDock:** search `idle` and it's there, tagged `orphan` and `idle 3d`. Stop it, or let DevDock stop idle servers for you.

   <img src="docs/scenario-forgotten.png" alt="Idle and orphaned servers" />

3. **Two copies of the same app.** A coding agent doesn't see your dev server is up and starts another one on the next free port.
   - **Before:** two servers on the same code, and you're testing the stale one.
   - **With DevDock:** both are marked `also on :3001`, grouped by the session that started them. Stop a whole session in one click.

   <img src="docs/scenario-duplicate.png" alt="Duplicate servers grouped by the agent session that started them" />

## Development

```bash
git clone https://github.com/Osama-Yusuf/devdock.git
cd devdock
npm install          # builds the icon and emoji pickers
npm start            # run the app (needs Rust and Xcode's command line tools)
npm test             # cargo test
npm run build:mac    # build DevDock.app and the .dmg into src-tauri/target/release/bundle
```

The screenshots come from demo mode, which runs the real UI on seeded data: `DEVDOCK_DEMO=1 DEVDOCK_PORT=4010 cargo run -- serve` in `src-tauri`, then open the link it prints (it carries the key the API needs). Use `serve` only for that: in a browser, every other server on 127.0.0.1 is sent the key cookie too.

A Rust backend (axum, reading processes straight from macOS) in a Tauri shell, plain HTML, CSS and JavaScript on the front. Releases are built with `scripts/release.sh`; the app updates itself from the `latest.json` on the latest GitHub release.

### Local performance check

On macOS, run `npm run perfcheck` before opening a PR. It compares a release built from your working tree with the merge-base of `HEAD` and your local `origin/main`. Use `--base <ref>` to compare with a specific commit or branch tip. The harness prepares both releases with the CI build steps and caches the base binary by commit, Rust toolchain and build environment (including Cargo target, profile and flags) in `.perfcheck/`.

```sh
npm run perfcheck                     # two runs per side, about 36 min
npm run perfcheck -- --quick           # one run per side, about 12 min
npm run perfcheck -- --long            # tab cycle only, one run per side, about 30 min
npm run perfcheck -- --base main --runs 3 --peak 30
npm run perfcheck -- --self-test       # offline checks, including fixture DOM counts
npm run perfcheck -- --self-test-live src-tauri/target/release/devdock  # live DOM counts
```

Estimates assume eight shared tabs and exclude build time. Each build gets a throwaway first launch. Each measured scenario then opens a fresh demo server and WKWebView with temporary data and settings. Sampling waits for a visible page and populated content on each tab. Quick and default visit each shared main tab separately, then cycle through them every two seconds. Base and head alternate going first. Long mode profiles only the tab cycle, measuring base and then head once each by default.

The probe discards the first 16 seconds of each quick profile, 24 seconds by default, or 32 seconds with `--long`. It then samples the combined physical footprint and CPU of the server and WebContent once per second. Quick and default hold each tab for another 16 and 32 seconds respectively. The tab cycle runs for at least four full rotations so both end quartiles include a full rotation. Each long run measures 12 minutes after warm-up. The two measured runs and two discarded launches total 26 minutes 16 seconds of scheduled probe time. Allow about 30 minutes with launch and sampling overhead.

**Growth MB** is the median footprint in the last quarter of the measured time minus the median in the first quarter. Growth uses post-GC samples, collected every two seconds in quick/default and every 15 seconds in long mode, including both endpoints. Long mode fits MB/h as the median of all pairwise slopes between those samples using their actual timestamps. It requires at least 600 seconds between the first and last post-GC sample. Short profiles show `<10 min` in the MB/h column.

The report shows base, head, and head-minus-base deltas using medians across runs. A scenario fails (exit 1) when a gated delta exceeds its configured limit. Peak footprint and CPU use all post-warm-up samples. Peak CPU, per-process CPU and final DOM node counts are informational. One MB is 1,048,576 bytes.

| Flag | Environment variable | Default allowed head-minus-base increase |
|---|---|---|
| `--growth` | `PERFCHECK_GROWTH` | 8 MB in footprint growth (quick/default) |
| `--slope` | `PERFCHECK_SLOPE` | 5 MB/h in post-GC footprint growth rate (long) |
| `--peak` | `PERFCHECK_PEAK` | 20 MB in the peak combined footprint |
| `--avg-cpu` | `PERFCHECK_AVG_CPU` | 5 percentage points in average combined CPU, where 100% is one core |
