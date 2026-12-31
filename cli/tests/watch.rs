//! `ow status`, `ow wait`, `ow transcript --since` and the app-must-run guard of
//! `ow send`, against a fake app data directory: `OPENWHISPERER_INBOX_DIR`
//! points at `<root>/cli-inbox`, so `<root>` stands in for the app's config dir.

use std::fs;
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const IDLE: &str = "aaaa1111-0000-0000-0000-000000000001";
const WORKING: &str = "aaaa2222-0000-0000-0000-000000000002";
const WAITING: &str = "bbbb3333-0000-0000-0000-000000000003";
const ARCHIVED: &str = "cccc4444-0000-0000-0000-000000000004";

struct AppDir(std::path::PathBuf);

impl AppDir {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("ow-watch-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("cli-inbox")).unwrap();
        fs::create_dir_all(root.join("sessions").join("data")).unwrap();
        fs::create_dir_all(root.join("archive").join("sessions")).unwrap();
        let dir = Self(root);
        dir.write("config.json", &json!({
            "repos": [{ "id": "r1", "name": "Demo", "path": "F:\\Repos\\Demo" }],
            "accounts": []
        }));
        dir.write("sessions/index.json", &json!({ "entries": [
            { "id": IDLE, "sessionType": "sdk", "name": "Idle one", "model": "claude-sonnet-5-5",
              "cwd": "F:\\Repos\\Demo", "status": "idle", "createdAt": 1, "lastActivityAt": 3 },
            { "id": WORKING, "sessionType": "sdk", "name": "Busy one", "model": "claude-sonnet-5-5",
              "cwd": "F:\\Repos\\Demo", "status": "querying", "createdAt": 1, "lastActivityAt": 2 },
            { "id": WAITING, "sessionType": "sdk", "name": "Asking one", "model": "claude-sonnet-5-5",
              "cwd": "F:\\Repos\\Demo", "status": "querying", "createdAt": 1, "lastActivityAt": 1 }
        ]}));
        dir.write("archive/index.json", &json!({ "entries": [
            { "id": ARCHIVED, "sessionType": "sdk", "name": "Old one", "status": "idle", "createdAt": 1,
              "archivedAt": 1, "userMessageCount": 1, "accountId": "default-claude" }
        ]}));
        dir.write(&format!("sessions/data/{IDLE}.json"), &json!({
            "cwd": "F:\\Repos\\Demo", "model": "claude-sonnet-5-5", "status": "idle",
            "messages": [
                { "type": "user", "content": "Do the thing", "timestamp": 10 },
                { "type": "text", "content": "Looking.", "timestamp": 11 },
                { "type": "tool_start", "tool": "Bash", "input": { "command": "ls" }, "timestamp": 12 },
                { "type": "text", "content": "All done: the thing works.", "timestamp": 13 }
            ]
        }));
        dir
    }

    fn write(&self, rel: &str, value: &Value) {
        fs::write(self.0.join(rel), serde_json::to_vec(value).unwrap()).unwrap();
    }

    /// A live status snapshot as the running app writes it.
    fn status(&self, updated_at: i64, sessions: Value) {
        self.write("cli-inbox/status.json", &json!({
            "version": 1, "updatedAt": updated_at, "heartbeatMs": 15000, "sessions": sessions
        }));
    }

