//! Select the inner pane, then show the terminal that owns the interactive client.
use super::sessions::{tmux_select_args, Mux, Raw, Session};
use crate::detect::app_from_path;
use crate::procs::{self, TerminalEnv};
use crate::state::Ctx;
use crate::util::{basename, run, secs, ApiErr, ApiResult, Out};
use serde_json::{json, Value};

// A wrapper may clear its child's environment. Stop at the hosting app so its own
// launch environment cannot point us back to a different terminal.
pub(super) fn process_pane<'a>(table: &crate::table::Table, mut pid: i32, sessions: &'a [Session]) -> Option<(&'a Session, Option<String>)> {
    for _ in 0..40 {
        let p = table.get(&pid)?;
        if pid <= 1 { break; }
        if let Some(pane) = environment_pane(&procs::terminal_env(pid), sessions) { return Some(pane); }
        pid = p.ppid;
        if table.get(&pid).and_then(|p| app_from_path(&p.comm)).is_some() { break; }
    }
    None
}

fn environment_pane<'a>(env: &TerminalEnv, sessions: &'a [Session]) -> Option<(&'a Session, Option<String>)> {
    if let Some(id) = &env.hc_terminal {
        let s = sessions.iter().find(|s| s.raw.mux == Some(Mux::Herdr) && s.raw.id == *id && s.raw.herdr_socket.is_none())?;
        return Some((s, None));
    }
    if let Some(target) = &env.herdr_pane {
        // Pane IDs are only unique within a Herdr server.
        let s = sessions.iter().find(|s| s.raw.mux == Some(Mux::Herdr)
            && s.raw.targets.contains(target)
            && (env.herdr_socket.is_some() && s.raw.herdr_socket == env.herdr_socket
                || env.herdr_socket.is_none() && env.herdr_session.as_ref() == Some(&s.raw.id)))?;
        return Some((s, Some(target.clone())));
    }
    let block = env.rex_block.as_ref()?;
    let s = sessions.iter().find(|s| s.raw.mux == Some(Mux::Rex) && s.raw.rex_windows.contains_key(block))?;
    Some((s, Some(block.clone())))
}

fn checked(out: Out, message: &str) -> ApiResult<()> {
    if out.code == 0 { return Ok(()); }
    let detail = out.stderr.trim();
    Err(ApiErr::bad(if detail.is_empty() { message.to_owned() } else { format!("{message}: {detail}") }))
}

async fn rex(s: &Raw, block: Option<&str>) -> ApiResult<()> {
    let id = &s.id;
    if let Some(block) = block {
        let window = s.rex_windows.get(block).ok_or_else(|| ApiErr::gone("That Rex pane is gone"))?;
        let bin = Mux::Rex.bin().ok_or_else(|| ApiErr::gone("Rex CLI is unavailable"))?;
        checked(run(&bin, &["focus", "-s", id, "--autostart=false", "--", window], secs(10)).await, "Could not focus the Rex tab")?;
        checked(run(&bin, &["block", "focus", "-s", id, "-w", window, "--autostart=false", "--", block], secs(10)).await, "Could not focus the Rex pane")?;
    }
    // The CLI updates the server layout. 'show' also selects the session in the local Mac app and raises it.
    checked(run("/usr/bin/osascript", &["-e", "on run argv",
        "-e", "tell application id \"com.superlogical.rex\" to show (first session whose id ends with (\"/\" & item 1 of argv))",
        "-e", "end run", id], secs(10)).await, "Could not show the Rex session")
}

pub(super) async fn session(c: &Ctx, s: &Raw, target: Option<&str>) -> ApiResult<Value> {
    if s.mux != Some(Mux::Rex) && target.is_some_and(|v| !s.targets.iter().any(|t| t == v)) { return Err(ApiErr::gone("That pane is gone")); }
    let shown = match s.mux {
        Some(Mux::Rex) => { rex(s, target).await?; true }
        Some(Mux::Tmux) => tmux(c, &s.id, target).await?,
        Some(Mux::Herdr) => herdr(c, &s.id, target).await?,
        _ => return Err(ApiErr::bad("Cannot show this session")),
    };
    Ok(if shown { json!({}) } else { json!({"here":true}) })
}

struct Client<'a> { pid: i32, tty: &'a str, session: &'a str }

fn tmux_client<'a>(output: &'a str, id: &str) -> Option<Client<'a>> {
    output.lines().filter_map(|line| {
        let mut fields = line.splitn(3, '\t');
        let pid = fields.next()?.parse::<i32>().ok().filter(|p| *p > 0)?;
        let tty = fields.next()?.trim();
        if !tty.starts_with("/dev/tty") { return None; }
        Some(Client { pid, tty, session: fields.next()? })
    }).min_by_key(|client| client.session != id)
}

