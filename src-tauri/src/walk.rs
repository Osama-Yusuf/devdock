//! The Storage map: every folder on the Data volume with its size on disk, read with
//! getattrlistbulk (names and sizes of a whole folder in one call) on a thread per core.
//! Files aren't kept, only each folder's biggest ones and a total for the rest, so a
//! million-file disk stays a few tens of MB.
use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, CString};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};

/// Files at least this big are kept by name; the rest of a folder is one "smaller files" total
const BIG: u64 = 1 << 20;
const KEEP_FILES: usize = 24;

/// A file that makes its folder a project, so build folders inside it can be told apart
pub const MARKERS: [&str; 15] = [
    "package.json", "Cargo.toml", "go.mod", "pyproject.toml", "requirements.txt", "Package.swift", "pubspec.yaml",
    "build.gradle", "build.gradle.kts", "pom.xml", "mix.exs", "Gemfile", "composer.json", ".git", "Podfile",
];

#[derive(Debug, Default, Clone)]
pub struct Node {
    pub name: Box<str>,
    pub parent: u32,
    /// size on disk of everything under it, filled in once the walk ends
    pub size: u64,
    pub files: u64,
    pub kids: Vec<u32>,
    pub big: Vec<(Box<str>, u64)>,
    /// bit i set: MARKERS[i] is in this folder
    pub markers: u16,
    pub mtime: i64,
    /// the latest change to any folder under it (editors save by replacing, which touches the folder)
    pub newest: i64,
    /// couldn't be read (permission) or skipped on purpose
    pub closed: bool,
    /// counted as one: its folders aren't kept (node_modules, .git, apps)
    pub folded: bool,
    /// holds a big hard link or clone, which `big` lists only when every name is in this folder
    /// (otherwise it counts in a folder above): the duplicate finder reads such folders itself
    pub shared: bool,
}

#[derive(Default)]
pub struct Progress { pub files: AtomicU64, pub bytes: AtomicU64, pub stop: AtomicBool }

/// `show` is how paths read: the Data volume's /System/Volumes/Data/Users is plain /Users
#[derive(Clone)]
pub struct Tree { pub nodes: Vec<Node>, pub show: String, pub denied: Option<Vec<Denied>> }

/// A permission failure or a folder skipped to avoid prompting. A prior scan may
/// have measured it before access changed.
#[derive(Clone, Debug, PartialEq)]
pub struct Denied { pub path: String, pub estimate: u64 }

impl Tree {
    pub fn path(&self, mut i: u32) -> String {
        let mut parts = vec![];
        while i != 0 { parts.push(&*self.nodes[i as usize].name); i = self.nodes[i as usize].parent; }
        parts.reverse();
        let mut p = self.show.clone();
        for s in parts { p.push('/'); p.push_str(s); }
        if p.is_empty() { p.push('/'); }
        p
    }
    /// A folder's size, or a big file's (files are kept only under their folder)
    pub fn size(&self, path: &str) -> Option<u64> {
        if let Some(i) = self.find(path) { return Some(self.nodes[i as usize].size); }
        let (dir, name) = path.rsplit_once('/')?;
        self.nodes[self.find(dir)? as usize].big.iter().find(|(n, _)| &**n == name).map(|b| b.1)
    }
    /// The node at a path, by walking names
    pub fn find(&self, path: &str) -> Option<u32> {
        let rest = path.strip_prefix(&self.show)?;
        if !rest.is_empty() && !rest.starts_with('/') { return None; }
        let mut i = 0u32;
        for part in rest.split('/').filter(|s| !s.is_empty()) {
            i = *self.nodes[i as usize].kids.iter().find(|k| &*self.nodes[**k as usize].name == part)?;
        }
        Some(i)
    }
}

