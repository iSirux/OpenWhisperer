# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

OpenWhisperer is a Tauri v2 desktop application that provides a voice-controlled interface for coding agents. Users record voice prompts via hotkeys, which are transcribed by a Whisper endpoint (optionally with live realtime transcription alongside), then sent to an agent directly via an SDK sidecar. Two SDK providers are supported: **Claude** (Claude Agent SDK) and **OpenAI Codex** (Codex app-server). The app supports multimodal prompts (text + images), session persistence, usage and rate-limit tracking, effort levels, voice commands, a recording pile, sequences (node-based automation), a smart queue that defers work across rate-limit windows, split panes, and LLM-powered intelligent features via Gemini or other providers.

> **Log files:** `%APPDATA%\open-whisperer\logs\` (Windows) / `~/Library/Application Support/open-whisperer/logs/` (macOS) — named `backend[-dev]-YYYY-MM-DD.log` and `frontend[-dev]-YYYY-MM-DD.log`.

> **Push means release:** after every push to `main` that changes the shipped app, dispatch a release without asking — even if another release run is already in progress — via `gh workflow run release.yml --ref main -f bump=minor` (minor unless told otherwise). Report the run id and move on; **don't watch the run** or follow up on its result unless asked. Skip the release when the push changes nothing users get (docs, `CLAUDE.md`, comments, tests, CI-only tweaks).

## Development Commands

**Package manager: npm.** `package-lock.json` is the canonical (and only) lockfile — never use pnpm or yarn here. A stray `pnpm-lock.yaml` once made the Tauri CLI read stale package versions and fail `tauri build` with a version-mismatch error.

```bash
# Full development - builds sidecar then runs Tauri dev (uses src-tauri/tauri.dev.conf.json)
npm run tauri:dev

# Build production app (includes sidecar)
npm run tauri:build

# Type checking
npm run check 2>&1 | grep -A 5 "Error:"
npm run check:watch      # watch mode

# Frontend only (without Tauri)
npm run dev