    fn ow(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_ow"));
        command
            .args(args)
            .env("OPENWHISPERER_INBOX_DIR", self.0.join("cli-inbox"))
            .env_remove("OPENWHISPERER_SESSION_ID")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn run(&self, args: &[&str]) -> Output {
        self.ow(args).output().unwrap()
    }
}

impl Drop for AppDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

fn live(id: &str, state: &str, count: usize) -> Value {
    json!({
        "id": id, "name": format!("live {state}"), "state": state, "status": "querying",
        "waitingFor": null, "messageCount": count, "lastActivityAt": 5, "cwd": "F:\\Repos\\Demo",
        "repoId": "r1", "model": "claude-sonnet-5-5", "provider": "claude", "pendingTurns": 0,
        "queuedTurns": 0, "backgroundTasks": 0, "queueReason": null, "lastText": "Working on it",
        "lastError": null
    })
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn status_reports_live_states_and_what_a_session_waits_for() {
    let app = AppDir::new();
    let mut waiting = live(WAITING, "waiting", 2);
    waiting["waitingFor"] = json!({ "kind": "question", "summary": "Which database?" });
    app.status(now_ms(), json!([live(IDLE, "idle", 4), live(WORKING, "working", 9), waiting]));

    let output = app.run(&["status", "--json"]);
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["appRunning"], true);
    let states: Vec<&str> = report["sessions"].as_array().unwrap().iter().map(|s| s["state"].as_str().unwrap()).collect();
    assert_eq!(states.len(), 3);
    assert!(states.contains(&"waiting") && states.contains(&"working") && states.contains(&"idle"));

    let text = stdout(&app.run(&["status", "bbbb"]));
    assert!(text.contains("question: Which database?"), "{text}");
    assert!(text.contains("Demo"), "repo name resolved from repoId: {text}");
}

#[test]
fn status_resolves_archived_sessions_and_rejects_bad_ids() {
    let app = AppDir::new();
    app.status(now_ms(), json!([live(IDLE, "idle", 4), live(WORKING, "working", 9)]));

    let report: Value = serde_json::from_slice(&app.run(&["status", "cccc", "--json"]).stdout).unwrap();
    assert_eq!(report["sessions"][0]["state"], "archived");

    let output = app.run(&["status", "aaaa"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("ambiguous"), "{}", stderr(&output));

    let output = app.run(&["status", "ffff"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("no session with id ffff"), "{}", stderr(&output));
}

#[test]
fn status_without_the_app_shows_saved_state() {
    let app = AppDir::new();
    let report: Value = serde_json::from_slice(&app.run(&["status", "--json"]).stdout).unwrap();
    assert_eq!(report["appRunning"], false);
    let busy = report["sessions"].as_array().unwrap().iter().find(|s| s["id"] == WORKING).unwrap();
    assert_eq!(busy["state"], "interrupted");

    // A snapshot that stopped updating means a crashed app, not a running one.
    app.status(now_ms() - 10 * 60 * 1000, json!([live(WORKING, "working", 9)]));
    let report: Value = serde_json::from_slice(&app.run(&["status", "--json"]).stdout).unwrap();
    assert_eq!(report["appRunning"], false);
    assert!(report["note"].as_str().unwrap().contains("crashed"));
}

#[test]
fn wait_returns_at_once_for_an_idle_session_with_its_reply() {
    let app = AppDir::new();
    app.status(now_ms(), json!([live(IDLE, "idle", 4)]));
    let output = app.run(&["wait", "aaaa1111"]);
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains("idle — the turn finished"), "{text}");
    assert!(text.contains("All done: the thing works."), "last reply, not the first: {text}");
    assert!(!text.contains("Looking."), "{text}");
    assert!(text.contains("--since 4"), "cursor: {text}");
}

#[test]
fn wait_times_out_with_exit_4_while_working() {
    let app = AppDir::new();
    app.status(now_ms(), json!([live(WORKING, "working", 9)]));
    let output = app.run(&["wait", WORKING, "--timeout", "1", "--json"]);
    assert_eq!(output.status.code(), Some(4), "{}", stderr(&output));
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["outcome"], "timeout");
    assert_eq!(report["sessions"][0]["state"], "working");
}

#[test]
fn wait_follows_a_session_until_it_goes_idle() {
    let app = AppDir::new();
    app.status(now_ms(), json!([live(IDLE, "working", 3)]));
    let child = app.ow(&["wait", IDLE, "--timeout", "20", "--json"]).spawn().unwrap();
    thread::sleep(Duration::from_millis(1500));
    app.status(now_ms(), json!([live(IDLE, "idle", 4)]));
    let started = Instant::now();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    assert!(started.elapsed() < Duration::from_secs(10));
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["outcome"], "settled");
    assert_eq!(report["sessions"][0]["reply"], "All done: the thing works.");
}

#[test]
fn wait_keeps_waiting_while_a_queued_turn_is_about_to_go_out() {
    let app = AppDir::new();
    let mut idle = live(IDLE, "idle", 4);
    idle["pendingTurns"] = json!(1);
    app.status(now_ms(), json!([idle]));
    let output = app.run(&["wait", IDLE, "--timeout", "1"]);
    assert_eq!(output.status.code(), Some(4), "{}", stdout(&output));
}

#[test]
fn wait_any_returns_on_the_first_settled_session_and_all_waits_for_every_one() {
    let app = AppDir::new();
    let mut waiting = live(WAITING, "waiting", 2);
    waiting["waitingFor"] = json!({ "kind": "plan", "summary": "Refactor the parser" });
    app.status(now_ms(), json!([live(WORKING, "working", 9), waiting]));

    let output = app.run(&["wait", WORKING, WAITING, "--timeout", "5"]);
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains("Plan: Refactor the parser"), "{text}");
    assert!(text.contains("Only the user can answer this"), "{text}");

    let output = app.run(&["wait", WORKING, WAITING, "--all", "--timeout", "1"]);
    assert_eq!(output.status.code(), Some(4));
}

#[test]
fn wait_refuses_the_calling_session_and_fails_without_the_app() {
    let app = AppDir::new();
    app.status(now_ms(), json!([live(WORKING, "working", 9)]));
    let output = app.ow(&["wait", WORKING]).env("OPENWHISPERER_SESSION_ID", WORKING).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("running this command"), "{}", stderr(&output));

    fs::remove_file(app.0.join("cli-inbox").join("status.json")).unwrap();
    let output = app.run(&["wait", IDLE, "--json"]);
    assert_eq!(output.status.code(), Some(1));
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["outcome"], "app_not_running");
}

