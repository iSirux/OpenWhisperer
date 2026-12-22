//! Application configuration: the `AppConfig` aggregate, its schema submodules,
//! load/save with atomic persistence, and versioned migrations.
//!
//! The schema types are split across submodules for maintainability but every
//! public type is re-exported here, so external code can keep using
//! `crate::config::TypeName` unchanged.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub mod accounts;
pub mod audio;
pub mod hotkeys;
pub mod llm;
pub mod local_llm;
pub mod mcp;
pub mod meeting;
pub mod migration;
pub mod provider;
pub mod realtime;
pub mod repo;
pub mod sequences;
pub mod ui;
pub mod validation;
pub mod whisper;

// Re-export all schema types so `crate::config::X` paths keep working.
pub use accounts::*;
pub use audio::*;
pub use hotkeys::*;
pub use llm::*;
pub use local_llm::*;
pub use mcp::*;
pub use meeting::*;
pub use provider::*;
pub use realtime::*;
pub use repo::*;
pub use sequences::*;
pub use ui::*;
pub use validation::*;
pub use whisper::*;

// UsageStats and its telemetry types now live in a dedicated top-level module,
// re-exported here for path compatibility (`crate::config::UsageStats`, etc.).
// The sub-stats types are re-exported for external path compat even though the
// crate currently only references them via the `UsageStats` aggregate.
#[allow(unused_imports)]
pub use crate::usage_stats::{
    DailyStats, LlmTokenStats, ModelUsageStats, RepoUsageStats, SessionStats, TokenStats,
    UsageStats,
};

use migration::CURRENT_CONFIG_VERSION;

/// Outcome of loading the config from disk.
///
/// `loaded_ok == false` means the app fell back to defaults and saves are
/// blocked (see `save_config`). The messages exist because `AppConfig::load()`
/// runs before the logger is initialized — the caller replays them into the
/// log (and surfaces them in the UI) once it can.
#[derive(Debug, Clone, Serialize)]
pub struct ConfigLoadReport {
    pub loaded_ok: bool,
    /// Fatal problem that forced the fallback to defaults.
    pub error: Option<String>,
    /// Non-fatal recovery notes (skipped repo entries, missing repo folders).
    pub warnings: Vec<String>,
}

impl ConfigLoadReport {
    fn ok() -> Self {
        Self {
            loaded_ok: true,
            error: None,
            warnings: Vec::new(),
        }
    }

    fn failed(error: String) -> Self {
        Self {
            loaded_ok: false,
            error: Some(error),
            warnings: Vec::new(),
        }
    }
}

/// Shared default helper used by many config structs.
pub(crate) fn default_true() -> bool {
    true
}

