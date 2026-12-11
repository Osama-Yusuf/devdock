//! Storage tab: what fills the disk (a map of every folder, walk.rs) and what can go.
//! Every cleanup is listed with its exact path or command, size and what happens after,
//! and nothing runs until the page asks for that one item. Caches that rebuild themselves
//! are deleted (that's what frees the space); anything else goes to the Trash.
mod hidden;
mod tool;
use hidden::{Skipped, Snapshots};

use crate::state::Ctx;
use crate::util::{find_bin, home, now_ms, run, ApiErr, ApiResult, Get};
use crate::walk::{self, Node, Progress, Tree, MARKERS};
use super::{dupes, uninstall};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const DATA: &str = "/System/Volumes/Data";
const DAY: i64 = 86_400_000;
/// a project folder untouched this long has build folders worth offering
const STALE: i64 = 30 * DAY;
const MIN_ITEM: u64 = 20 << 20;
/// the quick look's walker threads: all of them, for a fast onboarding number
// ponytail: costs the first full scan ~+25% (only onboarding's first run asks); 2 threads keeps it ~+10% but the number crawls
const QUICK_THREADS: usize = 12;
const LOG: &str = "storage-log.jsonl";
/// the last scan, so a restart opens on it instead of an empty map
const MAP: &str = "storage-map.bin";
const RESCANS: &str = "storage-rescans.json";

// Each command ID invalidates snapshots through the marked scan. A newer full
// scan clears the block even if the app exits between saving the map and a clean.
fn rescan_marks(data: &Path) -> std::io::Result<BTreeMap<String, i64>> {
    match std::fs::read(data.join(RESCANS)) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e),
    }
}

fn save_rescan_mark(data: &Path, id: &str, at: i64) -> std::io::Result<()> {
    let mut marks = rescan_marks(data)?;
    marks.insert(id.into(), at);
    let path = data.join(RESCANS);
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(&marks)?)?;
    std::fs::rename(tmp, path)
}

/// Folders macOS asks the user about (or hides) unless DevDock has Full Disk Access:
/// skipped so a scan never pops a permission prompt
const ASKS: [&str; 11] = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage", "Library/Containers", "Library/Group Containers",
    "Pictures/Photos Library.photoslibrary", "Library/Calendars", "Library/Application Support/AddressBook", "Music/Music"];

// A measurement overlaps an operation if more have started by its end than
// had finished before its first sample. Dropping the guard also covers errors.
#[derive(Default)]
struct Operations {
    starts: AtomicU64,
    finishes: AtomicU64,
}

impl Operations {
    fn start(&self) -> FinishOperation<'_> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        FinishOperation(&self.finishes)
    }
}

struct FinishOperation<'a>(&'a AtomicU64);
impl Drop for FinishOperation<'_> {
    fn drop(&mut self) { self.0.fetch_add(1, Ordering::SeqCst); }
}

#[derive(Default)]
pub struct Storage {
    prog: Arc<Progress>,
    scan_stopped: tokio::sync::Notify,
    snapshot_lock: tokio::sync::Mutex<()>,
    cleans: Operations,
    thinnings: Operations,
    tools: tool::Tools,
    st: Mutex<St>,
    /// the map changed since it was saved (a clean took something off it)
    dirty: AtomicBool,
    /// when DevDock started: "this session" in the freed stats
    since: std::sync::OnceLock<i64>,
    /// the Apps pane's last listing, and each bundle's size by its mtime
    apps: Mutex<(Vec<uninstall::App>, std::collections::HashMap<String, (i64, u64)>)>,
    /// Duplicates: running, when the last search ended, what it found
    dupes: Mutex<(bool, i64, Vec<dupes::Group>)>,
    dprog: Arc<dupes::Prog>,
    /// the low-disk banner went out; quiet until there's room again
    low: AtomicBool,
    /// a weekly clean is waiting on its scan
    week: AtomicBool,
    /// when the map was last needed: it's let go after a while (it's most of DevDock's memory)
    /// and read back from disk on the next look
    used: std::sync::atomic::AtomicI64,
    /// trashes and cleans under way: the map stays while they take things off it
    holds: std::sync::atomic::AtomicUsize,
    /// an automatic check is still running (a clean command can take minutes)
    auto_busy: AtomicBool,
    /// the volume list is being read in the background
    parts_busy: AtomicBool,
    /// another mounted disk's map: in memory only, one disk at a time
    vol: Mutex<VolScan>,
    vprog: Arc<Progress>,
    /// onboarding's quick look: running, what it found so far (it counts up), and the one look
    /// that may write here: a newer one stops the old, whose late results go nowhere
    quick: Mutex<Quick>,
    /// the mounted disks, listed at most every 30s
    /// and the listing in flight: one at a time, so a hung network mount ties up one thread, not one per ask
    vols: tokio::sync::Mutex<(Option<(i64, Vec<Value>)>, Option<tokio::sync::watch::Receiver<Option<Vec<Value>>>>)>,
}

#[derive(Default)]
struct VolScan { path: String, mount: String, gone: String, skipped: usize, running: bool, walking: bool, started: i64, took: i64, at: i64, tree: Option<Arc<Tree>>, used: i64 }

#[derive(Default)]
struct St {
    running: bool,
    started: i64,
    took: i64,
    at: i64,
    tree: Option<Arc<Tree>>,
    items: Vec<Item>,
    snapshots: Snapshots,
    skipped: Option<Skipped>,
    /// the whole scan's size, kept while the map itself is let go
    scanned: Option<u64>,
    disk: Option<(i64, Value)>,
    /// what makes up macOS and swap, read once per scan
    parts: Option<(i64, Value)>,
    restored: bool,
}

/// Onboarding's quick look (Storage::quick_look)
#[derive(Default)]
struct Quick { running: bool, found: u64, prog: Arc<Progress> }

/// One thing the Clean list offers
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: String,
    pub group: &'static str,
    pub title: String,
    pub path: Option<String>,
    /// what cleaning it frees
    pub size: u64,
    /// what it holds on top of that: hard links and clones that other folders share, which stay
    /// on disk until those go too. Listed by size + shared, so nothing drops off the list.
    pub shared: u64,
    pub how: How,
    /// what happens afterwards, in plain words
    pub after: String,
    pub pick: bool,
    pub age: Option<i64>,
    pub blocked: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum How { Delete, Trash, Command(Vec<String>) }

impl Item {
    fn require_rescan(&mut self) {
        (self.size, self.shared) = (0, 0);
        self.blocked = Some("Scan again to measure what remains".into());
    }

    fn json(&self) -> Value {
        let (how, cmd) = match &self.how { How::Delete => ("delete", None), How::Trash => ("trash", None), How::Command(c) => ("command", Some(c.join(" "))) };
        json!({ "id": self.id, "group": self.group, "title": self.title, "path": self.path, "size": self.size, "shared": self.shared, "how": how, "cmd": cmd,
                "after": self.after, "pick": self.pick && self.blocked.is_none(), "age": self.age, "blocked": self.blocked })
    }
}

/// The pid of an app that's open right now, by bundle id
async fn open_pid(c: &Ctx, bid: &str) -> Option<Value> {
    c.sources.poll(c, "apps").await;
    c.sources.apps.last().into_iter().find(|a| a.str_of("bundleId") == bid).map(|a| a["pid"].clone())
}

/// Every app open right now, macOS's own included
async fn running(c: &Ctx) -> Vec<(String, String)> {
    c.sources.poll(c, "apps").await;
    c.sources.apps.last().iter().map(|a| (a.str_of("name").to_string(), a.str_of("bundleId").to_string())).collect()
}

impl Storage {
    pub async fn scan(&self, c: &Ctx) -> ApiResult<Value> {
        if c.demo {
            return Ok(crate::demo::get_frozen("storage"));
        }
        self.since.get_or_init(now_ms);
        self.restore();
        let (mut disk, mut parts) = (self.disk().await, self.parts());
        if disk.is_object() && parts["macos"].is_array() {
            let devs: Vec<String> = mounts().iter().map(|m| unsafe { std::ffi::CStr::from_ptr(m.f_mntfromname.as_ptr()) }.to_string_lossy().into_owned()).collect();
            let (system, other) = macos_total(disk["system"].as_u64().unwrap_or(0), &parts["macos"], &devs);
            disk["system"] = system.into();
            parts["other"] = other.into();
        }
        self.vol_let_go(now_ms() - 5 * 60_000);
        let quick = { let q = self.quick.lock().unwrap(); json!({ "running": q.running, "found": q.found }) };
        let st = self.st.lock().unwrap();
        let (files, bytes) = (self.prog.files.load(Ordering::Relaxed), self.prog.bytes.load(Ordering::Relaxed));
        let scanned = st.tree.as_ref().map(|t| t.nodes[0].size).or(st.scanned);
        Ok(json!({
            "disk": disk,
            "fda": full_disk_access(),
            "demo": c.demo,
            "home": home(),
            "scan": { "running": st.running, "files": files, "bytes": bytes, "started": st.started, "took": st.took, "at": st.at, "scanned": scanned },
            "snapshots": st.snapshots.count,
            "parts": parts,
            "hidden": scanned.map(|n| hidden::breakdown(disk["data"].as_u64().unwrap_or(0), n, st.skipped.as_ref(), st.snapshots)),
            "quick": quick,
            "clean": st.items.iter().filter(|i| i.pick && i.blocked.is_none()).map(|i| i.size).sum::<u64>(),
            // the Clean list's grand total, the sum of its group totals: what cleaning frees (shared bytes stay out)
            "found": st.items.iter().map(|i| i.size).sum::<u64>(),
            "vol": self.vol_json(),
        }))
    }

    pub fn running(&self) -> bool { self.st.lock().unwrap().running || self.vol.lock().unwrap().running || self.quick.lock().unwrap().running }

    /// The mounted disks, listed at most every 30s and only when the page asks
    async fn volumes(&self, fresh: bool) -> Vec<Value> {
        let (old, mut rx) = {
            let mut g = self.vols.lock().await;
            if let Some((t, v)) = g.0.as_ref() { if !fresh && now_ms() - t < 30_000 { return v.clone(); } }
            let rx = g.1.get_or_insert_with(|| {
                let (tx, rx) = tokio::sync::watch::channel(None);
                tokio::spawn(async move {
                    let v = tokio::task::spawn_blocking(volumes).await.unwrap_or_default();
                    let me = &crate::state::ctx().sources.storage;
                    *me.vols.lock().await = (Some((now_ms(), v.clone())), None);
                    let _ = tx.send(Some(v));
                });
                rx
            }).clone();
            (g.0.clone().map(|(_, v)| v).unwrap_or_default(), rx)
        };
        // everyone shares the one listing, waiting at most 5s before taking the last list
        let got = tokio::time::timeout(std::time::Duration::from_secs(5), rx.wait_for(Option::is_some)).await;
        let Ok(Ok(v)) = got.map(|r| r.map(|v| v.clone().unwrap_or_default())) else { return old };
        let path = self.vol.lock().unwrap().path.clone();
        let mount = self.vol.lock().unwrap().mount.clone();
        if !path.is_empty() && host_of(&mount).is_none_or(|h| h.path != mount) { // its disk unmounted: the page lets a folder go too
            self.vol_let_go(i64::MAX);
            self.vol.lock().unwrap().gone = path;
        }
        v
    }

    /// Another disk's map that nobody looked at since `before` goes
    fn vol_let_go(&self, before: i64) {
        let mut v = self.vol.lock().unwrap();
        if !v.running && v.used < before { v.tree = None; v.at = 0; }
    }

    /// The map a tree or reveal reads: the startup disk's, or the picked disk's
    async fn map_for(&self, c: &Ctx, p: &Value) -> Option<Arc<Tree>> {
        if vol_of(p).is_empty() { self.tree(c).await } else { self.vol_map(vol_of(p)) }
    }

