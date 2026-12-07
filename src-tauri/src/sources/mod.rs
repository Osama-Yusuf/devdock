//! Sources: each extra view's data. A source scans on its own interval while a page is open,
//! and pushes { type: 'source', id, data } only when the data changed.
//! Actions (POST /api/sources/:id/:action) validate every id against the source's own last scan.
use crate::state::Ctx;
use crate::util::{ApiErr, ApiResult};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

pub mod agents;
pub mod apps;
pub mod coding;
mod focus;
pub mod containers;
pub mod home;
pub mod jobs;
pub mod k8s;
pub mod limits;
pub mod machines;
pub mod sessions;
pub mod storage;
pub mod dupes;
pub mod uninstall;
pub mod worktrees;

pub const IDS: [&str; 11] = ["sessions", "containers", "apps", "coding", "agents", "limits", "home", "machines", "storage", "jobs", "k8s"];

/// A command to run in DevDock's terminal (or Terminal.app)
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TermSpec {
    pub file: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    /// typed in once the far side prints `input_when` (or at once), so it never shows in a command line
    pub input: Option<String>,
    pub input_when: Option<String>,
    /// a one-shot command: its output stays on screen when it ends
    pub keep: bool,
}

#[derive(Default)]
pub struct Sources {
    pub sessions: sessions::Sessions,
    pub containers: containers::Containers,
    pub apps: apps::Apps,
    pub coding: coding::Coding,
    pub agents: agents::Agents,
    pub limits: limits::Limits,
    pub home: home::Home,
    pub machines: machines::Machines,
    pub storage: storage::Storage,
    pub jobs: jobs::Jobs,
    pub k8s: k8s::K8s,
    latest: Mutex<HashMap<&'static str, Arc<str>>>,
    pokes: [Notify; 11],
    /// k8s scans finished: (when the last finished scan started, ms) and a bell for waiters
    /// k8s scans: (how many started, the number of the last one finished) and a bell for waiters
    k8s_done: (std::sync::atomic::AtomicU64, std::sync::atomic::AtomicU64, Notify),
}

fn idx(id: &str) -> Option<usize> { IDS.iter().position(|x| *x == id) }

impl Sources {
    async fn scan(&self, c: &Ctx, id: &str) -> ApiResult<Value> {
        match id {
            "sessions" => self.sessions.scan(c).await,
            "containers" => self.containers.scan(c).await,
            "apps" => self.apps.scan(c).await,
            "coding" => self.coding.scan(c).await,
            "agents" => self.agents.scan(c).await,
            "limits" => self.limits.scan(c).await,
            "home" => self.home.scan(c).await,
            "machines" => self.machines.scan(c).await,
            "storage" => self.storage.scan(c).await,
            "jobs" => self.jobs.scan(c).await,
            "k8s" => self.k8s.scan(c).await,
            _ => Err(ApiErr::gone("Unknown source")),
        }
    }

    pub async fn action(&self, c: &Ctx, id: &str, name: &str, p: &Value) -> ApiResult<Value> {
        let r = match id {
            "sessions" => self.sessions.action(c, name, p).await,
            "containers" => self.containers.action(c, name, p).await,
            "apps" => self.apps.action(c, name, p).await,
            "coding" => self.coding.action(c, name, p).await,
            "agents" => self.agents.action(c, name, p).await,
            "home" => self.home.action(c, name, p).await,
            "machines" => self.machines.action(c, name, p).await,
            "storage" => self.storage.action(c, name, p).await,
            "jobs" => self.jobs.action(c, name, p).await,
            "k8s" => self.k8s.action(c, name, p).await,
            _ => Err(ApiErr::gone("Unknown action")),
        };
        // a manual k8s refresh answers once the rescan is published, so the page's spinner stops on the result
        // (the loop runs it, so scans stay one at a time; waits for a scan that started after this request)
        if id == "k8s" && name == "watch" && p["refresh"] == true && r.is_ok() && self.k8s.live() {
            self.k8s.wake.store(false, std::sync::atomic::Ordering::Relaxed);
            let want = self.k8s_done.0.load(std::sync::atomic::Ordering::SeqCst) + 1; // the first scan to start after now
            self.poke("k8s");
            let _ = tokio::time::timeout(std::time::Duration::from_secs(20), async {
                loop {
                    let bell = self.k8s_done.2.notified();
                    if self.k8s_done.1.load(std::sync::atomic::Ordering::SeqCst) >= want { break; }
                    bell.await;
                }
            }).await;
            return r;
        }
        // show the effect right away; reading what's using the Mac changes nothing
        if !(id == "home" && matches!(name, "top" | "usage" | "usageInfo" | "netKeep") || id == "machines" && matches!(name, "usage" | "portHealth" | "portPhone") || id == "storage" && matches!(name, "tree" | "clean" | "reveal" | "freed" | "volumes") || id == "agents" && name == "models" || id == "coding" && name == "worktrees" || id == "jobs" && name == "detail" || id == "k8s" && !self.k8s.wake.swap(false, std::sync::atomic::Ordering::Relaxed)) { self.poke(id); }
        r
    }