/// @deprecated Legacy GitConfig kept only for deserialization of old configs.
/// New worktree settings are per-repo on `RepoConfig`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GitConfig {
    #[serde(default)]
    pub create_branch: bool,
    #[serde(default)]
    pub auto_merge: bool,
    #[serde(default)]
    pub create_pr: bool,
    #[serde(default)]
    pub use_worktrees: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    /// Schema version for linear migrations. Missing (legacy files) deserializes
    /// to 0, which triggers the migration ladder at load time.
    #[serde(default)]
    pub config_version: u32,
    #[serde(default)]
    pub whisper: WhisperConfig,
    /// Real-time transcription config. On-disk key `realtime` (was `vosk`
    /// before the v4 migration; `RealtimeConfig` still holds the Vosk
    /// provider's own endpoint/sample_rate/docker at the top level).
    #[serde(default, alias = "vosk")]
    pub realtime: RealtimeConfig,
    /// @deprecated Legacy git settings; superseded by per-repo worktree config.
    /// Kept (as a default field) only so old configs round-trip.
    #[serde(default)]
    pub git: GitConfig,
    #[serde(default)]
    pub hotkeys: HotkeyConfig,
    /// Per-hotkey enabled/disabled toggles
    #[serde(default)]
    pub hotkeys_enabled: HotkeyEnabledConfig,
    #[serde(default)]
    pub overlay: OverlayConfig,
    #[serde(default)]
    pub audio: AudioConfig,
    #[serde(default)]
    pub repos: Vec<RepoConfig>,
    /// Registered agent accounts (multi-account / multi-boxing). Always holds
    /// the two machine-login accounts `default-claude` / `default-openai`
    /// (seeded by migration v11→v12, re-ensured on load and save).
    #[serde(default)]
    pub accounts: Vec<AgentAccount>,
    /// Auto-pick a new session's account by usage pace. Missing on legacy
    /// configs deserializes to `Off`, so no migration is needed.
    #[serde(default)]
    pub account_auto_select: AccountAutoSelect,
    #[serde(default)]
    pub active_repo_index: usize,
    /// When true, repo is auto-selected based on prompt content (if Gemini auto_select_repo is enabled)
    #[serde(default)]
    pub auto_repo_mode: bool,
    #[serde(default = "default_model")]
    pub default_model: String,
    #[serde(default = "default_effort_level", alias = "default_thinking_level")]
    pub default_effort_level: EffortLevel,
    #[serde(default = "default_enabled_models")]
    pub enabled_models: Vec<String>,
    /// OpenAI Codex mode used when sdk_provider is OpenAI
    #[serde(default, alias = "openai_terminal_mode")]
    pub codex_mode: CodexMode,
    /// SDK provider for the main coding agent (Claude or OpenAI Codex)
    #[serde(default)]
    pub sdk_provider: SdkProvider,
    /// Which SDK providers are surfaced in the UI (chosen during onboarding)
    #[serde(default)]
    pub enabled_providers: EnabledProviders,
    /// Whether the first-run onboarding wizard has been completed (or skipped).
    /// Existing configs are stamped `true` by the v2→v3 migration so only truly
    /// fresh installs see the wizard.
    #[serde(default)]
    pub onboarding_completed: bool,
    /// Default OpenAI model for Codex SDK sessions
    #[serde(default = "default_openai_model")]
    pub openai_model: String,
    /// Which OpenAI models are shown in the selector
    #[serde(default = "default_enabled_openai_models")]
    pub enabled_openai_models: Vec<String>,
    /// OpenAI authentication method (OAuth via Codex CLI or API key)
    #[serde(default)]
    pub openai_auth_method: OpenAiAuthMethod,
    /// Claude authentication method (OAuth via Claude CLI or API key)
    #[serde(default)]
    pub claude_auth_method: ClaudeAuthMethod,
    #[serde(default)]
    pub skip_permissions: bool,
    /// Claude-only: permission mode for new interactive Claude sessions.
    /// Defaults to `AcceptEdits` (current behavior). `Auto` opts into the SDK's
    /// research-preview AI-classified permission mode. Missing on legacy configs
    /// deserializes to the default, so no migration is needed.
    #[serde(default)]
    pub claude_permission_mode: ClaudePermissionMode,
    /// Codex-only: permission mode for new interactive Codex sessions.
    /// Defaults to `AutoApprove` (`approvalPolicy: "never"` with explicit
    /// `danger-full-access`, so Git metadata and other repo-local state remain
    /// writable without an impossible approval escalation).
    /// `Auto` opts into a workspace-write sandbox with on-request approvals.
    /// Missing on legacy configs deserializes to the default, so no migration.
    #[serde(default)]
    pub codex_permission_mode: CodexPermissionMode,
    /// Claude-only: default auto-compaction toggle for new sessions.
    /// When false, sidecar sets DISABLE_AUTO_COMPACT=1 (PCT_OVERRIDE cannot disable — it's clamped to ~83%).
    /// When true, no override is set; Claude's built-in default (~83.5%, 33K-token buffer) applies —
    /// that IS the optimum, since PCT_OVERRIDE is silently clamped to this default.
    #[serde(default = "default_autocompact_enabled")]
    pub default_autocompact_enabled: bool,
    #[serde(default)]
    pub theme: Theme,
    #[serde(default)]
    pub system: SystemConfig,
    #[serde(default)]
    pub show_branch_in_sessions: bool,
    #[serde(default)]
    pub session_persistence: SessionPersistenceConfig,
    #[serde(default)]
    pub session_sort_order: SessionSortOrder,
    #[serde(default = "default_mark_sessions_unread")]
    pub mark_sessions_unread: bool,
    #[serde(default = "default_show_latest_message_preview")]
    pub show_latest_message_preview: bool,
    #[serde(default = "default_show_session_summary")]
    pub show_session_summary: bool,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u32,
    #[serde(default = "default_session_prompt_rows")]
    pub session_prompt_rows: usize,
    #[serde(default = "default_session_response_rows")]
    pub session_response_rows: usize,
    #[serde(default)]
    pub sessions_view: SessionsViewConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_layout: Option<PaneLayoutConfig>,
    /// Folders in the repository rail
    #[serde(default)]
    pub repo_folders: Vec<RepoFolder>,
    #[serde(default)]
    pub tool_display_mode: ToolDisplayMode,
    #[serde(default, alias = "gemini")]
    pub llm: LlmConfig,
    /// In-app local LLM (llama.cpp server) managed by the one-click setup
    #[serde(default)]
    pub local_llm: LocalLlmConfig,
    /// MCP server configuration
    #[serde(default)]
    pub mcp: McpConfig,
    /// Sequence automation configuration
    #[serde(default)]
    pub sequences: SequenceConfig,
    /// Smart queue configuration (defer launches/prompts when rate-limited)
    #[serde(default)]
    pub queue: QueueConfig,
    /// Validation pipeline configuration (review/test/docs/lint/ship/ci)
    #[serde(default)]
    pub validation: ValidationConfig,
    /// Meeting mode (capture + transcription pipeline) configuration
    #[serde(default)]
    pub meeting: MeetingConfig,
    /// Inject a system message notifying agents that other agents may be working in parallel
    #[serde(default = "default_notify_parallel_agents")]
    pub notify_parallel_agents: bool,
    /// Automatically open a session's dock panel when its PR is detected or a
    /// validation run needs attention (gate / pass / fail). When off, the panels
    /// only open on explicit user action.
    #[serde(default = "default_true")]
    pub auto_open_session_panels: bool,
    /// User-defined quick action prompts shown in SDK sessions
    #[serde(default = "default_quick_actions")]
    pub quick_actions: Vec<String>,
    /// User-defined toggleable prompt chips appended to prompts before sending
    #[serde(default = "default_prompt_chips")]
    pub prompt_chips: Vec<String>,
    /// Background bash commands matching one of these patterns (case-insensitive,
    /// word-boundary substring) are treated as long-running servers: still shown
    /// as running, but never counted as pending work and never delaying completion
    #[serde(default = "default_server_command_patterns")]
    pub server_command_patterns: Vec<String>,
}

