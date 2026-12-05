# DevDock backlog

Ordered by what should happen next. Score = impact (1-5) x urgency (1-5), with a note on why.
"Killer" marks features that could make people pick DevDock over alternatives.

## Now: in progress, finish first

| # | Item | Score | Why |
|---|------|-------|-----|
| 1 | Clean run fixes: Stop mid-step, uv lock hang, failed-step reasons, minimize hit area, pill/bottom bar (`fix/clean-run`) | 25 | Broken on a core flow; users lose trust in a cleaner that hangs |
| 1b | Clean follow-ups from PR #79 round 4: rescan block lost if a scan overlaps the clean or the request drops; "free after" with remote Docker; legacy Docker history credits; flaky PID wait in fixtures | 10 | Edge accounting only, nothing deleted wrongly |
| 2b | Jump follow-ups from PR #78 round 3: herdr desktop-only panes hide "Show in terminal"; tmux inside an hc terminal not raised; client-scoped tmux active-pane | 8 | Rare setups |
| 2c | Apps: Apple's Dock apps (Home, Notes, Music in /System/Applications) only show under the System filter, so they look missing from All; list them with the user's apps, keep system agents under System | 16 | Users can't find or quit them |
| 2d | Storage: break down "Hidden by macOS" (unreadable without Full Disk Access, Time Machine local snapshots, purgeable, other users) with a fix action per part | 15 | A big unexplained slice reads as a bug |
| 2e | Storage: scan any mounted disk (external, other APFS volumes), with a volume picker | 12 | Asked for; walk already stays on one volume |
| 2 | Jump to agent in Rex / tmux / herdr, not only Ghostty (PR #78, review round 2) | 20 | Broken core action for terminal users |
| 3 | WebView memory: finish the bisect, Apps pages of 12, narrow live updates (`fix/webview-memory`) | 25 | 600 MB after a day = uninstalls. Target <= 200 MB |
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
| 12b | Machines: check if a machine is reachable over SSH before offering Open shell; when it isn't, the button says why (port 22 closed, host unreachable, auth refused, no SSH target set) or plainly "Not shellable" | 12 | A dead button that fails silently reads as broken |
| 12c | Machines: verify agent-manifest.json.sig in the desktop before showing "Update available" (agent already verifies before install) | 6 | Badge could point at an update every agent rejects |

## Later

| # | Item | Score | Why |
|---|------|-------|-----|
| 13 | **Killer:** Large media finder in Storage (video/audio/images by size and age) + strong compression with presets, research prior art first (HandBrake, ffmpeg presets, ImageOptim, Squoosh) and integrate, not reinvent | 12 | Big space wins for non-dev users too |
| 14 | Sleeker top nav (left and right), sticky tabs on scroll with a compact layout and subtle animation | 9 | Polish |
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
- Agent self-update from the app + daily auto-update (#75, v1.9.0)
- Memory gate in CI (#74); faster gate (#77, open)
- Worktrees (#49), phone QR (#53), Ports on machines (#73)
