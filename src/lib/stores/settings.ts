import { writable, derived } from "svelte/store";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { dev } from "$app/environment";


export type WhisperProvider = "Local" | "OpenAI" | "Groq" | "Custom" | "OpenRouter";

export type RealtimeProvider = "Vosk" | "VoiceStreamAI" | "SherpaOnnx" | "Speaches" | "Moonshine";

/** Which engine(s) produce the final transcript.
 *  Whisper  - batch Whisper after stop; realtime engine (if enabled) is preview-only
 *  Realtime - the realtime harvest IS the transcript; Whisper never called
 *  Both     - realtime-first, Whisper fallback when the harvest is empty */
export type TranscriptionMode = "Whisper" | "Realtime" | "Both";

export type DockerComputeType = "CPU" | "GPU";

export interface DockerConfig {
  /** Whether to use GPU (CUDA) or CPU */
  compute_type: DockerComputeType;
  /** Start container automatically when Docker daemon starts */
  auto_restart: boolean;
  /** Custom container name */
  container_name: string;
}

export interface WhisperConfig {
  provider: WhisperProvider;
  endpoint: string;
  model: string;
  language: string;
  api_key: string | null;
  docker: DockerConfig;
}

export interface VoiceStreamAIConfig {
  /** WebSocket endpoint for VoiceStreamAI server */
  endpoint: string;
  /** Audio sample rate (default: 16000) */
  sample_rate: number;
  /** Chunk length in seconds for processing */
  chunk_length_seconds: number;
  /** Chunk offset in seconds (silence duration before processing) */
  chunk_offset_seconds: number;
  /** Language code for transcription (e.g., "en", "multilanguage") */
  language: string;
  /** Docker configuration for VoiceStreamAI server */
  docker: DockerConfig;
}

export interface SherpaOnnxConfig {
  /** WebSocket endpoint for sherpa-onnx online server */
  endpoint: string;
  /** Audio sample rate (default: 16000) */
  sample_rate: number;
  /** Docker configuration for sherpa-onnx server */
  docker: DockerConfig;
}

export interface MoonshineConfig {
  /** WebSocket endpoint for the Moonshine shim server (speaks the Vosk protocol) */
  endpoint: string;
  /** Audio sample rate (default: 16000) */
  sample_rate: number;
  /** Docker configuration for the Moonshine server */
  docker: DockerConfig;
}

export interface SpeachesConfig {
  /** WebSocket endpoint for Speaches realtime API */
  endpoint: string;
  /** Audio sample rate (default: 16000) */
  sample_rate: number;
  /** Transcription model */
  model: string;
  /** Optional API key for protected deployments */
  api_key: string | null;
  /** Docker configuration for Speaches server */
  docker: DockerConfig;
}

export interface RealtimeConfig {
  /** Whether real-time transcription is enabled */
  enabled: boolean;
  /** Which real-time transcription provider to use */
  provider: RealtimeProvider;
  /** WebSocket endpoint for Vosk server */
  endpoint: string;
  /** Audio sample rate (default: 16000) */
  sample_rate: number;
  /** Docker configuration for Vosk server */
  docker: DockerConfig;
  /** Whether to show real-time transcript in overlay */
  show_realtime_transcript: boolean;
  /** Whether to accumulate transcript text across pauses (vs reset on each pause) */
  accumulate_transcript: boolean;
  /** Which engine(s) produce the final transcript */
  transcription_mode: TranscriptionMode;
  /** VoiceStreamAI-specific configuration */
  voice_stream_ai: VoiceStreamAIConfig;
  /** sherpa-onnx-specific configuration */
  sherpa_onnx: SherpaOnnxConfig;
  /** Speaches-specific configuration */
  speaches: SpeachesConfig;
  /** Moonshine-specific configuration */
  moonshine: MoonshineConfig;
}

/** @deprecated Legacy GitConfig kept only for deserialization of old configs */
export interface GitConfig {
  create_branch: boolean;
  auto_merge: boolean;
  create_pr: boolean;
  use_worktrees: boolean;
}

export interface HotkeyConfig {
  toggle_recording: string;
  transcribe_to_input: string;
  cycle_repo: string;
  cycle_model: string;
  /** In-app hotkey to create a new session while the app is focused */
  new_session: string;
  /** In-app hotkey to create a new session in the active session's repo/worktree */
  new_session_same_repo: string;
  /** Hotkey to copy selected text and immediately send as a new SDK session prompt */
  send_selection: string;
  /** Hotkey to copy selected text and create a prepared session for review */
  prepare_selection: string;
  /** Hotkey to stop the current recording and save it to the pile (while recording) */
  pile_recording: string;
  /** Global hotkey to start/stop Meeting Mode (empty = unbound) */
  toggle_meeting: string;
}

/** Per-hotkey enabled/disabled state. Allows temporarily deactivating a hotkey without clearing its binding. */
export interface HotkeyEnabledConfig {
  toggle_recording: boolean;
  transcribe_to_input: boolean;
  cycle_repo: boolean;
  cycle_model: boolean;
  new_session: boolean;
  new_session_same_repo: boolean;
  send_selection: boolean;
  prepare_selection: boolean;
  pile_recording: boolean;
  toggle_meeting: boolean;
}

