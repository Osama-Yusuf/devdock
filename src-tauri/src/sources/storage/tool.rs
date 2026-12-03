//! A clean owns the whole tool process group, including children started by a CLI shim.
use crate::util::{ApiErr, ApiResult, search_path};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::Notify;

#[derive(Default)]
pub(super) struct Tools {
    active: Mutex<HashMap<String, Arc<Notify>>>,
}

impl Tools {
    pub(super) fn stop(&self, step: &str) -> bool {
        if let Some(stop) = self.active.lock().unwrap().get(step) {
            stop.notify_one();
            true
        } else {
            false
        }
    }

    /// Returns false if Stop interrupted the command.
    pub(super) async fn run(
        &self,
        bin: &str,
        argv: &[String],
        step: &str,
        limit: Duration,
    ) -> ApiResult<bool> {
        let stop = Arc::new(Notify::new());
        if !step.is_empty() {
            let mut active = self.active.lock().unwrap();
            if active.contains_key(step) {
                return Err(ApiErr::bad("This clean step is already running"));
            }
            active.insert(step.to_owned(), stop.clone());
        }
        let mut child; // dropped after the group guard if the request disconnects
        let mut guard = Step {
            tools: self,
            step,
            group: None,
        };
        let name = &argv[0];
        let mut cmd = tokio::process::Command::new(bin);
        cmd.args(&argv[1..])
            .env("PATH", search_path())
            .env("CI", "1")
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true);
        if name == "uv" {
            cmd.env("UV_LOCK_TIMEOUT", "0");
        }
        let io_error = |e| ApiErr::new(500, format!("{name}: {e}"));
        child = cmd.spawn().map_err(io_error)?;
        guard.group = child.id().map(|id| id as i32);
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let output = async {
            // Keep the leader waitable while descendants still own a pipe. Its PID
            // cannot be reused as another process group before cancellation.
            let (out, err) = tokio::try_join!(tail(stdout, name), tail(stderr, name))?;
            Ok::<_, ApiErr>((child.wait().await.map_err(io_error)?, out, err))
        };
        let outcome = tokio::select! {
            biased;
            _ = stop.notified() => Ok(false),
            _ = tokio::time::sleep(limit) => Err(ApiErr::new(500, format!("{name} timed out after {} seconds", limit.as_secs()))),
            result = output => match result {
                Ok((status, out, err)) => {
                    guard.group = None; // the leader has been reaped
                    if status.success() { return Ok(true); }
                    let diagnostics: Vec<_> = [err.trim(), out.trim()].into_iter().filter(|s| !s.is_empty()).collect();
                    let mut reason = format!("{name} ({status})");
                    if !diagnostics.is_empty() { reason.push_str(&format!(": {}", diagnostics.join("\n"))); }
                    return Err(ApiErr::new(500, reason));
                }
                Err(e) => Err(e),
            }
        };
        guard.kill_group();
        child.wait().await.map_err(io_error)?;
        outcome
    }
}

struct Step<'a> {
    tools: &'a Tools,
    step: &'a str,
    group: Option<i32>,
}
impl Step<'_> {
    fn kill_group(&mut self) {
        if let Some(group) = self.group.take() {
            // The spawned child is its process-group leader. A negative pid addresses that group.
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
        }
    }
}
impl Drop for Step<'_> {
    fn drop(&mut self) {
        self.kill_group();
        if !self.step.is_empty() {
            self.tools.active.lock().unwrap().remove(self.step);
        }
    }
}

// Some prunes list every removed package. Drain both pipes but keep only diagnostics at the end.
async fn tail(mut pipe: impl AsyncRead + Unpin, name: &str) -> ApiResult<String> {
    const LIMIT: usize = 2048;
    let mut kept = Vec::with_capacity(LIMIT);
    let mut chunk = [0; LIMIT];
    loop {
        let n = pipe
            .read(&mut chunk)
            .await
            .map_err(|e| ApiErr::new(500, format!("{name}: {e}")))?;
        if n == 0 {
            return Ok(String::from_utf8_lossy(&kept).into_owned());
        }
        kept.extend_from_slice(&chunk[..n]);
        if name == "uv"
            && kept
                .windows(b"another uv process".len())
                .any(|s| s.eq_ignore_ascii_case(b"another uv process"))
        {
            return Err(ApiErr::bad(
                "The uv cache is in use. Close the other uv process and retry.",
            ));
        }
        kept.drain(..kept.len().saturating_sub(LIMIT));
    }
}