#[test]
fn transcript_since_prints_only_newer_messages_and_the_next_cursor() {
    let app = AppDir::new();
    let output = app.run(&["transcript", IDLE, "--since", "2"]);
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains("All done"), "{text}");
    assert!(!text.contains("Do the thing"), "{text}");
    assert!(text.contains("next: ow transcript aaaa1111 --since 4"), "{text}");

    let text = stdout(&app.run(&["transcript", IDLE, "--since", "4"]));
    assert!(text.contains("(nothing new)"), "{text}");

    let report: Value = serde_json::from_slice(&app.run(&["transcript", IDLE, "--last", "1", "--json"]).stdout).unwrap();
    assert_eq!(report["cursor"], 4);
    assert_eq!(report["messages"].as_array().unwrap().len(), 1);
}

#[test]
fn send_stop_archive_and_reopen_fail_fast_when_the_app_is_not_running() {
    let app = AppDir::new();
    for args in [
        vec!["send", IDLE, "hello", "--json"],
        vec!["stop", IDLE, "--json"],
        vec!["archive", IDLE, "--json"],
        vec!["reopen", ARCHIVED, "--json"],
    ] {
        let started = Instant::now();
        let output = app.run(&args);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        assert!(started.elapsed() < Duration::from_secs(5), "no inbox wait");
        let ack: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(ack["status"], "not_running");
        // Nothing was left behind to fire later.
        let leftovers = fs::read_dir(app.0.join("cli-inbox")).unwrap().count();
        assert_eq!(leftovers, 0, "{args:?}");
    }
}

/// Play the app: take the CLI's request out of the inbox and answer it.
fn answer(app: &AppDir, ack: &Value) -> Value {
    let inbox = app.0.join("cli-inbox");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        for entry in fs::read_dir(&inbox).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(id) = name.strip_suffix(".request.json") {
                let request = serde_json::from_slice(&fs::read(entry.path()).unwrap()).unwrap();
                fs::remove_file(entry.path()).unwrap();
                let tmp = inbox.join(format!("{id}.tmp"));
                fs::write(&tmp, ack.to_string()).unwrap();
                fs::rename(tmp, inbox.join(format!("{id}.ack.json"))).unwrap();
                return request;
            }
        }
        assert!(Instant::now() < deadline, "CLI did not submit a request");
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn reopen_sends_every_id_and_points_at_status() {
    let app = AppDir::new();
    app.status(now_ms(), json!([live(IDLE, "idle", 4)]));
    let child = app.ow(&["reopen", "cccc", IDLE]).spawn().unwrap();
    let request = answer(&app, &json!({ "ok": true, "kind": "reopen", "message": "x", "results": [
        { "ok": true, "query": "cccc", "outcome": "reopened", "sessionId": ARCHIVED,
          "message": format!("Reopened session \"Old one\" ({ARCHIVED})") },
        { "ok": true, "query": IDLE, "outcome": "already_live", "sessionId": IDLE,
          "message": "Session \"Idle one\" is already live; nothing to reopen" }
    ]}));
    assert_eq!(request["kind"], "reopen");
    assert_eq!(request["targetSessionIds"], json!(["cccc", IDLE]));

    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains(&format!("Reopened session \"Old one\" ({ARCHIVED})")), "{text}");
    assert!(text.contains("already live"), "{text}");
    assert!(text.contains("ow status cccc4444 aaaa1111"), "{text}");
}

#[test]
fn reopen_reports_a_failed_id_next_to_the_ones_that_worked() {
    let app = AppDir::new();
    app.status(now_ms(), json!([]));
    let child = app.ow(&["reopen", "ffff", "cccc"]).spawn().unwrap();
    answer(&app, &json!({ "ok": false, "kind": "reopen", "error": "No session with id ffff", "results": [
        { "ok": false, "query": "ffff", "outcome": "not_found", "message": "No session with id ffff" },
        { "ok": true, "query": "cccc", "outcome": "reopened", "sessionId": ARCHIVED, "message": "Reopened session" }
    ]}));
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("error: No session with id ffff"), "{}", stderr(&output));
    let text = stdout(&output);
    assert!(text.contains("Reopened session") && text.contains("ow status cccc4444"), "{text}");
}

#[test]
fn reopen_needs_an_id() {
    let app = AppDir::new();
    assert_eq!(app.run(&["reopen"]).status.code(), Some(2));
}

#[test]
fn repo_list_reads_the_config() {
    let app = AppDir::new();
    let output = app.run(&["repo", "list", "--json"]);
    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let repos: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(repos[0]["name"], "Demo");
    assert_eq!(repos[0]["path"], "F:\\Repos\\Demo");
    assert_eq!(repos[0]["active"], true);
}

#[test]
fn repo_add_refuses_a_missing_folder_before_writing_a_request() {
    let app = AppDir::new();
    let missing = app.0.join("nope");
    let output = app.run(&["repo", "add", missing.to_str().unwrap()]);
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(fs::read_dir(app.0.join("cli-inbox")).unwrap().count(), 0);
}