    fn vol_map(&self, vol: &str) -> Option<Arc<Tree>> {
        let mut v = self.vol.lock().unwrap();
        v.used = now_ms();
        v.tree.clone().filter(|_| v.path == vol)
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

    async fn thin_snapshots(&self, c: &Ctx, p: &Value) -> ApiResult<Value> {
        const BYTES: u64 = 1_000_000_000;
        if c.demo || cfg!(test) || std::env::var_os("DEVDOCK_STORAGE_ROOT").is_some() {
            return Err(ApiErr::bad("Snapshot thinning is unavailable on this disk"));
        }
        if p["confirmed"] != true || p["bytes"].as_u64() != Some(BYTES) {
            return Err(ApiErr::bad("Confirm the amount to request first"));
        }
        let _lock = self.snapshot_lock.try_lock().map_err(|_| ApiErr::bad("A snapshot operation is already running"))?;
        if self.st.lock().unwrap().snapshots.count.unwrap_or(0) == 0 {
            return Err(ApiErr::gone("No Time Machine snapshots in the scan"));
        }
        let result = run_thinning(c, run("/usr/bin/tmutil", &["thinlocalsnapshots", "/", &BYTES.to_string(), "4"], Duration::from_secs(120)), free_bytes).await;
        let snapshots = Snapshots::read().await;
        let mut st = self.st.lock().unwrap();
        st.snapshots = snapshots;
        st.disk = None;
        result
    }

    /// Every installed app, its size, last use and leftovers (sized), apps you have open marked
    async fn apps(&self, c: &Ctx) -> ApiResult<Value> {
        c.sources.poll(c, "apps").await;
        let open = c.sources.apps.last();
        let sizes = std::mem::take(&mut self.apps.lock().unwrap().1);
        let (list, sizes, out) = tokio::task::spawn_blocking(move || {
            let mut sizes = sizes;
            let list: Vec<uninstall::App> = uninstall::bundles(&uninstall::app_dirs()).iter().filter_map(|p| uninstall::info(p))
                .filter(|a| a.bid != "com.devdock.desktop").collect();
            let used = uninstall::last_used(&list.iter().map(|a| a.path.clone()).collect::<Vec<_>>());
            let lib = uninstall::library();
            let sandbox = full_disk_access();
            let out: Vec<Value> = list.iter().map(|a| {
                let mt = std::fs::metadata(&a.path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
                let size = match sizes.get(&a.path) { Some((m, s)) if *m == mt => *s, _ => { let s = uninstall::size(Path::new(&a.path)); sizes.insert(a.path.clone(), (mt, s)); s } };
                let others: Vec<uninstall::App> = list.iter().filter(|o| o.path != a.path).cloned().collect();
                let left: Vec<Value> = lib.as_ref().map(|lib| uninstall::leftovers(lib, a, &others, sandbox)).unwrap_or_default().iter().map(|l| uninstall::left_json(l, uninstall::size(&l.path))).collect();
                json!({ "id": a.id, "path": a.path, "name": a.name, "bid": a.bid, "version": a.version, "icon": a.icon.is_some(), "size": size, "admin": uninstall::needs_admin(Path::new(&a.path)), "protected": uninstall::protected(Path::new(&a.path)),
                        "used": used.get(&a.path), "left": left })
            }).collect();
            (list, sizes, out)
        }).await.map_err(|e| ApiErr::new(500, e.to_string()))?;
        let out: Vec<Value> = out.into_iter().map(|mut a| { a["pid"] = open.iter().find(|x| x.str_of("bundleId") == a.str_of("bid")).map(|x| x["pid"].clone()).unwrap_or(Value::Null); a }).collect();
        *self.apps.lock().unwrap() = (list, sizes);
        Ok(json!({ "apps": out, "sandbox": full_disk_access() }))
    }

    /// A group's first copy still there, for its thumbnail
    pub fn dupe_file(&self, id: &str) -> Option<String> {
        self.dupes.lock().unwrap().2.iter().find(|g| g.id == id)?.files.iter().map(|f| f.0.clone()).find(|f| Path::new(f).is_file())
    }

    pub fn app_icon(&self, id: &str) -> Option<String> {
        self.apps.lock().unwrap().0.iter().find(|a| a.id == id).and_then(|a| a.icon.clone())
    }

    /// The app to the Trash first (if macOS won't, nothing else is touched), then each picked
    /// leftover that is still one of its leftovers right now
    async fn uninstall(&self, c: &Ctx, p: &Value) -> ApiResult<Value> {
        if c.demo { return Err(ApiErr::bad("Not in the demo")); }
        let id = p.str_of("id").to_string();
        // keepApp: just clean what it left (the app stays, starts fresh next time)
        let keep = p["keepApp"] == true;
        let picks: Vec<String> = p["picks"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
        let (app, others) = tokio::task::spawn_blocking(move || {
            let list: Vec<uninstall::App> = uninstall::bundles(&uninstall::app_dirs()).iter().filter_map(|p| uninstall::info(p)).collect();
            let app = list.iter().find(|a| a.id == id && a.bid != "com.devdock.desktop").cloned();
            (app, list)
        }).await.map_err(|e| ApiErr::new(500, e.to_string()))?;
        let app = app.ok_or_else(|| ApiErr::gone("That app isn't installed any more"))?;
        if !keep && uninstall::protected(Path::new(&app.path)) { return Err(ApiErr::bad(format!("macOS protects {}: it can't be removed", app.name))); }
        if open_pid(c, &app.bid).await.is_some() { return Err(ApiErr::bad(format!("Quit {} first", app.name))); }
        let others: Vec<uninstall::App> = others.into_iter().filter(|o| o.path != app.path).collect();
        let path = app.path.clone();
        // walking and moving take seconds for a big app: off the async workers
        let out = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
            let c = crate::state::ctx();
            let now = uninstall::library().map(|lib| uninstall::leftovers(&lib, &app, &others, full_disk_access())).unwrap_or_default();
            let size = if keep { 0 } else { uninstall::size(Path::new(&app.path)) };
            if !keep {
            // an app owned by another user (App Store, system installs): Finder moves it and asks for your password
            let to = trash(Path::new(&app.path)).or_else(|e| if uninstall::needs_admin(Path::new(&app.path)) {
                uninstall::finder_trash(Path::new(&app.path)).map(|_| "Trash, via Finder".to_string())
            } else { Err(e) }).map_err(|e| ApiErr::bad(if e == "Cancelled" { "Left where it was: the password was cancelled".to_string() } else { format!("{e}. Drag it to the Trash in Finder instead") }))?;
            log(c, json!({ "do": "uninstall", "path": app.path, "bid": app.bid, "size": size, "to": to }));
            }
            let (mut moved, mut failed) = (vec![], vec![]);
            for l in now.iter().filter(|l| picks.iter().any(|x| Path::new(x) == l.path)) {
                let path = l.path.to_string_lossy().into_owned();
                let s = uninstall::size(&l.path);
                match safe(&path, &c.data).and_then(|p| trash(&p)) {
                    Ok(to) => { log(c, json!({ "do": "trash", "path": path, "size": s, "to": to, "of": app.bid })); moved.push(json!({ "path": path, "size": s })); }
                    Err(e) => failed.push(json!({ "path": path, "error": e })),
                }
            }
            Ok(json!({ "size": size, "moved": moved, "failed": failed }))
        }).await.map_err(|e| ApiErr::new(500, e.to_string()))??;
        if !keep { self.apps.lock().unwrap().0.retain(|a| a.path != path); }
        Ok(out)
    }

    /// Walks another disk from its mount path: blocking, a scan already under way wins
    /// Marks a scan of another disk as started, so a Stop right after counts. Ok(false): that disk is already being scanned
    fn begin_volume(&self, path: &str, mount: &str) -> Result<bool, &'static str> {
        let mut v = self.vol.lock().unwrap();
        if v.running { return if v.path == path { Ok(false) } else { Err("Another disk's scan is still finishing. Try again in a moment") }; }
        if v.walking { return Err("The stopped scan is still finishing. Try again in a moment"); }
        // a rescan of the same disk keeps its map until the new one is done
        if v.path != path { *v = VolScan { path: path.into(), mount: mount.into(), ..Default::default() }; }
        v.gone.clear();
        (v.running, v.walking, v.started, v.used) = (true, true, now_ms(), now_ms());
        self.vprog.stop.store(false, Ordering::Relaxed);
        self.vprog.files.store(0, Ordering::Relaxed);
        self.vprog.bytes.store(0, Ordering::Relaxed);
        Ok(true)
    }

    /// Walks another disk from its mount path: blocking, after begin_volume
    fn walk_volume(&self, path: &str) {
        // the startup scan's skip list: folders macOS asks about, counted for the Full Disk Access line
        let h = home().to_string_lossy().into_owned();
        let skip: Vec<String> = if full_disk_access() { vec![] } else {
            ASKS.iter().map(|s| format!("{h}/{s}")).filter(|s| s.starts_with(&format!("{path}/")) && Path::new(s).exists()).collect()
        };
        self.vol.lock().unwrap().skipped = skip.len();
        let tree = walk::walk(path, &skip, &self.vprog);
        let mounted = Path::new(path).is_dir();
        let mut v = self.vol.lock().unwrap();
        (v.running, v.walking) = (false, false);
        if !mounted { (v.tree, v.at) = (None, 0); return; } // the disk went away mid-scan
        if self.vprog.stop.load(Ordering::Relaxed) { return; } // stopped: the last map stays
        (v.tree, v.at, v.took, v.used) = (Some(Arc::new(tree)), now_ms(), now_ms() - v.started, now_ms());
    }

    #[cfg(test)]
    fn scan_volume(&self, path: &str) { if self.begin_volume(path, path) == Ok(true) { self.walk_volume(path); } }

    fn vol_json(&self) -> Value {
        let v = self.vol.lock().unwrap();
        let (files, bytes) = (self.vprog.files.load(Ordering::Relaxed), self.vprog.bytes.load(Ordering::Relaxed));
        json!({ "path": v.path, "gone": v.gone, "skipped": v.skipped, "scan": { "running": v.running, "files": files, "bytes": bytes, "started": v.started, "took": v.took, "at": v.at,
            "scanned": v.tree.as_ref().map(|t| t.nodes[0].size) } })
    }

    fn start(&self, quick: bool) -> ApiResult<Value> {
        let c = crate::state::ctx();
        {
            let mut st = self.st.lock().unwrap();
            if st.running { return Ok(json!({})); }
            self.prog.stop.store(false, Ordering::Relaxed);
            (st.running, st.started) = (true, now_ms());
            // onboarding asks, with no list yet: a quick look at only where findings live, while the full walk runs
            if quick && st.at == 0 && st.items.is_empty() { self.quick_look(c); }
        }
        self.prog.files.store(0, Ordering::Relaxed);
        self.prog.bytes.store(0, Ordering::Relaxed);
        tokio::spawn(async move {
            let me = &c.sources.storage;
            let h = home().to_string_lossy().into_owned();
            // tests point this at a folder of their own, so nothing real is ever offered
            let root = std::env::var("DEVDOCK_STORAGE_ROOT").unwrap_or(DATA.into());
            let prefix = if root == DATA { DATA } else { "" };
            let skip: Vec<String> = if full_disk_access() { vec![] } else { ASKS.iter().map(|s| format!("{prefix}{h}/{s}")).collect() };
            let tree = tokio::task::spawn_blocking(move || me.walk(&root, &skip, &c.data)).await.ok();
            let stopped = me.prog.stop.load(Ordering::Relaxed);
            let tree = tree.filter(|_| !stopped).map(Arc::new);
            let items = match &tree { Some(t) => me.list(c, t, now_ms()).await, None => vec![] };
            let published = me.finish_scan(tree, items).await;
            c.sources.poke("storage");
            if published { me.save(c).await; }
        });
        Ok(json!({}))
    }

    /// The Clean list's own rules (findings, DerivedData, simulators, Docker) run over a few walks of
    /// just the places they look: caches, Xcode, the usual project folders. Each walk counts a
    /// hard link or clone with a name outside it as shared, never freed, so this is at most what
    /// the full scan finds there: "at least". Read-only, like the scan.
    fn quick_look(&self, c: &'static Ctx) {
        let prog = Arc::new(Progress::default());
        { let mut q = self.quick.lock().unwrap(); q.prog.stop.store(true, Ordering::Relaxed); *q = Quick { running: true, found: 0, prog: prog.clone() }; }
        tokio::spawn(async move {
            let me = &c.sources.storage;
            // still the current look, not stopped: only then does it publish
            let live = || { let q = me.quick.lock().unwrap(); Arc::ptr_eq(&q.prog, &prog) && !prog.stop.load(Ordering::Relaxed) };
            let set = |running: bool, total: u64| { let mut q = me.quick.lock().unwrap(); if Arc::ptr_eq(&q.prog, &prog) { (q.running, q.found) = (running, total); } c.sources.poke("storage"); };
            let h = home().to_string_lossy().into_owned();
            let hdev = std::fs::metadata(&h).map(|m| std::os::unix::fs::MetadataExt::dev(&m)).ok();
            // tests: no docker from outside the fixture
            let mut dock = (!cfg!(test)).then(|| tokio::spawn(docker()));
            // the package caches first (a number in a second or two), Xcode last before projects (simctl is slow)
            let mut roots: Vec<String> = CACHES.iter().map(|x| format!("{h}/{}", x.1)).filter(|p| !p.starts_with(&format!("{h}/Library/Caches/"))).collect();
            roots.extend([format!("{h}/Library/Caches"), format!("{h}/Library/Developer")]);
            // ponytail: common project roots only; a project elsewhere waits for the full scan
            roots.extend(["repos", "code", "Code", "Projects", "projects", "Developer", "src", "dev", "work", "git", "github"].map(|d| format!("{h}/{d}")));
            let (mut total, mut walked) = (0, vec![]);
            for root in roots {
                if !live() { break; }
                if dock.as_ref().is_some_and(|d| d.is_finished()) { total += docker_freed(dock.take().unwrap().await.unwrap_or_default()); }
                if !quick_root(&root, hdev, &h, &mut walked) { continue; }
                let (r, p) = (root.clone(), prog.clone());
                let Ok(t) = tokio::task::spawn_blocking(move || walk::walk_partial(&r, &p, QUICK_THREADS)).await else { continue };
                let mut items = findings(&t, &h, now_ms(), &[], |b| find_bin(b).is_some());
                if root.ends_with("/Library/Developer") {
                    // Stop drops simctl (kill_on_drop) and ends the walk in sims_free
                    let gone = async { while !prog.stop.load(Ordering::Relaxed) { tokio::time::sleep(Duration::from_millis(100)).await; } };
                    tokio::select! { (d, s) = async { tokio::join!(derived_data(&t, &h), simulators(&t, &h, prog.clone())) } => { items.extend(d); items.extend(s); }, _ = gone => break }
                }
                if !live() { break; }
                quick_sizes(&mut items, &t, &root);
                settle(&mut items);
                total += items.iter().map(|i| i.size).sum::<u64>();
                set(true, total);
            }
            if let Some(d) = dock.filter(|_| live()) { total += docker_freed(d.await.unwrap_or_default()); }
            set(false, total);
        });
    }

    fn walk(&self, root: &str, skip: &[String], data: &Path) -> Tree {
        // Restore may still be rebuilding the clean list. Only the tree is needed here.
        let previous = self.st.lock().unwrap().tree.clone();
        let previous = previous.or_else(|| Tree::load(&data.join(MAP)).map(|(t, _)| Arc::new(t)));
        // ~/.gradle is Gradle's own cache, not a project's .gradle: itemized, so ~/.gradle/caches is listed
        let open = [format!("{}{}/.gradle", if root == DATA { DATA } else { "" }, home().to_string_lossy())];
        let mut tree = walk::walk_open(root, skip, &open, &self.prog);
        if root == DATA { tree.show.clear(); }
        if let Some(old) = previous { hidden::estimate_folders(&mut tree, &old); }
        tree
    }

    async fn finish_scan(&self, tree: Option<Arc<Tree>>, items: Vec<Item>) -> bool {
        let stopped = self.scan_stopped.notified();
        let evidence = if tree.is_some() && !self.prog.stop.load(Ordering::Relaxed) {
            tokio::select! {
                _ = stopped => None,
                result = async {
                    let lock = self.snapshot_lock.lock().await;
                    (lock, Snapshots::read().await)
                } => Some(result),
            }
        } else { None };
        let skipped = tree.as_ref().and_then(|t| t.denied.as_ref()).map(|paths| Skipped::from_paths(paths, &home()));
        let mut st = self.st.lock().unwrap();
        st.running = false;
        // the full list is out: onboarding reads it now, the quick look has nothing to add
        { let mut q = self.quick.lock().unwrap(); q.prog.stop.store(true, Ordering::Relaxed); q.running = false; }
        st.disk = None;
        if let (Some(t), Some((_lock, snaps))) = (tree, evidence) {
            if !self.prog.stop.load(Ordering::Relaxed) {
                st.skipped = skipped;
                (st.scanned, st.tree, st.items, st.at, st.took, st.snapshots) =
                    (Some(t.nodes[0].size), Some(t), items, now_ms(), now_ms() - st.started, snaps);
                self.used.store(now_ms(), Ordering::Relaxed);
                return true;
            }
        }
        self.week.store(false, Ordering::Relaxed);
        false
    }

