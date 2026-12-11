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
use crate::util::{ApiErr, ApiResult, Get, now_ms, run};
use applications::{open_pid, running};
use cleanup::{freed_log, log};
use findings::open_app;
pub use findings::{How, Item, docker_size, findings};
use map::view;
pub use remove::safe;
use remove::trash;
use serde_json::{Value, json};
pub use state::Storage;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::Ordering;
use std::time::Duration;
pub use volumes::{Device, Mount, browsable, full_disk_access, listed};
use volumes::{disk_pick, host_of, mount_pick, vol_of};

impl Storage {
    pub(super) fn refreshes(action: &str) -> bool {
        !matches!(action, "tree" | "clean" | "reveal" | "freed" | "volumes" | "chooseFolder")
    }

    pub async fn action(&self, c: &Ctx, name: &str, p: &Value) -> ApiResult<Value> {
        if c.demo && demo_refuses(name) { return Err(ApiErr::bad("Not in the demo")); }
        match name {
            "scan" | "stop" if c.demo => Ok(json!({})),
            "volumes" if c.demo => Ok(json!([])),
            "chooseFolder" if c.demo => Ok(json!({ "cancelled": true })),
            // a folder of its own as the map root, scanned like a disk (read-only)
            "chooseFolder" => {
                let Some(path) = crate::util::choose_folder("Pick a folder to map").await else { return Ok(json!({ "cancelled": true })) };
                let path = match path.trim_end_matches('/') { "" => "/", p => p };
                let h = host_of(path).ok_or_else(|| ApiErr::gone("That folder's disk isn't mounted"))?;
                let host = json!({ "path": h.path, "name": h.path.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("Macintosh HD"),
                    "total": h.total, "free": h.free });
                if h.path != path { return Ok(json!({ "path": path, "host": host })); } // a plain folder
                // a mount's own root: a disk when the picker lists it, judged like the listing judges it
                let owned = path.to_string();
                let (listed, excluded) = tokio::task::spawn_blocking(move || mount_pick(&owned)).await.unwrap_or_default();
                match disk_pick(path, listed, excluded).map_err(ApiErr::bad)? {
                    Some(disk) => Ok(json!({ "path": disk, "disk": true })),
                    None => Ok(json!({ "path": path, "host": host })),
                }
            }
            "volumes" => { self.vol_map(vol_of(p)); Ok(json!(self.volumes(false).await)) } // the page is looking at it: keep its map
            "tree" if c.demo && !vol_of(p).is_empty() => {
                let t = crate::demo::get_frozen("storageVolTree");
                if vol_of(p) == t.str_of("path") && matches!(p.str_of("path"), "" | "/") { Ok(t) } else { Err(ApiErr::gone("No demo scan for that disk")) }
            }
            "clean" if c.demo => Ok(json!({ "items": crate::demo::get_frozen("storageClean") })),
            "thinSnapshots" => self.thin_snapshots(c, p).await,
            "scan" if !vol_of(p).is_empty() => {
                let path = vol_of(p).to_string();
                // a fresh look at the mount table (never a stat that waits on a server): it may have just been plugged in or out
                let folder = p["folder"] == true;
                let Some(host) = host_of(&path).filter(|h| folder || h.path == path) else {
                    return Err(ApiErr::gone(if folder { "That folder's disk isn't mounted" } else { "That disk is no longer mounted" }));
                };
                if !self.begin_volume(&path, &host.path).map_err(ApiErr::bad)? { return Ok(json!({})); }
                let me = &crate::state::ctx().sources.storage;
                tokio::task::spawn_blocking(move || { me.walk_volume(&path); crate::state::ctx().sources.poke("storage"); });
                Ok(json!({}))
            }
            "stop" if !vol_of(p).is_empty() => {
                // the page sees it stopped now, even if the walk is stuck on a network mount
                self.vprog.stop.store(true, Ordering::Relaxed);
                self.vol.lock().unwrap().running = false;
                Ok(json!({}))
            }
            "scan" => self.start(p["quick"] == true),
            "stop" => {
                let _st = self.st.lock().unwrap(); // order Stop with starting and publishing a scan
                self.prog.stop.store(true, Ordering::Relaxed);
                self.quick.lock().unwrap().prog.stop.store(true, Ordering::Relaxed);
                self.scan_stopped.notify_waiters();
                Ok(json!({}))
            }
            "tree" => {
                let t = self.map_for(c, p).await.ok_or_else(|| ApiErr::gone("Scan first"))?;
                let path = p.str_of("path");
                let i = if path.is_empty() || path == "/" { 0 } else { t.find(path).ok_or_else(|| ApiErr::gone("That folder is gone"))? };
                Ok(view(&t, i, p["depth"].as_u64().unwrap_or(4).min(6) as usize))
            }
            "freed" => Ok(freed_log(c, *self.since.get_or_init(now_ms))),
            "clean" => {
                // apps open and quit after the scan, so "Quit X first" is checked again on every ask
                let running = running(c).await;
                let mut st = self.st.lock().unwrap();
                for i in st.items.iter_mut().filter(|i| i.id.starts_with("appcache:")) { i.blocked = open_app(&i.id["appcache:".len()..], &running); }
                Ok(json!({ "items": st.items.iter().map(Item::json).collect::<Vec<_>>() }))
            }
            "run" => self.run(c, p.str_of("id"), p.str_of("step")).await,
            "stopClean" => Ok(json!({ "active": self.tools.stop(p.str_of("step")) })),
            // the bin asks before it takes something: the same rules a trash runs by, nothing moved
            "trashCheck" => {
                let path = p.str_of("path").to_string();
                if !self.tree(c).await.is_some_and(|t| t.size(&path).is_some()) { return Err(ApiErr::gone("That isn't in the last scan")); }
                if c.demo { return Err(ApiErr::bad("Not in the demo")); }
                safe(&path, &c.data).map_err(ApiErr::bad)?;
                Ok(json!({ "size": self.size_of(&path) }))
            }
            "trash" | "reveal" => {
                let path = p.str_of("path").to_string();
                if name == "trash" && !vol_of(p).is_empty() { return Err(ApiErr::bad("Only on the startup disk")); }
                let known = self.map_for(c, p).await.is_some_and(|t| t.size(&path).is_some());
                if !known { return Err(ApiErr::gone("That isn't in the last scan")); }
                if name == "reveal" {
                    if !Path::new(&path).exists() { return Err(ApiErr::gone("It's gone")); }
                    run("/usr/bin/open", &["-R", &path], Duration::from_secs(10)).await;
                    return Ok(json!({}));
                }
                if c.demo { return Err(ApiErr::bad("Not in the demo")); }
                let _map = self.hold(c).await;
                let p = safe(&path, &c.data).map_err(ApiErr::bad)?;
                let size = self.size_of(&path);
                let to = trash(&p).map_err(|e| ApiErr::new(500, e))?;
                log(c, json!({ "do": "trash", "path": path, "size": size, "to": to }));
                self.forget(&path, size);
                Ok(json!({ "size": size }))
            }
            "apps" => self.apps(c).await,
            // granted Full Disk Access since the list was made? (macOS applies it only after a restart)
            "fdaNow" => Ok(json!({ "fda": full_disk_access() })),
            "appOpen" => {
                let bid = self.apps.lock().unwrap().0.iter().find(|a| a.id == p.str_of("id")).map(|a| a.bid.clone()).ok_or_else(|| ApiErr::gone("List the apps again"))?;
                Ok(json!({ "pid": open_pid(c, &bid).await }))
            }
            "uninstall" => self.uninstall(c, p).await,
            "dupes" => {
                if p["start"] == true { self.tree(c).await; self.find_dupes()?; }
                let (running, at, groups) = &*self.dupes.lock().unwrap();
                Ok(json!({ "running": running, "at": at, "done": self.dprog.done.load(Ordering::Relaxed), "total": self.dprog.total.load(Ordering::Relaxed),
                    "groups": groups.iter().map(|g| json!({ "id": g.id, "size": g.size, "files": g.files.iter().map(|f| json!({ "path": f.0, "mtime": f.1, "shared": f.2 })).collect::<Vec<_>>() })).collect::<Vec<_>>() }))
            }
            "dupesReveal" => {
                let path = p.str_of("path");
                if !self.dupes.lock().unwrap().2.iter().any(|g| g.files.iter().any(|f| f.0 == path)) { return Err(ApiErr::gone("Find duplicates again")); }
                if !Path::new(path).exists() { return Err(ApiErr::gone("It's gone")); }
                run("/usr/bin/open", &["-R", path], Duration::from_secs(10)).await;
                Ok(json!({}))
            }
            "dupesTrash" => self.trash_dupes(c, p).await,
            // every copy side by side in Quick Look (arrows or the grid button flip between them)
            "dupesLook" => {
                let paths: Vec<String> = self.dupes.lock().unwrap().2.iter().find(|g| g.id == p.str_of("id")).map(|g| g.files.iter().map(|f| f.0.clone()).filter(|f| Path::new(f).exists()).collect()).ok_or_else(|| ApiErr::gone("Find duplicates again"))?;
                // one panel at a time: a new Preview closes the last; each is reaped when it closes
                static LOOK: Mutex<Option<tokio::sync::oneshot::Sender<()>>> = Mutex::new(None);
                let mut child = tokio::process::Command::new("/usr/bin/qlmanage").arg("-p").args(&paths)
                    .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().map_err(|e| ApiErr::new(500, e.to_string()))?;
                let (tx, rx) = tokio::sync::oneshot::channel();
                drop(LOOK.lock().unwrap_or_else(|e| e.into_inner()).replace(tx)); // the last one's rx fires: it closes
                tokio::spawn(async move { tokio::select! { _ = child.wait() => {}, _ = rx => { let _ = child.kill().await; } } });
                Ok(json!({}))
            }
            "fda" => {
                run("/usr/bin/open", &["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"], Duration::from_secs(10)).await;
                Ok(json!({}))
            }
            _ => Err(super::unknown()),
        }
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
