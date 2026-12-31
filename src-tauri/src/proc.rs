//! Shared process-spawning helpers. Centralizes the Windows CREATE_NO_WINDOW
//! flag, output capture, and success/stderr error mapping so call sites don't
//! copy-paste the ceremony.
#![allow(dead_code)]

use std::path::Path;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Captured output of a finished process.
pub struct ProcOutput {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

fn to_output(output: std::process::Output) -> ProcOutput {
    ProcOutput {
        success: output.status.success(),
        code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
    }
}

/// Run a program synchronously with hidden window, capturing output.
pub fn run_program(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
) -> Result<ProcOutput, String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.output()
        .map(to_output)
        .map_err(|e| format!("Failed to run {}: {}", program, e))
}

/// Run `git <args>` in `repo_path`; returns trimmed stdout on success, trimmed
/// stderr as the error on failure.
pub fn run_git(repo_path: &str, args: &[&str]) -> Result<String, String> {
    let out = run_program("git", args, Some(Path::new(repo_path)))
        .map_err(|e| format!("Failed to run git: {}", e))?;
    git_result(args, out)
}

fn git_result(args: &[&str], out: ProcOutput) -> Result<String, String> {
    if out.success {
        Ok(out.stdout.trim().to_string())
    } else {
        let err = out.stderr.trim();
        if err.is_empty() {
            Err(format!("git {} failed (exit {:?})", args.join(" "), out.code))
        } else {
            Err(err.to_string())
        }
    }
}

/// [`run_git`] for read-only polling nobody waits for:
/// - below normal priority, so it yields to whatever the user is doing;
/// - `--no-optional-locks`, so it never holds `index.lock` while an agent commits;
/// - on Windows, Git's real executable instead of the `cmd\\git.exe` launcher, which
///   only starts the real one: one process less per call for the virus scanner to check.
pub fn run_git_background(repo_path: &str, args: &[&str]) -> Result<String, String> {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        let mut cmd = match &*REAL_GIT {
            Some((exe, path)) => {
                let mut cmd = std::process::Command::new(exe);
                cmd.env("PATH", path);
                cmd
            }
            None => std::process::Command::new("git"),
        };
        cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = std::process::Command::new("git");

    let out = cmd
        .arg("--no-optional-locks")
        .args(args)
        .current_dir(repo_path)
        .output()
        .map(to_output)
        .map_err(|e| format!("Failed to run git: {}", e))?;
    git_result(args, out)
}

/// Git for Windows' real `git.exe` behind the launcher on PATH, with the PATH the
/// launcher would give it (clean filters such as git-lfs are found through it).
/// `None` when the git on PATH is not laid out that way.
#[cfg(windows)]
static REAL_GIT: std::sync::LazyLock<Option<(std::path::PathBuf, std::ffi::OsString)>> =
    std::sync::LazyLock::new(|| {
        let path = std::env::var_os("PATH")?;
        let launcher_dir = std::env::split_paths(&path).find(|dir| dir.join("git.exe").is_file())?;
        if !launcher_dir.file_name()?.eq_ignore_ascii_case("cmd") {
            return None;
        }
        let root = launcher_dir.parent()?;
        let bin = ["mingw64", "clangarm64", "mingw32"]
            .iter()
            .map(|arch| root.join(arch).join("bin"))
            .find(|bin| bin.join("git.exe").is_file())?;
        let dirs = [bin.clone(), root.join("usr").join("bin")];
        let path = std::env::join_paths(dirs.into_iter().chain(std::env::split_paths(&path))).ok()?;
        Some((bin.join("git.exe"), path))
    });

/// Run a program asynchronously (tokio) with hidden window, capturing output.
pub async fn run_command_async(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    env: &[(String, String)],
) -> Result<ProcOutput, String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.output()
        .await
        .map(to_output)
        .map_err(|e| format!("Failed to run {}: {}", program, e))
}

/// Run a shell command string via `cmd /C` (Windows) or `sh -c` (elsewhere),
/// asynchronously, capturing output.
pub async fn run_shell_async(cwd: &Path, command: &str) -> Result<ProcOutput, String> {
    #[cfg(windows)]
    let (program, flag) = ("cmd", "/C");
    #[cfg(not(windows))]
    let (program, flag) = ("sh", "-c");
    run_command_async(
        program,
        &[flag.to_string(), command.to_string()],
        Some(cwd),
        &[],
    )
    .await
}

/// Synchronous variant of [`run_shell_async`].
pub fn run_shell(cwd: &Path, command: &str) -> Result<ProcOutput, String> {
    #[cfg(windows)]
    let (program, flag) = ("cmd", "/C");
    #[cfg(not(windows))]
    let (program, flag) = ("sh", "-c");
    run_program(program, &[flag, command], Some(cwd))
}