    /// Off the async workers: reads every candidate's bytes
    fn find_dupes(&self) -> ApiResult<()> {
        let tree = self.st.lock().unwrap().tree.clone().ok_or_else(|| ApiErr::gone("Scan the map first"))?;
        if std::mem::replace(&mut self.dupes.lock().unwrap().0, true) { return Ok(()); }
        self.dprog.done.store(0, Ordering::Relaxed);
        self.dprog.total.store(0, Ordering::Relaxed);
        let prog = self.dprog.clone();
        tokio::task::spawn_blocking(move || {
            // a panic still ends the run, so "Comparing" never sticks
            let groups = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| dupes::find(dupes::candidates(&tree, &home().to_string_lossy()), &prog))).unwrap_or_default();
            let c = crate::state::ctx();
            *c.sources.storage.dupes.lock().unwrap() = (false, now_ms(), groups);
        });
        Ok(())
    }

    /// Picked copies to the Trash. Never a group's last copy, and only while the copy kept and the
    /// one going still hold the bytes the search found (a file edited since isn't a duplicate)
    async fn trash_dupes(&self, c: &Ctx, p: &Value) -> ApiResult<Value> {
        if c.demo { return Err(ApiErr::bad("Not in the demo")); }
        let _map = self.hold(c).await;
        let picks: Vec<String> = p["paths"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
        let groups = self.dupes.lock().unwrap().2.clone();
        let out = tokio::task::spawn_blocking(move || {
            // one run at a time: two at once could each count the other's pick as the copy kept
            static ONE: Mutex<()> = Mutex::new(());
            let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
            let c = crate::state::ctx();
            // the copy that stays still hashes as found; the one going matches it byte for byte
            let same = |f: &str, g: &dupes::Group| std::fs::symlink_metadata(f).is_ok_and(|m| m.is_file() && m.len() == g.size)
                && dupes::hash(Path::new(f), u64::MAX).is_some_and(|h| h[..8].iter().map(|b| format!("{b:02x}")).collect::<String>() == g.id);
            let twin = |f: &str, k: &str, g: &dupes::Group| std::fs::symlink_metadata(f).is_ok_and(|m| m.is_file() && m.len() == g.size) && dupes::same_bytes(Path::new(f), Path::new(k));
            let (mut moved, mut failed) = (vec![], vec![]);
            for path in &picks {
                let Some(g) = groups.iter().find(|g| g.files.iter().any(|f| &f.0 == path)) else { failed.push(json!({ "path": path, "error": "Not in the last search" })); continue };
                let keep = g.files.iter().find(|f| !picks.contains(&f.0) && same(&f.0, g));
                // another name or clone of it would keep its blocks: trashing it frees nothing
                let shared = g.files.iter().any(|f| &f.0 == path && f.2) || std::fs::symlink_metadata(path).is_ok_and(|m| std::os::unix::fs::MetadataExt::nlink(&m) > 1)
                    || crate::walk::shared_clone(path).is_some();
                let r = if shared { Err("Another copy shares its space on disk, so trashing it frees nothing".to_string()) }
                    else if keep.is_none() { Err("Its other copies are gone or changed: this is the last one".to_string()) }
                    else if !twin(path, &keep.unwrap().0, g) { Err("Not the same bytes as the copy that stays: it changed since the search".to_string()) }
                    else { safe(path, &c.data).and_then(|p| trash(&p)) };
                match r {
                    Ok(to) => { log(c, json!({ "do": "trash", "path": path, "size": g.size, "to": to, "of": "duplicate", "kept": keep.map(|k| &k.0) })); moved.push(json!({ "path": path, "size": g.size })); }
                    Err(e) => failed.push(json!({ "path": path, "error": e })),
                }
            }
            (moved, failed)
        }).await.map_err(|e| ApiErr::new(500, e.to_string()))?;
        let gone: Vec<&str> = out.0.iter().filter_map(|m| m["path"].as_str()).collect();
        {
            let mut d = self.dupes.lock().unwrap();
            for g in d.2.iter_mut() { g.files.retain(|f| !gone.contains(&f.0.as_str())); }
            d.2.retain(|g| g.files.len() > 1);
        }
        for m in &out.0 { self.forget(m["path"].as_str().unwrap_or_default(), m["size"].as_u64().unwrap_or(0)); }
        Ok(json!({ "moved": out.0, "failed": out.1 }))
    }

    fn size_of(&self, path: &str) -> u64 {
        let st = self.st.lock().unwrap();
        st.tree.as_ref().and_then(|t| t.size(path))
            .or_else(|| st.items.iter().find(|i| i.path.as_deref() == Some(path)).map(|i| i.size)).unwrap_or(0)
    }

    /// The saved scan, once, the first time the page asks
    fn restore(&self) {
        let c = crate::state::ctx();
        if c.demo || std::mem::replace(&mut self.st.lock().unwrap().restored, true) { return; }
        tokio::spawn(async move {
            let me = &c.sources.storage;
            let f = c.data.join(MAP);
            let Some((t, meta)) = tokio::task::spawn_blocking(move || Tree::load(&f)).await.ok().flatten() else { return };
            let t = Arc::new(t);
            // judged as of the scan, not today: what you worked on since shows its age then, and a
            // project that only crossed the stale line while DevDock was closed isn't picked for you
            let items = me.list(c, &t, meta[0]).await;
            me.publish_restore(c, t, items, meta, Snapshots::read()).await;
        });
    }

    async fn publish_restore(&self, c: &Ctx, tree: Arc<Tree>, items: Vec<Item>, [at, took, _]: [i64; 3], snapshots: impl Future<Output = Snapshots>) {
        if !self.restored(&c.data, tree, items, at, took) { return; }
        c.sources.poke("storage");

        let _lock = self.snapshot_lock.lock().await;
        // finish_scan holds this same lock when it publishes a replacement.
        if self.st.lock().unwrap().at != at { return; }
        let snaps = snapshots.await;
        self.st.lock().unwrap().snapshots = snaps;
        c.sources.poke("storage");
    }

    /// The saved scan in place, unless a scan of your own got there first. Read for the totals and
    /// the clean list, not looked at: the map goes at the next check unless the page asks for it
    /// (reading it back takes ~30 ms)
    fn restored(&self, data: &Path, t: Arc<Tree>, mut items: Vec<Item>, at: i64, took: i64) -> bool {
        let mut st = self.st.lock().unwrap();
        if st.running || st.at != 0 { return false; }
        let Ok(marks) = rescan_marks(data) else { return false };
        for item in &mut items {
            if marks.get(&item.id).is_some_and(|marked| *marked >= at) { item.require_rescan(); }
        }
        st.skipped = t.denied.as_ref().map(|paths| Skipped::from_paths(paths, &home()));
        (st.scanned, st.tree, st.items, st.at, st.took, st.snapshots) = (Some(t.nodes[0].size), Some(t), items, at, took, Snapshots::default());
        true
    }

    async fn save(&self, c: &Ctx) {
        self.dirty.store(false, Ordering::Relaxed);
        let (t, meta) = { let st = self.st.lock().unwrap(); (st.tree.clone(), [st.at, st.took, st.snapshots.count.unwrap_or(0) as i64]) };
        let (Some(t), f) = (t, c.data.join(MAP)) else { return };
        // one writer at a time: a scan ending and a clean's delayed save share the temp file
        static SAVING: Mutex<()> = Mutex::new(());
        let ok = tokio::task::spawn_blocking(move || { let _one = SAVING.lock().unwrap_or_else(|e| e.into_inner()); t.save(&f, meta) }).await.is_ok_and(|r| r.is_ok());
        if !ok { self.dirty.store(true, Ordering::SeqCst); } // a full disk: the map stays in memory, the only copy
    }

    fn map_changed(&self) {
        self.used.store(now_ms(), Ordering::Relaxed); // fresh edits stay in memory past the save that writes them
        // saved a moment later, once for a whole run of cleans
        if !self.dirty.swap(true, Ordering::Relaxed) {
            tokio::spawn(async { tokio::time::sleep(Duration::from_secs(3)).await; let c = crate::state::ctx(); c.sources.storage.save(c).await; });
        }
    }

    /// Take what's gone off the map and the list without a rescan
    fn forget(&self, path: &str, size: u64) {
        self.map_changed();
        let mut st = self.st.lock().unwrap();
        st.items.retain(|i| i.path.as_deref().is_none_or(|p| p != path && !p.starts_with(&format!("{path}/"))));
        st.disk = None;
        let at = st.at;
        let Some(t) = st.tree.as_mut() else { return };
        let t = Arc::make_mut(t);
        // what it held without freeing: hard links and clones with names elsewhere
        let mut held = 0;
        if let Some(i) = t.find(path) {
            let mut up = t.nodes[i as usize].parent;
            held = t.nodes[i as usize].shared;
            let p = up;
            t.nodes[p as usize].kids.retain(|k| *k != i);
            loop {
                let n = &mut t.nodes[up as usize];
                n.size = n.size.saturating_sub(size);
                n.shared = n.shared.saturating_sub(held);
                if up == 0 { break; }
                up = n.parent;
            }
        } else if let Some((dir, file)) = path.rsplit_once('/') {
            if let Some(i) = t.find(dir) {
                let n = &mut t.nodes[i as usize];
                // counted in a folder above (not in `big`): held here, its other names elsewhere
                let above = !n.big.iter().any(|(l, _)| &**l == file);
                held = n.linked.iter().find(|(l, _)| &**l == file && above).map(|l| l.1).unwrap_or(0);
                n.big.retain(|(n, _)| &**n != file);
                n.linked.retain(|(n, _)| &**n != file);
                let mut up = i;
                loop {
                    let n = &mut t.nodes[up as usize];
                    n.size = n.size.saturating_sub(size);
                    n.shared = n.shared.saturating_sub(held);
                    if up == 0 { break; }
                    up = n.parent;
                }
            }
        }
        // Its partners elsewhere may now be the only names left, so what any shared item frees may
        // have grown, and which ones is only known from a scan: until then they say so
        if held > 0 {
            let data = crate::state::ctx().data.clone();
            for item in st.items.iter_mut().filter(|i| i.shared > 0) {
                item.require_rescan();
                let _ = save_rescan_mark(&data, &item.id, at);
            }
        }
    }

    /// The map, read back from disk if it was let go; marks it used
    async fn tree(&self, c: &Ctx) -> Option<Arc<Tree>> {
        self.used.store(now_ms(), Ordering::Relaxed);
        if let Some(t) = self.st.lock().unwrap().tree.clone() { return Some(t); }
        if c.demo { return Some(demo_tree()); }
        if self.st.lock().unwrap().at == 0 { return None; }
        static LOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _one = LOADING.lock().await;
        if let Some(t) = self.st.lock().unwrap().tree.clone() { return Some(t); } // another ask loaded it
        let f = c.data.join(MAP);
        let (t, [at, ..]) = tokio::task::spawn_blocking(move || Tree::load(&f)).await.ok().flatten()?;
        let t = Arc::new(t);
        let mut st = self.st.lock().unwrap();
        // a scan that ended meanwhile is newer than the file
        if st.tree.is_none() && st.at == at { st.tree = Some(t.clone()); }
        st.tree.clone()
    }

    /// The map, kept until the returned guard drops: for anything that takes things off it
    async fn hold(&self, c: &Ctx) -> Hold<'_> {
        self.holds.fetch_add(1, Ordering::SeqCst);
        let h = Hold(&self.holds);
        self.tree(c).await;
        h
    }

    /// Let the map go when nothing has looked at it for a while, never with a change to it unsaved
    /// (a failed save leaves it dirty) or a trash or clean under way
    fn let_go(&self) {
        if now_ms() - self.used.load(Ordering::Relaxed) < 5 * 60_000 { return; }
        let mut st = self.st.lock().unwrap();
        if st.running || self.dirty.load(Ordering::SeqCst) || self.holds.load(Ordering::SeqCst) > 0 { return; }
        if let Some(t) = st.tree.take() { st.scanned = Some(t.nodes[0].size); } // a clean may have changed it
    }

    fn mark_for_rescan(&self, data: &Path, id: &str) -> ApiResult<()> {
        let mut st = self.st.lock().unwrap();
        if let Some(item) = st.items.iter_mut().find(|i| i.id == id) { item.require_rescan(); }
        st.disk = None;
        save_rescan_mark(data, id, st.at)
            .map_err(|e| ApiErr::new(500, format!("Couldn't save the rescan requirement: {e}")))
    }

    async fn run(&self, c: &Ctx, id: &str, step: &str) -> ApiResult<Value> {
        let result = self.clean_item(c, id, step, free_bytes).await;
        match &result {
            Err(e) => log(c, json!({ "do": id, "status": "failed", "error": e.msg })),
            Ok(r) if r["stopped"] == true => log(c, json!({ "do": id, "status": "stopped" })),
            _ => {}
        }
        result
    }

    async fn clean_item(&self, c: &Ctx, id: &str, step: &str, mut available: impl FnMut() -> Option<u64>) -> ApiResult<Value> {
        let _map = self.hold(c).await; // a clean takes its folder off the map, which must be here to save it
        let item = self.st.lock().unwrap().items.iter().find(|i| i.id == id).cloned().ok_or_else(|| ApiErr::gone("That isn't in the list any more"))?;
        if let Some(b) = &item.blocked { return Err(ApiErr::bad(b.clone())); }
        if c.demo { return Err(ApiErr::bad("Not in the demo")); }
        // the app may have opened since the scan
        if item.group == "apps" { if let Some(b) = open_app(item.path.as_deref().and_then(|p| p.rsplit('/').next()).unwrap_or(""), &running(c).await) { return Err(ApiErr::bad(b)); } }
        let _clean = self.cleans.start();
        let finished = self.thinnings.finishes.load(Ordering::SeqCst);
        let before = available();
        let reported = match &item.how {
            How::Command(argv) => {
                let bin = find_bin(&argv[0]).ok_or_else(|| ApiErr::gone(format!("DevDock couldn't find {} on its PATH", argv[0])))?;
                match self.tools.run(&bin, argv, step, tool::OVERALL_LIMIT).await? {
                    tool::Outcome::Completed { reclaimed } => reclaimed,
                    tool::Outcome::NeverStarted => return Ok(json!({ "stopped": true })),
                    tool::Outcome::TimedOut(reason) => {
                        self.mark_for_rescan(&c.data, id)?;
                        return Err(ApiErr::new(500, reason));
                    }
                    tool::Outcome::Stopped => {
                        self.mark_for_rescan(&c.data, id)?;
                        return Ok(json!({ "stopped": true }));
                    }
                }
            }
            How::Delete | How::Trash => {
                let path = item.path.clone().unwrap_or_default();
                let p = safe(&path, &c.data).map_err(ApiErr::bad)?;
                // the folder must still be what the list described: a build folder still sits in its project
                if item.group == "builds" && !project_still_there(&p) { return Err(ApiErr::gone("Its project changed; scan again")); }
                if item.how == How::Trash { trash(&p).map_err(|e| ApiErr::new(500, e))?; }
                else { tokio::task::spawn_blocking(move || delete(&p)).await.unwrap_or_else(|e| Err(std::io::Error::other(e))).map_err(|e| ApiErr::new(500, format!("Couldn't delete it: {e}")))?; }
                None
            }
        };
        let after = available();
        let docker = id.starts_with("docker:");
        let unattributed = !docker && self.thinnings.starts.load(Ordering::SeqCst) != finished;
        let freed = if docker { reported.unwrap_or(item.size) }
            else if unattributed { 0 } else { recovered_bytes(before, after) };
        let how = match item.how { How::Delete => "delete", How::Trash => "trash", How::Command(_) => "command" };
        log(c, json!({ "do": id, "title": item.title, "size": item.size, "freed": freed, "unattributed": unattributed, "how": how, "status": "done" }));
        match &item.path { Some(p) => self.forget(p, item.size), None => { self.st.lock().unwrap().items.retain(|i| i.id != id); } }
        Ok(json!({ "freed": freed, "size": item.size }))
    }

    /// Opt-in, both off by default, checked every minute: a banner when the disk runs low, and
    /// once a week the package managers' download caches cleaned (a fresh scan first)
    pub async fn auto(&'static self, c: &'static Ctx, notify: fn(&str, &str)) {
        if c.demo || self.auto_busy.swap(true, Ordering::Relaxed) { return; }
        // let go even if a check panics, or the alert and the clean stop until a restart
        struct Free(&'static AtomicBool);
        impl Drop for Free { fn drop(&mut self) { self.0.store(false, Ordering::Relaxed); } }
        let _free = Free(&self.auto_busy);
        self.auto_inner(c, notify).await;
    }

    async fn auto_inner(&self, c: &Ctx, notify: fn(&str, &str)) {
        self.let_go();
        let s = c.settings.get();
        // `serve` shows no banners: the log says what ran
        let notify = |t: &str, b: &str| { eprintln!("{t}: {b}"); notify(t, b) };
        if s["diskLowAlert"] == true {
            let gb = s["diskLowGB"].as_f64().unwrap_or(15.0);
            let free = free_bytes().unwrap_or(0) as f64 / 1e9;
            if free > 0.0 { if let Some(low) = low_now(free, gb, self.low.load(Ordering::Relaxed)) {
                self.low.store(low, Ordering::Relaxed);
                if low { notify("Disk almost full", &format!("{free:.0} GB left. Storage shows what's taking the space.")); }
            } }
        }
        if s["weeklyClean"] != true { self.week.store(false, Ordering::Relaxed); return; }
        let (running, at) = { let st = self.st.lock().unwrap(); (st.running, st.at) };
        if running { return; }
        if now_ms() - s["weeklyCleanAt"].as_i64().unwrap_or(0) >= 7 * DAY {
            // counted from the start: a scan you stop doesn't come back every minute
            c.settings.update(|v| v["weeklyCleanAt"] = json!(now_ms()));
            self.week.store(true, Ordering::Relaxed);
            // the list must be what's on disk now: an old scan's caches may be gone or grown
            if now_ms() - at > 3_600_000 { let _ = self.start(false); return; }
        }
        if now_ms() - at > 3_600_000 || !self.week.swap(false, Ordering::Relaxed) { return; }
        // a test's fake home doesn't fence in a tool's own clean command: files only, then
        let test = std::env::var_os("DEVDOCK_STORAGE_ROOT").is_some();
        let ids: Vec<(String, bool)> = weekly(&self.st.lock().unwrap().items).map(|i| (i.id.clone(), matches!(i.how, How::Command(_)))).filter(|(_, cmd)| !test || !cmd).collect();
        let (mut freed, mut done) = (0u64, vec![]);
        for (id, cmd) in ids {
            match self.run(c, &id, "").await {
                // a deleted folder frees its size; a tool's prune, only what the disk says it did
                Ok(r) => { freed += r[if cmd { "freed" } else { "size" }].as_u64().unwrap_or(0); done.push(id); }
                Err(e) => eprintln!("Weekly clean {id}: {e}"),
            }
        }
        if !done.is_empty() { notify("Weekly clean", &format!("Freed {:.1} GB from {} download cache{}", freed as f64 / 1e9, done.len(), if done.len() == 1 { "" } else { "s" })); }
        c.sources.poke("storage");
    }

    async fn disk(&self) -> Value {
        if let Some((t, d)) = self.st.lock().unwrap().disk.clone() { if now_ms() - t < 30_000 { return d; } }
        let d = tokio::task::spawn_blocking(disk_now).await.unwrap_or(Value::Null);
        self.st.lock().unwrap().disk = Some((now_ms(), d.clone()));
        d
    }

    /// The container's volumes, refreshed in the background at most every 30s (a failure is
    /// cached too, so diskutil never runs per poll); the poll never waits. Swap is read fresh.
    fn parts(&self) -> Value {
        let live = std::env::var_os("DEVDOCK_STORAGE_ROOT").is_none();
        let ((macos, stale), empty) = {
            let st = self.st.lock().unwrap();
            (cached_parts(&st.parts, now_ms()), st.parts.is_none())
        };
        if stale && live && !self.parts_busy.swap(true, Ordering::Relaxed) {
            let c = crate::state::ctx();
            tokio::spawn(async move {
                // clears the flag even if the refresh panics, so the next poll retries
                struct Busy<'a>(&'a AtomicBool);
                impl Drop for Busy<'_> { fn drop(&mut self) { self.0.store(false, Ordering::Relaxed); } }
                let me = &c.sources.storage;
                let _busy = Busy(&me.parts_busy);
                let v = hidden::volumes().await;
                let first = me.st.lock().unwrap().parts.replace((now_ms(), v)).is_none();
                // the first fill ends "Measuring…"; later refreshes ride the normal poll
                if first { c.sources.poke("storage"); }
            });
        }
        let pending = parts_pending(empty, live, self.parts_busy.load(Ordering::Relaxed));
        let swap = hidden::swap();
        if macos.is_null() && swap.is_null() { return Value::Null; }
        json!({ "macos": macos, "swap": swap, "pending": pending })
    }

    /// The Clean list: from the map, plus what Docker and Xcode say
    async fn list(&self, c: &Ctx, t: &Tree, now: i64) -> Vec<Item> {
        let h = home().to_string_lossy().into_owned();
        // independent lookups (apps, plutil, simctl, docker): side by side, then in the same order as before
        let (running, derived, sims, dock) = tokio::join!(running(c), derived_data(t, &h), simulators(t, &h, Arc::new(Progress::default())), docker());
        let mut items = findings(t, &h, now, &running, |b| find_bin(b).is_some());
        items.extend(derived);
        items.extend(sims);
        items.extend(dock);
        settle(&mut items);
        items.sort_by(|a, b| b.size.cmp(&a.size));
        items
    }
}