/** Meeting Mode configuration (mirrors Rust `config/meeting.rs` `MeetingConfig`). */
export interface MeetingConfig {
  capture_mic: boolean;
  capture_system: boolean;
  /** "process" = only the listed apps (Windows process loopback), "all" = full system loopback */
  system_target: "process" | "all";
  system_process_names: string[];
  /** cpal input device name; null = default input */
  mic_device: string | null;
  vad_threshold: number;
  silence_hangover_ms: number;
  max_segment_secs: number;
  /** null = use the dictation Whisper settings */
  transcription_provider: WhisperProvider | null;
  transcription_model: string | null;
  /** Key for the override provider; null = reuse the dictation key only when the
   *  override provider equals the dictation provider (OpenRouter: LLM profile key). */
  transcription_api_key?: string | null;
  /** Endpoint for the override provider; null = provider preset (Custom: required). */
  transcription_endpoint?: string | null;
  triage_interval_minutes: number;
  auto_pile: boolean;
  auto_pile_min_confidence: number;
  default_auto_repo: boolean;
  retention_days: number;
}

export interface OverlayConfig {
  show_when_focused: boolean;
  position_x: number | null;
  position_y: number | null;
  show_active_sessions: boolean;
}

/** Voice command configuration for triggering prompt send */
export interface VoiceCommandConfig {
  /** Whether voice commands are enabled */
  enabled: boolean;
  /** List of active voice commands that will trigger send */
  active_commands: string[];
  /** List of active voice commands that will trigger transcribe-to-input */
  transcribe_commands: string[];
  /** List of active voice commands that will cancel/discard the recording */
  cancel_commands: string[];
  /** List of voice commands that will trigger running a sequence */
  sequence_commands: string[];
  /** List of voice commands that will approve a pending approval node */
  approve_commands: string[];
  /** List of voice commands that will reject a pending approval node */
  reject_commands: string[];
  /** List of voice commands that will prepare a session without starting it */
  prepare_commands: string[];
  /** List of voice commands that will save the recording to the pile */
  pile_commands: string[];
}

/** Default voice command presets for sending prompts */
export const VOICE_COMMAND_PRESETS = [
  "go go",
  "send it",
  "execute",
  "make it so",
  "do it",
  "run it",
] as const;

/** Default voice command presets for transcribe-to-input */
export const TRANSCRIBE_COMMAND_PRESETS = [
  "paste it",
  "type it",
  "transcribe",
  "copy it",
  "text it",
] as const;

/** Default voice command presets for canceling/discarding recordings */
export const CANCEL_COMMAND_PRESETS = [
  "cancel that",
  "never mind",
  "discard recording",
  "scratch that",
  "abort abort",
] as const;

/** Default voice command presets for running sequences */
export const SEQUENCE_COMMAND_PRESETS = [
  "run sequence",
  "start sequence",
  "execute sequence",
  "launch sequence",
] as const;

/** Default voice command presets for approving approval nodes */
export const APPROVE_COMMAND_PRESETS = [
  "approve",
  "approved",
  "looks good",
  "go ahead",
] as const;

/** Default voice command presets for rejecting approval nodes */
export const REJECT_COMMAND_PRESETS = [
  "reject",
  "rejected",
  "deny",
  "stop that",
] as const;

/** Default voice command presets for preparing sessions without starting */
export const PREPARE_COMMAND_PRESETS = [
  "go prepare",
  "prep it",
  "prepare this",
  "queue it",
  "save for later",
] as const;

/** Default voice command presets for saving recordings to the pile */
export const PILE_COMMAND_PRESETS = [
  "pile it",
  "to the pile",
  "save it",
  "handle later",
  "park it",
] as const;

/** Open mic configuration for passive voice listening */
export interface OpenMicConfig {
  /** Whether open mic mode is enabled */
  enabled: boolean;
  /** List of active wake commands that will trigger recording */
  wake_commands: string[];
  /** Minimum volume threshold (0.0-1.0) to send audio to the realtime transcriber (saves resources when silent) */
  volume_threshold: number;
  /**
   * A wake-triggered recording auto-stops after this many seconds without
   * detected speech (0 = never): discarded if nothing was said after the wake
   * phrase, otherwise saved to the pile (never sent).
   */
  silence_timeout_secs: number;
}

/** Default open mic wake command presets */
export const OPEN_MIC_PRESETS = [
  "hey claude",
  "okay claude",
  "start recording",
  "listen up",
  "hey assistant",
  "wake up",
] as const;

export type RecordAndSendAction = "send" | "draft" | "pile";

/** Display order for the recording stop-modes (what happens when the recording hotkey stops a recording) */
export const RECORD_STOP_MODES: RecordAndSendAction[] = ["send", "draft", "pile"];