async fn tmux(c: &Ctx, id: &str, pane: Option<&str>) -> ApiResult<bool> {
    let bin = Mux::Tmux.bin().ok_or_else(|| ApiErr::gone("tmux is unavailable"))?;
    let list = run(&bin, &["list-clients", "-F", "#{client_pid}\t#{client_tty}\t#{session_name}"], secs(10)).await;
    let Some(client) = tmux_client(&list.stdout, id) else { return Ok(false) };
    let session = format!("={id}:");
    let mut args = vec!["switch-client", "-c", client.tty, "-t", &session];
    let select = pane.map(|p| tmux_select_args(id, p)).unwrap_or_default();
    args.extend(select.iter().map(String::as_str));
    checked(run(&bin, &args, secs(10)).await, "Could not select the tmux target")?;
    show_client(c, client.pid, id, Some(client.tty)).await
}

// Only interactive invocations identify a viewer. A headless server may have inherited a stale REX_BLOCK.
fn herdr_client(args: &[String], core: bool, id: &str, env_session: Option<&str>) -> bool {
    let args: Vec<_> = args.iter().skip(1).map(String::as_str).collect();
    if core { return args == ["attach", id]; }
    match args.as_slice() {
        ["session", "attach", name] | ["--session", name] | ["--session", name, "client"] => *name == id,
        [] | ["client"] => env_session.unwrap_or("default") == id,
        [flag] | [flag, "client"] => flag.strip_prefix("--session=") == Some(id),
        _ => false,
    }
}

async fn herdr(c: &Ctx, id: &str, target: Option<&str>) -> ApiResult<bool> {
    let bin = Mux::Herdr.bin().ok_or_else(|| ApiErr::gone("Herdr is unavailable"))?;
    let core = basename(&bin) == "hc";
    if let Some(pane) = target {
        checked(run(&bin, &["--session", id, "agent", "focus", pane], secs(10)).await, "Could not focus the Herdr pane")?;
    }
    let table = c.table();
    let mut clients: Vec<_> = table.values().filter(|p| basename(&p.comm) == basename(&bin) || p.name == basename(&bin)).map(|p| p.pid).collect();
    clients.sort_unstable();
    for pid in clients {
        let Some(argv) = procs::argv(pid) else { continue };
        if !herdr_client(&argv, core, id, procs::terminal_env(pid).herdr_session.as_deref()) { continue; }
        // An interactive client owns a tty. The headless server can share its executable name.
        let tty = crate::fds::describe(pid, &[0, 1]).into_iter().filter_map(|fd| fd.path)
            .find(|path| path.starts_with("/dev/tty"));
        if tty.is_some() && show_client(c, pid, id, tty.as_deref()).await? { return Ok(true); }
    }
    Ok(false)
}