# Sidecar only
npm run sidecar:install  # Install sidecar dependencies
npm run sidecar:build    # Build the TypeScript sidecar
```

## Architecture

### Frontend (SvelteKit + Svelte 5)

**Routes (`src/routes/`):**

Most routes live in the `(main)` route group, which shares `(main)/+layout.svelte` (mounts `AppHeader`, starts the smart queue). The overlay route is deliberately outside the group (separate Tauri window, no app chrome).

- `(main)/+page.svelte` - Primary app view: repository rail + sidebar (Sessions/Pile tabs) + main pane. Switches on `navigation.mainView` (`sessions`, `start`, `sequences`, `archive`, `repository`, `board`) — these are **internal views**, not routes.
- `(main)/settings/+page.svelte` - Settings page with tabs (see Settings Components)
- `(main)/usage/+page.svelte` - Usage statistics dashboard with session/token/cost analytics
- `(main)/sessions-view/+page.svelte` - Unified sessions grid/list view with filtering and layout options
- `(main)/sequences/+page.svelte` - Sequence management list
- `(main)/sequences/editor/+page.svelte` - Node-canvas sequence editor (`@xyflow/svelte`)
- `overlay/+page.svelte` - Floating overlay window for recording status and realtime transcription

**Stores (`src/lib/stores/`):**

- `settings.ts` - App configuration (providers, transcription, hotkeys, theme, voice commands, open mic, queue, prompt chips, pane layout)
- `repos.ts` - Repository list and active repo (`RepoConfig` with id, description, keywords, vocabulary, icon, color, MCP servers, launch profiles)
- `sdkSessions.ts` - SDK session management (Claude + Codex) with message streaming, persistence, progressive usage, effort levels, image support, plan approval, rate-limit state
- `recording.ts` - Audio recording state machine using MediaRecorder API
- `recordingFlow.ts` - Global recording lifecycle singleton (start/stop, pending sessions, audio visualization, overlay integration); replaced the former page-scoped `useRecordingFlow` composable
- `transcriptProcessor.ts` - Global transcript processing service (routes finished transcriptions to sessions/pile/input regardless of active route); includes the durable pile failure sink (`handlePileTranscriptReady`)
- `overlay.ts` - Floating overlay window visibility and positioning
- `usageStats.ts` - Persistent usage statistics tracking (sessions, tokens, costs, tools, repos, daily stats, streaks)
- `changedFiles.ts` - Changed-file counts for the badges on the repository rail and the session list's worktree headings, and the only thing that runs `git status` regularly. Each check starts processes (git + conhost, and the virus scanner looks at both), so checking all ~200 worktrees every 15 s once took the whole PC to 100 % CPU for 2–3 s per round. Now: nothing while the window isn't focused; worktrees with a working session every 15 s, plus once when a session finishes or the repo is opened; every other worktree every 30 min, one at a time; never more than 2 at once (`utils/changedFilesSchedule.ts`, tested). Rust side: `list_worktree_paths` reads git's files instead of starting `git worktree list`, `get_git_changed_count` runs through `proc::run_git_background` (below normal priority, `--no-optional-locks`, Git's real exe instead of the launcher). **Don't add another poller that starts processes per worktree**; read this store instead
- `throughput.ts` - App-wide output tokens/s (rolling 60 s window over `sdk-output-tokens-${id}`, all sessions incl. subagents, Claude + Codex), shown by `ThroughputIndicator` in `AppHeader`; in-memory only. The sidecar sends output-token *growth* per model call, so the rate moves in steps. Claude: the per-block assistant messages carry only the `message_start` placeholder (~3 tokens), so the real count comes from the partial stream's `message_delta` (`includePartialMessages: true`, read for nothing else). Subagents aren't streamed, so their output is added at each result as the growth of `modelUsage` output totals minus what was already streamed. Codex: growth of `tokenUsage.total`
- `rateLimits.ts` - Unified `ProviderRateLimits` (5h/7d windows + extra usage) for both Claude and Codex
- `queueDetection.ts` - Smart Queue exhaustion detection: "is a provider's usage window exhausted, which window, when does it reset?" (imports neither `sdkSessions` nor `smartQueue` to avoid cycles)
- `smartQueue.ts` - Smart Queue drain driver: dispatches deferred sessions (`status: 'queued'` → `launchPrepared`) and parked turns (`parkedTurns[]` → `continueRateLimited`) when usage windows reset or a custom `targetStartAt` passes; started once via `startSmartQueue()` in the main layout
- `schedules.ts` - Native Scheduling: durable `Schedule` entities (recurring + managed one-shot session starts and in-session messages), `computeNextFire` recurrence math, `schedules.json` persistence, and the `startSchedules()` 30s driver (see Native Scheduling)
- `cliInbox.ts` - `ow` CLI inbox poller: turns request files written by the `ow` CLI (agents scheduling from inside their sessions) into schedules / launches and writes acks (see `ow` CLI under Native Scheduling)
- `openMic.ts` - Passive voice listening for wake command detection
- `sessionPersistence.ts` - Session persistence layer for disk storage and restoration
- `pile.ts` - Recording pile: inbox of transcribed recordings saved for later (own persistence file, saved audio, background LLM processing for cleanup/repo/model/title); `addTextItem()` + `PileItem.source` for meeting-extracted items
- `meetings.ts` - Meeting Mode frontend driver: mirrors the Rust meeting backend (events + `meeting_*` commands), runs the periodic triage driver and consolidation, applies triage ops to meeting items / journal / pile (see Meeting Mode)
- `journal.ts` - Journal items (non-actionable meeting output: feedback/idea/decision/note/question), `journal.json` persistence, promote-to-pile
- `panes.ts` - Split-pane layout (up to 4 panes, each holding one SDK session); persists to `settings.pane_layout`
- `navigation.ts` - Main page internal view state (`MainView`, selected repo, repository-add mode)
- `ctrlHint.ts` - Which hint-modifier combo (Ctrl/Cmd, Shift, Ctrl+Shift, Ctrl+Shift+Alt) is held, with a short show delay; `modifierCombo` drives the send-timing badges (Send button, quick actions, launch profiles) and the legacy `ctrlHeld` (plain Ctrl only) drives Ctrl-hotkey hints (session number badges, Ctrl-hotkey buttons)
- `archive.ts` - Archived-session index (search, entries with cost/duration/message counts)
- `launchProfiles.ts` - Launch profile runtimes per repo (running launches, queued launch waiting for an agent)
- `sequences.ts` / `sequenceExecutions.ts` - Sequence definitions (YAML import/export) and live execution state (node results, logs, notifications)
- `debugRecordings.ts` - Bounded rolling log (20 newest) of recordings with audio + all transcription stages; always on
- `validation.ts` - Native validation pipeline run store (see Validation Pipeline)
- `updater.ts` - App update check/download/install state via the Tauri updater plugin (see App Updates)
- `modelCatalog.ts` - Live model catalog (see Live Model Catalog): cached `model-catalog.json` applied at startup, background refresh from both SDKs when stale, auto-enable of newly released models
- `localLlm.ts` - In-app local LLM (llama.cpp) setup/status/progress; `initLocalLlm()` (main layout + `LocalLlmSetup`) also merges backend `local-llm-config` changes into the settings store (see Local LLM setup)

**Components (`src/lib/components/`):**

Core UI:

- `AppHeader.svelte` - Application header with global controls
- `RepositoryRail.svelte` - Narrow vertical icon rail listing repos with per-repo changed-file badges; drives repo/view selection. **Folders:** `AppConfig.repo_folders` (`RepoFolder { id, name, color, collapsed }`) + `RepoConfig.folder_id`, both owned by the `repos` store (`updateRail` / `updateFolder`; `settings.save` re-reads them). Layout and drag results are pure functions in `utils/repoFolders.ts` (tested): order is the repo list itself, members stay contiguous, a folder with fewer than 2 repos dissolves. Dropping on the middle of an icon groups, on its edge reorders. Inactive repos sit behind a "+N" button and don't count for Ctrl+Shift+1–9 (`railOrder`). `RepoRailMenu.svelte` is the right-click menu
- `RepositoryView.svelte` - Main-pane repository landing view: metadata, icon/color, launch profiles via `LaunchBar`. "Explore with Claude/Codex" (`utils/repoExplore.ts`) is the single auto-fill path: one visible SDK session explores the repo and returns one JSON block that populates description, keywords, vocabulary, icon, color **and** launch commands/profiles (hand-written commands are preserved; only auto-detected ones are replaced). It also reports a repo-relative path to the project's **own favicon/logo** if it has one (`icon_image` in the JSON) — `utils/repoIconImage.ts` reads it through `read_repo_image` (`image_cmds.rs`, path confined to the repo, png/svg/ico/jpg/webp), rasterizes it to a 96px square PNG data URL and stores it on `RepoConfig.icon_image`. `RepoIcon.svelte` renders that image instead of the curated `icon` when present; the curated icon stays as the fallback (a missing/unusable/non-square file just leaves it in place) and "Drop logo" in Repository Settings clears it. The old headless `generate_launch_profile_with_*` sidecar rail and the native `scan_repo_launch_commands` scan were removed in favour of it
- `SessionList.svelte` / `SessionListItem.svelte` - Unified sidebar list of SDK sessions and sequence executions with status indicators and unread markers
- `SessionPanes.svelte` - Multi-pane split view (paneforge, up to 4 panes of `SdkView`)
- `SdkView.svelte` - Main SDK session view (message stream, prompt input, panels)
- `PileList.svelte` - Pile tab in the sidebar: pile item cards with multi-select and batch launch actions
- `PileDetailView.svelte` - Main-pane editor for a pile item (transcript, repo/model, audio playback, re-transcribe, launch)
- `schedule/` - Native Scheduling components: `ScheduleList` (Scheduled sidebar tab), `ScheduleDetailView` (main-pane schedule editor), `ScheduleTimePicker` (one-shot presets + custom datetime), `RecurrenceEditor` + `RecurrenceDialog` (recurrence rule editing)
- `meeting/` - Meeting Mode UI (`MainView 'meeting'`): start panel, live status, delayed transcript, review list, past meetings, summary
- `journal/` - Journal sidebar tab (fourth tab: Sessions | Pile | Scheduled | Journal) and main-pane item detail
- `ArchiveView.svelte` / `ArchiveEntryItem.svelte` - Archived sessions browser
- `BrainantBoard.svelte` - A Kanban board in Brainant (its Kanban app), read and changed over Brainant's REST API (`/api/v1/`) with a personal access token the person pastes once (kept in the OS keyring by `brainant_cmds.rs`). Columns and fields come from the board (Size, Category, Feature Area, AI Groomed, Wishlist rank when it has them). Cards launch as sessions (via the shared session queue) tagged `boardCard` (`{ board, id, title, link }`); prompts name the card by id and link and tell the agent to use Brainant's `kanban__*` MCP tools. Implement moves the card to the board's first in-progress column before launching, as the token's person. Rail button shown only in dev mode (`settings.system.dev_mode`)
- `SessionCard.svelte` - Card component for sessions-view grid display
- `SdkSessionHeader.svelte` - Active session metadata display
- `SessionSidebarHeader.svelte` - Sidebar header with session controls
- `EmptySessionPlaceholder.svelte` - Placeholder for empty session state
- `SessionPendingView.svelte` - View for sessions in pending states (repo selection, transcription)
- `SessionSetupView.svelte` - **The manual "New Session" form** (the fields-and-textarea view: Provider/Model/Effort/Repository/Worktree + "Your prompt" + Record/Start Session). This is the typed/manual entry point, distinct from the voice-recording prepared/approval flow in `sdk/SessionRecordingHeader.svelte`. Its `onStart` config is the choke point where the final prompt is assembled. Helpers in `session-setup/sessionSetupHelpers.ts`.
- `PromptTextarea.svelte` - Shared prompt-textarea core used by `SdkPromptInput` and `SessionSetupView`: auto-resize, image paste (raw blobs + HTML-embedded), `holdSpaceRecord` passthrough, `session`/`setup` visual variants
- `PromptChips.svelte` - Reusable toggleable prompt-chip row (chip set from `settings.prompt_chips`); selected chips are appended to the prompt on send. Used in `SessionSetupView`, `sdk/SessionRecordingHeader` (prepared + approval), and `PileDetailView`. See `src/lib/utils/promptChips.ts` (`appendChips`/`mergeChips`).
- `ModelSelector.svelte` - Model selection (per-provider model lists + Auto)
- `EffortToggle.svelte` - Effort level selector (replaces the old on/off ThinkingToggle)
- `RepoSelector.svelte` / `RepoSelectionDialog.svelte` / `RepoIcon.svelte` - Repository selection dropdown, LLM-recommendation dialog, curated repo icons (`utils/repoIcons.ts`)
- `QueueIndicator.svelte` - Smart Queue status indicator (queued count, next reset)
- `RateLimitIndicator.svelte` - Compact Claude + Codex rate-limit utilization indicator
- `Transcript.svelte` / `TranscriptMarquee.svelte` / `TranscriptDiff.svelte` - Transcript display, rolling realtime marquee, original-vs-cleaned diff
- `OpenMicMarquee.svelte` - Open-mic listening indicator
- `Waveform.svelte` - Audio waveform visualization
- `StatusBadge.svelte` / `ConfirmDialog.svelte` / `HotkeyInput.svelte` - Small shared widgets
- `Overlay.svelte` - Overlay window content
- `Start.svelte` - Welcome screen with microphone selection and transcription connection status
- `UsagePreview.svelte` - Compact usage stats preview for main view

**SDK Components (`src/lib/components/sdk/`):**

- `SdkMessage.svelte` - Renders individual SDK messages (user prompts, text responses, tool calls, errors, subagent events)
- `SdkTaskBlock.svelte` - Subagent (Task/Agent tool) block with lazy-mounted content
- `SdkToolGrid.svelte` - Compact grid rendering of tool calls (see `utils/toolCallFormatting.ts`)
- `SdkLoadingIndicator.svelte` - Animated loading indicator with status text
- `SdkPromptInput.svelte` - Prompt input area for live sessions: `PromptTextarea` core plus recording buttons, pending-image previews, drag-drop, per-session draft sync, the Send split-button (send-timing modifiers + schedule menu), and a `bottomRow` snippet slot (quick actions)
- `SdkQuickActions.svelte` - Quick-action chip row rendered inside the prompt input's bottom row (via `SdkPromptInput`'s `bottomRow` snippet; also used in `SessionSetupView`). Plain click appends the action to the draft; Ctrl sends now, Shift when this session is idle, Ctrl+Shift when the worktree is idle — modifier sends combine the current draft (text + images) with the action. Custom + builtin actions always show; AI-generated contextual ones only while idle
- `SdkUsageBar.svelte` - Token usage display with input/output/cache stats, cost, and context usage bar
- `AskUserQuestionWizard.svelte` - Interactive UI for the SDK's AskUserQuestion tool
- `PlanApprovalDialog.svelte` - Approve/deny (with note) for the SDK's native `ExitPlanMode` plan approval, intercepted via `canUseTool` in the sidecar
- `RateLimitBanner.svelte` / `ContextOverflowBanner.svelte` - Session-level warning banners (rate-limited turn queued; context near/at overflow)
- `ForkButton.svelte` / `RerunDropdown.svelte` - Fork a session; re-run a prompt
- `LaunchBar.svelte` - Launch profile/command bar (used in `RepositoryView`)
- `ValidationPanel.svelte` / `ValidationStartPopover.svelte` - Native validation pipeline panel and start popover (see Validation Pipeline)
- `SessionRecordingHeader.svelte` - Header for a voice recording: shows completed-recording visualizations and drives the **prepared** (draft, ready to launch) and **approval** (review-before-send) UIs for voice-originated sessions. This is the post-recording flow — NOT the manual typed New Session form (that's `SessionSetupView.svelte`).
- `sdkViewMessageProcessing.ts` - Message-stream processing helpers for `SdkView`

**Settings Components (`src/lib/components/settings/`):**

Tabs rendered by the settings page: General, Claude, Codex, Themes, System, Microphone, Audio, Voice Commands, Transcription, LLM, Smart Queue (QueueTab), MCP, Hotkeys, Overlay, Sequences, Recordings Log, About.

- `GeneralTab.svelte` - General settings (language, provider enablement, prompt chips)
- `ClaudeTab.svelte` / `CodexTab.svelte` - Per-provider settings (auth method, models, execution mode)
- `SystemTab.svelte` - System settings (tray behavior, autostart, single instance, dev mode, app update mode)
- `ThemesTab.svelte` - Theme selection (Midnight, Slate, Snow, Sand)
- `MicrophoneTab.svelte` / `AudioTab.svelte` - Microphone selection; recording behavior (stop action, screenshots, sounds, open mic)
- `VoiceCommandsTab.svelte` - Voice command phrases
- `TranscriptionTab.svelte` - Unified transcription settings: final transcript source mode (Whisper / Realtime / Both) and embeds `WhisperTab` + `RealtimeTab` as sub-sections (they are no longer standalone tabs)
- `WhisperTab.svelte` - Whisper provider selection (Local/OpenAI/Groq/Custom/OpenRouter) with Docker configuration. OpenRouter (`/api/v1/audio/transcriptions`, JSON body with base64 `input_audio`, default model `microsoft/mai-transcribe-2`) — key in `whisper.api_key`, falling back to the first OpenRouter LLM profile's keyring key
- `RealtimeTab.svelte` - Real-time transcription provider selection (Moonshine recommended, Vosk, VoiceStreamAI, Speaches, SherpaOnnx) with per-provider config and Docker support
- `LlmTab.svelte` - LLM integration settings with provider selection and feature toggles; "Local model" card at the top
- `LocalLlmSetup.svelte` - Shared one-click local LLM setup (probe summary, preset / existing .gguf, routing toggles, staged progress + cancel, status / Start / Stop / Test speed / auto-start / Uninstall); used by `LlmTab` and onboarding `LlmStep`
- `QueueTab.svelte` - Smart Queue settings (rate-limit queueing, stagger delays)
- `MeetingTab.svelte` - Meeting Mode settings (capture sources/target processes, VAD, transcription override, triage interval, auto-pile, retention)
- `ValidationTab.svelte` - Validation pipeline defaults (steps, reviewer model/effort, auto-fix limits; see Validation Pipeline)
- `McpTab.svelte` - MCP server configuration (add/edit/remove/test servers, OAuth)
- `HotkeysTab.svelte` - Global hotkey configuration
- `OverlayTab.svelte` - Overlay window settings (position, visibility, transparency)
- `SequencesTab.svelte` - Sequence engine settings (notification channels)
- `RecordingsLogTab.svelte` - Playback of the recordings log (audio + each transcription stage)
- `ReposTab.svelte` - Repository management (exported but repo management primarily lives in the repository rail/view)
- `AboutTab.svelte` - Version/about info, manual "Check for Updates" with install progress (see App Updates)

**Composables (`src/lib/composables/`) - Svelte 5 Runes:**

- `useHotkeyManager.svelte.ts` - Global hotkey registration (toggle recording, transcribe-to-input, cycle repo/model with auto-repo support)
- `useOpenMic.svelte.ts` - Open mic lifecycle with automatic restart after recording stops
- `useSessionEventHandlers.svelte.ts` - Centralized window and Tauri event listener setup/cleanup
- `useSidebarResize.svelte.ts` - Sidebar resize drag handle logic with persistence
- `useTranscriptionProcessor.svelte.ts` - Transcription processing with LLM cleanup, model/repo recommendations, and system prompt building
- `useDisplaySessions.svelte.ts` - Session filtering and sorting for display

**Actions (`src/lib/actions/`):**

- `holdSpaceRecord.ts` - Svelte action: hold-Space-to-record inside text inputs (tap types a space; hold retracts it and records; transcript inserted at caret on release). An optional `send` variant engages on the app-wide send-timing modifier combos (Ctrl/Shift/Ctrl+Shift/Ctrl+Shift+Alt + Space) and routes the recording to a record-and-send pipeline with that timing. Pairs with `utils/inlineDictation.ts`.

**Utilities (`src/lib/utils/`):**

- `markdown.ts` - Markdown processing with syntax highlighting (marked + highlight.js)
- `image.ts` - Image compression and processing for the Claude API (5MB limit, auto-resize, format conversion)
- `screenshot.ts` - Screenshot prompt notice and helpers (see Recording Screenshots)
- `sound.ts` - Completion/notification sound playback
- `modelColors.ts` / `models.ts` / `modelLists.svelte.ts` - Model colors; model helpers (effort levels, providers, aliases, Auto model); the reactive `ALL_MODELS` / `OPENAI_MODELS` lists + bootstrap snapshot (see Live Model Catalog)
- `llm.ts` - LLM integration utilities (session analysis, transcription cleanup, model/repo recommendations, feature gates)
- `voiceCommands.ts` - Voice command detection and processing
- `sessionLaunch.ts` - Shared session launch machinery: `launchSession` (setup session + optional worktree + tagging) and `createSessionQueue` (simple sequential batch-launch queue with optional stagger; used by BrainantBoard and the pile — distinct from the Smart Queue)
- `sessionCreation.ts` - Create-and-activate a new SDK setup session from current settings; `createSessionInSameRepo` clones the active session's repo/worktree/model into a new setup session (session-header button + `new_session_same_repo` hotkey, default Ctrl+D)
- `sessionSelection.ts` - Shared "activate this display session" logic used by the sidebar list and the fixed Ctrl+1–9 session-switching hotkey (handled in the main layout, ordered identically to the sidebar)
- `pileActions.ts` - Turning pile items into sessions (`PILE_ACTIONS`: start / prepare / plan — "Plan first", a prompt-prefix instruction / discuss)
- `promptChips.ts` - Prompt chip append/merge helpers
- `inlineDictation.ts` - `makeInlineDictation()` hold-to-record dictation factory with LLM cleanup, for inputs without their own recording pipeline
- `recordingCycles.ts` - Shared pre-send cycling of recording context (repo, model) for hotkeys and overlay chips
- `validationIntent.ts` / `validationFix.ts` - Validation pipeline intent composition and fix-prompt builder (see Validation Pipeline)
- `sessionStatus.ts` / `duration.ts` / `hotkeys.ts` / `logger.ts` / `repoIcons.ts` / `toolCallFormatting.ts` - Status categories/styling, duration formatting, hotkey normalization, backend-forwarded logging, curated repo icon set, tool-call display formatting
- `sequenceConverter.ts` - Converts sequence definitions to/from `@xyflow/svelte` editor nodes/edges

### Backend (Rust/Tauri)

**Core Modules (`src-tauri/src/`):**

- `lib.rs` - Tauri app initialization, plugin registration, state management, command registration (`main.rs` is a thin entry)
- `config/` - Configuration module (was `config.rs`; all types re-exported from `crate::config`):
  - `mod.rs` - `AppConfig` aggregate, legacy `GitConfig`
  - `provider.rs` - `SdkProvider`, `OpenAiAuthMethod`, `ClaudeAuthMethod`, `ClaudeTerminalMode`, `CodexMode`, `TerminalMode`
  - `realtime.rs` - `RealtimeConfig` (real-time transcription config; on-disk key `realtime`, formerly `vosk` — its top-level endpoint/sample_rate/docker still hold the Vosk provider's own settings), `RealtimeProvider` (Vosk | VoiceStreamAI | SherpaOnnx | Speaches | **Moonshine**, default Moonshine), `TranscriptionMode` (Whisper | Realtime | Both), per-provider sub-configs
  - `whisper.rs` - `WhisperProvider`, `WhisperConfig`, `DockerConfig`, `DockerComputeType`
  - `llm.rs` - `LlmProvider`, `LlmConfig`, `LlmFeaturesConfig`, `AutoModelEffort`, `RepoAutoSelectConfidence`
  - `audio.rs` - `AudioConfig`, `VoiceCommandConfig`, `OpenMicConfig`, `RecordAndSendAction`
  - `hotkeys.rs` / `repo.rs` / `mcp.rs` - `HotkeyConfig`; `RepoConfig`, `LaunchCommand`, `LaunchProfile`; `McpServerConfig` (+ `McpAuthType`, `McpOAuthConfig`)
  - `sequences.rs` - `QueueConfig` (Smart Queue), `SequenceConfig`, notification channels
  - `meeting.rs` - `MeetingConfig` (Meeting Mode)
  - `ui.rs` - `Theme`, `OverlayConfig`, `SystemConfig`, `SessionsViewConfig`, `PaneLayoutConfig`, `EffortLevel`, `ToolDisplayMode`, etc.
  - `migration.rs` - Versioned config migration ladder
- `sidecar.rs` - SidecarManager for Node.js process IPC (message/event protocol types)
- `whisper.rs` - HTTP client for batch transcription: all providers through one path (`transcribe_text` for dictation, `transcribe_detailed` → text + segments/speakers for meetings), MIME sniffed from the audio bytes, optional prompt, 10 s connect timeout + a per-request total timeout scaled by audio length (a post-connect timeout is never classified as "unreachable", so the Docker-autostart loop doesn't re-send), retries with backoff on 429/5xx/network for API providers (at most one re-upload after a timeout). Dictation uses exactly the configured endpoint; `config_with_override` (meeting overrides) fills in provider preset endpoints and picks the key: meeting key → base key only if same provider → none (OpenRouter then falls back to the LLM profile key)
- `realtime.rs` - Multi-provider real-time STT WebSocket clients (replaces the old `vosk.rs`): common `RealtimeSession` trait dispatched via `RealtimeSessionType`, `RealtimeSessionManager`, per-provider connection tests, `RealtimeResponse` (Partial/Final)
- `git.rs` - GitManager for repository operations (branch/worktree creation, changed-file counts)
- `session_persistence.rs` - Session persistence layer for disk storage
- `image_shrink.rs` - Downscales agent tool-result images to display size (800px main agent, 384px subagent thumbnails) as they arrive from the sidecar, once on session load, and on unarchive — full-res `Read` results once bloated a session to 142 MB. Prompt images the user attaches are never touched
- `archive.rs` - Archived-session index (`ArchiveEntry`/`ArchiveIndex`)
- `launch.rs` - Launch-profile/command execution
- `brainant.rs` - Brainant REST API client (`GET /api/v1/apps`, `POST /api/v1/apps/:instance/tools/:tool`): boards, a board's columns and cards (`board`, `cards_search` paged), moving a card
- `validation/` - Native validation pipeline: types, prompts, ship step, executor/`ValidationManager` (see Validation Pipeline; config in `config/validation.rs`)
- `meeting/` - Meeting Mode backend: `capture/` (mic via cpal; system audio via `wasapi` loopback / per-process loopback on Windows, ScreenCaptureKit on macOS, `parec` monitor on Linux), `resample.rs`/`vad.rs`/`wav.rs` DSP, `session.rs` per-stream processing, `pipeline.rs` transcription worker, `storage.rs` files/crash recovery/retention (see Meeting Mode; config in `config/meeting.rs`)
- `usage_stats.rs` - Usage telemetry types (moved out of config)
- `local_llm/` - In-app local LLM: `hardware.rs` (GPU/VRAM/RAM/disk probe), `presets.rs` (curated GGUFs + recommendation), `runtime.rs` (llama.cpp release asset picker + extract), `download.rs` (resumable, SHA-256-checked downloads), `server.rs` (args, port, log, health, benchmark, Windows kill-on-close job), `mod.rs` (`LocalLlmManager`, install flow, profile/chain wiring). Config in `config/local_llm.rs` (see Local LLM setup)
- `persist.rs` / `proc.rs` / `util.rs` - Shared helpers: atomic JSON writes + rolling backups; process spawning (Windows `CREATE_NO_WINDOW`); small utilities
- `win_env.rs` - Windows-only environment repair for everything the app spawns. Launching the app from an MSYS shell (Git Bash, or a terminal defaulting to bash — the usual `npm run tauri:dev` path) can hand it a PATH already mangled by MSYS's Windows↔POSIX conversion (`C;F:\Program Files\...`, or a POSIX entry appended with `:`), and every agent process inherits the damage — surfacing much later as `grep: command not found` inside an agent's Bash tool. `repair_process_env()` runs at the top of `run()` (the Windows counterpart to the macOS `fix_path_env::fix()`), detects the signatures no valid Windows PATH has, and rebuilds from the registry (machine + user `Environment\Path`, `%VAR%`-expanded, `%PATH%` deliberately left literal), keeping any intact runtime entry that still exists on disk; a clean PATH is left untouched. The report is logged from `setup` because the log plugin doesn't exist that early. `scrub_child_env()` additionally strips MSYS markers (`MSYSTEM` above all — its presence makes MSYS skip the PATH conversion) and POSIX-form `HOME`/`SHELL`/`TMPDIR` from the **sidecar spawn only**, not app-wide, since a user's launch-profile command may intentionally run bash. PATH health is logged at sidecar spawn and, from the sidecar, per session create (`describeEnvHealth` in `index.ts`, covering both the Claude `options.env` and the Codex app-server spawn env)
- `redirection_guard.rs` - Windows-only: sheds an **inherited RedirectionGuard** (`ProcessRedirectionTrustPolicy`). After an in-app update the MSI's `LaunchApplication` action starts the app from Windows Installer, which enforces the policy, and Windows propagates it to every child — so no agent could follow a user-created junction (`pnpm install` fails with "untrusted mount point (os error 448)", pnpm scripts with `MODULE_NOT_FOUND`; uv, fnm and Scoop shims too; npm repos look fine) until the next Explorer launch. `shed_inherited_guard()` runs first in `run()`, before the single-instance lock: if the policy is enforced it starts a fresh copy with Explorer as parent (`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`, same command line and working directory) and exits. An env marker stops a relaunch loop; debug builds only log (relaunching would detach `tauri dev`). The outcome is logged from `setup`
- `taskbar_pin_repair.rs` - Windows-only fix for the **blank taskbar pin icon after updates**. Shortcuts given an MSI Icon-table icon point at `%WINDIR%\Installer\{ProductCode}\ProductIcon`; every update is a major upgrade with a new ProductCode that deletes the old folder, and a taskbar pin is a *copy* of the shortcut the installer never updates, so it goes blank. `wix/main.wxs` therefore sets **no** `Icon` on its shortcuts (they use the exe's embedded icon — don't add it back); at startup this module retargets any `User Pinned` `.lnk` aimed at our exe whose icon is an `\Installer\{…}` path (or missing) to the exe, via `IShellLinkW` (AUMID property preserved). Setting the window icon / AUMID — the earlier attempts — never touched the pin
- `sequences/` - Sequence automation engine
- `webview_recovery.rs` - Windows-only: hooks WebView2's `ProcessFailed` on every window and reloads the page when its **renderer process exits** (a crashed renderer otherwise leaves the window blank white forever while the backend and agents keep running; Crashpad dumps in `%LOCALAPPDATA%\com.isirux.open-whisperer\EBWebView\Crashpad\reports` showed these as access violations inside the runtime's `msedge.dll`). Capped at 3 reloads per 2 min; WebView2's own unresponsive signal and browser-process deaths are only logged. A renderer can also **hang without exiting** (seen when an agent's runaway `esbuild` exhausted system commit memory), so every page sends `webview_heartbeat` every 10 s (root `+layout.svelte`) and a watchdog thread kills the environment's renderer processes (pids tracked via `ProcessInfosChanged`, verified as `msedgewebview2.exe`) when a **visible, non-minimized** window has been silent for 3 min — the crash handler then reloads it. Hidden windows and system sleep don't count as silence; at most 3 kills without a beat in between; debug builds only log. Relaunching the app (single-instance callback) shows the window and recovers right away if it doesn't beat within 20 s. On the reloaded page `sdkSessions.reattachRunningSessions()` (main layout, right after `loadSessionsFromDisk`, before the Smart Queue starts) asks the sidecar which sessions still have a turn in flight (`list_live_sdk_sessions` → sidecar `list_live_sessions`), re-subscribes them and puts them back to `querying` instead of idle; a second pass with `replay: true` re-sends pending AskUserQuestion / plan / Codex approvals and settles turns that ended mid-reattach. Output streamed while the window was dead is lost (no Rust-side buffer). Independently, sidecar `handleCreate` disposes any previous entry for the same id (`disposeSession`, shared with `handleClose`) so a re-registration never orphans a running agent process

**LLM Module (`src-tauri/src/llm/`):**

- `mod.rs` - Unified `LlmClient` supporting multiple providers with auto-fallback
- `types.rs` - Response types (SessionNameResult, InteractionAnalysis, TranscriptionCleanupResult, ModelRecommendation, RepoRecommendation)
- `api_types.rs` - API request/response types for Gemini and OpenAI APIs
- `features.rs` - Feature implementations (session naming, interaction detection, transcription cleanup, model recommendation, repo selection)
- `providers.rs` - Provider-specific implementations
- `utils.rs` - LLM utilities and helpers

**Commands (`src-tauri/src/commands/`):**

- `settings_cmds.rs` - Config load/save, repo management
- `audio_cmds.rs` - Audio transcription, Whisper connection testing
- `sdk_cmds.rs` - SDK session management (Claude + Codex), prompt sending, model/effort updates, MCP passthrough
- `realtime_cmds.rs` - Real-time transcription sessions (`test_realtime_connection`, `start_realtime_session`, `send_realtime_audio`, `stop_realtime_session`)
- `llm_cmds.rs` - LLM integration commands (session naming, interaction analysis, transcription cleanup, model/repo recommendations)
- `local_llm_cmds.rs` - Local LLM commands (`local_llm_probe` / `_presets` / `_status` / `_install` / `_cancel` / `_start` / `_stop` / `_uninstall` / `_benchmark` / `_set_routing`)
- `mcp_cmds.rs` - MCP server commands (connection testing, OAuth management)
- `input_cmds.rs` - System input simulation (clipboard-based text injection via enigo)
- `session_cmds.rs` - Session persistence commands
- `usage_cmds.rs` - Usage tracking commands
- `archive_cmds.rs` - Session archive index
- `launch_cmds.rs` - Launch profiles/commands
- `pile_cmds.rs` - Pile persistence: items, audio, captures (`save_capture`/`read_capture`/`delete_capture`/`list_captures`), screenshots
- `schedule_cmds.rs` - Native Scheduling persistence (`get_schedules`/`save_schedules`, opaque JSON `schedules.json`)
- `cli_cmds.rs` - `ow` CLI inbox (`take_cli_requests`/`write_cli_ack`/`path_is_dir`), inbox + CLI bin dir paths, and `cli_session_env` (the `OPENWHISPERER_SESSION_ID` / `OPENWHISPERER_INBOX_DIR` / PATH env pairs injected into every agent session)
- `screenshot_cmds.rs` - Screen capture (`capture_screenshot`, xcap)
- `image_cmds.rs` - `fetch_remote_image`: backend fetch of remote images (bypasses webview CORS, e.g. pasted Google-Docs HTML)
- `docker_cmds.rs` - `run_docker_setup`: one-click Docker setup for local STT servers (embeds `docker/` build contexts into the binary, writes them + a setup script to the config dir, launches a terminal running docker build/run)
- `debug_recordings_cmds.rs` - Recordings log persistence
- `sequence_cmds.rs` - Sequence engine commands
- `brainant_cmds.rs` - The board view's commands (`brainant_connection`, `brainant_connect` checks and keeps the token in the keyring, `brainant_disconnect`, `brainant_boards`, `brainant_board_cards`, `brainant_move_card`)
- `validation_cmds.rs` - Native validation pipeline run commands (see Validation Pipeline)
- `meeting_cmds.rs` - Meeting Mode commands (`meeting_start/stop/pause/resume/active/list/get/update/get_items/save_items/read_segment_audio/retry_segment/finalize/delete/list_input_devices/list_audio_processes`)
- `journal_cmds.rs` - Journal persistence (`get_journal`/`save_journal`, opaque JSON)
- `git_cmds.rs` - Git/worktree operations
- `log_cmds.rs` - In-memory app log
- `model_catalog_cmds.rs` - Live model catalog: `list_agent_models` (awaits the sidecar's `list_models`), `load_model_catalog` / `save_model_catalog` (opaque `model-catalog[.dev].json`)

### Sidecar (Node.js/TypeScript)

Located in `src-tauri/sidecar/`:

- `src/index.ts` - Node.js process communicating with Rust via JSON lines over stdin/stdout
- **Two providers:** Claude (`@anthropic-ai/claude-agent-sdk`) and OpenAI Codex (app-server); `inferProvider()` picks `"claude" | "openai"` per session
- **Codex execution:** always via `codex app-server` — a full JSON-RPC client implementation (turn tracking, item events, usage emission). The former `codex_mode: "Sdk" | "AppServer"` choice is gone; the sidecar hardcodes app-server for OpenAI sessions (the SDK-based session-query path `handleCodexQuery` and the `codex_mode` config field remain as unreachable vestiges). `@openai/codex-sdk` itself is still in active use — the generation helper `generate_repo_description_with_codex` runs one-off Codex threads through it
- Handles session creation, query execution, tool calls, and streaming responses
- Supports multimodal prompts (text + images via base64 content blocks)
- **Effort levels** via `update_effort` (`low|medium|high|xhigh|max` or off); Claude passes through natively, OpenAI clamps per model (Codex's `model/list` effort levels once fetched, else GPT-6 / GPT-5.6 accept `max`, older Codex models cap at `high`); effort is plumbed to Codex via `effort` on `turn/start`
- Live model switching via `update_model`
- Permission mode defaults to `acceptEdits`; the SDK's native `ExitPlanMode` is intercepted via `canUseTool` and surfaced to the user as a plan-approval dialog (approve / deny / approve-with-note)
- Session restoration with conversation history context injection
- Progressive usage tracking during streaming (input/output/cache tokens)
- Subagent lifecycle events via SDK hooks
- Query interruption via `iterator.interrupt()` for proper cleanup
- Codex-powered generation helper (`generate_repo_description_with_codex`)
- Built via esbuild, bundles to single `dist/index.js`

## Effort Levels

SDK sessions carry a per-session effort level (off, `low`, `medium`, `high`, `xhigh`, `max`) selected via `EffortToggle` or recommended by the LLM integration. Claude maps effort natively; OpenAI clamps to the model's supported ceiling as reported by Codex `model/list` (name heuristic before the first fetch: `max` for GPT-6 / GPT-5.6, `high` for older Codex models).

## Live Model Catalog

Models are not hand-maintained: the sidecar's `list_models` asks each provider what it offers — Claude via `query().supportedModels()` on a throwaway query whose prompt stream never yields (no model turn, ~1 s; aliases like `opus` → `resolvedModel`, `default` marks the recommended one), Codex via a short-lived `codex app-server` → `model/list` (hidden models skipped, `upgrade` ⇒ legacy; spawns the vendored `codex.exe` directly on Windows) — see `sidecar/src/modelCatalog.ts`. Rust `list_agent_models` awaits the reply; `stores/modelCatalog.ts` caches the result in `model-catalog.json`, applies it at startup (before sessions restore), and refreshes each enabled provider 8 s after launch when older than 6 h or the app version changed (Refresh button in Settings → Claude / Codex). `applyListedModels` (`utils/modelLists.svelte.ts`) replaces the `$state` lists in place — labels, titles, effort ceilings (`supportedEffortLevels` / `supportedReasoningEfforts`) come from the provider; context window from `[1m]` or a name heuristic; bootstrap models missing from the listing stay as `legacy` so saved selections resolve. **Auto-enable:** a never-seen, non-legacy model is prepended to `enabled_models` / `enabled_openai_models` when it is at least as new as every known model of its family (`pickNewModelsToEnable`: `claude-sonnet-5-5` yes, `claude-sonnet-4-6` no). The sidecar's `mapEffortForProvider` also uses Codex's listed effort levels once fetched. The bootstrap snapshot (`BOOTSTRAP_*_MODELS`) is only the offline/first-run fallback — adding a new model needs no code change.

## Key Data Flow

1. User presses hotkey → `recording.startRecording()` captures audio
2. (Optional) Realtime provider streams live transcription during recording
3. Stop recording → auto-sends if app not focused
4. (Optional) LLM cleans transcription, recommends model/effort level
5. (Optional) LLM recommends repository based on prompt content
6. `sdkSessions.createSession(...)` creates SDK session (provider, model, effort)
7. Sidecar process spawned if needed, session registered
8. `sdkSessions.sendPrompt(id, prompt, images?)` sends prompt to sidecar (supports multimodal)
9. Sidecar runs query with the provider SDK
10. Events emitted:
    - `sdk-text-${id}` - Text content from assistant
    - `sdk-tool-start-${id}` / `sdk-tool-result-${id}` - Tool call lifecycle
    - `sdk-progressive-usage-${id}` - Live token counts during streaming
    - `sdk-output-tokens-${id}` - Output-token growth (throughput meter only, never accounting)
    - `sdk-usage-${id}` - Final usage stats (tokens, cost, duration)
    - `sdk-subagent-start-${id}` / `sdk-subagent-stop-${id}` - Subagent lifecycle
    - `sdk-done-${id}` / `sdk-error-${id}` - Query completion
11. Frontend updates store → SdkView renders streaming responses, tool calls, and usage stats
12. Session state persisted → can be restored after app restart with conversation history
13. (On completion) LLM analyzes for session naming and interaction detection

## Windows Configuration

Defined in `tauri.conf.json`:

- `main` - Primary application window (1200x800, decorated)
- `overlay` - Floating recording indicator (transparent, always-on-top, initially hidden)

> **Dev-config gotcha:** `tauri.dev.conf.json` merges over `tauri.conf.json` with JSON Merge Patch semantics — **arrays are replaced, not merged**. Its `app.windows` must therefore list every window in full; a partial list (e.g. just `main`) silently drops the overlay window in dev builds.

## Configuration

App config stored in system config directory (`open-whisperer/config.json`), versioned with a migration ladder (`config/migration.rs`):

- `sdk_provider` / auth methods / `CodexMode` - Provider selection and per-provider execution settings
- `theme` - Midnight | Slate | Snow | Sand
- `whisper` - Batch transcription provider, endpoint, model, language, Docker settings
- `realtime` - Real-time transcription config (on-disk key `realtime`, renamed from `vosk` in the v3→v4 config migration): `provider` (RealtimeProvider), `transcription_mode` (Whisper | Realtime | Both), per-provider endpoints, Docker settings
- `hotkeys` - Global shortcuts (toggle recording, send prompt, switch repo, transcribe to input, pile recording)
- `repos` - Repositories with paths, descriptions/keywords/vocabulary, icon/color, default models, MCP server and launch profile associations, GitHub link + gh account (see Per-Repo GitHub Integration)
- `audio` - Recording device, stop action (`record_and_send_action`: send/prepare/pile), screenshot capture, sound settings
- `voice_commands` / `open_mic` - Voice command and wake-word settings
- `overlay` / `system` - Overlay position/visibility; tray, autostart, single instance, dev mode, `update_check` (Off | Notify | Auto)
- `llm` - LLM integration settings (named provider profiles, fast/quality routing chains, features, auto-model priority/effort; API keys per profile in the keyring)
- `mcp` - MCP server configuration (global servers list, OAuth)
- `queue` - Smart Queue settings (rate-limit queueing, stagger)
- `meeting` - Meeting Mode (`MeetingConfig`: capture sources, process targets, VAD, transcription override, triage interval, auto-pile, retention)
- `sequences` - Sequence engine settings (notification channels)
- `prompt_chips` / `pane_layout` / `sessions_view` - UI state
- `enabled_providers` / `onboarding_completed` - Provider surfacing + first-run wizard flag (see Onboarding)

## Onboarding

First-run setup wizard at `src/routes/onboarding/+page.svelte` — deliberately **outside the `(main)` route group** (like the overlay) so it renders full-screen with no AppHeader/rail. Step components live in `src/lib/components/onboarding/` (`WelcomeStep`, `MicrophoneStep`, `TranscriptionStep`, `AgentStep`, `LlmStep`, `RepoStep`).

- **Trigger:** `AppConfig.onboarding_completed` (default false). The `(main)` layout redirects to `/onboarding` right after settings load when it's false; finishing/skipping the wizard sets it and navigates back (remounting the layout runs the normal startup path). Migration v2→v3 stamps `true` on any config already on disk, so **only truly fresh installs see the wizard** (regression test in `config/mod.rs`).
- **Flow:** Welcome (Voice vs Text — sets `system.voice_mode_disabled`; Text skips the mic/transcription steps) → Microphone (device + live level meter) → Transcription (Docker-only: `check_docker` probe with auto-polling, one-click Moonshine + Whisper container setup, "say hello hello" test via `transcribe_audio`) → Agent (choose Claude / Codex / Both) → LLM (Groq-first key + connection test, or "Run locally" → the shared `LocalLlmSetup`) → Repository. Progress persists to config on every step change. "Run Setup Again" lives in Settings → System.
- **Provider enablement:** `AppConfig.enabled_providers { claude, openai }` (chosen in the Agent step, editable in Settings → General). A disabled provider is hidden app-wide: AppHeader toggle, SessionSetupView picker, RepositoryView/ReposTab default-provider options, and its settings tab. Toggles keep `sdk_provider` inside the enabled set; at least one must stay enabled.
- **Backend:** `check_docker` (`docker_cmds.rs`) probes `docker --version` + `docker info` windowlessly. `run_docker_setup` also accepts provider `"whisper"` — an empty embedded context means run-only (pull the public image, no `docker build`).

## App Updates

In-app updates via the Tauri v2 updater plugin (`tauri-plugin-updater` + `tauri-plugin-process`, registered in `lib.rs`; permissions in `capabilities/default.json`).

- **Endpoint:** static `latest.json` on the newest GitHub release (`https://github.com/iSirux/OpenWhisperer/releases/latest/download/latest.json`), generated automatically by `tauri-apps/tauri-action` in `.github/workflows/release.yml` (all matrix platforms — Windows x64/arm64, macOS aarch64/x64, Linux x64 — merge into one manifest). `bundle.createUpdaterArtifacts` is enabled in `tauri.conf.json`.
- **Signing:** updates are minisign-verified against the `pubkey` in `tauri.conf.json`. CI signs with the `TAURI_SIGNING_PRIVATE_KEY` repo secret (no password); the private key lives at `~/.tauri/openwhisperer.key` on the maintainer's machine. Losing it means existing installs can never update again.
- **Versioning:** the release workflow auto-computes the next version from the latest `v*` git tag (bump type selectable at dispatch: minor default / patch / major, plus an explicit override input) and stamps it into `tauri.conf.json` before building — the updater compares against that version, so releases don't require a manual version bump in git. Git tags are the source of truth for computing the next version; after a successful release a final workflow job commits the new version back to `main` (`tauri.conf.json`, `package.json`, `package-lock.json`) so the checked-in manifests stay in sync.
- **Frontend:** `stores/updater.ts` (check/download/install state machine); startup check in `(main)/+layout.svelte` per `system.update_check` (Off | Notify | Auto, default Notify; skipped in dev builds). A found update is **downloaded in the background** right away (`Update.download`, bytes held Rust-side) → status `ready`; the header pill in `AppHeader` appears then and **one click installs + restarts** (`install()`, no re-download). Superseded handles are `close()`d to free the bytes. Manual check + install UI in `AboutTab`; mode selector in `SystemTab`.
- **Cleanup:** on Windows the plugin keeps `%TEMP%\OpenWhisperer-<ver>-updater-*` folders (installer) forever; `updater_cleanup.rs` sweeps them at startup.
- **Windows:** `installMode: "passive"` — the app exits while the installer runs, so post-install "restart" UI is only reachable on macOS/Linux.
- **macOS:** builds are **not Apple-signed or notarized** (no Apple Developer certificate). First launch requires clearing quarantine (`xattr -cr /Applications/OpenWhisperer.app`) — documented in the README and the release body. Updater artifacts are still minisign-verified. Linux in-app updates work via the AppImage only (deb/rpm users update manually).

