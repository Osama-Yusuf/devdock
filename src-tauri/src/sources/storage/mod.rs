//! Routes storage actions to scans, maps and cleanup operations.
mod applications;
mod cleanup;
mod findings;
mod hidden;
mod map;
mod remove;
mod scan;
mod state;
mod tool;
mod volumes;

use crate::state::Ctx;
use crate::sources::Action;
use crate::util::{ApiErr, Get, now_ms, run};
use super::action_body::{decode, CleanStep};
use cleanup::freed_log;
pub use findings::{How, Item, docker_size, findings};
pub use remove::safe;
use serde_json::{Value, json};
pub use state::Storage;
use std::time::Duration;
pub use volumes::{Device, Mount, browsable, full_disk_access, listed};
use volumes::vol_of;

impl Storage {
    pub(super) fn action<'a>(&'a self, c: &'a Ctx, name: &'a str, p: &'a Value) -> Action<'a> {
        let action = match name {
            "scan" | "stop" if c.demo => Action::refresh(async move { Ok(json!({})) }),
            "volumes" if c.demo => Action::quiet(async move { Ok(json!([])) }),
            "chooseFolder" if c.demo => Action::quiet(async move { Ok(json!({ "cancelled": true })) }),
            "chooseFolder" => Action::quiet(Self::choose_folder()),
            "volumes" => Action::quiet(async move { self.vol_map(vol_of(p)); Ok(json!(self.volumes(false).await)) }), // the page is looking at it: keep its map
            "tree" if c.demo && !vol_of(p).is_empty() => Action::quiet(async move {
                let t = crate::demo::get_frozen("storageVolTree");
                if vol_of(p) == t.str_of("path") && matches!(p.str_of("path"), "" | "/") { Ok(t) } else { Err(ApiErr::gone("No demo scan for that disk")) }
            }),
            "clean" if c.demo => Action::quiet(async move { Ok(json!({ "items": crate::demo::get_frozen("storageClean") })) }),
            "thinSnapshots" => Action::refresh(async move { self.thin_snapshots(c, decode(p)?).await }),
            "scan" if !vol_of(p).is_empty() => Action::refresh(async move { self.start_volume(p) }),
            "stop" if !vol_of(p).is_empty() => Action::refresh(async move { self.stop_volume() }),
            "scan" => Action::refresh(async move { self.start(p["quick"] == true) }),
            "stop" => Action::refresh(async move { self.stop_scan() }),
            "tree" => Action::quiet(self.tree_view(c, p)),
            "freed" => Action::quiet(async move { Ok(freed_log(c, *self.since.get_or_init(now_ms))) }),
            "clean" => Action::quiet(self.clean_list(c)),
            "run" => Action::refresh(async move { let step: CleanStep = decode(p)?; self.run(c, &step.id, &step.step).await }),
            "stopClean" => Action::refresh(async move { Ok(json!({ "active": self.tools.stop(&decode::<CleanStep>(p)?.step) })) }),
            "trashCheck" => Action::quiet(async move { self.check_trash(c, decode(p)?).await }),
            "trash" => Action::refresh(async move { self.trash_or_reveal(c, name, decode(p)?).await }),
            "reveal" => Action::quiet(async move { self.trash_or_reveal(c, name, decode(p)?).await }),
            "apps" => Action::quiet(self.apps(c)),
            // granted Full Disk Access since the list was made? (macOS applies it only after a restart)
            "fdaNow" => Action::quiet(async move { Ok(json!({ "fda": full_disk_access() })) }),
            "appOpen" => Action::quiet(self.app_open(c, p)),
            "uninstall" => Action::refresh(async move { self.uninstall(c, decode(p)?).await }),
            "dupes" => Action::refresh(self.duplicates(c, p)),
            "dupesReveal" => Action::quiet(self.reveal_duplicate(p)),
            "dupesTrash" => Action::refresh(async move { self.trash_dupes(c, decode(p)?).await }),
            "dupesLook" => Action::quiet(async move { self.preview_duplicates(p) }),
            "fda" => Action::refresh(async move {
                run("/usr/bin/open", &["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"], Duration::from_secs(10)).await;
                Ok(json!({}))
            }),
            _ => Action::refresh(async move { Err(super::unknown()) }),
        };
        if c.demo && demo_refuses(name) {
            return Action { operation: Box::pin(async { Err(ApiErr::bad("Not in the demo")) }), ..action };
        }
        action
    }
}

/// What the demo never does: anything that touches a real path, app, setting or the cleaner
fn demo_refuses(name: &str) -> bool {
    matches!(name, "reveal" | "trash" | "trashCheck" | "run" | "stopClean" | "uninstall" | "appOpen" | "apps" | "fdaNow"
        | "dupes" | "dupesTrash" | "dupesReveal" | "dupesLook" | "fda" | "thinSnapshots")
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod clean_tests;