/// A quick-look root: a real folder under home with no symlink on the way (one may lead anywhere),
/// on home's disk like the full scan, outside the folders that ask for permission, and walked once:
/// not the same folder as one before (~/code is ~/Code), nor inside one, nor holding one
fn quick_root(root: &str, hdev: Option<u64>, h: &str, walked: &mut Vec<(PathBuf, u64)>) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(m) = std::fs::symlink_metadata(root) else { return false };
    let Ok(real) = std::fs::canonicalize(root) else { return false };
    let ok = m.is_dir() && Some(m.dev()) == hdev && real == Path::new(root) && real.starts_with(h)
        && !ASKS.iter().any(|a| real.starts_with(format!("{h}/{a}")))
        && !walked.iter().any(|(w, ino)| *ino == m.ino() || real.starts_with(w) || w.starts_with(&real));
    if ok { walked.push((real, m.ino())); }
    ok
}

/// The walk's top holds bytes with names outside it in both its size and its shared (walk_partial
/// puts every clone there too); the full scan counts them only as shared. An item that is the top
/// gives them back, so it frees and holds what the full scan says, and settle keeps the same items.
fn quick_sizes(items: &mut [Item], t: &Tree, root: &str) {
    for i in items.iter_mut().filter(|i| i.path.as_deref() == Some(root)) { i.size = i.size.saturating_sub(t.nodes[0].shared); }
}

fn docker_freed(mut d: Vec<Item>) -> u64 { settle(&mut d); d.iter().map(|i| i.size).sum() }

/// Listed by what an item holds, so shared ones stay; picked only if cleaning it frees enough
fn settle(items: &mut Vec<Item>) {
    items.retain(|i| i.group == "leftovers" || i.size + i.shared >= MIN_ITEM || matches!(i.how, How::Command(_)) && i.size + i.shared > 0);
    for i in items.iter_mut() {
        if i.size < MIN_ITEM && (i.shared > 0 || !matches!(i.how, How::Command(_))) { i.pick = false; }
    }
}

/// What the demo never does: anything that touches a real path, app, setting or the cleaner
fn demo_refuses(name: &str) -> bool {
    matches!(name, "reveal" | "trash" | "trashCheck" | "run" | "stopClean" | "uninstall" | "appOpen" | "apps" | "fdaNow"
        | "dupes" | "dupesTrash" | "dupesReveal" | "dupesLook" | "fda" | "thinSnapshots")
}

/// The demo map as a real Tree, so view() answers it like a scan. A name with slashes
/// ("/HOME", shifted to your home) is a chain of folders.
fn demo_tree() -> Arc<Tree> {
    static T: std::sync::OnceLock<Arc<Tree>> = std::sync::OnceLock::new();
    T.get_or_init(|| {
        fn add(nodes: &mut Vec<crate::walk::Node>, mut parent: u32, v: &Value) {
            let size = v["s"].as_u64().unwrap_or(0);
            if v["d"] != 1 { nodes[parent as usize].big.push((v.str_of("n").into(), size)); return; }
            let files = v["f"].as_u64().unwrap_or(0);
            let names: Vec<&str> = v.str_of("n").split('/').filter(|s| !s.is_empty()).collect();
            for (j, name) in names.iter().enumerate() {
                let last = j + 1 == names.len();
                // a folder on the way to your home holds just it: its sizes, never its folding;
                // one already there (a sibling of that name) takes it in
                if let Some(&k) = nodes[parent as usize].kids.iter().find(|&&k| &*nodes[k as usize].name == *name).filter(|_| !last) {
                    nodes[k as usize].size += size; nodes[k as usize].files += files;
                    parent = k;
                    continue;
                }
                let i = nodes.len() as u32;
                nodes.push(crate::walk::Node { name: (*name).into(), parent, size, files, folded: last && v["fold"] == 1, ..Default::default() });
                nodes[parent as usize].kids.push(i);
                parent = i;
            }
            for k in v["kids"].as_array().into_iter().flatten() { add(nodes, parent, k); }
        }
        let v = crate::demo::get("storageTree");
        let mut nodes = vec![crate::walk::Node { size: v["s"].as_u64().unwrap_or(0), files: v["f"].as_u64().unwrap_or(0), ..Default::default() }];
        for k in v["kids"].as_array().into_iter().flatten() { add(&mut nodes, 0, k); }
        Arc::new(Tree { nodes, show: String::new(), denied: None })
    }).clone()
}

/// A folder and `depth` levels under it, biggest first, the long tail as one "smaller items"
fn view(t: &Tree, i: u32, depth: usize) -> Value {
    let n = &t.nodes[i as usize];
    let mut v = node(n);
    v["path"] = json!(t.path(i));
    v["kids"] = kids(t, n, depth, n.size);
    v
}

fn node(n: &Node) -> Value {
    let mut v = json!({ "n": &*n.name, "s": n.size, "f": n.files, "d": 1 });
    if n.folded { v["fold"] = json!(1); }
    if n.closed { v["closed"] = json!(1); }
    v
}

fn kids(t: &Tree, n: &Node, depth: usize, whole: u64) -> Value {
    if depth == 0 { return json!([]); }
    // a slice thinner than this can't be seen or clicked on the map
    let tiny = whole / 400;
    let mut all: Vec<(u64, Value)> = n.kids.iter().map(|k| {
        let c = &t.nodes[*k as usize];
        let mut v = node(c);
        if c.size > tiny && (!c.kids.is_empty() || !c.big.is_empty()) { v["kids"] = kids(t, c, depth - 1, whole); }
        (c.size, v)
    }).chain(n.big.iter().map(|(name, s)| (*s, json!({ "n": &**name, "s": s }))))
        // hard links and clones counted here because their names are in several folders below
        .chain((n.pooled > 0).then(|| (n.pooled, json!({ "n": "Shared by folders in here", "s": n.pooled, "v": "pooled" })))).collect();
    let listed: u64 = all.iter().map(|x| x.0).sum();
    let own = n.size.saturating_sub(listed);
    all.sort_by(|a, b| b.0.cmp(&a.0));
    let mut out = vec![];
    let mut rest = (own, 0u64);
    for (s, v) in all {
        if s > tiny && out.len() < 60 { out.push(v); } else { rest.0 += s; rest.1 += 1; }
    }
    if rest.0 > 0 { out.push(json!({ "n": "Smaller items", "s": rest.0, "rest": rest.1 })); }
    json!(out)
}

/// The rules that need only the map: build folders, package caches, app caches
pub fn findings(t: &Tree, h: &str, now: i64, running: &[(String, String)], has: impl Fn(&str) -> bool) -> Vec<Item> {
    let mut out = vec![];
    let size = |p: &str| t.find(p).map(|i| t.nodes[i as usize].size).unwrap_or(0);
    let shared = |p: &str| t.find(p).map(|i| t.nodes[i as usize].shared).unwrap_or(0);
    // what a folder holds, freed or not: what decides whether it's listed
    let held = |p: &str| size(p) + shared(p);
    let mtime = |p: &str| t.find(p).map(|i| t.nodes[i as usize].mtime * 1000);
    let del = |group, id: String, title: &str, path: String, after: &str, pick: bool| Item {
        id, group, title: title.into(), size: size(&path), shared: shared(&path), age: mtime(&path).map(|m| now - m), path: Some(path), how: How::Delete,
        after: after.into(), pick, blocked: None,
    };

    // project build folders: a marker file in the folder says what it builds into
    for (i, n) in t.nodes.iter().enumerate() {
        if legacy_staging(&n.name) {
            let path = t.path(i as u32);
            if Path::new(&path).starts_with(h) && path != h {
                let mut item = del("leftovers", path.clone(), "Leftover from an interrupted DevDock clean",
                    path, "Inspect the contents before moving this folder to the Trash", false);
                item.how = How::Trash;
                out.push(item);
            }
            continue;
        }
        if n.markers == 0 { continue; }
        let root = t.path(i as u32);
        if !root.starts_with(&format!("{h}/")) || root.starts_with(&format!("{h}/Library/")) { continue; }
        let has_m = |m: &str| n.markers & (1 << MARKERS.iter().position(|x| *x == m).unwrap()) != 0;
        let names: Vec<&str> = BUILDS.iter().filter(|(m, _)| has_m(m)).flat_map(|(_, d)| d.iter().copied()).collect();
        if names.is_empty() { continue; }
        // last touched: any folder anywhere in the project (builds count: building is using it)
        let last = n.newest.max(n.mtime) * 1000;
        // named from the repo it's in: "devdock-desktop/src-tauri", not just "src-tauri"
        let git = MARKERS.iter().position(|m| *m == ".git").unwrap();
        let mut top = i as u32;
        let mut up = i as u32;
        while up != 0 { if t.nodes[up as usize].markers & (1 << git) != 0 { top = up; } up = t.nodes[up as usize].parent; }
        // a package.json in ~/.config or an editor's extensions isn't a project: its node_modules is the tool
        if t.nodes[top as usize].markers & (1 << git) == 0 { continue; }
        let base = t.path(t.nodes[top as usize].parent);
        let project = root.strip_prefix(&base).unwrap_or(&root).trim_start_matches('/').to_string();
        for k in &n.kids {
            let kn = &t.nodes[*k as usize];
            if !names.contains(&&*kn.name) || kn.size + kn.shared < MIN_ITEM { continue; }
            // inside another build folder (vendored projects in node_modules): the outer one covers it
            let mut up = n.parent;
            let mut nested = false;
            while up != 0 { if BUILD_NAMES.contains(&&*t.nodes[up as usize].name) { nested = true; break; } up = t.nodes[up as usize].parent; }
            if nested { continue; }
            let path = format!("{root}/{}", kn.name);
            // a package cache's own copy of a project (a Gradle or Go module) is the cache's to clean
            if CACHES.iter().any(|c| path.starts_with(&format!("{h}/{}/", c.1)) || path.starts_with(&format!("{h}/.gradle/"))) { continue; }
            let after = match &*kn.name {
                "node_modules" => "Comes back with npm install",
                "target" => "Comes back on the next build",
                ".venv" | "venv" => "Comes back with uv sync or pip install",
                "Pods" => "Comes back with pod install",
                "vendor" => "Comes back with composer install",
                _ => "Comes back on the next build",
            };
            out.push(Item {
                id: path.clone(), group: "builds", title: format!("{project}/{}", kn.name), size: kn.size, shared: kn.shared, path: Some(path),
                how: How::Delete, after: after.into(), pick: now - last > STALE, age: Some(now - last), blocked: None,
            });
        }
    }

    // package managers' download caches: their own clean command when it's installed
    for (id, rel, title, cmd, pick, after) in CACHES {
        let path = format!("{h}/{rel}");
        if held(&path) == 0 { continue; }
        let mut it = del("caches", format!("cache:{id}"), title, path, after, pick);
        if let Some(cmd) = cmd {
            // without its tool the folder isn't what the title says it is (pnpm's store, Go's read-only modules)
            if !has(cmd[0]) { continue; }
            it.how = How::Command(cmd.iter().map(|s| s.to_string()).collect());
        }
        out.push(it);
    }

    // apps' caches, unless the app is open (it may be writing them)
    let caches = format!("{h}/Library/Caches");
    if let Some(ci) = t.find(&caches) {
        let claimed: Vec<&str> = CACHES.iter().filter_map(|c| c.1.strip_prefix("Library/Caches/")).collect();
        for k in &t.nodes[ci as usize].kids {
            let kn = &t.nodes[*k as usize];
            if legacy_staging(&kn.name) || kn.size + kn.shared < 100 << 20 || claimed.contains(&&*kn.name) || NOT_CACHES.iter().any(|x| kn.name.eq_ignore_ascii_case(x)) || kn.name.starts_with("com.apple.") { continue; }
            // offered, not picked: an app's cache is usually just a cache, but DevDock can't know for sure
            let mut it = del("apps", format!("appcache:{}", kn.name), &kn.name, format!("{caches}/{}", kn.name), "The app fills it again as it needs to", false);
            it.blocked = open_app(&kn.name, running);
            out.push(it);
        }
    }

    // Xcode's own clutter that needs no tool to find
    let dev = format!("{h}/Library/Developer");
    for (id, rel, title, after, pick) in [
        ("simcache", "CoreSimulator/Caches", "Simulator caches", "Simulators rebuild them", true),
        ("xcarchives", "Xcode/Archives", "Xcode archives", "Gone for good once you empty the Trash: you need these to re-upload or symbolicate old builds", false),
        ("xcdoc", "Xcode/DocumentationCache", "Xcode documentation cache", "Xcode downloads it again", true),
    ] {
        let path = format!("{dev}/{rel}");
        if held(&path) == 0 { continue; }
        let mut it = del("xcode", format!("xcode:{id}"), title, path, after, pick);
        if id == "xcarchives" { it.how = How::Trash; }
        out.push(it);
    }
    // device support: one folder per iOS version a phone was plugged in with; the newest two stay
    for plat in ["iOS", "watchOS", "tvOS", "visionOS"] {
        let base = format!("{dev}/Xcode/{plat} DeviceSupport");
        let Some(bi) = t.find(&base) else { continue };
        let mut vs: Vec<&Node> = t.nodes[bi as usize].kids.iter().map(|k| &t.nodes[*k as usize]).collect();
        vs.sort_by(|a, b| b.mtime.cmp(&a.mtime));
        for v in vs.iter().skip(2) {
            out.push(del("xcode", format!("devsupport:{plat}/{}", v.name), &format!("{plat} {} device support", v.name.split(' ').next().unwrap_or(&v.name)),
                format!("{base}/{}", v.name), "Xcode copies it again if you plug in a device on that version", true));
        }
    }
    out
}