## Key Technologies

**Frontend:** SvelteKit 2.9, Svelte 5, TypeScript 5.6, TailwindCSS 4.1, Vite 6, marked + highlight.js, @xyflow/svelte (sequence editor), paneforge (split panes)
**Backend:** Rust, Tauri v2, reqwest, tokio-tungstenite, parking_lot, serde, enigo, xcap
**Sidecar:** Node.js, TypeScript, @anthropic-ai/claude-agent-sdk, @openai/codex-sdk, esbuild

## SDK Session Features

- **Session Persistence:** SDK sessions are persisted and can be restored after app restart
- **Conversation History:** Restored sessions inject previous conversation as context for continuity
- **Resume after shutdown/crash:** a session saved mid-turn is restored idle, then `resumeInterruptedSessions` (main layout, after `reattachRunningSessions`, before the Smart Queue starts) parks a "carry on" turn (`utils/restartResume.ts`, `RateLimitedState.restartResume`) at the **front** of its queue as a ghost bubble with Cancel. The Smart Queue sends it first, so turns queued behind the cut-off turn wait for it and don't fire on startup. Skipped when the turn was waiting on a question/plan approval; parked turns also wait behind such a restored dialog.
- **Multimodal Prompts:** Paste or drag-drop images (auto-compressed to 5MB limit)
- **Progressive Usage:** Live token counts update during streaming before final usage event
- **Usage accounting:** a Claude result's `total_cost_usd` and `duration_api_ms` are the CLI process's **running totals**. They carry over on resume, and the carried-over total can be stale. Tokens, `duration_ms` and `num_turns` are per turn. Never sum the running totals: `utils/usageCost.ts` (`stepCumulativeUsage`) works out each turn's share. `usage.queryUsage[]` stores the raw values, and `persistedToSdkSession` rebuilds the session totals from them on load (`correctedCumulativeTotals`), so sessions recorded before Nov 2026, which were inflated 5–20× by summing, display correctly. The `ow` CLI applies the same correction. Codex app-server `tokenUsage.total` is the thread's running total too, so the sidecar sends only its growth and the context bar uses `tokenUsage.last`
- **Effort Levels:** Per-session effort selection (off/low/medium/high/xhigh/max)
- **Plan Approval:** Native SDK plan mode surfaced as an approve/deny dialog (`PlanApprovalDialog`)
- **Subagent Tracking:** Visual indicators when the agent spawns subagents
- **Background Task Tracking:** SDK `task_started`/`task_notification` events feed `SdkSession.liveBackgroundTasks`, classified as `agent` (background subagents, task_type `local_agent`/`local_workflow`), `command` (backgrounded bash expected to finish — defers session completion like subagents), or `server` (bash matching `settings.server_command_patterns`, e.g. `npm run dev` — shown as running but never blocks completion; patterns editable in Settings → General). Caveats learned from real traffic: the SDK emits task events for FOREGROUND bash too (the vast majority), so `local_bash` tasks are only tracked when the correlated Bash `tool_use` has `run_in_background: true` — or when its result says Claude Code moved it to the background after the 120 s timeout ("moved to the background (ID: …)", registered from the tool_result). The latter matters: the agent then ends its turn "waiting for the completion notification", and a hung command (e.g. a path-less `rg` in a command containing a heredoc — Claude Code hands such commands a never-closed stdin pipe) would otherwise leave the session reading Done with an orphan process. Each command/server row in `SdkView` shows its run time and a **Stop** button (`stopBackgroundTask` → `stop_sdk_task` → sidecar `stop_task` → `query.stopTask`, which works between turns because prompts are stream-injected into one long-lived query); the SDK answers with a `stopped` task_notification that wakes the agent; and `task_notification` arrives with `taskType` undefined, so bash-ness on completion is resolved from the tracked task or the tool_use block. Bash task events are never rendered as transcript messages (the Bash tool block already renders the run); background tasks survive across turns and are cleared on stop/error/restart. **Lost lifecycle events can't hang a session:** a deferred completion (sdk-done arrived while background work was live) arms an activity-reset watchdog — any inbound agent event pushes it out, 15 minutes of total silence force-finalizes. At finalize, non-`server` live tasks are dropped (they'd otherwise silently re-defer every later turn) and any `task_started` with no `task_completed` gets a synthetic `stopped` marker so its task block stops reading "Running". The renderer pairs task blocks by `toolUseId` **and** falls back to `taskId` — both ids are optional-ish in the SDK's task messages, and `task_completed` is the only authoritative terminal signal for an async subagent
- **Per-Session Models & Providers:** Each session tracks its own provider/model selection independently
- **Fork & Rerun:** Fork a session; re-run a prompt (`ForkButton`, `RerunDropdown`)
- **Rate-Limit Handling:** Rate-limited turns are kept on the session and re-sent by the Smart Queue when the window resets
- **Duration Tracking:** Timer-based work duration that survives session restore
- **Unread Markers:** Sessions marked as unread when completed while not viewing
- **AI Metadata:** LLM-generated session names, summaries, and categories

