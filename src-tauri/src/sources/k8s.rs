//! Kubernetes mode of the Containers tab: pods and deployments of one context and namespace, via kubectl.
//! Read-only, and the kubeconfig is never written: the chosen context and namespace live here and go
//! out as --context / -n. Nothing runs unless the page says it's watching (see Sources::run).
use crate::state::Ctx;
use crate::util::{find_bin, home, now_ms, run, ApiResult};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

const T: Duration = Duration::from_secs(8);
pub const CAP: usize = 500;
/// a page renews its watch every ~5s; a closed or killed tab stops kubectl after this
pub const LEASE_MS: i64 = 15_000;
const RECHECK_MS: i64 = 60_000;

#[derive(Default)]
struct Cfg { mtimes: Vec<Option<SystemTime>>, contexts: Vec<Value>, current: String }

#[derive(Default)]
pub struct K8s {
    /// page id -> when it last said it's looking (ms)
    leases: Mutex<HashMap<String, i64>>,
    /// a watch changed something the loop should scan for now, not at its next tick
    pub wake: AtomicBool,
    /// (when checked, kubectl's path)
    bin: Mutex<(i64, Option<String>)>,
    /// chosen (context, namespace, by which page); empty means the kubeconfig's default.
    /// ponytail: one selection for all pages, the latest pick wins; per-page scans if two windows matter
    /// (context, namespace, by which page, the context that namespace was picked in)
    sel: Mutex<(String, String, String, String)>,
    /// after an auth or timeout error, poll every 30s instead of 5s (ms until)
    backoff: std::sync::atomic::AtomicI64,
    /// the context the last scan resolved to
    last_ctx: Mutex<String>,
    cfg: Mutex<Cfg>,
    /// context -> (when listed, its namespaces or the error), kept a minute
    ns: Mutex<HashMap<String, (i64, Result<Vec<String>, String>)>>,
    /// when the namespace picker last asked for a fresh list (ms): at most every 30s
    ns_asked: std::sync::atomic::AtomicI64,
}

fn kubeconfigs() -> Vec<PathBuf> {
    match std::env::var("KUBECONFIG") {
        Ok(v) if !v.is_empty() => v.split(':').filter(|p| !p.is_empty()).map(PathBuf::from).collect(),
        _ => vec![home().join(".kube/config")],
    }
}

/// `kubectl config view -o json`: [{name, namespace}] and the current context
pub fn contexts(v: &Value) -> (Vec<Value>, String) {
    let list = v["contexts"].as_array().map(|a| a.iter().map(|c| json!({ "name": c["name"], "namespace": c["context"]["namespace"].as_str().unwrap_or("default") })).collect()).unwrap_or_default();
    (list, v["current-context"].as_str().unwrap_or("").to_string())
}

fn when(x: &Value) -> Value { x["metadata"]["creationTimestamp"].clone() }

pub fn pod(p: &Value) -> Value {
    let list = |k: &str| p["status"][k].as_array().cloned().unwrap_or_default();
    let (st, init) = (list("containerStatuses"), list("initContainerStatuses"));
    let total = p["spec"]["containers"].as_array().map_or(st.len(), |a| a.len());
    let ready = st.iter().filter(|c| c["ready"] == true).count();
    let reason = |c: &Value| c["state"]["waiting"]["reason"].as_str().or_else(|| c["state"]["terminated"]["reason"].as_str()).map(String::from);
    // like kubectl's STATUS column: Init:CrashLoopBackOff, OOMKilled and friends say more than "Running"
    // native sidecars (restartPolicy Always) keep running: they never "finish" init
    let sidecar = |c: &Value| p["spec"]["initContainers"].as_array().is_some_and(|a| a.iter().any(|s| s["name"] == c["name"] && s["restartPolicy"] == "Always"));
    let init: Vec<&Value> = init.iter().filter(|c| !sidecar(c)).collect();
    let pending = init.iter().position(|c| c["state"]["terminated"]["exitCode"] != 0);
    let phase = if !p["metadata"]["deletionTimestamp"].is_null() { "Terminating".to_string() }
        else if let Some(i) = pending { format!("Init:{}", reason(&init[i]).unwrap_or_else(|| format!("{i}/{}", init.len()))) }
        else { st.iter().find_map(reason).or_else(|| p["status"]["phase"].as_str().map(String::from)).unwrap_or_else(|| "Unknown".into()) };
    let owner = p["metadata"]["ownerReferences"].get(0).map(|o| format!("{}/{}", o["kind"].as_str().unwrap_or(""), o["name"].as_str().unwrap_or("")));
    json!({
        "name": p["metadata"]["name"], "phase": phase, "ready": format!("{ready}/{total}"),
        "restarts": st.iter().chain(list("initContainerStatuses").iter()).filter_map(|c| c["restartCount"].as_u64()).sum::<u64>(),
        "node": p["spec"]["nodeName"], "age": when(p), "owner": owner,
    })
}