fn default_model() -> String {
    "claude-opus-5-6".to_string()
}

fn default_notify_parallel_agents() -> bool {
    true
}

fn default_quick_actions() -> Vec<String> {
    vec![
        "Go".to_string(),
        "Implement this".to_string(),
        "Fix the issues".to_string(),
        "Keep going".to_string(),
    ]
}

fn default_prompt_chips() -> Vec<String> {
    vec![
        "search web".to_string(),
        "scan codebase".to_string(),
        "brainstorm".to_string(),
    ]
}

fn default_server_command_patterns() -> Vec<String> {
    [
        "npm run dev",
        "npm start",
        "yarn dev",
        "yarn start",
        "pnpm dev",
        "pnpm start",
        "vite",
        "next dev",
        "nuxt dev",
        "astro dev",
        "ng serve",
        "expo start",
        "tauri dev",
        "tauri:dev",
        "cargo watch",
        "docker compose up",
        "docker-compose up",
        "http-server",
        "http.server",
        "flask run",
        "uvicorn",
        "rails server",
        "php -S",
        "nodemon",
        "webpack serve",
        "storybook",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

fn default_mark_sessions_unread() -> bool {
    true
}

fn default_show_latest_message_preview() -> bool {
    true
}

fn default_show_session_summary() -> bool {
    true
}

fn default_sidebar_width() -> u32 {
    256
}

fn default_session_prompt_rows() -> usize {
    2
}

fn default_session_response_rows() -> usize {
    2
}

fn default_effort_level() -> EffortLevel {
    EffortLevel::High
}

fn default_autocompact_enabled() -> bool {
    true
}

fn default_enabled_models() -> Vec<String> {
    vec![
        "claude-fable-5-2".to_string(),
        "claude-opus-5-6".to_string(),
        "claude-opus-5-5".to_string(),
        "claude-fable-5-1".to_string(),
        "claude-opus-5".to_string(),
    ]
}

/// Default Codex/OpenAI model. `pub(crate)` because the migration layer restores
/// it when `enabled_openai_models` is emptied by alias remapping.
pub(crate) fn default_openai_model() -> String {
    "gpt-6.1-terra".to_string()
}

fn default_enabled_openai_models() -> Vec<String> {
    vec![
        "gpt-6.1-sol".to_string(),
        "gpt-6.1-terra".to_string(),
        "gpt-6-astra".to_string(),
        "gpt-6-sol".to_string(),
        "gpt-6-luna".to_string(),
        "gpt-5.6-sol".to_string(),
        "gpt-5.6-terra".to_string(),
        "gpt-5.6-luna".to_string(),
    ]
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            // A freshly-constructed default is already at the current schema version,
            // so it saves without triggering migrations. (Missing-on-disk deserializes
            // to 0 via #[serde(default)], which is what drives the migration ladder.)
            config_version: CURRENT_CONFIG_VERSION,
            whisper: WhisperConfig::default(),
            realtime: RealtimeConfig::default(),
            git: GitConfig::default(),
            hotkeys: HotkeyConfig::default(),
            hotkeys_enabled: HotkeyEnabledConfig::default(),
            overlay: OverlayConfig::default(),
            audio: AudioConfig::default(),
            repos: vec![],
            accounts: vec![
                default_account_for(SdkProvider::Claude),
                default_account_for(SdkProvider::OpenAI),
            ],
            account_auto_select: AccountAutoSelect::default(),
            active_repo_index: 0,
            auto_repo_mode: false,
            default_model: default_model(),
            default_effort_level: default_effort_level(),
            enabled_models: default_enabled_models(),
            codex_mode: CodexMode::default(),
            sdk_provider: SdkProvider::default(),
            enabled_providers: EnabledProviders::default(),
            onboarding_completed: false,
            openai_model: default_openai_model(),
            enabled_openai_models: default_enabled_openai_models(),
            openai_auth_method: OpenAiAuthMethod::default(),
            claude_auth_method: ClaudeAuthMethod::default(),
            skip_permissions: false,
            claude_permission_mode: ClaudePermissionMode::default(),
            codex_permission_mode: CodexPermissionMode::default(),
            default_autocompact_enabled: default_autocompact_enabled(),
            theme: Theme::default(),
            system: SystemConfig::default(),
            show_branch_in_sessions: false,
            session_persistence: SessionPersistenceConfig::default(),
            session_sort_order: SessionSortOrder::default(),
            mark_sessions_unread: default_mark_sessions_unread(),
            show_latest_message_preview: default_show_latest_message_preview(),
            show_session_summary: default_show_session_summary(),
            sidebar_width: default_sidebar_width(),
            session_prompt_rows: default_session_prompt_rows(),
            session_response_rows: default_session_response_rows(),
            sessions_view: SessionsViewConfig::default(),
            pane_layout: None,
            repo_folders: Vec::new(),
            tool_display_mode: ToolDisplayMode::default(),
            llm: LlmConfig::default(),
            local_llm: LocalLlmConfig::default(),
            mcp: McpConfig::default(),
            sequences: SequenceConfig::default(),
            queue: QueueConfig::default(),
            validation: ValidationConfig::default(),
            meeting: MeetingConfig::default(),
            notify_parallel_agents: default_notify_parallel_agents(),
            auto_open_session_panels: true,
            quick_actions: default_quick_actions(),
            prompt_chips: default_prompt_chips(),
            server_command_patterns: default_server_command_patterns(),
        }
    }
}