export interface AudioConfig {
  device_id: string | null;
  use_hotkey: boolean;
  /** Hold Space in an active SDK session to record inline while the app is focused */
  hold_space_to_record_inline: boolean;
  play_sound_on_completion: boolean;
  play_sound_on_repo_select: boolean;
  /** Play sound when open mic wake command is detected and recording starts */
  play_sound_on_open_mic_trigger: boolean;
  /** Play sound when a voice command (like "send it") is detected */
  play_sound_on_voice_command: boolean;
  /** Play sound when the agent asks a question (AskUserQuestion tool) */
  play_sound_on_question: boolean;
  recording_linger_ms: number;
  /** Auto-stop any recording after this many minutes (0 = unlimited) */
  max_recording_minutes: number;
  include_transcription_notice: boolean;
  /** What "Record & Send" should do when recording stops */
  record_and_send_action: RecordAndSendAction;
  /** Capture a screenshot when a recording starts and attach it to the prompt */
  capture_screenshot_on_record: boolean;
  /** Voice command configuration for triggering prompt send */
  voice_commands: VoiceCommandConfig;
  /** Open mic configuration for passive voice listening */
  open_mic: OpenMicConfig;
}

export type LaunchTerminal = "Cmd" | "PowerShell" | "WindowsTerminal";

/** How the app handles application updates on startup */
export type UpdateCheckMode = "Off" | "Notify" | "Auto";

export interface SystemConfig {
  minimize_to_tray: boolean;
  start_minimized: boolean;
  autostart: boolean;
  launch_terminal: LaunchTerminal;
  /** Developer mode: surfaces debug-only features such as the recordings log. */
  dev_mode: boolean;
  /** Hide all voice/recording features (no-voice mode). */
  voice_mode_disabled: boolean;
  /** Application update behavior on startup */
  update_check: UpdateCheckMode;
}

export interface SessionPersistenceConfig {
  enabled: boolean;
  max_sessions: number;
  restore_sessions: number;
  max_archived_sessions: number;
}

// Import and re-export repo types from dedicated repos store
import type { RepoConfig, RepoFolder } from './repos';
export { type RepoConfig, isRepoActive, activeRepo, isAutoRepoSelected } from './repos';

// Import and re-export MCP types
import type { McpServerType, McpServerConfig, McpConfig } from '$lib/types/mcp';
export type { McpServerType, McpServerConfig, McpConfig };

export type SdkProvider = "Claude" | "OpenAI";
export type OpenAiAuthMethod = "OAuth" | "ApiKey";
export type ClaudeAuthMethod = "OAuth" | "ApiKey";
/** Claude-only interactive permission mode for new sessions.
 *  "AcceptEdits" = current behavior (auto-approve edits; other tools allowed by the sidecar).
 *  "Auto" = SDK research-preview AI-classified permission mode. */
export type ClaudePermissionMode = "AcceptEdits" | "Auto";

/** Which SDK providers are surfaced in the UI (chosen during onboarding).
 *  When only one is enabled, provider pickers are hidden entirely. */
export interface EnabledProviders {
  claude: boolean;
  openai: boolean;
}

/** A registered "agent account": an isolated provider login profile.
 *  Each account is an isolated login profile directory (Claude → CLAUDE_CONFIG_DIR,
 *  Codex → CODEX_HOME); the backend injects the env var at session creation.
 *  The machine's default login of each provider is stored here too, under the
 *  reserved ids `default-claude` / `default-openai` with no `config_dir`. */
export interface AgentAccount {
  /** Stable unique identifier */
  id: string;
  /** User-chosen display label (e.g. "Personal", "Work") */
  label: string;
  /** Visual identity color as a hex string (e.g. "#6366f1") */
  color: string;
  /** Provider this account logs into (same values as sdk_provider) */
  provider: SdkProvider;
  /** Absolute path to the isolated login profile directory (null/undefined = machine default) */
  config_dir?: string | null;
  /** When true, the account is hidden from pickers */
  disabled?: boolean;
}

/** How a new session's account is chosen when none is picked explicitly. */
export type AccountAutoSelect = "off" | "pace";

export type CodexMode = "Sdk" | "AppServer";
/** Codex-only interactive permission mode for new sessions.
 *  "AutoApprove" = approvalPolicy "never" + explicit danger-full-access.
 *  "Auto" = workspace-write sandbox + on-request approvals (prompts to leave the workspace/network). */
export type CodexPermissionMode = "AutoApprove" | "Auto";

export type Theme =
  | "Midnight"
  | "Slate"
  | "Void"
  | "Ember"
  | "Forest"
  | "Ocean"
  | "Rose"
  | "Storm"
  | "Aurora"
  | "Pearl"
  | "Latte";

export type SessionSortOrder = "Chronological" | "StatusThenChronological";

// Sessions view layout options
export type SessionsViewLayout = "list" | "grid";
export type SessionsGridSize = "small" | "medium" | "large";

// Tool call display mode in SDK view
export type ToolDisplayMode = "list" | "grid";

export interface SessionsViewConfig {
  layout: SessionsViewLayout;
  grid_columns: number;
  card_size: SessionsGridSize;
}

export interface PaneLayoutConfig {
  assignments: (string | null)[];
  focused_index: number;
}

// Effort level for reasoning depth control
export type EffortLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";
/** @deprecated Use EffortLevel instead */
export type ThinkingLevel = EffortLevel;

export type LlmProvider = "Gemini" | "OpenAI" | "Groq" | "Xai" | "OpenRouter" | "Local" | "Custom";
// Alias for backwards compatibility
export type GeminiProvider = LlmProvider;

