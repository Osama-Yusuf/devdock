<p align="center">
  <img src="assets/icon.svg" width="128" alt="DevDock icon" />
</p>

<h1 align="center">DevDock</h1>

<p align="center">A macOS app that shows everything running on your Mac (dev servers, terminal sessions, containers, coding agents, scheduled jobs) and lets you jump in or shut it down.</p>

<p align="center">
  <a href="https://github.com/Osama-Yusuf/devdock/releases/latest"><b>Download for macOS</b></a>
</p>

<p align="center"><img src="docs/hero.png" alt="DevDock Home tab in light mode" /></p>

## Install

1. Download the `.dmg` from the [latest release](https://github.com/Osama-Yusuf/devdock/releases/latest) and drag DevDock to Applications.
2. If macOS blocks the first launch, run this once, or allow it under System Settings → Privacy & Security → Open Anyway:

   ```bash
   xattr -dr com.apple.quarantine /Applications/DevDock.app
   ```

Requires macOS 13 or later on Apple Silicon. DevDock checks the latest GitHub release and updates itself.

## What's in each tab

| Tab | What it does | |
|---|---|---|
| **Home** `⌘1` | Only what needs you: runaway CPU, memory leaks, crash loops, agents waiting on you, coding plans running low. Each card has its fix. | [screenshot](docs/home.png) |
| **Ports** `⌘2` | Every listening port with its project, git branch, runtime, CPU and memory. Group by project or by the agent session that started it. Idle, orphaned and duplicate servers get flagged. | [screenshot](docs/ports.png) |
| **Sessions** `⌘3` | tmux and Herdr sessions with folders, branches and ports. Open one inside DevDock, rename it or close it. | [screenshot](docs/sessions.png) |
| **Containers** `⌘4` | Docker containers, stacks, images, volumes and build cache, with cleanup. Switch to Kubernetes for pods, workloads, jobs, services and more, with Describe, YAML and Logs. | [Docker](docs/containers.png) · [pod logs](docs/k8s-logs.png) · [jobs](docs/k8s-jobs.png) · [sign-in error](docs/k8s-error.png) |
| **Apps** `⌘5` | Running Mac apps, menu bar apps and background agents with every PID they own. Quit, force quit or kill one process. | [screenshot](docs/apps.png) |
| **Agents** `⌘6` | Claude Code, Codex and OpenCode: what each is doing, its folder and branch, what it started. Click one to jump to its tmux pane, Herdr terminal or Ghostty tab. | [screenshot](docs/agents.png) |
| **Machines** `⌘7` | Other machines (Linux or macOS) running the small DevDock agent: CPU, memory, disk, network and their own problems. | [screenshot](docs/machines.png) |
| **Storage** `⌘8` | What fills your disk, as a map you can drill into, plus caches you can clean, apps to uninstall and duplicate files. Full Disk Access is optional. | [screenshot](docs/storage.png) |
| **Jobs** `⌘9` | launchd agents and cron entries: schedule, status, last exit. Create a job from a simple form. App and system jobs stay hidden unless you ask. | [screenshot](docs/jobs.png) |

Claude Code reports its own state, so DevDock shows whether a session is working, waiting on a prompt or done. Codex and OpenCode don't, so they show no state.

Also: a menu bar icon with a count, launch at login, history to restart stopped servers, and a QR code that opens a dev server on your phone over your local network.

## Shortcuts

Hold `⌘`, `⌥` or `⌃` and every button shows its key. Press `?` for the full list.

| Keys | Does |
|---|---|
| `⌘1` to `⌘9` | Switch tab |
| `⌥1` to `⌥9` | Switch inside a tab (grouping, kind, state, Kubernetes resource) |
| `⌘F` | Search |
| `⇧⌘G` | Next server grouping |
| `C` / `N` | Kubernetes context / namespace |
| `⌘,` / `⌘Y` | Settings / history |
| `⇧⌘L` | Light or dark |

## Privacy

DevDock runs locally. Its API listens on 127.0.0.1 only and needs a key the app holds. There's no telemetry. Network calls go to GitHub for updates, and to machines you add yourself.

## Build from source

Needs Rust, Node and Xcode's command line tools.

```bash
git clone https://github.com/Osama-Yusuf/devdock.git
cd devdock
npm install          # builds the icon and emoji pickers
npm start            # run the app
npm test             # node and cargo tests
npm run build:mac    # DevDock.app and the .dmg in src-tauri/target/release/bundle
```

The screenshots come from demo mode, which runs the real UI on seeded data: `DEVDOCK_DEMO=1 DEVDOCK_PORT=4010 cargo run -- serve` in `src-tauri`, then open the link it prints. Use `serve` only for that: in a browser, every other server on 127.0.0.1 gets the key cookie too.

Run `npm run perfcheck` before a PR. It compares memory and CPU of your tree against `origin/main` in demo mode (`--quick` takes about 12 minutes; `--help` lists the rest).

Stack: a Rust backend (axum) in a Tauri shell, plain HTML, CSS and JavaScript on the front, and a Go agent for remote machines.

## License

[MIT](LICENSE)