impl AppConfig {
    pub fn config_dir() -> PathBuf {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("open-whisperer")
    }

    /// Data directory name used before the app was renamed from "Claude Whisperer".
    const LEGACY_DATA_DIR: &'static str = "claude-whisperer";
    /// Marker written into the current data dir once migration has run, so it runs once.
    const MIGRATION_MARKER: &'static str = ".migrated-from-claude-whisperer";

    /// One-time migration: move the pre-rename data directory contents into the current
    /// one so existing users keep their config, sessions, pile, usage, and legacy key file
    /// after the app was renamed to "OpenWhisperer".
    ///
    /// Idempotent: a marker file in the current dir prevents it from re-running. Only moves
    /// entries whose destination does not already exist, so it never clobbers newer data.
    ///
    /// Must run at the very start of app startup, before anything creates the new dir.
    pub fn migrate_legacy_data_dir() {
        let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
        let legacy = base.join(Self::LEGACY_DATA_DIR);
        let current = Self::config_dir();

        if !legacy.exists() {
            return;
        }
        // Already migrated once: don't touch anything again.
        if current.join(Self::MIGRATION_MARKER).exists() {
            return;
        }

        // Case 1: fresh target -> move the whole directory over.
        if !current.exists() {
            match std::fs::rename(&legacy, &current) {
                Ok(_) => {
                    log::info!("[migration] Renamed data dir {:?} -> {:?}", legacy, current);
                    Self::write_migration_marker(&current);
                    return;
                }
                Err(e) => {
                    // Fall through to per-entry merge (e.g. cross-device rename failure).
                    log::error!(
                        "[migration] Whole-dir rename {:?} -> {:?} failed ({}); merging per-entry",
                        legacy,
                        current,
                        e
                    );
                }
            }
        }

        // Case 2: target exists (or the rename above failed) -> move each missing entry.
        if let Err(e) = std::fs::create_dir_all(&current) {
            log::error!("[migration] Could not create {:?}: {}", current, e);
            return;
        }
        let entries = match std::fs::read_dir(&legacy) {
            Ok(e) => e,
            Err(e) => {
                log::error!("[migration] Could not read {:?}: {}", legacy, e);
                return;
            }
        };
        let mut moved = 0usize;
        for entry in entries.flatten() {
            let dest = current.join(entry.file_name());
            if dest.exists() {
                continue; // never clobber newer data already in the current dir
            }
            match std::fs::rename(entry.path(), &dest) {
                Ok(_) => moved += 1,
                Err(e) => log::error!(
                    "[migration] Failed to move {:?} -> {:?}: {}",
                    entry.path(),
                    dest,
                    e
                ),
            }
        }
        log::info!(
            "[migration] Merged {} legacy entrie(s) from {:?} into {:?}",
            moved,
            legacy,
            current
        );
        Self::write_migration_marker(&current);
    }

    fn write_migration_marker(current: &std::path::Path) {
        if let Err(e) = std::fs::write(current.join(Self::MIGRATION_MARKER), b"") {
            log::error!("[migration] Failed to write migration marker: {}", e);
        }
    }

    pub fn config_path() -> PathBuf {
        // Use separate config file for debug builds to avoid conflicts
        #[cfg(debug_assertions)]
        let filename = "config.dev.json";
        #[cfg(not(debug_assertions))]
        let filename = "config.json";

        Self::config_dir().join(filename)
    }

    /// Ensure all repos have unique IDs. Returns true if any were assigned.
    fn ensure_repo_ids(&mut self) -> bool {
        let mut changed = false;
        for repo in &mut self.repos {
            if repo.id.is_none() {
                repo.id = Some(uuid::Uuid::new_v4().to_string());
                changed = true;
            }
        }
        changed
    }