// Model selection priority for LLM provider
// Speed: prioritizes 3.1 Flash-Lite -> 3.5 Flash -> 2.5 Flash-Lite
// Accuracy: prioritizes 3.5 Flash -> 3.1 Flash-Lite -> 2.5 Flash
export type LlmModelPriority = "speed" | "accuracy";
// Alias for backwards compatibility
export type GeminiModelPriority = LlmModelPriority;

// Minimum confidence level required for auto-selecting a repository
// high: Only auto-select when LLM is highly confident
// medium: Auto-select when LLM has medium or high confidence
// low: Auto-select for any confidence level
export type RepoAutoSelectConfidence = "high" | "medium" | "low";

// Controls how effort level is determined when using smart model selection
// off: Always disable effort
// low/medium/high/xhigh/max: Always use that effort level
// dynamic: Let the LLM decide based on prompt complexity
export type AutoModelEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max" | "dynamic";
export type SelectableAutoModelEffort = "low" | "medium" | "high" | "xhigh" | "max" | "dynamic";
/** @deprecated Use AutoModelEffort instead */
export type AutoModelThinking = AutoModelEffort;

export function normalizeAutoModelEffort(
  effort: AutoModelEffort | null | undefined,
): SelectableAutoModelEffort {
  if (!effort || effort === "off") return "low";
  return effort;
}

export interface LlmFeaturesConfig {
  auto_name_sessions: boolean;
  detect_interaction_needed: boolean;
  /** Generate contextual quick actions based on session completion */
  generate_quick_actions: boolean;
  clean_transcription: boolean;
  /** Use both realtime and Whisper transcriptions for cleanup (requires both to be enabled) */
  use_dual_transcription: boolean;
  recommend_model: boolean;
  /** Controls effort level behavior when smart model selection is enabled */
  auto_model_effort: AutoModelEffort;
  /** @deprecated Use auto_model_effort instead - kept for config backward compat */
  auto_model_thinking?: AutoModelEffort;
  /** Auto-select repository based on prompt content */
  auto_select_repo: boolean;
  /** Use LLM to generate descriptive branch names for new worktrees */
  generate_branch_names: boolean;
  /** Auto-model ladder (complexity score → model + effort). Empty = derived
   *  defaults; see `src/lib/utils/autoModelTiers.ts`. */
  auto_model_tiers?: AutoModelTierConfig[];
}

/** One rung of the auto-model ladder (mirror of Rust `AutoModelTier`). */
export interface AutoModelTierConfig {
  min_score: number;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max" | null;
}
// Alias for backwards compatibility
export type GeminiFeaturesConfig = LlmFeaturesConfig;

/** A named provider profile: one provider + model + credentials.
 *  Profiles are referenced by id from the fast/quality routing chains. */
export interface LlmProfile {
  /** Stable unique id; the migrated legacy profile is "default". Never reuse "default" for new profiles. */
  id: string;
  /** User-facing label */
  label: string;
  provider: LlmProvider;
  /** Model name (varies by provider) - used when auto_model is false */
  model: string;
  /** Custom endpoint for Local/Custom providers */
  endpoint?: string | null;
  /** When enabled (Gemini/Groq), automatically select model with intra-provider fallbacks */
  auto_model: boolean;
  /** Model priority when auto_model is enabled (Speed or Accuracy) */
  model_priority: LlmModelPriority;
  /** Local/Custom: send chat_template_kwargs {enable_thinking: false} (default true) */
  disable_thinking?: boolean;
}

export interface LlmConfig {
  enabled: boolean;
  /** Named provider profiles. The migrated legacy profile has id "default". */
  profiles: LlmProfile[];
  /** Ordered profile ids for latency-sensitive calls (model/repo recommendation).
   *  Tried in order; first success wins. Empty = backend falls back to all profiles. */
  fast_chain: string[];
  /** Ordered profile ids for correctness-critical/background calls (transcription cleanup,
   *  naming, interaction detection, quick actions, branch/commit/PR drafts, sequence AI). */
  quality_chain: string[];
  features: LlmFeaturesConfig;
  /** When enabled, Claude will question the repo selection if it seems wrong */
  confirm_repo_selection: boolean;
  /** Minimum confidence level required for auto-selecting a repository */
  min_auto_select_confidence: RepoAutoSelectConfidence;
}
// Alias for backwards compatibility
export type GeminiConfig = LlmConfig;

/** In-app local LLM (llama.cpp server). Mirrors Rust `config/local_llm.rs`.
 *  Written by the one-click setup (`stores/localLlm.ts`); install state, so it
 *  survives "Restore defaults". */
export interface LocalLlmConfig {
  /** Start the server on app launch (only once set up) */
  auto_start: boolean;
  /** Installed llama.cpp runtime directory */
  runtime_dir: string | null;
  /** llama.cpp release tag, e.g. "b11222" */
  runtime_version: string | null;
  /** Build variant: "cuda-13.4" | "vulkan" | "cpu" | "metal" | … */
  runtime_variant: string | null;
  /** Model file the server loads */
  model_path: string | null;
  /** Model/profile name */
  model_name: string | null;
  /** Curated preset id (null = user-supplied file) */
  preset_id: string | null;
  /** Where preset models are downloaded (null = <config dir>/local-llm/models) */
  models_dir: string | null;
  /** Preferred port (falls back to the next free one) */
  port: number;
  context_size: number;
  /** Local profile first in the quality chain (background features) */
  use_for_quality: boolean;
  /** Local profile first in the fast chain (instant features) */
  use_for_fast: boolean;
}