pub fn deployment(d: &Value) -> Value {
    let n = |v: &Value| v.as_u64().unwrap_or(0);
    json!({
        "name": d["metadata"]["name"], "ready": n(&d["status"]["readyReplicas"]), "desired": d["spec"]["replicas"].as_u64().unwrap_or(1),
        "updated": n(&d["status"]["updatedReplicas"]), "available": n(&d["status"]["availableReplicas"]), "age": when(d),
    })
}

/// A `get … -o json` List, trimmed and capped: (rows, truncated)
pub fn trim(v: &Value, f: fn(&Value) -> Value) -> (Vec<Value>, bool) {
    let items = v["items"].as_array().map(|a| a.as_slice()).unwrap_or_default();
    (items.iter().take(CAP).map(f).collect(), items.len() > CAP)
}

#[derive(PartialEq, Debug)]
enum Fail { Timeout, Unreachable, Network, Auth }

/// One reading of a failed kubectl, for both the message and the 30s backoff
fn classify(o: &crate::util::Out) -> Option<Fail> {
    let e = o.stderr.trim();
    let has = |ws: &[&str]| ws.iter().any(|w| e.contains(w));
    if o.code == -1 && matches!(e, "" | "timed out") { Some(Fail::Timeout) }
    // auth first: a failing exec plugin comes wrapped in "Unable to connect to the server: getting credentials: exec: …"
    else if has(&["getting credentials", "exec:", "exec plugin", "Unauthorized", "token", "provide credentials", "You must be logged in"]) { Some(Fail::Auth) }
    else if has(&["context deadline exceeded", "i/o timeout", "connection refused"]) { Some(Fail::Unreachable) }
    else if has(&["Unable to connect", "x509", "no such host", "proxyconnect", "proxy"]) { Some(Fail::Network) }
    else if o.code == -1 { Some(Fail::Timeout) } else { None }
}

fn err(o: &crate::util::Out) -> String {
    let e = o.stderr.trim();
    // klog lines (E0101 12:00:00.000 …) are noise around the real message
    let klog = |l: &str| { let b = l.as_bytes(); b.len() > 4 && b"EIW".contains(&b[0]) && b[1..5].iter().all(u8::is_ascii_digit) };
    let last = e.lines().map(str::trim).filter(|l| !l.is_empty() && !klog(l)).last().unwrap_or(e);
    match classify(o) {
        Some(Fail::Timeout) if e.is_empty() || e == "timed out" => "kubectl timed out".into(),
        Some(Fail::Unreachable) => "Can't reach the cluster API. Check your VPN or network.".into(),
        // a certificate, DNS or proxy problem: the reason says more than a VPN hint
        Some(Fail::Network) => format!("Can't reach the cluster API: {}", last.rsplit(": ").next().unwrap_or(last)),
        Some(Fail::Auth) if e.contains("exec") => format!("Couldn't sign in to the cluster (auth plugin failed): {last}"),
        Some(Fail::Auth) => format!("Couldn't sign in: {last}"),
        _ if e.is_empty() => format!("kubectl exited with {}", o.code),
        _ => last.to_string(),
    }
}

impl K8s {
    /// The page is looking at Kubernetes mode: only then does the loop poll
    pub fn backing_off(&self) -> bool { now_ms() < self.backoff.load(Ordering::Relaxed) }

    pub fn live(&self) -> bool {
        let now = now_ms();
        let mut l = self.leases.lock().unwrap();
        l.retain(|_, t| live_at(*t, now));
        !l.is_empty()
    }

    /// kubectl's path, looked up again at most every minute (or after a watch request)
    fn kubectl(&self) -> Option<String> {
        let mut b = self.bin.lock().unwrap();
        if now_ms() - b.0 >= RECHECK_MS { *b = (now_ms(), find_bin("kubectl")); }
        b.1.clone()
    }

