mod archive;
mod commands;
mod config;
mod docker;
mod git;
mod image_shrink;
mod launch;
mod launch_task;
mod llm;
mod local_llm;
mod meeting;
mod brainant;
mod persist;
mod proc;
mod realtime;
#[cfg(windows)]
mod redirection_guard;
mod sequences;
mod session_persistence;
mod sidecar;
mod usage_stats;
#[cfg(windows)]
mod taskbar_pin_repair;
mod updater_cleanup;
mod util;
mod validation;
#[cfg(windows)]
mod webview_recovery;
mod whisper;
#[cfg(windows)]
mod win_env;

use commands::{
    account_cmds, archive_cmds, audio_cmds, brainant_cmds, cli_cmds, debug_recordings_cmds, docker_cmds, git_cmds, github_cmds, image_cmds, input_cmds,
    launch_cmds, llm_cmds, local_llm_cmds, log_cmds, model_catalog_cmds,
    mcp_cmds, pile_cmds, realtime_cmds, schedule_cmds, screenshot_cmds, sdk_cmds,
    sequence_cmds, session_cmds, settings_cmds, spare_tokens_cmds, usage_cmds, validation_cmds,
};
use config::{AppConfig, UsageStats};
use parking_lot::Mutex;
use realtime::RealtimeSessionManager;
use sequences::SequenceManager;
use sidecar::SidecarManager;
use std::sync::Arc;

/// Tracks how the config load from disk went (see `ConfigLoadReport`).
/// When `loaded_ok` is false, saves are blocked to prevent overwriting valid
/// config with defaults. Updated in place by the `reload_config` command.
pub struct ConfigLoadStatus(pub Mutex<config::ConfigLoadReport>);
use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::TrayIconBuilder,
    Manager, WindowEvent,
};
use tauri_plugin_autostart::MacosLauncher;

#[cfg(target_os = "windows")]
fn set_windows_app_user_model_id(app_id: &str) {
    use std::ffi::OsStr;
    use std::iter;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    let app_id_wide: Vec<u16> = OsStr::new(app_id)
        .encode_wide()
        .chain(iter::once(0))
        .collect();

    // Best-effort call: failing here should not block app startup.
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(app_id_wide.as_ptr());
    }
}

#[tauri::command]
fn get_autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch()
        .is_enabled()
        .map_err(|e| format!("Failed to get autostart status: {}", e))
}

#[tauri::command]
fn toggle_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let autostart = app.autolaunch();
    if enabled {
        autostart
            .enable()
            .map_err(|e| format!("Failed to enable autostart: {}", e))
    } else {
        autostart
            .disable()
            .map_err(|e| format!("Failed to disable autostart: {}", e))
    }
}

/// One-time migration: move stored API keys from the pre-rename keyring service name
/// ("claude-whisperer") to the current one ("open-whisperer") so users keep their saved
/// Anthropic/OpenAI/LLM keys after the app was renamed. Best-effort; never blocks startup.
fn migrate_legacy_keyring(app: &tauri::AppHandle) {
    use tauri_plugin_keyring::KeyringExt;
    const OLD_SERVICE: &str = "claude-whisperer";
    const NEW_SERVICE: &str = "open-whisperer";
    const ACCOUNTS: [&str; 3] = ["anthropic-api-key", "openai-api-key", "llm-api-key"];

    let keyring = app.keyring();
    for account in ACCOUNTS {
        // Don't overwrite a key already stored under the new service.
        if matches!(keyring.get_password(NEW_SERVICE, account), Ok(Some(_))) {
            continue;
        }
        if let Ok(Some(secret)) = keyring.get_password(OLD_SERVICE, account) {
            if keyring.set_password(NEW_SERVICE, account, &secret).is_ok() {
                let _ = keyring.delete_password(OLD_SERVICE, account);
                log::info!("[migration] Moved keyring entry '{}' to new service name", account);
            }
        }
    }
}