struct Hold<'a>(&'a std::sync::atomic::AtomicUsize);
impl Drop for Hold<'_> { fn drop(&mut self) { self.0.fetch_sub(1, Ordering::SeqCst); } }

/// What the weekly clean takes: the package managers' download caches the Clean list picks by
/// default, nothing an app is using; not JetBrains (every IDE re-indexing each week), not Homebrew
/// (its cleanup also removes old versions of installed tools, more than a download cache)
fn weekly(items: &[Item]) -> impl Iterator<Item = &Item> {
    items.iter().filter(|i| i.group == "caches" && i.pick && i.blocked.is_none() && !["cache:jetbrains", "cache:brew"].contains(&i.id.as_str()))
}

/// Whether the low-disk banner state changes: low under the line, clear again 20% above it
fn low_now(free_gb: f64, line: f64, was: bool) -> Option<bool> {
    if !was && free_gb < line { Some(true) } else if was && free_gb > line * 1.2 { Some(false) } else { None }
}

/// Folders in ~/Library/Caches that hold things a cache shouldn't: Poetry's environments, Cypress's app
const NOT_CACHES: [&str; 3] = ["pypoetry", "Cypress", "ms-playwright"];

/// Frameworks that show up in other apps' bundle ids
const RUNTIMES: [&str; 3] = ["electron", "tauri", "nwjs"];

/// The open app that owns a cache folder, as "Quit Slack first"
fn open_app(folder: &str, running: &[(String, String)]) -> Option<String> {
    let key = folder.to_lowercase();
    running.iter().find(|(name, bid)| {
        let (name, bid) = (name.to_lowercase(), bid.to_lowercase());
        // any part of the bundle id (Android Studio is com.google.…, so it holds Caches/Google too), except the
        // runtime an app is built on: Ollama is com.electron.ollama, and Caches/electron isn't its
        bid == key || (key.len() > 3 && !RUNTIMES.contains(&&*key) && bid.contains(&key)) || (key.len() > 3 && name.starts_with(&key))
    }).map(|(n, _)| format!("Quit {n} first"))
}

/// Marker file → the folders it builds into
const BUILDS: [(&str, &[&str]); 12] = [
    ("package.json", &["node_modules", ".next", ".nuxt", ".turbo", ".parcel-cache", ".svelte-kit", ".angular"]),
    ("Cargo.toml", &["target"]),
    ("pom.xml", &["target"]),
    ("build.gradle", &["build", ".gradle"]),
    ("build.gradle.kts", &["build", ".gradle"]),
    ("Package.swift", &[".build"]),
    ("pubspec.yaml", &[".dart_tool", "build"]),
    ("pyproject.toml", &[".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache"]),
    ("requirements.txt", &[".venv", "venv", ".tox"]),
    ("mix.exs", &["_build", "deps"]),
    ("composer.json", &["vendor"]),
    ("Podfile", &["Pods"]),
];
const BUILD_NAMES: [&str; 6] = ["node_modules", "target", ".venv", "venv", "Pods", "vendor"];

/// id, folder under home, title, clean command, picked, what happens after
type Cache = (&'static str, &'static str, &'static str, Option<&'static [&'static str]>, bool, &'static str);
const CACHES: [Cache; 13] = [
    ("npm", ".npm/_cacache", "npm cache", Some(&["npm", "cache", "clean", "--force"]), true, "npm downloads packages again as needed"),
    ("pnpm", "Library/pnpm/store", "pnpm store (unused packages)", Some(&["pnpm", "store", "prune"]), true, "Only packages no project uses are removed"),
    ("yarn", "Library/Caches/Yarn", "Yarn cache", Some(&["yarn", "cache", "clean"]), true, "Yarn downloads packages again as needed"),
    ("bun", ".bun/install/cache", "Bun cache", None, true, "Bun downloads packages again as needed"),
    ("brew", "Library/Caches/Homebrew", "Homebrew downloads", Some(&["brew", "cleanup", "--prune=all", "-s"]), true, "Old versions and downloads go; installed tools stay"),
    ("pip", "Library/Caches/pip", "pip cache", None, true, "pip downloads packages again as needed"),
    ("uv", ".cache/uv", "uv cache", Some(&["uv", "cache", "clean"]), true, "uv downloads packages again as needed"),
    ("cocoapods", "Library/Caches/CocoaPods", "CocoaPods cache", None, true, "pod install downloads them again"),
    ("go", "go/pkg/mod", "Go module cache", Some(&["go", "clean", "-modcache"]), false, "Every Go project downloads its modules again"),
    ("cargo", ".cargo/registry", "Cargo registry", None, false, "Every Rust project downloads its crates again"),
    ("gradle", ".gradle/caches", "Gradle caches", None, false, "The next Gradle build is slow while it downloads again"),
    ("playwright", "Library/Caches/ms-playwright", "Playwright browsers", None, false, "Tests download the browsers again"),
    ("jetbrains", "Library/Caches/JetBrains", "JetBrains caches", None, true, "IDEs re-index projects on next open"),
];

/// The project path an Xcode DerivedData folder's info.plist names
async fn workspace(plist: String) -> String {
    run("/usr/bin/plutil", &["-extract", "WorkspacePath", "raw", "-o", "-", &plist], Duration::from_secs(5)).await.stdout.trim().to_string()
}

/// DerivedData: one folder per Xcode project, named after it; the project's path is in its info.plist
async fn derived_data(t: &Tree, h: &str) -> Vec<Item> {
    let base = format!("{h}/Library/Developer/Xcode/DerivedData");
    let Some(bi) = t.find(&base) else { return vec![] };
    let kids: Vec<u32> = t.nodes[bi as usize].kids.iter().copied().filter(|k| t.nodes[*k as usize].size + t.nodes[*k as usize].shared >= MIN_ITEM).collect();
    // each folder's project path from its info.plist, 8 plutil at a time, in folder order
    let plists: Vec<String> = kids.iter().map(|k| format!("{base}/{}/info.plist", t.nodes[*k as usize].name)).collect();
    use futures_util::StreamExt;
    let spaces: Vec<String> = futures_util::stream::iter(plists).map(workspace).buffered(8).collect().await;
    let mut out = vec![];
    for (k, ws) in kids.into_iter().zip(spaces) {
        let n = &t.nodes[k as usize];
        let path = format!("{base}/{}", n.name);
        // only a definite "not there" means gone: a folder macOS won't let DevDock see isn't gone,
        // and looking inside Documents or Desktop without Full Disk Access would ask the user
        let asks = !full_disk_access() && ASKS.iter().any(|a| ws.starts_with(&format!("{h}/{a}/")));
        let gone = !ws.is_empty() && !asks && std::fs::symlink_metadata(&ws).err().is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound);
        let name = n.name.rsplit_once('-').map(|x| x.0).unwrap_or(&n.name).to_string();
        out.push(Item {
            id: format!("derived:{}", n.name), group: "xcode", title: format!("{name} build data"), size: n.size, shared: n.shared, path: Some(path), how: How::Delete,
            after: if gone { "Its project is gone, so nothing needs it".into() } else { "Xcode rebuilds it on the next build (slower once)".into() },
            pick: gone || now_ms() - n.mtime * 1000 > 14 * DAY, age: Some(now_ms() - n.mtime * 1000), blocked: None,
        });
    }
    out
}

/// Simulators Xcode no longer has a runtime for
async fn simulators(t: &Tree, h: &str, prog: Arc<Progress>) -> Vec<Item> {
    if find_bin("xcrun").is_none() || !Path::new(&format!("{h}/Library/Developer/CoreSimulator/Devices")).exists() { return vec![]; }
    let o = run("/usr/bin/xcrun", &["simctl", "list", "devices", "unavailable", "-j"], Duration::from_secs(20)).await;
    let v: Value = serde_json::from_str(&o.stdout).unwrap_or_default();
    let udids: Vec<String> = v["devices"].as_object().map(|m| m.values().flat_map(|a| a.as_array().cloned().unwrap_or_default()).filter_map(|d| d["udid"].as_str().map(String::from)).collect()).unwrap_or_default();
    if udids.is_empty() { return vec![]; }
    let (size, shared) = sims_free(t, h, &udids, prog).await;
    vec![Item {
        id: "xcode:unavailable".into(), group: "xcode", title: format!("{} simulators with no runtime", udids.len()), path: None, size, shared,
        how: How::Command(vec!["xcrun".into(), "simctl".into(), "delete".into(), "unavailable".into()]),
        after: "Only simulators Xcode can't run any more are removed".into(), pick: true, age: None, blocked: None,
    }]
}

/// What deleting these devices together frees, and what they hold beyond that. One device's
/// `size` misses blocks shared only with another one going too, and adding up their `shared`
/// counts a block once per device: so the devices are walked again as one, the rest left out.
async fn sims_free(t: &Tree, h: &str, udids: &[String], prog: Arc<Progress>) -> (u64, u64) {
    let base = format!("{h}/Library/Developer/CoreSimulator/Devices");
    let Some(bi) = t.find(&base) else { return (0, 0) };
    let skip: Vec<String> = t.nodes[bi as usize].kids.iter().map(|k| &*t.nodes[*k as usize].name).filter(|n| !udids.iter().any(|u| u == n)).map(|n| format!("{base}/{n}")).collect();
    let mine: Vec<String> = udids.iter().map(|u| format!("{base}/{u}")).collect();
    let Ok(w) = tokio::task::spawn_blocking(move || walk::walk(&base, &skip, &prog)).await else { return (0, 0) };
    // all they hold: each device's own, plus what's shared between them (counted at the top);
    // of that, hard links with names elsewhere aren't freed (the top's `shared`)
    let held = mine.iter().filter_map(|p| w.find(p)).map(|i| w.nodes[i as usize].size).sum::<u64>() + w.nodes[0].pooled;
    let kept = w.nodes[0].shared.min(held);
    (held - kept, kept)
}

/// What Docker could give back: images no container uses and the build cache
async fn docker() -> Vec<Item> {
    let Some(bin) = find_bin("docker") else { return vec![] };
    let o = run(&bin, &["system", "df", "--format", "{{json .}}"], Duration::from_secs(15)).await;
    if o.code != 0 { return vec![]; }
    let mut out = vec![];
    for l in o.stdout.lines() {
        let v: Value = serde_json::from_str(l).unwrap_or_default();
        let size = docker_size(v.str_of("Reclaimable").split(' ').next().unwrap_or(""));
        let (id, title, cmd, after) = match v.str_of("Type") {
            "Images" => ("docker:images", "Docker images no container uses", vec!["docker", "image", "prune", "-a", "-f"], "Docker downloads them again when a container needs one"),
            "Build Cache" => ("docker:build", "Docker build cache", vec!["docker", "builder", "prune", "-a", "-f"], "The next docker build starts from scratch"),
            _ => continue,
        };
        out.push(Item { id: id.into(), group: "docker", title: title.into(), path: None, size, shared: 0, how: How::Command(cmd.into_iter().map(String::from).collect()),
            after: after.into(), pick: false, age: None, blocked: None });
    }
    out
}

/// Docker's sizes: "1.2GB", "512.5MB", "0B" (powers of 1000)
pub fn docker_size(s: &str) -> u64 {
    let i = s.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(s.len());
    let n: f64 = s[..i].parse().unwrap_or(0.0);
    let m = match &s[i..] { "kB" | "KB" => 1e3, "MB" => 1e6, "GB" => 1e9, "TB" => 1e12, _ => 1.0 };
    (n * m).round() as u64
}

fn legacy_staging(name: &str) -> bool {
    name.strip_prefix('.').and_then(|s| s.strip_suffix(".devdock-deleting")).is_some_and(|s| !s.is_empty())
}

fn project_still_there(p: &Path) -> bool {
    p.parent().is_some_and(|d| MARKERS.iter().any(|m| d.join(m).exists()))
}

/// The one check every delete and trash goes through: inside your home folder, not one of the
/// folders macOS or you rely on, and no symlink anywhere on the way there
pub fn safe(path: &str, data: &Path) -> Result<PathBuf, String> {
    let h = home();
    let p = PathBuf::from(path);
    if !p.is_absolute() || path.contains("/..") || path.contains("/./") || path.chars().any(|c| c.is_control()) { return Err("Not a plain path".into()); }
    if std::fs::symlink_metadata(&p).is_err() { return Err("It's gone".into()); }
    let real = p.parent().and_then(|d| d.canonicalize().ok()).map(|d| d.join(p.file_name().unwrap_or_default()));
    if real.as_deref() != Some(&p) { return Err("It's behind a link; open it in Finder instead".into()); }
    let rel = p.strip_prefix(&h).map_err(|_| "Only things in your home folder".to_string())?;
    // a volume mounted inside home (a VM's share, a disk image) isn't yours to clean from here
    use std::os::unix::fs::MetadataExt;
    if std::fs::symlink_metadata(&p).map(|m| m.dev()).ok() != std::fs::metadata(&h).map(|m| m.dev()).ok() { return Err("That's on another disk".into()); }
    // APFS ignores case, so ~/library/caches is ~/Library/Caches
    let r = rel.to_string_lossy().to_lowercase();
    let lower = |x: &&str| x.to_lowercase();
    if r.is_empty() || PROTECT.iter().map(lower).any(|x| r == x) || PROTECT_UNDER.iter().map(lower).any(|x| r == x || r.starts_with(&format!("{x}/")))
        || p.to_string_lossy().to_lowercase().starts_with(&data.to_string_lossy().to_lowercase()) {
        return Err("macOS or your apps rely on that folder".into());
    }
    Ok(p)
}
const PROTECT: [&str; 22] = [
    "Desktop", "Documents", "Downloads", "Library", "Pictures", "Movies", "Music", "Public", "Applications", ".Trash", ".config", ".local", ".cache",
    "Library/Application Support", "Library/Preferences", "Library/Caches", "Library/Developer", "Library/Containers", "Library/Group Containers", "Library/LaunchAgents", "Library/Fonts", "Library/Developer/Xcode",
];
const PROTECT_UNDER: [&str; 9] = ["Library/Keychains", ".ssh", ".gnupg", "Library/Mobile Documents", "Library/CloudStorage", "Library/Mail", "Library/Messages", "Library/Accounts", "Library/Cookies"];