## Session Auto-Persistence System

The session persistence layer (`src/lib/stores/sessionPersistence.ts`) uses an **auto-persist by exclusion** pattern. This means:

- **All session fields are automatically persisted by default**
- **To add new persistable fields:** Just add them to the type definition - they'll be auto-persisted
- **To exclude non-persistable fields:** Add them to `NON_PERSISTABLE_FIELDS`
- **For fields needing transformation:** Add them to `FIELD_TRANSFORMERS`
- **Delta autosave:** while a session streams, `upsert_persisted_sdk_sessions` receives only the messages after the common prefix (by reference) with the last-saved array; Rust rebases it on a small parsed-session cache (`SessionCache`) or the data file, and returns `needsFullSdkSessionIds` when the base doesn't match. On-disk format is unchanged.

**Invariant: never mutate `SdkSession.messages` (or a message) in place** — always build a new array/object. The delta autosave, the sidebar's incremental transcript scan (`composables/transcriptScan.ts`), and SdkView's incremental render pipeline (`sdk/incrementalRenderPipeline.ts`) all detect changes by reference. Relatedly, sidecar event handlers write through `sdkSessions.queue()` (`stores/batchedWritable.ts`: one store write per frame; `get`/`subscribe`/`update`/`set` flush first), and components holding sessions use `$state.raw` so proxies don't break identity caches. Tool-result text is capped for display in the sidecar (`toolOutputCap.ts`); the agent still sees the full output.

## Smart Queue

A single global driver (`src/lib/stores/smartQueue.ts`, started in `(main)/+layout.svelte`) that dispatches deferred SDK work once a provider's usage window resets, a user-scheduled window boundary passes, or a repo/worktree scope goes idle. Two waiting shapes, one driver:

- `status: 'queued'` — a never-launched session, dispatched via `launchPrepared`
- `parkedTurns[]` — a live session's pending turns to send, each dispatched via `continueRateLimited(id, turnId)` (mid-run rejection, deferred follow-ups, scheduled turns). Several can be parked at once (e.g. a 09:00 send plus a mid-run rejection); they are ordered oldest-first, dispatched one per drain pass, and **every parked turn additionally waits for its own session to go idle** so a dispatch never interrupts a running agent. Each turn carries a stable `id` pairing it with its ghost bubble (`SdkMessage.queuedTurnId`); the legacy single `rateLimited` slot is migrated into the array on load