/// A saved scan, so a restart doesn't mean a rescan. Plain little-endian fields, no new dependency.
const MAGIC: &[u8; 6] = b"DDMAP1";
impl Tree {
    pub fn save(&self, path: &std::path::Path, meta: [i64; 3]) -> std::io::Result<()> {
        use std::io::Write;
        let tmp = path.with_extension("tmp");
        let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        let s = |w: &mut std::io::BufWriter<std::fs::File>, t: &str| -> std::io::Result<()> { w.write_all(&(t.len() as u32).to_le_bytes())?; w.write_all(t.as_bytes()) };
        w.write_all(if self.denied.is_some() { b"DDMAP2" } else { MAGIC })?;
        for m in meta { w.write_all(&m.to_le_bytes())?; }
        s(&mut w, &self.show)?;
        w.write_all(&(self.nodes.len() as u32).to_le_bytes())?;
        for n in &self.nodes {
            s(&mut w, &n.name)?;
            for v in [n.parent as u64, n.size, n.files, n.markers as u64, n.mtime as u64, n.newest as u64, n.closed as u64 | (n.folded as u64) << 1 | (n.shared as u64) << 2] { w.write_all(&v.to_le_bytes())?; }
            w.write_all(&(n.kids.len() as u32).to_le_bytes())?;
            for k in &n.kids { w.write_all(&k.to_le_bytes())?; }
            w.write_all(&(n.big.len() as u32).to_le_bytes())?;
            for (name, size) in &n.big { s(&mut w, name)?; w.write_all(&size.to_le_bytes())?; }
        }
        if let Some(paths) = &self.denied {
            w.write_all(&(paths.len() as u32).to_le_bytes())?;
            for d in paths { s(&mut w, &d.path)?; w.write_all(&d.estimate.to_le_bytes())?; }
        }
        w.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        std::fs::rename(tmp, path)
    }

    /// None for a missing, older or damaged file: the page just offers a scan
    pub fn load(path: &std::path::Path) -> Option<(Tree, [i64; 3])> {
        let f = std::fs::File::open(path).ok()?;
        let file_len = f.metadata().ok()?.len() as usize;
        let mut r = Rd { f, left: file_len, b: Vec::new(), at: 0 };
        let has_denied = match r.take(6)? { b"DDMAP2" => true, b"DDMAP1" => false, _ => return None };
        let meta = [r.u64()? as i64, r.u64()? as i64, r.u64()? as i64];
        let show = r.str()?;
        let len = r.u32()? as usize;
        let mut nodes = Vec::with_capacity(len.min(file_len / 60));
        for _ in 0..len {
            let name = r.str()?.into();
            let v: Vec<u64> = (0..7).map(|_| r.u64()).collect::<Option<_>>()?;
            let kids = (0..r.u32()?).map(|_| r.u32()).collect::<Option<Vec<u32>>>()?;
            let big = (0..r.u32()?).map(|_| Some((r.str()?.into(), r.u64()?))).collect::<Option<Vec<_>>>()?;
            nodes.push(Node { name, parent: v[0] as u32, size: v[1], files: v[2], markers: v[3] as u16, mtime: v[4] as i64, newest: v[5] as i64, closed: v[6] & 1 != 0, folded: v[6] & 2 != 0, shared: v[6] & 4 != 0, kids, big });
        }
        // a walk adds every folder after its parent, so parents point back and kids forward:
        // a damaged file can't send find() off the end or path() round a loop
        let n = nodes.len() as u32;
        if n == 0 || nodes[0].parent != 0 { return None; }
        let bad = nodes.iter().enumerate().any(|(i, x)| (i > 0 && x.parent as usize >= i) || x.kids.iter().any(|k| *k >= n || *k == 0 || nodes[*k as usize].parent as usize != i));
        if bad { return None; }
        let denied = if has_denied { Some((0..r.u32()?).map(|_| Some(Denied { path: r.str()?, estimate: r.u64()? })).collect::<Option<Vec<_>>>()?) } else { None };
        Some((Tree { nodes, show, denied }, meta))
    }
}

/// The file a megabyte at a time, so it never sits in memory whole next to the tree it becomes.
/// `left` is what's still on disk: a damaged length can't make it read or allocate past that.
struct Rd { f: std::fs::File, left: usize, b: Vec<u8>, at: usize }
impl Rd {
    #[inline]
    fn take(&mut self, n: usize) -> Option<&[u8]> {
        if self.b.len() - self.at < n { self.more(n)?; }
        let s = &self.b[self.at..self.at + n];
        self.at += n;
        Some(s)
    }
    #[cold]
    fn more(&mut self, n: usize) -> Option<()> {
        use std::io::Read;
        self.b.drain(..self.at);
        self.at = 0;
        let want = (n - self.b.len()).max(1 << 20).min(self.left);
        self.b.reserve_exact(want);
        self.left -= (&mut self.f).take(want as u64).read_to_end(&mut self.b).ok()?;
        (self.b.len() >= n).then_some(())
    }
    fn u32(&mut self) -> Option<u32> { Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?)) }
    fn u64(&mut self) -> Option<u64> { Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?)) }
    fn str(&mut self) -> Option<String> { let n = self.u32()? as usize; String::from_utf8(self.take(n)?.to_vec()).ok() }
}