/// Build the backend file-logging plugin (date-stamped, size-capped, rolling).
fn build_log_plugin(
    log_dir: std::path::PathBuf,
    file_name: String,
) -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let builder = tauri_plugin_log::Builder::new()
        // The default targets (stdout + a second copy of every line in the app's
        // own LogDir, `%LOCALAPPDATA%\<identifier>\logs`) doubled the write cost;
        // keep only our dated file, plus stdout in dev.
        .clear_targets()
        .level(log::LevelFilter::Info)
        // Local time, matching the file's date and the frontend log (the default
        // is UTC). The explicit format keeps the historical line layout, which
        // `timezone_strategy` alone would reorder.
        .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
        .format(|out, message, record| {
            out.finish(format_args!(
                "{}[{}][{}] {}",
                chrono::Local::now().format("[%Y-%m-%d][%H:%M:%S]"),
                record.target(),
                record.level(),
                message
            ))
        })
        .target(tauri_plugin_log::Target::new(
            tauri_plugin_log::TargetKind::Folder {
                path: log_dir,
                file_name: Some(file_name),
            },
        ))
        // Size cap per-file just in case the app runs for many days without a restart
        .max_file_size(50_000_000)
        // Rotate by renaming (`<name>_<time>.log`, pruned by `cleanup_old_logs`)
        // — `KeepOne` deleted the full file, losing everything logged so far.
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3));
    let builder = if cfg!(debug_assertions) {
        builder.target(tauri_plugin_log::Target::new(
            tauri_plugin_log::TargetKind::Stdout,
        ))
    } else {
        builder
    };
    builder.build()
}

/// Build the system tray icon + menu and wire up its event handlers.
fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let show_item = MenuItemBuilder::new("Show").id("show").build(app)?;
    let quit_item = MenuItemBuilder::new("Quit").id("quit").build(app)?;

    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()?;

    // Load tray icon from embedded bytes
    let icon = Image::from_bytes(include_bytes!("../icons/icon.ico"))
        .or_else(|_| Image::from_bytes(include_bytes!("../icons/32x32.png")))
        .map_err(|e| format!("Failed to load tray icon: {}", e))?;

    let _tray = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .menu(&menu)
        .tooltip("OpenWhisperer")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "quit" => shutdown_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click { button, .. } = event {
                if button == tauri::tray::MouseButton::Left {
                    let app = tray.app_handle();
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
        })
        .build(app)?;

    Ok(())
}

/// Initialize the sequence manager, scheduler, and event-trigger listeners.
fn init_sequences(app: &tauri::App) {
    let sidecar_for_seq: tauri::State<Arc<SidecarManager>> = app.state();
    let (max_prompts, provider_rpm) = {
        let cfg: tauri::State<Mutex<AppConfig>> = app.state();
        let c = cfg.lock();
        (
            c.sequences.max_concurrent_prompts,
            c.sequences.default_provider_rpm,
        )
    };
    let sequence_manager = Arc::new(SequenceManager::new(
        app.handle().clone(),
        sidecar_for_seq.inner().clone(),
        max_prompts,
        provider_rpm,
    ));
    if let Err(e) = sequence_manager.load_definitions() {
        log::error!("[sequences] Failed to load definitions: {}", e);
    }
    let sequence_manager_for_scheduler = sequence_manager.clone();
    let sequence_manager_for_triggers = sequence_manager.clone();
    app.manage(sequence_manager);

    // Initialize sequence scheduler
    let scheduler = Arc::new(sequences::scheduler::SequenceScheduler::new());
    scheduler.start(sequence_manager_for_scheduler);
    // Start event trigger listeners
    sequence_manager_for_triggers
        .event_trigger_manager
        .start(app.handle(), sequence_manager_for_triggers.clone());
    app.manage(scheduler);
}