    /// Resolve which file to actually read config from, handling debug/release
    /// fallbacks and the legacy `config.dev` (extensionless) name. Returns `None`
    /// when there is no config file at all (caller should use defaults).
    fn resolve_load_path() -> Option<PathBuf> {
        let path = Self::config_path();
        if path.exists() {
            return Some(path);
        }

        #[cfg(debug_assertions)]
        {
            let legacy_debug_path = Self::config_dir().join("config.dev");
            if legacy_debug_path.exists() {
                log::error!(
                    "[config.load] Found legacy debug config at {:?}; attempting migration to {:?}",
                    legacy_debug_path,
                    path
                );
                return match std::fs::rename(&legacy_debug_path, &path) {
                    Ok(()) => Some(path),
                    Err(e) => {
                        log::error!(
                            "[config.load] Failed to migrate legacy debug config: {}. Loading legacy file directly.",
                            e
                        );
                        Some(legacy_debug_path)
                    }
                };
            }
            let release_path = Self::config_dir().join("config.json");
            if release_path.exists() {
                log::error!(
                    "[config.load] Debug config {:?} missing; loading {:?} instead.",
                    path,
                    release_path
                );
                return Some(release_path);
            }
        }

        None
    }

    /// Finalize a freshly-loaded config: assign missing repo IDs, stamp the current
    /// schema version, and persist if anything changed.
    fn finalize(mut self, mut changed: bool) -> Self {
        if self.ensure_repo_ids() {
            log::error!("[config.load] Assigned IDs to repos without IDs");
            changed = true;
        }
        if ensure_default_accounts(&mut self.accounts) {
            log::info!("[config.load] Restored the default agent accounts");
            changed = true;
        }
        if self.config_version != CURRENT_CONFIG_VERSION {
            self.config_version = CURRENT_CONFIG_VERSION;
            changed = true;
        }
        if changed {
            let _ = self.save();
        }
        self
    }

    /// Load config with graceful recovery.
    /// Returns the config plus a report of what happened. When the report's
    /// `loaded_ok` is false the config fell back to defaults entirely; individual
    /// invalid repo entries are dropped (with a warning) rather than failing the
    /// whole file.
    pub fn load() -> (Self, ConfigLoadReport) {
        // Clean up any leftover atomic-write temp files in the config dir.
        crate::persist::cleanup_tmp_files(&Self::config_dir());

        let Some(load_path) = Self::resolve_load_path() else {
            log::info!("[config.load] No config file found, using defaults");
            return (Self::default(), ConfigLoadReport::ok());
        };

        let content = match std::fs::read_to_string(&load_path) {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Failed to read config file {:?}: {}", load_path, e);
                log::error!("[config.load] {}", msg);
                return (Self::default(), ConfigLoadReport::failed(msg));
            }
        };

        // Parse to a Value first so migrations can run against the raw JSON.
        let mut value = match serde_json::from_str::<serde_json::Value>(&content) {
            Ok(v) => v,
            Err(e) => {
                let msg = format!("Config is not valid JSON: {}", e);
                log::error!("[config.load] {}. Falling back to defaults.", msg);
                return (Self::default(), ConfigLoadReport::failed(msg));
            }
        };

        let from_version = value
            .get("config_version")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;
        let migrated = migration::run_migrations(&mut value, from_version);

        let mut warnings = Vec::new();
        let config = match serde_json::from_value::<AppConfig>(value.clone()) {
            Ok(config) => config,
            Err(e) => {
                // A single malformed repo entry must not take the whole config
                // down: drop invalid entries and retry before giving up.
                match Self::recover_dropping_invalid_repos(value, &mut warnings) {
                    Some(config) => config,
                    None => {
                        let msg =
                            format!("Failed to deserialize config even after migrations: {}", e);
                        log::error!("[config.load] {}. Falling back to defaults.", msg);
                        return (Self::default(), ConfigLoadReport::failed(msg));
                    }
                }
            }
        };

        // A repo folder that no longer exists (moved/renamed on disk) is not an
        // error — surface it so the user can repoint the repo instead of hitting
        // mysterious git failures later.
        for repo in &config.repos {
            if !std::path::Path::new(&repo.path).exists() {
                warnings.push(format!(
                    "Repository '{}' points to a missing folder: {} (was it moved or renamed?)",
                    repo.name, repo.path
                ));
            }
        }