struct Shared {
    nodes: Mutex<Vec<Node>>,
    queue: Mutex<(Vec<(u32, String, bool)>, usize)>, // folders to read (into node, path, folded), workers busy
    wake: Condvar,
    /// a hardlinked file per inode, and a clone sharing all its blocks per clone id
    links: Mutex<HashMap<Key, Own>>,
    clones: Mutex<HashMap<Key, Own>>,
    /// the rare extras, kept apart so each shared file stays 16 bytes: a hard link that's also
    /// a clone, and a big file's first name with its folder (listed if every name is there)
    linked_clones: Mutex<Vec<(Key, Key)>>,
    big: Mutex<Vec<(bool, Key, u32, Box<str>)>>,
    denied: Mutex<Vec<Denied>>,
}

/// Walk `root`, staying on its volume and leaving out `skip` (absolute paths)
pub fn walk(root: &str, skip: &[String], prog: &Progress) -> Tree {
    // reading is bound by the SSD: past ~12 threads they only wait on each other in the kernel
    walk_with(root, skip, prog, std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(12))
}

fn walk_with(root: &str, skip: &[String], prog: &Progress, n: usize) -> Tree {
    let dev = std::fs::metadata(root).map(|m| std::os::unix::fs::MetadataExt::dev(&m) as i32).unwrap_or(0);
    let sh = Shared {
        nodes: Mutex::new(vec![Node::default()]),
        queue: Mutex::new((vec![(0, root.to_string(), false)], 0)),
        wake: Condvar::new(),
        links: Mutex::default(),
        clones: Mutex::default(),
        linked_clones: Mutex::default(),
        big: Mutex::default(),
        denied: Mutex::default(),
    };
    let skip: HashSet<&str> = skip.iter().map(|s| s.as_str()).collect();
    std::thread::scope(|s| {
        for _ in 0..n { s.spawn(|| worker(&sh, dev, &skip, prog)); }
    });
    let mut nodes = sh.nodes.into_inner().unwrap();
    // A hardlinked file counts once, and a clone's shared blocks once, in the deepest folder
    // holding every name for them: that folder's size is what deleting it frees, and the
    // answer doesn't depend on which thread met which name first. A file with names the walk
    // never saw (outside it, or in a folder it couldn't read) frees nothing from any folder
    // here, so it counts at the top.
    let (mut links, mut clones) = (sh.links.into_inner().unwrap(), sh.clones.into_inner().unwrap());
    for o in links.values_mut() { if o.left > 0 { o.at = 0; } }
    for (link, clone) in sh.linked_clones.into_inner().unwrap() {
        let o = links.remove(&link).unwrap();
        nodes[o.at as usize].files += 1;
        claim(&mut clones, clone, Own { left: 0, ..o }, &nodes);
    }
    let mut grew = HashSet::new();
    for (link, k, home, name) in sh.big.into_inner().unwrap() {
        let o = if link { links.get(&k) } else { clones.get(&k) };
        // a big hard link that's also a clone was moved to the clones: it isn't listed by name
        let Some(o) = o.filter(|o| o.at == home && !nodes[home as usize].folded) else { continue };
        nodes[home as usize].big.push((name, o.alloc));
        grew.insert(home);
    }
    for o in links.into_values() { nodes[o.at as usize].files += 1; nodes[o.at as usize].size += o.alloc; }
    for o in clones.into_values() { nodes[o.at as usize].size += o.alloc; }
    for id in grew {
        let big = &mut nodes[id as usize].big;
        big.sort_by(by_size);
        big.truncate(KEEP_FILES);
    }
    // children are always added after their parent, so one backwards pass totals every folder
    for i in (1..nodes.len()).rev() {
        let (size, files, p) = (nodes[i].size, nodes[i].files, nodes[i].parent as usize);
        let newest = nodes[i].newest.max(nodes[i].mtime);
        nodes[i].newest = newest;
        nodes[p].size += size;
        nodes[p].files += files;
        nodes[p].newest = nodes[p].newest.max(newest);
    }
    Tree { nodes, show: root.trim_end_matches('/').to_string(), denied: Some(sh.denied.into_inner().unwrap()) }
}