    pub async fn terminal(&self, c: &Ctx, id: &str, p: &Value) -> ApiResult<Option<TermSpec>> {
        match id {
            "sessions" => self.sessions.terminal(c, p).await,
            "containers" => self.containers.terminal(c, p).await,
            "agents" => Ok(self.agents.terminal(c, p)),
            "machines" => self.machines.terminal(c, p),
            _ => Ok(None),
        }
    }

    fn interval(&self, id: &str) -> Duration {
        Duration::from_millis(match id {
            "sessions" | "coding" => 2000,
            "apps" | "machines" => 3000,
            "containers" | "home" => 5000,
            "k8s" => if self.k8s.backing_off() { 30_000 } else { 5000 },
            "agents" => if self.agents.any_running() { 1000 } else { 5000 },
            "limits" => 5 * 60_000,
            "jobs" => 60_000, // the server can't tell which tab a page shows
            "storage" => if self.storage.running() { 500 } else { 10_000 },
            _ => 5000,
        })
    }

    pub fn poke(&self, id: &str) { if let Some(i) = idx(id) { self.pokes[i].notify_one(); } }

    /// The latest message of every source, for a page that just connected
    pub fn latest(&self) -> Vec<Arc<str>> { self.latest.lock().unwrap().values().cloned().collect() }

    fn changed(&self, id: &'static str, data: Value) -> Option<Arc<str>> {
        let mut msg = json!({ "type": "source", "id": id });
        msg["data"] = data;
        let msg = msg.to_string();
        let mut l = self.latest.lock().unwrap();
        if l.get(id).is_some_and(|m| **m == msg) { return None; }
        let msg: Arc<str> = msg.into();
        l.insert(id, msg.clone());
        Some(msg)
    }

    pub(crate) async fn poll(&self, c: &Ctx, id: &'static str) {
        match self.scan(c, id).await {
            Ok(data) => { if let Some(msg) = self.changed(id, data) { c.hub.send(msg); } }
            Err(e) => eprintln!("Source {id}: {e}"),
        }
    }

    /// One loop per source: scans while someone is looking, sleeps otherwise
    pub async fn run(&'static self, c: &'static Ctx, id: &'static str) {
        let i = idx(id).unwrap();
        loop {
            if c.hub.clients() == 0 {
                tokio::select! { _ = c.hub.joined.notified() => {}, _ = self.pokes[i].notified() => {} }
                continue;
            }
            let seq = if id == "k8s" { self.k8s_done.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1 } else { 0 };
            self.poll(c, id).await;
            if id == "k8s" { self.k8s_done.1.store(seq, std::sync::atomic::Ordering::SeqCst); self.k8s_done.2.notify_waiters(); }
            // k8s spawns kubectl only while a page shows it: otherwise sleep until a watch pokes it
            if id == "k8s" && !self.k8s.live() { self.pokes[i].notified().await; continue; }
            tokio::select! {
                _ = tokio::time::sleep(self.interval(id)) => {}
                _ = self.pokes[i].notified() => {}
                _ = c.hub.joined.notified() => {}
            }
        }
    }
}

/// The error sources return for an id that isn't in their last scan
pub fn gone(msg: &str) -> ApiErr { ApiErr::gone(msg) }

pub fn unknown() -> ApiErr { ApiErr::gone("Unknown action") }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_changed_messages_are_sent_and_the_latest_is_kept() {
        let s = Sources::default();
        assert!(s.changed("apps", json!([1])).is_some());
        assert!(s.changed("apps", json!([1])).is_none());
        let msg = s.changed("apps", json!([2])).unwrap();
        assert_eq!(&*msg, r#"{"type":"source","id":"apps","data":[2]}"#);
        assert!(s.changed("apps", json!([2])).is_none());
        assert_eq!(s.latest(), [msg]);
    }
}
