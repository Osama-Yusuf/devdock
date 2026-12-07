//! Kubernetes mode of the Containers tab: pods and deployments of one context and namespace, via kubectl.
//! Read-only, and the kubeconfig is never written: the chosen context and namespace live here and go
//! out as --context / -n. Nothing runs unless the page says it's watching (see Sources::run).
use crate::state::Ctx;
use crate::util::{find_bin, home, run, ApiResult};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

const T: Duration = Duration::from_secs(8);
pub const CAP: usize = 500;

#[derive(Default)]
struct Cfg { mtimes: Vec<Option<SystemTime>>, contexts: Vec<Value>, current: String }

#[derive(Default)]
pub struct K8s {
    watching: AtomicBool,
    /// chosen (context, namespace); empty means the kubeconfig's default
    sel: Mutex<(String, String)>,
    cfg: Mutex<Cfg>,
    /// context -> its namespaces, or the error listing them gave
    ns: Mutex<HashMap<String, Result<Vec<String>, String>>>,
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
    let st = p["status"]["containerStatuses"].as_array().cloned().unwrap_or_default();
    let total = p["spec"]["containers"].as_array().map_or(st.len(), |a| a.len());
    let ready = st.iter().filter(|c| c["ready"] == true).count();
    // CrashLoopBackOff and friends say more than "Running"
    let phase = if !p["metadata"]["deletionTimestamp"].is_null() { "Terminating" } else {
        st.iter().find_map(|c| c["state"]["waiting"]["reason"].as_str()).or_else(|| p["status"]["phase"].as_str()).unwrap_or("Unknown")
    };
    let owner = p["metadata"]["ownerReferences"].get(0).map(|o| format!("{}/{}", o["kind"].as_str().unwrap_or(""), o["name"].as_str().unwrap_or("")));
    json!({
        "name": p["metadata"]["name"], "phase": phase, "ready": format!("{ready}/{total}"),
        "restarts": st.iter().filter_map(|c| c["restartCount"].as_u64()).sum::<u64>(),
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

/// A `get pods,deployments -o json` List, trimmed and capped
pub fn trim(v: &Value) -> Value {
    let items = v["items"].as_array().cloned().unwrap_or_default();
    let of = |kind: &str, f: fn(&Value) -> Value| items.iter().filter(|i| i["kind"] == kind).map(f).collect::<Vec<_>>();
    let (mut pods, mut deps) = (of("Pod", pod), of("Deployment", deployment));
    let truncated = pods.len() > CAP || deps.len() > CAP;
    pods.truncate(CAP);
    deps.truncate(CAP);
    json!({ "pods": pods, "deployments": deps, "truncated": truncated })
}

fn err(o: &crate::util::Out) -> String {
    let e = o.stderr.trim();
    if e.is_empty() { format!("kubectl exited with {}", o.code) } else { e.lines().last().unwrap_or(e).to_string() }
}

impl K8s {
    /// The page is looking at Kubernetes mode: only then does the loop poll
    pub fn live(&self) -> bool { self.watching.load(Ordering::Relaxed) }

    async fn config(&self, kc: &str) -> (Vec<Value>, String) {
        let mtimes: Vec<_> = kubeconfigs().iter().map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok()).collect();
        {
            let c = self.cfg.lock().unwrap();
            if c.mtimes == mtimes && !c.contexts.is_empty() { return (c.contexts.clone(), c.current.clone()); }
        }
        let o = run(kc, &["config", "view", "-o", "json"], T).await;
        let (list, cur) = contexts(&serde_json::from_str(&o.stdout).unwrap_or(Value::Null));
        *self.cfg.lock().unwrap() = Cfg { mtimes, contexts: list.clone(), current: cur.clone() };
        self.ns.lock().unwrap().clear(); // a changed kubeconfig may mean other clusters
        (list, cur)
    }

    async fn namespaces(&self, kc: &str, ctx: &str) -> Result<Vec<String>, String> {
        if let Some(r) = self.ns.lock().unwrap().get(ctx) { return r.clone(); }
        let o = run(kc, &["--context", ctx, "get", "namespaces", "-o", "json", "--request-timeout=5s"], T).await;
        let r = if o.code == 0 {
            let v: Value = serde_json::from_str(&o.stdout).unwrap_or(Value::Null);
            Ok(v["items"].as_array().map(|a| a.iter().filter_map(|n| n["metadata"]["name"].as_str().map(String::from)).collect()).unwrap_or_default())
        } else { Err(err(&o)) };
        self.ns.lock().unwrap().insert(ctx.to_string(), r.clone());
        r
    }

    pub async fn scan(&self, c: &Ctx) -> ApiResult<Value> {
        let watching = self.live();
        if c.demo { let mut d = crate::demo::get("k8s"); d["watching"] = json!(watching); return Ok(d); }
        let Some(kc) = find_bin("kubectl") else { return Ok(json!({ "kubectl": false })) };
        if !watching { return Ok(json!({ "kubectl": true, "watching": false })); }
        let (list, cur) = self.config(&kc).await;
        if list.is_empty() { return Ok(json!({ "kubectl": true, "watching": true, "contexts": [], "error": "No contexts in your kubeconfig" })); }
        let (want_ctx, want_ns) = self.sel.lock().unwrap().clone();
        let ctx = [want_ctx.as_str(), cur.as_str()].into_iter().find(|n| list.iter().any(|x| x["name"] == *n)).unwrap_or_else(|| list[0]["name"].as_str().unwrap_or("")).to_string();
        let ns = if want_ns.is_empty() { list.iter().find(|x| x["name"] == ctx).and_then(|x| x["namespace"].as_str()).unwrap_or("default").to_string() } else { want_ns };
        let args = ["--context", &ctx, "-n", &ns, "get", "pods,deployments", "-o", "json", "--request-timeout=5s"];
        let (nss, o) = tokio::join!(self.namespaces(&kc, &ctx), run(&kc, &args, T));
        let mut out = if o.code == 0 { trim(&serde_json::from_str(&o.stdout).unwrap_or(Value::Null)) } else { json!({ "pods": [], "deployments": [], "truncated": false, "error": err(&o) }) };
        out["kubectl"] = json!(true);
        out["watching"] = json!(true);
        out["contexts"] = json!(list);
        out["context"] = json!(ctx);
        out["namespace"] = json!(ns);
        match nss { Ok(n) => out["namespaces"] = json!(n), Err(e) => { out["namespaces"] = Value::Null; out["nsError"] = json!(e); } }
        Ok(out)
    }

    /// watch {on, context?, namespace?}: the page says whether it's looking, and at what
    pub async fn action(&self, _c: &Ctx, name: &str, p: &Value) -> ApiResult<Value> {
        if name != "watch" { return Err(super::unknown()); }
        self.watching.store(p["on"] == true, Ordering::Relaxed);
        let mut s = self.sel.lock().unwrap();
        if let Some(c) = p["context"].as_str() { if c != s.0 { s.1.clear(); } s.0 = c.to_string(); }
        if let Some(n) = p["namespace"].as_str() { s.1 = n.trim().to_string(); }
        Ok(json!({}))
    }
}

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
        let t = trim(&v);
        assert_eq!(t["pods"][0], json!({ "name": "web-1", "phase": "CrashLoopBackOff", "ready": "1/2", "restarts": 3, "node": "n1", "age": "2026-01-01T00:00:00Z", "owner": "ReplicaSet/web-5d" }));
        assert_eq!((t["pods"][1]["phase"].clone(), t["pods"][1]["ready"].clone(), t["pods"][1]["owner"].clone()), (json!("Terminating"), json!("0/1"), Value::Null));
        assert_eq!(t["deployments"][0], json!({ "name": "web", "ready": 2, "desired": 3, "updated": 3, "available": 2, "age": "2026-01-01T00:00:00Z" }));
        assert_eq!(t["truncated"], false);
    }

    #[test]
    fn lists_are_capped_at_500() {
        let items: Vec<Value> = (0..CAP + 1).map(|i| json!({ "kind": "Pod", "metadata": { "name": format!("p{i}") } })).collect();
        let t = trim(&json!({ "items": items }));
        assert_eq!((t["pods"].as_array().unwrap().len(), t["truncated"].clone()), (CAP, json!(true)));
    }

    #[test]
    fn contexts_come_with_their_namespace() {
        let v = json!({ "current-context": "b", "contexts": [{ "name": "a", "context": { "cluster": "a" } }, { "name": "b", "context": { "namespace": "web" } }] });
        let (list, cur) = contexts(&v);
        assert_eq!(cur, "b");
        assert_eq!(json!(list), json!([{ "name": "a", "namespace": "default" }, { "name": "b", "namespace": "web" }]));
    }
}