Three `QueueReason` triggers: `rate_limit` (window exhausted), `scheduled` (user-picked 5h/7d boundary), and `after_sessions` — run once the waited-on scope goes idle. Parked follow-up turns carry an `AfterSessionsScope`: `'worktree'` (every session in the same repo+worktree, same `cwd`, via `hasBusySessionsInScope` in `sdkSessions.ts`; a running validation run in that cwd also counts as busy) or `'session'` (just the own session's running query). **Send-timing modifiers are uniform app-wide: plain = default action, Ctrl = now, Shift = when this session is idle, Ctrl+Shift = when the worktree is idle, Ctrl+Shift+Alt = queue for the next 5h reset** (`utils/sendTiming.ts` maps events to a `SendTiming`; `modifierCombo` hint badges from `ctrlHint.ts`). The same combos work with hold-Space (plain Space = dictate into the draft; modifier+Space = record-and-send with that timing, combined with the typed draft) in both the session view and the New Session view (including its global unfocused-Space gesture). `after_sessions` is entered via Shift/Ctrl+Shift on Send or Ctrl+Shift+Enter (`queueTurnAfterSessions`; Shift+Enter stays newline, so session-idle has no Enter shortcut), Shift/Ctrl+Shift on Start in the New Session view (`schedule: 'after_sessions'`, always worktree scope — no session exists yet), modifier-clicks on quick actions, or the schedule-menu items; it dispatches even when the Smart Queue master toggle is off (explicit per-item user action). **Worktree-idle items fire strictly FIFO per worktree** across sessions and providers: `worktreeIdleQueue` (`sdkSessions.ts`) lists every waiting worktree-scope item (queued launches + parked turns) for a cwd oldest-first and only its head is ready, so several queued back to back run one after another in order; `queueTurnAfterSessions` also parks instead of sending immediately when anything is already waiting in that worktree. The launch-profile analog is Ctrl+Shift+click on a `LaunchBar` profile button → `launchStore.queueUntilRepoIdle` (waits on the whole scope), while plain/Shift+click during an agent run → `queueAfterAgent` (single-session `sdk-done` listener) and Ctrl+click force-launches now.

Exhaustion detection lives in `queueDetection.ts` (threshold ≥100% utilization of the 5h or 7d window, per provider — Claude and Codex both) which deliberately imports neither `sdkSessions` nor `smartQueue` to break the import cycle. Draining is FIFO per provider with configurable fuzzy stagger (`settings.queue`, Settings → Smart Queue). UI: `QueueIndicator` (header, also folds in the next native-schedule fire) and `RateLimitBanner` (session). Distinct from `createSessionQueue` in `sessionLaunch.ts`, which is just a sequential batch-launch stagger.

**Dispatch policy (deliberate):** the Smart Queue master toggle and the fuzzy reset delays gate/apply **only to `rate_limit` items** — `scheduled` and `after_sessions` are explicit per-item user actions that always dispatch, undelayed and hoisted ahead of rate-limit items in the drain order. The `scheduled` readiness branch fires purely on `now > targetStartAt` (no exhaustion hold; if the provider rejects, the item re-parks as `rate_limit`). `nextQueueResetAt` reads `targetStartAt ?? resetsAt`. `status: 'queued'` sessions are exempt from the `max_sessions` overflow-archiving sweep (a far-future scheduled session must not be archived away).

## Native Scheduling

Schedule session starts and in-session messages at custom times and on recurring rules — the lightweight, native alternative to Sequences (spec: `docs/scheduling-feature-spec.md`; local PC wall clock is the source of truth, no timezone knob, same policy as the sequences scheduler). Two rails, one user-facing schedule menu:

- **One-shot custom time rides the existing Smart Queue rails.** `startSetupSession`/`launchSession`/`handleSetupSessionStart` accept `schedule: { at: epoch ms }` (alongside the existing `'5h' | '7d' | 'after_sessions'`) → session parks as `status: 'queued'` with `queueInfo = { reason: 'scheduled', targetStartAt: at }` (no `window`). In-session turns use `sdkSessions.queueTurnAtTime(id, prompt, images, at, action?)` → appends `{ reason: 'scheduled', targetStartAt: at }` to `parkedTurns` (no `resetsAt`/`window`) + a ghost message with `queued: 'at_time'`. The Smart Queue's existing `scheduled` branch fires both within ±30s. Custom-time shapes render "Scheduled for tomorrow 09:00"-style labels (`formatScheduleTarget` in `utils/duration.ts`) in `SdkView`'s queued panel, `SessionListItem`'s queue badge, `RateLimitBanner`, and `QueuedTurnGhost`.
- **Recurring (and managed one-shots) are a durable `Schedule` entity** in `src/lib/stores/schedules.ts`, persisted to `schedules.json` (`schedule_cmds.rs`: `get_schedules`/`save_schedules`, opaque JSON, frontend owns the schema, `.dev.json` split — pile pattern). A schedule *spawns* sessions/turns when it fires; it is never consumed. Shape: `target` (`session` — concrete repoId/model/effort/provider/account/worktree, never auto-repo; or `message` — bound sessionId with `ifSessionGone: 'skip' | 'launch_new'` + creation-time fallback snapshot, optional `action: 'compact'`), `when` (`{ kind: 'at' }` or `{ kind: 'recurring', rule }` — daily / weekly with day set + every-N-weeks / monthly day 1..28 or `'last'` / every-N-days, plus `endAt`/`maxRuns`), `waitForIdle`, `catchUp: 'skip' | 'run_once'`, computed+persisted `nextFireAt`, bounded run `history` (20). Pure exported `computeNextFire` does the local-time recurrence math.
- **Driver** (`startSchedules()`, started after `schedules.load()` in the main layout): 30s tick; idle-hold (session targets with `waitForIdle` wait on the repo scope; message targets always wait for their session to be idle); **advance-before-fire, unconditionally** (a failed run never stalls the series); catch-up on load per `catchUp` (missed occurrences coalesce into one `run_once` fire, or `skip` advances with a history entry); same-tick launches go through a staggered `createSessionQueue`. Session launches use `launchSession` with `tag: { schedule }` (→ `SdkSession.scheduleTag`, persisted via `schedule_tag` on `PersistedSdkSession`) and `onWorktreeError: 'fail'` (a new `LaunchSessionOptions` option — unattended runs must never silently fall back to editing the main repo; `'fallback'` remains the default elsewhere). Exhausted-at-fire-time launches park as `rate_limit` and are recorded as `deferred` in history.
- **Schedule notice:** every fired prompt carries a `<system-message>` provenance block (`buildScheduleNotice` in `schedules.ts`) so the agent knows the turn came from a schedule rather than a user typing just now — label, `describeScheduleSpec` pattern, "this is run #N", the previous run's time, and the next fire time; one-shots get only the first two lines. Deliberately **descriptive only** — no behavioural instructions, so scheduled agents behave exactly like interactive ones — and always on (provenance, not a preference). Session targets ride the existing invisible `systemPrompt` rail (appended to Claude's preset / prepended to the first Codex turn, and preserved as `preparedSystemPrompt` when the launch parks in the Smart Queue); message targets have no such rail mid-session, so it rides `sendPrompt`'s `opts.systemNotice` — folded into the sent prompt next to `SCREENSHOT_PROMPT_NOTICE`, never into the transcript message. Compaction turns get none (no prompt to frame).
- **UI:** third sidebar tab **Sessions | Pile | Scheduled** (`ScheduleList` cards: pattern summary via `describeScheduleSpec`, countdown, enable toggle, Run now — fires without advancing the recurrence — and Skip next / Duplicate / Delete) with `ScheduleDetailView` as the main-pane editor (label, prompt, target section, One time ↔ Recurring timing via `ScheduleTimePicker` presets + `RecurrenceEditor`, waitForIdle/catchUp, run history linking to launched sessions). Entry points: the schedule split-button menus in `SdkPromptInput` (live session → "At a time…" = `queueTurnAtTime`, "Recurring…" = message-target schedule) and `SessionSetupView` ("At a time…" = `schedule: { at }`, "Recurring…" = session-target schedule; disabled in auto-repo mode). Components in `src/lib/components/schedule/`.
- **Run outcome tracking:** a run is recorded when it launches or its turn is sent. `watchRunOutcome` then follows that first turn until it ends, the session closes, or 24 h pass, and corrects the history entry. The decision logic is in `utils/scheduleRunOutcome.ts` (`evaluateScheduledTurn` / `classifyRunError`).
  - Claude Code reports API and auth failures as the turn's **final assistant text** followed by a normal `done`, not as an error message. Examples: "Failed to authenticate: OAuth session expired…", "API Error: 529 Overloaded…".
  - So a short final text starting with a known error prefix counts as failed, as does an `error` message. A rate-limit park becomes `deferred`. Failed entries get a short `note` and the raw `error`.
  - **Transient errors** (529/overloaded, 429, 5xx, network) get ONE retry after 5 min, re-sent into the same session with a descriptive notice. The retry is its own entry (`retryOf`), and the original's `retry` goes `pending → sent | skipped`. It's skipped if the session is gone, busy, or the user already continued it.
  - **Auth and other final failures** fire a system notification, combined within 30 s.
  - A restart mid-turn leaves the run as recorded, and a pending retry loads as `skipped`.
  - A failed last run gives the `ScheduleList` card a red border and dot.
- **Limits:** nothing fires while the app is fully closed (tray keeps the webview alive — hidden-window timers may be throttled to ~1 min, fine at minute granularity); catch-up runs on next launch. Schedules store text prompts only (no images).

### `ow` CLI (agent-driven scheduling)

