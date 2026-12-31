use crate::commands::usage_cmds::UsageStatsState;
use crate::config::AppConfig;
use crate::git::{
    BranchCleanupResult, GitManager, WorkingTreeState, WorktreeCreationResult, WorktreeInfo,
    WorktreeSetupStepResult,
};
use parking_lot::Mutex;
use std::collections::HashMap;
use tauri::{AppHandle, State};

type ConfigState = Mutex<AppConfig>;

/// List all worktrees for a repository
#[tauri::command]
pub fn list_git_worktrees(repo_path: String) -> Result<Vec<WorktreeInfo>, String> {
    GitManager::list_worktrees(&repo_path)
}

/// Count uncommitted changed files in a repo/worktree (working-tree changes,
/// like VS Code). Returns 0 when the path is not a git repo or has no changes.
/// Runs at low priority (badges).
#[tauri::command]
pub async fn get_git_changed_count(repo_path: String) -> Result<usize, String> {
    tokio::task::spawn_blocking(move || GitManager::count_changed_files_background(&repo_path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Existing worktree paths (main first) per repository path, read from git's files
/// without starting a process. For the changed-file badges.
#[tauri::command]
pub async fn list_worktree_paths(
    repo_paths: Vec<String>,
) -> Result<HashMap<String, Vec<String>>, String> {
    tokio::task::spawn_blocking(move || {
        repo_paths
            .into_iter()
            .map(|repo| {
                let worktrees = GitManager::worktree_paths(&repo);
                (repo, worktrees)
            })
            .collect()
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))
}

/// Uncommitted changes + unpushed commits for a repo/worktree. Used to warn
/// before merging a PR that would not include the user's local work.
#[tauri::command]
pub async fn get_git_working_tree_state(repo_path: String) -> Result<WorkingTreeState, String> {
    tokio::task::spawn_blocking(move || GitManager::working_tree_state(&repo_path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Detect the default remote branch of a repo (e.g. "origin/main").
#[tauri::command]
pub async fn get_git_default_branch(repo_path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || GitManager::get_default_remote_branch(&repo_path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Clean up after a merged PR: remove the session's worktree (when given),
/// delete the local branch, best-effort delete the remote branch. Errors when
/// unsafe (uncommitted changes, unpushed commits, default branch).
#[tauri::command]
pub async fn cleanup_merged_branch(
    repo_path: String,
    branch: String,
    worktree_path: Option<String>,
) -> Result<BranchCleanupResult, String> {
    tokio::task::spawn_blocking(move || {
        GitManager::cleanup_merged_branch(&repo_path, &branch, worktree_path.as_deref())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Create a new worktree with full setup (copy files, run post-create commands)
#[tauri::command]
pub async fn create_git_worktree_with_setup(
    repo_path: String,
    branch_name: String,
    worktree_path: Option<String>,
    copy_files: Vec<String>,
    post_create_commands: Vec<String>,
    base_branch: Option<String>,
) -> Result<WorktreeCreationResult, String> {
    // Run in a blocking task since git operations and shell commands are blocking
    tokio::task::spawn_blocking(move || {
        GitManager::create_worktree_with_setup(
            &repo_path,
            &branch_name,
            worktree_path.as_deref(),
            &copy_files,
            &post_create_commands,
            base_branch.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Create a new worktree without post-setup (copy files / commands)
#[tauri::command]
pub async fn create_git_worktree_only(
    repo_path: String,
    branch_name: String,
    worktree_path: Option<String>,
    base_branch: Option<String>,
) -> Result<WorktreeCreationResult, String> {
    tokio::task::spawn_blocking(move || {
        GitManager::create_worktree_only(&repo_path, &branch_name, worktree_path.as_deref(), base_branch.as_deref())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Run post-setup on an existing worktree (copy files, run commands)
#[tauri::command]
pub async fn run_worktree_post_setup(
    repo_path: String,
    worktree_path: String,
    copy_files: Vec<String>,
    post_create_commands: Vec<String>,
) -> Result<Vec<WorktreeSetupStepResult>, String> {
    Ok(tokio::task::spawn_blocking(move || {
        GitManager::run_worktree_post_setup(&repo_path, &worktree_path, &copy_files, &post_create_commands)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?)
}

/// Generate a branch name for a new worktree using LLM (with fallback)
#[tauri::command]
pub async fn generate_worktree_branch_name(
    app: AppHandle,
    config: State<'_, ConfigState>,
    stats: State<'_, UsageStatsState>,
    prompt: String,
    repo_path: String,
) -> Result<String, String> {
    let cfg = config.lock().clone();

    // Check if LLM branch naming is enabled
    if !cfg.llm.features.generate_branch_names {
        return Ok(GitManager::generate_unique_branch_name(&prompt, &repo_path));
    }

    // Get existing branches to avoid conflicts
    let existing_branches = GitManager::list_branches(&repo_path).unwrap_or_default();

    // Try LLM-generated name first. `router_from_config` errors when no profile
    // has a usable key (falls through to the fallback); Local profiles allow an
    // empty key.
    if cfg.llm.enabled {
        if let Ok(router) =
            crate::llm::router_from_config(&app, &cfg, crate::llm::LlmFeature::BranchName)
        {
            // Truncate prompt to 10k chars (char-safe) for branch naming.
            let truncated_prompt = crate::util::truncate_chars(&prompt, 10000);

            match router
                .generate_branch_name_with_usage(&truncated_prompt, &existing_branches)
                .await
            {
                Ok(result) => {
                    // Track LLM usage
                    let mut s = stats.lock();
                    s.track_llm_token_usage(
                        "branch_name",
                        result.usage.input_tokens,
                        result.usage.output_tokens,
                    );
                    let _ = s.save();

                    let name = result.data.branch_name;

                    // Validate the name: must be non-empty, no spaces, reasonable length
                    if !name.is_empty()
                        && !name.contains(' ')
                        && name.len() <= 80
                        && !existing_branches.contains(&name)
                    {
                        return Ok(name);
                    }
                    // If LLM returned something invalid, fall through to fallback
                }
                Err(e) => {
                    log::error!("[git] LLM branch name generation failed: {}", e);
                    // Fall through to fallback
                }
            }
        }
    }

    // Fallback: auto-generated name
    Ok(GitManager::generate_unique_branch_name(&prompt, &repo_path))
}

/// Known install locations of VS Code's `code.cmd` launcher on Windows.
///
/// `code` is a batch script that only resolves by bare name when VS Code's
/// `bin` directory is on PATH. A GUI process cannot rely on that (per-user
/// installs are not on the machine PATH, and an app started before VS Code was
/// installed inherits a stale PATH) — which is why "Open in VS Code" works only
/// sometimes. We resolve the full path explicitly and fall back to a bare PATH
/// lookup only if none of the standard locations exist.
#[cfg(windows)]
fn windows_vscode_cmd() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        roots.push(PathBuf::from(local).join("Programs"));
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        roots.push(PathBuf::from(pf));
    }
    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        roots.push(PathBuf::from(pf86));
    }

    for root in roots {
        for edition in ["Microsoft VS Code", "Microsoft VS Code Insiders"] {
            let candidate = root.join(edition).join("bin").join("code.cmd");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }

    None
}

/// Open a path in VS Code
#[tauri::command]
pub fn open_in_vscode(path: String) -> Result<(), String> {
    use std::process::Command;

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        // Prefer the resolved full path to code.cmd. Rust spawns `.cmd` files
        // through cmd.exe with correct argument escaping, so a path with spaces
        // (in either the launcher or the target) is handled for us.
        if let Some(code_cmd) = windows_vscode_cmd() {
            Command::new(code_cmd)
                .arg(&path)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("Failed to open VS Code: {}", e))?;
        } else {
            // Last resort: assume `code` is on PATH.
            Command::new("cmd")
                .args(["/c", "code", &path])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| {
                    format!(
                        "Failed to open VS Code (couldn't locate code.cmd and `code` is not on PATH): {}",
                        e
                    )
                })?;
        }
    }

    #[cfg(not(windows))]
    {
        Command::new("code")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("Failed to open VS Code: {}", e))?;
    }

    Ok(())
}

/// Open a terminal at a specific path
#[tauri::command]
pub fn open_in_terminal(path: String) -> Result<(), String> {
    use std::process::Command;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new("cmd")
            .args(["/c", "start", "cmd", "/k", &format!("cd /d \"{}\"", path)])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("Failed to open terminal: {}", e))?;
    }

    #[cfg(target_os = "macos")]
    {
        let script = format!(
            r#"tell application "Terminal"
                activate
                do script "cd '{}'"
            end tell"#,
            path.replace("'", "'\\''")
        );
        Command::new("osascript")
            .args(["-e", &script])
            .spawn()
            .map_err(|e| format!("Failed to open terminal: {}", e))?;
    }

    #[cfg(target_os = "linux")]
    {
        let xterm_cmd = format!("cd '{}' && bash", path);
        let terminals = [
            ("gnome-terminal", vec!["--working-directory", &path]),
            ("konsole", vec!["--workdir", &path]),
            ("xfce4-terminal", vec!["--working-directory", &path]),
            ("xterm", vec!["-e", &xterm_cmd]),
        ];

        let mut launched = false;
        for (term, args) in terminals {
            if Command::new(term).args(&args).spawn().is_ok() {
                launched = true;
                break;
            }
        }

        if !launched {
            return Err(
                "No supported terminal emulator found (tried gnome-terminal, konsole, xfce4-terminal, xterm)"
                    .to_string(),
            );
        }
    }

    Ok(())
}

/// Open a local file or folder linked from agent markdown with its default app.
/// `path` is a markdown link target (`report.html`, `src/a.ts#L12`,
/// `file:///C:/x.html`, `C:\x.html`); relative targets resolve against `base`
/// (the session's cwd). Goes through the Rust opener API because the JS
/// `opener:default` scope doesn't allow arbitrary paths.
#[tauri::command]
pub fn open_local_path(
    app: tauri::AppHandle,
    path: String,
    base: Option<String>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let resolved = resolve_link_path(&path, base.as_deref())
        .ok_or_else(|| format!("File not found: {}", path))?;
    app.opener()
        .open_path(resolved.to_string_lossy(), None::<&str>)
        .map_err(|e| format!("Failed to open {}: {}", resolved.display(), e))
}

fn resolve_link_path(link: &str, base: Option<&str>) -> Option<std::path::PathBuf> {
    use std::path::{Path, PathBuf};

    let mut s = link.trim();
    if let Some(rest) = s.strip_prefix("file://") {
        s = rest;
    }
    // Drop `#L12` fragments and `?query` suffixes.
    let s = s.split(['#', '?']).next().unwrap_or(s);
    let decoded = percent_decode(s);
    let mut s = decoded.as_str();
    // `file:///C:/x` leaves `/C:/x`.
    if s.len() >= 3 && s.starts_with('/') && s.as_bytes()[2] == b':' {
        s = &s[1..];
    }

    let candidate = |p: &str| -> Option<PathBuf> {
        let p = Path::new(p);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            Path::new(base?).join(p)
        };
        full.exists().then_some(full)
    };

    candidate(s).or_else(|| {
        // `src/a.ts:12` / `src/a.ts:12:4` line suffixes.
        let trimmed = s.trim_end_matches(|c: char| c.is_ascii_digit() || c == ':');
        (trimmed != s && !trimmed.is_empty()).then(|| candidate(trimmed)).flatten()
    })
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(b) = u8::from_str_radix(hex, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Open a file explorer at a specific path
#[tauri::command]
pub fn open_in_explorer(path: String) -> Result<(), String> {
    use std::process::Command;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new("explorer")
            .arg(&path)
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("Failed to open explorer: {}", e))?;
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {}", e))?;
    }

    #[cfg(target_os = "linux")]
    {
        let openers = ["xdg-open", "nautilus", "dolphin", "thunar", "nemo"];
        let mut launched = false;
        for opener in openers {
            if Command::new(opener).arg(&path).spawn().is_ok() {
                launched = true;
                break;
            }
        }
        if !launched {
            return Err("No supported file manager found".to_string());
        }
    }

    Ok(())
}
