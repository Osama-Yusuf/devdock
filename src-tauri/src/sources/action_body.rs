//! Request schemas shared by HTTP and in-process source actions.
use crate::util::{ApiErr, ApiResult};
use serde::Deserialize;
use serde_json::Value;
use serde_with::{serde_as, DefaultOnNull, VecSkipError};

pub(super) fn decode<'a, T: Deserialize<'a>>(body: &'a Value) -> ApiResult<T> {
    T::deserialize(body).map_err(|e| ApiErr::bad(format!("Invalid action body: {e}")))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ProcessId {
    Number(i32),
    Text(String),
}

#[derive(Deserialize)]
pub(super) struct ProcessSelection {
    pid: Option<ProcessId>,
    pub started: Option<i64>,
    pub force: Option<bool>,
}

impl ProcessSelection {
    pub fn pid(&self) -> ApiResult<i32> {
        match self.pid.as_ref() {
            Some(ProcessId::Number(n)) => Some(*n),
            Some(ProcessId::Text(s)) if s.bytes().all(|b| b.is_ascii_digit()) => s.parse().ok(),
            _ => None,
        }.filter(|n| *n > 0).ok_or_else(|| ApiErr::bad("Invalid PID"))
    }
}

#[serde_as]
#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct CleanStep {
    #[serde_as(as = "DefaultOnNull")]
    pub id: String,
    #[serde_as(as = "DefaultOnNull")]
    pub step: String,
}

#[serde_as]
#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct TrashSelection {
    #[serde_as(as = "DefaultOnNull")]
    pub path: String,
    #[serde_as(as = "DefaultOnNull")]
    pub volume: String,
}

#[serde_as]
#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct DuplicateSelection {
    // Older clients can send mixed arrays. Only paths participate in cleanup.
    #[serde_as(as = "DefaultOnNull<VecSkipError<_>>")]
    pub paths: Vec<String>,
}

#[serde_as]
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct UninstallSelection {
    #[serde_as(as = "DefaultOnNull")]
    pub id: String,
    #[serde_as(as = "DefaultOnNull")]
    pub keep_app: bool,
    #[serde_as(as = "DefaultOnNull<VecSkipError<_>>")]
    pub picks: Vec<String>,
}

#[derive(Deserialize)]
pub(super) struct ThinningRequest {
    pub confirmed: Option<bool>,
    pub bytes: Option<u64>,
}
