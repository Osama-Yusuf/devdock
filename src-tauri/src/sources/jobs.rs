//! Scheduled jobs: launchd agents and daemons (their plists, plus `launchctl list` for what's loaded)
//! and the user's crontab. Read-only: nothing here loads, unloads, starts or edits a job.
//! Schedules go out raw; the page words them (js/views/jobs.js).
use super::uninstall::{plist_json, short_hash};
use crate::state::Ctx;
use crate::util::{home, run, ApiResult};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

const T: Duration = Duration::from_secs(5);
const KEYS: [&str; 10] = ["Label", "WorkingDirectory", "Program", "ProgramArguments", "StandardOutPath", "StandardErrorPath", "StartInterval", "StartCalendarInterval", "RunAtLoad", "KeepAlive"];
/// plist path -> (mtime, plist as JSON): plutil runs again only when the file changes
type Cache = HashMap<String, (Option<std::time::SystemTime>, Value)>;

#[derive(Default)]
pub struct Jobs { last: Mutex<Vec<Value>>, plists: Mutex<Cache> }

/// `launchctl list`: label -> (pid, last exit status)
pub fn parse_list(out: &str) -> HashMap<String, (Option<i64>, Option<i64>)> {
    out.lines().skip(1).filter_map(|l| {
        let mut f = l.split('\t');
        let (pid, st, label) = (f.next()?, f.next()?, f.next()?);
        Some((label.to_string(), (pid.parse().ok(), st.parse().ok())))
    }).collect()
}

/// One launchd plist (as JSON) as a row
pub fn launchd_job(d: &Value, path: &str, scope: &str, list: &HashMap<String, (Option<i64>, Option<i64>)>) -> Value {
    let stem = Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let label = d["Label"].as_str().unwrap_or(&stem).to_string();
    let args: Vec<&str> = d["ProgramArguments"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
    // Program, when set, is what runs; ProgramArguments[0] is then only argv[0]
    let program = match d["Program"].as_str() {
        Some(p) => std::iter::once(p).chain(args.iter().skip(1).copied()).collect::<Vec<_>>().join(" "),
        None => args.join(" "),
    };
    // launchd reads a relative log path from WorkingDirectory, else /
    let log = |k: &str| d[k].as_str().map(|p| Path::new(d["WorkingDirectory"].as_str().unwrap_or("/")).join(p).to_string_lossy().into_owned());
    let mut schedule = json!({});
    if !d["StartCalendarInterval"].is_null() { schedule["calendar"] = d["StartCalendarInterval"].clone(); }
    if let Some(n) = d["StartInterval"].as_i64().or_else(|| d["StartInterval"].as_str().and_then(|s| s.parse().ok())) { schedule["interval"] = json!(n); }
    // plutil's raw fallback gives scalars as strings
    let flag = |v: &Value| match v { Value::String(s) => Some(json!(s == "true")), Value::Null => None, v => Some(v.clone()) };
    if flag(&d["RunAtLoad"]) == Some(json!(true)) { schedule["runAtLoad"] = json!(true); }
    if let Some(k) = flag(&d["KeepAlive"]).filter(|k| *k != json!(false)) { schedule["keepAlive"] = k; }
    // `launchctl list` only sees the user's domain: daemons stay unknown
    let seen = (scope != "daemon").then(|| list.get(&label));
    json!({
        "id": short_hash(&format!("launchd:{path}")), "kind": "launchd", "scope": scope, "label": label, "path": path,
        "program": program, "schedule": schedule,
        "loaded": seen.map(|s| s.is_some()), "pid": seen.flatten().and_then(|s| s.0), "lastExit": seen.flatten().and_then(|s| s.1),
        "stdout": log("StandardOutPath"), "stderr": log("StandardErrorPath"),
    })
}

/// `crontab -l`: one row per job line; comments, blanks and VAR=value lines are skipped
pub fn parse_crontab(text: &str) -> Vec<Value> {
    text.lines().enumerate().filter_map(|(i, l)| {
        let l = l.trim();
        if l.is_empty() || l.starts_with('#') { return None; }
        let n = if l.starts_with('@') { 1 } else { 5 };
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() <= n || f[0].contains('=') { return None; }
        // the command keeps its own spacing: skip n fields and the whitespace after each
        let mut rest = l;
        for _ in 0..n { rest = rest.trim_start(); rest = &rest[rest.find(char::is_whitespace).unwrap_or(rest.len())..]; }
        let (when, cmd) = (f[..n].join(" "), rest.trim().to_string());
        Some(json!({
            "id": short_hash(&format!("cron:{i}:{l}")), "kind": "cron", "scope": "user", "label": cmd, "path": null,
            "program": cmd, "schedule": { "cron": when }, "loaded": true, "pid": null, "lastExit": null, "stdout": null, "stderr": null,
        }))
    }).collect()
}

/// Every plist in the three launchd folders. `home` is passed in so tests can point it elsewhere
pub fn launchd_jobs(home: &Path, list: &HashMap<String, (Option<i64>, Option<i64>)>, cache: &mut Cache) -> Vec<Value> {
    let dirs = [(home.join("Library/LaunchAgents"), "user"), ("/Library/LaunchAgents".into(), "system-agent"), ("/Library/LaunchDaemons".into(), "daemon")];
    let (mut out, mut seen) = (vec![], HashSet::new());
    for (dir, scope) in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut paths: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "plist")).collect();
        paths.sort();
        for p in paths {
            let (key, mtime) = (p.to_string_lossy().into_owned(), std::fs::metadata(&p).and_then(|m| m.modified()).ok());
            if cache.get(&key).is_none_or(|c| c.0 != mtime) { let d = plist_json(&p, &KEYS);
                cache.insert(key.clone(), (mtime, KEYS.iter().filter(|k| !d[**k].is_null()).map(|k| (k.to_string(), d[*k].clone())).collect())); }
            out.push(launchd_job(&cache[&key].1, &key, scope, list));
            seen.insert(key);
        }
    }
    cache.retain(|k, _| seen.contains(k));
    out
}