A standalone Rust CLI (`cli/`, binary `ow`) that Claude Code / Codex call from inside a session — "schedule a follow-up on this feature tomorrow" — taught by a skill (`cli/skill/SKILL.md`, installed to `~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills`, `$CLAUDE_CONFIG_DIR`/`$CODEX_HOME` and every agent account's `<profile>/skills` by `ow install-skills`; Claude Code and Codex read personal skills only from the profile a session is pinned to, so an account session never sees `~/.claude/skills`. `create_agent_account` / `update_agent_account` also drop it into a new or re-pointed profile when the CLI is installed (`install_account_skill`), and Settings → System counts those copies). Spec: `docs/cli-scheduling-spec.md`.

- **Transport is files, not HTTP:** the CLI writes `<config dir>/cli-inbox[-dev]/<id>.request.json` atomically; `stores/cliInbox.ts` polls `take_cli_requests` every 2 s, applies the request through the normal store paths (`schedules.add` / `launchSession`), and answers with `<id>.ack.json` (`cli_cmds.rs`). `schedule` requests left behind while the app was closed are applied on next launch; other kinds expire after 60 s.
- **Session identity:** `create_sdk_session` injects `OPENWHISPERER_SESSION_ID` and `OPENWHISPERER_INBOX_DIR` into every agent session (same env rail as `GH_TOKEN`), and prepends the CLI bin dir (`%LOCALAPPDATA%\OpenWhisperer\bin` / `~/.local/bin`) to PATH when it exists — so `ow` works inside sessions without a terminal restart.
- **Repo/worktree:** the CLI detects the main worktree root (`git rev-parse --git-common-dir`) and the cwd's worktree; the app matches the root against registered repos (`--repo <name>` overrides). Default target is a **new session in the same worktree**, inheriting the invoking session's model and effort; `--same-session` makes a message-target schedule (`ifSessionGone: 'launch_new'`). `ScheduleSessionTarget.worktreePath` (and the message fallback's) is new for this: an existing worktree to run in; **if it is gone at fire time the run falls back to the main checkout** (all schedule kinds — deliberate exception to the "unattended runs never touch main" rule, noted on the run via `ScheduleRun.note`). `waitForIdle` is scoped to that cwd. `Schedule.source: 'cli'` shows a CLI badge in the Scheduled tab.
- **Run now:** `ow run` → `launchSession` directly (no Schedule entity); `ow run --same-session` → a due message-target schedule so it waits for the session to be idle instead of colliding with a running turn.
- **Reading sessions & leaving findings (ow 0.4.0)** — for agents that review past work, e.g. a weekly workflow review:
  - `ow sessions [--since 7d] [--repo] [--scheduled|--interactive] [--limit N] [--json]` and `ow transcript <id> [--user-only|--full] [--max-chars N]` are read-only (`cli/src/sessions.rs`). They read `sessions[-dev]/` and `archive[-dev]/` directly, with no inbox, and work while the app is closed. The instance is picked from `OPENWHISPERER_INBOX_DIR`'s parent, else `--dev`. Session files are only opened for rows being printed or filtered.
  - `ArchiveEntry` carries `scheduleId`/`scheduleLabel`, `prNumber`/`prState`, `cwd`, `effortLevel`, `lastActivityAt`, `userMessageCount` and `accountId`. `userMessageCount` + `accountId` mark a complete entry; older entries are filled in from their session file.
  - `ow pile add` (kind `pile_add`) → `pile.addTextItem` with `PileItemSource { kind: 'cli', session_id, … }`, shown with an "Agent" badge.
  - `ow quick-action|chip list|add|remove`: `list` reads `config[.dev].json`; `add`/`remove` (kinds `quick_action`/`chip`) apply through `settings.save` in `cliInbox.ts`.
  - `pile_add`, `quick_action` and `chip` are durable kinds like `schedule`: applied on the next launch, never expired.
- **Accounts (ow 0.5.0):** `--account <id|label|part of label|auto>` on `run`/`schedule` pins the launch to an agent account. `findAccount` / `checkAccountForLaunch` in `cliInbox.ts` refuse unknown, ambiguous, disabled, wrong-provider or repo-disallowed accounts. A machine login stays as its `default-*` id so pace auto-select doesn't re-route it. Without `--model`, the account's provider picks the model. `auto` skips inheriting the invoking session's account (the default) and leaves it open for launch-time pace selection. `ow accounts` (kind `accounts`, not durable, 30 s CLI timeout) has the app refresh stale usage (≤ 8 s), then report per account: 5h/7d %, resets, active per-model weekly caps, extra usage, `scoreAccount` headroom, repo-allowed flag and the next auto pick. `ow sessions` has an ACCOUNT column; `ArchiveEntry.accountId` (always set on new entries, machine login as `default-*`) is part of what marks an archive entry complete.
- **Supervising sessions & repos (ow 0.6.0):** `ow repo list|add|remove` and `ow run --add-repo` register folders (`registerRepo` in `cliInbox.ts`: `repos.addRepo` + the repository view's GitHub/gh-account detection; refuses subfolders, linked worktrees and duplicate names; repeat-safe; `repo_add` is durable). `ow status` / `ow wait` read `<inbox>/status.json`, a live snapshot of every session (state working/waiting/idle/failed/queued/draft, what it waits for, transcript length as cursor, pending turns) that `stores/cliStatus.ts` writes on change + a 15 s heartbeat and `shutdown_app` deletes; `ow transcript --since <cursor>` reads only new messages. `ow send` (→ `sendPrompt(…, { systemNotice, sentBy })` — sent now, joining a working session's running turn; `--queue` → `queueTurnAfterSessions(…, 'session', …)` waits for idle), `ow stop` (→ `stopQuery`; ends the whole agent process, so with live subagents/background commands it's refused unless `--force`, see `utils/liveWork.ts`) and `ow archive` (→ `closeSession`) act on other sessions, and `ow reopen <id>...` (0.8.0 → `archive.unarchiveEntry(id, { background: true })`) brings archived ones back idle without touching the active session or view: turns still parked at archive time are dropped, since the Smart Queue would send them, and it's refused at `max_sessions`, since the next save would archive another session; never the invoking one (`--self` for stop/archive), `send` refuses sessions waiting on the user unless `--queue`, and agent-to-agent chains stop after 4 hops (`SdkMessage.sentBy.hop`). Agent-sent turns carry `sentBy` (persisted opaque) and render with a "From agent" badge. Answering questions / approving plans or permissions for another session is deliberately not possible. Spec section in `docs/cli-scheduling-spec.md`.
- **Model picks the provider:** there is no `--provider` flag. `--model` takes a short alias (`opus`, `astra`, `terra`) that `cliInbox.ts` expands via `resolveModelAlias` and validates against the catalog (unknown name / disabled provider → refused in the ack, with the available models listed); `getProviderForModel` then derives the provider. Effort inherits from the invoking session even when the model moves the run to the other provider (clamped by `clampEffortForModel`); an account only inherits within its own provider. The request's `provider` field is retained but deprecated — honored only when no model was requested, so an `ow` binary older than 0.2.0 keeps working.
- **Bundled + one-click install:** `scripts/build-cli.mjs` (`npm run cli:build`, run by `tauri:dev` and `beforeBuildCommand`, honours `TAURI_ENV_TARGET_TRIPLE` for CI cross builds) builds `cli/` and stages `src-tauri/binaries/ow-<triple>[.exe]`, which `bundle.externalBin` ships next to the app executable (tauri-build also copies it to `target/debug/` for dev — **a cargo build fails if it isn't staged**, so run `npm run cli:build` before a bare `cargo check`). Settings → System → "Agent CLI (ow)" (`get_cli_status` / `install_cli` in `cli_cmds.rs`) shows installed vs bundled version and skill freshness (installed SKILL.md compared to the one compiled into the app) and runs the bundled binary's `self-install` windowlessly: copy to the bin dir, add it to the user PATH (Windows registry, `REG_EXPAND_SZ` preserved), write the skills. `npm run cli:install` is the headless equivalent.

## Sequences

Node-based automation (`src-tauri/src/sequences/` engine + `sequence_cmds.rs`; frontend `stores/sequences.ts`, `stores/sequenceExecutions.ts`, `components/sequences/`, routes `/sequences` and `/sequences/editor`). Sequences are defined as YAML-importable graphs of nodes (AI, git, GitHub, control, action, trigger categories per `utils/sequenceConverter.ts`), edited on an `@xyflow/svelte` canvas, and executed by the backend with per-node status/log events, schedules/event triggers, and completion notifications (sound + system notification, channels configured in Settings → Sequences).

## Real-Time Transcription

Optional live transcription runs alongside Whisper. The old Vosk-only integration is now a **multi-provider realtime abstraction**:

- **Providers** (`RealtimeProvider`): **Moonshine** (default/recommended — Whisper-level accuracy), Vosk, VoiceStreamAI, Speaches, SherpaOnnx. Backend clients live in `src-tauri/src/realtime.rs` behind a common `RealtimeSession` trait.
- **Transcription mode** (`TranscriptionMode`): Whisper | Realtime | Both — which engine produces the *final* transcript (configured in Settings → Transcription).
- Config lives under the `realtime` key / `RealtimeConfig` struct (renamed from `vosk` / `VoskConfig` in the v3→v4 migration; a `#[serde(alias = "vosk")]` also loads any pre-migration config).
- **Docker:** `docker/` at the repo root holds CPU-only build contexts (moonshine shim on port 2702 speaking the Vosk WebSocket protocol, sherpa-onnx on 6006; real Vosk uses 2700, Speaches 2701). `run_docker_setup` embeds these at compile time and drives a one-click terminal build/run from settings.

### Data Flow

1. User starts recording → audio captured via MediaRecorder (WebM for Whisper)
2. Simultaneously, PCM audio streamed to the realtime provider's WebSocket
3. Partial results → displayed in overlay marquee
4. Recording stops → final transcript from Whisper, the realtime engine, or both (per transcription mode)
5. (Optional) LLM cleanup applied to the final transcript (dual-source when both exist)

### Runaway guards

These came out of a false open-mic wake on 2026-10-23: one recording ran for 98 minutes, and 65 of them streamed into a dead socket, logging about 15k errors.

- **Dead socket.** A socket error, server close, stream end or failed send marks the realtime session dead (`realtime.rs`). It's reported once via `realtime-closed-{id}`; after that, sends fail fast and stop skips finalizing. The recording stops streaming and continues on Whisper's audio.
- **Before connect.** Audio captured before the session connects is buffered (about 10 s), then sent in order.
- **Open mic reconnects** after 3 s, at most 3 times per 5 minutes, then pauses with an error. `openMic.stop()`/`pause()` cancel a startup that's still in progress, so no zombie listener is left behind.
- **`audio.max_recording_minutes`** (default 15, 0 = unlimited) auto-stops every recording. The timer is in `recording.ts`; `recordingFlow.handleAutoStop` decides what happens next:
  - user-started recordings use the configured stop action;
  - open-mic recordings go to the pile;
  - recordings owned by a view get a cancelable `recording-auto-stop` window event. `SdkView` takes its own through its normal stop path; anything left over goes to the pile.
- **`audio.open_mic.silence_timeout_secs`** (default 120, 0 = off) stops wake-word recordings that have no speech. Speech means realtime text, or the mic level above the open-mic threshold. The recording is discarded if nothing was said after the wake phrase, otherwise saved to the pile; it's never sent.

## Voice Commands

The app supports voice-triggered actions for hands-free operation:

### Configuration (`voice_commands` in config)

- `enabled` - Whether voice commands are active
- `active_commands` - Phrases that trigger sending the prompt (e.g., "go go", "send it")
- `transcribe_commands` - Phrases that trigger transcribe-to-input (e.g., "paste it", "type it")
- `cancel_commands` - Phrases that cancel/discard the current recording (e.g., "cancel that", "never mind", "abort abort")

### Supported Commands

- **Send Prompt** - Say a trigger phrase after recording to automatically send
- **Transcribe to Input** - Say a transcribe phrase to paste the transcription into the current app
- **Cancel Recording** - Say a cancel phrase to discard the current recording

## Recording Pile

An inbox for voice recordings captured now and handled later. Three ways to pile a recording: the `pile_recording` hotkey while recording, a pile voice command ("pile it"), or setting the recording stop mode (`audio.record_and_send_action`) to `pile` — cyclable via the mode chip on the overlay (send → prepare → pile). Prepared/approval sessions can also be demoted to the pile ("To Pile" button).

- Items are persisted to `pile.json` in the config dir (opaque JSON, frontend owns the schema); audio is saved to `pile-audio/<id>.webm` so items can be replayed and re-transcribed (failed transcriptions still land in the pile as audio-only items)
- Each item is LLM-processed in the background: transcription cleanup, repo recommendation (with confidence), model/effort recommendation, and auto-title (reuses session naming)
- UI: Sessions | Pile tabs in the sidebar; pile items open in the main pane for editing (transcript, repo, model, effort, audio playback); multi-select in the list enables batch launch (Start / Prepare / Plan first / Discuss with worktree + Playwright toggles) through the shared session queue, either separately (one session per item) or together (one combined multi-task session linked to every item). "Plan first" is a per-launch prompt-prefix instruction (`pileActions.ts`), not a separate app mode.
- Sessions launched from an item are tagged (`pileItem`) and shown as linked sessions with live indicators; items stay in the pile until deleted
- **The pile is the durable transcription-failure sink for recordings not tied to a live conversation.** *Any* recording whose transcription fails, errors, returns empty, or hits an unavailable service is salvaged to the pile as a retriable `error` item (audio preserved) — for new-session, prepare, transcribe-to-input, voice-command, and setup-view recordings. This is centralized in `handlePileTranscriptReady` (`transcriptProcessor.ts`), which those stop paths call on failure; the `recording.ts` queue rejects `stopRecording(true)` on transcription error (fixed promise contract) so those paths actually run
- **In-session follow-up recordings stay with their session.** A follow-up recorded for a LIVE session (the record/append buttons in `SdkView`) whose transcription fails is NOT sent to the pile — it was meant for that conversation. It's kept on the session as `SdkSession.failedRecording` (audio stored durably via `save_pile_audio`, keyed by `audioId`; survives restart), surfaced as a Retry/Discard banner above the prompt input. Retry re-transcribes and either sends it to the session or appends it to the prompt (per `mode`); the audio is cleaned up on retry-success, discard, or session close
- **Capture-first durability:** every recording's audio is staged to disk (`recording-captures/<id>.webm`, via `save_capture`/`read_capture`/`delete_capture`/`list_captures` in `pile_cmds.rs`) the moment it stops, *before* transcription, and deleted once transcription settles. If the app crashes mid-transcription, `pile.load()` recovers leftover captures into audio-only `error` items on next launch
- **Retry:** per-item "Retry transcription" (`PileDetailView`) plus "Retry all failed (N)" (`PileList`, `pile.retryAllFailed()`) which sequentially re-transcribes every failed item that still has audio

## Recording Screenshots

Optional (`audio.capture_screenshot_on_record`, Settings → Audio → Recording): when a recording starts, the `capture_screenshot` Tauri command (xcap, monitor under the cursor) grabs the screen before the overlay appears. The screenshot is compressed via the shared image pipeline (`src/lib/utils/image.ts`) and rides on the pending session (`pendingTranscription.screenshots`, an array — combined "together" drafts from the pile carry one per item) through prepare/approval/repo-selection; `sdkSessions.sendPrompt` attaches them to the first prompt as images and appends `SCREENSHOT_PROMPT_NOTICE` (from `src/lib/utils/screenshot.ts`) at send time only — telling Claude the screenshot may be unrelated to the request, since the user may have been doing something off-topic while talking. Pile items store screenshots on disk (`pile-screenshots/<id>.img`) and attach them at launch. Thumbnails with remove buttons appear in the recording header (prepared/approval views) and the pile detail view; sent messages show the image with a "Screenshot" badge (`SdkImageContent.source === 'screenshot'`).

## Open Mic Mode

Passive voice listening that activates recording when wake commands are detected:

### Configuration (`open_mic` in config)

- `enabled` - Whether open mic mode is active
- `wake_commands` - Phrases that activate recording (e.g., "hey claude", "ok claude")
- `timeout` - Timeout after wake command detection

### Data Flow

1. Open mic continuously listens via the realtime provider (low resource usage)
2. Wake command detected → recording automatically starts
3. User speaks prompt → normal recording flow continues
4. Recording stops → transcription and prompt processing as usual

## Meeting Mode

Long-running capture of in-person meetings or Discord/Teams calls that snaps up things to do (design:
`docs/meeting-mode-brainstorm-2026-09.md`; binding contract: `docs/meeting-mode-spec.md`). Fast iteration, not real
time — minutes of delay are fine; there is no live transcript marquee.

- **Capture is in Rust**, not the webview (the `recording.ts` path buffers whole recordings in memory and ships audio
  as JSON arrays). Two separate streams — **mic = "me", system loopback = "them"** (free 2-speaker attribution). On
  Windows, `system_target: "process"` uses WASAPI process loopback to capture only `system_process_names`
  (Discord/Teams), falling back to full loopback. macOS/Linux system capture is implemented but **unverified** (can't
  be compiled on the Windows dev box); per-app capture is Windows-only.
- **Segmenting:** energy VAD per stream → speech segments (max `max_segment_secs`) written as 16 kHz mono WAV under
  `<config dir>/meetings[-dev]/<mtg-id>/audio/`. `transcript.jsonl` is append-only (later lines for a seg_id supersede
  earlier; a pending line is written before its WAV), `meeting.json` holds `MeetingMeta`, `items.json` is opaque
  frontend JSON. One active meeting at a time.
- **Transcription** runs in a Rust worker per meeting (2 concurrent, retries) via `whisper::transcribe_detailed`, using
  the dictation Whisper config unless `meeting.transcription_provider`/`transcription_model` (+ optional
  `transcription_api_key`/`transcription_endpoint`) override it (build with `whisper::config_with_override` then
  `audio_cmds::resolve_whisper_api_key`).
- **Crash safety:** meta saved on every status change; on startup unfinished meetings become `interrupted` and can be
  finalized (transcribe pending/failed segments). App quit stops an active meeting. Audio of `done` meetings older than
  `retention_days` is deleted at startup.
- **Triage** (frontend `meetings.ts`): every `triage_interval_minutes`, new transcript lines + ~30 s overlap go to
  `meeting_triage` (LLM, quality chain) with the meeting's items and the repo's open journal items; ops are `new` /
  `update` (journal ids prefixed `j:`). Actionable categories (bug/task/investigate/question) → the meeting **review
  list**; non-actionable (feedback/idea/decision/note) → **Journal** directly. **Auto-pile is opt-in**
  (`auto_pile` + `auto_pile_min_confidence`). On `done`, `meeting_consolidate` merges/rewrites items and writes a
  summary.
- **Outputs:** pile items get `source: { kind: 'meeting', meeting_id, item_id, quote, t0, t1, seg_id }`, created via
  `pile.addTextItem()` (no dictation cleanup), model/effort from the item's complexity via `resolveTier`; the pile detail
  shows the quote and plays the clip (`meeting_read_segment_audio`). Journal items accumulate sightings across meetings
  and can be promoted to the pile.
- **Interlocks:** meeting speech never goes through voice commands / wake words (it doesn't use `recording.ts`); open
  mic stays off during a meeting; the overlay has a persistent `'meeting'` mode that dictation restores after it stops.
  Starting requires the first-use consent notice to be acknowledged. Hotkey `toggle_meeting` (unbound by default).

## Recordings Log

`stores/debugRecordings.ts` keeps a bounded rolling log (20 newest) of every recording: the audio plus each transcription stage (realtime, Whisper raw, LLM-cleaned). Always on. Playback and inspection in Settings → Recordings Log. Persistence via `debug_recordings_cmds.rs`; audio for evicted entries is deleted so storage stays bounded.

## LLM Integration (Gemini/OpenAI/Groq/xAI/Local)

The app includes an optional LLM integration layer that uses a secondary AI to enhance the user experience. This is configured in Settings → LLM.

### Provider Profiles & Role Routing

Multi-provider: `LlmConfig` holds **named profiles** (`LlmProfile { id, label, provider, model, endpoint, auto_model, model_priority }`) instead of a single provider, plus two ordered routing chains of profile ids. Each LLM call carries an `LlmFeature` whose `role()` picks the chain (`llm/types.rs`):

- **`fast_chain`** — latency-sensitive/low-stakes calls: model recommendation, repo recommendation, session naming/outcome, branch names
- **`quality_chain`** — correctness-critical calls: **transcription cleanup** (deliberately Quality — most correctness-critical feature), interaction analysis, quick actions, ship drafts, sequence AI nodes

Meeting triage/consolidation (`MeetingTriage`, `MeetingConsolidate`, `llm/meeting.rs`) are quality-chain features.

**Structured output:** OpenAI-compatible providers send `response_format: json_schema` (strict; each feature's schema
auto-rewritten to OpenAI strict form), falling back on 400/422 or an empty reply to `json_object`, then no
`response_format`; the working format is cached per provider/endpoint/model for the session. Replies are always parsed
with `extract_json`. Gemini keeps its native schema. (LM Studio rejects `json_object`; llama.cpp ignores grammars while
a model is thinking.) `LlmProfile.disable_thinking` (default true) sends `chat_template_kwargs: {enable_thinking: false}`
for Local/Custom. `run_chain` applies per-attempt timeouts by feature (fast 15 s, quality 60 s, sequence nodes 120 s,
meeting triage 180 s, consolidation 600 s; cleanup keeps its own 8 s path).

`router_from_config(app, config, feature)` (`llm/mod.rs`) resolves the chain to an `LlmRouter` (one `LlmClient` per profile; profiles with missing keys skipped, Local exempt; empty/invalid chain falls back to all profiles). `run_chain` tries each profile in order with **unconditional cross-provider fallback on any error**; intra-provider fallbacks (Gemini model chain, Groq sibling models) still run inside each client. Feature methods live on `LlmRouter` (`llm/features.rs`); `test_connection` stays per-`LlmClient`. API keys are per-profile in the system keyring: profile id `default` uses the legacy bare `llm-api-key` account (zero migration), others `llm-api-key:<id>`. The key commands (`save_gemini_api_key`, `delete_gemini_api_key`, `has_llm_api_key`, `test_gemini_connection`) take an optional `profileId` (omitted = `default`). Config migration v6→v7 wraps the legacy flat provider fields into `profiles[0]` (id `default`) and seeds both chains. UI: Settings → LLM has profile cards (per-profile key + test) and the two chain editors; onboarding's `LlmStep` edits only the `default` profile.

### Local LLM setup

One-click, terminal-free llama.cpp install (Settings → LLM → "Local model" card; onboarding `LlmStep` → "Run locally"). Backend `src-tauri/src/local_llm/`, commands `local_llm_cmds.rs`, config `AppConfig.local_llm` (`config/local_llm.rs`, `#[serde(default)]`, preserved by "Restore defaults" since it records on-disk installs), frontend `stores/localLlm.ts` + `settings/LocalLlmSetup.svelte`.

- **Flow** (`LocalLlmManager::install`): probe → runtime → model → start → schema-constrained test call → upsert profile `local-llamacpp` (provider Local, `http://127.0.0.1:<port>/v1/chat/completions`, `disable_thinking`) placed first in the quality and/or fast chain per `use_for_quality` / `use_for_fast` (other profiles stay as fallbacks), `llm.enabled = true`. Events: `local-llm-progress` (stages `runtime` / `model` / `verifying` / `starting` / `test` / `done` / `cancelled` / `error`), `local-llm-status`. The backend mutates `llm` / `local_llm` itself and emits `local-llm-config`; the frontend **must** merge it (the settings page saves the whole config, so a stale copy would overwrite it).
- **Runtime:** llama.cpp builds are GitHub **pre-releases** tagged `b<N>` (`/releases/latest` is an unrelated `v0.5.0` placeholder), so `runtime.rs` lists releases and takes the newest `b<N>` with a matching asset: Windows CUDA 13.x + `cudart-llama-bin-win-cuda-13.x` when the NVIDIA driver is ≥ 580, else CUDA 12.x, Vulkan for other GPUs, CPU otherwise; macOS `macos-arm64` / `x64` (Metal); Linux `ubuntu-cuda-*` (+ cudart tarball) / `vulkan` / CPU. Extracted with the system `tar` (Windows: `System32\tar.exe` explicitly — it reads zips, an MSYS `tar` doesn't) into `<config dir>/local-llm/llama.cpp/<tag>-<variant>/`; SHA-256 from the GitHub asset `digest`.
- **Models:** curated presets in `presets.rs` (HF URLs, exact sizes + SHA-256): Qwen3.8-9B Distill Q5_K_M (default) / Q4_K_M (≤ 8 GB cards), Qwen3.5-4B Q5_K_M (low VRAM / CPU), Swift-1.5-Qwen3.8-27B Q3_K_M (opt-in only, ~14 GB free VRAM, revenue-limited license). The recommendation reserves ~5 GB for a local faster-whisper container when the Whisper provider is Local (budget = min(free, total − 1 GB − 5 GB)). Or "use an existing .gguf" (used in place, never deleted). Downloads go to `local_llm.models_dir` (default `<config dir>/local-llm/models`) — resumable via `.part` files + HTTP Range, cancelable, size + hash verified.
- **Server:** `llama-server -m … --host 127.0.0.1 --port <p> -c 32768 -fa on -ctk q8_0 -ctv q8_0 --jinja -np 1` plus `-ngl 99` when the model fits in free VRAM (otherwise, or after a failed full-offload attempt, `--fit on`). Port = preferred (1234) or the next free one; an existing profile's endpoint follows. Windowless; output → `logs/llama-server[-dev].log` (rotated at 5 MB); health-polled on `/health`. VRAM from nvidia-smi (per process, or the free-VRAM drop across the load on Windows WDDM). Auto-starts on launch (`local_llm.auto_start`), stopped in `shutdown_app`, and on Windows attached to a kill-on-close job object so a crashed app never strands the model in VRAM; crashes restart up to 3× per 10 min.
- **Gotcha:** the manager reaches Tauri only through the `Host` trait (`TauriHost`, installed in `setup`). Calling `AppHandle` methods from code a unit test reaches links the webview runtime into the test exe, which then fails to load on Windows (`STATUS_ENTRYPOINT_NOT_FOUND`). Real-hardware check: `LOCAL_LLM_TEST_MODEL=<path.gguf> cargo test --lib local_llm_e2e -- --ignored --nocapture`.

### Supported Providers

- **Gemini** - Google's Gemini API with automatic model fallback (3.1 Flash-Lite / 3.5 Flash chains per `model_priority`)
- **OpenAI** - OpenAI API (GPT-4, etc.)
- **Groq** - Groq's fast inference API (per-model quotas; sibling-model fallback)
- **xAI** - Grok via the OpenAI-compatible chat-completions API (`Xai` variant)
- **OpenRouter** - OpenAI-compatible at `https://openrouter.ai/api/v1/chat/completions` (one key can also serve transcription)
- **Local** - Any OpenAI-compatible local server (llama.cpp `llama-server`, Ollama, LM Studio, etc.). Benchmarks on an RTX 4080 (see the meeting brainstorm doc): Qwen3.8-9B distill Q5_K_M fits next to local Whisper and handles triage/complexity scoring well; keep thinking disabled
- **Custom** - Custom OpenAI-compatible endpoint

### Features (`llm.features` in config)

1. **Auto Session Naming** (`auto_name_sessions`) - Generates descriptive session names, summaries, and categories from the first user-assistant exchange
2. **Interaction Detection** (`detect_interaction_needed`) - Analyzes assistant messages to detect when human input is truly required (not just polite offers)
3. **Transcription Cleanup** (`clean_transcription`) - Fixes common voice transcription errors (homophones, technical terms, punctuation); uses repo vocabulary when available
4. **Model Recommendation** (`recommend_model`) - Analyzes prompts to recommend the most cost-effective model and effort level
5. **Auto Repository Selection** (`auto_select_repo`) - Recommends the best repository based on prompt content and repo descriptions/keywords

### Auto Model Selection

When enabled, the "Auto" option appears in the model selector. The LLM does **not** pick a model: `recommend_model`
returns a **complexity score 1–10** (anchored rubric) + reasoning + confidence, and a user-configured **tier ladder**
(`llm.features.auto_model_tiers: [{ min_score, model, effort }]`, edited in Settings → LLM) maps it to model + effort —
highest tier with `min_score <= score`. Mapping lives in `src/lib/utils/autoModelTiers.ts` (`effectiveTiers`,
`resolveTier`); an empty ladder derives defaults from `enabled_models` + `auto_model_effort`, the first tier is forced to
0, tiers for disabled providers are dropped, and existing sessions stay on their own provider. A fixed (non-Dynamic)
`auto_model_effort` overrides the tier's effort. The score is surfaced as "Auto · 7". Meeting triage emits a complexity
per item, reused for pile launches.

### Auto Repository Selection

Repositories can have LLM-generated descriptions (from CLAUDE.md or README.md) that help the system route prompts to the correct project. Features include:

- Automatic description generation when adding repos
- Confidence-based recommendations (low/medium/high)
- Optional user confirmation for low-confidence matches
- Optional Claude confirmation prompt when routing may be incorrect

### Data Flow

1. User records voice prompt → Whisper transcription
2. (Optional) Transcription cleanup via LLM
3. (Optional) Model/effort recommendation via LLM
4. (Optional) Repository recommendation via LLM
5. Prompt sent to the agent with selected model/repo/effort
6. (On completion) Session analysis for naming and interaction detection

## MCP Server Support

The app supports external MCP (Model Context Protocol) servers to extend the agent's capabilities with custom tools. MCP servers can be configured globally or associated with specific repositories.

### Configuration (`mcp` in config)

- `servers` - List of MCP server configurations

### Server Types

- **Stdio** - Local command-line tools (most common). Specify `command` and optional `args`/`env`
- **HTTP** - Remote HTTP-based MCP servers. Specify `url`
- **SSE** - Server-Sent Events for real-time communication. Specify `url`

### Per-Server Configuration

Each MCP server has:

- `id` - Unique identifier
- `name` - Display name
- `server_type` - 'stdio', 'http', or 'sse'
- `command` - Command to run (stdio only)
- `args` - Command arguments (stdio only)
- `env` - Environment variables
- `url` - Server URL (HTTP/SSE only)
- `enabled` - Whether the server is active
- Optional OAuth config (`McpAuthType`, `McpOAuthConfig`)

### Repository Association

Repositories can have specific MCP servers assigned via `mcp_servers` in `RepoConfig`. If a repo has servers configured, only those servers are used for sessions in that repo. Otherwise, all enabled global servers are used.

### Server Lifecycle

- Servers are started on-demand when sessions need them
- Configuration is passed to the sidecar during session creation
- The Claude Agent SDK manages server connections

### Settings UI

- **Settings → MCP** - Add, edit, remove, and test MCP servers
- Repo association via repository management (repository rail/view)

## Per-Repo GitHub Integration

Each repo can be linked to its GitHub remote and pinned to a specific GitHub CLI account (`src-tauri/src/commands/github_cmds.rs`):

- **Detection:** `detect_github_url` normalizes the repo's git remote (origin first, then any GitHub remote; ssh/https/credentialed forms) to `https://github.com/owner/repo`, stored in `RepoConfig.github_url`. `RepositoryView` auto-detects once per repo when unset and shows a clickable link (opener plugin) + "Re-detect" button in the Repository Settings card.
- **Account selection:** `list_gh_accounts` parses `gh auth status` (multi-account, active flag); the chosen username is stored in `RepoConfig.gh_user`. First time (while `gh_user` was never set), the account whose username matches the GitHub URL's owner is auto-selected; an explicit "Default" choice is stored as `''` (both `''` and unset mean gh's active account) so the auto-match never overrides it.
- **Session pinning:** at session creation the backend resolves `gh auth token --user <gh_user>` (never exposed to the frontend) and injects `GH_TOKEN`/`GITHUB_TOKEN` into the agent process env — via `OutboundMessage::Create.env` → sidecar `options.env` (Claude) / codex app-server spawn env. Best-effort: token resolution failure logs a warning and falls back to gh's active account. Sequence-engine sessions do not pin (env: None).
- **Issues view:** per-repo GitHub issues as an agent dispatch queue (design: `docs/github-issues-integration-brainstorm-2026-07.md`). `fetch_github_issues`/`fetch_github_issue` shell out to `gh issue list/view --json` in the repo dir (pinned via the same GH_TOKEN mechanism; the newer `closedByPullRequestsReferences` list field is retried without on older gh). Frontend: `stores/repoIssues.ts` (per-repo cache, 2-min staleness), `RepoIssuesView.svelte` (`MainView: 'issues'`, entered via the Issues button in `RepositoryView`'s GitHub field; state/label/search filters, multi-select), `utils/issueActions.ts` (Implement / Plan first / Discuss prompts — full body+comments fetched at launch, `Fixes #N` instruction, branch hint `issue-N-title`). Launched sessions are tagged `githubIssue` (`SessionTag`/`SdkSession`, badge in `SessionListItem`) and show live per-issue session indicators on the issue cards; a Draft path creates reviewable setup sessions like BrainantBoard's.
- **Session PR lifecycle (v1: detect / view / merge — no in-app PR creation):** (design: `docs/conductor-inspired-features-brainstorm-2026-07.md`). Backend: `fetch_branch_prs` (`gh pr list --head <branch> --state all --json …` incl. `statusCheckRollup`, normalized `GitHubPrStatus`/`GitHubPrCheck`, newest first; the validation pipeline keeps the single-PR `fetch_branch_pr_status` → `gh pr view <branch>`). A branch can carry several PRs (reused after a merge, or opened against different bases): the panel shows a picker row when there's more than one, defaulting to the newest open PR, else the newest overall; a pick is per-session and sticks while that PR exists, and merging pins the merged PR so its cleanup actions stay visible. Branch cleanup (and Merge & clean up) is refused while another PR on the branch is still open, since deleting the branch would close it and `merge_github_pr` (`gh pr merge --squash|--merge|--rebase`, deliberately no `--delete-branch` — cleanup is manual), both via the generic pinned `run_gh` helper; `get_git_default_branch` (git_cmds) exposes the remote default branch. Frontend: `stores/sessionPrs.ts` — per-session detection (only for sessions on a **non-default** branch of a GitHub-linked repo; 60s staleness, force-refresh when a turn ends since the agent may have just created the PR), merge (strategy remembered per repo via `RepoConfig.last_merge_strategy`), and panel-open state; a `SessionPrSummary` is mirrored onto `SdkSession.pr` (persisted) for badges, and the PR dock's open/closed flag is persisted to `SdkSession.prPanelOpen` (seeded back into the store by `sessionPrs.rehydrateFromSessions()` on launch) so the dock reopens after restart. Everything else about how the dock was left lives in `SdkSession.dockUi` (`SessionDockUi`, opaque `dock_ui` on the Rust side, written via `sdkSessions.setDockUi` which merges and skips no-op writes): PR pick, PR/validation dock tab, PR Overview/Diff tab, description collapsed, expanded diff files, validation tab + open step drawers, and scroll positions per area (`actions/persistScroll.ts` — debounced save, restore retries while lazily loaded content grows). **Detection is worktree-scoped:** sessions sharing a `cwd + branch` scope are looking at the same PR, so a fetch/refresh/cleanup by one is propagated to all siblings and staleness is scope-wide (no duplicate concurrent fetches, no diverging status across sessions in one worktree). When an **open** PR first appears for a scope, the dock panel auto-opens once per scope (gated by `auto_open_session_panels`, default on; see below). UI: clickable PR badge (icon + #number, state-colored: green open / gray draft / purple merged / red closed) right of the branch in `SdkSessionHeader` (opens the panel) and `SessionListItem`; `sdk/PrPanel.svelte` above the prompt input — fixed header (title/state/review chips) + **Overview | Diff** tabs + pinned merge/cleanup footer; Overview holds the collapsible markdown **description**, head→base + diffstat, CI checks with links, strategy picker + Merge, 15s polling while open. The **Diff** tab (`sdk/PrDiffView.svelte`) lazily loads the PR's unified diff via `fetch_pr_diff` (`gh pr diff <n>`, backend-capped at 2 MB with a `truncated` flag) the first time it's opened, caches it on the entry keyed by a diffstat **signature** (so the 15s PR poll re-fetches it only after a push), and renders it as collapsible per-file cards with old/new line numbers (`utils/gitDiff.ts` `parseUnifiedDiff`; files auto-collapse past ~1500 lines, per-file render cap 2000 lines). Plus a built-in green quick-action chip in `SdkQuickActions` ("Commit, push, create PR, merge from origin/<default> if needed") shown for non-default-branch sessions — the agent-driven creation path. **Post-merge cleanup (guided, one click each):** the merged banner offers "Delete branch & worktree" → `cleanup_merged_branch` (`GitManager::cleanup_merged_branch`) which **refuses unless safe** (no uncommitted changes, no unpushed commits, never the default branch, worktree must be a registered non-main one) then removes the worktree, deletes the local branch (`-D`, safe because of the unpushed check; checks out the default branch first for non-worktree sessions) and best-effort deletes the remote branch — plus "Archive session" (`sdkSessions.closeSession`). Button disabled while any session in the same cwd scope is busy; after cleanup, PR refreshes for that session stop (the cwd is gone).

## Agent Accounts (Multi-Account / Multi-Boxing)

Provider-agnostic support for multiple logged-in provider accounts on one machine (design: `docs/multi-account-brainstorm-2026-07.md`). An account is an isolated login profile directory: Claude accounts inject `CLAUDE_CONFIG_DIR`, OpenAI/Codex accounts inject `CODEX_HOME` into the agent process env at session creation — riding the same `OutboundMessage::Create.env` rail as GH_TOKEN pinning. The machine's normal login of each provider is itself a **stored account** (reserved id `default-claude` / `default-openai`, `config_dir: null` = no env override), seeded by config migration v11→v12 and re-ensured by `ensure_default_accounts` on load, `save_config` and `reset_config` (which also preserves accounts). Its label/color/disabled flag are editable; its folder isn't and it can't be removed. Sessions on it still carry `accountId: undefined` — `sessionAccount()` in `utils/accounts.ts` resolves that to the provider's default for display, so every session shows an account badge.

- **Backend:** `config/accounts.rs` (`AgentAccount { id, label, color, provider, config_dir, disabled }` on `AppConfig.accounts`; reserved default-id constants; `account_session_env`), `commands/account_cmds.rs` (`create_agent_account` — fresh managed dir, or adopt an existing folder via `config_dir`; `update_agent_account` — label/color/disabled/`config_dir` (must exist; refused for defaults); `remove_agent_account` — refused for defaults; `login_agent_account` — spawns a visible terminal running `claude` / `codex login` with the profile env var set (unset for defaults), `check_agent_account_auth` — probes `<dir>/.credentials.json` / `<dir>/auth.json`, or the provider's default location for defaults). Managed profile dirs live at `<app config dir>/agent-accounts/<id>` (only those can be deleted on remove). `create_sdk_session` takes `account_id` and merges the account env alongside the gh env.
- **Sidecar:** per-session env flows through existing `options.env` / app-server spawn env. Guard: a session pinned via `CLAUDE_CONFIG_DIR` / `CODEX_HOME` drops the inherited process-global `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` (API-key auth outranks profile OAuth in the provider auth precedence).
- **Frontend:** `utils/accounts.ts` (virtual defaults, `accountsForProvider`, `allowedAccountsForRepo`, `defaultAccountIdForRepo`; account `provider` uses config-casing `"Claude"|"OpenAI"` — callers bridge from the lowercase session provider). `SdkSession.accountId` (auto-persisted; sticky for the session's life — set explicitly in setup or derived from the repo whitelist at create, copied on fork and by `createSessionInSameRepo`). Account picker in `SessionSetupView` (hidden unless >1 account for the provider); management UI in Settings → Accounts (`settings/AccountsTab.svelte`: add/login/status-poll/disable/remove); badges in `SdkSessionHeader` (color pill) and `SessionListItem` (color dot).
- **Per-repo whitelist:** `RepoConfig.account_ids` (empty = all allowed; may include the default ids; order = preference — first entry is the default for new sessions in that repo). Chip-row editor in `RepositoryView`'s Repository Settings. If a repo's whitelist excludes every account of a provider, the default account is the fallback (even if disabled).
- **Per-account rate limits:** `fetch_claude_rate_limits`/`fetch_codex_rate_limits` accept an optional `accountId` (credentials resolved via `account_credentials_path` in `config/accounts.rs`; omitted/`default-*` = machine-default login). Frontend: `rateLimits.ts` keeps the two provider singletons for the default login and adds a lazily-built per-account store registry (`rateLimitStoreForAccount`, `syncAccountRateLimitStores` — reconciled from `settings.accounts` in `RateLimitIndicator`) mirrored into the reactive `accountRateLimits` record. `queueDetection.ts` gates (`providerExhaustion`/`shouldQueue`/`nextWindowResetAt`) take an optional trailing `accountId`; Smart Queue items snapshot the session's `accountId` so a pinned session waits on **its** account's window. UI: `RateLimitIndicator` renders one compact two-row indicator per account **with usage data**, identical in size to the provider ones — identity is carried ONLY by color + tooltip, no label rows (deliberate: the header has no room for more chrome) — background tint = provider (orange Claude / green Codex), border = account color; 5h/7d bars per account in `AccountsTab`; schedule-send countdowns in `SdkPromptInput` read the pinned account's windows. `spareTokens.ts` still reads the default-account stores only.
- **Pace auto-select** (`AppConfig.account_auto_select: off | pace`, toggle in Settings → Accounts; `utils/accountAutoSelect.ts`): a new session with no explicit account starts on the allowed account furthest under its usage pace. Score per window = remaining% / remaining-window-time% (1.0 = on pace; stable early in a window, a window near reset counts as headroom), account score = min(5h, 7d); stale (>15 min) data scores 1.0, auth-expired accounts are skipped, the repo's first allowed account is kept unless beaten by 0.15, and each launch in the last 10 min costs 0.15 so batches spread. Resolved **before** the Smart Queue gate (`startSetupSession` / `initializeSession`), so an exhausted preferred account routes to one with room instead of queueing; `registerSessionWithBackend` only auto-picks for brand-new conversations (never resume/fork). `SessionSetupView` shows an "Auto" chip (resolved account outlined, headroom in the tooltip) and passes the machine default as its reserved `default-*` id so a deliberate Default pick isn't re-routed (normalized back to `undefined` at create); deferred launches (`snapshotLaunchConfigForRepo`, schedules, pile, CLI) leave the account open in pace mode so it's picked at fire time. Already-queued sessions are not re-routed at dispatch.

## Validation Pipeline

Native post-implementation validation of a session's changes (design: `docs/native-validation-pipeline-brainstorm-2026-07.md`; binding contract: `docs/validation-pipeline-spec.md`; it replaced an earlier external no-mistakes CLI integration, removed July 2026). A per-session **Validation Run** executes user-selected steps in fixed order — `simplify → review → test → docs → lint → ship → ci` — with decision gates, an auto-fix loop, and the **session's own agent as the fixer**. Manual start only (deliberate: no auto-trigger, no SDK Stop hooks).

- **Data model** (`src-tauri/src/validation/types.rs`): `ValidationFinding { id, title (short imperative summary; optional for compat), severity: error|warning|info, file, line, description, action: auto-fix|ask-user|no-op, source }` with **fail-closed deserialization** (unknown/missing action → `ask-user`; unknown severity → `warning`); gate routing = any error/warning or ask-user finding parks, info passes; `StepRound` audit trail per attempt; `ValidationRun` full snapshots.
- **Backend** (`src-tauri/src/validation/{types,prompts,ship,executor}.rs`, `commands/validation_cmds.rs`, `config/validation.rs`): `ValidationManager` (runs map, one tokio task per run). Events: `validation-update-${runId}` (full run snapshot on every change), `validation-log-${runId}`, `validation-fix-request-${runId}`, `validation-agent-activity-${runId}` (live per-tool-call/text agent activity; client-only bounded feed, not part of the snapshot). Commands: `validation_start_run` (returns backend-generated runId), `validation_get_run` (post-attach resync), `validation_respond` (approve|skip|fix), `validation_execute_ship`, `validation_fix_done`/`validation_fix_failed`, `validation_cancel`. Auto-fix limits per step from config (review 0 → always gates; test/lint/ci self-fix within bounds). **One producer pass per step:** agent-produced steps (review, docs, and test/lint with no configured command — `RunCtx::is_single_pass`) run their agent exactly once per run, so a fix is never re-reviewed; the fixed findings are retired and the step passes (or re-parks the same gate with any blocking findings the user left unselected). Only command-backed test/lint re-run the step after a fix round and park as `fix_review` with a `git diff` of what changed. Prompts (`prompts.rs`) carry the severity/action taxonomies, a do-NOT-flag list, BEGIN/END data-framing of intent/findings, and the **intent-conformance clause** (removed-required / added-forbidden behavior → mandatory ask-user finding).
- **Review agents** are headless one-shots through the sidecar (`OutboundMessage::ValidationAgent` → sidecar `validation_agent` handler, cloned from the repo-description generator): `query()` with `settingSources: []`, role-specific `submit_*` MCP tools (`submit_review`/`submit_verification`/`submit_evidence`/`submit_housekeeping`), a `canUseTool` Bash guard (git-only for review/verify/docs; open for evidence/lint), always a fresh session (the sidecar still accepts `resumeSessionId`, but the executor never sends it — one review pass per run), results via `validation-agent-result/error-${id}` `{ structured, transcript, sdkSessionId, usage }`, streamed progress via `validation-agent-progress-${id}` (one event per tool call / text block — drives the UI activity feed and the executor's **activity-aware timeout**: fixed 1-hour idle window reset on every progress event + configurable overall cap `agent_timeout_minutes`, default 60). Claude provider only. Reviewer model/effort chosen per run ("Session model" is resolved to a concrete model id frontend-side); optional adversarial verify (each error finding gets a refute-me one-shot; refuted findings dropped).
- **Simplify step** (first, opt-in, not in default_steps): one autonomous headless agent running the Claude Code "Simplify" skill prompt **verbatim** (`prompts::simplify_prompt` — gather diff → 4 parallel cleanup subagents (reuse/simplification/efficiency/altitude) → apply fixes itself). Deliberately NO findings, NO gates, NO fix loop — the agent edits the working tree directly and its closing summary becomes the step note (transcript in the Steps drawer); agent error fails the run. When the tree was clean going in and the checkout is on a feature branch, the prompt also tells the agent to commit and push its own fixes. **Provider-agnostic by model**: the per-run "Simplify model" (any active provider's model, or "Session model"; `RunOptions.simplify_model`, falls back to reviewer model) is routed by the sidecar — Claude models use the `validation_agent` query() rail with an edit-capable role (`submit_simplify` summary tool, `acceptEdits`, Edit/Write/Task allowed, no Bash guard), GPT/Codex models run a headless **`danger-full-access` Codex thread** (`runValidationCodexThread`, no submit tools — final agent message is the summary, item events feed the activity/idle-timeout rail). Simplify is the only validation role on that sandbox, for the same reason interactive Auto-approve Codex sessions use it (`CodexPermissionMode`): under `workspace-write` the Windows sandbox leaves `.git` unwritable (`git add` → "Unable to create `.git/index.lock`") and breaks git's schannel TLS, and `approvalPolicy: "never"` gives no approval path out. Read-only roles stay `read-only`; evidence/lint stay `workspace-write`. (`stores/validation.ts` + `utils/validationFix.ts`): on `validation-fix-request` the store composes a fix prompt (double-check legitimacy first; root-cause; fix forward; ONE focused verification, no full suites) and routes it per the run's client-only `fixTarget` — the session's own agent (wait for idle → `sdkSessions.sendPrompt`) or a **fresh session** cloned from the origin (provider/model/effort/account) in the run's exact cwd, whose first turn is the fix prompt prepended with the run's intent + cwd context; either way the fixer session is watched and the outcome reported via `validation_fix_done`/`_failed`. Cancel never interrupts an in-flight session turn.
- **Ship & CI**: ship always gates with an editable proposal (commit message + PR title/body drafted via the LLM layer with deterministic fallbacks) then runs native `git add/commit/push` (`GitManager::commit_all`/`push`, lifted from the sequences nodes) + `gh pr create` on the pinned `run_gh` rail; PR skipped on the default branch or when one exists. CI polls the shared `fetch_branch_pr_status` helper, passes when checks are green (never waits for merge; merged/closed reconciles a parked gate), auto-fixes red checks via the session (logs from `gh run list`/`gh run view --log-failed`, auto commit+push after each fix, dedup by failing-check set, idle-timeout gate).
- **Frontend**: `stores/validation.ts` (runId-keyed store, full-snapshot `applySnapshot`, auto-selects auto-fix findings at gates, per-repo last-used run options in localStorage), `utils/validationIntent.ts` (rich intent: aiMetadata + ALL user messages verbatim, ~6000-char cap). **Restart persistence:** `SdkSession.validation` mirrors the compact badge summary, and `SdkSession.validationRun` mirrors the **full** run snapshot (steps/gate/outcome/PR link + dock **panel-open** state) via `persistRun`, so the whole panel — not just the badge — survives restart. On launch `validation.rehydrateFromSessions()` (called from the main layout after `loadSessionsFromDisk`) restores each run into the store seeded read-only (`ValidationRunView.detached`), then probes `validation_get_run`: if the backend still owns the run (a webview reload, not a full process restart) it reattaches live listeners and clears `detached`. Otherwise the backend forgot the run with the process that died, and the frontend **hands the snapshot back** (`validation.resume` → `validation_resume_run`) so it becomes actionable again: `ValidationManager::resume_run` re-registers the run, skips every step already in a terminal status (`StepStatus::is_terminal`) and passes the persisted gate to the first step that isn't — findings/fix_review gates re-park verbatim (no re-review), ship keeps the user's proposal, `ci_failure` re-parks; a step that was mid-flight has no recoverable state and re-runs from the top. Runs parked at a **gate** resume automatically during rehydration (re-parking costs nothing); a run interrupted mid-step stays **detached** behind an explicit "Resume run" button in the panel banner, since resuming re-runs that step's agent. Finished runs are always detached read-only history. `dismiss` clears `validationRun` so a dismissed run doesn't rehydrate. Both `SdkSession.validation`/`validationRun` (and `pr`/`prPanelOpen`) are opaque `serde_json::Value`/bool fields on the Rust `PersistedSdkSession` (frontend-owned schema) — required, since that struct is typed and silently drops fields it doesn't declare.
- **Queued runs**: a deferred run is a parked turn (`RateLimitedState.action: 'validate'` + `validation: { cwd, repoId, options }`, via `sdkSessions.queueValidation` / `validation.queueRun`), so it rides the message queue: ghost bubble (Run now / Cancel), persisted, FIFO with queued messages, Smart Queue triggers (session idle / repo idle / 5h reset — the reviewer's window — / custom time). Dispatch goes `continueRateLimited` → `dispatchQueuedValidation` (dynamic import); settings are snapshotted at queue time, the intent is built at fire time. `validationHoldsTurn` (checked in `smartQueue.isReady`): a queued validation waits for any active run on its session; any other parked turn waits while a run is `running` (a gate releases it). The Validate popover queues on plain Start when the session is busy, a run is active, or turns are already queued; the Send split-button menu has "Validate when this session is idle" (repo's last-used options, `defaultRunOptionsForSession`).
- **UI**: "Validate" button in `SdkSessionHeader` (not dev-gated; real cwd — enabled mid-query, where it queues) → `sdk/ValidationStartPopover.svelte` (step checkboxes, reviewer model/effort, adversarial verify; seeded localStorage → repo → settings); `sdk/ValidationPanel.svelte` in the pinned slot above the prompt input — **hybrid capped layout**: always-visible chrome (header with expand toggle, stepper, live agent-activity line, outcome banner) over a single tabbed scroll body capped at ~34vh (expand → ~72vh) with tabs Gate (auto-selected on gate; findings as stacked title-first rows, no file column) / Steps (proof lines with expandable output, risk chip, evidence artifacts, transcript/diff drawers) / Activity (timestamped feed) / Log (auto-selected on failure); gate actions (Fix selected + **Check & discuss** + fix-target select "this session / a new session" / Approve / Skip / **Complete run**) pinned below the body — each checked finding has a Fix / Discuss toggle; discuss findings ride along in the fix prompt ("check it, discuss, don't change code") but are never sent to the backend, so they stay on the re-parked gate; discuss-only just sends a prompt (`respondFixAndDiscuss`) and leaves the gate open — Approve accepts the findings and continues to the next step, while Complete run (findings / fix_review gates; respond action `complete` → `StepEnd::Completed`) passes the step with an "accepted without a fix" note, skips every remaining step ("run completed manually") and finishes the run as passed; four gate kinds: findings / fix_review / ship / ci_failure; status badge in `SessionListItem`; Settings → Validation (`settings/ValidationTab.svelte`); per-repo test/lint commands + review guidelines + default steps in `RepositoryView`'s Repository Settings. A closed panel auto-reopens on a new gate or a terminal pass/fail — gated by `auto_open_session_panels` (default on; the same top-level setting that governs PR-panel auto-open, toggled in Settings → General).
- **Config**: `AppConfig.validation` (`ValidationConfig`: default_steps, reviewer_model/effort, adversarial_verify, evidence_enabled, auto_fix_limits, ci_timeout_minutes, agent_timeout_minutes) + `RepoConfig.{validation_commands, review_guidelines, validation_steps}`; config migration v4→v5.

### Providers

Read these for info on the interface:

- Claude Agent SDK: "docs\Claude Agent SDK reference - TypeScript.md"
- Codex App Server: "docs\Codex App Server.md"
