# DevDock backlog

Ordered by what should happen next. Score = impact (1-5) x urgency (1-5), with a note on why.
"Killer" marks features that could make people pick DevDock over alternatives.

## Now: in progress, finish first

| # | Item | Score | Why |
|---|------|-------|-----|
| 1b | Clean follow-ups from PR #79 round 4: rescan block lost if a scan overlaps the clean or the request drops; "free after" with remote Docker; legacy Docker history credits; flaky PID wait in fixtures | 10 | Edge accounting only, nothing deleted wrongly |
| 2b | Jump follow-ups from PR #78 round 3: herdr desktop-only panes hide "Show in terminal"; tmux inside an hc terminal not raised; client-scoped tmux active-pane | 8 | Rare setups |
| 4 | CI that catches critical/high bugs: PR workflows must trigger (they stopped for #76-#78), unit + memgate + a headless UI smoke per tab | 20 | Every bug above reached the user; nothing gated it |
| 5 | Test every change visually and end to end before shipping (screenshots per screen, fake HOME for cleans) | 20 | Process rule, not a feature; part of 4 |

## Next: highest value

| # | Item | Score | Why |
|---|------|-------|-----|
| 6 | **Killer:** Scheduled jobs tab: launchd, cron, systemd timers (Linux), Task Scheduler (Windows later). View status, last run, logs; create, edit, enable/disable, delete. Frictionless, not bloated | 20 | Nobody does this well in one place; fits "everything running on my machine" |
| 7 | **Killer:** Kubernetes mode in Containers: switch context and namespace, pods/deployments/logs, refresh; then create a local cluster (kind, minikube, k3d/k3s, Rancher Desktop) with sane defaults and optional custom config | 16 | Big audience; OrbStack k8s already detected |
| 8 | Faster storage scan while staying 100% accurate (parallel walk, incremental rescan, reuse the map) | 16 | Scan time is the first impression of Storage |
| 9 | Repo refresh: README, description, screenshots | 16 | Nobody installs what they can't see; cheap |
| 10 | Premium onboarding: short, Apple HIG style, pick which tabs you want | 15 | First run decides retention; tab picking also cuts memory |
| 11 | Alerts and notifications (Mac, ntfy, Discord, Slack, webhook, Uptime Kuma push), offline machine alerts, pinned port up/down | 15 | Milestone 3 |
| 12 | Machines parity step 3 part 2: Containers + Docker cleanup UI + Ports on remote machines; then part 3 Sessions over SSH | 12 | Agent data already shipped, UI missing |
| 12c | Machines: verify agent-manifest.json.sig in the desktop before showing "Update available" (agent already verifies before install) | 6 | Badge could point at an update every agent rejects |

## Later

| # | Item | Score | Why |
|---|------|-------|-----|
| 13 | **Killer:** Large media finder in Storage (video/audio/images by size and age) + strong compression with presets, research prior art first (HandBrake, ffmpeg presets, ImageOptim, Squoosh) and integrate, not reinvent | 12 | Big space wins for non-dev users too |
| 15 | Container marketplace (one-click common services) and cleaner Containers/k8s mode switch | 9 | After 7 |
| 16 | AI orb (Milestone 4) | 9 | Fun, not urgent |
| 17 | S.M.A.R.T. disk health, opt-in (agent sudo rule for smartctl only) | 8 | Homelab value |
| 18 | Remote Storage: Docker images/build cache clean, disk map via SSH `du -x`, apt/journal cleans | 8 | After 12 |
| 19 | Run dev servers per project (package.json scripts, Procfile), restart on crash, logs, port-conflict "stop and run" | 8 | From devdash ideas |
| 20 | API-equivalent cost from local Claude/Codex transcripts; usage % in the menu bar | 6 | Nice to have |
| 21 | Process details: children, connections, open files, env; resume ended agent sessions | 6 | Nice to have |
| 22 | Antivirus | ? | Needs a design talk first |
| 23 | Windows and Linux desktop support for the app itself | ? | Large; decide after 6 and 7 |

## Done recently
- Clean run fixes (#79), agent jump in Rex/tmux/herdr (#78), Apple apps in All (#81)
- WebView memory (#82), keep-alive tabs (#89), perfcheck (#88)
- Hidden by macOS breakdown (#87), volume picker (#93, #95), sticky nav (#91)
- SSH reachability hint on Open Shell (#96)
- Agent self-update from the app + daily auto-update (#75, v1.9.0)
- Memory gate in CI (#74); faster gate (#77, open)
- Worktrees (#49), phone QR (#53), Ports on machines (#73)