/// Renamed out of the way first: if DevDock stops halfway, the project sees its build folder
/// gone (one install brings it back), never a half-deleted one that breaks in odd ways
fn delete(p: &Path) -> std::io::Result<()> {
    delete_with(p, remove_staged)
}

fn remove_staged(tmp: &Path) -> std::io::Result<()> {
    if tmp.symlink_metadata()?.is_dir() { std::fs::remove_dir_all(tmp) }
    else { std::fs::remove_file(tmp) }
}

fn delete_with(p: &Path, remove: impl FnOnce(&Path) -> std::io::Result<()>) -> std::io::Result<()> {
    // Only the first clean in each parent needs to look for earlier sessions' staging.
    static CHECKED: std::sync::LazyLock<Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::LazyLock::new(Mutex::default);
    let (tmp, check_parent) = {
        let mut checked = CHECKED.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = stage_delete(p)?;
        let parent = p.parent().filter(|dir| checked.insert(dir.to_path_buf()));
        (tmp, parent)
    };
    if let Some(parent) = check_parent { reclaim_staging(parent); }
    remove(&tmp).inspect_err(|_| {
        if rename_exclusive(&tmp, p).is_ok() { let _ = xattr::remove(p, STAGING_ATTR); }
    })
}

const STAGING_ATTR: &str = "com.devdock.staging";

fn reclaim_staging(parent: &Path) {
    let Ok(entries) = std::fs::read_dir(parent) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some((original, suffix)) = name.rsplit_once(".devdock-deleting-") else { continue };
        let Some((pid, serial)) = suffix.split_once('-') else { continue };
        if !original.starts_with('.') || original.len() < 2 || serial.parse::<u64>().is_err() { continue; }
        let Some(owner) = pid.parse::<i32>().ok().filter(|p| *p > 0) else { continue };
        // Another DevDock instance can still be removing or rolling back this directory.
        if unsafe { libc::kill(owner, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) { continue; }
        if entry.file_type().is_ok_and(|t| t.is_dir()) &&
            xattr::get(entry.path(), STAGING_ATTR).ok().flatten().as_deref() == Some(b"1") {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn stage_delete(p: &Path) -> std::io::Result<PathBuf> {
    stage_delete_with(p, |tmp| xattr::set(tmp, STAGING_ATTR, b"1"))
}

fn stage_delete_with(p: &Path, tag: impl Fn(&Path) -> std::io::Result<()>) -> std::io::Result<PathBuf> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let name = p.file_name().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "Missing file name"))?.to_string_lossy();
    loop {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmp = p.with_file_name(format!(".{name}.devdock-deleting-{}-{id}", std::process::id()));
        match rename_exclusive(p, &tmp) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            result => result?,
        }
        // Only directories are reclaimable. xattr::set operates on the entry itself
        // (no symlink following). A volume without xattrs can still delete it.
        if tmp.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
            let _ = tag(&tmp);
        }
        return Ok(tmp);
    }
}

fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    rename_exclusive_with(from, to, native_rename_exclusive)
}

fn rename_exclusive_with(from: &Path, to: &Path, rename: impl FnOnce(&Path, &Path) -> std::io::Result<()>) -> std::io::Result<()> {
    use std::io::ErrorKind;
    match rename(from, to) {
        Err(e) if matches!(e.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) => {}
        result => return result,
    }
    match std::fs::symlink_metadata(to) {
        Ok(_) => Err(ErrorKind::AlreadyExists.into()),
        // ponytail: on filesystems without exclusive rename, a destination created
        // between this check and rename can be replaced.
        Err(e) if e.kind() == ErrorKind::NotFound => std::fs::rename(from, to),
        Err(e) => Err(e),
    }
}

fn native_rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

fn trash(p: &Path) -> Result<String, String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&p.to_string_lossy()));
    let mut out = None;
    NSFileManager::defaultManager().trashItemAtURL_resultingItemURL_error(&url, Some(&mut out))
        .map_err(|e| format!("Couldn't move it to the Trash: {}", e.localizedDescription()))?;
    Ok(out.and_then(|u| u.path()).map(|s| s.to_string()).unwrap_or_default())
}

fn docker_reclaimed(line: &[u8]) -> Option<u64> {
    let size = line.strip_prefix(b"Total reclaimed space:").or_else(|| line.strip_prefix(b"Total:\t"))?;
    Some(docker_size(std::str::from_utf8(size).ok()?.trim()))
}

/// Every clean that freed space, as [when, bytes], and when this session began. Trash doesn't count:
/// the space comes back only when the Trash is emptied.
fn freed_log(c: &Ctx, since: i64) -> Value {
    let text = std::fs::read_to_string(c.data.join(LOG)).unwrap_or_default();
    let log: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v["status"] != "failed" && v["status"] != "stopped" && v["do"] != "trash" && v["how"] != "trash" && v["do"] != "xcode:xcarchives" && v["t"].is_i64())
        .map(|v| {
            let freed = v["freed"].as_u64().unwrap_or(0);
            let size = v["size"].as_u64().unwrap_or(0);
            let bytes = if v["how"] == "command" && v["freed"].is_u64() {
                freed
            } else { freed.max(size) };
            json!([v["t"], bytes])
        }).collect();
    json!({ "since": since, "log": log })
}

fn log(c: &Ctx, mut v: Value) {
    use std::io::Write;
    v["t"] = json!(now_ms());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(c.data.join(LOG)) { let _ = f.write_all(format!("{v}\n").as_bytes()); }
}

/// Can DevDock read everything? Opening the privacy database answers without a prompt
/// Only readable with Full Disk Access. macOS 27 has no per-user TCC.db any more, so the system one counts too
pub fn full_disk_access() -> bool {
    [home().join("Library/Application Support/com.apple.TCC/TCC.db"), "/Library/Application Support/com.apple.TCC/TCC.db".into()]
        .iter().any(|p| std::fs::File::open(p).is_ok())
}

fn free_bytes() -> Option<u64> {
    let c = std::ffi::CString::new("/").unwrap();
    let mut s: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c.as_ptr(), &mut s) } != 0 { return None; }
    Some(s.f_bavail * s.f_bsize as u64)
}

fn recovered_bytes(before: Option<u64>, after: Option<u64>) -> u64 {
    before.zip(after).map_or(0, |(b, a)| a.saturating_sub(b))
}

async fn run_thinning(c: &Ctx, command: impl Future<Output = crate::util::Out>, mut available: impl FnMut() -> Option<u64>) -> ApiResult<Value> {
    let storage = &c.sources.storage;
    let _thinning = storage.thinnings.start();
    let finished = storage.cleans.finishes.load(Ordering::SeqCst);
    let before = available();
    let out = command.await;
    let after = available();
    let uncontested = storage.cleans.starts.load(Ordering::SeqCst) == finished;
    let freed = if uncontested { recovered_bytes(before, after) } else { 0 };
    if out.code != 0 {
        let message = if out.stderr.trim().is_empty() { out.stdout.trim() } else { out.stderr.trim() };
        let err = ApiErr::bad(format!("Time Machine could not thin snapshots (exit {}): {message}", out.code));
        log(c, json!({ "do": "thinSnapshots", "status": "failed", "error": err.msg }));
        return Err(err);
    }
    log(c, json!({ "do": "thinSnapshots", "how": "command", "status": "done", "freed": freed, "unattributed": !uncontested }));
    Ok(json!({ "freed": freed }))
}

/// The legend's macOS figure: the mounted volumes disk_now counted plus the unmounted ones the
/// volume list adds (Recovery), and what of that the list doesn't name (volumes you added)
fn macos_total(mounted_sum: u64, vols: &Value, devs: &[String]) -> (u64, u64) {
    let vols = vols.as_array().map(Vec::as_slice).unwrap_or_default();
    let is_mounted = |dev: &str| devs.iter().any(|d| d.strip_prefix("/dev/").is_some_and(|d| d == dev || d.starts_with(&format!("{dev}s"))));
    let bytes = |v: &Value| v["bytes"].as_u64().unwrap_or(0);
    let unmounted: u64 = vols.iter().filter(|v| !is_mounted(v["dev"].as_str().unwrap_or(""))).map(bytes).sum();
    let system = mounted_sum + unmounted;
    (system, system.saturating_sub(vols.iter().map(bytes).sum()))
}

/// Still waiting on the first diskutil read: nothing cached and a read in flight
/// (a failed read caches Null or `[]`; a panicked one clears busy, so it stops being pending)
fn parts_pending(empty: bool, live: bool, busy: bool) -> bool {
    live && empty && busy
}

/// A cached value and whether it's due a refresh; reading never moves the timestamp
fn cached_parts(cache: &Option<(i64, Value)>, now: i64) -> (Value, bool) {
    match cache { Some((t, v)) => (v.clone(), now - t >= 30_000), None => (Value::Null, true) }
}

/// /dev/disk3s1s1 -> "3": every volume in that APFS container shares its space
fn container_of(dev: &str) -> String {
    dev.trim_start_matches("/dev/disk").split('s').next().unwrap_or("").to_string()
}

/// The disk as macOS splits it: the volumes sharing the startup disk, and what's purgeable
fn disk_now() -> Value {
    let mounts = mounts();
    let cstr = |b: &[libc::c_char]| unsafe { std::ffi::CStr::from_ptr(b.as_ptr()) }.to_string_lossy().into_owned();
    // /dev/disk3s1s1 → disk3: every volume in that APFS container shares its space
    let root = mounts.iter().find(|m| cstr(&m.f_mntonname) == "/");
    let Some(root) = root else { return Value::Null };
    let rb = container_of(&cstr(&root.f_mntfromname));
    let (mut data, mut system, mut swap) = (0u64, 0u64, 0u64);
    for m in &mounts {
        if cstr(&m.f_fstypename) != "apfs" || container_of(&cstr(&m.f_mntfromname)) != rb { continue; }
        let used = volume_used(&cstr(&m.f_mntonname));
        match cstr(&m.f_mntonname).as_str() { DATA => data += used, "/System/Volumes/VM" => swap += used, _ => system += used }
    }
    let total = root.f_blocks * root.f_bsize as u64;
    let free = root.f_bavail * root.f_bsize as u64;
    json!({ "total": total, "free": free, "purgeable": purgeable(free), "data": data, "system": system, "swap": swap })
}

/// The disk a scan or tree asks for: empty or "/" is the startup disk
fn vol_of(p: &Value) -> &str { match p.str_of("volume") { "/" => "", v => v } }

/// A mount as getmntinfo lists it
pub struct Mount { pub path: String, pub fs: String, pub flags: u32 }

/// What Disk Arbitration says about a mount's device: a disk image, or a disk on an external bus
#[derive(Default, Clone, Copy)]
pub struct Device { pub image: bool, pub external: bool }

impl Device {
    /// `internal`: Disk Arbitration's DeviceInternal, None when it doesn't say
    fn from_da(model: &str, protocol: &str, internal: Option<bool>) -> Self {
        let image = model == "Disk Image" || matches!(protocol, "Disk Image" | "Virtual Interface");
        Self { image, external: !image && internal == Some(false) }
    }
}

/// Disks Finder lists as locations: the startup disk and every mount not marked nobrowse, never macOS's own
pub fn browsable(m: &Mount) -> bool {
    m.path == "/" || m.flags & libc::MNT_DONTBROWSE as u32 == 0 && !m.path.starts_with("/System/Volumes/")
        && !m.path.starts_with("/private/var/") && !matches!(m.fs.as_str(), "devfs" | "autofs")
}

/// Time Machine's own mounts: backup destinations and snapshot mounts
fn time_machine(path: &str, from: &str) -> bool {
    path.contains("com.apple.TimeMachine") || path.contains(".timemachine") || from.contains("TimeMachine")
}

/// Worth asking Disk Arbitration about: any local mount under /Volumes that isn't Time Machine's
fn candidate(m: &Mount, from: &str) -> bool {
    m.path.starts_with("/Volumes/") && m.flags & libc::MNT_LOCAL as u32 != 0 && !time_machine(&m.path, from)
}

/// The disk picker's list: browsable disks plus nobrowse disks under /Volumes on an external bus. Never a
/// mounted .dmg, Time Machine, or a nobrowse network mount
pub fn listed(m: &Mount, from: &str, dev: Device) -> bool {
    if dev.image || time_machine(&m.path, from) { return false; }
    browsable(m) || candidate(m, from) && dev.external
}

/// Every mounted disk worth a map: name, mount path, size, free, internal or removable
fn volumes() -> Vec<Value> {
    use objc2_foundation::{NSArray, NSNumber, NSString, NSURL, NSURLVolumeIsInternalKey, NSURLVolumeIsRemovableKey, NSURLVolumeLocalizedNameKey};
    let cstr = |b: &[libc::c_char]| unsafe { std::ffi::CStr::from_ptr(b.as_ptr()) }.to_string_lossy().into_owned();
    let keys = unsafe { [NSURLVolumeLocalizedNameKey, NSURLVolumeIsInternalKey, NSURLVolumeIsRemovableKey] };
    let da = Da::default();
    mounts().into_iter().filter(|m| {
        if m.f_blocks == 0 { return false; }
        let (mount, from, dev) = mount_facts(m, &da);
        listed(&mount, &from, dev)
    }).map(|m| {
        let path = cstr(&m.f_mntonname);
        let (total, free) = (m.f_blocks * m.f_bsize as u64, m.f_bavail * m.f_bsize as u64);
        let name = path.rsplit('/').next().unwrap_or("").to_string();
        // a network or FUSE mount gets nothing that could block on a stale server: statfs (MNT_NOWAIT) only
        if m.f_flags & libc::MNT_LOCAL as u32 == 0 {
            let kind = if matches!(cstr(&m.f_fstypename).as_str(), "nfs" | "smbfs" | "afpfs" | "webdav" | "ftp") { "network" } else { "external" };
            return json!({ "name": name, "path": path, "total": total, "free": free, "used": total.saturating_sub(free), "kind": kind,
                "internal": false, "removable": false, "boot": false });
        }
        let d = NSURL::fileURLWithPath(&NSString::from_str(&path)).resourceValuesForKeys_error(&NSArray::from_slice(&keys)).ok();
        let flag = |k| d.as_ref().and_then(|d| d.objectForKey(k)).and_then(|v| v.downcast::<NSNumber>().ok()).is_some_and(|n| n.boolValue());
        let name = d.as_ref().and_then(|d| d.objectForKey(keys[0])).and_then(|v| v.downcast::<NSString>().ok()).map(|s| s.to_string())
            .unwrap_or(name);
        // its own share, not its APFS container's (0 where the filesystem can't say)
        let used = Some(volume_used(&path)).filter(|u| *u > 0).unwrap_or(total.saturating_sub(free));
        // the startup disk too: an external boot disk says external
        // FileVault: the volume's encrypted flag says false on Apple silicon, fdesetup knows
        let encrypted = path == "/" && filevault();
        let kind = if flag(keys[2]) { "removable" } else if flag(keys[1]) { "internal" } else { "external" };
        json!({ "name": name, "path": path, "total": total, "free": free, "used": used, "kind": kind,
                "internal": flag(keys[1]), "removable": flag(keys[2]), "boot": path == "/", "encrypted": encrypted })
    }).collect()
}

/// FileVault on? Asked at most hourly: turning it on or off is rare
/// A failed ask is retried after a minute
fn filevault() -> bool {
    static AT: Mutex<Option<(i64, i64, bool)>> = Mutex::new(None); // asked at, keep for, answer
    if let Some((at, keep, on)) = *AT.lock().unwrap() { if now_ms() - at < keep { return on; } }
    let on = fdesetup(); // off the lock: it can hang
    *AT.lock().unwrap() = Some((now_ms(), if on.is_some() { 3_600_000 } else { 60_000 }, on.unwrap_or(false)));
    on.unwrap_or(false)
}

