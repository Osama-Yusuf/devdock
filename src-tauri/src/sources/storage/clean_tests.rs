use super::*;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use tokio::time::{sleep, timeout};

// home() and the application context are process-wide. Give each case a fresh
// process with only fixture binaries on PATH, without changing other tests' env.
fn in_fixture(test: &str) -> Option<&'static Ctx> {
    if std::env::var("DEVDOCK_CLEAN_TEST").as_deref() == Ok(test) {
        let root = PathBuf::from(std::env::var_os("DEVDOCK_STORAGE_ROOT").unwrap());
        assert_eq!(home(), root.join("home"));
        return Some(crate::state::init(
            root.clone(),
            root.join("data"),
            root.join("data/settings.json"),
            false,
        ));
    }
    let fixture = std::env::temp_dir().join(format!(
        "devdock-clean-{test}-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let root = fixture.join("root");
    for dir in ["home", "bin", "data", "tmp"] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    fs::create_dir(fixture.join("outside")).unwrap();
    fs::write(fixture.join("outside/keep"), "untouched").unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("sources::storage::clean_tests::{test}"),
            "--nocapture",
        ])
        .env_clear()
        .env("HOME", root.join("home"))
        .env("PATH", root.join("bin"))
        .env("TMPDIR", root.join("tmp"))
        .env("DEVDOCK_STORAGE_ROOT", &root)
        .env("DEVDOCK_CLEAN_TEST", test)
        .current_dir(&root)
        .output()
        .unwrap();
    assert_eq!(
        fs::read(fixture.join("outside/keep")).unwrap(),
        b"untouched"
    );
    fs::remove_dir_all(fixture).unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    None
}

fn tool(c: &Ctx, name: &str, script: &str) -> PathBuf {
    let root = home().parent().unwrap().to_owned();
    let bin = root.join("bin").join(name);
    fs::write(&bin, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    // find_bin also searches GUI install locations. Never run anything from one of them.
    assert_eq!(
        find_bin(name).as_deref().map(Path::new),
        Some(bin.as_path())
    );
    c.sources.storage.st.lock().unwrap().items.push(Item {
        id: name.into(),
        group: "caches",
        title: name.into(),
        path: None,
        size: 1234,
        how: How::Command(vec![name.into()]),
        after: String::new(),
        pick: true,
        age: None,
        blocked: None,
    });
    bin
}

fn entries(c: &Ctx) -> Vec<Value> {
    fs::read_to_string(c.data.join(LOG))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[tokio::test]
async fn stop_reaps_hanging_tool_and_its_child() {
    let Some(c) = in_fixture("stop_reaps_hanging_tool_and_its_child") else {
        return;
    };
    let storage = &c.sources.storage;
    tool(
        c,
        "fixture-hang",
        r#"
        /bin/sleep 86400 &
        echo "$$ $!" > "$HOME/processes"
        wait
    "#,
    );
    let task = tokio::spawn(async move {
        storage
            .action(c, "run", &json!({"id":"fixture-hang","step":"mine"}))
            .await
    });
    let pids: Vec<i32> = timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(text) = fs::read_to_string(home().join("processes")) {
                let pids: Vec<_> = text
                    .split_whitespace()
                    .map(|s| s.parse().unwrap())
                    .collect();
                if pids.len() == 2 {
                    break pids;
                }
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        storage
            .action(c, "stopClean", &json!({"step":"other"}))
            .await
            .unwrap()["active"],
        false
    );
    timeout(Duration::from_secs(2), async {
        assert_eq!(
            storage
                .action(c, "stopClean", &json!({"step":"mine"}))
                .await
                .unwrap()["active"],
            true
        );
        assert_eq!(task.await.unwrap().unwrap()["stopped"], true);
        for pid in pids {
            while unsafe { libc::kill(pid, 0) } == 0 {
                sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }
    })
    .await
    .unwrap();
    assert_eq!(entries(c)[0]["status"], "stopped");
    assert!(freed_log(c, 0)["log"].as_array().unwrap().is_empty());
    assert!(
        storage
            .st
            .lock()
            .unwrap()
            .items
            .iter()
            .any(|i| i.id == "fixture-hang")
    );
    assert!(!storage.tools.stop("mine"));
    assert!(!storage.prog.stop.load(Ordering::Relaxed));
}

#[tokio::test]
async fn failed_step_reports_reason_and_next_step_succeeds() {
    let Some(c) = in_fixture("failed_step_reports_reason_and_next_step_succeeds") else {
        return;
    };
    let storage = &c.sources.storage;
    tool(
        c,
        "fixture-prune",
        "echo 'store permission denied' >&2; exit 1",
    );
    tool(
        c,
        "fixture-next",
        r#"test "$CI" = 1 && ! read -r line && echo done > "$HOME/next""#,
    );
    let run = |id| async move {
        storage
            .action(c, "run", &json!({"id":id,"step":"mine"}))
            .await
    };
    let error = run("fixture-prune").await.unwrap_err().msg;
    assert!(
        error.contains("exit status: 1") && error.contains("store permission denied"),
        "{error}"
    );
    let success = run("fixture-next").await.unwrap();
    assert_eq!(fs::read_to_string(home().join("next")).unwrap(), "done\n");
    let log = entries(c);
    assert_eq!(log.len(), 2);
    assert_eq!(log[0]["status"], "failed");
    assert_eq!(log[0]["error"], error);
    assert_eq!(log[1]["do"], "fixture-next");
    assert_eq!(
        freed_log(c, 0)["log"],
        json!([[log[1]["t"], success["freed"]]])
    );
    let missing = tool(c, "fixture-removed", "exit 0");
    fs::remove_file(missing).unwrap();
    let error = run("fixture-removed").await.unwrap_err().msg;
    assert!(error.contains("fixture-removed") && error.contains("PATH"));
    assert_eq!(entries(c).last().unwrap()["error"], error);

    let outside = home().parent().unwrap().parent().unwrap().join("outside");
    let mut item = storage.st.lock().unwrap().items[0].clone();
    item.id = "outside".into();
    item.how = How::Delete;
    item.path = Some(outside.to_string_lossy().into_owned());
    storage.st.lock().unwrap().items.push(item);
    assert!(run("outside").await.is_err());
    assert_eq!(fs::read(outside.join("keep")).unwrap(), b"untouched");
}

#[tokio::test]
async fn uv_lock_and_tool_timeout_end_the_step() {
    let Some(c) = in_fixture("uv_lock_and_tool_timeout_end_the_step") else {
        return;
    };
    let tools = &c.sources.storage.tools;
    let bin = tool(
        c,
        "fixture-uv",
        r#"
        test "$UV_LOCK_TIMEOUT" = 0
        printf 'Waiting for another ' >&2
        printf 'uv process' >&2
        exec /bin/sleep 86400
    "#,
    );
    let result = timeout(
        Duration::from_secs(2),
        tools.run(
            bin.to_str().unwrap(),
            &["uv".into()],
            "busy",
            Duration::from_secs(120),
        ),
    )
    .await
    .unwrap();
    assert!(
        result
            .unwrap_err()
            .msg
            .contains("Close the other uv process")
    );
    let bin = tool(c, "fixture-timeout", "exec /bin/sleep 86400");
    let error = tools
        .run(
            bin.to_str().unwrap(),
            &["fixture-timeout".into()],
            "slow",
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
    assert!(error.msg.contains("timed out after 1 second"));
}
