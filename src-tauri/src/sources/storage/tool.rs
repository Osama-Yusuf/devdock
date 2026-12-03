//! A clean owns the whole tool process group, including children started by a CLI shim.
use crate::util::{ApiErr, ApiResult, search_path};
use futures_util::FutureExt;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{Notify, watch};
use tokio::time::Instant;

pub(super) const OVERALL_LIMIT: Duration = Duration::from_secs(600);
const TERM_GRACE: Duration = Duration::from_secs(5);
const UV_BUSY: &str = "The uv cache is in use. Close the other uv process and retry.";

enum Registration {
    Running(Arc<Notify>),
    // A Stop may beat its run request, or arrive after it finished.
    Cancelled(Instant),
}

#[derive(Default)]
pub(super) struct Tools {
    steps: Mutex<HashMap<String, Registration>>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Outcome {
    Completed,
    Stopped,
    NeverStarted,
    TimedOut(String),
}

impl Tools {
    pub(super) fn stop(&self, step: &str) -> bool {
        if step.is_empty() {
            return false;
        }
        let mut steps = self.steps.lock().unwrap();
        steps.retain(|_, entry| !matches!(entry, Registration::Cancelled(at) if at.elapsed() >= OVERALL_LIMIT));
        if let Some(Registration::Running(stop)) = steps.get(step) {
            stop.notify_one();
            true
        } else {
            steps.insert(step.into(), Registration::Cancelled(Instant::now()));
            false
        }
    }

    pub(super) async fn run(
        &self,
        bin: &str,
        argv: &[String],
        step: &str,
        limit: Duration,
    ) -> ApiResult<Outcome> {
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
        let stop = Arc::new(Notify::new());
        // Check, spawn, and publish the running step under one lock. Stop sees either side.
        let mut child = {
            let mut steps = self.steps.lock().unwrap();
            match steps.get(step) {
                Some(Registration::Cancelled(_)) => return Ok(Outcome::NeverStarted),
                Some(Registration::Running(_)) => {
                    return Err(ApiErr::bad("This clean step is already running"));
                }
                None => {}
            }
            let child = cmd.spawn().map_err(io_error)?;
            if !step.is_empty() {
                steps.insert(step.into(), Registration::Running(stop.clone()));
            }
            child
        };
        let mut guard = Step {
            tools: self,
            step,
            group: child.id().map(|id| id as i32),
        };
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (busy, mut lock_wait) = watch::channel(false);
        let drain =
            async { tokio::try_join!(tail(stdout, name, &busy), tail(stderr, name, &busy)) }.fuse();
        tokio::pin!(drain);
        let output = async {
            let (out, err) = (&mut drain).await?;
            Ok::<_, ApiErr>((child.wait().await.map_err(io_error)?, out, err))
        };
        let outcome = tokio::select! {
            biased;
            _ = lock_wait.changed() => Err(ApiErr::bad(UV_BUSY)),
            result = output => match result {
                Ok((status, out, err)) => {
                    guard.group = None; // the leader has been reaped
                    if status.success() { return Ok(Outcome::Completed); }
                    // A short-lived uv can print its lock diagnostic and exit in one poll.
                    if *lock_wait.borrow() { return Err(ApiErr::bad(UV_BUSY)); }
                    let diagnostics: Vec<_> = [err.trim(), out.trim()].into_iter().filter(|s| !s.is_empty()).collect();
                    let mut reason = format!("{name} ({status})");
                    if !diagnostics.is_empty() { reason.push_str(&format!(": {}", diagnostics.join("\n"))); }
                    return Err(ApiErr::new(500, reason));
                }
                Err(e) => Err(e),
            },
            _ = stop.notified() => Ok(Outcome::Stopped),
            _ = tokio::time::sleep(limit) => {
                let seconds = limit.as_secs();
                let unit = if seconds == 1 { "second" } else { "seconds" };
                Ok(Outcome::TimedOut(format!("{name} timed out after {seconds} {unit}")))
            }
        };

        // Keep draining during graceful shutdown: a TERM handler may itself write output.
        let shutdown = guard.terminate();
        tokio::pin!(shutdown);
        tokio::select! { _ = &mut shutdown => {}, _ = &mut drain => shutdown.await }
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
    async fn terminate(&mut self) {
        let Some(group) = self.group else { return };
        unsafe {
            libc::kill(-group, libc::SIGTERM);
        }
        let finished = async {
            while !group_finished(group) {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        };
        if tokio::time::timeout(TERM_GRACE, finished).await.is_err() {
            self.kill_group();
        } else {
            self.group = None;
        }
    }

    fn kill_group(&mut self) {
        if let Some(group) = self.group.take() {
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
            self.tools.steps.lock().unwrap().remove(self.step);
        }
    }
}

// Observe the leader's exit without reaping it: its group ID stays reserved until
// even descendants that closed both pipes have exited or exhausted their grace.
fn group_finished(group: i32) -> bool {
    use libproc::processes::{ProcFilter, pids_by_type};
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let exited = unsafe {
        libc::waitid(
            libc::P_PID,
            group as _,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) == 0
            && info.si_pid() == group
    };
    exited
        && pids_by_type(ProcFilter::ByProgramGroup {
            pgrpid: group as u32,
        })
        .is_ok_and(|members| members.iter().all(|&pid| pid == group as u32))
}

fn uv_lock(bytes: &[u8]) -> bool {
    [
        b"waiting for other uv processes to finish".as_slice(),
        b"waiting for another uv process",
        b"is another uv process running?",
    ]
    .iter()
    .any(|needle| {
        bytes
            .windows(needle.len())
            .any(|s| s.eq_ignore_ascii_case(needle))
    })
}

// Some prunes list every removed package. Drain both pipes but keep only diagnostics at the end.
async fn tail(
    mut pipe: impl AsyncRead + Unpin,
    name: &str,
    busy: &watch::Sender<bool>,
) -> ApiResult<String> {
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
        if name == "uv" && uv_lock(&kept) {
            busy.send_replace(true);
        }
        kept.drain(..kept.len().saturating_sub(LIMIT));
    }
}