    async fn config(&self, kc: &str) -> Result<(Vec<Value>, String), String> {
        let mtimes: Vec<_> = kubeconfigs().iter().map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok()).collect();
        {
            let c = self.cfg.lock().unwrap();
            if c.mtimes == mtimes && !c.contexts.is_empty() { return Ok((c.contexts.clone(), c.current.clone())); }
        }
        let o = run(kc, &["config", "view", "-o", "json"], T).await;
        if o.code != 0 { return Err(err(&o)); }
        let (list, cur) = contexts(&serde_json::from_str(&o.stdout).unwrap_or(Value::Null));
        *self.cfg.lock().unwrap() = Cfg { mtimes, contexts: list.clone(), current: cur.clone() };
        self.ns.lock().unwrap().clear(); // a changed kubeconfig may mean other clusters
        Ok((list, cur))
    }

    async fn namespaces(&self, kc: &str, ctx: &str) -> Result<Vec<String>, String> {
        if let Some((at, n)) = self.ns.lock().unwrap().get(ctx) { if now_ms() - at < RECHECK_MS { return n.clone(); } }
        let o = run(kc, &["--context", ctx, "get", "namespaces", "-o", "json", "--request-timeout=5s"], T).await;
        let n = if o.code != 0 { Err(err(&o)) } else {
            let v: Value = serde_json::from_str(&o.stdout).unwrap_or(Value::Null);
            Ok(v["items"].as_array().map(|a| a.iter().filter_map(|n| n["metadata"]["name"].as_str().map(String::from)).collect()).unwrap_or_default())
        };
        self.ns.lock().unwrap().insert(ctx.to_string(), (now_ms(), n.clone()));
        n
    }

    pub async fn scan(&self, c: &Ctx) -> ApiResult<Value> {
        let watching = self.live();
        if c.demo { let mut d = crate::demo::get("k8s"); d["watching"] = json!(watching); return Ok(d); }
        let Some(kc) = self.kubectl() else { return Ok(json!({ "kubectl": false })) };
        if !watching { return Ok(json!({ "kubectl": true, "watching": false })); }
        let (list, cur) = match self.config(&kc).await { Ok(x) => x, Err(e) => return Ok(json!({ "kubectl": true, "watching": true, "contexts": [], "error": e })) };
        if list.is_empty() { return Ok(json!({ "kubectl": true, "watching": true, "contexts": [], "error": "No contexts in your kubeconfig" })); }
        let (want_ctx, mut want_ns, by, ns_ctx) = self.sel.lock().unwrap().clone();
        let ctx = [want_ctx.as_str(), cur.as_str()].into_iter().find(|n| list.iter().any(|x| x["name"] == *n)).unwrap_or_else(|| list[0]["name"].as_str().unwrap_or("")).to_string();
        *self.last_ctx.lock().unwrap() = ctx.clone();
        if ns_ctx != ctx { want_ns.clear(); } // a namespace picked in another context: use this one's default
        let ns = if want_ns.is_empty() { list.iter().find(|x| x["name"] == ctx).and_then(|x| x["namespace"].as_str()).unwrap_or("default").to_string() } else { want_ns };
        // two calls, so a forbidden deployments list still shows the pods
        let get = |kind: &'static str| { let (kc, ctx, ns) = (kc.clone(), ctx.clone(), ns.clone());
            async move { run(&kc, &["--context", &ctx, "-n", &ns, "get", kind, "-o", "json", "--request-timeout=5s"], T).await } };
        // Each kubectl runs the exec auth plugin (aws, gcloud…) again: plugins can't be shared across processes.
        // So namespaces (cached per context for a minute) go first, then the two lists side by side, at most 2 at once.
        // ponytail: whole objects come back; -o jsonpath would cut the payload but loses the JSON we trim here.
        let nss = self.namespaces(&kc, &ctx).await;
        let (po, de) = tokio::join!(get("pods"), get("deployments"));
        if classify(&po).is_some() || classify(&de).is_some() { self.backoff.store(now_ms() + 30_000, Ordering::Relaxed); }
        let mut out = json!({ "truncated": false });
        for (o, key, f) in [(po, "pods", pod as fn(&Value) -> Value), (de, "deployments", deployment)] {
            if o.code != 0 { out[key] = json!([]); out[format!("{key}Error")] = json!(err(&o)); continue; }
            let (rows, t) = trim(&serde_json::from_str(&o.stdout).unwrap_or(Value::Null), f);
            out[key] = json!(rows);
            if t { out["truncated"] = json!(true); }
        }
        out["kubectl"] = json!(true);
        out["watching"] = json!(true);
        out["contexts"] = json!(list);
        out["context"] = json!(ctx);
        out["namespace"] = json!(ns);
        out["selBy"] = json!(by);
        match nss { Ok(n) => out["namespaces"] = json!(n), Err(e) => { out["namespaces"] = Value::Null; out["nsError"] = json!(e); } }
        Ok(out)
    }

    /// watch {page, on, context?, namespace?, refresh?}: a lease each page renews every ~5s while it looks.
    /// probe: the page opened Containers; rescan so a newly installed kubectl shows (looked up at most every minute)
    pub async fn action(&self, _c: &Ctx, name: &str, p: &Value) -> ApiResult<Value> {
        if name == "probe" { { let mut b = self.bin.lock().unwrap(); if b.1.is_none() { b.0 = 0; } } self.wake.store(true, Ordering::Relaxed); return Ok(json!({})); }
        if name != "watch" { return Err(super::unknown()); }
        let was = self.live();
        let page = p["page"].as_str().unwrap_or("").to_string();
        { let mut l = self.leases.lock().unwrap(); if p["on"] == true { l.insert(page.clone(), now_ms()); } else { l.remove(&page); } }
        let mut s = self.sel.lock().unwrap();
        let before = s.clone();
        if let Some(c) = p["context"].as_str() { if c != s.0 && p["namespace"].is_null() { s.1.clear(); } s.0 = c.to_string(); s.2 = page.clone(); }
        if let Some(n) = p["namespace"].as_str() { s.1 = n.trim().to_string(); s.3 = if s.0.is_empty() { self.last_ctx.lock().unwrap().clone() } else { s.0.clone() }; s.2 = page; }
        // the namespace picker opening: a fresh list at most every 30s, never while backing off
        let ns_fresh = p["nsRefresh"] == true && !self.backing_off() && now_ms() - self.ns_asked.load(Ordering::Relaxed) >= 30_000;
        if ns_fresh { self.ns_asked.store(now_ms(), Ordering::Relaxed); }
        if ns_fresh || p["refresh"] == true { let c = self.last_ctx.lock().unwrap().clone(); self.ns.lock().unwrap().remove(&c); }
        // a renewal alone waits for the loop's own tick
        if was != self.live() || before != *s || p["refresh"] == true || ns_fresh { self.wake.store(true, Ordering::Relaxed); }
        Ok(json!({}))
    }
}