fn worker(sh: &Shared, dev: i32, skip: &HashSet<&str>, prog: &Progress) {
    let mut buf = vec![0u8; 256 << 10];
    loop {
        let (id, path, folded) = {
            let mut q = sh.queue.lock().unwrap();
            loop {
                if prog.stop.load(Ordering::Relaxed) { q.0.clear(); }
                if let Some(t) = q.0.pop() { q.1 += 1; break t; }
                if q.1 == 0 { sh.wake.notify_all(); return; }
                q = sh.wake.wait(q).unwrap();
            }
        };
        struct Done<'a>(&'a Shared);
        impl Drop for Done<'_> {
            fn drop(&mut self) { let mut q = self.0.queue.lock().unwrap_or_else(|e| e.into_inner()); q.1 -= 1; self.0.wake.notify_all(); }
        }
        let done = Done(sh);
        let r = read_dir(&path, dev, &mut buf, sh, prog);
        let mut nodes = sh.nodes.lock().unwrap();
        let mut more = vec![];
        match r {
            None => nodes[id as usize].closed = true,
            Some(mut d) => {
                let shared = d.shared.iter().any(|x| x.3.is_some());
                add_shared(sh, &nodes, id, std::mem::take(&mut d.shared), prog);
                let me = &mut nodes[id as usize];
                me.shared |= shared;
                me.size += d.size;
                me.files += d.files;
                if folded {
                    more.extend(d.dirs.into_iter().filter(|x| x.2).map(|(name, ..)| (id, format!("{path}/{name}"), true)));
                } else {
                    (me.big, me.markers) = (d.big, d.markers);
                    for (name, mtime, open) in d.dirs {
                        let child = nodes.len() as u32;
                        let full = format!("{}/{}", path.trim_end_matches('/'), name);
                        let skipped = open && skip.contains(full.as_str());
                        if skipped { sh.denied.lock().unwrap().push(Denied { path: full.clone(), estimate: 0 }); }
                        let closed = !open || skipped;
                        let fold = fold(&name);
                        nodes.push(Node { name: name.into(), parent: id, mtime, closed, folded: fold, ..Default::default() });
                        nodes[id as usize].kids.push(child);
                        if !closed { more.push((child, full, fold)); }
                    }
                }
            }
        }
        drop(nodes);
        sh.queue.lock().unwrap().0.extend(more);
        drop(done);
    }
}

/// A folder's hard links and clones into the shared maps, while its node is locked so the
/// folders above it can be followed. Progress counts each file's first name, as it always has.
fn add_shared(sh: &Shared, nodes: &[Node], id: u32, shared: Vec<Pending>, prog: &Progress) {
    if shared.is_empty() { return; }
    let (mut links, mut clones) = (sh.links.lock().unwrap(), sh.clones.lock().unwrap());
    for (link, clone, nlink, name, alloc) in shared {
        let o = Own { at: id, left: nlink.saturating_sub(1), alloc };
        let new = match link { Some(k) => claim(&mut links, k, o, nodes), None => claim(&mut clones, clone, o, nodes) };
        if !new { continue; }
        prog.files.fetch_add(link.is_some() as u64, Ordering::Relaxed);
        prog.bytes.fetch_add(alloc, Ordering::Relaxed);
        if let (Some(k), true) = (link, clone != 0) { sh.linked_clones.lock().unwrap().push((k, clone)); }
        if let Some(name) = name { sh.big.lock().unwrap().push((link.is_some(), link.unwrap_or(clone), id, name)); }
    }
}

/// Folders with thousands of small parts that nobody browses: sized whole, not itemized,
/// which keeps the map to a fraction of the folders on a developer's disk
fn fold(name: &str) -> bool {
    matches!(name, "node_modules" | ".git" | ".venv" | "venv" | "__pycache__" | ".next" | ".nuxt" | ".turbo" | ".gradle" | "Pods" | ".build" | "site-packages")
        || [".app", ".framework", ".xcarchive", ".simruntime", ".photoslibrary", ".bundle", ".plugin"].iter().any(|e| name.ends_with(e))
}

/// A file whose blocks other names share (hard links, APFS clones): the deepest folder holding
/// every name seen so far, names not seen yet (hard links), size on disk
#[derive(Clone, Copy)]
struct Own { at: u32, left: u32, alloc: u64 }
/// an inode for a hard link (a walk stays on one volume, so inodes don't repeat), a clone id for a clone
type Key = u64;
/// one name met in a folder: its hard link key, its clone key (0 if none), link count,
/// its name if it's big enough to be listed, size on disk
type Pending = (Option<Key>, Key, u32, Option<Box<str>>, u64);

/// Biggest first, then by name, so ties list the same way every run
fn by_size(a: &(Box<str>, u64), b: &(Box<str>, u64)) -> std::cmp::Ordering { b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)) }

/// The deepest folder that holds both
fn common(nodes: &[Node], a: u32, mut b: u32) -> u32 {
    let mut up = vec![a];
    while *up.last().unwrap() != 0 { up.push(nodes[*up.last().unwrap() as usize].parent); }
    while !up.contains(&b) { b = nodes[b as usize].parent; }
    b
}