/// `fdesetup isactive`, given 2s; None when it fails or hangs
fn fdesetup() -> Option<bool> {
    let mut c = std::process::Command::new("/usr/bin/fdesetup").arg("isactive").stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().ok()?;
    let end = now_ms() + 2_000;
    while c.try_wait().ok()?.is_none() {
        if now_ms() > end { let _ = c.kill(); let _ = c.wait(); return None; }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut c.stdout.take()?, &mut out).ok()?;
    Some(out.starts_with("true")) // exits 1 when off, still says "false"
}

/// A mount root picked in Finder: Some(disk) to map that disk ("/" for the startup disk's data volume), None to map
/// it as a folder (a nobrowse or otherwise unlisted mount), Err for a .dmg or Time Machine mount
fn disk_pick(path: &str, listed: bool, excluded: bool) -> Result<Option<String>, &'static str> {
    if path == "/" || path == DATA { return Ok(Some("/".into())); }
    if excluded { return Err("DevDock doesn't map disk images or Time Machine disks"); }
    Ok(listed.then(|| path.to_string()))
}

/// What the disk picker's listing makes of one mount: its Mount, mntfrom and Device (asked only for candidates)
fn mount_facts(m: &libc::statfs, da: &Da) -> (Mount, String, Device) {
    let cstr = |b: &[libc::c_char]| unsafe { std::ffi::CStr::from_ptr(b.as_ptr()) }.to_string_lossy().into_owned();
    let (mount, from) = (Mount { path: cstr(&m.f_mntonname), fs: cstr(&m.f_fstypename), flags: m.f_flags }, cstr(&m.f_mntfromname));
    let dev = if candidate(&mount, &from) { da.device(&from) } else { Device::default() };
    (mount, from, dev)
}

/// A mount root: (the picker lists it, it's a .dmg or Time Machine mount)
fn mount_pick(path: &str) -> (bool, bool) {
    let da = Da::default();
    let Some(m) = mounts().into_iter().find(|m| unsafe { std::ffi::CStr::from_ptr(m.f_mntonname.as_ptr()) }.to_bytes() == path.as_bytes()) else { return (false, false) };
    let (mount, from, dev) = mount_facts(&m, &da);
    (m.f_blocks > 0 && listed(&mount, &from, dev), dev.image || time_machine(&mount.path, &from))
}

/// The mount a path lives on, from the mount table alone (MNT_NOWAIT): nothing waits on a stale server
struct Host { path: String, total: u64, free: u64 }
fn host_of(path: &str) -> Option<Host> {
    let cstr = |b: &[libc::c_char]| unsafe { std::ffi::CStr::from_ptr(b.as_ptr()) }.to_string_lossy().into_owned();
    mounts().into_iter().map(|m| (cstr(&m.f_mntonname), m)).filter(|(p, _)| p == "/" || path == p || path.starts_with(&format!("{p}/")))
        .max_by_key(|(p, _)| p.len())
        .map(|(p, m)| Host { path: p, total: m.f_blocks * m.f_bsize as u64, free: m.f_bavail * m.f_bsize as u64 })
}

/// Every mount, copied out: getmntinfo's shared buffer isn't thread-safe
fn mounts() -> Vec<libc::statfs> {
    let n = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
    if n <= 0 { return vec![]; }
    let mut buf: Vec<libc::statfs> = vec![unsafe { std::mem::zeroed() }; n as usize + 4];
    let size = (buf.len() * std::mem::size_of::<libc::statfs>()) as libc::c_int;
    let n = unsafe { libc::getfsstat(buf.as_mut_ptr(), size, libc::MNT_NOWAIT) };
    buf.truncate(n.max(0) as usize);
    buf
}

/// One Disk Arbitration session per listing, made on the first question
#[derive(Default)]
struct Da(std::cell::OnceCell<CfRef>);

type CfRef = *const std::ffi::c_void;
#[link(name = "DiskArbitration", kind = "framework")]
unsafe extern "C" {
    fn DASessionCreate(a: CfRef) -> CfRef;
    fn DADiskCreateFromBSDName(a: CfRef, s: CfRef, name: *const std::ffi::c_char) -> CfRef;
    fn DADiskCopyDescription(d: CfRef) -> CfRef;
    static kDADiskDescriptionDeviceModelKey: CfRef;
    static kDADiskDescriptionDeviceProtocolKey: CfRef;
    static kDADiskDescriptionDeviceInternalKey: CfRef;
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFDictionaryGetValue(d: CfRef, k: CfRef) -> CfRef;
    fn CFStringGetCString(s: CfRef, buf: *mut std::ffi::c_char, len: isize, enc: u32) -> bool;
    fn CFGetTypeID(r: CfRef) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFRelease(r: CfRef);
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(b: CfRef) -> bool;
}

impl Da {
    /// /dev/diskNsM by its model and bus protocol
    fn device(&self, dev: &str) -> Device {
        let Ok(name) = std::ffi::CString::new(dev.trim_start_matches("/dev/")) else { return Device::default() };
        let session = *self.0.get_or_init(|| unsafe { DASessionCreate(std::ptr::null()) });
        if session.is_null() { return Device::default(); }
        unsafe {
            let disk = DADiskCreateFromBSDName(std::ptr::null(), session, name.as_ptr());
            let desc = if disk.is_null() { std::ptr::null() } else { DADiskCopyDescription(disk) };
            let text = |key: CfRef| -> String {
                let v = if desc.is_null() { std::ptr::null() } else { CFDictionaryGetValue(desc, key) };
                let mut buf = [0 as std::ffi::c_char; 64];
                if v.is_null() || CFGetTypeID(v) != CFStringGetTypeID() || !CFStringGetCString(v, buf.as_mut_ptr(), 64, 0x0800_0100) { return String::new(); }
                std::ffi::CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned()
            };
            let iv = if desc.is_null() { std::ptr::null() } else { CFDictionaryGetValue(desc, kDADiskDescriptionDeviceInternalKey) };
            let internal = (!iv.is_null() && CFGetTypeID(iv) == CFBooleanGetTypeID()).then(|| CFBooleanGetValue(iv));
            let d = Device::from_da(&text(kDADiskDescriptionDeviceModelKey), &text(kDADiskDescriptionDeviceProtocolKey), internal);
            for r in [desc, disk] { if !r.is_null() { CFRelease(r); } }
            d
        }
    }
}

impl Drop for Da {
    fn drop(&mut self) { if let Some(&s) = self.0.get() { if !s.is_null() { unsafe { CFRelease(s) } } } }
}

/// A volume's own share of its container: statfs only knows the container's total
fn volume_used(mount: &str) -> u64 {
    let Ok(c) = std::ffi::CString::new(mount) else { return 0 };
    let mut al: libc::attrlist = unsafe { std::mem::zeroed() };
    al.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    al.volattr = libc::ATTR_VOL_INFO | libc::ATTR_VOL_SPACEUSED;
    let mut buf = [0u8; 16];
    if unsafe { libc::getattrlist(c.as_ptr(), &mut al as *mut _ as *mut _, buf.as_mut_ptr() as *mut _, buf.len(), 0) } != 0 { return 0; }
    u64::from_ne_bytes(buf[4..12].try_into().unwrap())
}

/// Space macOS frees by itself when it's needed (snapshots, iCloud copies, caches it manages)
fn purgeable(free: u64) -> u64 {
    use objc2_foundation::{NSNumber, NSString, NSURL, NSURLVolumeAvailableCapacityForImportantUsageKey};
    let url = NSURL::fileURLWithPath(&NSString::from_str("/"));
    let key = unsafe { NSURLVolumeAvailableCapacityForImportantUsageKey };
    let Ok(d) = url.resourceValuesForKeys_error(&objc2_foundation::NSArray::from_slice(&[key])) else { return 0 };
    let important = d.objectForKey(key).and_then(|v| v.downcast::<NSNumber>().ok()).map(|n| n.longLongValue()).unwrap_or(0);
    (important.max(0) as u64).saturating_sub(free)
}

#[cfg(test)]
mod tests {
    #[test]
    fn demo_refuses_side_effects() {
        for a in ["reveal", "trash", "run", "uninstall", "dupesTrash", "fda", "thinSnapshots"] { assert!(super::demo_refuses(a), "{a}"); }
        for a in ["tree", "clean", "volumes", "scan", "stop"] { assert!(!super::demo_refuses(a), "{a}"); }
    }

    #[test]
    fn demo_storage_adds_up() {
        let t = super::demo_tree();
        let home = crate::util::home().to_string_lossy().into_owned();
        // every folder holds at least what's listed under it
        for n in &t.nodes {
            let listed: u64 = n.kids.iter().map(|k| t.nodes[*k as usize].size).sum::<u64>() + n.big.iter().map(|b| b.1).sum::<u64>();
            assert!(listed <= n.size, "{}", n.name);
        }
        // the real view() answers it: depth 1 lists the kids with nothing under them
        let code = t.find(&format!("{home}/code")).unwrap();
        let v = super::view(&t, code, 1);
        assert_eq!(v["path"], format!("{home}/code"));
        assert!(v["kids"].as_array().unwrap().iter().all(|k| k.get("kids").is_none_or(|k| k.as_array().unwrap().is_empty())));
        // Clean and the map describe the same folders, and the totals add up
        let items = crate::demo::get_frozen("storageClean");
        for i in items.as_array().unwrap().iter().filter(|i| i["path"].is_string()) {
            assert_eq!(t.size(i.str_of("path")), i["size"].as_u64(), "{}", i.str_of("path"));
        }
        let sum = |pick: bool| items.as_array().unwrap().iter().filter(|i| !pick || i["pick"] == true && i["blocked"].is_null()).map(|i| i["size"].as_u64().unwrap()).sum::<u64>();
        let s = crate::demo::get_frozen("storage");
        assert_eq!(s["found"].as_u64(), Some(sum(false)));
        assert_eq!(s["clean"].as_u64(), Some(sum(true)));
        assert_eq!(s["scan"]["at"], crate::demo::get_frozen("storage")["scan"]["at"], "the scan time holds still");
    }

    use super::*;
    use std::fs;

    #[test]
    fn parts_cache_ttl_runs_from_the_refresh_not_the_reads() {
        let cache = Some((0, json!([1])));
        assert_eq!(cached_parts(&cache, 20_000), (json!([1]), false));
        assert_eq!(cached_parts(&cache, 29_999).1, false);
        assert_eq!(cached_parts(&cache, 30_000), (json!([1]), true), "earlier hits did not extend it");
        assert_eq!(cached_parts(&None, 0), (Value::Null, true));
        assert!(parts_pending(true, true, true), "first read in flight");
        assert!(!parts_pending(true, true, false), "no read running (one panicked)");
        assert!(!parts_pending(true, false, true), "a test root never reads volumes");
        assert!(!parts_pending(false, true, true), "a cached read, even a failed one, is not pending");
        let vols = json!([{ "dev": "disk3s1", "bytes": 10 }, { "dev": "disk3s3", "bytes": 4 }, { "dev": "disk3s2", "bytes": 5 }]);
        let devs = ["/dev/disk3s1s1".to_string(), "/dev/disk3s2".into(), "/dev/disk3s10".into()];
        assert_eq!(macos_total(20, &vols, &devs), (24, 5), "only Recovery (disk3s3) was unmounted");
    }

    #[test]
    fn disk_pick_only_listed_mounts() {
        let some = |p: &str| Ok(Some(p.to_string()));
        assert_eq!(disk_pick("/Volumes/USB", true, false), some("/Volumes/USB"));
        assert_eq!(disk_pick(DATA, false, false), some("/"));
        assert_eq!(disk_pick("/", false, false), some("/"));
        assert_eq!(disk_pick("/Users/me/OrbStack", false, false), Ok(None), "unlisted mount maps as a folder");
        assert!(disk_pick("/Volumes/Installer", false, true).is_err(), "a .dmg is refused");
    }

    #[test]
    fn a_map_nobody_looked_at_goes_at_the_next_check() {
        let s = Storage::default();
        let map = || Arc::new(Tree { nodes: vec![crate::walk::Node { size: 7, ..Default::default() }], show: "/".into(), denied: None });
        let data = home().join("empty-data");
        assert!(s.restored(&data, map(), vec![], 1, 2)); // what launch reads back
        s.let_go();
        assert!(s.st.lock().unwrap().tree.is_none());
        assert_eq!(s.st.lock().unwrap().scanned, Some(7)); // the total stays for the page
        assert!(!s.restored(&data, map(), vec![], 1, 2)); // not over a scan already in place
        s.st.lock().unwrap().tree = Some(map());
        s.used.store(now_ms(), Ordering::Relaxed); // the page asked for it
        s.let_go();
        assert!(s.st.lock().unwrap().tree.is_some());
    }