/** Notification channel type for sequences (external integrations only) */
export type NotificationChannelType = "slack" | "discord" | "webhook";

/** Configuration for a notification channel */
export interface NotificationChannelConfig {
  id: string;
  name: string;
  channel_type: NotificationChannelType;
  webhook_url: string | null;
  headers: Record<string, string> | null;
  enabled: boolean;
}

/** Sequence automation configuration */
export interface SequenceConfig {
  /** Maximum number of concurrent sequence executions */
  max_concurrent_executions: number;
  /** Default timeout for nodes in seconds */
  default_timeout: number;
  /** How many days to keep execution history */
  execution_history_days: number;
  /** Configured notification channels */
  notification_channels: NotificationChannelConfig[];
  /** Maximum number of concurrent prompt nodes across all sequences */
  max_concurrent_prompts: number;
  /** Default requests-per-minute limit per provider */
  default_provider_rpm: number;
}

/** Smart Queue configuration for deferring launches when the usage window is exhausted */
export interface QueueConfig {
  /** Whether the smart queue feature is enabled */
  enabled: boolean;
  /** Wait a random amount before launching the first queued session after a reset */
  fuzzy_delay_after_reset: boolean;
  /** Minimum seconds to wait after a reset before the first dispatch */
  fuzzy_delay_after_reset_min_secs: number;
  /** Maximum seconds to wait after a reset before the first dispatch */
  fuzzy_delay_after_reset_max_secs: number;
  /** Insert a random gap between successive queued launches */
  fuzzy_delay_between_runs: boolean;
  /** Minimum seconds to wait between successive queued launches */
  fuzzy_delay_between_runs_min_secs: number;
  /** Maximum seconds to wait between successive queued launches */
  fuzzy_delay_between_runs_max_secs: number;
}

/** Validation pipeline configuration (defaults for model, effort, steps, and auto-fix limits). */
export interface ValidationConfig {
  /** Default step set for new runs (subset of review/test/docs/lint/ship/ci). */
  default_steps: string[];
  /** Model id from either configured provider, or "session". */
  reviewer_model: string;
  /**
   * Effort used by every validation agent ("low"|"medium"|"high"|"xhigh"|"max"). It is
   * always on — a null (from configs saved before this was grounded) is
   * treated as "medium" by the UI.
   */
  reviewer_effort: string | null;
  /** Give each error finding an adversarial verify pass before gating. */
  adversarial_verify: boolean;
  /** Run the evidence agent in the test step. */
  evidence_enabled: boolean;
  /** Per-step auto-fix round limits (keys: review/test/docs/lint/ci). */
  auto_fix_limits: Record<string, number>;
  /** CI polling idle timeout in minutes before the step gates. */
  ci_timeout_minutes: number;
  /**
   * Overall time cap for a single validation agent call, in minutes. Agents
   * also have a fixed 1-hour idle window that resets on every streamed
   * tool call / text block, so this cap only cuts off runaways.
   */
  agent_timeout_minutes: number;
}