async fn show_client(c: &Ctx, pid: i32, name: &str, tty: Option<&str>) -> ApiResult<bool> {
    let table = c.table();
    let mut current = table.get(&pid).map(|p| p.ppid).unwrap_or(1);
    for _ in 0..40 {
        let Some(p) = table.get(&current) else { break };
        if let Some(host) = app_from_path(&p.comm) {
            if matches!(host, "Rex" | "Rex Server") { break; }
            if !matches!(host, "Ghostty" | "iTerm" | "iTerm2" | "Terminal") { return Ok(false); }
            let cwd = procs::cwd(pid);
            app(host, cwd.as_deref().and_then(|p| p.to_str()), name, tty).await?;
            return Ok(true);
        }
        current = p.ppid;
    }
    let sessions = c.sources.sessions.last();
    if let Some((s, Some(block))) = process_pane(&table, pid, &sessions) {
        if s.raw.mux == Some(Mux::Rex) {
            rex(&s.raw, Some(&block)).await?;
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) async fn app(host: &str, cwd: Option<&str>, name: &str, tty: Option<&str>) -> ApiResult<()> {
    if host == "Ghostty" && focus_ghostty(cwd, name).await { return Ok(()); }
    if let Some(tty) = tty {
        let script = match host {
            "Terminal" => Some(r#"on run argv
tell application "Terminal"
repeat with w in windows
repeat with t in tabs of w
if tty of t is item 1 of argv then
set selected of t to true
set index of w to 1
activate
return
end if
end repeat
end repeat
end tell
error "Terminal tab is gone"
end run"#),
            "iTerm2" | "iTerm" => Some(r#"on run argv
tell application id "com.googlecode.iterm2"
repeat with w in windows
repeat with t in tabs of w
repeat with s in sessions of t
if tty of s is item 1 of argv then
select w
select t
select s
activate
return
end if
end repeat
end repeat
end repeat
end tell
error "iTerm session is gone"
end run"#),
            _ => None,
        };
        if let Some(script) = script {
            return checked(run("/usr/bin/osascript", &["-e", script, tty], secs(10)).await, "Could not focus the client terminal");
        }
    }
    if matches!(host, "Rex Server" | "Rex") { return Err(ApiErr::bad("Could not identify the Rex pane")); }
    checked(run("/usr/bin/open", &["-a", host], secs(10)).await, "Could not show the terminal app")
}

/// How much of `title` (leading punctuation dropped) matches the start of `want`
pub(super) fn title_score(title: &str, want: &str) -> usize {
    let t = title.to_lowercase();
    let t = t.trim_start_matches(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'));
    t.chars().zip(want.chars()).take_while(|(a, b)| a == b).count()
}

/// Ghostty 1.3's AppleScript lists terminals with a title and folder, not a tty or pid, so
/// the agent's tab is the one in its folder; several there -> the title closest to its name
async fn focus_ghostty(cwd: Option<&str>, name: &str) -> bool {
    // three lists, each joined by linefeeds, the lists split by a record-separator marker
    let r = run("/usr/bin/osascript", &["-e", "tell application \"Ghostty\" to set {i, d, n} to {id, working directory, name} of every terminal",
        "-e", "set AppleScript's text item delimiters to linefeed", "-e", "return (i as text) & \"\u{241E}\" & (d as text) & \"\u{241E}\" & (n as text)"], secs(5)).await;
    if r.code != 0 { return false; }
    let parts: Vec<Vec<&str>> = r.stdout.strip_suffix('\n').unwrap_or(&r.stdout).split('\u{241E}').map(|x| x.split('\n').collect()).collect();
    let (ids, dirs, names) = (parts.first().cloned().unwrap_or_default(), parts.get(1).cloned().unwrap_or_default(), parts.get(2).cloned().unwrap_or_default());
    let want = name.to_lowercase();
    let mut terms: Vec<(&str, &str)> = ids.iter().enumerate().filter(|(k, _)| dirs.get(*k).copied() == cwd).map(|(k, id)| (*id, names.get(k).copied().unwrap_or(""))).collect();
    if terms.is_empty() { return false; }
    terms.sort_by_key(|(_, title)| std::cmp::Reverse(title_score(title, &want)));
    run("/usr/bin/osascript", &["-e", "on run argv", "-e", "tell application \"Ghostty\" to focus (first terminal whose id is (item 1 of argv))", "-e", "end run", terms[0].0], secs(5)).await.code == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clients_match_whole_session_names() {
        let clients = "bad\n1\t/dev/ttys001\tapp\n2\t/dev/ttys002\tapp tests\n3\t\tno tty";
        assert_eq!(tmux_client(clients, "app tests").unwrap().pid, 2);
        assert_eq!(tmux_client(clients, "other").unwrap().pid, 1);
        assert!(tmux_client("garbage", "app").is_none());
    }

    #[test]
    fn pane_ids_are_scoped_to_their_server() {
        let herdr = |id: &str| Session { raw: Raw {
            mux: Some(Mux::Herdr), id: id.into(), targets: vec!["w1:p1".into()],
            herdr_socket: Some(format!("/{id}")), ..Default::default()
        }, public: Value::Null };
        let rex = Session { raw: Raw { mux: Some(Mux::Rex), id: "session:a".into(),
            rex_windows: [("block:b".into(), "window:c".into())].into(), ..Default::default()
        }, public: Value::Null };
        let hc = Session { raw: Raw { mux: Some(Mux::Herdr), id: "t2".into(), ..Default::default() }, public: Value::Null };
        let sessions = [rex, herdr("first"), herdr("second"), hc];
        let mut env = TerminalEnv { rex_block: Some("block:b".into()), ..Default::default() };
        assert_eq!(environment_pane(&env, &sessions).unwrap().0.raw.id, "session:a");
        env.hc_terminal = Some("t2".into());
        let (core, target) = environment_pane(&env, &sessions).unwrap();
        assert_eq!(core.raw.id, "t2");
        assert_eq!(target, None);
        env.hc_terminal = None;
        env.herdr_pane = Some("w1:p1".into());
        env.herdr_socket = Some("/second".into());
        assert_eq!(environment_pane(&env, &sessions).unwrap().0.raw.id, "second");
        env.herdr_socket = Some("/gone".into());
        assert!(environment_pane(&env, &sessions).is_none());
    }

    #[test]
    fn herdr_matches_viewers_only_in_the_target_session() {
        let matches = |args: &[&str], core, id| herdr_client(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>(), core, id, None);
        assert!(matches(&["herdr", "session", "attach", "a b"], false, "a b"));
        assert!(matches(&["herdr"], false, "default"));
        assert!(!matches(&["herdr", "--session", "a", "server"], false, "a"));
        assert!(!matches(&["herdr", "--session", "a"], false, "b"));
        assert!(matches(&["hc", "attach", "t1"], true, "t1"));
        assert!(!matches(&["hc", "get", "t1"], true, "t1"));
    }
}