    /// pnpm: every project's node_modules hard-links the store. Deleting one frees nothing, but
    /// each is still listed (as before shared blocks were placed honestly), with what it frees
    #[test]
    fn shared_packages_stay_listed_with_what_they_free() {
        let t = std::env::temp_dir().join(format!("devdock-pnpm-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let h = t.join("home");
        let store = h.join("Library/pnpm/store/v3/files");
        fs::create_dir_all(&store).unwrap();
        for i in 0..5 { fs::write(store.join(format!("{i}")), vec![i as u8; 5 << 20]).unwrap(); }
        let projects = ["code/a", "code/b", "work/c"];
        for p in projects {
            let nm = h.join(p).join("node_modules/.pnpm/pkg");
            fs::create_dir_all(&nm).unwrap();
            fs::create_dir_all(h.join(p).join(".git")).unwrap();
            fs::write(h.join(p).join("package.json"), "{}").unwrap();
            for i in 0..5 { fs::hard_link(store.join(format!("{i}")), nm.join(format!("f{i}"))).unwrap(); }
        }
        let tree = walk::walk(&t.to_string_lossy(), &[], &Progress::default());
        let hs = h.to_string_lossy().into_owned();
        let mut items = findings(&tree, &hs, now_ms(), &[], |_| true);
        settle(&mut items);
        let ids: std::collections::BTreeSet<String> = items.iter().map(|i| i.id.clone()).collect();
        // every item any thread order could have listed before: the store and each node_modules
        let want: std::collections::BTreeSet<String> = projects.iter().map(|p| format!("{hs}/{p}/node_modules")).chain(["cache:pnpm".to_string()]).collect();
        assert_eq!(ids, want);
        for i in &items { assert_eq!((i.size, i.shared), (0, 25 << 20), "{}: held elsewhere too, frees nothing", i.id); }
        // listed, never picked: cleaning them frees nothing
        assert!(items.iter().all(|i| !i.pick), "{items:?}");
        fs::remove_dir_all(&t).unwrap();
    }

    /// A project inside a package cache (a module Gradle or Go downloaded) is the cache's: never
    /// also a build folder, so its bytes count once
    #[test]
    fn a_project_inside_a_cache_is_not_a_build_folder() {
        let t = std::env::temp_dir().join(format!("devdock-cachebuild-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let p = t.join(".gradle/caches/mod");
        fs::create_dir_all(p.join(".git")).unwrap();
        fs::create_dir_all(p.join("node_modules")).unwrap();
        fs::write(p.join("package.json"), "{}").unwrap();
        fs::write(p.join("node_modules/blob"), vec![1u8; 25 << 20]).unwrap();
        let h = t.to_string_lossy().into_owned();
        // the quick look walks the cache by itself; the full scan from home
        for tree in [walk::walk_partial(&format!("{h}/.gradle/caches"), &Progress::default(), 2), walk::walk(&h, &[], &Progress::default())] {
            let items = findings(&tree, &h, now_ms(), &[], |_| true);
            assert!(!items.iter().any(|i| i.group == "builds"), "{:?}", items.iter().map(|i| &i.id).collect::<Vec<_>>());
        }
        fs::remove_dir_all(&t).unwrap();
    }

    /// Unavailable simulators deleted together free what they share with each other, not what
    /// they share with a device that stays
    #[tokio::test]
    async fn simulators_free_what_they_share_only_with_each_other() {
        let t = std::env::temp_dir().join(format!("devdock-sims-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let h = t.join("home");
        let d = h.join("Library/Developer/CoreSimulator/Devices");
        for u in ["OLD1", "OLD2", "KEEP"] { fs::create_dir_all(d.join(u).join("data")).unwrap(); }
        let mb = 1u64 << 20;
        fs::write(d.join("OLD1/data/own"), vec![1u8; 3 << 20]).unwrap();
        fs::write(d.join("OLD1/data/pair"), vec![2u8; 5 << 20]).unwrap();
        fs::hard_link(d.join("OLD1/data/pair"), d.join("OLD2/data/pair")).unwrap();
        fs::write(d.join("OLD2/data/kept"), vec![3u8; 7 << 20]).unwrap();
        fs::hard_link(d.join("OLD2/data/kept"), d.join("KEEP/data/kept")).unwrap();
        let tree = walk::walk(&t.to_string_lossy(), &[], &Progress::default());
        let hs = h.to_string_lossy().into_owned();
        let (frees, shared) = sims_free(&tree, &hs, &["OLD1".into(), "OLD2".into()], Default::default()).await;
        let near = |x: u64, want: u64| (want..want + 64 * 1024).contains(&x);
        assert!(near(frees, 8 * mb), "own + the pair both hold: {frees}");
        assert!(near(shared, 7 * mb), "kept by a device that stays: {shared}");
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn clean_list_finds_stale_builds_caches_and_open_apps() {
        let t = std::env::temp_dir().join(format!("devdock-storage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let h = t.join("home");
        let big = |p: PathBuf| { fs::create_dir_all(p.parent().unwrap()).unwrap(); fs::write(p, vec![1u8; 25 << 20]).unwrap(); };
        fs::create_dir_all(h.join("code/web/.git")).unwrap();
        fs::create_dir_all(h.join(".config/tool")).unwrap();
        fs::write(h.join(".config/tool/package.json"), "{}").unwrap();
        big(h.join(".config/tool/node_modules/dep/a.js")); // a tool's own packages: not a project
        fs::write(h.join("code/web/package.json"), "{}").unwrap();
        big(h.join("code/web/node_modules/react/index.js"));
        big(h.join("code/web/node_modules/dep/node_modules/x.js")); // nested: one item, the outer folder
        big(h.join(".npm/_cacache/content/a"));
        big(h.join("Library/Caches/com.tinyspeck.slackmacgap/Cache.db"));
        fs::write(h.join("Library/Caches/com.tinyspeck.slackmacgap/more"), vec![1u8; 90 << 20]).unwrap();
        big(h.join("Library/Caches/Homebrew/x.tar.gz"));
        for v in ["16.1 (20B)", "17.0 (21A)", "17.2 (21C)"] { big(h.join(format!("Library/Developer/Xcode/iOS DeviceSupport/{v}/Symbols/a"))); std::thread::sleep(Duration::from_millis(1100)); }
        let mut tree = walk::walk(&t.to_string_lossy(), &[], &Progress::default());
        tree.show = t.to_string_lossy().into_owned();
        let hs = h.to_string_lossy().into_owned();
        let now = now_ms();
        let running = vec![("Slack".to_string(), "com.tinyspeck.slackmacgap".to_string())];
        let items = findings(&tree, &hs, now, &running, |b| b == "npm");
        let get = |id: &str| items.iter().find(|i| i.id.ends_with(id)).unwrap_or_else(|| panic!("{id} in {items:#?}"));

        let nm = get("web/node_modules");
        assert_eq!(nm.group, "builds");
        assert!(nm.size >= 50 << 20, "both files, nested folder included");
        assert_eq!(nm.title, "web/node_modules");
        assert!(!nm.pick, "touched just now: offered, not picked");
        assert_eq!(items.iter().filter(|i| i.group == "builds").count(), 1, "not ~/.config/tool: no repo");
        // a month later it's picked
        assert!(findings(&tree, &hs, now + 31 * DAY, &running, |_| false).iter().any(|i| i.id.ends_with("web/node_modules") && i.pick));

        assert_eq!(get("cache:npm").how, How::Command(vec!["npm".into(), "cache".into(), "clean".into(), "--force".into()]));
        assert!(!items.iter().any(|i| i.id == "cache:brew"), "no brew here: its folder isn't offered");
        assert_eq!(get("com.tinyspeck.slackmacgap").blocked.as_deref(), Some("Quit Slack first"));
        assert!(!get("com.tinyspeck.slackmacgap").pick, "app caches are offered, not picked");
        let ds: Vec<&Item> = items.iter().filter(|i| i.id.starts_with("devsupport:")).collect();
        assert_eq!(ds.len(), 1, "the two newest versions stay");
        assert!(ds[0].title.starts_with("iOS 16.1"), "{}", ds[0].title);
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn an_open_app_blocks_its_own_cache_only() {
        let running = vec![("Ollama".to_string(), "com.electron.ollama".to_string()), ("Google Chrome".to_string(), "com.google.Chrome".to_string())];
        assert_eq!(open_app("ollama", &running).as_deref(), Some("Quit Ollama first"));
        assert_eq!(open_app("electron", &running), None, "Ollama's bundle id names electron, its cache isn't Ollama's");
        assert_eq!(open_app("Google", &running).as_deref(), Some("Quit Google Chrome first"));
        assert_eq!(open_app("com.google.Chrome", &running).as_deref(), Some("Quit Google Chrome first"));
        let studio = vec![("Android Studio".to_string(), "com.google.android.studio".to_string())];
        assert_eq!(open_app("Google", &studio).as_deref(), Some("Quit Android Studio first"), "a vendor folder is held by any of its apps");
    }

    #[test]
    fn only_plain_paths_inside_home_and_never_the_folders_macos_needs() {
        let h = home().to_string_lossy().into_owned();
        let data = PathBuf::from("/nonexistent-devdock-data");
        for p in ["/etc/hosts", "/Users", &h, &format!("{h}/Library"), &format!("{h}/library/caches"), &format!("{h}/LIBRARY/Keychains"), &format!("{h}/Documents"), &format!("{h}/.ssh"), &format!("{h}/Library/Caches"),
                  &format!("{h}/Library/../.ssh"), &format!("{h}/Library/Keychains/login.keychain-db"), "relative/path"] {
            assert!(safe(p, &data).is_err(), "{p} must be refused");
        }
        let t = home().join(format!(".devdock-safe-test-{}", std::process::id()));
        fs::create_dir_all(t.join("real/inner")).unwrap();
        std::os::unix::fs::symlink(t.join("real"), t.join("link")).unwrap();
        assert!(safe(&t.join("real/inner").to_string_lossy(), &data).is_ok());
        assert!(safe(&t.join("link/inner").to_string_lossy(), &data).is_err(), "a symlinked folder on the way is refused");
        assert!(safe(&t.join("real").to_string_lossy(), &t).is_err(), "DevDock's own data is refused");
        fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn weekly_takes_picked_download_caches_only() {
        let it = |id: &str, group, pick, blocked: Option<&str>| Item { id: id.into(), group, title: id.into(), path: None, size: 1, shared: 0, how: How::Delete,
            after: String::new(), pick, age: None, blocked: blocked.map(String::from) };
        let items = [it("cache:npm", "caches", true, None), it("cache:go", "caches", false, None), it("cache:jetbrains", "caches", true, None), it("cache:brew", "caches", true, None),
            it("appcache:Slack", "apps", true, None), it("x:builds", "builds", true, None), it("cache:yarn", "caches", true, Some("Quit Yarn first"))];
        assert_eq!(weekly(&items).map(|i| i.id.as_str()).collect::<Vec<_>>(), ["cache:npm"]);
    }

    #[test]
    fn low_disk_banner_once_until_there_is_room_again() {
        assert_eq!(low_now(10.0, 15.0, false), Some(true));
        assert_eq!(low_now(9.0, 15.0, true), None, "once");
        assert_eq!(low_now(16.0, 15.0, true), None, "not on a wobble over the line");
        assert_eq!(low_now(19.0, 15.0, true), Some(false));
        assert_eq!(low_now(20.0, 15.0, false), None);
    }

    #[test]
    fn volume_list_skips_what_macos_keeps_to_itself() {
        let (local, hide, ro) = (libc::MNT_LOCAL as u32, libc::MNT_DONTBROWSE as u32, libc::MNT_RDONLY as u32);
        let m = |path: &str, fs: &str, flags| Mount { path: path.into(), fs: fs.into(), flags };
        let all = [m("/", "apfs", local), m("/System/Volumes/Data", "apfs", local | hide), m("/System/Volumes/VM", "apfs", local | hide),
            m("/System/Volumes/Preboot", "apfs", local), m("/System/Volumes/Update", "apfs", local), m("/Volumes/Recovery", "apfs", local | hide),
            m("/dev", "devfs", local | hide), m("/System/Volumes/Data/home", "autofs", 0), m("/Volumes/Backup", "apfs", local),
            m("/Volumes/USB", "msdos", local), m("/Users/me/OrbStack", "nfs", 0), m("/Volumes/Prizm", "apfs", local | ro),
            m("/Volumes/dmg.AbC123", "apfs", local | ro | hide), m("/private/var/run/com.apple.security.cryptexd/mnt/x", "apfs", local | ro),
            m("/Library/Developer/CoreSimulator/Volumes/iOS", "apfs", local | ro | hide), m("/Volumes/NTFS", "ntfs", local | ro),
            m("/Users/me/Library/Developer/CoreDevice/DeviceFS", "devicefs", local | hide)];
        assert!(browsable(&m("/", "apfs", local | ro)), "the sealed startup disk is read-only too");
        let kept: Vec<&str> = all.iter().filter(|x| browsable(x)).map(|x| x.path.as_str()).collect();
        assert_eq!(kept, ["/", "/Volumes/Backup", "/Volumes/USB", "/Users/me/OrbStack", "/Volumes/Prizm", "/Volumes/NTFS"], "read-only images and NFS stay, nobrowse and cryptexes go");
        // the picker: nobrowse physical disks under /Volumes come back; images, Time Machine and nobrowse network mounts never do
        let (none, usb, image) = (Device::default(), Device::from_da("", "USB", Some(false)), Device::from_da("Disk Image", "", Some(false)));
        assert!(Device::from_da("", "Virtual Interface", Some(false)).image && Device::from_da("", "Disk Image", None).image);
        assert!(Device::from_da("", "PCI-Express", Some(false)).external, "a Thunderbolt NVMe enclosure is external");
        assert!(!Device::from_da("", "SATA", Some(true)).external && !Device::from_da("", "USB", None).external);
        assert!(!listed(&m("/Volumes/Work", "apfs", local), "/dev/disk7s1", image), "a writable dmg or sparsebundle is an image");
        assert!(!candidate(&m("/System/Volumes/Data", "apfs", local), ""), "never asked outside /Volumes");
        let dev = |x: &Mount| if x.path == "/Volumes/Prizm" || x.path.starts_with("/Volumes/dmg.") { image } else { none };
        let picked: Vec<&str> = all.iter().filter(|x| listed(x, "", dev(x))).map(|x| x.path.as_str()).collect();
        assert_eq!(picked, ["/", "/Volumes/Backup", "/Volumes/USB", "/Users/me/OrbStack", "/Volumes/NTFS"]);
        assert!(listed(&m("/Volumes/Card", "exfat", local | hide), "/dev/disk5s1", usb), "a nobrowse USB disk shows");
        assert!(!listed(&m("/Volumes/Card", "exfat", local | hide), "/dev/disk5s1", Device::from_da("", "SATA", Some(true))), "a nobrowse internal disk doesn't");
        assert!(!listed(&m("/Volumes/Share", "smbfs", hide), "//nas/share", usb), "nobrowse network never");
        assert!(!listed(&m("/Volumes/.timemachine/x/2024.backup", "apfs", local), "/dev/disk6s1", usb));
        assert!(!listed(&m("/Volumes/Backups of Mac", "apfs", local), "com.apple.TimeMachine.2024@/dev/disk6s1", usb));
        assert!(!Da::default().device("/dev/no-such-disk").image);
        assert_eq!(vol_of(&json!({ "volume": "/" })), "");
        assert_eq!(vol_of(&json!({})), "");
        assert_eq!(host_of("/").unwrap().path, "/");
        assert_eq!(host_of("/usr/bin").unwrap().path, "/", "a folder lives on the disk mounted above it");
        assert!(host_of("/System/Volumes/Data/Users").unwrap().path.starts_with("/System/Volumes/Data"));
    }

    #[test]
    fn another_disk_maps_from_its_mount_path_only() {
        let t = std::env::temp_dir().join(format!("devdock-vol-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        fs::create_dir_all(t.join("Photos/2024")).unwrap();
        fs::write(t.join("Photos/2024/a.jpg"), vec![1u8; 1 << 20]).unwrap();
        let root = t.canonicalize().unwrap().to_string_lossy().into_owned();
        let s = Storage::default();
        fs::write(t.join("big.iso"), vec![1u8; 1 << 20]).unwrap();
        let tree = |vol: &str, at: &str, depth| s.vol_map(vol).map(|t| view(&t, if at == "/" { 0 } else { t.find(at).unwrap() }, depth));
        assert!(s.vol_map(&root).is_none(), "nothing before a scan");
        s.scan_volume(&root);
        let v = tree(&root, "/", 4).unwrap();
        assert_eq!(v["path"], root.as_str());
        assert!(v["kids"].as_array().unwrap().iter().any(|k| k["n"] == "Photos"));
        assert!(s.vol_map(&root).unwrap().size(&format!("{root}/big.iso")).is_some(), "a big file can be revealed, not just folders");
        assert!(v["s"].as_u64().unwrap() >= 1 << 20);
        assert_eq!(tree(&root, &format!("{root}/Photos"), 2).unwrap()["kids"][0]["n"], "2024");
        assert!(s.vol_map("/Volumes/Other").is_none(), "another disk's map is never served for this one");
        s.scan_volume(&root); // a rescan replaces the map with the new one
        assert!(s.vol_map(&root).is_some());
        // unused for a while: let go
        s.vol_let_go(now_ms() + 1);
        assert!(s.vol_map(&root).is_none());
        s.scan_volume(&root);
        assert_eq!(s.vol_json()["scan"]["running"], false);
        // a scan under way: the same disk is a no-op, another one a clear error, and a Stop right away holds
        assert_eq!(s.begin_volume(&root, &root), Ok(true));
        assert_eq!(s.begin_volume(&root, &root), Ok(false));
        assert!(s.begin_volume("/Volumes/Other", "/Volumes/Other").is_err());
        s.vprog.stop.store(true, Ordering::Relaxed);
        s.walk_volume(&root);
        assert!(s.vol_map(&root).is_some(), "a stopped rescan keeps the last map");
        s.vol.lock().unwrap().used = 0;
        s.scan_volume(&root);
        assert!(s.vol.lock().unwrap().used > 0, "a finished scan counts as looked at");
        assert!(s.st.lock().unwrap().tree.is_none(), "the startup disk's map is untouched");
        // the disk goes away mid-scan: no map kept
        fs::remove_dir_all(&t).unwrap();
        s.scan_volume(&root);
        assert!(s.vol_map(&root).is_none());
    }

    #[test]
    fn docker_sizes() {
        assert_eq!(docker_size("1.5GB"), 1_500_000_000);
        assert_eq!(docker_size("512kB"), 512_000);
        assert_eq!(docker_size("0B"), 0);
    }
}

#[cfg(test)]
mod clean_tests;