export interface AppConfig {
  whisper: WhisperConfig;
  realtime: RealtimeConfig;
  git: GitConfig;
  hotkeys: HotkeyConfig;
  hotkeys_enabled: HotkeyEnabledConfig;
  overlay: OverlayConfig;
  audio: AudioConfig;
  repos: RepoConfig[];
  active_repo_index: number;
  /** When true, repo is auto-selected based on prompt content */
  auto_repo_mode: boolean;
  default_model: string;
  default_effort_level: EffortLevel;
  /** @deprecated Use default_effort_level instead */
  default_thinking_level?: string;
  enabled_models: string[];
  /** OpenAI Codex mode used when sdk_provider is OpenAI */
  codex_mode: CodexMode;
  /** SDK provider for the main coding agent (Claude or OpenAI Codex) */
  sdk_provider: SdkProvider;
  /** Which SDK providers are surfaced in the UI (chosen during onboarding) */
  enabled_providers: EnabledProviders;
  /** Registered agent accounts (isolated provider login profiles). Empty = feature invisible. */
  accounts: AgentAccount[];
  /** How a new session's account is chosen when none is picked: "off" = the repo's
   *  first allowed account, "pace" = the account furthest under its usage pace. */
  account_auto_select: AccountAutoSelect;
  /** Whether the first-run onboarding wizard has been completed (or skipped) */
  onboarding_completed: boolean;
  /** Default OpenAI model for Codex SDK sessions */
  openai_model: string;
  /** Which OpenAI models are shown in the selector */
  enabled_openai_models: string[];
  /** OpenAI authentication method (OAuth via Codex CLI or API key) */
  openai_auth_method: OpenAiAuthMethod;
  /** Claude authentication method (OAuth via Claude CLI or API key) */
  claude_auth_method: ClaudeAuthMethod;
  skip_permissions: boolean;
  /** Claude-only: interactive permission mode for new sessions ("AcceptEdits" default, or "Auto"). */
  claude_permission_mode: ClaudePermissionMode;
  /** Codex-only: interactive permission mode for new sessions ("AutoApprove" default, or "Auto"). */
  codex_permission_mode: CodexPermissionMode;
  /** Claude-only: default auto-compaction toggle for new sessions.
   *  When false, sidecar sets DISABLE_AUTO_COMPACT=1 (PCT_OVERRIDE cannot disable — it's clamped to ~83%).
   *  When true, no override is set; Claude's built-in default (~83.5%, 33K-token buffer) applies, which IS
   *  the optimum — PCT_OVERRIDE is clamped to this value so we can't raise it higher. */
  default_autocompact_enabled: boolean;
  theme: Theme;
  system: SystemConfig;
  show_branch_in_sessions: boolean;
  session_persistence: SessionPersistenceConfig;
  session_sort_order: SessionSortOrder;
  mark_sessions_unread: boolean;
  show_latest_message_preview: boolean;
  show_session_summary: boolean;
  sidebar_width: number;
  sessions_view: SessionsViewConfig;
  pane_layout?: PaneLayoutConfig;
  /** Repository-rail folders; owned by the `repos` store. */
  repo_folders?: RepoFolder[];
  tool_display_mode: ToolDisplayMode;
  llm: LlmConfig;
  /** In-app local LLM (llama.cpp) set up from Settings → LLM */
  local_llm: LocalLlmConfig;
  /** @deprecated Use llm instead */
  gemini?: LlmConfig;
  /** MCP server configuration */
  mcp: McpConfig;
  /** Sequence automation configuration */
  sequences: SequenceConfig;
  /** Smart queue configuration */
  queue: QueueConfig;
  /** Validation pipeline configuration */
  validation: ValidationConfig;
  /** Meeting Mode configuration */
  meeting: MeetingConfig;
  /** Inject a system message notifying agents that other agents may be working in parallel */
  notify_parallel_agents: boolean;
  /** Automatically open a session's dock panel when its PR is detected or a
   *  validation run needs attention (gate / pass / fail). */
  auto_open_session_panels: boolean;
  /** User-defined quick action prompts shown in SDK sessions */
  quick_actions: string[];
  /** User-defined toggleable prompt chips appended to prompts before sending */
  prompt_chips: string[];
  /** Background bash commands matching one of these patterns (case-insensitive, word-boundary
   *  substring) are treated as long-running servers: still shown as running, but never counted
   *  as pending work and never delaying session completion */
  server_command_patterns: string[];
}

