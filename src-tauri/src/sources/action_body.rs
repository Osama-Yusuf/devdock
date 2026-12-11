//! Request schemas shared by HTTP and in-process source actions.
use crate::util::{ApiErr, ApiResult};
use serde::Deserialize;
use serde_json::Value;
use serde_with::{serde_as, DefaultOnNull, VecSkipError};

pub(super) fn decode<'a, T: Deserialize<'a>>(body: &'a Value) -> ApiResult<T> {
    T::deserialize(body).map_err(|e| ApiErr::bad(format!("Invalid action body: {e}")))
}

#[derive(Deserialize)]
pub(super) struct ProcessSelection {
    #[serde(default)]
    pid: Value,
    pub started: Option<i64>,
    pub force: Option<bool>,
}

impl ProcessSelection {
    pub fn pid(&self) -> ApiResult<i32> {
        crate::util::pid_of(&self.pid).ok_or_else(|| ApiErr::bad("Invalid PID"))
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

#[cfg(test)]
#[test]
fn pid_errors_are_consistent_for_all_json_shapes() {
    use serde_json::json;
    for pid in [Value::Null, json!(true), json!([]), json!({}), json!(1.5),
                json!(2147483648_i64), json!(-1), json!("+1"), json!("")] {
        let selection: ProcessSelection = decode(&json!({"pid":pid})).unwrap();
        let err = selection.pid().unwrap_err();
        assert_eq!((err.status, err.msg.as_str()), (400, "Invalid PID"));
    }
    for pid in [json!(123), json!("123")] {
        assert_eq!(decode::<ProcessSelection>(&json!({"pid":pid})).unwrap().pid().unwrap(), 123);
    }
}