pub fn live_at(lease: i64, now: i64) -> bool { lease > 0 && now - lease < LEASE_MS }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pods_and_deployments_are_trimmed() {
        let v: Value = serde_json::from_str(r#"{"kind":"List","items":[
          {"kind":"Pod","metadata":{"name":"web-1","creationTimestamp":"2026-01-01T00:00:00Z","ownerReferences":[{"kind":"ReplicaSet","name":"web-5d"}]},
           "spec":{"nodeName":"n1","containers":[{},{}]},
           "status":{"phase":"Running","containerStatuses":[{"ready":true,"restartCount":2,"state":{"running":{}}},{"ready":false,"restartCount":1,"state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}},
          {"kind":"Pod","metadata":{"name":"job-1","deletionTimestamp":"x"},"spec":{"containers":[{}]},"status":{"phase":"Running"}},
          {"kind":"Deployment","metadata":{"name":"web","creationTimestamp":"2026-01-01T00:00:00Z"},"spec":{"replicas":3},"status":{"readyReplicas":2,"updatedReplicas":3,"availableReplicas":2}}]}"#).unwrap();
        let items = v["items"].as_array().unwrap();
        let t = json!({ "pods": items.iter().filter(|i| i["kind"] == "Pod").map(pod).collect::<Vec<_>>(), "deployments": [deployment(&items[2])] });
        assert_eq!(t["pods"][0], json!({ "name": "web-1", "phase": "CrashLoopBackOff", "ready": "1/2", "restarts": 3, "node": "n1", "age": "2026-01-01T00:00:00Z", "owner": "ReplicaSet/web-5d" }));
        assert_eq!((t["pods"][1]["phase"].clone(), t["pods"][1]["ready"].clone(), t["pods"][1]["owner"].clone()), (json!("Terminating"), json!("0/1"), Value::Null));
        assert_eq!(t["deployments"][0], json!({ "name": "web", "ready": 2, "desired": 3, "updated": 3, "available": 2, "age": "2026-01-01T00:00:00Z" }));
        let p = |s: &str| pod(&serde_json::from_str(s).unwrap())["phase"].clone();
        assert_eq!(p(r#"{"status":{"phase":"Pending","initContainerStatuses":[{"restartCount":4,"state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}}"#), "Init:CrashLoopBackOff");
        assert_eq!(p(r#"{"status":{"phase":"Pending","initContainerStatuses":[{"state":{"terminated":{"exitCode":0}}},{"state":{"running":{}}}]}}"#), "Init:1/2");
        assert_eq!(p(r#"{"status":{"phase":"Running","containerStatuses":[{"state":{"terminated":{"reason":"OOMKilled","exitCode":137}}}]}}"#), "OOMKilled");
        assert_eq!(p(r#"{"spec":{"initContainers":[{"name":"proxy","restartPolicy":"Always"}]},"status":{"phase":"Running","initContainerStatuses":[{"name":"proxy","state":{"running":{}}}],"containerStatuses":[{"state":{"running":{}}}]}}"#), "Running");
        assert_eq!(pod(&json!({ "status": { "initContainerStatuses": [{ "restartCount": 4, "state": { "terminated": { "exitCode": 0 } } }], "containerStatuses": [{ "restartCount": 1 }] } }))["restarts"], 5);
    }

    #[test]
    fn a_lease_expires_after_15s_and_a_timeout_says_so() {
        assert!(live_at(1_000, 1_000 + LEASE_MS - 1));
        assert!(!live_at(1_000, 1_000 + LEASE_MS));
        assert!(!live_at(0, 5));
        let k = K8s::default();
        k.leases.lock().unwrap().extend([("closed".to_string(), now_ms() - LEASE_MS), ("open".to_string(), now_ms())]);
        assert!(k.live());
        k.leases.lock().unwrap().remove("open");
        assert!(!k.live(), "a tab that stopped renewing ends the watch");
        let e = |code, stderr: &str| err(&crate::util::Out { code, stderr: stderr.into(), ..Default::default() });
        assert_eq!(e(-1, ""), "kubectl timed out");
        assert_eq!(e(1, "Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout"), "Can't reach the cluster API. Check your VPN or network.");
        assert_eq!(e(-1, "context deadline exceeded"), "Can't reach the cluster API. Check your VPN or network.");
        assert_eq!(e(1, "error: You must be logged in to the server (Unauthorized)"), "Couldn't sign in: error: You must be logged in to the server (Unauthorized)");
        assert_eq!(e(1, "getting credentials: exec: executable aws failed with exit code 255\nE0101 12:00:00.000  1 memcache.go:265] noise"), "Couldn't sign in to the cluster (auth plugin failed): getting credentials: exec: executable aws failed with exit code 255");
        assert_eq!(e(1, "Unable to connect to the server: getting credentials: exec: executable kubelogin not found"), "Couldn't sign in to the cluster (auth plugin failed): Unable to connect to the server: getting credentials: exec: executable kubelogin not found");
        assert_eq!(classify(&crate::util::Out { code: 1, stderr: "Unable to connect to the server: dial tcp: i/o timeout".into(), ..Default::default() }), Some(Fail::Unreachable), "network errors back off too");
        assert_eq!(e(1, "error: You must be logged in to the server (the server has asked for the client to provide credentials)"), "Couldn't sign in: error: You must be logged in to the server (the server has asked for the client to provide credentials)");
        assert_eq!(e(1, "Unable to connect to the server: tls: failed to verify certificate: x509: certificate signed by unknown authority"), "Can't reach the cluster API: certificate signed by unknown authority");
        assert_eq!(e(1, "Unable to connect to the server: dial tcp: lookup api.example.com: no such host"), "Can't reach the cluster API: no such host");
        assert_eq!(e(1, "dial tcp 10.0.0.1:443: connect: connection refused"), "Can't reach the cluster API. Check your VPN or network.");
        assert_eq!(err(&crate::util::Out { code: -1, stderr: "No such file".into(), ..Default::default() }), "No such file");
    }

    #[test]
    fn lists_are_capped_at_500() {
        let items: Vec<Value> = (0..CAP + 1).map(|i| json!({ "kind": "Pod", "metadata": { "name": format!("p{i}") } })).collect();
        let (rows, t) = trim(&json!({ "items": items }), pod);
        assert_eq!((rows.len(), t), (CAP, true));
        assert!(!trim(&json!({ "items": [] }), pod).1);
    }

    #[test]
    fn contexts_come_with_their_namespace() {
        let v = json!({ "current-context": "b", "contexts": [{ "name": "a", "context": { "cluster": "a" } }, { "name": "b", "context": { "namespace": "web" } }] });
        let (list, cur) = contexts(&v);
        assert_eq!(cur, "b");
        assert_eq!(json!(list), json!([{ "name": "a", "namespace": "default" }, { "name": "b", "namespace": "web" }]));
    }
}