impl Jobs {
    pub async fn scan(&self, c: &Ctx) -> ApiResult<Value> {
        let jobs = if c.demo { crate::demo::get("jobs")["jobs"].as_array().cloned().unwrap_or_default() } else {
            let (list, cron) = tokio::join!(run("/bin/launchctl", &["list"], T), run("/usr/bin/crontab", &["-l"], T));
            let listed = list.code == 0;
            let list = parse_list(&list.stdout);
            let h = home();
            let mut cache = std::mem::take(&mut *self.plists.lock().unwrap());
            let (mut jobs, cache) = tokio::task::spawn_blocking(move || { let j = launchd_jobs(&h, &list, &mut cache); (j, cache) }).await.unwrap_or_default();
            *self.plists.lock().unwrap() = cache;
            // launchctl failed: keep what the last scan knew rather than calling every job "not loaded"
            if !listed {
                let last = self.last.lock().unwrap();
                for j in jobs.iter_mut().filter(|j| j["scope"] != "daemon") {
                    let prev = last.iter().find(|x| x["id"] == j["id"]);
                    for k in ["loaded", "pid", "lastExit"] { j[k] = prev.map(|x| x[k].clone()).unwrap_or(Value::Null); }
                }
            }
            if cron.code == 0 { jobs.extend(parse_crontab(&cron.stdout)); }
            jobs
        };
        *self.last.lock().unwrap() = jobs.clone();
        Ok(json!({ "jobs": jobs }))
    }