const defaultConfig: AppConfig = {
  whisper: {
    provider: "Local",
    endpoint: "http://localhost:8000/v1/audio/transcriptions",
    model: "dropbox-dash/faster-whisper-large-v3-turbo",
    language: "en",
    api_key: null,
    docker: {
      compute_type: "CPU",
      auto_restart: false,
      container_name: "whisper",
    },
  },
  realtime: {
    enabled: true,
    provider: "Moonshine",
    endpoint: "ws://localhost:2700",
    sample_rate: 16000,
    docker: {
      compute_type: "CPU",
      auto_restart: false,
      container_name: "open-whisperer-vosk",
    },
    show_realtime_transcript: true,
    accumulate_transcript: false,
    transcription_mode: "Both",
    voice_stream_ai: {
      endpoint: "ws://localhost:8765",
      sample_rate: 16000,
      chunk_length_seconds: 3,
      chunk_offset_seconds: 0.1,
      language: "en",
      docker: {
        compute_type: "CPU",
        auto_restart: false,
        container_name: "open-whisperer-voicestreamai",
      },
    },
    sherpa_onnx: {
      endpoint: "ws://localhost:6006",
      sample_rate: 16000,
      docker: {
        compute_type: "CPU",
        auto_restart: false,
        container_name: "open-whisperer-sherpa-onnx",
      },
    },
    speaches: {
      endpoint: "ws://localhost:2701/v1/realtime",
      sample_rate: 16000,
      model: "Systran/faster-distil-whisper-small.en",
      api_key: null,
      docker: {
        compute_type: "CPU",
        auto_restart: false,
        container_name: "open-whisperer-speaches",
      },
    },
    moonshine: {
      endpoint: "ws://localhost:2702",
      sample_rate: 16000,
      docker: {
        compute_type: "CPU",
        auto_restart: false,
        container_name: "open-whisperer-moonshine",
      },
    },
  },
  git: {
    create_branch: false,
    auto_merge: false,
    create_pr: false,
    use_worktrees: false,
  },
  hotkeys: {
    toggle_recording: "CommandOrControl+Shift+Space",
    transcribe_to_input: "CommandOrControl+Shift+T",
    cycle_repo: "CommandOrControl+Shift+R",
    cycle_model: "CommandOrControl+Shift+M",
    new_session: "CommandOrControl+N",
    new_session_same_repo: "CommandOrControl+D",
    send_selection: "CommandOrControl+Shift+E",
    prepare_selection: "CommandOrControl+Shift+J",
    pile_recording: "CommandOrControl+Shift+P",
    toggle_meeting: "",
  },
  hotkeys_enabled: {
    toggle_recording: true,
    transcribe_to_input: true,
    cycle_repo: true,
    cycle_model: true,
    new_session: true,
    new_session_same_repo: true,
    send_selection: true,
    prepare_selection: true,
    pile_recording: true,
    toggle_meeting: true,
  },
  overlay: {
    show_when_focused: true,
    position_x: null,
    position_y: null,
    show_active_sessions: true,
  },
  audio: {
    device_id: null,
    use_hotkey: true,
    hold_space_to_record_inline: true,
    play_sound_on_completion: false,
    play_sound_on_repo_select: true,
    play_sound_on_open_mic_trigger: true,
    play_sound_on_voice_command: true,
    play_sound_on_question: true,
    recording_linger_ms: 500,
    max_recording_minutes: 15,
    include_transcription_notice: true,
    record_and_send_action: "send",
    capture_screenshot_on_record: false,
    voice_commands: {
      enabled: false,
      active_commands: ["go go"],
      transcribe_commands: [],
      cancel_commands: [],
      sequence_commands: ["run sequence"],
      approve_commands: ["approve"],
      reject_commands: ["reject"],
      prepare_commands: ["go prepare", "prep it"],
      pile_commands: ["pile it", "to the pile"],
    },
    open_mic: {
      enabled: false,
      wake_commands: ["hey claude"],
      volume_threshold: 0.01,
      silence_timeout_secs: 120,
    },
  },
  repos: [],
  active_repo_index: 0,
  auto_repo_mode: false,
  default_model: "claude-opus-5-6",
  default_effort_level: "high",
  enabled_models: [
    "claude-fable-5-2",
    "claude-opus-5-6",
    "claude-opus-5-5",
    "claude-fable-5-1",
    "claude-opus-5",
  ],
  codex_mode: "AppServer",
  sdk_provider: "Claude",
  enabled_providers: { claude: true, openai: true },
  accounts: [],
  account_auto_select: "off",
  onboarding_completed: false,
  openai_model: "gpt-6.1-terra",
  enabled_openai_models: [
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
  ],
  openai_auth_method: "OAuth",
  claude_auth_method: "OAuth",
  skip_permissions: false,
  claude_permission_mode: "AcceptEdits",
  codex_permission_mode: "AutoApprove",
  default_autocompact_enabled: true,
  theme: "Midnight",
  system: {
    minimize_to_tray: false,
    start_minimized: false,
    autostart: false,
    launch_terminal: "Cmd",
    dev_mode: false,
    voice_mode_disabled: false,
    update_check: "Auto",
  },
  show_branch_in_sessions: true,
  session_persistence: {
    enabled: true,
    max_sessions: 50,
    restore_sessions: 5,
    max_archived_sessions: 0,
  },
  session_sort_order: "Chronological",
  mark_sessions_unread: true,
  show_latest_message_preview: true,
  show_session_summary: true,
  sidebar_width: 282,
  sessions_view: {
    layout: "grid",
    grid_columns: 3,
    card_size: "medium",
  },
  tool_display_mode: "grid",
  llm: {
    enabled: false,
    profiles: [
      {
        id: "default",
        label: "Default",
        provider: "Groq",
        model: "openai/gpt-oss-120b",
        endpoint: null,
        auto_model: true,
        model_priority: "speed",
        disable_thinking: true,
      },
    ],
    fast_chain: ["default"],
    quality_chain: ["default"],
    features: {
      auto_name_sessions: true,
      detect_interaction_needed: true,
      generate_quick_actions: true,
      clean_transcription: true,
      use_dual_transcription: true,
      recommend_model: true,
      auto_model_effort: "dynamic",
      auto_select_repo: true,
      generate_branch_names: true,
      auto_model_tiers: [],
    },
    confirm_repo_selection: false,
    min_auto_select_confidence: "high",
  },
  // Keep in sync with LocalLlmConfig::default() in src-tauri/src/config/local_llm.rs
  local_llm: {
    auto_start: true,
    runtime_dir: null,
    runtime_version: null,
    runtime_variant: null,
    model_path: null,
    model_name: null,
    preset_id: null,
    models_dir: null,
    port: 1234,
    context_size: 32768,
    use_for_quality: true,
    use_for_fast: false,
  },
  mcp: {
    servers: [],
  },
  sequences: {
    max_concurrent_executions: 3,
    default_timeout: 300,
    execution_history_days: 30,
    notification_channels: [],
    max_concurrent_prompts: 3,
    default_provider_rpm: 50,
  },
  queue: {
    enabled: true,
    fuzzy_delay_after_reset: true,
    fuzzy_delay_after_reset_min_secs: 5,
    fuzzy_delay_after_reset_max_secs: 60,
    fuzzy_delay_between_runs: true,
    fuzzy_delay_between_runs_min_secs: 0,
    fuzzy_delay_between_runs_max_secs: 3,
  },
  validation: {
    default_steps: ["review", "test", "lint"],
    reviewer_model: "claude-sonnet-5",
    reviewer_effort: "medium",
    adversarial_verify: false,
    evidence_enabled: true,
    auto_fix_limits: { review: 0, test: 2, docs: 0, lint: 2, ci: 2 },
    ci_timeout_minutes: 45,
    agent_timeout_minutes: 60,
  },
  // Keep in sync with MeetingConfig::default() in src-tauri/src/config/meeting.rs
  meeting: {
    capture_mic: true,
    capture_system: true,
    system_target: "process",
    system_process_names: ["Discord.exe", "Teams.exe", "ms-teams.exe"],
    mic_device: null,
    vad_threshold: 0.015,
    silence_hangover_ms: 1200,
    max_segment_secs: 90,
    transcription_provider: null,
    transcription_model: null,
    transcription_api_key: null,
    transcription_endpoint: null,
    triage_interval_minutes: 3,
    auto_pile: false,
    auto_pile_min_confidence: 0.85,
    default_auto_repo: false,
    retention_days: 30,
  },
  notify_parallel_agents: true,
  auto_open_session_panels: true,
  quick_actions: [
    "Go",
    "Implement this",
    "Fix the issues",
    "Keep going",
  ],
  prompt_chips: [
    "search web",
    "scan codebase",
    "brainstorm",
  ],
  // Keep in sync with default_server_command_patterns() in src-tauri/src/config/mod.rs
  server_command_patterns: [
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
  ],
};

