//! `ow status` and `ow wait`: what other agent sessions are doing right now.
//!
//! The running app keeps `<inbox dir>/status.json` current (`stores/cliStatus.ts`):
//! one small entry per live session with its state (working / waiting for the
//! user / idle / failed / queued / draft), what it waits for, its transcript
//! length and the start of its last reply. It is rewritten on every change plus a
//! heartbeat, and removed when the app exits cleanly — so its age tells a running
//! app from a closed or crashed one. Sessions it doesn't list come from the
//! session indexes (archived ones, or every session while the app is closed).
//!
//! Reading it is one small file, cheap enough to poll; `wait` does exactly that
//! and only opens the session's own file once, at the end, for the final reply.

use std::collections::HashSet;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use chrono::Local;
use serde::{Deserialize, Serialize};

use crate::appdata::{read_json, AppData};
use crate::sessions::{self, RepoLookup, SessionRow};
use crate::timeparse;

const STATUS_FILE: &str = "status.json";
/// Newest snapshot format this CLI understands.
const SUPPORTED_VERSION: u32 = 1;
/// The app rewrites the snapshot at least every 15 s, but a hidden window's
/// timers can be throttled to about a minute; older than this = not running.
const LIVENESS_MS: i64 = 180_000;
/// `wait` re-reads the snapshot this often.
const POLL: Duration = Duration::from_millis(700);
/// How long `wait` gives the debounced session-file save to catch up with the
/// snapshot before printing the reply anyway.
const FILE_CATCH_UP: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    version: u32,
    updated_at: i64,
    #[serde(default)]
    sessions: Vec<LiveSession>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LiveSession {
    id: String,
    name: Option<String>,
    state: String,
    waiting_for: Option<WaitingFor>,
    #[serde(default)]
    message_count: usize,
    last_activity_at: Option<u64>,
    cwd: Option<String>,
    repo_id: Option<String>,
    model: Option<String>,
    #[serde(default)]
    pending_turns: u32,
    #[serde(default)]
    queued_turns: u32,
    #[serde(default)]
    background_tasks: u32,
    queue_reason: Option<String>,
    last_text: Option<String>,
    last_error: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct WaitingFor {
    /// "question" | "plan" | "permission"
    pub kind: String,
    pub summary: String,
}

/// Is the app running, judged by the snapshot? `Err(note)` explains why not.
fn read_live(inbox: &Path) -> Result<Result<Snapshot, String>, String> {
    let path = inbox.join(STATUS_FILE);
    let Some(snapshot) = read_json::<Snapshot>(&path)? else {
        return Ok(Err(
            "OpenWhisperer is not running (or is older than this ow and publishes no live status — update it)"
                .to_string(),
        ));
    };
    if snapshot.version > SUPPORTED_VERSION {
        return Err(format!(
            "{} is from a newer OpenWhisperer (format {}); update ow (`ow self-install` from the app's Settings → System)",
            path.display(),
            snapshot.version
        ));
    }
    let age = Local::now().timestamp_millis() - snapshot.updated_at;
    if age > LIVENESS_MS {
        return Ok(Err(format!(
            "OpenWhisperer is not running (its live status was last updated {} — it may have crashed)",
            timeparse::format_local(snapshot.updated_at)
        )));
    }
    Ok(Ok(snapshot))
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/// One session as `ow status` / `ow wait` report it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusRow {
    pub id: String,
    pub name: Option<String>,
    /// working | waiting | idle | failed | queued | draft | archived | closed | interrupted
    pub state: String,
    /// What the user has to answer (state `waiting`)
    pub waiting_for: Option<WaitingFor>,
    pub repo: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub last_activity_at: Option<u64>,
    /// Transcript length: `ow transcript <id> --since <cursor>` reads only what comes after
    pub cursor: Option<usize>,
    /// Queued turns that go out as soon as the session is free
    pub pending_turns: u32,
    /// All queued turns, including ones waiting for a usage reset or a set time
    pub queued_turns: u32,
    /// Background commands / subagents still running
    pub background_tasks: u32,
    /// Why a `queued` session hasn't started: rate_limit | scheduled | after_sessions
    pub queue_reason: Option<String>,
    /// Start of the agent's last reply (one line)
    pub last_text: Option<String>,
    pub last_error: Option<String>,
    /// From the running app (`true`) or from the session files (`false`)
    pub live: bool,
    /// `wait` only: the agent's last reply, from the session file
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
}

impl StatusRow {
    /// Done for now: nothing more happens without the user or another prompt.
    /// Working, a queued launch, and an idle session with a turn about to be
    /// sent all still count as in progress.
    pub fn settled(&self) -> bool {
        match self.state.as_str() {
            "working" | "queued" => false,
            "idle" => self.pending_turns == 0,
            _ => true,
        }
    }

    fn from_live(s: &LiveSession, repos: &RepoLookup) -> Self {
        Self {
            id: s.id.clone(),
            name: s.name.clone(),
            state: s.state.clone(),
            waiting_for: s.waiting_for.clone(),
            repo: repos.name(s.repo_id.as_deref(), s.cwd.as_deref()),
            cwd: s.cwd.clone(),
            model: s.model.clone(),
            last_activity_at: s.last_activity_at,
            cursor: Some(s.message_count),
            pending_turns: s.pending_turns,
            queued_turns: s.queued_turns,
            background_tasks: s.background_tasks,
            queue_reason: s.queue_reason.clone(),
            last_text: s.last_text.clone(),
            last_error: s.last_error.clone(),
            live: true,
            reply: None,
        }
    }

    /// A session the snapshot doesn't list. `app_running` decides what a
    /// non-archived one means: closed in the app since the index was saved, or
    /// (app closed) whatever its saved status says.
    fn from_file(row: &SessionRow, app_running: bool) -> Self {
        let state = if row.archived {
            "archived"
        } else if app_running {
            "closed"
        } else {
            match row.status.as_str() {
                "querying" | "initializing" => "interrupted",
                "idle" | "done" => "idle",
                "error" => "failed",
                "queued" => "queued",
                _ => "draft",
            }
        };
        Self {
            id: row.id.clone(),
            name: row.name.clone(),
            state: state.to_string(),
            waiting_for: None,
            repo: row.repo.clone(),
            cwd: row.cwd.clone(),
            model: row.model.clone(),
            last_activity_at: row.last_activity_at.or(row.archived_at).or(Some(row.created_at)),
            cursor: row.messages.map(|n| n as usize),
            pending_turns: 0,
            queued_turns: 0,
            background_tasks: 0,
            queue_reason: None,
            last_text: None,
            last_error: None,
            live: false,
            reply: None,
        }
    }
}

/// Everything known about the sessions at one moment.
pub struct View {
    snapshot: Option<Snapshot>,
    /// Why the app counts as not running (`None` = running)
    pub not_running: Option<String>,
    files: Vec<SessionRow>,
    repos: RepoLookup,
}

impl View {
    pub fn load(data: &AppData, inbox: &Path) -> Result<Self, String> {
        let (snapshot, not_running) = match read_live(inbox)? {
            Ok(snapshot) => (Some(snapshot), None),
            Err(note) => (None, Some(note)),
        };
        Ok(Self {
            snapshot,
            not_running,
            files: sessions::all_rows(data)?,
            repos: RepoLookup::load(data),
        })
    }

    /// Re-read only the snapshot (the indexes change rarely; `wait` polls this).
    fn refresh(&mut self, inbox: &Path) -> Result<(), String> {
        match read_live(inbox)? {
            Ok(snapshot) => {
                self.snapshot = Some(snapshot);
                self.not_running = None;
            }
            Err(note) => {
                self.snapshot = None;
                self.not_running = Some(note);
            }
        }
        Ok(())
    }

    pub fn app_running(&self) -> bool {
        self.snapshot.is_some()
    }

    fn live(&self) -> &[LiveSession] {
        self.snapshot.as_ref().map_or(&[], |s| s.sessions.as_slice())
    }

    /// Full id for an id or unique prefix, among live and archived sessions.
    pub fn resolve(&self, query: &str) -> Result<String, String> {
        let query = query.trim();
        if query.is_empty() {
            return Err("missing session id".to_string());
        }
        let mut seen = HashSet::new();
        let ids: Vec<(&str, Option<&str>)> = self
            .live()
            .iter()
            .map(|s| (s.id.as_str(), s.name.as_deref()))
            .chain(self.files.iter().map(|r| (r.id.as_str(), r.name.as_deref())))
            .filter(|(id, _)| seen.insert(*id))
            .collect();
        if ids.iter().any(|(id, _)| *id == query) {
            return Ok(query.to_string());
        }
        let matches: Vec<_> = ids.iter().filter(|(id, _)| id.starts_with(query)).collect();
        match matches.as_slice() {
            [] => Err(format!("no session with id {query} (see `ow status` or `ow sessions`)")),
            [(id, _)] => Ok(id.to_string()),
            many => Err(format!(
                "ambiguous session id prefix {query} ({} match: {}{}); use more characters",
                many.len(),
                many.iter()
                    .take(5)
                    .map(|(id, name)| format!("{} \"{}\"", truncate_id(id, 12), name.unwrap_or("-")))
                    .collect::<Vec<_>>()
                    .join(", "),
                if many.len() > 5 { ", …" } else { "" }
            )),
        }
    }

    /// The row for a resolved id.
    pub fn row(&self, id: &str) -> StatusRow {
        if let Some(live) = self.live().iter().find(|s| s.id == id) {
            return StatusRow::from_live(live, &self.repos);
        }
        match self.files.iter().find(|r| r.id == id) {
            Some(row) => StatusRow::from_file(row, self.app_running()),
            // Resolved from a snapshot that has since dropped it: closed in the app.
            None => StatusRow {
                id: id.to_string(),
                name: None,
                state: "closed".to_string(),
                waiting_for: None,
                repo: None,
                cwd: None,
                model: None,
                last_activity_at: None,
                cursor: None,
                pending_turns: 0,
                queued_turns: 0,
                background_tasks: 0,
                queue_reason: None,
                last_text: None,
                last_error: None,
                live: false,
                reply: None,
            },
        }
    }

    /// Every live session, most recently active first: the app's view when it
    /// runs, else the live index (saved statuses).
    pub fn live_rows(&self) -> Vec<StatusRow> {
        let mut rows: Vec<StatusRow> = if self.app_running() {
            self.live().iter().map(|s| StatusRow::from_live(s, &self.repos)).collect()
        } else {
            self.files
                .iter()
                .filter(|r| !r.archived)
                .map(|r| StatusRow::from_file(r, false))
                .collect()
        };
        rows.sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
        rows
    }
}

fn truncate_id(id: &str, n: usize) -> String {
    id.chars().take(n).collect()
}

// ---------------------------------------------------------------------------
// `ow status`
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusReport {
    pub app_running: bool,
    /// Why the app counts as not running
    pub note: Option<String>,
    pub sessions: Vec<StatusRow>,
    /// More live sessions than `--limit` allowed
    pub truncated: bool,
}

pub fn status(data: &AppData, inbox: &Path, ids: &[String], limit: usize) -> Result<StatusReport, String> {
    let view = View::load(data, inbox)?;
    let (sessions, truncated) = if ids.is_empty() {
        let mut rows = view.live_rows();
        let truncated = limit > 0 && rows.len() > limit;
        if truncated {
            rows.truncate(limit);
        }
        (rows, truncated)
    } else {
        let mut rows = Vec::new();
        for query in ids {
            rows.push(view.row(&view.resolve(query)?));
        }
        (rows, false)
    };
    Ok(StatusReport {
        app_running: view.app_running(),
        note: view.not_running.clone(),
        sessions,
        truncated,
    })
}

/// State as a short label: `idle` with turns about to go out reads as such.
fn state_label(row: &StatusRow) -> String {
    match row.state.as_str() {
        "idle" if row.pending_turns > 0 => format!("idle, {} queued", row.pending_turns),
        "working" if row.background_tasks > 0 => format!("working ({} bg)", row.background_tasks),
        other => other.to_string(),
    }
}

/// The one-line detail column: what it waits for, the error, or its last words.
fn detail(row: &StatusRow) -> String {
    let text = match row.state.as_str() {
        "waiting" => row
            .waiting_for
            .as_ref()
            .map(|w| format!("{}: {}", w.kind, w.summary)),
        "failed" => row.last_error.clone().map(|e| format!("error: {e}")),
        "queued" => Some(format!(
            "not started yet ({})",
            match row.queue_reason.as_deref() {
                Some("rate_limit") => "usage window exhausted",
                Some("scheduled") => "scheduled",
                Some("after_sessions") => "waits for its worktree to be idle",
                _ => "queued",
            }
        )),
        "interrupted" => Some("the app closed mid-turn; it resumes when the app starts".to_string()),
        "closed" => Some("closed in the app".to_string()),
        "draft" => Some("not launched; only the user can start it".to_string()),
        _ => None,
    };
    let text = text.or_else(|| row.last_text.clone().map(|t| format!("\"{t}\"")));
    sessions::truncate_plain(text.as_deref().unwrap_or("-"), 90)
}

pub fn print_status(report: &StatusReport) {
    if let Some(note) = &report.note {
        println!("{note}. Showing saved state.");
        println!();
    }
    if report.sessions.is_empty() {
        println!("No live sessions.");
        return;
    }
    let mut table: Vec<[String; 7]> = vec![[
        "ID".into(),
        "STATE".into(),
        "ACTIVE".into(),
        "MSGS".into(),
        "REPO".into(),
        "NAME".into(),
        "DETAIL".into(),
    ]];
    for row in &report.sessions {
        table.push([
            sessions::short_id(&row.id),
            state_label(row),
            row.last_activity_at
                .map_or_else(|| "-".into(), |t| timeparse::format_local(t as i64)),
            row.cursor.map_or_else(|| "?".into(), |n| n.to_string()),
            row.repo.clone().unwrap_or_else(|| "-".into()),
            sessions::truncate_plain(row.name.as_deref().unwrap_or("-"), 40),
            detail(row),
        ]);
    }
    sessions::print_aligned(&table);
    if report.truncated {
        println!();
        println!("More live sessions exist; raise --limit (0 = all).");
    }
}

// ---------------------------------------------------------------------------
// `ow wait`
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitReport {
    /// "settled" (the condition was met) | "timeout" | "app_not_running"
    pub outcome: &'static str,
    pub app_running: bool,
    pub note: Option<String>,
    pub waited_seconds: u64,
    pub sessions: Vec<StatusRow>,
}

pub struct WaitOptions {
    /// Wait for every session to settle instead of the first
    pub all: bool,
    pub timeout: Duration,
    /// The session running `ow wait` (refused as a target: it can't finish while it waits)
    pub own_session: Option<String>,
}

/// Block until one (or, with `all`, every) session settles — idle, waiting for
/// the user, failed, archived — or the timeout passes. Settled idle / failed
/// sessions come back with their last reply from the session file.
pub fn wait(data: &AppData, inbox: &Path, ids: &[String], opts: &WaitOptions) -> Result<WaitReport, String> {
    let started = Instant::now();
    let mut view = View::load(data, inbox)?;
    let mut resolved = Vec::new();
    for query in ids {
        let id = view.resolve(query)?;
        if opts.own_session.as_deref() == Some(id.as_str()) {
            return Err(format!(
                "{} is the session running this command; it can't finish its turn while it waits for itself",
                sessions::short_id(&id)
            ));
        }
        if !resolved.contains(&id) {
            resolved.push(id);
        }
    }

    loop {
        let rows: Vec<StatusRow> = resolved.iter().map(|id| view.row(id)).collect();
        let done = if opts.all {
            rows.iter().all(StatusRow::settled)
        } else {
            rows.iter().any(StatusRow::settled)
        };
        let outcome = if !view.app_running() {
            // Nothing changes while the app is closed: report the saved state, don't spin.
            Some("app_not_running")
        } else if done {
            Some("settled")
        } else if started.elapsed() >= opts.timeout {
            Some("timeout")
        } else {
            None
        };
        if let Some(outcome) = outcome {
            let mut rows = rows;
            // A waiting session's last text is from before the question: not a reply.
            for row in rows.iter_mut().filter(|r| r.settled() && r.live && r.state != "waiting") {
                attach_reply(data, row);
            }
            return Ok(WaitReport {
                outcome,
                app_running: view.app_running(),
                note: view.not_running.clone(),
                waited_seconds: started.elapsed().as_secs(),
                sessions: rows,
            });
        }
        thread::sleep(POLL);
        view.refresh(inbox)?;
    }
}

/// Read the last reply once the debounced session save has caught up with the
/// snapshot's transcript length (bounded; prints what is there after that).
fn attach_reply(data: &AppData, row: &mut StatusRow) {
    let want = row.cursor.unwrap_or(0);
    let deadline = Instant::now() + FILE_CATCH_UP;
    loop {
        match sessions::live_tail(data, &row.id) {
            Ok(Some(tail)) if tail.message_count >= want || Instant::now() >= deadline => {
                row.reply = tail.last_reply;
                row.cursor = Some(tail.message_count.max(want));
                return;
            }
            Ok(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(400)),
            _ => return,
        }
    }
}

pub fn print_wait(report: &WaitReport, max_chars: usize) {
    if let Some(note) = &report.note {
        eprintln!("{note}.");
    }
    for (index, row) in report.sessions.iter().enumerate() {
        if index > 0 {
            println!();
        }
        let name = row.name.as_deref().unwrap_or("(unnamed session)");
        let what = match row.state.as_str() {
            "idle" if row.pending_turns > 0 => format!("idle, {} queued turn(s) about to be sent", row.pending_turns),
            "idle" => "idle — the turn finished".to_string(),
            "working" => "still working".to_string(),
            "waiting" => "waiting for the user".to_string(),
            "failed" => "failed".to_string(),
            other => other.to_string(),
        };
        println!("{} \"{name}\" — {what}", sessions::short_id(&row.id));
        match row.state.as_str() {
            "waiting" => {
                if let Some(w) = &row.waiting_for {
                    println!("{}: {}", capitalize(&w.kind), w.summary);
                }
                println!("Only the user can answer this in the app.");
            }
            "failed" => {
                if let Some(e) = &row.last_error {
                    println!("Error: {e}");
                }
            }
            _ => {}
        }
        match (&row.reply, row.settled()) {
            (Some(reply), true) => {
                println!("Reply:");
                println!(
                    "{}",
                    if max_chars == 0 { reply.clone() } else { sessions::truncate(reply, max_chars) }
                );
            }
            (_, false) => {
                if let Some(text) = &row.last_text {
                    println!("Last: \"{text}\"");
                }
            }
            _ => {}
        }
        if let Some(cursor) = row.cursor {
            println!(
                "--- cursor {cursor} · newer messages: ow transcript {} --since {cursor}",
                sessions::short_id(&row.id)
            );
        }
    }
    match report.outcome {
        "timeout" => {
            println!();
            println!(
                "Timed out after {}s; still in progress. Run ow wait again to keep waiting.",
                report.waited_seconds
            );
        }
        "app_not_running" => {
            println!();
            println!("Nothing will progress until OpenWhisperer runs again.");
        }
        _ => {}
    }
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(state: &str, pending: u32) -> StatusRow {
        StatusRow {
            id: "a".into(),
            name: None,
            state: state.into(),
            waiting_for: None,
            repo: None,
            cwd: None,
            model: None,
            last_activity_at: None,
            cursor: None,
            pending_turns: pending,
            queued_turns: pending,
            background_tasks: 0,
            queue_reason: None,
            last_text: None,
            last_error: None,
            live: true,
            reply: None,
        }
    }

    #[test]
    fn settled_states() {
        assert!(!row("working", 0).settled());
        assert!(!row("queued", 0).settled());
        assert!(!row("idle", 1).settled(), "a turn about to be sent is still in progress");
        for state in ["idle", "waiting", "failed", "draft", "archived", "closed", "interrupted"] {
            assert!(row(state, 0).settled(), "{state}");
        }
    }

    #[test]
    fn file_rows_map_saved_status() {
        let mut r = sessions_row("querying", false);
        assert_eq!(StatusRow::from_file(&r, false).state, "interrupted");
        assert_eq!(StatusRow::from_file(&r, true).state, "closed");
        r.archived = true;
        assert_eq!(StatusRow::from_file(&r, true).state, "archived");
        assert_eq!(StatusRow::from_file(&sessions_row("error", false), false).state, "failed");
    }

    fn sessions_row(status: &str, archived: bool) -> SessionRow {
        SessionRow {
            id: "a".into(),
            name: None,
            repo: None,
            repo_path: None,
            cwd: None,
            branch: None,
            model: None,
            provider: None,
            account: None,
            effort: None,
            status: status.into(),
            archived,
            created_at: 0,
            last_activity_at: None,
            archived_at: None,
            user_messages: None,
            messages: None,
            schedule: None,
            pr: None,
            cost: None,
            prompt: None,
            details_available: false,
        }
    }
}
