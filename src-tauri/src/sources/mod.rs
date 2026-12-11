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

mod action_body;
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

/// Sources only their own tab reads: they sleep while that tab is turned off
pub const TAB_GATED: [&str; 2] = ["machines", "jobs"];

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

/// Dispatch selects the operation and its poller policy together. Keep the
/// policy even when executing the operation returns an error.
pub(super) struct Action<'a> {
    refresh: bool,
    operation: futures_util::future::BoxFuture<'a, ApiResult<Value>>,
}

impl<'a> Action<'a> {
    fn refresh(operation: impl Future<Output = ApiResult<Value>> + Send + 'a) -> Self {
        Self { refresh: true, operation: Box::pin(operation) }
    }

    fn quiet(operation: impl Future<Output = ApiResult<Value>> + Send + 'a) -> Self {
        Self { refresh: false, operation: Box::pin(operation) }
    }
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
        let action = self.dispatch(c, id, name, p);
        self.finish(id, action).await
    }

    async fn finish(&self, id: &str, action: Action<'_>) -> ApiResult<Value> {
        let result = action.operation.await;
        if action.refresh { self.poke(id); }
        result
    }

    fn dispatch<'a>(&'a self, c: &'a Ctx, id: &str, name: &'a str, p: &'a Value) -> Action<'a> {
        match id {
            "sessions" => Action::refresh(self.sessions.action(c, name, p)),
            "containers" => Action::refresh(self.containers.action(c, name, p)),
            "apps" => Action::refresh(self.apps.action(c, name, p)),
            "coding" => self.coding.action(c, name, p),
            "agents" => self.agents.action(c, name, p),
            "home" => self.home.action(c, name, p),
            "machines" => self.machines.action(c, name, p),
            "storage" => self.storage.action(c, name, p),
            "jobs" => self.jobs.action(c, name, p),
            "k8s" => self.k8s.action(c, name, p),
            _ => Action::refresh(async { Err(unknown()) }),
        }
    }

    pub async fn terminal(&self, c: &Ctx, id: &str, p: &Value) -> ApiResult<Option<TermSpec>> {
        match id {
            "sessions" => self.sessions.terminal(c, p).await,
            "containers" => self.containers.terminal(c, p).await,
            "agents" => Ok(self.agents.terminal(c, p)),
            "machines" => self.machines.terminal(c, p),
            "k8s" => self.k8s.terminal(c, p),
            _ => Ok(None),
        }
    }

    fn interval(&self, id: &str) -> Duration {
        Duration::from_millis(match id {
            "sessions" | "coding" => 2000,
            "apps" | "machines" => 3000,
            "containers" | "home" => 5000,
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
            // k8s publishes only kubectl and the contexts, when a probe asks: rows go back in each fetch's own answer
            if id == "k8s" { self.pokes[i].notified().await; }
            else if c.hub.clients() == 0 || TAB_GATED.contains(&id) && c.settings.tab_hidden(id) {
                tokio::select! { _ = c.hub.joined.notified() => {}, _ = self.pokes[i].notified() => {} }
                continue;
            }
            self.poll(c, id).await;
            if id == "k8s" { continue; }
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

#[cfg(test)]
#[tokio::test]
async fn refresh_notifications_for_each_source_action() {
    use futures_util::FutureExt;
    let dir = tempfile::tempdir().unwrap();
    let c = crate::state::test_ctx(dir.path());

    // The two lists on each row give actions that wake the poller and actions that leave it asleep.
    let cases = [
        ("sessions", "kill rename show unknown", ""),
        ("containers", "stack locateCompose canShell stopK8s start stop restart removeContainer removeImage removeVolume prune unknown", ""),
        ("apps", "quit forceQuit kill show reveal restart unknown", ""),
        ("coding", "focus worktreeRemove stop unknown", "worktrees"),
        ("agents", "start reply stop dismiss unknown", "models"),
        ("limits", "unknown", ""),
        ("home", "kill reveal usageClear usageReveal unknown", "top usage usageInfo netKeep"),
        ("machines", "sshTarget pinPort nearby add act sessions sshCheck customize picture repair confirm remove unknown", "usage portHealth portPhone"),
        ("storage", "scan stop thinSnapshots run stopClean trash uninstall dupes dupesTrash fda unknown", "tree clean reveal freed volumes chooseFolder trashCheck dupesLook dupesReveal fdaNow appOpen apps"),
        ("jobs", "name tryStop create save toggle delete run bulk unknown", "detail reveal probe which complete dryrun pick try log"),
        ("k8s", "probe unknown", "object fetch namespaces"),
    ];
    assert_eq!(cases.map(|(id, _, _)| id), IDS);
    for (id, yes, no) in cases {
        for (expected, actions) in [(true, yes), (false, no)] {
            for action in actions.split_whitespace() {
                // Exercise dispatch and notification without running the selected side effect.
                let selected = c.sources.dispatch(&c, id, action, &Value::Null);
                let stub = Action { operation: Box::pin(async { Err(unknown()) }), ..selected };
                let _ = c.sources.finish(id, stub).await;
                let notified = c.sources.pokes[idx(id).unwrap()].notified().now_or_never();
                assert_eq!(notified.is_some(), expected, "{id}/{action}");
            }
        }
    }
}