/// Single shutdown path shared by the tray "Quit" handler and the window
/// CloseRequested handler, so the two can never drift: flush usage stats,
/// stop the sidecar and launch processes, hide the tray icon, then exit.
fn shutdown_app(app: &tauri::AppHandle) {
    // Flush usage stats — debounced track_* saves may have skipped recent mutations.
    let stats_state: tauri::State<Mutex<UsageStats>> = app.state();
    let snapshot = {
        let mut s = stats_state.lock();
        s.snapshot_now()
    };
    if let Err(e) = snapshot.save() {
        log::error!("[shutdown] Failed to flush usage stats: {}", e);
    }

    // Flush an active meeting's open segments to disk (it resumes as
    // `interrupted` → finalize on next launch).
    let meetings: tauri::State<Arc<meeting::MeetingManager>> = app.state();
    meetings.shutdown();

    // `ow wait` / `ow status`: no live status once the app is gone.
    commands::cli_cmds::remove_cli_status();

    let sidecar: tauri::State<Arc<SidecarManager>> = app.state();
    sidecar.shutdown();
    // Free the local model's VRAM (the Windows job object is the backstop
    // for exits that skip this path).
    let local_llm_mgr: tauri::State<Arc<local_llm::LocalLlmManager>> = app.state();
    local_llm_mgr.shutdown();
    let launch_mgr: tauri::State<Arc<launch::LaunchManager>> = app.state();
    launch_mgr.stop_all_repos();
    // Remove tray icon before exit to prevent orphaned icon on Windows
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_visible(false);
    }
    // The frontend log writer buffers up to ~1 s of lines.
    app.state::<log_cmds::FrontendLogger>().flush();
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // After an in-app update the MSI starts us from Windows Installer, and we
    // inherit its RedirectionGuard: no agent we spawn could follow a junction
    // (pnpm's node_modules, uv) until the next Explorer launch. Relaunch under
    // Explorer and exit — first thing, before the single-instance lock exists.
    #[cfg(windows)]
    let guard_report = redirection_guard::shed_inherited_guard();

    // macOS launches GUI apps with launchd's minimal PATH (/usr/bin:/bin:...), not the
    // user's shell PATH, so lookups of CLI tools (docker, claude, codex) fail whenever
    // the app is started from Finder or the Dock. Adopt the login shell's PATH before
    // anything spawns a subprocess.
    #[cfg(target_os = "macos")]
    if let Err(err) = fix_path_env::fix() {
        eprintln!("failed to inherit shell PATH: {err}");
    }

    // Windows counterpart. A GUI launch hands us a clean PATH, but launching the
    // app from an MSYS shell (Git Bash, or a terminal defaulting to bash — the
    // usual `npm run tauri:dev` path) can hand us one that is already mangled,
    // and every agent process we spawn inherits the damage. Repair it here,
    // before anything spawns; the outcome is logged from `setup` because the log
    // plugin does not exist yet.
    #[cfg(windows)]
    let path_repair = win_env::repair_process_env();

    let context = tauri::generate_context!();

    // Windows requires the AppUserModelID to be set before the process shows any UI;
    // setting it after the windows exist splits the app across two taskbar identities
    // (duplicate taskbar icons).
    #[cfg(target_os = "windows")]
    set_windows_app_user_model_id(&context.config().identifier);

    // Rename the pre-rename ("Claude Whisperer") data directory to the current one before
    // anything reads config or creates the new dir, so existing installs keep their data.
    AppConfig::migrate_legacy_data_dir();

    let (config, config_load_report) = AppConfig::load();
    let usage_stats = UsageStats::load();
    let start_minimized = config.system.start_minimized;
    let sidecar_manager = Arc::new(SidecarManager::new());
    let realtime_manager = Arc::new(RealtimeSessionManager::new());
    let launch_manager = Arc::new(launch::LaunchManager::new());
    let validation_manager = Arc::new(validation::ValidationManager::new());
    let config_load_status = ConfigLoadStatus(Mutex::new(config_load_report));

    // Set up backend file logging via tauri-plugin-log (date-stamped, 7-day rolling)
    let log_dir = commands::log_cmds::logs_dir();
    let _ = std::fs::create_dir_all(&log_dir);
    // Cleanup is also done inside init_frontend_logger(); calling it here ensures
    // backend-side old files are pruned even before the FrontendLogger is initialised.
    commands::log_cmds::cleanup_old_logs(&log_dir);
    let today = chrono::Local::now().format("%Y-%m-%d");
    let backend_log_name: String = if cfg!(debug_assertions) {
        format!("backend-dev-{}", today)
    } else {
        format!("backend-{}", today)
    };

    let builder = tauri::Builder::default();

    // Register the log plugin first so all subsequent plugin/setup logs are captured
    let builder = builder.plugin(build_log_plugin(log_dir, backend_log_name));

    // Only enforce single instance in release builds - allows running debug and release simultaneously
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        // Another instance tried to start - focus the existing window
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        // The user may be relaunching because the window is frozen; re-focusing
        // a hung page wouldn't help, so check it's alive and recover if not.
        #[cfg(windows)]
        webview_recovery::probe_after_relaunch();
    }));

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_keyring::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_denylist(&["overlay"])
                // Use separate window state files for dev and production to allow different layouts
                .with_filename(if cfg!(debug_assertions) {
                    ".window-state-dev.json"
                } else {
                    ".window-state.json"
                })
                .build(),
        )
        .manage(Mutex::new(config))
        .manage(Mutex::new(usage_stats))
        .manage(config_load_status)
        .manage(sidecar_manager)
        .manage(realtime_manager)
        .manage(launch_manager)
        .manage(validation_manager)
        .manage(Arc::new(meeting::MeetingManager::new()))
        .manage(Arc::new(local_llm::LocalLlmManager::new()))
        .manage(log_cmds::init_frontend_logger())
        .setup(move |app| {
            // The config loads before the log plugin exists, so its outcome was
            // never written anywhere. Replay it into the log now.
            {
                let status: tauri::State<ConfigLoadStatus> = app.state();
                let report = status.0.lock().clone();
                match &report.error {
                    Some(err) => log::error!(
                        "[config.load] {} — fell back to defaults; saves are blocked",
                        err
                    ),
                    None => log::info!(
                        "[config.load] Config loaded from disk ({} warnings)",
                        report.warnings.len()
                    ),
                }
                for warning in &report.warnings {
                    log::warn!("[config.load] {}", warning);
                }
            }

            // Same story for the PATH repair, which has to run before any child
            // process exists — i.e. before logging is initialised.
            #[cfg(windows)]
            path_repair.log();
            #[cfg(windows)]
            guard_report.log();

            // Move stored API keys from the pre-rename keyring service name.
            migrate_legacy_keyring(app.handle());

            // Explicitly set the main window icon so the taskbar icon survives
            // icon-cache invalidation, explorer.exe restarts, and dev rebuilds.
            if let Some(main_window) = app.get_webview_window("main") {
                if let Ok(win_icon) = Image::from_bytes(include_bytes!("../icons/icon.ico"))
                    .or_else(|_| Image::from_bytes(include_bytes!("../icons/128x128.png")))
                {
                    let _ = main_window.set_icon(win_icon);
                }
            }

            // Taskbar pins made from older installers point at an MSI icon file
            // that each update deletes (blank page icon) — retarget them at the exe.
            #[cfg(windows)]
            taskbar_pin_repair::spawn();

            // Installer folders the updater plugin leaves in %TEMP% after each update.
            updater_cleanup::spawn(app.package_info().name.clone());

            // A crashed WebView2 renderer leaves a window blank white for good;
            // reload it instead (agents keep running in the sidecar meanwhile).
            #[cfg(windows)]
            for window in app.webview_windows().values() {
                webview_recovery::install(window);
            }

            // Build tray menu + icon and wire up its handlers
            setup_tray(app)?;

            // Start minimized only when launched via autostart (--minimized flag)
            let args: Vec<String> = std::env::args().collect();
            let should_minimize = start_minimized && args.contains(&"--minimized".to_string());

            if should_minimize {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }

            // Initialize sequence manager, scheduler, and event-trigger listeners
            init_sequences(app);

            // Local LLM: connect the manager to the app, then start the
            // managed llama-server if it was set up.
            app.state::<Arc<local_llm::LocalLlmManager>>()
                .set_host(Arc::new(local_llm::TauriHost(app.handle().clone())));
            local_llm::spawn_auto_start(app.handle().clone());

            // Meeting mode: mark meetings a dead process left live as
            // `interrupted`, then apply audio retention (file IO only).
            {
                let cfg: tauri::State<Mutex<AppConfig>> = app.state();
                let retention_days = cfg.lock().meeting.retention_days;
                let manager = app.state::<Arc<meeting::MeetingManager>>().inner().clone();
                std::thread::spawn(move || meeting::on_startup(manager, retention_days));
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let config: tauri::State<Mutex<AppConfig>> = app.state();
                let minimize_to_tray = config.lock().system.minimize_to_tray;

                if window.label() == "main" {
                    if minimize_to_tray {
                        // Prevent the window from closing, just hide it
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        // Actually quit the app when closing and not minimizing to tray.
                        // Shared path with the tray "Quit" handler.
                        shutdown_app(app);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // --- Settings & repositories ---
            settings_cmds::get_config,
            settings_cmds::get_config_load_status,
            settings_cmds::reload_config,
            settings_cmds::get_config_paths,
            settings_cmds::open_config_file,
            settings_cmds::open_config_folder,
            settings_cmds::save_config,
            settings_cmds::reset_config,
            settings_cmds::add_repo,
            settings_cmds::remove_repo,
            settings_cmds::set_active_repo,
            settings_cmds::set_repo_active,
            settings_cmds::set_auto_repo_mode,
            settings_cmds::get_active_repo,
            settings_cmds::get_git_branch,
            settings_cmds::run_in_terminal,
            // --- Git & worktrees ---
            git_cmds::list_git_worktrees,
            git_cmds::get_git_changed_count,
            git_cmds::get_git_changed_count_all_worktrees,
            git_cmds::create_git_worktree_with_setup,
            git_cmds::create_git_worktree_only,
            git_cmds::run_worktree_post_setup,
            git_cmds::generate_worktree_branch_name,
            git_cmds::get_git_default_branch,
            git_cmds::get_git_working_tree_state,
            git_cmds::cleanup_merged_branch,
            git_cmds::open_in_vscode,
            git_cmds::open_in_terminal,
            git_cmds::open_in_explorer,
            git_cmds::open_local_path,
            // --- GitHub integration ---
            github_cmds::detect_github_url,
            github_cmds::list_gh_accounts,
            github_cmds::fetch_github_issues,
            github_cmds::fetch_github_issue,
            github_cmds::fetch_branch_prs,
            github_cmds::fetch_pr_diff,
            github_cmds::merge_github_pr,
            // --- Agent accounts (multi-account) ---
            account_cmds::create_agent_account,
            account_cmds::update_agent_account,
            account_cmds::remove_agent_account,
            account_cmds::login_agent_account,
            account_cmds::check_agent_account_auth,
            // --- Audio & transcription ---
            audio_cmds::transcribe_audio,
            audio_cmds::test_whisper_connection,
            // --- SDK sessions & providers ---
            sdk_cmds::start_sidecar,
            sdk_cmds::create_sdk_session,
            sdk_cmds::send_sdk_prompt,
            sdk_cmds::stop_sdk_query,
            sdk_cmds::compact_sdk_session,
            sdk_cmds::update_sdk_model,
            sdk_cmds::update_sdk_effort,
            sdk_cmds::stop_sdk_task,
            sdk_cmds::close_sdk_session,
            sdk_cmds::list_live_sdk_sessions,
            sdk_cmds::answer_ask_user_question,
            sdk_cmds::answer_plan_approval,
            sdk_cmds::answer_codex_approval,
            sdk_cmds::generate_repo_description_with_claude,
            sdk_cmds::generate_repo_description_with_codex,
            sdk_cmds::check_openai_codex_auth,
            sdk_cmds::run_codex_login,
            sdk_cmds::save_openai_api_key,
            sdk_cmds::has_openai_api_key,
            sdk_cmds::delete_openai_api_key,
            sdk_cmds::check_claude_auth,
            sdk_cmds::save_claude_api_key,
            sdk_cmds::has_claude_api_key,
            sdk_cmds::delete_claude_api_key,
            sdk_cmds::fetch_claude_rate_limits,
            sdk_cmds::fetch_codex_rate_limits,
            // --- Session persistence ---
            session_cmds::get_persisted_sessions,
            session_cmds::save_persisted_sessions,
            session_cmds::upsert_persisted_sdk_sessions,
            session_cmds::clear_persisted_sessions,
            // --- Pile & captures ---
            pile_cmds::get_pile_items,
            pile_cmds::save_pile_items,
            pile_cmds::save_pile_audio,
            pile_cmds::read_pile_audio,
            pile_cmds::delete_pile_audio,
            pile_cmds::save_pile_screenshot,
            pile_cmds::read_pile_screenshot,
            pile_cmds::delete_pile_screenshot,
            pile_cmds::save_capture,
            pile_cmds::read_capture,
            pile_cmds::delete_capture,
            pile_cmds::list_captures,
            model_catalog_cmds::load_model_catalog,
            model_catalog_cmds::save_model_catalog,
            model_catalog_cmds::list_agent_models,
            spare_tokens_cmds::load_spare_tokens,
            spare_tokens_cmds::save_spare_tokens,
            // --- Schedules ---
            schedule_cmds::get_schedules,
            schedule_cmds::save_schedules,
            // --- Meetings ---
            commands::meeting_cmds::meeting_start,
            commands::meeting_cmds::meeting_stop,
            commands::meeting_cmds::meeting_pause,
            commands::meeting_cmds::meeting_resume,
            commands::meeting_cmds::meeting_active,
            commands::meeting_cmds::meeting_list,
            commands::meeting_cmds::meeting_get,
            commands::meeting_cmds::meeting_update,
            commands::meeting_cmds::meeting_get_items,
            commands::meeting_cmds::meeting_save_items,
            commands::meeting_cmds::meeting_read_segment_audio,
            commands::meeting_cmds::meeting_retry_segment,
            commands::meeting_cmds::meeting_finalize,
            commands::meeting_cmds::meeting_delete,
            commands::meeting_cmds::meeting_list_input_devices,
            commands::meeting_cmds::meeting_list_audio_processes,
            // --- Journal (Meeting Mode) ---
            commands::journal_cmds::get_journal,
            commands::journal_cmds::save_journal,
            // --- `ow` CLI inbox ---
            cli_cmds::take_cli_requests,
            cli_cmds::write_cli_ack,
            cli_cmds::write_cli_status,
            cli_cmds::path_is_dir,
            cli_cmds::get_cli_status,
            cli_cmds::install_cli,
            debug_recordings_cmds::get_debug_recordings,
            debug_recordings_cmds::save_debug_recordings,
            debug_recordings_cmds::save_debug_audio,
            debug_recordings_cmds::read_debug_audio,
            debug_recordings_cmds::delete_debug_audio,
            screenshot_cmds::capture_screenshot,
            image_cmds::fetch_remote_image,
            image_cmds::read_repo_image,
            // --- Archive ---
            archive_cmds::get_archive_entries,
            archive_cmds::get_archive_entry_data,
            archive_cmds::archive_sdk_session,
            archive_cmds::archive_sequence_execution,
            archive_cmds::unarchive_entry,
            archive_cmds::delete_archive_entry,
            archive_cmds::clear_archive,
            archive_cmds::trim_archive,
            archive_cmds::get_archive_count,
            // --- Usage statistics ---
            usage_cmds::get_usage_stats,
            usage_cmds::track_session,
            usage_cmds::track_prompt,
            usage_cmds::track_tool_call,
            usage_cmds::track_recording,
            usage_cmds::track_transcription,
            usage_cmds::track_token_usage,
            usage_cmds::track_llm_token_usage,
            usage_cmds::reset_usage_stats,
            // --- System / autostart / input ---
            get_autostart_enabled,
            toggle_autostart,
            input_cmds::paste_text,
            input_cmds::copy_selection,
            // --- LLM integration ---
            llm_cmds::test_gemini_connection,
            llm_cmds::generate_session_name,
            llm_cmds::generate_session_outcome,
            llm_cmds::analyze_interaction_needed,
            llm_cmds::clean_transcription,
            llm_cmds::recommend_model,
            llm_cmds::save_gemini_api_key,
            llm_cmds::has_gemini_api_key,
            llm_cmds::delete_gemini_api_key,
            llm_cmds::recommend_repo,
            llm_cmds::generate_quick_actions,
            llm_cmds::meeting_triage,
            llm_cmds::meeting_consolidate,
            // --- Local LLM (llama.cpp) ---
            local_llm_cmds::local_llm_probe,
            local_llm_cmds::local_llm_presets,
            local_llm_cmds::local_llm_status,
            local_llm_cmds::local_llm_install,
            local_llm_cmds::local_llm_cancel,
            local_llm_cmds::local_llm_start,
            local_llm_cmds::local_llm_stop,
            local_llm_cmds::local_llm_uninstall,
            local_llm_cmds::local_llm_benchmark,
            local_llm_cmds::local_llm_set_routing,
            // --- Realtime transcription ---
            docker_cmds::run_docker_setup,
            docker_cmds::check_docker,
            realtime_cmds::test_realtime_connection,
            realtime_cmds::start_realtime_session,
            realtime_cmds::send_realtime_audio,
            realtime_cmds::stop_realtime_session,
            // --- Launch commands/profiles ---
            launch_cmds::launch_profile,
            launch_cmds::launch_commands,
            launch_cmds::stop_launch_profile,
            launch_cmds::get_launch_status,
            launch_cmds::get_launch_task_status,
            // --- Validation pipeline ---
            validation_cmds::validation_start_run,
            validation_cmds::validation_resume_run,
            validation_cmds::validation_get_run,
            validation_cmds::validation_respond,
            validation_cmds::validation_execute_ship,
            validation_cmds::validation_fix_done,
            validation_cmds::validation_fix_failed,
            validation_cmds::validation_cancel,
            // --- Brainant boards ---
            brainant_cmds::brainant_connection,
            brainant_cmds::brainant_connect,
            brainant_cmds::brainant_disconnect,
            brainant_cmds::brainant_boards,
            brainant_cmds::brainant_board_cards,
            brainant_cmds::brainant_move_card,
            // --- MCP servers ---
            mcp_cmds::test_mcp_server,
            mcp_cmds::save_mcp_bearer_token,
            mcp_cmds::get_mcp_bearer_token,
            mcp_cmds::delete_mcp_bearer_token,
            mcp_cmds::has_mcp_token,
            mcp_cmds::start_mcp_oauth_flow,
            mcp_cmds::exchange_mcp_oauth_code,
            mcp_cmds::refresh_mcp_oauth_tokens,
            mcp_cmds::get_mcp_oauth_tokens,
            mcp_cmds::delete_mcp_oauth_tokens,
            mcp_cmds::get_mcp_auth_header,
            // --- Sequences ---
            sequence_cmds::list_sequences,
            sequence_cmds::get_sequence,
            sequence_cmds::save_sequence,
            sequence_cmds::delete_sequence,
            sequence_cmds::import_sequence,
            sequence_cmds::export_sequence,
            sequence_cmds::validate_sequence,
            sequence_cmds::start_execution,
            sequence_cmds::get_execution,
            sequence_cmds::list_executions,
            sequence_cmds::dismiss_execution,
            sequence_cmds::pause_execution,
            sequence_cmds::resume_execution,
            sequence_cmds::cancel_execution,
            sequence_cmds::approve_node,
            sequence_cmds::reject_node,
            sequence_cmds::retry_node,
            sequence_cmds::test_notification_channel,
            sequence_cmds::list_schedules,
            sequence_cmds::toggle_schedule,
            sequence_cmds::list_event_triggers,
            sequence_cmds::generate_sequence_yaml,
            sequence_cmds::generate_node_config,
            // --- Logging ---
            log_cmds::write_frontend_log,
            log_cmds::webview_heartbeat,
        ])
        .run(context)
        .expect("error while running tauri application");
}