        log::info!(
            "[config.load] Config loaded successfully ({} repos, {} warnings)",
            config.repos.len(),
            warnings.len()
        );
        let config = config.finalize(migrated);
        (
            config,
            ConfigLoadReport {
                loaded_ok: true,
                error: None,
                warnings,
            },
        )
    }

    /// Retry deserialization after removing repo entries that individually fail
    /// to parse. Returns `None` when that still doesn't yield a valid config
    /// (i.e. the problem wasn't the repos). Dropped entries are appended to
    /// `warnings`; they are NOT saved back to disk here, so the on-disk file
    /// stays untouched until the user's next explicit settings save.
    fn recover_dropping_invalid_repos(
        mut value: serde_json::Value,
        warnings: &mut Vec<String>,
    ) -> Option<Self> {
        let repos = value.get_mut("repos")?.as_array_mut()?;
        let mut dropped = Vec::new();
        repos.retain(
            |item| match serde_json::from_value::<RepoConfig>(item.clone()) {
                Ok(_) => true,
                Err(e) => {
                    let label = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .or_else(|| item.get("path").and_then(|v| v.as_str()))
                        .unwrap_or("<unnamed>");
                    dropped.push(format!("Skipped invalid repository entry '{}': {}", label, e));
                    false
                }
            },
        );
        if dropped.is_empty() {
            return None;
        }

        match serde_json::from_value::<AppConfig>(value) {
            Ok(config) => {
                for msg in &dropped {
                    log::warn!("[config.load] {}", msg);
                }
                warnings.append(&mut dropped);
                Some(config)
            }
            Err(_) => None,
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let path = Self::config_path();
        log::info!(
            "[config.save] Writing config to {:?} (repos count: {})",
            path,
            self.repos.len()
        );
        // Atomic write with a rolling backup set (via the shared persist helper).
        crate::persist::save_json_atomic(&path, self, "config", CONFIG_BACKUPS)
    }

    pub fn get_active_repo(&self) -> Option<&RepoConfig> {
        self.repos.get(self.active_repo_index).filter(|r| r.active)
    }

}