/// Add a name for a shared file. true: the first name, so the file is new
fn claim(map: &mut HashMap<Key, Own>, k: Key, o: Own, nodes: &[Node]) -> bool {
    match map.get_mut(&k) {
        Some(e) => { if e.at != o.at { e.at = common(nodes, e.at, o.at); } e.left = e.left.saturating_sub(1); false }
        None => { map.insert(k, o); true }
    }
}

#[derive(Default)]
struct Dir { size: u64, files: u64, big: Vec<(Box<str>, u64)>, dirs: Vec<(String, i64, bool)>, markers: u16, shared: Vec<Pending> }

// what getattrlistbulk returns per entry, in this order (FSOPT_PACK_INVAL_ATTRS keeps it fixed)
const CMN: u32 = libc::ATTR_CMN_RETURNED_ATTRS | libc::ATTR_CMN_NAME | libc::ATTR_CMN_DEVID | libc::ATTR_CMN_OBJTYPE
    | libc::ATTR_CMN_MODTIME | libc::ATTR_CMN_FLAGS | libc::ATTR_CMN_FILEID;
const DIR_A: u32 = libc::ATTR_DIR_MOUNTSTATUS;
const FILE: u32 = libc::ATTR_FILE_LINKCOUNT | libc::ATTR_FILE_ALLOCSIZE;
/// APFS copies made with clonefile share their blocks: counting each would add the same space twice
const EXT: u32 = libc::ATTR_CMNEXT_CLONEID | libc::ATTR_CMNEXT_EXT_FLAGS;
const EF_SHARES_ALL_BLOCKS: u64 = 0x40;
const VREG: u32 = 1;
const VDIR: u32 = 2;
/// an iCloud or File Provider folder whose contents aren't on this Mac: reading it would download them
const SF_DATALESS: u32 = 0x40000000;

fn read_dir(path: &str, dev: i32, buf: &mut [u8], sh: &Shared, prog: &Progress) -> Option<Dir> {
    let c = CString::new(path).ok()?;
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    let record_denial = || {
        if matches!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EPERM | libc::EACCES)) {
            sh.denied.lock().unwrap().push(Denied { path: path.to_owned(), estimate: 0 });
        }
    };
    if fd < 0 { record_denial(); return None; }
    // a volume mounted here (a disk image, a VM's share, a network drive) isn't this disk
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 || st.st_dev != dev { unsafe { libc::close(fd) }; return None; }
    let mut al: libc::attrlist = unsafe { std::mem::zeroed() };
    al.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    al.commonattr = CMN;
    al.dirattr = DIR_A;
    al.fileattr = FILE;
    al.forkattr = EXT;
    let mut d = Dir::default();
    loop {
        let n = unsafe {
            libc::getattrlistbulk(fd, &mut al as *mut _ as *mut _, buf.as_mut_ptr() as *mut _, buf.len(), libc::FSOPT_ATTR_CMN_EXTENDED as u64)
        };
        if n < 0 { record_denial(); break; }
        if n == 0 { break; }
        let mut at = 0usize;
        for _ in 0..n {
            let Some(len) = buf.get(at..at + 4).map(|b| u32::from_ne_bytes(b.try_into().unwrap()) as usize) else { break };
            let Some(e) = buf.get(at..at + len) else { break };
            parse(e, dev, &mut d);
            at += len.max(4);
        }
    }
    unsafe { libc::close(fd) };
    prog.files.fetch_add(d.files, Ordering::Relaxed);
    prog.bytes.fetch_add(d.size, Ordering::Relaxed);
    d.big.sort_by(by_size);
    d.big.truncate(KEEP_FILES);
    Some(d)
}

/// Reads one entry in order, taking only what the kernel says it returned
struct Cur<'a> { e: &'a [u8], at: usize }
impl Cur<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> { let v = self.e.get(self.at..self.at + N)?.try_into().ok()?; self.at += N; Some(v) }
    fn u32(&mut self) -> Option<u32> { self.take::<4>().map(u32::from_ne_bytes) }
    fn u64(&mut self) -> Option<u64> { self.take::<8>().map(u64::from_ne_bytes) }
}

