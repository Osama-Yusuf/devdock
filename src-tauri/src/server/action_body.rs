//! HTTP request schemas for process signaling and storage cleanup.
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum ProcessId {
    Number(i32),
    Text(String),
}

#[derive(Deserialize, Serialize)]
struct ProcessSelection {
    #[serde(default, deserialize_with = "optional")]
    pid: Option<ProcessId>,
    #[serde(default, deserialize_with = "optional")]
    started: Option<i64>,
    #[serde(default, deserialize_with = "optional")]
    force: Option<bool>,
}

#[derive(Deserialize, Serialize)]
struct CleanStep {
    #[serde(default, deserialize_with = "optional")]
    id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    step: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct TrashSelection {
    #[serde(default, deserialize_with = "optional")]
    path: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    volume: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct DuplicateSelection {
    #[serde(default, deserialize_with = "strings")]
    paths: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UninstallSelection {
    #[serde(default, deserialize_with = "optional")]
    id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    keep_app: Option<bool>,
    #[serde(default, deserialize_with = "strings")]
    picks: Vec<String>,
}

#[derive(Deserialize, Serialize)]
struct ThinningRequest {
    #[serde(default, deserialize_with = "optional")]
    confirmed: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    bytes: Option<u64>,
}

// A missing or wrongly typed scalar reads as absent in the source handlers.
fn optional<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Field<T> {
        Typed(T),
        Other(serde::de::IgnoredAny),
    }
    Ok(match Field::deserialize(d)? {
        Field::Typed(value) => Some(value),
        Field::Other(_) => None,
    })
}

// Cleanup accepts a mixed array and takes only its string entries.
fn strings<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let value = Value::deserialize(d)?;
    Ok(match value {
        Value::Array(entries) => entries
            .into_iter()
            .filter_map(|entry| match entry {
                Value::String(path) => Some(path),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    })
}

// The shared source dispatcher also serves in-process callers and takes JSON.
fn params<T: for<'de> Deserialize<'de> + Serialize>(object: &Value) -> Value {
    let request = T::deserialize(object).expect("normalized action body is an object");
    serde_json::json!(request)
}

pub(super) fn decode(source: &str, action: &str, bytes: &axum::body::Bytes) -> Value {
    let object = super::body(bytes);
    match (source, action) {
        ("home", "kill") | ("apps", "kill" | "forceQuit" | "quit" | "restart") => {
            params::<ProcessSelection>(&object)
        }
        ("storage", "run" | "stopClean") => params::<CleanStep>(&object),
        ("storage", "trash" | "trashCheck") => params::<TrashSelection>(&object),
        ("storage", "dupesTrash") => params::<DuplicateSelection>(&object),
        ("storage", "uninstall") => params::<UninstallSelection>(&object),
        ("storage", "thinSnapshots") => params::<ThinningRequest>(&object),
        _ => object,
    }
}