/// Number of rolling `.bakN` backups kept alongside `config.json`.
const CONFIG_BACKUPS: usize = 3;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_valid_names_include_all_variants() {
        let names = Theme::valid_names();
        assert!(names.contains(&"Midnight".to_string()));
        assert!(names.contains(&"Aurora".to_string()));
        assert!(names.contains(&"Latte".to_string()));
        // Old dropped names must NOT be present (they were the source of the C3 bug).
        assert!(!names.contains(&"Snow".to_string()));
        assert!(!names.contains(&"Sand".to_string()));
    }

    #[test]
    fn legacy_config_without_version_migrates() {
        // Build a config value that looks like an old on-disk file: no config_version,
        // an unknown theme, and a deprecated Gemini model.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.remove("config_version");
        obj.insert(
            "theme".to_string(),
            serde_json::Value::String("Snow".to_string()),
        );
        // Shape the LLM object like a real legacy (pre-profiles) file: strip the
        // new profiles/chains and point it at a deprecated Gemini model so both
        // the model remap (v0->v1) and the profile fold (v6->v7) are exercised.
        if let Some(serde_json::Value::Object(llm)) = obj.get_mut("llm") {
            llm.remove("profiles");
            llm.remove("fast_chain");
            llm.remove("quality_chain");
            llm.insert(
                "provider".to_string(),
                serde_json::Value::String("Gemini".to_string()),
            );
            llm.insert(
                "model".to_string(),
                serde_json::Value::String("gemini-2.0-flash".to_string()),
            );
        }

        let from_version = value
            .get("config_version")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;
        assert_eq!(from_version, 0, "legacy file should parse as version 0");

        let ran = migration::run_migrations(&mut value, from_version);
        assert!(ran, "migrations should run for a version-0 config");

        let config: AppConfig = serde_json::from_value(value).unwrap();
        // Unknown theme was reset to the default.
        assert_eq!(config.theme, Theme::Midnight);
        // Deprecated Gemini model was remapped, then folded into the default
        // profile by the v6->v7 migration.
        assert_eq!(config.llm.profiles.len(), 1);
        assert_eq!(config.llm.profiles[0].model, "gemini-3.1-flash-lite");
        assert_eq!(config.llm.profiles[0].provider, LlmProvider::Gemini);
    }

    #[test]
    fn migration_marks_existing_configs_onboarded() {
        // A config already on disk (any version < current) belongs to an
        // existing user and must never see the onboarding wizard.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(2));
        obj.remove("onboarding_completed");

        migration::run_migrations(&mut value, 2);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert!(config.onboarding_completed);

        // A fresh default (no file on disk) still starts un-onboarded.
        assert!(!AppConfig::default().onboarding_completed);
    }

    #[test]
    fn migration_renames_vosk_key_to_realtime() {
        // Pre-v4 configs stored the realtime transcription config under `vosk`.
        // The v3->v4 migration must move that object to `realtime` without losing
        // the user's settings.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(3));

        // Rehome the realtime config under the legacy `vosk` key with a
        // distinctive endpoint we can assert survived the move.
        let mut realtime = obj.remove("realtime").expect("default has realtime");
        realtime
            .as_object_mut()
            .unwrap()
            .insert("endpoint".to_string(), serde_json::json!("ws://legacy:9999"));
        obj.insert("vosk".to_string(), realtime);

        migration::run_migrations(&mut value, 3);

        // The legacy key is gone and the value landed under `realtime`.
        assert!(value.get("vosk").is_none());
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(config.realtime.endpoint, "ws://legacy:9999");
    }

    #[test]
    fn migration_adds_validation_config() {
        // A pre-v5 config with no `validation` key must gain a default one after
        // migrations, and deserialize cleanly.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(4));
        obj.remove("validation");

        migration::run_migrations(&mut value, 4);
        assert!(value.get("validation").is_some());
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(config.validation.default_steps, vec!["review", "test", "lint"]);
        assert_eq!(config.validation.auto_fix_limit("test"), 2);
    }

    #[test]
    fn migration_prepends_go_quick_action() {
        // A pre-v6 config gains the "Go" quick action at the front, preserving
        // the user's existing actions.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(5));
        obj.insert(
            "quick_actions".to_string(),
            serde_json::json!(["Fix the issues", "Keep going"]),
        );

        migration::run_migrations(&mut value, 5);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.quick_actions,
            vec!["Go", "Fix the issues", "Keep going"]
        );
    }

    #[test]
    fn migration_go_quick_action_is_idempotent() {
        // A config that already has a "Go" action (any casing) is left untouched
        // so re-running the migration never duplicates it.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(5));
        obj.insert(
            "quick_actions".to_string(),
            serde_json::json!(["Implement this", "go"]),
        );

        migration::run_migrations(&mut value, 5);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(config.quick_actions, vec!["Implement this", "go"]);
    }

    #[test]
    fn migration_converts_llm_to_profiles() {
        // A pre-v7 config with legacy single-provider llm fields must become a
        // single "default" profile, seed both routing chains, and drop the
        // legacy top-level keys.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(6));

        // Replace the (new-shaped) default llm object with a legacy-shaped one.
        obj.insert(
            "llm".to_string(),
            serde_json::json!({
                "enabled": true,
                "provider": "Gemini",
                "model": "gemini-3.5-flash",
                "endpoint": null,
                "auto_model": false,
                "model_priority": "accuracy",
            }),
        );

        migration::run_migrations(&mut value, 6);

        // The legacy keys are gone from the raw llm object.
        let llm_val = value.get("llm").and_then(|v| v.as_object()).unwrap();
        assert!(llm_val.get("provider").is_none());
        assert!(llm_val.get("model").is_none());
        assert!(llm_val.get("endpoint").is_none());
        assert!(llm_val.get("auto_model").is_none());
        assert!(llm_val.get("model_priority").is_none());

        // And the migrated config deserializes with the expected profile + chains.
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert!(config.llm.enabled);
        assert_eq!(config.llm.profiles.len(), 1);
        let p = &config.llm.profiles[0];
        assert_eq!(p.id, "default");
        assert_eq!(p.label, "Default");
        assert_eq!(p.provider, LlmProvider::Gemini);
        assert_eq!(p.model, "gemini-3.5-flash");
        assert_eq!(p.endpoint, None);
        assert!(!p.auto_model);
        assert_eq!(p.model_priority, LlmModelPriority::Accuracy);
        assert_eq!(config.llm.fast_chain, vec!["default".to_string()]);
        assert_eq!(config.llm.quality_chain, vec!["default".to_string()]);
    }

    #[test]
    fn migration_surfaces_fable_5_1() {
        // A pre-v8 config gains Fable 5.1 at the front of the model selector
        // without losing (or reordering) the rest of the user's selection.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(7));
        obj.insert(
            "enabled_models".to_string(),
            serde_json::json!(["claude-opus-5", "claude-sonnet-5"]),
        );

        migration::run_migrations(&mut value, 7);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        // v9 -> v10 later prepends Opus 5.5 to the same list.
        assert_eq!(
            config.enabled_models,
            vec![
                "claude-opus-5-5",
                "claude-fable-5-1",
                "claude-opus-5",
                "claude-sonnet-5"
            ]
        );
    }

    #[test]
    fn migration_fable_5_1_is_not_duplicated() {
        // Re-running the migration over a config that already lists Fable 5.1
        // must not add a second entry.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(7));
        obj.insert(
            "enabled_models".to_string(),
            serde_json::json!(["claude-opus-5", "claude-fable-5-1"]),
        );

        migration::run_migrations(&mut value, 7);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_models,
            vec!["claude-opus-5-5", "claude-fable-5-1", "claude-opus-5"]
        );
    }

    #[test]
    fn migration_surfaces_opus_5_5() {
        // A pre-v10 config gains Opus 5.5 at the front of the model selector
        // without losing the rest of the selection or having its chosen
        // default model swapped out (Opus 5.5 deprecates nothing).
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(9));
        obj.insert(
            "default_model".to_string(),
            serde_json::json!("claude-opus-5"),
        );
        obj.insert(
            "enabled_models".to_string(),
            serde_json::json!(["claude-opus-5", "claude-sonnet-5"]),
        );

        migration::run_migrations(&mut value, 9);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_models,
            vec!["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5"]
        );
        assert_eq!(config.default_model, "claude-opus-5");
    }

    #[test]
    fn migration_opus_5_5_is_not_duplicated() {
        // Re-running the migration over a config that already lists Opus 5.5
        // must not add a second entry.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(9));
        obj.insert(
            "enabled_models".to_string(),
            serde_json::json!(["claude-opus-5", "claude-opus-5-5"]),
        );

        migration::run_migrations(&mut value, 9);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_models,
            vec!["claude-opus-5-5", "claude-opus-5"]
        );
    }

    #[test]
    fn migration_surfaces_gpt_6_astra() {
        // A pre-v9 config gains GPT-6 Astra at the front of the Codex model
        // selector, keeps the rest of the selection, and does not have its
        // chosen default model swapped out (Astra deprecates nothing).
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(8));
        obj.insert("openai_model".to_string(), serde_json::json!("gpt-5.6-luna"));
        obj.insert(
            "enabled_openai_models".to_string(),
            serde_json::json!(["gpt-5.6-terra", "gpt-5.6-luna"]),
        );

        migration::run_migrations(&mut value, 8);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_openai_models,
            vec![
                "gpt-6-sol",
                "gpt-6-luna",
                "gpt-6-astra",
                "gpt-5.6-terra",
                "gpt-5.6-luna"
            ]
        );
        assert_eq!(config.openai_model, "gpt-5.6-luna");
    }

    #[test]
    fn migration_gpt_6_astra_is_not_duplicated() {
        // Re-running the migration over a config that already lists Astra must
        // not add a second entry.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(8));
        obj.insert(
            "enabled_openai_models".to_string(),
            serde_json::json!(["gpt-5.6-terra", "gpt-6-astra"]),
        );

        migration::run_migrations(&mut value, 8);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_openai_models,
            vec!["gpt-6-sol", "gpt-6-luna", "gpt-6-astra", "gpt-5.6-terra"]
        );
    }

    #[test]
    fn migration_surfaces_gpt_6_sol_and_luna() {
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(10));
        obj.insert("openai_model".to_string(), serde_json::json!("gpt-6-astra"));
        obj.insert(
            "enabled_openai_models".to_string(),
            serde_json::json!(["gpt-6-astra", "gpt-5.6-terra"]),
        );

        migration::run_migrations(&mut value, 10);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_openai_models,
            vec!["gpt-6-sol", "gpt-6-luna", "gpt-6-astra", "gpt-5.6-terra"]
        );
        assert_eq!(config.openai_model, "gpt-6-astra");
    }

    #[test]
    fn migration_gpt_6_sol_and_luna_are_not_duplicated() {
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(10));
        obj.insert(
            "enabled_openai_models".to_string(),
            serde_json::json!(["gpt-6-luna", "gpt-6-astra", "gpt-6-sol"]),
        );

        migration::run_migrations(&mut value, 10);
        let config: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(
            config.enabled_openai_models,
            vec!["gpt-6-sol", "gpt-6-luna", "gpt-6-astra"]
        );
    }

    #[test]
    fn migration_seeds_default_accounts_before_existing_ones() {
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        let obj = value.as_object_mut().unwrap();
        obj.insert("config_version".to_string(), serde_json::json!(11));
        obj.insert(
            "accounts".to_string(),
            serde_json::json!([{
                "id": "acct-work",
                "label": "Work",
                "color": "#ec4899",
                "provider": "Claude",
                "config_dir": "/tmp/work"
            }]),
        );

        migration::run_migrations(&mut value, 11);
        let config: AppConfig = serde_json::from_value(value.clone()).unwrap();
        let ids: Vec<&str> = config.accounts.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec![DEFAULT_CLAUDE_ACCOUNT_ID, DEFAULT_OPENAI_ACCOUNT_ID, "acct-work"]);
        assert!(config.accounts[0].config_dir.is_none());

        // Re-running is a no-op (a user-renamed default is left alone).
        let mut again = value;
        again["accounts"][0]["label"] = serde_json::json!("Personal");
        migration::run_migrations(&mut again, 11);
        let config: AppConfig = serde_json::from_value(again).unwrap();
        assert_eq!(config.accounts.len(), 3);
        assert_eq!(config.accounts[0].label, "Personal");
    }

    #[test]
    fn invalid_repo_entry_is_dropped_not_fatal() {
        // One malformed repo entry (e.g. after a bad manual edit) must not
        // take the whole config down — it is skipped with a warning instead.
        let mut value = serde_json::to_value(AppConfig::default()).unwrap();
        value.as_object_mut().unwrap().insert(
            "repos".to_string(),
            serde_json::json!([
                { "path": "C:/somewhere/good", "name": "good" },
                { "path": 12345, "name": "broken" }
            ]),
        );

        // The full deserialize fails because of the broken entry...
        assert!(serde_json::from_value::<AppConfig>(value.clone()).is_err());

        // ...but recovery drops just that entry and keeps the rest.
        let mut warnings = Vec::new();
        let config = AppConfig::recover_dropping_invalid_repos(value, &mut warnings)
            .expect("recovery should yield a valid config");
        assert_eq!(config.repos.len(), 1);
        assert_eq!(config.repos[0].name, "good");
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("broken"), "warning should name the repo: {}", warnings[0]);
    }

    #[test]
    fn current_config_roundtrips_without_migration() {
        let value = serde_json::to_value(AppConfig::default()).unwrap();
        let from_version = value
            .get("config_version")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;
        assert_eq!(from_version, CURRENT_CONFIG_VERSION);
        // A current-version config triggers no migrations.
        let mut v2 = value.clone();
        assert!(!migration::run_migrations(&mut v2, from_version));
    }
}