    pub async fn action(&self, c: &Ctx, name: &str, p: &Value) -> ApiResult<Value> {
        if name != "detail" { return Err(super::unknown()); }
        let id = p["id"].as_str().unwrap_or("");
        let j = self.last.lock().unwrap().iter().find(|j| j["id"] == id).cloned().ok_or_else(|| super::gone("That job is gone"))?;
        if j["kind"] != "launchd" { return Ok(json!({})); }
        if c.demo { return Ok(json!({ "print": format!("{} = {{\n\tstate = not running\n\t(demo: the real launchctl print shows here)\n}}", j["label"].as_str().unwrap_or("")), "stdout": "", "stderr": "" })); }
        let label = j["label"].as_str().unwrap_or("");
        let uid = unsafe { libc::getuid() };
        let mut out = run("/bin/launchctl", &["print", &if j["scope"] == "daemon" { format!("system/{label}") } else { format!("gui/{uid}/{label}") }], T).await;
        // no GUI session (over SSH): the agent lives in the user domain
        if out.code != 0 && j["scope"] != "daemon" { out = run("/bin/launchctl", &["print", &format!("user/{uid}/{label}")], T).await; }
        let (o, e) = (j["stdout"].as_str().map(String::from), j["stderr"].as_str().map(String::from));
        // a FIFO or device would block or never end: regular files only
        let log = |p: Option<String>| p.map(|p| match std::fs::metadata(&p) { Err(e) if e.kind() == std::io::ErrorKind::NotFound => "Not written yet".to_string(), m if !m.as_ref().is_ok_and(|m| m.is_file()) => format!("{p} is not a regular file"), _ => crate::server::tail(&p, 8192).map(|t| t.1).unwrap_or_else(|e| format!("Can't read {p}: {e}")) });
        let (stdout, stderr) = tokio::task::spawn_blocking(move || (log(o), log(e))).await.unwrap_or_default();
        Ok(json!({
            "print": if out.code == 0 { out.stdout } else { format!("Not loaded ({})", out.stderr.trim()) },
            "stdout": stdout, "stderr": stderr,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launchctl_list_maps_labels_to_pid_and_exit() {
        let m = parse_list("PID\tStatus\tLabel\n-\t0\tcom.example.idle\n412\t-9\tcom.example.up\n");
        assert_eq!(m["com.example.idle"], (None, Some(0)));
        assert_eq!(m["com.example.up"], (Some(412), Some(-9)));
    }

    #[test]
    fn a_plist_becomes_a_row_with_its_schedule() {
        let list = parse_list("PID\tStatus\tLabel\n77\t0\tcom.example.backup\n");
        let d: Value = serde_json::from_str(r#"{"Label":"com.example.backup","ProgramArguments":["/usr/local/bin/backup","--all"],
            "StartCalendarInterval":{"Hour":3,"Minute":0},"RunAtLoad":true,"KeepAlive":false,"StandardOutPath":"/tmp/b.log"}"#).unwrap();
        let j = launchd_job(&d, "/x/com.example.backup.plist", "user", &list);
        assert_eq!(j["program"], "/usr/local/bin/backup --all");
        assert_eq!(j["schedule"], json!({ "calendar": { "Hour": 3, "Minute": 0 }, "runAtLoad": true }));
        assert_eq!((j["loaded"].clone(), j["pid"].clone(), j["stdout"].clone()), (json!(true), json!(77), json!("/tmp/b.log")));
        let both = launchd_job(&json!({ "Program": "/bin/real", "ProgramArguments": ["argv0", "-x"], "WorkingDirectory": "/w", "StandardOutPath": "o.log" }), "/L/b.plist", "user", &list);
        assert_eq!((both["program"].clone(), both["stdout"].clone()), (json!("/bin/real -x"), json!("/w/o.log")));
        let raw = launchd_job(&json!({ "RunAtLoad": "true", "KeepAlive": "false" }), "/L/r.plist", "user", &list);
        assert_eq!(raw["schedule"], json!({ "runAtLoad": true }));
        let daemon = launchd_job(&json!({ "Program": "/bin/x", "StartInterval": "300" }), "/L/com.x.plist", "daemon", &list);
        assert_eq!((daemon["label"].clone(), daemon["loaded"].clone(), daemon["schedule"].clone()), (json!("com.x"), Value::Null, json!({ "interval": 300 })));
    }

    #[test]
    fn crontab_lines_become_rows() {
        let rows = parse_crontab("# m h dom mon dow cmd\nMAILTO=\"\"\n\n*/5 * * * *  /usr/bin/true  --flag\n@daily ~/bin/clean.sh\n");
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0]["schedule"]["cron"].clone(), rows[0]["program"].clone()), (json!("*/5 * * * *"), json!("/usr/bin/true  --flag")));
        assert_eq!(rows[1]["schedule"]["cron"], "@daily");
        let r = parse_crontab("0  3\t*  * *   /bin/echo  a\n");
        assert_eq!((r[0]["schedule"]["cron"].clone(), r[0]["program"].clone()), (json!("0 3 * * *"), json!("/bin/echo  a")));
    }

    #[test]
    fn launchd_jobs_reads_the_users_folder() {
        let home = std::env::temp_dir().join(format!("jobs-{}", std::process::id()));
        let dir = home.join("Library/LaunchAgents");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("com.t.plist"), r#"<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.t</string><key>StartInterval</key><integer>60</integer></dict></plist>"#).unwrap();
        let mut cache = Cache::new();
        let jobs = launchd_jobs(&home, &HashMap::new(), &mut cache);
        assert_eq!(cache.len(), jobs.len());
        let j = jobs.iter().find(|j| j["scope"] == "user").unwrap();
        assert_eq!((j["label"].clone(), j["schedule"]["interval"].clone(), j["loaded"].clone()), (json!("com.t"), json!(60), json!(false)));
        std::fs::remove_dir_all(home).unwrap();
    }
}