/** How the backend's config load from disk went (mirrors Rust's ConfigLoadReport) */
export interface ConfigLoadReport {
  loaded_ok: boolean;
  /** Fatal problem that forced the fallback to defaults */
  error: string | null;
  /** Non-fatal recovery notes (skipped repo entries, missing repo folders) */
  warnings: string[];
}

/** Whether the config was successfully loaded from disk (vs fell back to defaults) */
export const configLoadedOk = writable<boolean>(true);

/** Full load report incl. the parse error and non-fatal warnings */
export const configLoadReport = writable<ConfigLoadReport>({
  loaded_ok: true,
  error: null,
  warnings: [],
});

/** Whether settings have been loaded from disk at least once this session */
export const settingsLoaded = writable<boolean>(false);

function createSettingsStore() {
  const { subscribe, set, update } = writable<AppConfig>(defaultConfig);

  return {
    subscribe,
    set,
    update,

    async load() {
      try {
        const config = await invoke<AppConfig>("get_config");
        set(config);
        settingsLoaded.set(true);

        // Check if config was loaded successfully from disk
        try {
          const report = await invoke<ConfigLoadReport>("get_config_load_status");
          configLoadedOk.set(report.loaded_ok);
          configLoadReport.set(report);
          if (!report.loaded_ok) {
            console.warn(
              `[settings] Config failed to load (${report.error ?? "unknown error"}). ` +
              "Saves are blocked to prevent overwriting your config file."
            );
          }
          for (const warning of report.warnings) {
            console.warn(`[settings] Config warning: ${warning}`);
          }
        } catch (e) {
          console.error("[settings] Failed to check config load status:", e);
        }
      } catch (error) {
        console.error("Failed to load config:", error);
      }
    },

    /**
     * Ask the backend to re-read the config file from disk (e.g. after the
     * user fixed a parse error) without restarting the app. On success the
     * settings store is refreshed and saves are unblocked.
     */
    async reloadConfig(): Promise<ConfigLoadReport | null> {
      try {
        const report = await invoke<ConfigLoadReport>("reload_config");
        configLoadedOk.set(report.loaded_ok);
        configLoadReport.set(report);
        if (report.loaded_ok) {
          const config = await invoke<AppConfig>("get_config");
          set(config);
          settingsLoaded.set(true);
          emit("settings-changed");
        }
        return report;
      } catch (e) {
        console.error("[settings] Failed to reload config:", e);
        return null;
      }
    },

    /**
     * Restore built-in default settings (backend defaults are authoritative).
     * Repositories are preserved; `redoOnboarding` marks the first-run wizard
     * as not completed so it shows again. Also unblocks saves after a failed
     * config load, since the reset writes a known-good file.
     */
    async resetToDefaults(redoOnboarding: boolean): Promise<AppConfig> {
      const config = await invoke<AppConfig>("reset_config", { redoOnboarding });
      set(config);
      settingsLoaded.set(true);
      configLoadedOk.set(true);
      configLoadReport.set({ loaded_ok: true, error: null, warnings: [] });
      emit("settings-changed");
      return config;
    },

    async save(config: AppConfig) {
      try {
        // Repo state (repos list, active index, auto mode) is owned by the
        // separate `repos` store, which mutates it directly via dedicated
        // backend commands (add/remove/set-active). The settings store's copy
        // of these fields can be stale (e.g. a repo deleted via the repos
        // store is still present in $settings.repos). Persisting that stale
        // copy here would clobber those changes — e.g. resurrecting a deleted
        // repo. Re-read the authoritative repo fields from the backend right
        // before saving so we never overwrite them with stale data.
        let merged = config;
        try {
          const current = await invoke<AppConfig>("get_config");
          merged = {
            ...config,
            repos: current.repos,
            repo_folders: current.repo_folders,
            active_repo_index: current.active_repo_index,
            auto_repo_mode: current.auto_repo_mode,
          };
        } catch (e) {
          console.error("[settings] Failed to re-read repo state before save:", e);
        }
        await invoke("save_config", { newConfig: merged });
        set(merged);
        // Notify other windows (e.g., overlay) that settings changed
        emit("settings-changed");
      } catch (error) {
        console.error("Failed to save config:", error);
        throw error;
      }
    },

  };
}

export const settings = createSettingsStore();

export function isPlanNewSessionAvailable(): boolean {
  return dev;
}