fn parse(e: &[u8], dev: i32, d: &mut Dir) -> Option<()> {
    let mut c = Cur { e, at: 4 };
    // what came back: common, volume, directory, file, extended
    let (cm, _vol, dir, file, ext) = (c.u32()?, c.u32()?, c.u32()?, c.u32()?, c.u32()?);
    let has = |set: u32, bit: u32| set & bit != 0;
    let name_at = c.at;
    let raw: &[u8] = if has(cm, libc::ATTR_CMN_NAME) {
        let off = c.u32()? as i32 as i64;
        let len = c.u32()? as usize;
        let from = (name_at as i64 + off) as usize;
        let r = e.get(from..from + len)?;
        CStr::from_bytes_until_nul(r).map(|s| s.to_bytes()).unwrap_or_default()
    } else { return None };
    let edev = if has(cm, libc::ATTR_CMN_DEVID) { c.u32()? as i32 } else { dev };
    let kind = if has(cm, libc::ATTR_CMN_OBJTYPE) { c.u32()? } else { 0 };
    let mtime = if has(cm, libc::ATTR_CMN_MODTIME) { let t = c.u64()? as i64; c.u64()?; t } else { 0 };
    let flags = if has(cm, libc::ATTR_CMN_FLAGS) { c.u32()? } else { 0 };
    let ino = if has(cm, libc::ATTR_CMN_FILEID) { c.u64()? } else { 0 };
    let mounted = has(dir, libc::ATTR_DIR_MOUNTSTATUS) && c.u32()? & libc::DIR_MNTSTATUS_MNTPOINT != 0;
    let links = if has(file, libc::ATTR_FILE_LINKCOUNT) { c.u32()? } else { 1 };
    let alloc = if has(file, libc::ATTR_FILE_ALLOCSIZE) { c.u64()? } else { 0 };
    let clone = if has(ext, libc::ATTR_CMNEXT_CLONEID) { c.u64()? } else { 0 };
    let xflags = if has(ext, libc::ATTR_CMNEXT_EXT_FLAGS) { c.u64()? } else { 0 };
    if let Some(i) = MARKERS.iter().position(|m| m.as_bytes() == raw) { d.markers |= 1 << i; }
    let name = || String::from_utf8_lossy(raw).into_owned();
    match kind {
        VDIR => d.dirs.push((name(), mtime, !mounted && edev == dev && flags & SF_DATALESS == 0)),
        VREG => {
            let clone = if xflags & EF_SHARES_ALL_BLOCKS != 0 { clone } else { 0 };
            // shared blocks are placed once the folder's node is locked: see add_shared
            if links > 1 || clone != 0 {
                let big = (alloc >= BIG).then(|| name().into());
                let link = (links > 1).then_some(ino);
                if link.is_none() { d.files += 1; }
                d.shared.push((link, clone, links, big, alloc));
                return Some(());
            }
            d.files += 1;
            d.size += alloc;
            if alloc >= BIG { d.big.push((name().into(), alloc)); }
        }
        _ => d.size += alloc,
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn sizes_add_up_and_hard_links_count_once() {
        let t = std::env::temp_dir().join(format!("devdock-walk-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        fs::create_dir_all(t.join("app/node_modules/x")).unwrap();
        fs::create_dir_all(t.join("skipme")).unwrap();
        fs::write(t.join("app/package.json"), "{}").unwrap();
        fs::write(t.join("app/node_modules/x/big.bin"), vec![1u8; 3 << 20]).unwrap();
        fs::hard_link(t.join("app/node_modules/x/big.bin"), t.join("app/link.bin")).unwrap();
        fs::write(t.join("skipme/f"), vec![1u8; 1 << 20]).unwrap();
        let root = t.to_string_lossy().into_owned();
        let p = Progress::default();
        // A denial inside a folded folder still needs its own path, not the fold's path.
        use std::os::unix::fs::PermissionsExt;
        let private = t.join("app/node_modules/private");
        fs::create_dir(&private).unwrap();
        fs::set_permissions(&private, fs::Permissions::from_mode(0)).unwrap();
        let denied = fs::read_dir(&private).is_err();
        let tree = walk(&root, &[format!("{root}/skipme")], &p);
        fs::set_permissions(&private, fs::Permissions::from_mode(0o700)).unwrap();
        let app = tree.find(&format!("{root}/app")).unwrap();
        let nm = tree.find(&format!("{root}/app/node_modules")).unwrap();
        assert!(tree.find(&format!("{root}/app/node_modules/x")).is_none(), "node_modules is one item");
        let n = |i: u32| &tree.nodes[i as usize];
        // the 3 MB file is counted once even though two names point at it
        assert!(n(0).size >= 3 << 20 && n(0).size < (4 << 20) + 64 * 1024, "{}", n(0).size);
        assert_eq!(n(app).size, n(0).size - n(tree.find(&format!("{root}/skipme")).unwrap()).size);
        assert!(n(tree.find(&format!("{root}/skipme")).unwrap()).closed);
        assert_eq!(n(app).markers & 1, 1, "package.json marks a project");
        assert_eq!(n(nm).parent, app);
        assert!(n(nm).folded && n(nm).size + n(app).big.iter().map(|b| b.1).sum::<u64>() >= 3 << 20);
        assert_eq!(tree.path(nm), format!("{root}/app/node_modules"));
        assert_eq!(tree.size(&format!("{root}/app/node_modules")), Some(n(nm).size));
        assert!(tree.size(&format!("{root}/app/package.json")).is_none(), "small files aren't kept");
        assert_eq!(p.files.load(Ordering::Relaxed), 2);

        // a saved scan comes back the same, and a damaged one doesn't come back at all
        let f = t.join("map.bin");
        tree.save(&f, [7, 8, 9]).unwrap();
        let (back, meta) = Tree::load(&f).unwrap();
        assert_eq!(meta, [7, 8, 9]);
        let paths: HashSet<_> = back.denied.as_ref().unwrap().iter().map(|d| d.path.as_str()).collect();
        assert!(paths.contains(format!("{root}/skipme").as_str()));
        assert_eq!(paths.contains(private.to_str().unwrap()), denied);
        assert_eq!(back.denied, tree.denied);
        let mut legacy = tree.clone();
        legacy.denied = None;
        let old_file = t.join("legacy.bin");
        legacy.save(&old_file, meta).unwrap();
        assert!(Tree::load(&old_file).unwrap().0.denied.is_none());
        assert_eq!((back.show.as_str(), back.nodes.len()), (tree.show.as_str(), tree.nodes.len()));
        for (a, b) in tree.nodes.iter().zip(&back.nodes) {
            assert_eq!((&a.name, a.parent, a.size, a.files, &a.kids, &a.big, a.markers, a.mtime, a.newest, a.closed, a.folded, a.shared),
                       (&b.name, b.parent, b.size, b.files, &b.kids, &b.big, b.markers, b.mtime, b.newest, b.closed, b.folded, b.shared));
        }
        assert_eq!(back.find(&format!("{root}/app/node_modules")), Some(nm));
        let bytes = fs::read(&f).unwrap();
        for end in [0, MAGIC.len() - 1, 15, 32, bytes.len() / 2, bytes.len() - 1] {
            fs::write(&f, &bytes[..end]).unwrap();
            assert!(Tree::load(&f).is_none(), "cut short at {end}");
        }
        let mut extra = bytes.clone();
        extra.extend_from_slice(b"trailing bytes");
        fs::write(&f, &extra).unwrap();
        assert!(Tree::load(&f).is_some());
        extra[0] ^= 1;
        fs::write(&f, &extra).unwrap();
        assert!(Tree::load(&f).is_none(), "bad magic");
        let mut looped = back.clone();
        let last = looped.nodes.len() - 1;
        looped.nodes[0].kids.push(last as u32 + 1);
        looped.save(&f, [0; 3]).unwrap();
        assert!(Tree::load(&f).is_none(), "a missing child");
        looped.nodes[0].kids.pop();
        looped.nodes[1].parent = last as u32;
        looped.save(&f, [0; 3]).unwrap();
        assert!(Tree::load(&f).is_none(), "a parent loop");
        fs::write(&f, b"junk").unwrap();
        assert!(Tree::load(&f).is_none(), "not a map");
        fs::remove_dir_all(&t).unwrap();
    }
}

#[cfg(test)]
mod links {
    use super::*;
    use std::fs;

    /// Per-folder sizes keyed by path, so node order (which differs run to run) doesn't matter
    fn sizes(t: &Tree) -> Vec<(String, u64, u64, Vec<(Box<str>, u64)>, bool)> {
        let mut v: Vec<_> = (0..t.nodes.len() as u32).map(|i| { let n = &t.nodes[i as usize]; (t.path(i), n.size, n.files, n.big.clone(), n.shared) }).collect();
        v.sort();
        v
    }

    struct Gone(std::path::PathBuf);
    impl Drop for Gone { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

    #[test]
    fn shared_blocks_count_where_deleting_frees_them() {
        let t = Gone(std::env::temp_dir().join(format!("devdock-links-{}", std::process::id())));
        let _ = fs::remove_dir_all(&t.0);
        let r = t.0.join("root");
        for d in ["a", "b/deep", "c", "z", "m/node_modules/x", "pair", "nest/x/y", "nest/q", "solo"] { fs::create_dir_all(r.join(d)).unwrap(); }
        fs::create_dir_all(t.0.join("out")).unwrap();
        let mb = 1u64 << 20;
        // spread across top-level folders: deleting any one of them frees nothing
        for i in 0..40 {
            let src = r.join(format!("z/f{i}"));
            fs::write(&src, vec![1u8; if i % 5 == 0 { 2 << 20 } else { 8192 }]).unwrap();
            for d in ["a", "b/deep", "c", "m/node_modules/x"] { if (i + d.len()) % 3 != 0 { fs::hard_link(&src, r.join(format!("{d}/f{i}"))).unwrap(); } }
        }
        // two names in one folder: that folder holds it, listed once
        fs::write(r.join("pair/p1"), vec![2u8; 2 << 20]).unwrap();
        fs::hard_link(r.join("pair/p1"), r.join("pair/p2")).unwrap();
        // names in two subfolders: their common parent holds it
        fs::write(r.join("nest/x/y/h"), vec![3u8; 3 << 20]).unwrap();
        fs::hard_link(r.join("nest/x/y/h"), r.join("nest/q/h")).unwrap();
        // a name outside the walk: no folder inside frees it
        fs::write(r.join("solo/s"), vec![4u8; 2 << 20]).unwrap();
        fs::hard_link(r.join("solo/s"), t.0.join("out/s")).unwrap();
        // APFS clones (cp -c) share all their blocks; skipped where cp -c can't clone
        let cloned = (0..10).all(|i| {
            let src = r.join(format!("z/c{i}"));
            fs::write(&src, vec![i as u8 + 1; 2 << 20]).unwrap();
            ["c", "a", "b/deep"].iter().all(|d| std::process::Command::new("cp").arg("-c").arg(&src).arg(r.join(format!("{d}/c{i}"))).status().is_ok_and(|s| s.success()))
        });
        let root = r.to_string_lossy().into_owned();
        let first = walk_with(&root, &[], &Progress::default(), 1);
        let want = sizes(&first);
        for n in [1, 2, 8, 12, 1, 12] {
            assert_eq!(sizes(&walk_with(&root, &[], &Progress::default(), n)), want, "{n} threads");
        }
        let n = |p: &str| &first.nodes[first.find(&format!("{root}/{p}")).unwrap() as usize];
        let own = |p: &str| { let x = n(p); x.size - x.kids.iter().map(|k| first.nodes[*k as usize].size).sum::<u64>() };
        assert_eq!(n("a").size, 0, "a's names all have others elsewhere");
        assert_eq!(n("m/node_modules").size, 0);
        assert!((2 * mb..2 * mb + 65536).contains(&n("pair").size) && n("pair").big.len() == 1, "{:?}", n("pair").big);
        assert!((3 * mb..3 * mb + 65536).contains(&own("nest")) && n("nest/q").size == 0 && n("nest/x").size == 0);
        assert_eq!(n("solo").size, 0);
        assert!(n("a").shared && n("solo").shared && !n("nest").shared, "the duplicate finder still sees names counted elsewhere");
        // every file still counted once in the total
        assert_eq!(first.nodes[0].files, 40 + 3 + if cloned { 40 } else { 0 });
        let all = 8 * 8192 * 4 + 8 * (2 << 20) + (7 << 20) + if cloned { 10 * (2 << 20) } else { 0 };
        assert!((all..all + (1 << 20)).contains(&first.nodes[0].size), "{} vs {all}", first.nodes[0].size);
        if cloned { assert_eq!(n("a").files, 10, "a clone is still a file in its own folder"); }
    }
}

#[cfg(test)]
mod bench {
    /// cargo test --release walk_bench -- --ignored --nocapture
    #[test]
    #[ignore]
    fn walk_bench() {
        let h = crate::util::home().to_string_lossy().into_owned();
        let skip: Vec<String> = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage", "Library/Containers", "Library/Group Containers"]
            .iter().map(|s| format!("/System/Volumes/Data{h}/{s}")).collect();
        let p = super::Progress::default();
        let t = std::time::Instant::now();
        let root = std::env::var("WALK_ROOT").unwrap_or("/System/Volumes/Data".into());
        let tree = super::walk(&root, &skip, &p);
        let closed = tree.nodes.iter().filter(|n| n.closed).count();
        let show = |i: u32, d: usize| { let mut k = tree.nodes[i as usize].kids.clone(); k.sort_by_key(|k| std::cmp::Reverse(tree.nodes[*k as usize].size)); for k in k.iter().take(6) { println!("{}{} {:.1} GB", "  ".repeat(d), tree.path(*k), tree.nodes[*k as usize].size as f64 / 1e9); } k };
        for a in show(0, 0).iter().take(3) { for b in show(*a, 1).iter().take(3) { show(*b, 2); } }
        println!("{:?}: {} files, {} folders ({} closed), {:.1} GB", t.elapsed(), tree.nodes[0].files, tree.nodes.len(), closed, tree.nodes[0].size as f64 / 1e9);
    }
}
