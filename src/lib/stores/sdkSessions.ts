import { derived, get } from 'svelte/store';
import { invoke } from '@tauri-apps/api/core';
import { listen, listen as tauriListen, type EventCallback, type UnlistenFn } from '@tauri-apps/api/event';
import { settings } from './settings';
import { repos, findRepoById } from './repos';
import { touchRepoForCwd } from './repoRecency';
import { playCompletionSound, playQuestionSound } from '$lib/utils/sound';
import { usageStats } from './usageStats';
import { recordOutputTokens } from './throughput';
import { rateLimits, codexRateLimits } from './rateLimits';
import { saveSessionsToDisk, saveSdkSessionsPartial } from './sessionPersistence';
import { analyzeSessionCompletion, generateSessionNameFromPrompt, isLlmEnabled, pickNickname, type QuickAction } from '$lib/utils/llm';
import { clampEffortForModel, DEFAULT_MODEL_ID, getMaxContextTokens, getProviderForModel, isAutoModel, modelSupportsEffort, resolveModelAlias, resolveModelForApi, type SdkProvider } from '$lib/utils/models';
import { SCREENSHOT_PROMPT_NOTICE, hasScreenshotImage } from '$lib/utils/screenshot';
import type { McpServerConfig } from '$lib/types/mcp';
import { shouldQueue, providerExhaustion, nextWindowResetAt } from './queueDetection';
import { USAGE_LIMIT_CONTINUATION, MAX_USAGE_LIMIT_RETRIES, cutOffBySubagentLimit } from '$lib/utils/usageLimitRecovery';
import { awaitingRunningCommands } from '$lib/utils/deferralWatchdog';
import { withRestartResume } from '$lib/utils/restartResume';
import { replayCumulativeUsage, stepCumulativeUsage } from '$lib/utils/usageCost';
import { panes, focusedPaneSessionId, onScreenSessionIds } from './panes';
import { defaultAccountIdForRepo, isDefaultAccountId } from '$lib/utils/accounts';
import {
  autoAccountIdForRepo,
  isPaceAutoSelectEnabled,
  noteAccountLaunch,
  pickAccountIdForRepo,
} from '$lib/utils/accountAutoSelect';
// Type-only import (erased at build; no runtime cycle with the validation store,
// which value-imports from here).
import type { PersistedValidationRun, RunOptions } from './validation';
import { batchedWritable } from './batchedWritable';
import { distinctStore, shallowEqual } from './distinctStore';

// =============================================================================
// Debounced Save
// =============================================================================

let saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let saveMaxWaitTimer: ReturnType<typeof setTimeout> | null = null;
const SAVE_DEBOUNCE_MS = 3000;
// Max-wait cap: continuous mutations keep resetting the debounce, so bound how
// long a pending save can be starved before it's forced to flush.
const SAVE_MAX_WAIT_MS = 12000;
// Stretched cap while every dirty session is mid-query. A streaming session
// mutates continuously, so this cap — not the debounce — is what flushes it.
// Each flush ships only a message delta (see `upsertSessions` in
// sessionPersistence), but the backend still rewrites the session's data file,
// which for a long run is tens of MB; 30s cuts that write rate by more than half
// while bounding what a crash can lose to half a minute of transcript (the
// agent's own transcript survives either way). Anything else dirty — a finished
// session, a draft edit, a structural change — keeps the short cap.
const SAVE_MAX_WAIT_STREAMING_MS = 30000;
// When the pending save first became dirty, and when its max-wait timer fires.
let saveDirtySince = 0;
let saveMaxWaitDeadline = 0;

// Dirty tracking for partial saves. `dirtySdkIds` collects the sessions whose
// content changed via `debouncedSave(id)`; `needsFullSave` is set by structural
// changes (add/remove/reorder) via `debouncedSave()` with no id, which force a
// full `saveSessionsToDisk` (terminal sessions + stale cleanup + overflow).
let dirtySdkIds = new Set<string>();
let needsFullSave = false;

function normalizeSdkProvider(provider: unknown, model: string): SdkProvider {
  const modelProvider = getProviderForModel(model);
  if (provider === 'openai' || provider === 'OpenAI') {
    return modelProvider === 'openai' ? 'openai' : modelProvider;
  }
  if (provider === 'claude' || provider === 'Claude') {
    return modelProvider === 'claude' ? 'claude' : modelProvider;
  }
  return modelProvider;
}

/**
 * Normalize an epoch timestamp to milliseconds. The mid-run rate-limit event's `resetsAt`
 * may arrive in seconds or ms; reset times are in the near future (~1.7e12 ms / ~1.7e9 s),
 * so anything below 1e12 is treated as seconds. Returns undefined for null/invalid input.
 */
function normalizeEpochMs(value: number | null | undefined): number | undefined {
  if (value == null || !Number.isFinite(value)) return undefined;
  return value < 1e12 ? value * 1000 : value;
}

/**
 * Flush the pending save. Chooses the full save when a structural change is
 * pending (or nothing was tagged dirty), otherwise a cheap partial upsert of
 * just the dirty sessions.
 */
function flushSave(): void {
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  if (saveMaxWaitTimer) {
    clearTimeout(saveMaxWaitTimer);
    saveMaxWaitTimer = null;
  }

  const full = needsFullSave;
  const ids = dirtySdkIds;
  needsFullSave = false;
  dirtySdkIds = new Set();

  if (full) {
    saveSessionsToDisk();
  } else if (ids.size > 0) {
    saveSdkSessionsPartial(ids);
  }
}

/**
 * Schedule a debounced save. Pass a session `id` for a content-only change
 * (persisted via a partial upsert); omit it for a structural change that must
 * go through the full save path.
 */
function debouncedSave(sessionId?: string): void {
  // Whether this call widens what's pending (the only time the cap can shrink).
  const widened = sessionId ? !dirtySdkIds.has(sessionId) : !needsFullSave;
  if (sessionId) {
    dirtySdkIds.add(sessionId);
  } else {
    needsFullSave = true;
  }

  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
  }
  saveDebounceTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);

  // Start (but never postpone) the max-wait cap so a steady stream of mutations
  // can't indefinitely postpone the flush.
  if (!saveMaxWaitTimer) {
    saveDirtySince = Date.now();
    armSaveMaxWait();
  } else if (widened) {
    armSaveMaxWait();
  }
}

/**
 * (Re)arm the max-wait timer for the current dirty set: the stretched cap when
 * only querying sessions are dirty, else the short one — measured from when the
 * save first became dirty. Only ever pulls an armed flush earlier.
 */
function armSaveMaxWait(): void {
  const cap = !needsFullSave && onlyStreamingSessionsDirty() ? SAVE_MAX_WAIT_STREAMING_MS : SAVE_MAX_WAIT_MS;
  const deadline = saveDirtySince + cap;
  if (saveMaxWaitTimer) {
    if (deadline >= saveMaxWaitDeadline) return;
    clearTimeout(saveMaxWaitTimer);
  }
  saveMaxWaitDeadline = deadline;
  saveMaxWaitTimer = setTimeout(flushSave, Math.max(0, deadline - Date.now()));
}

function onlyStreamingSessionsDirty(): boolean {
  if (dirtySdkIds.size === 0) return false;
  const list = get(sdkSessions);
  for (const id of dirtySdkIds) {
    if (list.find(s => s.id === id)?.status !== 'querying') return false;
  }
  return true;
}

/** Resolve a repo ID from a cwd path by looking up the repos list. */
function resolveRepoId(cwd: string): string | undefined {
  if (!cwd || cwd === '.') return undefined;
  const reposList = get(repos).list;
  const normalize = (value: string) => value.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  const normalizedCwd = normalize(cwd);

  // Exact repo root match
  const exact = reposList.find(r => normalize(r.path) === normalizedCwd)?.id;
  if (exact) return exact;

  // Heuristic: worktree paths are typically under "<repoPath>-worktrees/<branch>"
  // Example: F:/Repos/my-repo-worktrees/feature-x -> repo F:/Repos/my-repo
  const fromWorktree = reposList.find((r) => {
    const repoBase = normalize(r.path);
    return normalizedCwd.startsWith(`${repoBase}-worktrees/`);
  })?.id;

  return fromWorktree || undefined;
}

// =============================================================================
// Types
// =============================================================================

export interface SdkImageContent {
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  base64Data: string;
  width?: number;
  height?: number;
  /** Set for auto-captured recording screenshots — triggers the "may be irrelevant" prompt notice. */
  source?: 'screenshot';
}

export interface SdkMessage {
  type: 'user' | 'text' | 'tool_start' | 'tool_result' | 'done' | 'stopped' | 'error' | 'subagent_start' | 'subagent_stop' | 'thinking' | 'notification' | 'task_started' | 'task_completed';
  content?: string;
  images?: SdkImageContent[];
  tool?: string;
  toolUseId?: string;
  parentToolUseId?: string | null;
  input?: Record<string, unknown>;
  output?: string;
  agentId?: string;
  agentType?: string;
  transcriptPath?: string;
  thinkingDurationMs?: number;
  /** Render-only: on a merged tool_result, its tool_start's timestamp (for the run duration). */
  toolStartedAt?: number;
  // Task lifecycle fields
  taskId?: string;
  description?: string;
  taskType?: string;
  taskStatus?: string;
  summary?: string;
  taskUsage?: { total_tokens: number; tool_uses: number; duration_ms: number };
  /** SDK assistant turn UUID (for fork support - identifies the conversation turn) */
  turnUuid?: string;
  /**
   * Set on a deliberately-parked user turn that has NOT been sent yet (Smart Queue
   * "send when idle" / "send at next reset" / "send at a time"). The value is the
   * send-timing that created it — the `SendTiming` subset
   * ('session_idle' | 'repo_idle' | 'reset_5h') plus 'at_time' for a native-scheduling
   * custom wall-clock target (which has no `SendTiming` equivalent: no modifier combo
   * produces it, it comes from the schedule picker).
   * While set, the message is pulled out of the scrolling transcript and rendered as
   * a pinned "ghost" bubble; it's cleared when the turn actually sends
   * (`continueRateLimited`) or removed entirely on cancel (`clearRateLimited`).
   */
  queued?: 'session_idle' | 'repo_idle' | 'reset_5h' | 'at_time';
  /** `RateLimitedState.id` of the parked turn this ghost bubble belongs to (several can be parked at once). */
  queuedTurnId?: string;
  /** Set on a user turn the user didn't type in the app: sent with `ow send` by another agent session (or a terminal). */
  sentBy?: MessageSender;
  timestamp: number;
}

/**
 * Who sent a user turn through the `ow` CLI (`ow send`). Shown on the message so
 * the user can tell their own words from an agent's, and used to stop agents from
 * messaging each other in an endless chain (`hop`).
 */
export interface MessageSender {
  via: 'cli';
  /** The sending agent session; absent when `ow send` ran outside any session (a terminal). */
  sessionId?: string;
  sessionName?: string;
  /** Agent-to-agent hops since a turn the user typed: 1 = sent by a session the user prompted. */
  hop: number;
}

export interface SdkUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  // True when inputTokens already includes cached tokens (OpenAI/Codex usage semantics).
  inputTokensIncludeCache?: boolean;
  /**
   * RAW running total of the Claude CLI process (not this turn's cost) — likewise
   * `durationApiMs`. Never sum these across records; `utils/usageCost.ts` turns them
   * into per-turn deltas. Tokens, `durationMs` and `numTurns` are per turn.
   */
  totalCostUsd: number;
  durationMs: number;
  durationApiMs: number;
  numTurns: number;
  contextWindow: number;
  // Main-agent-only tokens for accurate context bar (excludes subagent usage)
  mainAgentInputTokens?: number;
  mainAgentOutputTokens?: number;
  mainAgentCacheReadTokens?: number;
  mainAgentCacheCreationTokens?: number;
}

export interface SdkProgressiveUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  // True when inputTokens already includes cached tokens (OpenAI/Codex usage semantics).
  inputTokensIncludeCache?: boolean;
}

export interface SdkSessionUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalCostUsd: number;
  totalDurationMs: number;
  totalDurationApiMs: number;
  totalTurns: number;
  contextWindow: number;
  contextUsagePercent: number;
  queryUsage: SdkUsage[];
  progressiveInputTokens: number;
  progressiveOutputTokens: number;
  progressiveCacheReadTokens: number;
  progressiveCacheCreationTokens: number;
}

export interface SessionAiMetadata {
  name?: string;
  /** Short speakable callsign for referring to the session by voice (e.g. "Falcon") */
  nickname?: string;
  category?: string;
  outcome?: string;
  needsInteraction?: boolean;
  interactionReason?: string;
  interactionUrgency?: string;
  waitingFor?: string;
  quickActions?: QuickAction[];
}

function clearCompletionMetadata(
  aiMetadata?: SessionAiMetadata,
): SessionAiMetadata | undefined {
  if (!aiMetadata) return aiMetadata;
  return {
    ...aiMetadata,
    category: undefined,
    outcome: undefined,
    quickActions: undefined,
    needsInteraction: undefined,
    interactionReason: undefined,
    interactionUrgency: undefined,
    waitingFor: undefined,
  };
}

export interface PlanningQuestionOption {
  label: string;
  description: string;
}

export interface PlanningQuestion {
  question: string;
  header: string;
  options: PlanningQuestionOption[];
  multiSelect: boolean;
}

export interface PlanningAnswer {
  questionIndex: number;
  selectedOptions: number[];
  textInput?: string;
}

export interface AskUserQuestionState {
  questions: PlanningQuestion[];
  answers: PlanningAnswer[];
  currentQuestionIndex: number;
  /**
   * True for a question restored from disk after an app restart. The sidecar's
   * pending canUseTool promise died with the old process, so the answers can't be
   * returned as a tool result — they're sent as a normal prompt instead.
   */
  stale?: boolean;
}

export interface PlanApprovalState {
  allowedPrompts: Array<{ tool: string; prompt: string }>;
  plan?: string;
}

/** A pending Codex app-server approval request (command execution or file change).
 *  Only occurs when the session's Codex permission mode is "Auto" (on-request). */
export interface CodexApprovalState {
  /** JSON-RPC request id echoed back to the sidecar with the decision. */
  requestId: number;
  /** "exec" (command execution) | "patch" (file change). */
  kind: 'exec' | 'patch';
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
}

export type EffortLevel = null | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type SelectableEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type SettingsEffortLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** @deprecated Use EffortLevel instead */
export type ThinkingLevel = EffortLevel;
/** @deprecated Use SettingsEffortLevel instead */
export type SettingsThinkingLevel = SettingsEffortLevel;

export function normalizeEffortLevel(level: EffortLevel | undefined): SelectableEffortLevel {
  return level ?? 'low';
}

export function settingsToStoreEffort(level: SettingsEffortLevel): SelectableEffortLevel {
  return level === 'off' ? 'low' : level;
}

export function storeToSettingsEffort(level: EffortLevel): SettingsEffortLevel {
  return level === null ? 'low' : level;
}

/** @deprecated Use settingsToStoreEffort instead */
export function settingsToStoreThinking(level: string): EffortLevel {
  if (level === 'off') return 'low';
  if (level === 'on') return 'high'; // Legacy: 'on' maps to 'high' effort
  return level as EffortLevel;
}

/** @deprecated Use storeToSettingsEffort instead */
export function storeToSettingsThinking(level: EffortLevel): SettingsEffortLevel {
  return storeToSettingsEffort(level);
}

export interface PendingRepoSelection {
  transcript: string;
  recommendedIndex: number | null;
  reasoning: string;
  confidence: string;
  /** Debug-recordings log entry for the originating recording, so the post-selection
   *  LLM cleanup pass can attach its result to the log. */
  debugRecordingId?: string;
}

export type PendingTranscriptionStatus = 'recording' | 'transcribing' | 'processing';

export interface PendingTranscriptionInfo {
  status: PendingTranscriptionStatus;
  audioVisualizationHistory?: number[][];
  recordingStartedAt?: number;
  recordingDurationMs?: number;
  audioData?: Uint8Array;
  /** Debug-recordings log entry for this recording, so retries and later LLM
   *  stages attach to the same log entry. */
  debugRecordingId?: string;
  transcript?: string;
  transcriptionError?: string;
  realtimeTranscript?: string;
  cleanedTranscript?: string;
  wasCleanedUp?: boolean;
  cleanupCorrections?: string[];
  usedDualSource?: boolean;
  modelRecommendation?: {
    modelId: string;
    reasoning: string;
    effortLevel?: string;
    /** @deprecated Use effortLevel */
    thinkingLevel?: string;
    /** Auto-model complexity grade (1-10) the tier ladder resolved */
    complexity?: number;
  };
  repoRecommendation?: {
    repoIndex: number;
    repoName: string;
    reasoning: string;
    confidence: string;
  };
  /** Screenshots captured when the recording(s) started; attached to the first prompt on send. */
  screenshots?: SdkImageContent[];
}

/**
 * A follow-up recording made for a LIVE session whose transcription failed
 * (service down/error). Kept attached to the session so it can be retried in place
 * — the recording was intended for THIS conversation, not the pile. The audio is
 * stored durably (via `save_pile_audio`, keyed by `audioId`) so retry survives an
 * app restart; only string/number fields live here, so this auto-persists.
 */
export interface FailedRecording {
  /** Durable audio stored via save_pile_audio, keyed by this id. */
  audioId: string;
  /** What to do with the transcript on a successful retry. */
  mode: 'send' | 'append';
  realtimeTranscript?: string;
  error: string;
  createdAt: number;
  /** Debug-recordings log entry for this recording, so a successful retry can
   *  attach its Whisper/cleanup stages to the log. */
  debugRecordingId?: string;
}

/** Why a session is sitting in the `queued` state. */
export type QueueReason = 'rate_limit' | 'scheduled' | 'after_sessions';

/** Which usage window a queued/rate-limited session is waiting on. */
export type QueueWindow = '5h' | '7d';

/** What an 'after_sessions' parked turn waits on: just its own session, or every
 *  session in the same repo+worktree (same cwd). */
export type AfterSessionsScope = 'session' | 'worktree';

/**
 * Attached to a `status: 'queued'` session (a never-launched session parked
 * until its provider's usage window resets or a scheduled window boundary).
 * The prompt itself lives on the prepared fields so `launchPrepared` dispatches it.
 */
export interface QueueInfo {
  reason: QueueReason;
  provider: SdkProvider;
  window?: QueueWindow;
  queuedAt: number;
  /** Snapshot of the target window's reset time (epoch ms), for display/scheduling. */
  targetStartAt?: number;
}

/**
 * A pending turn on a LIVE session that couldn't be sent right now. Either triggered by a
 * rate limit (mid-run rejection or a deferred follow-up), or deliberately scheduled by the
 * user to fire on the next window reset. Holds the exact prompt/images to re-send later.
 */
export interface RateLimitedState {
  /**
   * Stable id of this parked turn. A session can hold several at once (e.g. a turn
   * scheduled for 09:00 plus a turn rejected mid-run by a rate limit), so every
   * action — dispatch, cancel, ghost-bubble pairing — targets a turn by id.
   * Optional only for turns persisted before the multi-turn queue existed; those
   * are given an id on load.
   */
  id: string;
  reason: QueueReason;
  provider: SdkProvider;
  window?: QueueWindow;
  resetsAt?: number;
  /** A provider rejected this running turn (as opposed to a send queued locally). */
  interrupted?: boolean;
  /** Resume accepted, interrupted work instead of replaying the originating prompt. */
  continuation?: boolean;
  /** Consecutive automatic continuation attempts, persisted with the parked turn. */
  retryAttempts?: number;
  /** Resumes the turn an app shutdown/crash cut off (see `utils/restartResume.ts`). */
  restartResume?: boolean;
  /** For a user-scheduled turn: snapshot of the target window's reset time (epoch ms). */
  targetStartAt?: number;
  /** For 'after_sessions': what to wait on. Absent = 'worktree' (pre-existing persisted turns). */
  scope?: AfterSessionsScope;
  prompt: string;
  images?: SdkImageContent[];
  /**
   * What the parked turn does when it fires. Absent/'prompt' = send `prompt` as a
   * normal turn. 'compact' = run history compaction instead (provider-correct:
   * Claude sends the `/compact` slash command, Codex calls `compact_sdk_session`).
   * 'validate' = start a validation run with `validation` (see `validation.ts`);
   * `prompt` is then only the ghost bubble's label.
   */
  action?: 'compact' | 'validate';
  /** For action 'validate': the run's settings, snapshotted when it was queued. */
  validation?: QueuedValidation;
  queuedAt: number;
}

/** A validation run parked as a turn. The intent is built from the session at fire time. */
export interface QueuedValidation {
  cwd: string;
  repoId?: string;
  options: RunOptions;
}

/** When a parked validation turn fires — the send-timing set plus a custom time. */
export type QueuedValidationTiming = 'session_idle' | 'repo_idle' | 'reset_5h' | { at: number };

/** Mint an id for a newly parked turn. */
export function newParkedTurnId(): string {
  return `pt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Every turn parked on a session, oldest first. Never null — safe to iterate. */
export function parkedTurnsOf(session: { parkedTurns?: RateLimitedState[] | null }): RateLimitedState[] {
  return session.parkedTurns ?? [];
}

/**
 * The turn a single-slot UI acts on when no specific turn is named: the oldest
 * parked one (FIFO), optionally filtered by reason.
 */
export function primaryParkedTurn(
  session: { parkedTurns?: RateLimitedState[] | null },
  reason?: QueueReason
): RateLimitedState | undefined {
  const turns = parkedTurnsOf(session);
  return reason ? turns.find(t => t.reason === reason) : turns[0];
}

/**
 * The transcript bubble standing in for a parked turn (rendered as a pinned "ghost"
 * instead of inline). Paired by id; falls back to an unpaired flagged bubble and then
 * to a trailing prompt match for turns parked before those markers existed.
 */
export function findParkedGhostMessage(
  messages: SdkMessage[],
  turn: RateLimitedState
): SdkMessage | undefined {
  const byId = messages.findLast(m => m.queued && m.queuedTurnId === turn.id);
  if (byId) return byId;
  const unpaired = messages.findLast(m => m.queued && !m.queuedTurnId);
  if (unpaired) return unpaired;
  const last = messages[messages.length - 1];
  return last && last.type === 'user' && last.content === turn.prompt ? last : undefined;
}

/** Normalize a filesystem path for equality checks (Windows-tolerant: slashes + case). */
export function normalizeScopePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * "After sessions" scope check: is any session in the same repo+worktree (same cwd)
 * still actively working? Used by the Smart Queue's `after_sessions` trigger and the
 * launch-profile "queue until worktree is idle" watcher.
 */
export function hasBusySessionsInScope(sessions: SdkSession[], cwd: string, excludeId?: string): boolean {
  if (!cwd || cwd === '.') return false;
  const scope = normalizeScopePath(cwd);
  return sessions.some(
    (s) =>
      s.id !== excludeId &&
      (s.status === 'querying' || s.status === 'initializing') &&
      !!s.cwd &&
      normalizeScopePath(s.cwd) === scope
  );
}

/** One waiting "when the worktree is idle" item: a queued first launch or a parked turn. */
export interface WorktreeIdleEntry {
  sessionId: string;
  /** The parked turn; absent for a never-launched `queued` session. */
  turnId?: string;
  queuedAt: number;
}

/**
 * Every item waiting for this repo+worktree (same cwd) to go idle, oldest first —
 * across sessions and providers. The Smart Queue only dispatches the head, so
 * several of these queued back to back fire one after another, in order.
 */
export function worktreeIdleQueue(sessions: SdkSession[], cwd: string): WorktreeIdleEntry[] {
  if (!cwd || cwd === '.') return [];
  const scope = normalizeScopePath(cwd);
  const entries: WorktreeIdleEntry[] = [];
  for (const s of sessions) {
    if (!s.cwd || normalizeScopePath(s.cwd) !== scope) continue;
    if (s.status === 'queued') {
      if (s.queueInfo?.reason === 'after_sessions') {
        entries.push({ sessionId: s.id, queuedAt: s.queueInfo.queuedAt ?? s.createdAt ?? 0 });
      }
      continue;
    }
    for (const turn of parkedTurnsOf(s)) {
      if (turn.reason === 'after_sessions' && turn.scope !== 'session') {
        entries.push({ sessionId: s.id, turnId: turn.id, queuedAt: turn.queuedAt ?? s.lastActivityAt ?? 0 });
      }
    }
  }
  return entries.sort((a, b) =>
    a.queuedAt - b.queuedAt ||
    a.sessionId.localeCompare(b.sessionId) ||
    (a.turnId ?? '').localeCompare(b.turnId ?? '')
  );
}

/**
 * A parked ("queued") ghost turn is pinned to the bottom of the transcript while it
 * waits, but in the `messages` array it can end up buried mid-stream — the still-running
 * turn keeps appending streamed assistant text/tool calls after it. When the parked turn
 * finally fires we drop its `queued` flag; since the transcript renders in array order,
 * we also relocate it to the end (with a fresh timestamp) so it lands at the bottom where
 * the user last saw it instead of snapping back to its original scheduled slot.
 */
function releaseQueuedToEnd(messages: SdkMessage[], turn: RateLimitedState): SdkMessage[] {
  const ghost = findParkedGhostMessage(messages, turn);
  if (!ghost || !ghost.queued) return messages;
  const now = Date.now();
  const rest = messages.filter(m => m !== ghost);
  return [...rest, { ...ghost, queued: undefined, queuedTurnId: undefined, timestamp: now }];
}

/** Summary of the PR detected for a session's branch (badges in header/list).
 *  Live detail (checks, mergeability) lives in the sessionPrs store. */
export interface SessionPrSummary {
  number: number;
  url: string;
  /** "open" | "merged" | "closed" */
  state: string;
  title: string;
  isDraft?: boolean;
}

/** Field-wise equality of two PR summaries (null = no PR). */
export function sessionPrSummaryEqual(a: SessionPrSummary | null, b: SessionPrSummary | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.number === b.number &&
    a.url === b.url &&
    a.state === b.state &&
    a.title === b.title &&
    !!a.isDraft === !!b.isDraft
  );
}

/** Compact summary of the latest Validation run for a session (badge in header/list).
 *  Full run state lives in the validation store (in-memory); this mirror survives
 *  restart so a "last run: <status>" badge can render. */
export interface SessionValidationSummary {
  runId: string;
  /** RunStatus: "running" | "gate" | "passed" | "failed" | "cancelled" */
  status: string;
  /** StepName currently in focus, if any. */
  step?: string;
  /** Findings at the active gate (or the active step). */
  findingCount: number;
  /** PR URL if the run created/updated one. */
  prUrl?: string;
  /** When this summary was last updated (epoch ms). */
  updatedAt: number;
}

/** How the session dock (PR + validation panels) was left, so returning to the
 *  session — or restarting — shows it exactly as before. Every field optional;
 *  absent = the panel's own default. */
export interface SessionDockUi {
  /** Dock tab when both panels are open. */
  dockTab?: 'pr' | 'validation';
  /** PR the user picked when the branch has several (null = follow the default). */
  prSelected?: number | null;
  prTab?: 'overview' | 'diff';
  prDescriptionOpen?: boolean;
  /** Diff file path → expanded, for files the user toggled (others follow the size-based default). */
  prDiffExpanded?: Record<string, boolean>;
  validationTab?: string;
  /** Validation step drawers left open, keyed `output:<step>` / `diff:<step>` / `transcript:<step>`. */
  validationDrawers?: Record<string, boolean>;
  /** scrollTop per scroll area, keyed e.g. `pr:overview`, `pr:diff`, `validation:steps`. */
  scroll?: Record<string, number>;
}

export interface SdkSession {
  id: string;
  cwd: string;
  /** Setup-only selected repository path (main repo, not worktree path). */
  setupRepoPath?: string;
  /** Setup-only selected worktree mode. */
  setupWorktreeMode?: 'main' | 'new' | 'existing';
  /** Setup-only selected existing worktree path. */
  setupWorktreePath?: string;
  /** Stable reference to the repository entity by ID. Used for display/icon/color resolution.
   *  Survives worktree path changes — the cwd may point to a worktree while this links to the parent repo. */
  repoId?: string;
  /** Branch at the time this session was first tied to a repo. */
  createdBranch?: string | null;
  /** Most recently fetched branch for this session's cwd. */
  currentBranch?: string | null;
  /** Number of uncommitted changed files in this session's cwd (working-tree, like VS Code).
   *  Refreshed alongside branch metadata. Undefined until first sync. */
  changedFileCount?: number;
  /** PR detected for this session's branch. Null = checked, none found; undefined = never checked. Persisted. */
  pr?: SessionPrSummary | null;
  /** Whether the PR dock panel was left open for this session. Persisted so the dock reopens after restart. */
  prPanelOpen?: boolean;
  /** Dock UI state (tabs, PR pick, scroll, collapsed sections). Persisted. */
  dockUi?: SessionDockUi;
  /** Compact summary of the latest Validation run for this session (drives header/list badge). Persisted. */
  validation?: SessionValidationSummary | null;
  /** Full latest Validation run snapshot (steps/gate/outcome/panel-open state) so the whole
   *  panel — not just the badge — survives restart. Restored read-only (the backend run is gone
   *  after a real restart). Cleared when the run is dismissed. Persisted. */
  validationRun?: PersistedValidationRun | null;
  model: string;
  provider?: SdkProvider;
  /** Agent account this session is pinned to (isolated login profile). Undefined = machine default. */
  accountId?: string;
  /** `accountId` was picked by pace auto-select rather than chosen by the user, so
   *  duplicating the session leaves the account on Auto instead of pinning it. */
  accountAutoSelected?: boolean;
  autoModelRequested?: boolean;
  effortLevel: EffortLevel;
  /** @deprecated Use effortLevel */
  thinkingLevel?: EffortLevel;
  messages: SdkMessage[];
  status: 'setup' | 'pending_transcription' | 'pending_repo' | 'prepared' | 'queued' | 'initializing' | 'idle' | 'querying' | 'done' | 'error';
  createdAt: number;
  lastActivityAt: number;
  startedAt?: number;
  accumulatedDurationMs: number;
  currentWorkStartedAt?: number;
  usage?: SdkSessionUsage;
  unread?: boolean;
  /** Pinned sessions sort to the top of the session list. Persisted. */
  pinned?: boolean;
  /** When the session was pinned (epoch ms). Newly pinned items sort below earlier pins. Persisted. */
  pinnedAt?: number;
  aiMetadata?: SessionAiMetadata;
  pendingRepoSelection?: PendingRepoSelection;
  pendingPrompt?: string;
  pendingTranscription?: PendingTranscriptionInfo;
  /** A follow-up recording for this live session whose transcription failed; retriable in place. */
  failedRecording?: FailedRecording;
  askUserQuestion?: AskUserQuestionState;
  pendingPlanApproval?: PlanApprovalState;
  /** Pending Codex approval request (Codex "Auto" permission mode only). */
  pendingCodexApproval?: CodexApprovalState;
  draftPrompt?: string;
  draftImages?: SdkImageContent[];
  /** SDK session ID for proper resume after app restart (persisted) */
  sdkSessionId?: string;
  /** Prompt stored for a prepared session (ready to launch) */
  preparedPrompt?: string;
  /** Images attached to `preparedPrompt`, sent with it when the queued session launches */
  preparedImages?: SdkImageContent[];
  /** Pre-toggled prompt chips carried into a prepared session (e.g. from a pile item) */
  preparedChips?: string[];
  /** System prompt stored for a prepared session */
  preparedSystemPrompt?: string;
  /** Repo recommendation stored for a prepared session (low-confidence case) */
  preparedRepoRecommendation?: { recommendedIndex: number | null; reasoning: string; confidence: string };
  /** Smart Queue: set on a `status: 'queued'` session (rate-limited first-launch or a scheduled launch). Persisted. */
  queueInfo?: QueueInfo | null;
  /**
   * Smart Queue: pending turns on a live session waiting to be sent (mid-run rejection,
   * deferred follow-up, or a scheduled send), oldest first. A session can hold several —
   * they are dispatched one at a time, and only while the session is idle. Persisted.
   * Replaces the single `rateLimited` slot (migrated on load).
   */
  parkedTurns?: RateLimitedState[];
  /** Smart Queue (transient, not persisted): the exact prompt of the turn currently in flight, so a mid-run rejection can recover it. */
  inFlightPrompt?: string | null;
  /** Runtime state for deduplication/cancellation of late provider limit events. */
  rateLimitCancelled?: boolean;
  rateLimitRetryAttempts?: number;
  rateLimitRetryMessageOffset?: number;
  /** Smart Queue (transient, not persisted): the images of the turn currently in flight. */
  inFlightImages?: SdkImageContent[] | null;
  /** Queued system notifications to prepend to the next query (e.g., parallel agent alerts) */
  pendingSystemNotifications?: string[];
  /** User requested stop for the active query; used to tag terminal state as stopped. */
  stopRequestedAt?: number;
  /** App-level parent session ID this was forked from (for display/linking) */
  forkedFromSessionId?: string;
  /** SDK session ID to fork from (consumed on first query registration) */
  forkFromSdkSessionId?: string;
  /** Message UUID to fork at - resumeSessionAt (consumed on first query registration) */
  forkAtMessageUuid?: string;
  /** Number of messages inherited from parent session (displayed as read-only context) */
  forkedMessageCount?: number;
  /** Friendly label for the parent session, used in fork UI surfaces */
  forkedFromSessionLabel?: string;
  /** Brainant board card linked to this session (set when launched from the board view) */
  boardCard?: { board: string; id: string; title: string; link: string };
  /** Pile item this session was launched from */
  pileItem?: { id: string; title: string };
  /** GitHub issue this session was launched from (repo Issues view) */
  githubIssue?: { number: number; title: string; url: string };
  /** Spare Tokens library prompt this session was launched from (auto = fired by auto-mode) */
  spareTokens?: { promptId: string; auto: boolean };
  /** Schedule (native scheduling) that spawned this session — recurring rule or managed one-shot */
  scheduleTag?: { id: string; label: string };
  /** Sequence prompt node this session was materialized from (via "Open session"). */
  sequenceNode?: { executionId: string; nodeId: string; sequenceName?: string; nodeName?: string };
  /** True when the session has received a terminal "Prompt is too long" error — cannot be resumed; user must fork or start fresh. */
  contextOverflow?: boolean;
  /** Active auto-recovery from a "prompt is too long" overflow: fire /compact, then re-send the prompt that overflowed.
   *  Transient (not persisted). Cleared once the retry completes or recovery is abandoned. */
  overflowRecovery?: OverflowRecovery | null;
  /** Claude-only: whether auto-compaction is enabled for this session.
   *  When false, sidecar sets DISABLE_AUTO_COMPACT=1 (the only real disable — PCT_OVERRIDE gets clamped).
   *  When true, no override is set; Claude's built-in default applies (~83.5% trigger with a
   *  33K-token reserved summarization buffer — that IS the optimum, and PCT_OVERRIDE is clamped to it). */
  autocompactEnabled?: boolean;
  /** Runtime-only. agent_ids of subagents that started but haven't stopped yet.
   *  Since Claude Code v2.1.198, subagents launch in the BACKGROUND by default, so the SDK emits
   *  its `result` message (→ sdk-done) as soon as the MAIN agent finishes a turn with no tool
   *  calls — while these subagents are still working. We track them here so a done that arrives
   *  with subagents live is treated as a "semi-stop": real completion (Done status, completion
   *  sound, unread marker, AI analysis) is DEFERRED, otherwise the session reads as "Done" and
   *  post-completion actions fire on a half-finished transcript. The last subagent_stop does NOT
   *  finalize either — it arms a grace timer, because the SDK normally re-invokes the main agent
   *  with the subagent's result right after (see scheduleDeferredFinalize).
   *  Not persisted — nothing is live after an app restart. */
  liveSubagentIds?: string[];
  /** Runtime-only. Background tasks (from SDK task_started/task_notification) still running,
   *  classified by kind:
   *  - 'agent'   — a background subagent (non-bash task types). These DEFER completion just like
   *                liveSubagentIds: the same agents also arrive via SubagentStart/Stop hooks, but
   *                the in-stream task_started can see them before (or without) the hook event —
   *                blocking on both channels is what keeps a turn that ends right after spawning
   *                background subagents from completing prematurely.
   *  - 'command' — a backgrounded bash command that is expected to finish (build, test run…).
   *                These DEFER completion like subagents: the session stays busy until they settle.
   *  - 'server'  — a backgrounded bash command matching `settings.server_command_patterns`
   *                (dev servers etc.). Shown as running, but can run indefinitely so they never
   *                block completion.
   *  Foreground bash ALSO emits task_started/task_notification (the vast majority of task events
   *  in practice) — those are filtered out at the task_started handler via the tool_use block's
   *  run_in_background flag; the tool spinner already covers a blocking foreground run.
   *  Not persisted — nothing is live after an app restart. */
  liveBackgroundTasks?: LiveBackgroundTask[];
  /** Runtime-only. Set when sdk-done arrived while subagents/blocking tasks were still live and
   *  completion was deferred. Consumed by the real completion, which is either the continuation's
   *  own sdk-done (the SDK re-invoked the main agent after the background work settled) or the
   *  deferred-completion grace timer if no re-invocation follows the drain. Not persisted. */
  completionDeferred?: boolean;
  /** Actual model used by each subagent, keyed by the Task/Agent tool's toolUseId. Reported by the
   *  sidecar from the subagent's own assistant messages (Claude only — Codex collab agents inherit
   *  the parent thread's model). Persisted so restored sessions keep their task model badges. */
  subagentModels?: Record<string, string>;
}

export type BackgroundTaskKind = 'agent' | 'command' | 'server';

export interface LiveBackgroundTask {
  taskId: string;
  toolUseId?: string;
  kind: BackgroundTaskKind;
  /** The bash command for local_bash tasks (resolved from the tool_use input), else the task description. */
  label: string;
  startedAt: number;
  /** Set when the user pressed Stop; cleared with the task by its task_notification. */
  stopRequestedAt?: number;
}

/** Word-boundary substring match of any configured server pattern against the command text.
 *  Word-boundary so "vite" matches "npx vite" but not "vitest run". */
function matchesServerCommand(text: string): boolean {
  const patterns = get(settings).server_command_patterns ?? [];
  const lower = text.toLowerCase();
  return patterns.some(p => {
    const pat = p.trim().toLowerCase();
    if (!pat) return false;
    const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`).test(lower);
  });
}

export type OverflowRecovery = {
  pendingPrompt: string;
  pendingImages?: SdkImageContent[];
  phase: 'compacting' | 'resending';
  attempts: number;
};

/** Max compact-and-retry cycles per "prompt is too long" overflow before falling back to the terminal banner. */
const MAX_OVERFLOW_RECOVERY_ATTEMPTS = 1;

/** Matches the context-overflow errors Claude surfaces, whether the overflow happens on the user's
 *  prompt or mid-turn while Claude is working (both arrive via sdk-error with the raw API text). */
function isContextOverflowError(text: string): boolean {
  return /prompt is too long|exceed.*context limit|context (?:window|length).*exceed|too many tokens/i.test(text);
}

function findLastIndex<T>(arr: T[], predicate: (value: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (predicate(arr[i])) return i;
  }
  return -1;
}

function normalizeDraftPrompt(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function normalizeDraftImages(value: unknown): SdkImageContent[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const images = value.filter((image): image is SdkImageContent => {
    return !!image &&
      typeof image === 'object' &&
      typeof (image as SdkImageContent).mediaType === 'string' &&
      typeof (image as SdkImageContent).base64Data === 'string';
  });

  return images.length > 0 ? images : undefined;
}

export type HistoryMessage =
  | { type: 'user'; content: string }
  | { type: 'assistant'; content: string }
  | { type: 'tool_use'; tool: string; input: unknown }
  | { type: 'tool_result'; tool: string; output: string };

// =============================================================================
// Helper Functions
// =============================================================================

/** Create default usage object for new sessions */
function createDefaultUsage(contextWindow = 200000): SdkSessionUsage {
  return {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalCostUsd: 0,
    totalDurationMs: 0,
    totalDurationApiMs: 0,
    totalTurns: 0,
    contextWindow,
    contextUsagePercent: 0,
    queryUsage: [],
    progressiveInputTokens: 0,
    progressiveOutputTokens: 0,
    progressiveCacheReadTokens: 0,
    progressiveCacheCreationTokens: 0,
  };
}

function getSessionDisplayLabel(session: SdkSession): string | undefined {
  const aiName = session.aiMetadata?.name?.trim();
  if (aiName) return aiName;

  const firstUserMessage = session.messages.find((message) => message.type === 'user')?.content?.trim();
  if (firstUserMessage) {
    return firstUserMessage.length > 48
      ? `${firstUserMessage.slice(0, 48).trimEnd()}...`
      : firstUserMessage;
  }

  const draftPrompt = session.draftPrompt?.trim();
  if (draftPrompt) {
    return draftPrompt.length > 48
      ? `${draftPrompt.slice(0, 48).trimEnd()}...`
      : draftPrompt;
  }

  return undefined;
}

/** Convert SDK messages to history messages for session restoration */
function convertToHistoryMessages(messages: SdkMessage[]): HistoryMessage[] {
  const history: HistoryMessage[] = [];

  for (const msg of messages) {
    switch (msg.type) {
      case 'user':
        if (msg.content) {
          history.push({ type: 'user', content: msg.content });
        }
        break;
      case 'text':
        if (msg.content) {
          history.push({ type: 'assistant', content: msg.content });
        }
        break;
      case 'tool_start':
        if (msg.tool && msg.input) {
          history.push({ type: 'tool_use', tool: msg.tool, input: msg.input });
        }
        break;
      case 'tool_result':
        if (msg.tool && msg.output) {
          history.push({ type: 'tool_result', tool: msg.tool, output: msg.output });
        }
        break;
    }
  }

  return history;
}

/** Calculate work period time and return updated accumulated duration */
function calculateWorkPeriod(session: SdkSession): { accumulatedDurationMs: number; currentWorkStartedAt: undefined } {
  const now = Date.now();
  const workPeriodMs = session.currentWorkStartedAt ? now - session.currentWorkStartedAt : 0;
  return {
    accumulatedDurationMs: session.accumulatedDurationMs + workPeriodMs,
    currentWorkStartedAt: undefined,
  };
}

/**
 * Resolve the context window to display. The SDK reports a stale 200k window for the
 * 1M-context Claude models, so we trust the model's declared maximum (from models.ts)
 * whenever it exceeds the reported/base window — the bar reflects the true 1M limit
 * immediately rather than only once usage nears 200k. The window never shrinks below
 * what we've already shown or what this query reports.
 *
 * @param reportedWindow Window reported for this query (from the sidecar/SDK)
 * @param model The session's model id (used to look up the true maximum)
 * @param prevWindow The window already shown for this session
 */
function resolveContextWindow(
  reportedWindow: number,
  model: string | undefined,
  prevWindow: number,
): number {
  // Never shrink below what we've already shown or what this query reports.
  let window = Math.max(reportedWindow || 0, prevWindow || 0) || 200000;
  // Trust the model's known maximum (e.g. 1M) over a stale, smaller SDK-reported window.
  const modelMax = model ? getMaxContextTokens(model) : 0;
  if (modelMax > window) {
    window = modelMax;
  }
  return window;
}

/** Process final usage from a query and return updated session usage */
function processQueryUsage(prevUsage: SdkSessionUsage | undefined, queryUsage: SdkUsage, model?: string): SdkSessionUsage {
  const prev = prevUsage || createDefaultUsage(queryUsage.contextWindow);
  const reportedWindow = queryUsage.contextWindow || prev.contextWindow || 200000;
  // For context bar: use main-agent-only tokens if available (excludes subagent usage)
  // Falls back to total tokens for backward compatibility (no subagents or old sidecar)
  const contextInputTokens = queryUsage.mainAgentInputTokens ?? queryUsage.inputTokens;
  const contextOutputTokens = queryUsage.mainAgentOutputTokens ?? queryUsage.outputTokens;
  const contextCacheReadTokens = queryUsage.mainAgentCacheReadTokens ?? queryUsage.cacheReadTokens;
  const contextCacheCreationTokens = queryUsage.mainAgentCacheCreationTokens ?? queryUsage.cacheCreationTokens;
  // Claude usage reports cached tokens separately from input tokens.
  // Codex/OpenAI usage reports cached tokens as part of input_tokens.
  const totalContextInputTokens = queryUsage.inputTokensIncludeCache
    ? contextInputTokens
    : contextInputTokens + contextCacheReadTokens + contextCacheCreationTokens;
  const currentContextTokens = totalContextInputTokens + contextOutputTokens;
  const contextWindow = resolveContextWindow(reportedWindow, model, prev.contextWindow);
  const contextUsagePercent = Math.min(100, (currentContextTokens / contextWindow) * 100);

  // totalCostUsd / durationApiMs are running totals of the CLI process, not per-turn
  // values — sum only this turn's share. queryUsage keeps the raw values (see usageCost.ts).
  const { costDelta, apiDelta } = stepCumulativeUsage(replayCumulativeUsage(prev.queryUsage), queryUsage);

  return {
    totalInputTokens: prev.totalInputTokens + queryUsage.inputTokens,
    totalOutputTokens: prev.totalOutputTokens + queryUsage.outputTokens,
    totalCacheReadTokens: prev.totalCacheReadTokens + queryUsage.cacheReadTokens,
    totalCacheCreationTokens: prev.totalCacheCreationTokens + queryUsage.cacheCreationTokens,
    totalCostUsd: prev.totalCostUsd + costDelta,
    totalDurationMs: prev.totalDurationMs + queryUsage.durationMs,
    totalDurationApiMs: prev.totalDurationApiMs + Math.round(apiDelta),
    totalTurns: prev.totalTurns + queryUsage.numTurns,
    contextWindow,
    contextUsagePercent,
    queryUsage: [...prev.queryUsage, queryUsage],
    progressiveInputTokens: 0,
    progressiveOutputTokens: 0,
    progressiveCacheReadTokens: 0,
    progressiveCacheCreationTokens: 0,
  };
}

/** Process progressive usage and return updated session usage */
function processProgressiveUsage(prevUsage: SdkSessionUsage | undefined, progressiveUsage: SdkProgressiveUsage, model?: string): SdkSessionUsage {
  const prev = prevUsage || createDefaultUsage();
  // Progressive usage values from the SDK are cumulative for the current request, not deltas
  // So we use the latest values directly instead of accumulating
  const progressiveInputTokens = progressiveUsage.inputTokens;
  const progressiveOutputTokens = progressiveUsage.outputTokens;
  const progressiveCacheReadTokens = progressiveUsage.cacheReadTokens;
  const progressiveCacheCreationTokens = progressiveUsage.cacheCreationTokens;
  // Claude progressive usage reports cached tokens separately from input tokens.
  // Codex/OpenAI progressive usage reports cached tokens as part of input_tokens.
  const liveContextInputTokens = progressiveUsage.inputTokensIncludeCache
    ? progressiveInputTokens
    : progressiveInputTokens + progressiveCacheReadTokens + progressiveCacheCreationTokens;
  const liveCurrentTokens = liveContextInputTokens + progressiveOutputTokens;
  const contextWindow = resolveContextWindow(prev.contextWindow, model, prev.contextWindow);
  const contextUsagePercent = Math.min(100, (liveCurrentTokens / contextWindow) * 100);

  return {
    ...prev,
    contextWindow,
    contextUsagePercent,
    progressiveInputTokens,
    progressiveOutputTokens,
    progressiveCacheReadTokens,
    progressiveCacheCreationTokens,
  };
}

/** Clear progressive ("live") usage values once a query is no longer running.
 *  Preserves the contextUsagePercent already set by processQueryUsage() —
 *  that value is based on the last query's tokens which already represent
 *  the full conversation context (Claude includes all history in each API call).
 *  Recalculating from accumulated totals across all queries would overcount. */
function clearProgressiveUsage(prevUsage: SdkSessionUsage | undefined): SdkSessionUsage | undefined {
  if (!prevUsage) return prevUsage;

  return {
    ...prevUsage,
    progressiveInputTokens: 0,
    progressiveOutputTokens: 0,
    progressiveCacheReadTokens: 0,
    progressiveCacheCreationTokens: 0,
  };
}

/**
 * The `tool_start` message for `toolUseId`, scanning from the newest message. Tool-use ids are
 * unique, and the lookups (bash task_started / task_notification correlation) almost always
 * target a call made moments ago — so this exits within a few messages instead of walking a
 * multi-thousand-message transcript front to back.
 */
function findToolStartFromTail(messages: SdkMessage[], toolUseId: string): SdkMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === 'tool_start' && m.toolUseId === toolUseId) return m;
  }
  return undefined;
}

/** Task id from Claude Code's "Command did not complete within its 120s timeout and was moved to
 *  the background (ID: bd11ldr3u)" Bash result. */
function movedToBackgroundTaskId(output: string): string | undefined {
  return /moved to the background \(ID: ([\w-]+)\)/.exec(output)?.[1];
}

/**
 * A foreground Bash that hit its timeout keeps running as a background task. Its task_started was
 * skipped (no run_in_background), so start tracking it here: the agent typically ends its turn
 * "waiting for the completion notification", and an untracked command left the session reading
 * Done while it hung — e.g. a heredoc command whose path-less `rg` blocked on stdin forever.
 */
function withAutoBackgroundedTask(
  s: SdkSession,
  taskId: string,
  toolUseId: string,
  now: number
): LiveBackgroundTask[] {
  const live = s.liveBackgroundTasks ?? [];
  if (live.some(t => t.taskId === taskId)) return live;
  const toolMsg = findToolStartFromTail(s.messages, toolUseId);
  const cmd = toolMsg?.input?.command;
  const label = typeof cmd === 'string' && cmd.trim() ? cmd : 'Bash command';
  const kind: BackgroundTaskKind = matchesServerCommand(label) ? 'server' : 'command';
  return [...live, { taskId, toolUseId, kind, label, startedAt: toolMsg?.timestamp ?? now }];
}

/**
 * Apply `fn` to the session `id`, returning the SAME array when the session is missing or `fn`
 * returned it unchanged — so a no-op event (e.g. an untracked foreground-bash task_started)
 * doesn't produce a new store value (batched flushes skip notifying on an identical value).
 */
function patchSession(sessions: SdkSession[], id: string, fn: (s: SdkSession) => SdkSession): SdkSession[] {
  const index = sessions.findIndex(s => s.id === id);
  if (index < 0) return sessions;
  const next = fn(sessions[index]);
  if (next === sessions[index]) return sessions;
  const copy = sessions.slice();
  copy[index] = next;
  return copy;
}

function findOpenThinkingMessageIndex(
  messages: SdkMessage[],
  parentToolUseId: string | undefined,
  turnUuid: string | undefined
): number {
  if (turnUuid) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (
        msg.type === 'thinking' &&
        msg.thinkingDurationMs == null &&
        msg.parentToolUseId === parentToolUseId &&
        msg.turnUuid === turnUuid
      ) {
        return i;
      }
    }
  }

  if (!turnUuid) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (
        msg.type === 'thinking' &&
        msg.thinkingDurationMs == null &&
        msg.parentToolUseId === parentToolUseId &&
        !msg.turnUuid
      ) {
        return i;
      }
    }
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (
      msg.type === 'thinking' &&
      msg.thinkingDurationMs == null &&
      msg.parentToolUseId === parentToolUseId
    ) {
      return i;
    }
  }

  return -1;
}

// "Open" means no duration yet — a 0 ms duration (thinking immediately followed by
// text) is a finished block and must not be re-stamped with the time until turn end.
function closeOpenThinkingMessages(messages: SdkMessage[], closedAt: number): SdkMessage[] {
  let hasOpenThinking = false;
  for (const msg of messages) {
    if (msg.type === 'thinking' && msg.thinkingDurationMs == null) {
      hasOpenThinking = true;
      break;
    }
  }
  if (!hasOpenThinking) return messages;

  return messages.map((msg) => {
    if (msg.type !== 'thinking' || msg.thinkingDurationMs != null) return msg;
    return {
      ...msg,
      thinkingDurationMs: Math.max(0, closedAt - msg.timestamp),
    };
  });
}

// =============================================================================
// Store Implementation
// =============================================================================

function createSdkSessionsStore() {
  // Streaming sidecar events go through `queueUpdate` so a burst (parallel tool_starts,
  // subagent traffic, text chunks across many sessions) wakes subscribers once per frame.
  // `subscribe` / `update` / `set` flush the queue first, so every read — including `get()`
  // and the snapshot peeks below — sees all queued changes (see batchedWritable).
  const sessionsStore = batchedWritable<SdkSession[]>([]);
  const { subscribe, set, update, queue: queueUpdate } = sessionsStore;
  const listeners = new Map<string, UnlistenFn[]>();
  const liveSessions = new Set<string>();
  let sidecarStarted = false;

  // ---------------------------------------------------------------------------
  // Completion
  // ---------------------------------------------------------------------------

  /**
   * Deferred-completion grace timers, keyed by session id.
   *
   * When completion was deferred (sdk-done arrived while background subagents / blocking
   * tasks were live) and the live set then DRAINS, the turn is usually NOT over: a background
   * subagent or command finishing is exactly what makes the SDK re-invoke the main agent with
   * the result (task notification), and that continuation ends in its own `result` → sdk-done.
   * Finalizing right at the drain therefore produced a false stop — Done status, completion
   * sound, unread marker, and AI analysis fired seconds before the agent visibly resumed.
   *
   * So the drain only ARMS this grace timer. Any fresh agent activity (text, tool, thinking,
   * new subagent/task) cancels it — the continuation is underway and its own sdk-done will
   * finalize through the normal path. Only a fully silent grace window finalizes here, which
   * covers the case where the SDK never re-invokes so sessions can't hang at "querying".
   */
  const DEFERRED_COMPLETION_GRACE_MS = 120_000;
  const deferredFinalizeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Hard ceiling on a deferred completion, keyed by session id.
   *
   * The deferral above is escaped ONLY by a lifecycle event landing (subagent_stop /
   * task_notification). That makes a single lost or asymmetric event terminal: the SDK's
   * SubagentStart/SubagentStop hooks are not guaranteed to pair (real logs show stops with no
   * matching start, so the reverse happens too), and `tool_use_id`/`task_type` are optional on
   * the task messages. One dropped event parks the session at "querying" forever — no Done, no
   * completion sound, no AI analysis, and `hasBusySessionsInScope` keeps reading the
   * repo/worktree as busy so `after_sessions` queue items never dispatch.
   *
   * So a deferral also arms this watchdog. ANY inbound agent activity (text, tool call,
   * thinking, a new subagent/task) re-arms it — a background subagent that is genuinely working
   * streams its own tool events continuously, so real work keeps pushing it out. Total silence
   * for this long means the live sets are stale: finalize and drop them.
   */
  const DEFERRED_COMPLETION_MAX_IDLE_MS = 15 * 60_000;
  const deferralWatchdogTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearGraceTimer(id: string): void {
    const timer = deferredFinalizeTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      deferredFinalizeTimers.delete(id);
    }
  }

  /** Settle point: the turn is over (or superseded) — drop both the grace finalize and the
   *  stale-state watchdog. */
  function cancelDeferredFinalize(id: string): void {
    clearGraceTimer(id);
    const watchdog = deferralWatchdogTimers.get(id);
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      deferralWatchdogTimers.delete(id);
    }
  }

  /**
   * Fresh agent activity: supersede a pending grace finalize, and — while a completion is
   * deferred — push the stale-state watchdog back out. The watchdog timer's existence IS the
   * "currently deferred" flag, so this stays O(1) on the hot streaming path.
   */
  function noteAgentActivity(id: string): void {
    const wasDeferred = deferralWatchdogTimers.has(id);
    cancelDeferredFinalize(id);
    if (wasDeferred) armDeferralWatchdog(id);
  }

  function armDeferralWatchdog(id: string): void {
    const existing = deferralWatchdogTimers.get(id);
    if (existing !== undefined) clearTimeout(existing);
    deferralWatchdogTimers.set(id, setTimeout(() => {
      deferralWatchdogTimers.delete(id);
      let s: SdkSession | undefined;
      subscribe(ss => { s = ss.find(x => x.id === id); })();
      // Anything that settled the turn meanwhile cleared completionDeferred.
      if (!s || !s.completionDeferred || s.stopRequestedAt) return;
      // A running background command is silent, not lost: keep waiting (up to a ceiling).
      if (awaitingRunningCommands((s.liveSubagentIds ?? []).length, s.liveBackgroundTasks ?? [], Date.now())) {
        armDeferralWatchdog(id);
        return;
      }
      const stuckSubagents = (s.liveSubagentIds ?? []).length;
      const stuckTasks = (s.liveBackgroundTasks ?? []).filter(t => t.kind !== 'server').length;
      console.warn(
        `[sdkSessions] deferred completion idle for ${Math.round(DEFERRED_COMPLETION_MAX_IDLE_MS / 60_000)}min ` +
        `— background lifecycle events were lost (${stuckSubagents} subagent(s), ${stuckTasks} task(s) never settled); ` +
        `finalizing (session: ${id})`
      );
      finalizeCompletion(id, false);
      // Subagents killed by a usage limit look exactly like this: continue after the reset.
      const provider = s.provider ?? getProviderForModel(s.model);
      const cutOff = cutOffBySubagentLimit(
        stuckSubagents, providerExhaustion(provider, s.accountId), provider, newParkedTurnId(), Date.now()
      );
      if (cutOff) {
        console.info(`[sdkSessions] account at its usage limit — continuing after the reset (session: ${id})`);
        update(sessions =>
          sessions.map(x =>
            x.id === id && !parkedTurnsOf(x).some(t => t.interrupted)
              ? { ...x, parkedTurns: [...parkedTurnsOf(x), cutOff] }
              : x
          )
        );
        debouncedSave(id);
      }
    }, DEFERRED_COMPLETION_MAX_IDLE_MS));
  }

  function scheduleDeferredFinalize(id: string): void {
    // Only the grace timer is replaced — the watchdog stays armed as the backstop for the case
    // where this timer's re-check bails (fresh live work) and no further drain ever arrives.
    clearGraceTimer(id);
    deferredFinalizeTimers.set(id, setTimeout(() => {
      deferredFinalizeTimers.delete(id);
      // Re-check at fire time: anything that settled the turn meanwhile (real sdk-done,
      // stop, error, new prompt) cleared completionDeferred; new work re-filled the live sets.
      let s: SdkSession | undefined;
      subscribe(ss => { s = ss.find(x => x.id === id); })();
      if (
        !s ||
        !s.completionDeferred ||
        s.stopRequestedAt ||
        (s.liveSubagentIds ?? []).length > 0 ||
        (s.liveBackgroundTasks ?? []).some(t => t.kind !== 'server')
      ) {
        return;
      }
      console.log(`[sdkSessions] no main-agent re-invocation within grace window — running deferred completion (session: ${id})`);
      finalizeCompletion(id, false);
    }, DEFERRED_COMPLETION_GRACE_MS));
  }

  /**
   * Lost-sdk-done reconciler.
   *
   * A turn only settles when its sdk-done reaches the listener. In real use one session's
   * sdk-done listener lost its JS callback (Tauri logged "Couldn't find callback id" at every
   * turn end) while its other listeners kept working, so every turn of that session sat at
   * "Responding…" forever. The deferral watchdog above doesn't cover this: nothing was deferred.
   *
   * So a session that has been `querying` with no inbound event for RECONCILE_SILENCE_MS is
   * checked against the sidecar's own view (`list_live_sdk_sessions`). Two consecutive checks
   * that find no turn in flight finalize the turn, and the session's listeners are re-attached
   * so later turns don't need rescuing too.
   */
  const RECONCILE_INTERVAL_MS = 60_000;
  const RECONCILE_SILENCE_MS = 2 * 60_000;
  const RECONCILE_MISSES_TO_FINALIZE = 2;
  const lastInboundAt = new Map<string, number>();
  const reconcileMisses = new Map<string, number>();
  let reconcileRunning = false;

  async function reconcileStuckSessions(): Promise<void> {
    if (reconcileRunning || !sidecarStarted) return;
    const now = Date.now();
    const candidates = get({ subscribe }).filter(s =>
      s.status === 'querying' &&
      liveSessions.has(s.id) &&
      !s.completionDeferred &&
      !s.stopRequestedAt &&
      !s.overflowRecovery &&
      !s.pendingPlanApproval &&
      !s.askUserQuestion &&
      now - (lastInboundAt.get(s.id) ?? s.currentWorkStartedAt ?? s.lastActivityAt) > RECONCILE_SILENCE_MS
    );
    const candidateIds = new Set(candidates.map(s => s.id));
    for (const id of reconcileMisses.keys()) {
      if (!candidateIds.has(id)) reconcileMisses.delete(id);
    }
    if (candidates.length === 0) return;

    reconcileRunning = true;
    try {
      let liveIds: Set<string>;
      try {
        liveIds = new Set(await invoke<string[]>('list_live_sdk_sessions', { replay: false }));
      } catch (error) {
        console.warn('[sdkSessions] reconcile: could not list live sidecar sessions:', error);
        return;
      }
      for (const s of candidates) {
        // Activity may have landed while the listing was in flight.
        if (liveIds.has(s.id) || (lastInboundAt.get(s.id) ?? 0) > now) {
          reconcileMisses.delete(s.id);
          continue;
        }
        const misses = (reconcileMisses.get(s.id) ?? 0) + 1;
        if (misses < RECONCILE_MISSES_TO_FINALIZE) {
          reconcileMisses.set(s.id, misses);
          continue;
        }
        reconcileMisses.delete(s.id);
        console.warn(
          `[sdkSessions] reconcile: session is 'querying' but the sidecar has no turn in flight — ` +
          `sdk-done never arrived; finalizing and re-attaching listeners (session: ${s.id})`
        );
        finalizeCompletion(s.id, false);
        await reattachListeners(s.id);
      }
    } finally {
      reconcileRunning = false;
    }
  }

  async function reattachListeners(id: string): Promise<void> {
    listeners.get(id)?.forEach(unlisten => unlisten());
    listeners.delete(id);
    try {
      listeners.set(id, await setupEventListeners(id));
    } catch (error) {
      console.error(`[sdkSessions] reconcile: failed to re-attach listeners (session: ${id}):`, error);
    }
  }

  if (typeof window !== 'undefined') {
    setInterval(() => { void reconcileStuckSessions(); }, RECONCILE_INTERVAL_MS);
  }

  /**
   * Run the real end-of-turn completion: append the terminal marker, flip to idle,
   * mark unread, clear progressive usage, play the completion sound, and kick off AI
   * analysis of the (now complete) transcript.
   *
   * Called either directly from the sdk-done handler (no subagents in flight) or, when
   * completion was DEFERRED because background subagents were still running, from the
   * grace timer above once the live set drained AND no continuation activity followed.
   * Deferring matters because the SDK emits its `result` (→ sdk-done) as soon as the
   * main agent's turn ends — background subagents keep running past that point, and
   * finalizing early would mark the session Done, play the sound, and analyze a
   * half-finished transcript.
   */
  function finalizeCompletion(id: string, wasStoppedByUser: boolean): void {
    cancelDeferredFinalize(id);
    const currentSettings = get(settings);
    const now = Date.now();
    let sessionMessages: SdkMessage[] = [];
    let needsAiAnalysis = false;

    update(sessions =>
      sessions.map(s => {
        if (s.id !== id) return s;

        const workPeriod = calculateWorkPeriod(s);
        const closedThinkingMessages = closeOpenThinkingMessages(s.messages, now);
        const terminalType = wasStoppedByUser ? 'stopped' as const : 'done' as const;

        // Close out background work that never reported back. The turn is genuinely over here
        // (the deferral above already waited for every blocking task, and a user stop is a real
        // end), so a task_started with no task_completed means its task_notification was lost —
        // and task_completed is the ONLY authoritative terminal signal for an async subagent, so
        // that block would otherwise read "Running" forever. Synthesize a 'stopped' marker.
        // Matches the renderer's pairing (toolUseId first, else the latest earlier start with the
        // same taskId — a continued agent reuses its taskId, so an OLD round's completion must
        // not count as closing the new one), so it's idempotent: once closed, later turns never
        // re-close it, and a real completion landing afterwards still wins.
        const openStarts: SdkMessage[] = [];
        // Completions that arrived before any start (old SDKs sent task_started late) close the
        // next matching start instead.
        const earlyCompletions: SdkMessage[] = [];
        const startedKeys = new Set<string>();
        for (const m of closedThinkingMessages) {
          if (m.type === 'task_started') {
            if (m.toolUseId) startedKeys.add(m.toolUseId);
            if (m.taskId) startedKeys.add(m.taskId);
            const e = earlyCompletions.findIndex(c =>
              (!!c.toolUseId && c.toolUseId === m.toolUseId) || (!!c.taskId && c.taskId === m.taskId));
            if (e >= 0) earlyCompletions.splice(e, 1);
            else openStarts.push(m);
          } else if (m.type === 'task_completed') {
            let k = m.toolUseId ? openStarts.findIndex(s => s.toolUseId === m.toolUseId) : -1;
            if (k < 0 && m.taskId) k = openStarts.findLastIndex(s => s.taskId === m.taskId);
            if (k >= 0) openStarts.splice(k, 1);
            else if (!(m.toolUseId && startedKeys.has(m.toolUseId)) && !(m.taskId && startedKeys.has(m.taskId))) {
              earlyCompletions.push(m);
            }
          }
        }
        const syntheticCompletions: SdkMessage[] = openStarts
          .map(m => ({
            type: 'task_completed' as const,
            taskId: m.taskId,
            toolUseId: m.toolUseId,
            taskStatus: 'stopped',
            summary: '',
            timestamp: now,
          }));

        // Same for tool calls: the turn is over, so a tool_start with no tool_result had its
        // result event lost, and its card would spin "running" (timer counting) forever.
        const resultIds = new Set<string>();
        for (const m of closedThinkingMessages) {
          if (m.type === 'tool_result' && m.toolUseId) resultIds.add(m.toolUseId);
        }
        const syntheticToolResults: SdkMessage[] = closedThinkingMessages
          .filter(m => m.type === 'tool_start' && !!m.toolUseId && !resultIds.has(m.toolUseId))
          .map(m => ({
            type: 'tool_result' as const,
            tool: m.tool,
            toolUseId: m.toolUseId,
            output: '(No result received — the result event was lost.)',
            parentToolUseId: m.parentToolUseId,
            turnUuid: m.turnUuid,
            timestamp: now,
          }));

        // Long-lived servers legitimately outlive a turn; anything else still tracked in the live
        // set at a real completion is stale. Left in place it would silently re-defer every LATER
        // turn, since background tasks deliberately carry across turns.
        const liveTasks = s.liveBackgroundTasks ?? [];

        const updatedMessages = [
          ...closedThinkingMessages,
          ...syntheticCompletions,
          ...syntheticToolResults,
          { type: terminalType, timestamp: now },
        ];
        sessionMessages = updatedMessages;
        needsAiAnalysis = !wasStoppedByUser && isLlmEnabled() && (!s.aiMetadata?.outcome || s.aiMetadata?.needsInteraction === undefined);

        // On-screen (not just pane-assigned): while on settings/usage/etc. the pane
        // area is unmounted, so completions there must still mark the session unread.
        const isActiveSession = get(onScreenSessionIds).has(id);
        return {
          ...s,
          status: 'idle' as const,
          stopRequestedAt: undefined,
          // Clear semi-stop tracking: this turn is now truly finished.
          completionDeferred: false,
          liveSubagentIds: [],
          liveBackgroundTasks: liveTasks.filter(t => t.kind === 'server'),
          ...workPeriod,
          usage: clearProgressiveUsage(s.usage),
          messages: updatedMessages,
          unread: currentSettings.mark_sessions_unread && !isActiveSession ? true : s.unread,
        };
      })
    );
    debouncedSave(id);

    if (!wasStoppedByUser && currentSettings.audio.play_sound_on_completion) {
      playCompletionSound();
    }

    if (needsAiAnalysis && sessionMessages.length > 0) {
      // Analysis can resolve minutes later (rate-limited LLM calls retry after the
      // provider's suggested delay). If a newer turn started meanwhile, its sendPrompt
      // cleared the completion metadata expecting a fresh analysis — don't clobber it
      // with results for the old transcript.
      const analyzedUserTurns = sessionMessages.filter(m => m.type === 'user').length;
      analyzeSessionCompletion(sessionMessages)
        .then(aiMetadata => {
          if (Object.keys(aiMetadata).length > 0) {
            update(sessions =>
              sessions.map(s =>
                s.id === id && s.messages.filter(m => m.type === 'user').length === analyzedUserTurns
                  ? { ...s, aiMetadata: { ...s.aiMetadata, ...aiMetadata } }
                  : s
              )
            );
            debouncedSave(id);
          }
        })
        .catch(err => console.error('[sdkSessions] Failed to analyze session completion:', err));
    }
  }

  /**
   * Catch-all safety net behind the subagent-deferral logic: if any fresh agent activity arrives
   * AFTER a session was marked done, the "done" was wrong (the agent is still working) — so flip
   * the status back to "querying" and strip the premature trailing 'done' marker. The next real
   * sdk-done will re-finalize correctly.
   *
   * Only resurrects from a clean completion (trailing 'done' marker). A user-initiated stop
   * ('stopped' marker / stopRequestedAt) and errors are intentional terminal states and are left
   * alone. During a deferred completion the status is already 'querying', so this is a no-op there.
   *
   * Returns the (possibly reactivated) session; callers then append their new activity message.
   */
  function reactivateOnActivity(s: SdkSession, now: number): SdkSession {
    if (s.status !== 'idle' && s.status !== 'done') return s;
    if (s.stopRequestedAt) return s;
    const last = s.messages[s.messages.length - 1];
    if (last?.type !== 'done') return s;
    return {
      ...s,
      status: 'querying' as const,
      currentWorkStartedAt: s.currentWorkStartedAt || now,
      messages: s.messages.slice(0, -1),
    };
  }

  // ---------------------------------------------------------------------------
  // Event Listener Setup (Single implementation, used by all initialization paths)
  // ---------------------------------------------------------------------------

  async function setupEventListeners(id: string): Promise<UnlistenFn[]> {
    const unlisteners: UnlistenFn[] = [];
    // Every inbound event stamps the session's last-activity time for the lost-sdk-done
    // reconciler (shadows the imported `listen` for this function only).
    const listen = <T,>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> =>
      tauriListen<T>(event, (e) => {
        lastInboundAt.set(id, Date.now());
        return handler(e);
      });

    // Text events (payload includes parentToolUseId for task scoping, turnUuid for fork support)
    unlisteners.push(
      await listen<{ content: string; parentToolUseId?: string | null; turnUuid?: string | null }>(`sdk-text-${id}`, (e) => {
        const { content, parentToolUseId, turnUuid } = e.payload;
        // Fresh agent activity: the main agent resumed after the background work settled —
        // a pending grace finalize would be a false stop, so cancel it.
        noteAgentActivity(id);
        const now = Date.now();
        queueUpdate(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const base = reactivateOnActivity(s, now);
            return {
              ...base,
              startedAt: base.startedAt || now,
              currentWorkStartedAt: base.currentWorkStartedAt || now,
              messages: [...base.messages, { type: 'text' as const, content, parentToolUseId: parentToolUseId || undefined, turnUuid: turnUuid || undefined, timestamp: now }],
            };
          })
        );
        debouncedSave(id);
      })
    );

    // Tool start events
    unlisteners.push(
      await listen<{ tool: string; input: Record<string, unknown>; toolUseId: string; parentToolUseId?: string | null; turnUuid?: string | null }>(
        `sdk-tool-start-${id}`,
        (e) => {
          usageStats.trackToolCall(e.payload.tool);

          // Detect ExitPlanMode / AskUserQuestion tool calls directly from the
          // streaming path.  The sidecar also sends dedicated events for these via
          // canUseTool, but those events may not arrive reliably (stdout buffering
          // on Windows, SDK version differences in permission handling).  Detecting
          // them here from the tool_start is more robust because this event is
          // proven to work — it already renders the tool card in the UI.
          const toolName = e.payload.tool;
          const isPlanApprovalTool = toolName === 'ExitPlanMode';
          const isAskUserQuestion = toolName === 'AskUserQuestion';

          if (isPlanApprovalTool) {
            console.log(`[sdkSessions] Plan approval tool detected via tool_start: ${toolName} (session: ${id})`);
          }

          // Extract allowedPrompts and plan from ExitPlanMode input
          const exitPlanAllowedPrompts = isPlanApprovalTool
            ? ((e.payload.input as { allowedPrompts?: Array<{ tool: string; prompt: string }> })?.allowedPrompts || [])
            : undefined;
          const exitPlanContent = isPlanApprovalTool
            ? ((e.payload.input as { plan?: string })?.plan || undefined)
            : undefined;

          // Extract questions from AskUserQuestion input
          const askQuestions = isAskUserQuestion
            ? ((e.payload.input as { questions?: PlanningQuestion[] })?.questions || [])
            : undefined;

          // Fresh agent activity cancels a pending deferred-completion grace finalize.
          noteAgentActivity(id);
          // Track whether this event newly raises a question, so we alert once.
          let raisedQuestion = false;
          const now = Date.now();
          // Ordinary tool calls are batched. Plan-approval / question tools apply immediately:
          // they need the user's attention now, and `raisedQuestion` is read right after.
          const applyUpdate = isPlanApprovalTool || isAskUserQuestion ? update : queueUpdate;
          applyUpdate(sessions =>
            sessions.map(s => {
              if (s.id !== id) return s;
              const base = reactivateOnActivity(s, now);
              if (isAskUserQuestion && askQuestions && askQuestions.length > 0 && !s.askUserQuestion) {
                raisedQuestion = true;
              }
              return {
                ...base,
                startedAt: base.startedAt || now,
                currentWorkStartedAt: base.currentWorkStartedAt || now,
                messages: [
                  ...base.messages,
                  {
                    type: 'tool_start' as const,
                    tool: e.payload.tool,
                    toolUseId: e.payload.toolUseId,
                    input: e.payload.input,
                    parentToolUseId: e.payload.parentToolUseId || undefined,
                    turnUuid: e.payload.turnUuid || undefined,
                    timestamp: now,
                  },
                ],
                // Set pendingPlanApproval when ExitPlanMode is detected
                ...(isPlanApprovalTool ? {
                  pendingPlanApproval: {
                    allowedPrompts: exitPlanAllowedPrompts!,
                    plan: exitPlanContent,
                  },
                } : {}),
                // Set askUserQuestion when AskUserQuestion is detected
                ...(isAskUserQuestion && askQuestions && askQuestions.length > 0 ? {
                  askUserQuestion: {
                    questions: askQuestions,
                    answers: [] as PlanningAnswer[],
                    currentQuestionIndex: 0,
                  },
                } : {}),
              };
            })
          );
          if (raisedQuestion && get(settings).audio.play_sound_on_question) {
            playQuestionSound();
          }
          debouncedSave(id);
        }
      )
    );

    // Tool result events
    unlisteners.push(
      await listen<{ tool: string; output: string; toolUseId: string; parentToolUseId?: string | null; turnUuid?: string | null; images?: { mediaType: string; base64Data: string }[] | null }>(`sdk-tool-result-${id}`, (e) => {
        const toolName = e.payload.tool;
        const isPlanApprovalResult = toolName === 'ExitPlanMode';
        if (isPlanApprovalResult) {
          console.log(`[sdkSessions] Plan approval tool_result received: ${toolName} (session: ${id}, output: ${e.payload.output.slice(0, 100)})`);
        }
        const images: SdkImageContent[] | undefined = e.payload.images?.map(img => ({
          mediaType: img.mediaType as SdkImageContent['mediaType'],
          base64Data: img.base64Data,
        }));
        // Fresh agent activity cancels a pending deferred-completion grace finalize.
        noteAgentActivity(id);
        const now = Date.now();
        const movedTaskId = toolName === 'Bash' ? movedToBackgroundTaskId(e.payload.output) : undefined;
        queueUpdate(sessions =>
          sessions.map(s =>
            s.id !== id ? s : (() => {
              const base = reactivateOnActivity(s, now);
              return {
                ...base,
                liveBackgroundTasks: movedTaskId
                  ? withAutoBackgroundedTask(base, movedTaskId, e.payload.toolUseId, now)
                  : base.liveBackgroundTasks,
                messages: [
                  ...base.messages,
                  {
                    type: 'tool_result' as const,
                    tool: e.payload.tool,
                    toolUseId: e.payload.toolUseId,
                    output: e.payload.output,
                    parentToolUseId: e.payload.parentToolUseId || undefined,
                    turnUuid: e.payload.turnUuid || undefined,
                    images: images && images.length > 0 ? images : undefined,
                    timestamp: now,
                  },
                ],
              };
            })()
          )
        );
        debouncedSave(id);
      })
    );

    // Thinking start events
    unlisteners.push(
      await listen<{ content: string; timestamp: number; parentToolUseId?: string | null; turnUuid?: string | null }>(`sdk-thinking-start-${id}`, (e) => {
        // Fresh agent activity cancels a pending deferred-completion grace finalize.
        noteAgentActivity(id);
        const now = Date.now();
        queueUpdate(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const base = reactivateOnActivity(s, now);
            return {
              ...base,
              messages: [
                ...base.messages,
                { type: 'thinking' as const, content: e.payload.content, parentToolUseId: e.payload.parentToolUseId || undefined, turnUuid: e.payload.turnUuid || undefined, timestamp: e.payload.timestamp },
              ],
            };
          })
        );
      })
    );

    // Thinking end events
    unlisteners.push(
      await listen<{ durationMs: number; content: string; parentToolUseId?: string | null; turnUuid?: string | null }>(`sdk-thinking-end-${id}`, (e) => {
        const payloadParent = e.payload.parentToolUseId || undefined;
        const payloadTurnUuid = e.payload.turnUuid || undefined;
        queueUpdate(sessions =>
          patchSession(sessions, id, s => {
            const matchIndex = findOpenThinkingMessageIndex(s.messages, payloadParent, payloadTurnUuid);
            // Nothing to close: keep the session object so subscribers see no change.
            if (matchIndex < 0) return s;
            const messages = [...s.messages];
            messages[matchIndex] = {
              ...messages[matchIndex],
              thinkingDurationMs: e.payload.durationMs,
              content: e.payload.content,
              turnUuid: payloadTurnUuid || messages[matchIndex].turnUuid,
            };
            return { ...s, messages };
          })
        );
      })
    );

    // Done events
    unlisteners.push(
      await listen(`sdk-done-${id}`, async () => {
        // Logged per turn: a turn that ends without this line had its sdk-done lost
        // (see reconcileStuckSessions).
        console.log(`[sdkSessions] sdk-done received (session: ${id})`);
        // A real result supersedes any pending deferred-completion grace finalize:
        // whatever branch we take below is the authoritative settling of this turn.
        cancelDeferredFinalize(id);
        // Peek current session state to branch on overflow-recovery / stop / live subagents.
        let snapshot: SdkSession | undefined;
        subscribe(ss => { snapshot = ss.find(s => s.id === id); })();
        if (!snapshot) return;
        // A rejected turn can be followed by an iterator's done event. It is
        // waiting for a reset, not a successful task completion.
        if (parkedTurnsOf(snapshot).some(t => t.interrupted)) return;

        const wasStoppedByUser = !!snapshot.stopRequestedAt;
        const recovery = snapshot.overflowRecovery ?? null;

        // --- Context-overflow auto-recovery state machine ---
        // Mid-recovery: the intermediate /compact turn just finished. This isn't a real turn
        // completion — keep the session "in progress" and resend the prompt that overflowed.
        if (recovery?.phase === 'compacting' && !wasStoppedByUser) {
          update(sessions =>
            sessions.map(s => {
              if (s.id !== id) return s;
              const workPeriod = calculateWorkPeriod(s);
              return {
                ...s,
                status: 'querying' as const,
                ...workPeriod,
                usage: clearProgressiveUsage(s.usage),
                overflowRecovery: { ...recovery, phase: 'resending' as const },
              };
            })
          );
          debouncedSave(id);
          try {
            await storeApi.sendPrompt(id, recovery.pendingPrompt, recovery.pendingImages);
          } catch (err) {
            console.error('[sdkSessions] overflow auto-retry failed:', err);
            update(sessions =>
              sessions.map(s => (s.id === id ? { ...s, status: 'error' as const, contextOverflow: true, overflowRecovery: null } : s))
            );
            debouncedSave(id);
          }
          // The /compact turn isn't a real completion — skip sound and AI analysis.
          return;
        }
        if (recovery && wasStoppedByUser) {
          // User interrupted mid-recovery — abandon it, then fall through to normal completion.
          update(sessions => sessions.map(s => (s.id === id ? { ...s, overflowRecovery: null } : s)));
          debouncedSave(id);
        } else if (recovery?.phase === 'resending') {
          // The retried prompt completed successfully — recovery is done. Fall through to complete.
          update(sessions => sessions.map(s => (s.id === id ? { ...s, overflowRecovery: null } : s)));
          debouncedSave(id);
        }

        // --- Semi-stop detection ---
        // The SDK fires `result` (→ this event) as soon as the MAIN agent produces a turn with no
        // tool calls. Since Claude Code v2.1.198 subagents run in the BACKGROUND by default, so they
        // can still be working at this point. If any are live, this is a "semi-stop": stay busy and
        // DEFER real completion until the last subagent_stop, so we don't prematurely mark the
        // session Done / play the completion sound / run AI analysis on a partial transcript.
        //
        // Background AGENT tasks (kind 'agent') block too: they're the same subagents seen through
        // the in-stream task_started channel, which can register them before (or without) the
        // SubagentStart hook event arriving — without this, a turn that ends right after spawning
        // background subagents reads as Done and plays the completion sound while they still work.
        // Background bash COMMANDS (kind 'command') also defer completion — they're expected to
        // finish (builds, test runs…). Commands matching the server patterns (kind 'server') can
        // run indefinitely, so they never block; they only drive the "server running" indicator.
        const liveSubagents = snapshot.liveSubagentIds ?? [];
        const liveBlockingTasks = (snapshot.liveBackgroundTasks ?? []).filter(t => t.kind !== 'server');
        if (!wasStoppedByUser && (liveSubagents.length > 0 || liveBlockingTasks.length > 0)) {
          update(sessions =>
            sessions.map(s => {
              if (s.id !== id) return s;
              return {
                ...s,
                // Stay "querying": background subagents are still doing real work. Keep the work
                // timer running (don't call calculateWorkPeriod) so the wait counts toward duration;
                // the drain of the live set arms the grace timer, and either the continuation's
                // own sdk-done or a silent grace window runs finalizeCompletion.
                status: 'querying' as const,
                completionDeferred: true,
                usage: clearProgressiveUsage(s.usage),
              };
            })
          );
          debouncedSave(id);
          // Bound the deferral: a lost subagent_stop / task_notification must not park the
          // session at "querying" forever (see armDeferralWatchdog).
          armDeferralWatchdog(id);
          console.log(`[sdkSessions] sdk-done deferred: ${liveSubagents.length} subagent(s), ${liveBlockingTasks.length} background task(s) still running (session: ${id})`);
          return;
        }

        if (snapshot.pendingPlanApproval) {
          console.log(`[sdkSessions] sdk-done fired while pendingPlanApproval is set (session: ${id}, wasStoppedByUser: ${wasStoppedByUser})`);
        }
        if (snapshot.askUserQuestion) {
          console.log(`[sdkSessions] sdk-done fired while askUserQuestion is set (session: ${id}, wasStoppedByUser: ${wasStoppedByUser})`);
        }

        finalizeCompletion(id, wasStoppedByUser);
      })
    );

    // Error events
    unlisteners.push(
      await listen<string>(`sdk-error-${id}`, async (e) => {
        // An error settles the turn — drop any pending deferred-completion grace finalize.
        cancelDeferredFinalize(id);
        const currentSettings = get(settings);
        const now = Date.now();
        const payload = e.payload ?? '';
        const isContextOverflow = isContextOverflowError(payload);
        let startRecovery = false;
        update(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const workPeriod = calculateWorkPeriod(s);
            const closedThinkingMessages = closeOpenThinkingMessages(s.messages, now);

            // A user-requested stop takes precedence over everything. This error is the interrupt
            // landing (or a real error racing the stop) — settle the turn as a clean stop, never as an
            // error banner and NEVER auto-compacting. `stopRequestedAt` is set synchronously in
            // stopQuery() before the interrupt, so it's reliably visible here. (Mirrors sdk-done's stop
            // path; without this, stopping near the context limit could fire a spurious /compact.)
            if (s.stopRequestedAt) {
              return {
                ...s,
                status: 'idle' as const,
                stopRequestedAt: undefined,
                completionDeferred: false,
                liveSubagentIds: [],
                liveBackgroundTasks: [],
                ...workPeriod,
                usage: clearProgressiveUsage(s.usage),
                messages: [...closedThinkingMessages, { type: 'stopped' as const, timestamp: now }],
                overflowRecovery: null,
              };
            }

            // Auto-recover from context overflow — covers BOTH overflowing on the user's prompt and
            // running out of context mid-turn while Claude is working. Compact, then re-run the turn's
            // originating prompt. Gated to Claude sessions with auto-compaction on, one cycle per overflow.
            const canAutoRecover =
              isContextOverflow &&
              s.provider !== 'openai' &&
              s.autocompactEnabled !== false &&
              (s.overflowRecovery?.attempts ?? 0) < MAX_OVERFLOW_RECOVERY_ATTEMPTS;
            const lastUserIdx = canAutoRecover
              ? findLastIndex(closedThinkingMessages, m => m.type === 'user')
              : -1;
            if (canAutoRecover && lastUserIdx !== -1) {
              const failed = closedThinkingMessages[lastUserIdx];
              // If the prompt overflowed before any work happened (it's the trailing message), strip it so
              // the resend isn't a duplicate. If Claude was mid-turn (work follows it), keep the transcript.
              const overflowedOnSend = lastUserIdx === closedThinkingMessages.length - 1;
              const baseMessages = overflowedOnSend
                ? closedThinkingMessages.filter((_, i) => i !== lastUserIdx)
                : closedThinkingMessages;
              startRecovery = true;
              return {
                ...s,
                // Stay busy: the /compact query is queued immediately after this update.
                status: 'querying' as const,
                ...workPeriod,
                usage: clearProgressiveUsage(s.usage),
                messages: [
                  ...baseMessages,
                  { type: 'notification' as const, content: 'Context limit reached — auto-compacting and retrying…', timestamp: now },
                ],
                overflowRecovery: {
                  pendingPrompt: failed.content ?? '',
                  pendingImages: failed.images,
                  phase: 'compacting' as const,
                  attempts: (s.overflowRecovery?.attempts ?? 0) + 1,
                },
              };
            }

            return {
              ...s,
              status: 'error' as const,
              completionDeferred: false,
              liveSubagentIds: [],
              liveBackgroundTasks: [],
              ...workPeriod,
              usage: clearProgressiveUsage(s.usage),
              messages: [...closedThinkingMessages, { type: 'error' as const, content: payload, timestamp: now }],
              unread: currentSettings.mark_sessions_unread && !get(onScreenSessionIds).has(id) ? true : s.unread,
              contextOverflow: isContextOverflow ? true : s.contextOverflow,
              overflowRecovery: null,
            };
          })
        );
        debouncedSave(id);

        if (startRecovery) {
          try {
            await storeApi.sendPrompt(id, '/compact');
          } catch (err) {
            console.error('[sdkSessions] auto-compact after overflow failed:', err);
            update(sessions =>
              sessions.map(s =>
                s.id === id ? { ...s, status: 'error' as const, contextOverflow: true, overflowRecovery: null } : s
              )
            );
            debouncedSave(id);
          }
        }
      })
    );

    // Mid-run rate-limit rejection events (Smart Queue). The SDK signalled that the
    // provider's usage window is exhausted; instead of erroring, keep the session alive and
    // stash the in-flight turn in `parkedTurns` so it can be re-sent when the window resets.
    unlisteners.push(
      await listen<{ status: string; resetsAt: number | null; utilization: number | null }>(`sdk-rate-limit-${id}`, (e) => {
        if (e.payload.status !== 'rejected') return;
        const now = Date.now();
        update(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const provider = s.provider ?? getProviderForModel(s.model);
            if (s.rateLimitCancelled || s.stopRequestedAt) return s;
            // Claude can report both a structured event and an error result for
            // one rejection. Keep a single continuation, preserving its reset.
            const existing = parkedTurnsOf(s).find(t => t.interrupted);
            if (existing) return s;
            // The sidecar emits this only for a terminal failure, even when a
            // cached extra-usage snapshot still claims credit is available.
            const exhaustion = providerExhaustion(provider, s.accountId);
            // Prefer the explicit event reset time (normalized to ms); fall back to the store-derived one.
            const eventReset = normalizeEpochMs(e.payload.resetsAt);
            const resetsAt = eventReset ?? exhaustion.resetsAt;
            // Recover the turn that was rejected: the stashed in-flight prompt, else the last user message.
            const lastUserMsg = [...s.messages].reverse().find(m => m.type === 'user');
            const lastUserIndex = findLastIndex(s.messages, m => m.type === 'user');
            const madeProgress = s.messages.slice(lastUserIndex + 1).some(m =>
              m.type === 'tool_start' || m.type === 'tool_result' || m.type === 'text'
            );
            const progressedSinceRetry = s.rateLimitRetryMessageOffset != null &&
              s.messages.slice(s.rateLimitRetryMessageOffset).some(m =>
                m.type === 'tool_start' || m.type === 'tool_result' || m.type === 'text'
              );
            const workPeriod = calculateWorkPeriod(s);
            const closedThinkingMessages = closeOpenThinkingMessages(s.messages, now);
            return {
              ...s,
              // The query is done (rejected) — settle to idle, DO NOT flag as error.
              status: 'idle' as const,
              completionDeferred: false,
              liveSubagentIds: [],
              liveBackgroundTasks: [],
              ...workPeriod,
              usage: clearProgressiveUsage(s.usage),
              messages: closedThinkingMessages,
              // Appended, never overwriting: the user may already have parked a
              // scheduled turn on this session while it was running.
              parkedTurns: [
                ...parkedTurnsOf(s),
                {
                  id: newParkedTurnId(),
                  reason: 'rate_limit' as const,
                  provider,
                  window: exhaustion.window,
                  resetsAt: resetsAt ?? undefined,
                  interrupted: true,
                  continuation: s.inFlightPrompt !== '/compact' &&
                    (madeProgress || s.inFlightPrompt === USAGE_LIMIT_CONTINUATION),
                  retryAttempts: progressedSinceRetry ? 0 : s.rateLimitRetryAttempts ?? 0,
                  prompt: s.inFlightPrompt ?? lastUserMsg?.content ?? '',
                  images: s.inFlightImages ?? undefined,
                  queuedAt: now,
                },
              ],
              inFlightPrompt: null,
              inFlightImages: null,
            };
          })
        );
        debouncedSave(id);
      })
    );

    // Usage events
    unlisteners.push(
      await listen<SdkUsage>(`sdk-usage-${id}`, (e) => {
        const queryUsage = e.payload;
        // The payload's totalCostUsd is the CLI's running total, so global stats get
        // only this turn's share, read off the session's corrected total inside the
        // update (queued updaters run once, in event order, so back-to-back results
        // diff correctly).
        queueUpdate(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const usage = processQueryUsage(s.usage, queryUsage, s.model);
            usageStats.trackTokenUsage(
              queryUsage.inputTokens,
              queryUsage.outputTokens,
              queryUsage.cacheReadTokens,
              queryUsage.cacheCreationTokens,
              Math.max(0, usage.totalCostUsd - (s.usage?.totalCostUsd ?? 0))
            );
            return { ...s, usage };
          })
        );
      })
    );

    // Progressive usage events
    unlisteners.push(
      await listen<SdkProgressiveUsage>(`sdk-progressive-usage-${id}`, (e) => {
        queueUpdate(sessions =>
          sessions.map(s => s.id === id ? { ...s, usage: processProgressiveUsage(s.usage, e.payload, s.model) } : s)
        );
      })
    );

    // Output-token growth for the header throughput meter. A no-op updater just to read the
    // session's provider without flushing the queue on this hot path.
    unlisteners.push(
      await listen<number>(`sdk-output-tokens-${id}`, (e) => {
        const tokens = e.payload;
        queueUpdate(sessions => {
          const provider = sessions.find(s => s.id === id)?.provider ?? 'claude';
          recordOutputTokens(id, provider, tokens);
          return sessions;
        });
      })
    );

    // Subagent start events — track the agent as live so a subsequent sdk-done defers completion.
    unlisteners.push(
      await listen<{ agentId: string; agentType: string }>(`sdk-subagent-start-${id}`, (e) => {
        // New live work supersedes a pending deferred-completion grace finalize.
        noteAgentActivity(id);
        queueUpdate(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const base = reactivateOnActivity(s, Date.now());
            const live = base.liveSubagentIds ?? [];
            return {
              ...base,
              liveSubagentIds: live.includes(e.payload.agentId) ? live : [...live, e.payload.agentId],
              messages: [
                ...base.messages,
                { type: 'subagent_start' as const, agentId: e.payload.agentId, agentType: e.payload.agentType, timestamp: Date.now() },
              ],
            };
          })
        );
        debouncedSave(id);
      })
    );

    // Subagent stop events — drop the agent from the live set. If completion was deferred waiting
    // on subagents and this was the last one, DON'T finalize yet: the SDK is usually about to
    // re-invoke the main agent with the subagent's result. Arm the grace timer instead — fresh
    // activity cancels it, a silent window finalizes (see scheduleDeferredFinalize).
    unlisteners.push(
      await listen<{ agentId: string; transcriptPath: string }>(`sdk-subagent-stop-${id}`, (e) => {
        // Partial progress through the live set is still progress — push the stale-state
        // watchdog out (the grace timer is re-armed below only on a full drain).
        noteAgentActivity(id);
        let shouldScheduleFinalize = false;
        update(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            const live = (s.liveSubagentIds ?? []).filter(aid => aid !== e.payload.agentId);
            if (
              s.completionDeferred &&
              live.length === 0 &&
              !(s.liveBackgroundTasks ?? []).some(t => t.kind !== 'server') &&
              !s.stopRequestedAt
            ) {
              shouldScheduleFinalize = true;
            }
            return {
              ...s,
              liveSubagentIds: live,
              messages: [
                ...s.messages,
                { type: 'subagent_stop' as const, agentId: e.payload.agentId, transcriptPath: e.payload.transcriptPath, timestamp: Date.now() },
              ],
            };
          })
        );
        debouncedSave(id);
        if (shouldScheduleFinalize) {
          console.log(`[sdkSessions] last subagent stopped — arming deferred-completion grace timer (session: ${id})`);
          scheduleDeferredFinalize(id);
        }
      })
    );

    // Subagent model events — the subagent's actual model, reported once per Task toolUseId
    // from the subagent's first assistant message. Drives the model badge on task blocks.
    unlisteners.push(
      await listen<{ toolUseId: string; model: string }>(`sdk-subagent-model-${id}`, (e) => {
        queueUpdate(sessions =>
          sessions.map(s => s.id === id
            ? { ...s, subagentModels: { ...(s.subagentModels ?? {}), [e.payload.toolUseId]: e.payload.model } }
            : s)
        );
        debouncedSave(id);
      })
    );

    // Task started events (from SDK task_started system messages)
    unlisteners.push(
      await listen<{ taskId: string; toolUseId?: string; description: string; taskType?: string }>(`sdk-task-started-${id}`, (e) => {
        // New live work supersedes a pending deferred-completion grace finalize.
        noteAgentActivity(id);
        queueUpdate(sessions => {
          const next = patchSession(sessions, id, s => {
            const base = reactivateOnActivity(s, Date.now());
            const live = base.liveBackgroundTasks ?? [];
            if (live.some(t => t.taskId === e.payload.taskId)) return base;

            const isBash = e.payload.taskType === 'local_bash';
            // The SDK emits task_started for FOREGROUND bash too (real logs: ~1900 foreground
            // events, zero backgrounded). Only track bash explicitly launched with
            // run_in_background — a blocking foreground run is already covered by the tool
            // spinner. The tool_use block (correlated via toolUseId) is the source of truth for
            // both the flag and the command; the task description can be just a human label.
            let label = e.payload.description;
            if (isBash) {
              const toolMsg = e.payload.toolUseId
                ? findToolStartFromTail(base.messages, e.payload.toolUseId)
                : undefined;
              if (toolMsg?.input?.run_in_background !== true) return base;
              const cmd = toolMsg.input?.command;
              if (typeof cmd === 'string' && cmd.trim()) label = cmd;
            }
            const kind: BackgroundTaskKind = !isBash
              ? 'agent'
              : matchesServerCommand(`${label} ${e.payload.description}`) ? 'server' : 'command';

            return {
              ...base,
              liveBackgroundTasks: [
                ...live,
                { taskId: e.payload.taskId, toolUseId: e.payload.toolUseId, kind, label, startedAt: Date.now() },
              ],
              // local_bash tasks already render as their Bash tool_use block — track only,
              // don't append a duplicate transcript message.
              messages: isBash
                ? base.messages
                : [
                    ...base.messages,
                    {
                      type: 'task_started' as const,
                      taskId: e.payload.taskId,
                      toolUseId: e.payload.toolUseId,
                      description: e.payload.description,
                      taskType: e.payload.taskType,
                      timestamp: Date.now(),
                    },
                  ],
            };
          });
          // Most task_starteds are untracked foreground bash (no change) — only a real change
          // is worth re-serializing the session for. debouncedSave only marks dirty + arms a
          // timer, so calling it from inside the (deferred) updater is safe.
          if (next !== sessions) debouncedSave(id);
          return next;
        });
      })
    );

    // Task completed events (from SDK task_notification system messages). If completion was
    // deferred and this was the last piece of blocking background work, arm the grace timer —
    // a finished background task normally re-invokes the main agent to process its result,
    // so finalizing at the drain would be a false stop (see scheduleDeferredFinalize).
    unlisteners.push(
      await listen<{ taskId: string; toolUseId?: string; status: string; summary: string; taskType?: string; usage?: { total_tokens: number; tool_uses: number; duration_ms: number } }>(`sdk-task-completed-${id}`, (e) => {
        // Partial progress through the live set is still progress — push the stale-state
        // watchdog out (the grace timer is re-armed below only on a full drain).
        noteAgentActivity(id);
        // Decide from a (flushed) snapshot first: most notifications are untracked foreground
        // bash, which changes nothing — skip the store write + save entirely for those.
        let snapshot: SdkSession | undefined;
        subscribe(ss => { snapshot = ss.find(s => s.id === id); })();
        if (!snapshot) return;
        const settled = (snapshot.liveBackgroundTasks ?? []).find(t => t.taskId === e.payload.taskId);
        const remaining = (snapshot.liveBackgroundTasks ?? []).filter(t => t.taskId !== e.payload.taskId);
        const shouldScheduleFinalize =
          !!snapshot.completionDeferred &&
          !snapshot.stopRequestedAt &&
          (snapshot.liveSubagentIds ?? []).length === 0 &&
          !remaining.some(t => t.kind !== 'server');
        // Real task_notifications arrive with taskType undefined — determine bash-ness from
        // the tracked task, else by correlating the tool_use (untracked foreground bash also
        // emits notifications; those must not become transcript messages).
        const isBash = settled
          ? settled.kind !== 'agent'
          : e.payload.taskType === 'local_bash' ||
            (!!e.payload.toolUseId &&
              findToolStartFromTail(snapshot.messages, e.payload.toolUseId)?.tool === 'Bash');
        if (settled || !isBash) {
          update(sessions =>
            sessions.map(s => {
              if (s.id !== id) return s;
              return {
                ...s,
                liveBackgroundTasks: (s.liveBackgroundTasks ?? []).filter(t => t.taskId !== e.payload.taskId),
                messages: isBash
                  ? s.messages
                  : [
                      ...s.messages,
                      {
                        type: 'task_completed' as const,
                        taskId: e.payload.taskId,
                        toolUseId: e.payload.toolUseId,
                        taskStatus: e.payload.status,
                        summary: e.payload.summary,
                        taskUsage: e.payload.usage,
                        timestamp: Date.now(),
                      },
                    ],
              };
            })
          );
          debouncedSave(id);
        }
        if (shouldScheduleFinalize) {
          console.log(`[sdkSessions] last blocking background task settled — arming deferred-completion grace timer (session: ${id})`);
          scheduleDeferredFinalize(id);
        }
      })
    );

    // AskUserQuestion events - interactive questions from Claude
    unlisteners.push(
      await listen<PlanningQuestion[]>(`sdk-ask-user-questions-${id}`, (e) => {
        let raisedQuestion = false;
        update(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            if (!s.askUserQuestion && e.payload.length > 0) {
              raisedQuestion = true;
            }
            return {
              ...s,
              askUserQuestion: {
                questions: e.payload,
                answers: [],
                currentQuestionIndex: 0,
              },
            };
          })
        );
        if (raisedQuestion && get(settings).audio.play_sound_on_question) {
          playQuestionSound();
        }
        // Persist the question so it survives a restart (see AskUserQuestionState.stale).
        debouncedSave(id);
      })
    );

    // Plan approval request - ExitPlanMode intercepted, waiting for user decision
    unlisteners.push(
      await listen<{ allowedPrompts: Array<{ tool: string; prompt: string }>; plan?: string | null }>(
        `sdk-plan-approval-request-${id}`, (e) => {
          console.log(`[sdkSessions] Plan approval request received (session: ${id}, allowedPrompts: ${e.payload.allowedPrompts.length}, hasPlan: ${!!e.payload.plan})`);
          update(sessions => sessions.map(s => {
            if (s.id !== id) return s;
            // Pause the timer while waiting for plan approval - avoids 24h+ display if user waits overnight
            const workPeriod = calculateWorkPeriod(s);
            return {
              ...s,
              ...workPeriod,
              pendingPlanApproval: {
                allowedPrompts: e.payload.allowedPrompts,
                plan: e.payload.plan || undefined,
              },
            };
          }));
        }
      )
    );

    // Codex approval request - app-server wants approval for a command/file change
    // (Codex "Auto" permission mode). Waiting for the user's decision.
    unlisteners.push(
      await listen<{ requestId: number; kind: 'exec' | 'patch'; command?: string | null; cwd?: string | null; reason?: string | null; grantRoot?: string | null }>(
        `sdk-codex-approval-request-${id}`, (e) => {
          console.log(`[sdkSessions] Codex approval request received (session: ${id}, req: ${e.payload.requestId}, kind: ${e.payload.kind})`);
          update(sessions => sessions.map(s => {
            if (s.id !== id) return s;
            // Pause the timer while waiting for approval, mirroring plan approval.
            const workPeriod = calculateWorkPeriod(s);
            return {
              ...s,
              ...workPeriod,
              pendingCodexApproval: {
                requestId: e.payload.requestId,
                kind: e.payload.kind,
                command: e.payload.command || undefined,
                cwd: e.payload.cwd || undefined,
                reason: e.payload.reason || undefined,
                grantRoot: e.payload.grantRoot || undefined,
              },
            };
          }));
          if (get(settings).audio.play_sound_on_question) {
            playQuestionSound();
          }
        }
      )
    );

    // SDK session ID events - capture for proper resume after app restart
    unlisteners.push(
      await listen<string>(`sdk-session-id-${id}`, (e) => {
        console.log(`[sdkSessions] Captured SDK session ID for ${id}: ${e.payload}`);
        update(sessions =>
          sessions.map(s => s.id === id ? { ...s, sdkSessionId: e.payload } : s)
        );
        debouncedSave(id);
      })
    );

    // Parallel session notification - another session was started in the same CWD
    // Deduplicate within the whole chat session: if already present anywhere, refresh timestamp.
    unlisteners.push(
      await listen<string>(`sdk-parallel-notification-${id}`, (e) => {
        console.log(`[sdkSessions] Parallel session notification for ${id}: ${e.payload}`);
        update(sessions =>
          sessions.map(s => {
            if (s.id !== id) return s;
            let existingIndex = -1;
            for (let i = s.messages.length - 1; i >= 0; i--) {
              const m = s.messages[i];
              if (m.type === 'notification' && m.content === e.payload) {
                existingIndex = i;
                break;
              }
            }
            if (existingIndex !== -1) {
              // Already shown in this chat - just update timestamp.
              const updatedMessages = [...s.messages];
              const existingMsg = updatedMessages[existingIndex];
              updatedMessages[existingIndex] = { ...existingMsg, timestamp: Date.now() };
              return { ...s, messages: updatedMessages };
            }
            return {
              ...s,
              messages: [...s.messages, {
                type: 'notification' as const,
                content: e.payload,
                timestamp: Date.now(),
              }],
            };
          })
        );
        debouncedSave(id);
      })
    );

    console.log(`[sdkSessions] ${unlisteners.length} event listeners attached (session: ${id})`);
    return unlisteners;
  }

  // ---------------------------------------------------------------------------
  // Backend Session Registration
  // ---------------------------------------------------------------------------

  async function registerSessionWithBackend(
    id: string,
    cwd: string,
    model: string,
    effortLevel: EffortLevel,
    systemPrompt?: string | null,
    historyMessages?: HistoryMessage[] | null,
    sdkSessionId?: string | null, // SDK session ID for proper resume (preferred over historyMessages)
    provider?: string,
    forkFromSdkSessionId?: string | null, // SDK session ID to fork from
    forkAtMessageUuid?: string | null, // Message UUID to fork at (resumeSessionAt)
    autocompactEnabled?: boolean | null
  ): Promise<void> {
    const currentSettings = get(settings);
    const resolvedModel = resolveModelForApi(model, currentSettings.enabled_models);
    const resolvedProvider = normalizeSdkProvider(provider, resolvedModel);

    // Determine which MCP servers to use
    // Use mcp_servers from repo config or all enabled global servers
    let mcpServers: McpServerConfig[] | null = null;
    console.log('[MCP Debug] Total MCP servers in settings:', currentSettings.mcp?.servers?.length ?? 0);
    if (currentSettings.mcp?.servers?.length > 0) {
      const repo = get(repos).list.find((r) => r.path === cwd);
      console.log('[MCP Debug] Session cwd:', cwd);
      console.log('[MCP Debug] Found repo:', repo?.name, 'with mcp_servers:', repo?.mcp_servers);
      let servers: McpServerConfig[];

      if (repo?.mcp_servers?.length) {
        // Use repo-specific servers
        servers = currentSettings.mcp.servers.filter(
          (s) => s.enabled && repo.mcp_servers!.includes(s.id)
        );
        console.log('[MCP Debug] Using repo-specific servers:', servers.length);
      } else {
        // Use all enabled global servers
        servers = currentSettings.mcp.servers.filter((s) => s.enabled);
        console.log('[MCP Debug] Using all enabled global servers:', servers.length);
      }
      console.log('[MCP Debug] Servers to register:', servers.map(s => ({ id: s.id, name: s.name, enabled: s.enabled, type: s.server_type })));

      // Inject auth headers for HTTP/SSE servers that have authentication configured
      mcpServers = await Promise.all(
        servers.map(async (server) => {
          // Skip stdio servers (they don't use headers)
          if (server.server_type === 'stdio') {
            return server;
          }

          // Skip servers without auth
          if (!server.auth_type || server.auth_type === 'none') {
            return server;
          }

          // Get auth header from secure storage
          try {
            const authHeader = await invoke<string | null>('get_mcp_auth_header', {
              serverId: server.id,
            });

            if (authHeader) {
              // Inject Authorization header
              return {
                ...server,
                headers: {
                  ...server.headers,
                  Authorization: authHeader,
                },
              };
            }
          } catch (e) {
            console.warn(`Failed to get auth header for MCP server ${server.name}:`, e);
          }

          return server;
        })
      );
    }

    console.log('[MCP Debug] Final mcpServers to send:', mcpServers?.length ?? 0, mcpServers);

    // Pin gh to the repo's configured GitHub account (backend resolves the token).
    const sessionRepoId = resolveRepoId(cwd);
    const repoForSession = findRepoById(get(repos).list, sessionRepoId);
    const ghUser = repoForSession?.gh_user ?? null;

    // Pin the session to an agent account (the backend injects the profile env var).
    // Prefer an id already set on the session (explicit setup/fork choice); otherwise
    // derive from the repo whitelist/preference. Store it before invoking so restores,
    // rate-limit re-sends and forks stay pinned to the same account. Only a brand-new
    // conversation may be auto-routed by usage pace — a resumed one must stay on the
    // login that owns it (undefined there = the machine default). A reserved `default-*`
    // id on the session is an explicit machine-default pick: honored, then stored as
    // undefined like every other machine-default session.
    const existingAccountId = get({ subscribe }).find((s) => s.id === id)?.accountId;
    const isNewConversation = !sdkSessionId && !historyMessages?.length && !forkFromSdkSessionId;
    const accountProvider = resolvedProvider === 'openai' ? 'OpenAI' : 'Claude';
    const candidateAccountId =
      existingAccountId ??
      (isNewConversation
        ? autoAccountIdForRepo(currentSettings.accounts, repoForSession, accountProvider)
        : defaultAccountIdForRepo(currentSettings.accounts, repoForSession, accountProvider));
    const resolvedAccountId = isDefaultAccountId(candidateAccountId) ? undefined : candidateAccountId;
    if (resolvedAccountId !== existingAccountId) {
      update((all) => all.map((s) => (s.id === id ? { ...s, accountId: resolvedAccountId } : s)));
    }
    if (isNewConversation) noteAccountLaunch(resolvedAccountId, resolvedProvider);

    // Prefer SDK session ID for proper resume, fall back to history messages
    // The SDK session ID allows proper conversation continuation without re-sending all history
    const usesSdkSessionId = sdkSessionId && sdkSessionId.length > 0;
    if (usesSdkSessionId) {
      console.log(`[sdkSessions] Using SDK session ID for resume: ${sdkSessionId}`);
    } else if (historyMessages && historyMessages.length > 0) {
      console.log(`[sdkSessions] Using legacy history messages: ${historyMessages.length} messages`);
    }

    const backendAccountId = await invoke<string | null>('create_sdk_session', {
      id,
      cwd,
      model: resolvedModel,
      codexMode: resolvedProvider === 'openai' ? 'AppServer' : null,
      systemPrompt: systemPrompt ?? null,
      // Only send history messages if we don't have an SDK session ID (legacy fallback)
      messages: !usesSdkSessionId && historyMessages && historyMessages.length > 0 ? historyMessages : null,
      sdkSessionId: usesSdkSessionId ? sdkSessionId : null,
      mcpServers: mcpServers && mcpServers.length > 0 ? mcpServers : null,
      provider: resolvedProvider,
      forkFromSdkSessionId: forkFromSdkSessionId ?? null,
      forkAtMessageUuid: forkAtMessageUuid ?? null,
      // Translate boolean to pct at the IPC boundary.
      //   false -> 0    : sidecar sets DISABLE_AUTO_COMPACT=1 (PCT_OVERRIDE cannot disable — clamped).
      //   true  -> null : no override; let Claude's built-in default (~83.5%) apply. That IS the optimal —
      //                   it's derived from a hardcoded 33K-token buffer, and the override is clamped so we
      //                   can't go higher. Any lower value just wastes context without preventing single-turn
      //                   tool-result overflows (those require the full 33K buffer regardless).
      autocompactPct:
        resolvedProvider === 'claude' && autocompactEnabled === false ? 0 : null,
      ghUser,
      accountId: resolvedAccountId ?? null,
    });

    // The backend can recover the owning CODEX_HOME for legacy sessions whose
    // accountId was lost by older persistence schemas. Store the repaired id so
    // subsequent autosaves, archives, and revives remain pinned correctly.
    const canonicalBackendAccountId = backendAccountId ?? undefined;
    if (canonicalBackendAccountId !== resolvedAccountId) {
      update((all) => all.map((s) => (
        s.id === id ? { ...s, accountId: canonicalBackendAccountId } : s
      )));
      console.log(
        `[sdkSessions] Recovered account for resumed Codex thread: ${backendAccountId ?? 'default'}`
      );
      debouncedSave(id);
    }

    if (effortLevel && modelSupportsEffort(model)) {
      // Clamp to a value the target provider actually supports (OpenAI/Codex caps at 'high')
      const clamped = clampEffortForModel(effortLevel, resolvedModel);
      await invoke('update_sdk_effort', { id, effortLevel: clamped });
    }

    liveSessions.add(id);
  }

  async function syncSessionBranchMetadata(id: string, cwd: string): Promise<void> {
    if (!cwd || cwd === '.') {
      update(allSessions =>
        allSessions.map(s => (s.id === id ? { ...s, currentBranch: null } : s))
      );
      return;
    }

    let currentBranch: string | null = null;
    try {
      currentBranch = await invoke<string>('get_git_branch', { repoPath: cwd });
    } catch {
      currentBranch = null;
    }

    let changedFileCount: number | undefined;
    try {
      changedFileCount = await invoke<number>('get_git_changed_count', { repoPath: cwd });
    } catch {
      changedFileCount = undefined;
    }

    update(allSessions =>
      allSessions.map(s => {
        if (s.id !== id) return s;
        return {
          ...s,
          currentBranch,
          changedFileCount,
          // Don't lock in createdBranch during the setup phase — the user hasn't
          // committed to a cwd yet and may switch worktree modes several times.
          // Once the session transitions past 'setup' (in startSetupSession), the
          // first call here will set createdBranch from the actual committed cwd.
          ...(s.status !== 'setup' ? { createdBranch: s.createdBranch ?? currentBranch } : {}),
        };
      })
    );
  }

  // ---------------------------------------------------------------------------
  // Store Methods
  // ---------------------------------------------------------------------------

  const storeApi = {
    subscribe,
    set,

    async ensureSidecarStarted(): Promise<void> {
      if (sidecarStarted) return;
      await invoke('start_sidecar');
      sidecarStarted = true;
    },

    async createSession(cwd: string, model: string, effortLevel: EffortLevel = 'low', systemPrompt?: string, provider?: SdkProvider): Promise<string> {
      await this.ensureSidecarStarted();

      const id = crypto.randomUUID();
      const autoModelRequested = isAutoModel(model);
      const resolvedProvider = normalizeSdkProvider(provider, model);

      const effectiveEffort = modelSupportsEffort(model) ? normalizeEffortLevel(effortLevel) : null;

      const initialSettings = get(settings);
      const autocompactEnabled = resolvedProvider === 'claude' ? initialSettings.default_autocompact_enabled : undefined;

      // Assign a voice callsign deterministically from the curated pool (no LLM),
      // avoiding collisions with nicknames already in use across sessions.
      let existingNicknames: string[] = [];
      subscribe(sessions => {
        existingNicknames = sessions
          .map(s => s.aiMetadata?.nickname)
          .filter((n): n is string => !!n);
      })();
      const nickname = pickNickname(existingNicknames);

      const session: SdkSession = {
        id,
        cwd,
        repoId: resolveRepoId(cwd),
        model,
        provider: resolvedProvider,
        autoModelRequested,
        effortLevel: effectiveEffort,
        messages: [],
        status: 'idle',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        accumulatedDurationMs: 0,
        autocompactEnabled,
        aiMetadata: { nickname },
      };

      update(sessions => [...sessions, session]);

      // For Codex sessions in the same CWD, queue pending notifications
      // (Claude sessions are handled by the sidecar via PreToolUse hook + parallel_session_notification event)
      const currentSettings = get(settings);
      if (currentSettings.notify_parallel_agents && resolvedProvider === 'openai') {
        let currentSessions: SdkSession[] = [];
        subscribe(s => { currentSessions = s; })();

        const parallelCodexSessions = currentSessions.filter(
          s => s.id !== id
            && s.cwd === cwd
            && s.provider === 'openai'
            && !['done', 'error', 'setup'].includes(s.status)
        );

        if (parallelCodexSessions.length > 0) {
          const notificationText =
            '<system-message>\n' +
            'Another AI agent session was just started in this same repository. ' +
            'Multiple agents are now working here simultaneously. ' +
            'Re-check the current state of any files before modifying them to avoid conflicts.\n' +
            '</system-message>';

          const notificationContent = 'Another agent session was started in this repository. Multiple agents are now working here simultaneously.';

          update(sessions =>
            sessions.map(s => {
              if (parallelCodexSessions.some(p => p.id === s.id)) {
                // Deduplicate within the whole chat session.
                let existingIndex = -1;
                for (let i = s.messages.length - 1; i >= 0; i--) {
                  const m = s.messages[i];
                  if (m.type === 'notification' && m.content === notificationContent) {
                    existingIndex = i;
                    break;
                  }
                }
                let messages: typeof s.messages;
                if (existingIndex !== -1) {
                  messages = [...s.messages];
                  const existingMsg = messages[existingIndex];
                  messages[existingIndex] = { ...existingMsg, timestamp: Date.now() };
                } else {
                  messages = [...s.messages, {
                    type: 'notification' as const,
                    content: notificationContent,
                    timestamp: Date.now(),
                  }];
                }
                const pendingSystemNotifications = s.pendingSystemNotifications || [];
                return {
                  ...s,
                  messages,
                  pendingSystemNotifications: pendingSystemNotifications.includes(notificationText)
                    ? pendingSystemNotifications
                    : [...pendingSystemNotifications, notificationText],
                };
              }
              return s;
            })
          );
        }
      }

      const unlisteners = await setupEventListeners(id);
      listeners.set(id, unlisteners);

      await registerSessionWithBackend(id, cwd, model, effectiveEffort, systemPrompt, null, null, resolvedProvider, undefined, undefined, autocompactEnabled ?? null);
      await syncSessionBranchMetadata(id, cwd);

      const resolvedModel = resolveModelForApi(model, currentSettings.enabled_models);
      usageStats.trackSession('sdk', resolvedModel, cwd);

      return id;
    },

    async ensureSessionLive(id: string): Promise<void> {
      if (liveSessions.has(id)) return;

      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      if (!session) throw new Error(`Session ${id} not found`);

      await this.ensureSidecarStarted();

      // Detach any existing listeners first — a session attached live from a
      // sequence node already has a listener set; re-attaching without detaching
      // would double every streamed event.
      const existingListeners = listeners.get(id);
      if (existingListeners) {
        existingListeners.forEach(unlisten => unlisten());
        listeners.delete(id);
      }
      const unlisteners = await setupEventListeners(id);
      listeners.set(id, unlisteners);

      // Prefer SDK session ID for proper resume (avoids context bloat from prepending history)
      // Fall back to history messages only if no SDK session ID is available (legacy sessions)
      const historyMessages = session.sdkSessionId ? null : convertToHistoryMessages(session.messages);
      await registerSessionWithBackend(
        id, session.cwd, session.model, session.effortLevel,
        null, historyMessages, session.sdkSessionId,
        session.provider,
        session.forkFromSdkSessionId, session.forkAtMessageUuid,
        session.autocompactEnabled ?? null
      );
    },

    /**
     * Reattach to turns still running in the sidecar after the webview reloaded while
     * the backend kept going (a WebView2 renderer crash — `webview_recovery.rs` reloads
     * the page). Restore marks every session idle; re-creating a live one would kill its
     * agent, so the ones the sidecar reports live get their listeners back and return to
     * 'querying' instead. Whatever streamed while the window was dead is gone.
     *
     * Run after `loadSessionsFromDisk` and before the Smart Queue starts — it would
     * otherwise dispatch parked turns into sessions it believes are idle.
     */
    async reattachRunningSessions(): Promise<void> {
      let liveIds: string[];
      try {
        liveIds = await invoke<string[]>('list_live_sdk_sessions', { replay: false });
      } catch (error) {
        console.warn('[sdkSessions] Could not list live sidecar sessions:', error);
        return;
      }
      const known = new Set(get({ subscribe }).map(s => s.id));
      const ids = liveIds.filter(id => known.has(id) && !liveSessions.has(id));
      if (ids.length === 0) return;
      console.log(`[sdkSessions] Reattaching to ${ids.length} running session(s): ${ids.join(', ')}`);

      // The sidecar was found running, so there's nothing to start.
      sidecarStarted = true;
      for (const id of ids) {
        listeners.get(id)?.forEach(unlisten => unlisten());
        listeners.set(id, await setupEventListeners(id));
        liveSessions.add(id);
      }
      const now = Date.now();
      const reattached = new Set(ids);
      update(sessions => sessions.map(s => reattached.has(s.id)
        ? {
            ...s,
            status: 'querying' as const,
            currentWorkStartedAt: now,
            lastActivityAt: now,
            messages: [...s.messages, {
              type: 'notification' as const,
              content: 'The app window reloaded while this session was running — reconnected. Output from around the reload may be missing.',
              timestamp: now,
            }],
          }
        : s));

      // Second pass, now that the listeners exist: re-sends any question / approval still
      // waiting on the user, and shows which turns ended before we subscribed — their
      // sdk-done was lost, so settle those here.
      let stillLive = ids;
      try {
        stillLive = await invoke<string[]>('list_live_sdk_sessions', { replay: true });
      } catch (error) {
        console.warn('[sdkSessions] Could not re-check live sidecar sessions:', error);
      }
      const ended = new Set(ids.filter(id => !stillLive.includes(id)));
      if (ended.size > 0) {
        update(sessions => sessions.map(s => ended.has(s.id) && s.status === 'querying' && !s.completionDeferred
          ? { ...s, status: 'idle' as const, ...calculateWorkPeriod(s) }
          : s));
      }
      for (const id of ids) debouncedSave(id);
    },

    /**
     * Sessions that were mid-turn when the app closed or crashed (`ids`, from
     * `loadSessionsFromDisk`) get a "carry on" turn parked at the front of their queue
     * (`withRestartResume`). The Smart Queue sends it on start, and turns the user had
     * queued behind the cut-off turn wait for it instead of firing at once.
     *
     * Run after `reattachRunningSessions` (a turn still live in the sidecar needs no
     * resume) and before the Smart Queue starts.
     */
    resumeInterruptedSessions(ids: string[]): void {
      const pending = new Set(ids.filter(id => !liveSessions.has(id)));
      if (pending.size === 0) return;
      const now = Date.now();
      const resumed: string[] = [];
      update(sessions => sessions.map(s => {
        if (!pending.has(s.id) || s.status !== 'idle') return s;
        const next = withRestartResume(s, newParkedTurnId(), now);
        if (!next) return s;
        resumed.push(s.id);
        return next;
      }));
      if (resumed.length === 0) return;
      console.log(`[sdkSessions] Resuming ${resumed.length} session(s) cut off by the last shutdown: ${resumed.join(', ')}`);
      for (const id of resumed) debouncedSave(id);
    },

    /**
     * Set the session's display name up front. A preset name also makes
     * sendPrompt skip LLM auto-naming for the first prompt.
     */
    setSessionName(id: string, name: string): void {
      update(sessions =>
        sessions.map(s => (s.id === id ? { ...s, aiMetadata: { ...s.aiMetadata, name } } : s))
      );
      debouncedSave(id);
    },

    dismissContextOverflow(id: string): void {
      update(sessions =>
        sessions.map(s => (s.id === id ? { ...s, contextOverflow: false } : s))
      );
      debouncedSave(id);
    },

    /**
     * Fork a session from a specific message, creating a new session that branches off
     * with the full conversation context up to that message.
     * Uses the Claude SDK's native resume + resumeSessionAt + forkSession support.
     */
    async forkSession(sourceSessionId: string, messageIndex: number): Promise<string | null> {
      let sourceSession: SdkSession | undefined;
      subscribe(sessions => { sourceSession = sessions.find(s => s.id === sourceSessionId); })();

      if (!sourceSession) return null;

      // Determine the fork point UUID
      const targetMessage = sourceSession.messages[messageIndex];
      if (!targetMessage) return null;

      let forkAtUuid: string | undefined;

      if (targetMessage.type === 'user') {
        // Fork from user message: use the preceding assistant turn's UUID
        // This includes context up to BEFORE this user prompt, so user can type a new one
        for (let i = messageIndex - 1; i >= 0; i--) {
          if (sourceSession.messages[i].turnUuid) {
            forkAtUuid = sourceSession.messages[i].turnUuid;
            break;
          }
        }
        // First user message (no preceding assistant turn) → create fresh session with prompt pre-filled
        if (!forkAtUuid) {
          const newId = this.createSetupSession(
            sourceSession.model,
            sourceSession.effortLevel,
            sourceSession.provider,
            sourceSession.cwd
          );
          this.updateDraft(newId, targetMessage.content || '', targetMessage.images);
          return newId;
        }
      } else {
        // Fork from assistant/tool/thinking message: use its turnUuid or search backward
        forkAtUuid = targetMessage.turnUuid;
        if (!forkAtUuid) {
          for (let i = messageIndex; i >= 0; i--) {
            if (sourceSession.messages[i].turnUuid) {
              forkAtUuid = sourceSession.messages[i].turnUuid;
              break;
            }
          }
        }
      }

      // Need both sdkSessionId and forkAtUuid for SDK forking
      if (!forkAtUuid || !sourceSession.sdkSessionId) return null;

      // Copy parent messages up to fork point for display
      const parentMessages: SdkMessage[] = [];
      for (let i = 0; i <= messageIndex; i++) {
        parentMessages.push({ ...sourceSession.messages[i] });
      }

      const id = crypto.randomUUID();
      const parentLabel = getSessionDisplayLabel(sourceSession);

      const session: SdkSession = {
        id,
        cwd: sourceSession.cwd,
        repoId: sourceSession.repoId,
        model: sourceSession.model,
        provider: sourceSession.provider,
        // Resumability is account-locked: a fork inherits its source's account.
        accountId: sourceSession.accountId,
        effortLevel: sourceSession.effortLevel,
        messages: parentMessages,
        status: 'setup',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        accumulatedDurationMs: 0,
        forkedFromSessionId: sourceSessionId,
        forkedFromSessionLabel: parentLabel,
        forkFromSdkSessionId: sourceSession.sdkSessionId,
        forkAtMessageUuid: forkAtUuid,
        forkedMessageCount: parentMessages.length,
      };

      update(sessions => [...sessions, session]);

      return id;
    },

    /**
     * Attach to a sequence prompt node's agent run as a LIVE SDK session the
     * moment the node starts (id = the sidecar session id). The session appears
     * in the session list immediately and streams in real time off the same
     * `sdk-*` events, exactly like a normal live session — no post-hoc capture.
     * Its `sdkSessionId` is captured live, so it resumes/forks after completion.
     * Idempotent: a second call for the same session id is a no-op.
     */
    attachSequenceNodeSession(params: {
      executionId: string;
      sessionId: string;
      nodeId: string;
      sequenceName?: string;
      nodeName?: string;
      cwd?: string | null;
      model?: string | null;
      provider?: string | null;
      effort?: string | null;
      prompt?: string | null;
    }): void {
      const { executionId, sessionId, nodeId, sequenceName, nodeName } = params;
      if (!sessionId) return;

      // Idempotent (loops re-emit; the create event may also arrive twice).
      let exists = false;
      subscribe(sessions => { exists = sessions.some(s => s.id === sessionId); })();
      if (exists) return;

      const cwd = params.cwd ?? '';
      // The node stores a shorthand model ("opus") — resolve it to a concrete id
      // so the model selector/labels match what ran; provider/effort follow suit.
      const model = resolveModelAlias(params.model ?? DEFAULT_MODEL_ID);
      const provider = normalizeSdkProvider(params.provider ?? undefined, model);
      const rawEffort = (params.effort ?? undefined) as EffortLevel | undefined;
      const effortLevel: EffortLevel =
        rawEffort && rawEffort !== ('off' as unknown as EffortLevel) && modelSupportsEffort(model)
          ? clampEffortForModel(rawEffort, model)
          : null;

      const now = Date.now();
      const messages: SdkMessage[] = params.prompt
        ? [{ type: 'user', content: params.prompt, timestamp: now }]
        : [];

      const label = nodeName
        ? `${sequenceName ? `${sequenceName} · ` : ''}${nodeName}`
        : (sequenceName ?? 'Sequence session');

      const session: SdkSession = {
        id: sessionId,
        cwd,
        repoId: resolveRepoId(cwd),
        model,
        provider,
        effortLevel,
        messages,
        status: 'querying',
        createdAt: now,
        lastActivityAt: now,
        startedAt: now,
        currentWorkStartedAt: now,
        accumulatedDurationMs: 0,
        usage: createDefaultUsage(getMaxContextTokens(model)),
        aiMetadata: { name: label },
        sequenceNode: { executionId, nodeId, sequenceName, nodeName },
      };

      update(sessions => [...sessions, session]);
      // Attach to the live sidecar stream (the sequence engine drives the query;
      // these listeners populate the session's messages/usage/status/sdkSessionId).
      void setupEventListeners(sessionId).then(unlisteners => {
        listeners.set(sessionId, unlisteners);
      });
      debouncedSave(sessionId);
    },

    /**
     * @param opts.systemNotice - Framing prepended to the sent prompt but NOT to the
     *   transcript message (same send-time-only treatment as SCREENSHOT_PROMPT_NOTICE).
     *   Used by native scheduling to tell the agent the turn came from a schedule.
     * @param opts.sentBy - Marks the transcript message as sent through `ow send`.
     */
    async sendPrompt(id: string, prompt: string, images?: SdkImageContent[], opts?: { systemNotice?: string; sentBy?: MessageSender }): Promise<void> {
      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                aiMetadata: clearCompletionMetadata(s.aiMetadata),
              }
            : s
        )
      );

      await this.ensureSessionLive(id);

      let sessionCwd: string | undefined;
      let sessionProvider: SdkProvider = 'claude';
      let sessionAccountId: string | undefined;
      let sessionWasQuerying = false;
      let needsNameGeneration = false;
      let recordingScreenshots: SdkImageContent[] | undefined;
      subscribe(sessions => {
        const session = sessions.find(s => s.id === id);
        sessionCwd = session?.cwd;
        sessionProvider = session?.provider ?? getProviderForModel(session?.model ?? '');
        sessionAccountId = session?.accountId;
        sessionWasQuerying = session?.status === 'querying';
        const isFirstUserMessage = session?.messages.filter(m => m.type === 'user').length === 0;
        needsNameGeneration = !session?.aiMetadata?.name && isFirstUserMessage;
        // Recording screenshots ride on the pending session until the first prompt goes out
        if (isFirstUserMessage) recordingScreenshots = session?.pendingTranscription?.screenshots;
      })();

      if (recordingScreenshots && recordingScreenshots.length > 0) {
        images = [...(images ?? []), ...recordingScreenshots];
      }

      usageStats.trackPrompt(sessionCwd);
      // Every sent turn heats up the session's repo so the pickers rank the
      // repos the user actually works in first (worktree cwds resolve to their repo).
      touchRepoForCwd(sessionCwd);

      // Sending a prompt is a good moment to recover the rate-limit indicator if a
      // prior fetch failed transiently (e.g. a startup network blip left it hidden).
      // fetchIfStale() respects the in-flight guard and only refetches when data is
      // stale/missing, so rapid sends won't hammer the usage API.
      void ((sessionProvider as SdkProvider) === 'openai' ? codexRateLimits : rateLimits).fetchIfStale();

      // New turn supersedes any prior semi-stop — including an armed grace timer.
      cancelDeferredFinalize(id);
      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                status: 'querying' as const,
                lastActivityAt: Date.now(),
                messages: [...s.messages, { type: 'user' as const, content: prompt, images, ...(opts?.sentBy ? { sentBy: opts.sentBy } : {}), timestamp: Date.now() }],
                aiMetadata: clearCompletionMetadata(s.aiMetadata),
                // New turn supersedes any prior semi-stop: reset subagent tracking so a stale
                // deferred completion (or a prior turn's subagent_stop) can't fire against it.
                // Background tasks are deliberately KEPT — a dev server or long build from a
                // prior turn is still running and should keep showing (and, for commands,
                // keep deferring completion) across turns.
                liveSubagentIds: [],
                completionDeferred: false,
                // A fresh turn is never a "stop": clear any pending stop flag so a not-yet-landed
                // terminal event from the prior turn can't settle this turn as stopped.
                stopRequestedAt: undefined,
                rateLimitCancelled: false,
                rateLimitRetryAttempts: 0,
                rateLimitRetryMessageOffset: undefined,
                parkedTurns: parkedTurnsOf(s).filter(t => !t.interrupted),
                // The draft is deliberately NOT cleared here: sends that don't come from the
                // prompt input (compact, validation fixes, schedules, parked turns) must not
                // wipe what the user is typing. UI sends clear their own draft before calling.
                // Screenshots now live in the message — clear them so later prompts don't re-attach
                pendingTranscription: s.pendingTranscription?.screenshots
                  ? { ...s.pendingTranscription, screenshots: undefined }
                  : s.pendingTranscription,
              }
            : s
        )
      );

      if (needsNameGeneration && isLlmEnabled()) {
        generateSessionNameFromPrompt(prompt)
          .then(aiMetadata => {
            if (aiMetadata.name) {
              update(sessions => sessions.map(s => s.id === id ? { ...s, aiMetadata: { ...s.aiMetadata, ...aiMetadata } } : s));
            }
          })
          .catch(err => console.error('[sdkSessions] Failed to generate session name:', err));
      }

      // Check for and consume pending system notifications (e.g., parallel agent alerts)
      let finalPrompt = prompt;
      let pendingNotifications: string[] | undefined;
      subscribe(sessions => {
        pendingNotifications = sessions.find(s => s.id === id)?.pendingSystemNotifications;
      })();

      if (pendingNotifications?.length) {
        finalPrompt = pendingNotifications.join('\n\n') + '\n\n' + prompt;
        update(sessions =>
          sessions.map(s =>
            s.id === id ? { ...s, pendingSystemNotifications: undefined } : s
          )
        );
      }

      // Caller-supplied framing (native scheduling) goes outermost, ahead of any queued
      // notifications (send-time only, not shown in UI).
      if (opts?.systemNotice?.trim()) {
        finalPrompt = opts.systemNotice.trim() + '\n\n' + finalPrompt;
      }

      // Label auto-captured screenshots as potentially irrelevant (send-time only, not shown in UI)
      if (hasScreenshotImage(images)) {
        finalPrompt = finalPrompt + '\n\n' + SCREENSHOT_PROMPT_NOTICE;
      }

      // Smart Queue (follow-up gate): if the provider's usage window is exhausted, don't dispatch.
      // The user message stays in the transcript so the queued turn is visible; the turn itself is
      // parked in `parkedTurns` and re-sent later by the driver (or manually via "Continue now").
      // A prompt sent while the agent is already querying is stream-injected into that accepted
      // turn. Never replace the live status with a rate-limit banner based only on a usage snapshot.
      if (!sessionWasQuerying && shouldQueue(sessionProvider, sessionAccountId)) {
        const { window: rlWindow, resetsAt } = providerExhaustion(sessionProvider, sessionAccountId);
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? {
                  ...s,
                  status: 'idle' as const,
                  parkedTurns: [
                    ...parkedTurnsOf(s),
                    {
                      id: newParkedTurnId(),
                      reason: 'rate_limit' as const,
                      provider: sessionProvider,
                      window: rlWindow,
                      resetsAt,
                      prompt: finalPrompt,
                      images: images ?? undefined,
                      queuedAt: Date.now(),
                    },
                  ],
                }
              : s
          )
        );
        debouncedSave(id);
        return;
      }

      // Stash the in-flight turn so a mid-run rate-limit rejection can recover and re-send it.
      update(sessions =>
        sessions.map(s => (s.id === id ? { ...s, inFlightPrompt: finalPrompt, inFlightImages: images ?? null } : s))
      );

      try {
        await invoke('send_sdk_prompt', { id, prompt: finalPrompt, images: images ?? null });
      } catch (error) {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? { ...s, status: 'error' as const, inFlightPrompt: null, inFlightImages: null, messages: [...s.messages, { type: 'error' as const, content: String(error), timestamp: Date.now() }] }
              : s
          )
        );
        throw error;
      }
    },

    /**
     * Compact the session's conversation history (provider-correct).
     * - Claude: `/compact` is a native slash command — send it as a normal turn.
     * - Codex: history compaction is a dedicated app-server RPC, so route through
     *   the `compact_sdk_session` command (sending "/compact" as text would just
     *   feed the literal string to the model). A "/compact" marker turn is pushed
     *   to the transcript and the session goes `querying` until the backend emits
     *   `sdk-done` for the compaction turn.
     */
    async compactSession(id: string): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();
      if (!session) return;
      const provider = session.provider ?? getProviderForModel(session.model);

      if (provider !== 'openai') {
        await this.sendPrompt(id, '/compact');
        return;
      }

      await this.ensureSessionLive(id);
      const now = Date.now();
      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                status: 'querying' as const,
                lastActivityAt: now,
                messages: [...s.messages, { type: 'user' as const, content: '/compact', timestamp: now }],
              }
            : s
        )
      );
      try {
        await invoke('compact_sdk_session', { id });
      } catch (error) {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? { ...s, status: 'error' as const, messages: [...s.messages, { type: 'error' as const, content: String(error), timestamp: Date.now() }] }
              : s
          )
        );
        throw error;
      }
    },

    async stopQuery(id: string): Promise<void> {
      // A user stop settles the turn — drop any pending deferred-completion grace finalize.
      cancelDeferredFinalize(id);
      update(sessions => sessions.map(s => s.id === id ? {
        ...s,
        rateLimitCancelled: true,
        parkedTurns: parkedTurnsOf(s).filter(t => t.reason !== 'rate_limit'),
      } : s));
      debouncedSave(id);
      if (!liveSessions.has(id)) {
        const now = Date.now();
        update(sessions => sessions.map(s => {
          if (s.id !== id) return s;
          const workPeriod = calculateWorkPeriod(s);
          const closedThinkingMessages = closeOpenThinkingMessages(s.messages, now);
          return {
            ...s,
            status: 'idle' as const,
            stopRequestedAt: undefined,
            completionDeferred: false,
            liveSubagentIds: [],
            liveBackgroundTasks: [],
            ...workPeriod,
            usage: clearProgressiveUsage(s.usage),
            messages: [...closedThinkingMessages, { type: 'stopped' as const, timestamp: now }],
          };
        }));
        debouncedSave(id);
        return;
      }

      update(sessions => sessions.map(s => {
        if (s.id !== id) return s;
        if (s.pendingPlanApproval) {
          console.log(`[sdkSessions] Clearing pendingPlanApproval due to stop (session: ${id})`);
        }
        if (s.askUserQuestion) {
          console.log(`[sdkSessions] Clearing askUserQuestion due to stop (session: ${id})`);
        }
        return {
          ...s,
          status: 'idle' as const,
          stopRequestedAt: Date.now(),
          // A stop is a real end-of-turn: drop semi-stop tracking so a late subagent_stop
          // can't trigger a deferred completion after the user already stopped.
          completionDeferred: false,
          liveSubagentIds: [],
          liveBackgroundTasks: [],
          // Clear stale blocking-UI state so dialogs don't persist after stop
          pendingPlanApproval: undefined,
          pendingCodexApproval: undefined,
          askUserQuestion: undefined,
        };
      }));

      try {
        await invoke('stop_sdk_query', { id });
      } catch (error) {
        update(sessions => sessions.map(s =>
          s.id === id ? { ...s, stopRequestedAt: undefined } : s
        ));
        throw error;
      }
    },

    /**
     * Shut down the session's agent process (the provider CLI / codex
     * app-server the sidecar spawned) without archiving the session.
     *
     * The agent runs with the session's cwd as its working directory, and on
     * Windows a directory cannot be deleted while any process sits in it — so
     * deleting a merged session's worktree has to release the agent first.
     * The session itself stays in the list; the next prompt re-registers it
     * through `ensureSessionLive` (resuming via `sdkSessionId`).
     *
     * Resolves once the sidecar confirms the close — the process is gone by
     * then — or after a short timeout if that confirmation never arrives.
     */
    async releaseAgentProcess(id: string): Promise<void> {
      if (!liveSessions.has(id)) return;
      let unlistenClosed: UnlistenFn | undefined;
      try {
        let resolveClosed!: () => void;
        const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
        // Subscribe before invoking so the confirmation can't be missed.
        unlistenClosed = await listen(`sdk-closed-${id}`, () => resolveClosed());
        await invoke('close_sdk_session', { id });
        // The sidecar interrupts, then hard-aborts, before confirming — so the
        // timeout is generous enough to cover both bounded waits.
        await Promise.race([closed, new Promise<void>(r => setTimeout(r, 8000))]);
      } catch (error) {
        console.error('[sdkSessions] Failed to release agent process:', error);
      } finally {
        unlistenClosed?.();
      }

      const unlisteners = listeners.get(id);
      if (unlisteners) {
        for (const unlisten of unlisteners) unlisten();
        listeners.delete(id);
      }
      liveSessions.delete(id);
    },

    async closeSession(id: string): Promise<void> {
      // Capture session data for archiving before removing
      let sessionToArchive: SdkSession | undefined;
      subscribe(sessions => {
        sessionToArchive = sessions.find(s => s.id === id);
      })();

      // Only try to close sidecar session if it was actually started
      if (liveSessions.has(id)) {
        try {
          await invoke('close_sdk_session', { id });
        } catch (error) {
          console.error('Failed to close SDK session:', error);
        }
      }

      const unlisteners = listeners.get(id);
      if (unlisteners) {
        for (const unlisten of unlisteners) unlisten();
        listeners.delete(id);
      }
      cancelDeferredFinalize(id);

      liveSessions.delete(id);

      // Clean up durable audio for a not-yet-retried failed follow-up recording.
      if (sessionToArchive?.failedRecording) {
        invoke('delete_pile_audio', {
          id: sessionToArchive.failedRecording.audioId,
        }).catch(() => {});
      }

      update(sessions => sessions.filter(s => s.id !== id));
      panes.clearSession(id);

      // Archive the session (only if it has messages worth archiving)
      if (sessionToArchive && sessionToArchive.messages.length > 0) {
        try {
          const { sdkSessionToPersisted } = await import('./sessionPersistence');
          const persisted = sdkSessionToPersisted(sessionToArchive);
          await invoke('archive_sdk_session', { session: persisted });
          // Record as reopenable (Ctrl+Shift+T), browser-tab style.
          const { pushRecentlyClosed } = await import('./recentlyClosed');
          pushRecentlyClosed(id, 'sdk');
          // Trim archive to configured max
          const currentSettings = get(settings);
          await invoke('trim_archive', {
            maxEntries: currentSettings.session_persistence?.max_archived_sessions ?? 500,
          });
          // Refresh archive metadata and list
          const { archive } = await import('./archive');
          await archive.refresh();
        } catch (error) {
          console.error('[sdkSessions] Failed to archive session:', error);
        }
      }

      await saveSessionsToDisk();
    },

    getSession(id: string): SdkSession | undefined {
      let result: SdkSession | undefined;
      subscribe(sessions => { result = sessions.find(s => s.id === id); })();
      return result;
    },

    async updateSessionModel(id: string, model: string): Promise<void> {
      const currentSettings = get(settings);
      const shouldResolve = liveSessions.has(id) && isAutoModel(model);
      const resolvedModel = shouldResolve ? resolveModelForApi(model, currentSettings.enabled_models) : model;

      update(sessions => sessions.map(s => s.id === id ? { ...s, model: resolvedModel } : s));

      if (!liveSessions.has(id)) return;

      try {
        await invoke('update_sdk_model', { id, model: resolvedModel });
      } catch (error) {
        console.error('Failed to update SDK model:', error);
      }
    },

    async updateSessionEffort(id: string, effortLevel: EffortLevel): Promise<void> {
      const normalizedEffort = normalizeEffortLevel(effortLevel);
      update(sessions => sessions.map(s => s.id === id ? { ...s, effortLevel: normalizedEffort } : s));

      if (!liveSessions.has(id)) return;

      // Get the session's model to check effort support
      const session = get({ subscribe }).find(s => s.id === id);
      // Clamp to a value the target provider actually supports (OpenAI/Codex caps at 'high')
      const effectiveEffort = session && modelSupportsEffort(session.model)
        ? clampEffortForModel(normalizedEffort, session.model)
        : null;

      try {
        await invoke('update_sdk_effort', { id, effortLevel: effectiveEffort });
      } catch (error) {
        console.error('Failed to update SDK effort:', error);
      }
    },

    /** Stop a backgrounded command. The SDK reports it via task_notification (status "stopped"),
     *  which drops it from the live set and wakes the agent so it can react. */
    async stopBackgroundTask(id: string, taskId: string): Promise<void> {
      update(sessions => patchSession(sessions, id, s => ({
        ...s,
        liveBackgroundTasks: (s.liveBackgroundTasks ?? []).map(t =>
          t.taskId === taskId ? { ...t, stopRequestedAt: Date.now() } : t),
      })));
      try {
        await invoke('stop_sdk_task', { id, taskId });
      } catch (error) {
        console.error('Failed to stop background task:', error);
      }
      // No notification within a few seconds (no live query, or the stop failed): give the
      // Stop button back instead of reading "Stopping…" forever.
      setTimeout(() => {
        update(sessions => patchSession(sessions, id, s => {
          const live = s.liveBackgroundTasks ?? [];
          if (!live.some(t => t.taskId === taskId && t.stopRequestedAt)) return s;
          return { ...s, liveBackgroundTasks: live.map(t => t.taskId === taskId ? { ...t, stopRequestedAt: undefined } : t) };
        }));
      }, 10_000);
    },

    /** @deprecated Use updateSessionEffort instead */
    async updateSessionThinking(id: string, effortLevel: EffortLevel): Promise<void> {
      return this.updateSessionEffort(id, effortLevel);
    },

    async updateSessionCwd(id: string, cwd: string): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      if (!session || session.status !== 'idle' || session.messages.length > 0) return;

      update(sessions => sessions.map(s => s.id === id ? { ...s, cwd, repoId: resolveRepoId(cwd) } : s));
      await syncSessionBranchMetadata(id, cwd);

      if (liveSessions.has(id)) {
        try {
          await invoke('close_sdk_session', { id });
          await registerSessionWithBackend(id, cwd, session.model, session.effortLevel, undefined, undefined, undefined, session.provider, undefined, undefined, session.autocompactEnabled ?? null);
        } catch (error) {
          console.error('[sdkSessions] Failed to reinitialize backend session:', error);
        }
      }
    },

    markAsRead(id: string): void {
      update(sessions => sessions.map(s => s.id === id ? { ...s, unread: false } : s));
    },

    togglePin(id: string): void {
      update(sessions => sessions.map(s => s.id === id ? { ...s, pinned: !s.pinned, pinnedAt: !s.pinned ? Date.now() : undefined } : s));
      debouncedSave(id);
    },

    /**
     * Sync setup-session config back to the store so the session list
     * (and any other store consumers) reflect changes made in SessionSetupView.
     * Only touches sessions that are still in 'setup' status.
     */
    updateSetupConfig(id: string, config: {
      model?: string;
      effortLevel?: EffortLevel;
      cwd?: string;
      setupRepoPath?: string;
      setupWorktreeMode?: 'main' | 'new' | 'existing';
      setupWorktreePath?: string;
      repoId?: string;
      currentBranch?: string | null;
      provider?: SdkProvider;
      accountId?: string;
    }): void {
      update(sessions => sessions.map(s => {
        if (s.id !== id || s.status !== 'setup') return s;
        const updated = { ...s };
        if ('accountId' in config) updated.accountId = config.accountId;
        if (config.model !== undefined) {
          updated.model = config.model;
          updated.provider = normalizeSdkProvider(config.provider ?? s.provider, config.model);
        }
        if (config.effortLevel !== undefined) updated.effortLevel = config.effortLevel;
        if (config.cwd !== undefined) {
          updated.cwd = config.cwd;
          // Explicit repoId takes priority (e.g. worktree cwd won't resolve to a repo)
          updated.repoId = config.repoId ?? resolveRepoId(config.cwd);
        }
        if (config.setupRepoPath !== undefined) updated.setupRepoPath = config.setupRepoPath;
        if (config.setupWorktreeMode !== undefined) updated.setupWorktreeMode = config.setupWorktreeMode;
        if (config.setupWorktreePath !== undefined) updated.setupWorktreePath = config.setupWorktreePath;
        if (config.currentBranch !== undefined) updated.currentBranch = config.currentBranch;
        if (config.provider !== undefined) updated.provider = normalizeSdkProvider(config.provider, updated.model);
        return updated;
      }));
      debouncedSave(id);
    },

    updateDraft(id: string, draftPrompt?: string, draftImages?: SdkImageContent[]): void {
      const normalizedPrompt = normalizeDraftPrompt(draftPrompt);
      const normalizedImages = normalizeDraftImages(draftImages);
      update(sessions => sessions.map(s => s.id === id ? { ...s, draftPrompt: normalizedPrompt, draftImages: normalizedImages } : s));
      debouncedSave(id);
    },

    /** Set the PR summary detected for a session's branch (drives header/list badges). */
    setSessionPr(id: string, pr: SessionPrSummary | null): void {
      // The 15s PR poll re-sends an unchanged summary almost every time — skip the store
      // write (a fan-out to every subscriber) and the re-save for those.
      let current: SdkSession | undefined;
      subscribe(sessions => { current = sessions.find(s => s.id === id); })();
      if (!current || sessionPrSummaryEqual(current.pr ?? null, pr)) return;
      update(sessions => sessions.map(s => s.id === id ? { ...s, pr } : s));
      debouncedSave(id);
    },

    /** Persist whether the PR dock panel is open for a session (survives restart). */
    /** Merge a patch into the session's dock UI state; skips no-op writes. Nested
     *  maps (`scroll`, `prDiffExpanded`, `validationDrawers`) are merged key-wise. */
    setDockUi(id: string, changes: SessionDockUi): void {
      let current: SdkSession | undefined;
      subscribe(sessions => { current = sessions.find(s => s.id === id); })();
      if (!current) return;
      const prev = current.dockUi ?? {};
      const next: SessionDockUi = { ...prev, ...changes };
      if (changes.scroll) next.scroll = { ...prev.scroll, ...changes.scroll };
      if (changes.validationDrawers) {
        next.validationDrawers = { ...prev.validationDrawers, ...changes.validationDrawers };
      }
      if (changes.prDiffExpanded) {
        next.prDiffExpanded = { ...prev.prDiffExpanded, ...changes.prDiffExpanded };
      }
      if (JSON.stringify(next) === JSON.stringify(prev)) return;
      update(sessions => sessions.map(s => s.id === id ? { ...s, dockUi: next } : s));
      debouncedSave(id);
    },

    setSessionPrPanelOpen(id: string, open: boolean): void {
      let current: SdkSession | undefined;
      subscribe(sessions => { current = sessions.find(s => s.id === id); })();
      if (!current || !!current.prPanelOpen === open) return;
      update(sessions => sessions.map(s => s.id === id ? { ...s, prPanelOpen: open } : s));
      debouncedSave(id);
    },

    /** Mirror the latest Validation run summary onto a session (drives header/list badge). */
    setSessionValidation(id: string, validation: SessionValidationSummary | null): void {
      update(sessions => sessions.map(s => s.id === id ? { ...s, validation } : s));
      debouncedSave(id);
    },

    /** Persist the full latest Validation run snapshot onto a session so the whole panel
     *  survives restart. Null clears it (e.g. when a run is dismissed). */
    setSessionValidationRun(id: string, validationRun: PersistedValidationRun | null): void {
      update(sessions => sessions.map(s => s.id === id ? { ...s, validationRun } : s));
      debouncedSave(id);
    },

    clearAiCompletionMetadata(id: string): void {
      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                aiMetadata: clearCompletionMetadata(s.aiMetadata),
              }
            : s
        )
      );
    },

    createSetupSession(model: string, effortLevel: EffortLevel, provider?: SdkProvider, initialCwd: string = ''): string {
      const id = crypto.randomUUID();
      const resolvedProvider = normalizeSdkProvider(provider, model);

      const session: SdkSession = {
        id,
        cwd: initialCwd,
        setupRepoPath: initialCwd,
        setupWorktreeMode: 'main',
        setupWorktreePath: undefined,
        repoId: resolveRepoId(initialCwd),
        model,
        provider: resolvedProvider,
        effortLevel,
        messages: [],
        status: 'setup',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        accumulatedDurationMs: 0,
      };

      update(sessions => [...sessions, session]);
      return id;
    },

    async startSetupSession(id: string, config: { prompt: string; images?: SdkImageContent[]; cwd: string; repoId?: string; model: string; effortLevel: EffortLevel; systemPrompt?: string; provider?: SdkProvider; accountId?: string; accountAutoSelected?: boolean; createdBranch?: string; worktreePostSetup?: { repoPath: string; copyFiles: string[]; postCreateCommands: string[] }; schedule?: QueueWindow | 'after_sessions' | { at: number } }): Promise<void> {
      const session = get({ subscribe }).find(s => s.id === id);
      if (!session || session.status !== 'setup') return;

      const gatedModel = config.model;
      const gatedProvider = normalizeSdkProvider(config.provider, gatedModel);
      const hasImages = !!config.images && config.images.length > 0;
      const hasPrompt = config.prompt.trim().length > 0 || hasImages;

      // Pace auto-select: resolve the account BEFORE the queue gate, so an exhausted preferred
      // account routes the launch to one with room instead of queueing it.
      if (!config.accountId && isPaceAutoSelectEnabled()) {
        config = {
          ...config,
          accountAutoSelected: true,
          accountId: pickAccountIdForRepo(
            get(settings).accounts,
            findRepoById(get(repos).list, config.repoId ?? resolveRepoId(config.cwd)),
            gatedProvider === 'openai' ? 'OpenAI' : 'Claude',
          ),
        };
      }

      // Smart Queue (first-launch gate): park this session as `queued` instead of launching when
      // either the user explicitly scheduled it for later (`config.schedule` — a usage-window
      // boundary, a custom wall-clock time, or "when the worktree is idle"; fire-and-forget from the
      // New Session view) or the provider's usage window is currently exhausted. Its prompt is
      // baked onto the prepared fields; the driver later dispatches it via launchPrepared.
      if (hasPrompt && (config.schedule || shouldQueue(gatedProvider, config.accountId))) {
        const finalSystemPrompt = config.systemPrompt;
        const exhaustion = providerExhaustion(gatedProvider, config.accountId);
        const queuedAt = Date.now();
        // Window-scheduled launches target the user-chosen window boundary; rate-limit queueing
        // targets the current exhausted window's reset time. 'after_sessions' has no time target —
        // it fires when the repo+worktree scope goes idle.
        const isAfterSessions = config.schedule === 'after_sessions';
        // Native scheduling ({ at }): an arbitrary wall-clock instant, NOT a usage window. It
        // carries only `targetStartAt` — never a `window`, and never a window-derived target.
        const scheduledAt = typeof config.schedule === 'object' ? config.schedule.at : undefined;
        const queueReason = isAfterSessions
          ? ('after_sessions' as const)
          : config.schedule
            ? ('scheduled' as const)
            : ('rate_limit' as const);
        const queueWindow = isAfterSessions || scheduledAt != null
          ? undefined
          : (config.schedule as QueueWindow | undefined) ?? exhaustion.window;
        const targetStartAt = isAfterSessions
          ? undefined
          : scheduledAt != null
            ? scheduledAt
            : config.schedule
              ? nextWindowResetAt(gatedProvider, config.schedule as QueueWindow, config.accountId)
              : exhaustion.resetsAt;
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? {
                  ...s,
                  cwd: config.cwd,
                  repoId: config.repoId ?? resolveRepoId(config.cwd),
                  model: gatedModel,
                  effortLevel: config.effortLevel,
                  provider: gatedProvider,
                  ...(config.accountId ? { accountId: config.accountId } : {}),
                  accountAutoSelected: config.accountAutoSelected || undefined,
                  status: 'queued' as const,
                  preparedPrompt: config.prompt,
                  preparedImages: hasImages ? config.images : undefined,
                  preparedSystemPrompt: finalSystemPrompt,
                  draftPrompt: undefined,
                  draftImages: undefined,
                  setupRepoPath: undefined,
                  setupWorktreeMode: undefined,
                  setupWorktreePath: undefined,
                  ...(config.createdBranch ? { createdBranch: config.createdBranch } : {}),
                  queueInfo: { reason: queueReason, provider: gatedProvider, window: queueWindow, queuedAt, targetStartAt },
                }
              : s
          )
        );
        void syncSessionBranchMetadata(id, config.cwd);
        debouncedSave();
        return;
      }

      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                cwd: config.cwd,
                repoId: config.repoId ?? resolveRepoId(config.cwd),
                model: config.model,
                effortLevel: config.effortLevel,
                ...(config.accountId ? { accountId: config.accountId } : {}),
                accountAutoSelected: config.accountAutoSelected || undefined,
                status: 'initializing' as const,
                // Setup drafts should not carry into the live SDK composer.
                // If they remain on the session while SdkView mounts, the prompt input
                // can briefly hydrate with the setup prompt and then get cleared by
                // sendPrompt(), leaving textarea sizing out of sync.
                draftPrompt: undefined,
                draftImages: undefined,
                setupRepoPath: undefined,
                setupWorktreeMode: undefined,
                setupWorktreePath: undefined,
                // Pre-populate createdBranch from worktree creation so the header shows the correct
                // branch immediately, without waiting for (or being overwritten by) the git query.
                ...(config.createdBranch ? { createdBranch: config.createdBranch } : {}),
              }
            : s
        )
      );

      try {
        const finalSystemPrompt = config.systemPrompt;

        await this.ensureSidecarStarted();

        const unlisteners = await setupEventListeners(id);
        listeners.set(id, unlisteners);

        const finalModel = config.model;
        const finalEffort = config.effortLevel;
        const finalProvider = normalizeSdkProvider(config.provider, finalModel);

        await registerSessionWithBackend(
          id,
          config.cwd,
          finalModel,
          finalEffort,
          finalSystemPrompt,
          null,
          null,
          finalProvider,
          session.forkFromSdkSessionId,
          session.forkAtMessageUuid,
          undefined
        );
        await syncSessionBranchMetadata(id, config.cwd);

        const currentSettings = get(settings);
        const resolvedModel = resolveModelForApi(finalModel, currentSettings.enabled_models);
        usageStats.trackSession('sdk', resolvedModel, config.cwd);

        update(sessions => sessions.map(s => s.id === id ? { ...s, status: 'idle' as const } : s));

        if (config.worktreePostSetup) {
          const { repoPath, copyFiles, postCreateCommands } = config.worktreePostSetup;
          const totalSteps = copyFiles.length + postCreateCommands.length;
          if (totalSteps > 0) {
            let tsCounter = Date.now();
            const appendMsg = (msg: SdkMessage) => update(sessions => sessions.map(s => s.id === id ? { ...s, messages: [...s.messages, msg] } : s));
            appendMsg({ type: 'notification', content: `Setting up worktree (${totalSteps} step${totalSteps > 1 ? 's' : ''})...`, timestamp: tsCounter++ });
            try {
              const results = await invoke<{ description: string; success: boolean; output: string | null }[]>('run_worktree_post_setup', {
                repoPath, worktreePath: config.cwd, copyFiles, postCreateCommands,
              });
              for (const r of results) {
                const icon = r.success ? '✓' : '✗';
                const msg = r.output ? `${icon} ${r.description}: ${r.output}` : `${icon} ${r.description}`;
                appendMsg({ type: 'notification', content: msg, timestamp: tsCounter++ });
              }
            } catch (err) {
              appendMsg({ type: 'error', content: `Worktree post-setup failed: ${err}`, timestamp: tsCounter++ });
            }
          }
        }

        if (config.prompt.trim() || (config.images && config.images.length > 0)) {
          await this.sendPrompt(id, config.prompt, config.images);
        }
      } catch (error) {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? { ...s, status: 'error' as const, messages: [...s.messages, { type: 'error' as const, content: String(error), timestamp: Date.now() }] }
              : s
          )
        );
      }
    },

    cancelSetupSession(id: string): void {
      update(sessions => sessions.filter(s => s.id !== id || s.status !== 'setup'));
      panes.clearSession(id);
    },

    createPendingTranscriptionSession(model: string, effortLevel: EffortLevel, provider?: SdkProvider): string {
      const id = crypto.randomUUID();
      const resolvedProvider = normalizeSdkProvider(provider, model);

      const session: SdkSession = {
        id,
        cwd: '',
        model,
        provider: resolvedProvider,
        effortLevel: modelSupportsEffort(model) ? effortLevel : null,
        messages: [],
        status: 'pending_transcription',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        accumulatedDurationMs: 0,
        pendingTranscription: { status: 'recording', audioVisualizationHistory: [], recordingStartedAt: Date.now() },
      };

      update(sessions => [...sessions, session]);
      return id;
    },

    updatePendingTranscription(id: string, updates: Partial<PendingTranscriptionInfo>): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id || !s.pendingTranscription) return s;

          let finalUpdates = { ...updates };
          if (updates.status && updates.status !== 'recording' && s.pendingTranscription.status === 'recording' && s.pendingTranscription.recordingStartedAt) {
            finalUpdates.recordingDurationMs = Date.now() - s.pendingTranscription.recordingStartedAt;
          }

          return { ...s, pendingTranscription: { ...s.pendingTranscription, ...finalUpdates } };
        })
      );
    },

    setRecommendations(id: string, options: { modelRecommendation?: { modelId: string; reasoning: string; effortLevel?: string; thinkingLevel?: string; complexity?: number }; repoRecommendation?: { repoIndex: number; repoName: string; reasoning: string; confidence: string }; transcript?: string }): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id) return s;
          const existingPending = s.pendingTranscription;
          return {
            ...s,
            pendingTranscription: {
              status: existingPending?.status ?? 'processing' as PendingTranscriptionStatus,
              ...existingPending,
              ...(options.transcript && { transcript: options.transcript }),
              ...(options.modelRecommendation && { modelRecommendation: options.modelRecommendation }),
              ...(options.repoRecommendation && { repoRecommendation: options.repoRecommendation }),
            },
          };
        })
      );
    },

    addAudioVisualizationSnapshot(id: string, data: number[]): void {
      update(sessions =>
        sessions.map(s =>
          s.id === id && s.pendingTranscription
            ? {
                ...s,
                pendingTranscription: {
                  ...s.pendingTranscription,
                  audioVisualizationHistory: [...(s.pendingTranscription.audioVisualizationHistory || []), data].slice(-100),
                },
              }
            : s
        )
      );
    },

    storeAudioData(id: string, audioData: Uint8Array): void {
      update(sessions =>
        sessions.map(s =>
          s.id === id && s.pendingTranscription
            ? { ...s, pendingTranscription: { ...s.pendingTranscription, audioData } }
            : s
        )
      );
    },

    /** Attach a failed follow-up recording to a live session (retriable in place). */
    setFailedRecording(id: string, info: FailedRecording): void {
      update(sessions =>
        sessions.map(s => (s.id === id ? { ...s, failedRecording: info } : s))
      );
    },

    /** Clear a session's failed follow-up recording (after retry success or discard). */
    clearFailedRecording(id: string): void {
      update(sessions =>
        sessions.map(s => (s.id === id ? { ...s, failedRecording: undefined } : s))
      );
    },

    async completePendingTranscription(id: string, cwd: string, transcript: string, systemPrompt?: string, pendingRepoSelection?: PendingRepoSelection): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      if (!session || session.status !== 'pending_transcription') return;

      if (pendingRepoSelection) {
        update(sessions =>
          sessions.map(s => s.id === id ? { ...s, status: 'pending_repo' as const, pendingRepoSelection, pendingPrompt: transcript } : s)
        );
      } else {
        update(sessions =>
          sessions.map(s => s.id === id ? { ...s, cwd, repoId: resolveRepoId(cwd), status: 'initializing' as const, pendingPrompt: transcript } : s)
        );
        await syncSessionBranchMetadata(id, cwd);

        try {
          await this.initializeSession(id, cwd, session.model, session.effortLevel, systemPrompt, transcript, session.provider);
        } catch (error) {
          update(sessions =>
            sessions.map(s =>
              s.id === id
                ? { ...s, status: 'error' as const, messages: [...s.messages, { type: 'error' as const, content: error instanceof Error ? error.message : 'Failed to initialize session', timestamp: Date.now() }] }
                : s
            )
          );
          throw error;
        }
      }
    },

    cancelPendingTranscription(id: string): void {
      update(sessions => sessions.filter(s => s.id !== id));
      panes.clearSession(id);
    },

    async launchPrepared(id: string, editedPrompt?: string): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      // Accept both a normal prepared session and a queued one (rate-limit or scheduled): the
      // Smart Queue driver dispatches queued sessions through this same path.
      if (!session || (session.status !== 'prepared' && session.status !== 'queued')) return;

      if (!session.cwd) throw new Error('No repository selected for prepared session');

      const prompt = editedPrompt || session.preparedPrompt || '';
      const images = session.preparedImages?.length ? session.preparedImages : undefined;
      if (!prompt && !images) throw new Error('No prompt to send');

      update(sessions =>
        sessions.map(s => s.id === id ? {
          ...s,
          status: 'initializing' as const,
          pendingPrompt: prompt,
          preparedPrompt: undefined,
          preparedImages: undefined,
          preparedRepoRecommendation: undefined,
          queueInfo: null,
        } : s)
      );

      try {
        await this.initializeSession(id, session.cwd, session.model, session.effortLevel, session.preparedSystemPrompt, prompt, session.provider, images);
      } catch (error) {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? { ...s, status: 'error' as const, messages: [...s.messages, { type: 'error' as const, content: error instanceof Error ? error.message : 'Failed to launch prepared session', timestamp: Date.now() }] }
              : s
          )
        );
        throw error;
      }
    },

    /**
     * Turn an in-flight `pending_transcription` session into an editable `setup` draft: the
     * transcript becomes the setup-view prompt draft and the session opens in the New Session
     * view with full controls (model/effort/repo/worktree/schedule). Any recording screenshots
     * are carried over as draft images. This is the "prepare"/draft entry point for voice and
     * selection recordings (replacing the old prepared-session panel).
     */
    setupFromPending(id: string, config: { prompt: string; cwd: string; images?: SdkImageContent[] }): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id) return s;
          const carriedImages = (config.images && config.images.length > 0)
            ? config.images
            : s.pendingTranscription?.screenshots;
          return {
            ...s,
            status: 'setup' as const,
            cwd: config.cwd,
            setupRepoPath: config.cwd || undefined,
            setupWorktreeMode: s.setupWorktreeMode ?? 'main',
            repoId: config.cwd ? resolveRepoId(config.cwd) : s.repoId,
            draftPrompt: config.prompt,
            draftImages: carriedImages && carriedImages.length > 0 ? carriedImages : undefined,
            pendingTranscription: undefined,
          };
        })
      );
      if (config.cwd) void syncSessionBranchMetadata(id, config.cwd);
      debouncedSave();
    },

    createPendingRepoSession(model: string, effortLevel: EffortLevel, pendingRepoSelection: PendingRepoSelection, provider?: SdkProvider): string {
      const id = crypto.randomUUID();
      const resolvedProvider = normalizeSdkProvider(provider, model);

      const session: SdkSession = {
        id,
        cwd: '',
        model,
        provider: resolvedProvider,
        effortLevel,
        messages: [],
        status: 'pending_repo',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        accumulatedDurationMs: 0,
        pendingRepoSelection,
        pendingPrompt: pendingRepoSelection.transcript,
      };

      update(sessions => [...sessions, session]);
      return id;
    },

    createPendingRepoFromExisting(id: string, prompt: string, pendingRepoSelection: PendingRepoSelection): void {
      update(sessions =>
        sessions.map(s => s.id === id ? { ...s, status: 'pending_repo' as const, pendingRepoSelection, pendingPrompt: prompt } : s)
      );
    },

    createInitializingSession(cwd: string, model: string, effortLevel: EffortLevel, pendingPrompt: string, provider?: SdkProvider): string {
      const id = crypto.randomUUID();
      const resolvedProvider = normalizeSdkProvider(provider, model);

      const session: SdkSession = {
        id,
        cwd,
        repoId: resolveRepoId(cwd),
        model,
        provider: resolvedProvider,
        effortLevel,
        messages: [],
        status: 'initializing',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        accumulatedDurationMs: 0,
        pendingPrompt,
      };

      update(sessions => [...sessions, session]);
      void syncSessionBranchMetadata(id, cwd);
      return id;
    },

    async completeRepoSelection(id: string, cwd: string, systemPrompt?: string, cleanedTranscript?: string): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      if (!session || session.status !== 'pending_repo') return;

      const pendingPrompt = cleanedTranscript || session.pendingPrompt;

      update(sessions =>
        sessions.map(s => s.id === id ? { ...s, cwd, repoId: resolveRepoId(cwd), status: 'initializing' as const, pendingRepoSelection: undefined, pendingPrompt } : s)
      );
      await syncSessionBranchMetadata(id, cwd);

      try {
        await this.initializeSession(id, cwd, session.model, session.effortLevel, systemPrompt, pendingPrompt, session.provider);
      } catch (error) {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? { ...s, status: 'error' as const, messages: [...s.messages, { type: 'error' as const, content: error instanceof Error ? error.message : 'Failed to initialize session', timestamp: Date.now() }] }
              : s
          )
        );
        throw error;
      }
    },

    async initializeSession(id: string, cwd: string, model: string, effortLevel: EffortLevel, systemPrompt?: string, pendingPrompt?: string, provider?: SdkProvider, pendingImages?: SdkImageContent[]): Promise<void> {
      const hasPendingImages = !!pendingImages && pendingImages.length > 0;
      const sessionForInit = get({ subscribe }).find(s => s.id === id);
      const sessionProvider = provider ?? sessionForInit?.provider ?? getProviderForModel(model);
      let sessionAccountId = sessionForInit?.accountId;
      // Pace auto-select: pin the account before the queue gate (see startSetupSession).
      if (!sessionAccountId && isPaceAutoSelectEnabled()) {
        sessionAccountId = pickAccountIdForRepo(
          get(settings).accounts,
          findRepoById(get(repos).list, resolveRepoId(cwd)),
          sessionProvider === 'openai' ? 'OpenAI' : 'Claude',
        );
        const pinned = sessionAccountId;
        update(sessions => sessions.map(s => (s.id === id ? { ...s, accountId: pinned, accountAutoSelected: true } : s)));
      }

      // Smart Queue (first-launch gate): only a prompt-bearing launch consumes the rate limit, so
      // only defer when there is a pending prompt. Park as `queued` (prompt on prepared fields) so
      // launchPrepared can dispatch it later, then return before registering/sending.
      if (((pendingPrompt && pendingPrompt.trim().length > 0) || hasPendingImages) && shouldQueue(sessionProvider, sessionAccountId)) {
        const { window: rlWindow, resetsAt } = providerExhaustion(sessionProvider, sessionAccountId);
        const queuedAt = Date.now();
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? {
                  ...s,
                  cwd,
                  repoId: resolveRepoId(cwd),
                  model,
                  effortLevel,
                  provider: sessionProvider,
                  status: 'queued' as const,
                  preparedPrompt: pendingPrompt,
                  preparedImages: hasPendingImages ? pendingImages : undefined,
                  preparedSystemPrompt: systemPrompt,
                  pendingPrompt: undefined,
                  queueInfo: { reason: 'rate_limit' as const, provider: sessionProvider, window: rlWindow, queuedAt, targetStartAt: resetsAt },
                }
              : s
          )
        );
        void syncSessionBranchMetadata(id, cwd);
        debouncedSave();
        return;
      }

      await this.ensureSidecarStarted();

      const unlisteners = await setupEventListeners(id);
      listeners.set(id, unlisteners);

      const currentSettings = get(settings);
      const resolvedModel = resolveModelForApi(model, currentSettings.enabled_models);
      if (resolvedModel !== model) {
        update(sessions => sessions.map(s => s.id === id ? { ...s, model: resolvedModel } : s));
      }

      await registerSessionWithBackend(id, cwd, resolvedModel, effortLevel, systemPrompt, undefined, undefined, provider);
      await syncSessionBranchMetadata(id, cwd);
      usageStats.trackSession('sdk', resolvedModel, cwd);

      if (pendingPrompt || hasPendingImages) {
        await this.sendPrompt(id, pendingPrompt ?? '', pendingImages);
      } else {
        update(sessions => sessions.map(s => s.id === id ? { ...s, status: 'idle' as const, pendingPrompt: undefined } : s));
      }
    },

    /**
     * Smart Queue ("Send on next reset"): from a live/active session, queue a follow-up turn to
     * fire on the next 5h/7d window reset instead of sending it now. Pushes the user message to the
     * transcript (so the queued turn is visible, like a normal send) but does NOT invoke the backend;
     * the turn is parked in `parkedTurns` with reason 'scheduled'. The driver re-sends it at the
     * window boundary via `continueRateLimited` (which is prompt-agnostic and handles it unchanged).
     */
    async queueTurnForWindow(id: string, prompt: string, images: SdkImageContent[] | undefined, window: QueueWindow, action?: 'compact'): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();
      if (!session) return;

      const provider = session.provider ?? getProviderForModel(session.model);
      const targetStartAt = nextWindowResetAt(provider, window, session.accountId);
      const now = Date.now();
      const turnId = newParkedTurnId();

      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                // Status is deliberately left untouched: parking a turn says nothing about
                // the session's current query. Forcing 'idle' while one is actually running
                // would hide the stream in the UI and make the session look free to the
                // 'after_sessions' scope check, firing sibling turns early.
                lastActivityAt: now,
                messages: [...s.messages, { type: 'user' as const, content: prompt, images, queued: 'reset_5h' as const, queuedTurnId: turnId, timestamp: now }],
                parkedTurns: [
                  ...parkedTurnsOf(s),
                  {
                    id: turnId,
                    reason: 'scheduled' as const,
                    provider,
                    window,
                    targetStartAt,
                    resetsAt: targetStartAt,
                    prompt,
                    images,
                    action,
                    queuedAt: now,
                  },
                ],
              }
            : s
        )
      );
      debouncedSave(id);
    },

    /**
     * Native scheduling ("Send at a time…"): from a live/active session, park a follow-up turn
     * until an arbitrary wall-clock instant instead of a usage-window boundary. Identical
     * bookkeeping to queueTurnForWindow — the turn is parked in `parkedTurns` with reason
     * 'scheduled' and the ghost user message is pushed to the transcript — except that the
     * target is the caller's `at` with NO `resetsAt` and NO `window` (there is no usage window
     * involved). The Smart Queue's `scheduled` branch fires it via `continueRateLimited` once
     * `now` passes `targetStartAt`.
     */
    async queueTurnAtTime(id: string, prompt: string, images: SdkImageContent[] | undefined, at: number, action?: 'compact'): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();
      if (!session) return;

      const provider = session.provider ?? getProviderForModel(session.model);
      const now = Date.now();
      const turnId = newParkedTurnId();

      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                // Status left untouched — see queueTurnForWindow.
                lastActivityAt: now,
                messages: [...s.messages, { type: 'user' as const, content: prompt, images, queued: 'at_time' as const, queuedTurnId: turnId, timestamp: now }],
                parkedTurns: [
                  ...parkedTurnsOf(s),
                  {
                    id: turnId,
                    reason: 'scheduled' as const,
                    provider,
                    targetStartAt: at,
                    prompt,
                    images,
                    action,
                    queuedAt: now,
                  },
                ],
              }
            : s
        )
      );
      debouncedSave(id);
    },

    /**
     * Smart Queue ("Send when worktree is idle" / "Send when this session is idle"): from a live
     * session, park a follow-up turn until the waited-on scope goes idle — for 'worktree' that's
     * every session in the same repo+worktree (same cwd) including this one; for 'session' just
     * this session's own running query. If already idle, this is just a normal send. Unlike
     * queueTurnForWindow, the session's own status is left untouched: a still-running query on
     * this session keeps the scope busy, so the parked turn fires right after it completes
     * instead of interrupting it.
     *
     * `opts` is passed through to `sendPrompt` (send-time notice, sender); when the turn
     * parks, the notice is folded into the parked prompt and the sender goes on the ghost.
     */
    async queueTurnAfterSessions(
      id: string,
      prompt: string,
      images?: SdkImageContent[],
      scope: AfterSessionsScope = 'worktree',
      action?: 'compact',
      opts?: { systemNotice?: string; sentBy?: MessageSender },
    ): Promise<void> {
      const sessions = get({ subscribe });
      const session = sessions.find(s => s.id === id);
      if (!session) return;

      // Nothing to wait for (own session included) — run immediately. Turns already
      // parked on this session count as something to wait for, as do other worktree-idle
      // items already waiting in this worktree: sending now would jump the queue.
      if (
        parkedTurnsOf(session).length === 0 &&
        (scope === 'session' ||
          (!hasBusySessionsInScope(sessions, session.cwd, id) && worktreeIdleQueue(sessions, session.cwd).length === 0)) &&
        session.status !== 'querying' &&
        session.status !== 'initializing'
      ) {
        if (action === 'compact') await this.compactSession(id);
        else await this.sendPrompt(id, prompt, images, opts);
        return;
      }

      const provider = session.provider ?? getProviderForModel(session.model);
      const now = Date.now();
      const turnId = newParkedTurnId();
      const notice = opts?.systemNotice?.trim();
      update(list =>
        list.map(s =>
          s.id === id
            ? {
                ...s,
                lastActivityAt: now,
                messages: [...s.messages, { type: 'user' as const, content: prompt, images, queued: scope === 'session' ? ('session_idle' as const) : ('repo_idle' as const), queuedTurnId: turnId, ...(opts?.sentBy ? { sentBy: opts.sentBy } : {}), timestamp: now }],
                parkedTurns: [
                  ...parkedTurnsOf(s),
                  {
                    id: turnId,
                    reason: 'after_sessions' as const,
                    provider,
                    scope,
                    // The ghost shows the bare prompt; the agent gets the notice with it.
                    prompt: notice ? `${notice}\n\n${prompt}` : prompt,
                    images,
                    action,
                    queuedAt: now,
                  },
                ],
              }
            : s
        )
      );
      debouncedSave(id);
    },

    /**
     * Queue a validation run as a parked turn, so it waits in line with queued messages,
     * shows a ghost bubble, and survives restart. `label` is the ghost's text. For
     * 'reset_5h' the boundary is the reviewer's provider/account window (it's the
     * reviewer that spends usage), not the session's. Always parks — even when idle —
     * so the Smart Queue fires it in FIFO order with anything already queued.
     */
    queueValidation(
      id: string,
      label: string,
      validation: QueuedValidation,
      timing: QueuedValidationTiming,
      reviewer: { provider: SdkProvider; accountId?: string },
    ): void {
      const session = get({ subscribe }).find(s => s.id === id);
      if (!session) return;

      const provider = session.provider ?? getProviderForModel(session.model);
      const now = Date.now();
      const turnId = newParkedTurnId();
      let turn: RateLimitedState;
      let queued: NonNullable<SdkMessage['queued']>;
      if (typeof timing === 'object') {
        turn = { id: turnId, reason: 'scheduled', provider, targetStartAt: timing.at, prompt: label, queuedAt: now };
        queued = 'at_time';
      } else if (timing === 'reset_5h') {
        const targetStartAt = nextWindowResetAt(reviewer.provider, '5h', reviewer.accountId) ?? now;
        turn = { id: turnId, reason: 'scheduled', provider, window: '5h', targetStartAt, resetsAt: targetStartAt, prompt: label, queuedAt: now };
        queued = 'reset_5h';
      } else {
        const scope: AfterSessionsScope = timing === 'session_idle' ? 'session' : 'worktree';
        turn = { id: turnId, reason: 'after_sessions', provider, scope, prompt: label, queuedAt: now };
        queued = timing;
      }
      turn = { ...turn, action: 'validate', validation };

      update(list =>
        list.map(s =>
          s.id === id
            ? {
                ...s,
                lastActivityAt: now,
                messages: [...s.messages, { type: 'user' as const, content: label, queued, queuedTurnId: turnId, timestamp: now }],
                parkedTurns: [...parkedTurnsOf(s), turn],
              }
            : s
        )
      );
      debouncedSave(id);
    },

    /**
     * A parked validation turn is firing: drop it from the queue and swap its ghost
     * bubble for a notification marking where the run started in the transcript.
     */
    releaseValidationTurn(id: string, turnId: string, note: string): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id) return s;
          const turn = parkedTurnsOf(s).find(t => t.id === turnId);
          if (!turn) return s;
          const ghost = findParkedGhostMessage(s.messages, turn);
          return {
            ...s,
            parkedTurns: parkedTurnsOf(s).filter(t => t.id !== turnId),
            messages: [
              ...s.messages.filter(m => m !== ghost),
              { type: 'notification' as const, content: note, timestamp: Date.now() },
            ],
          };
        })
      );
      debouncedSave(id);
    },

    /** Append an informational notification to a session's transcript. */
    addNotification(id: string, content: string): void {
      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? { ...s, messages: [...s.messages, { type: 'notification' as const, content, timestamp: Date.now() }] }
            : s
        )
      );
      debouncedSave(id);
    },

    /**
     * Smart Queue: send a parked pending turn WITHOUT duplicating the user message
     * (it's already in the transcript). Used by the "Continue now" button and the drain driver.
     * `turnId` picks one of possibly several parked turns; omitted = the oldest.
     * Re-stashes the in-flight turn so a fresh mid-run rejection can recover it. If the provider
     * is still exhausted, the query will be rejected again and re-parked as a rate-limit turn.
     */
    async continueRateLimited(id: string, turnId?: string, automatic = false): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();
      if (!session) return;
      const rl = turnId
        ? parkedTurnsOf(session).find(t => t.id === turnId)
        : primaryParkedTurn(session);
      if (!rl) return;
      // The Smart Queue only dispatches into an idle session. A manual "Send now" may also
      // go into a querying one: a text turn is stream-injected like any send during a run,
      // and a compaction is fine once the agent's own turn has ended and the session is only
      // waiting on background agents/commands (completionDeferred) — but not mid-turn.
      const blocked = (s: SdkSession) =>
        s.status === 'initializing' ||
        (s.status === 'querying' && (automatic || (rl.action === 'compact' && !s.completionDeferred)));
      if (blocked(session)) return;
      /** Drop just this turn from the session's parked queue, leaving the others. */
      const withoutTurn = (s: SdkSession) => parkedTurnsOf(s).filter(t => t.id !== rl.id);

      // A parked validation starts a run (headless reviewers — the session's own agent
      // process isn't needed). Dynamic import: validation.ts imports this store.
      if (rl.action === 'validate') {
        const { dispatchQueuedValidation } = await import('./validation');
        await dispatchQueuedValidation(id, rl);
        return;
      }

      await this.ensureSessionLive(id);
      // Restoration can await process startup. Cancellation, a manual send, or
      // another continuation may have won in the meantime.
      const restored = get({ subscribe }).find(s => s.id === id);
      if (!restored || !parkedTurnsOf(restored).some(t => t.id === rl.id) || blocked(restored)) return;
      if (automatic && rl.reason === 'rate_limit' &&
          (!get(settings).queue.enabled || (rl.retryAttempts ?? 0) >= MAX_USAGE_LIMIT_RETRIES)) return;
      // Same as sendPrompt: a new turn supersedes a deferred completion. Background tasks
      // are kept (they keep running and showing across turns).
      cancelDeferredFinalize(id);
      const newTurnReset = { liveSubagentIds: [] as string[], completionDeferred: false };
      const prompt = rl.continuation ? USAGE_LIMIT_CONTINUATION : rl.prompt;
      const images = rl.continuation ? null : rl.images ?? null;

      // A parked compaction fires through the provider-correct compact path
      // (Codex uses a dedicated RPC), not as a text turn. Drop the ghost flag so
      // the "/compact" marker renders as a normal turn, then delegate.
      if (rl.action === 'compact') {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? {
                  ...s,
                  parkedTurns: withoutTurn(s),
                  messages: releaseQueuedToEnd(s.messages, rl),
                }
              : s
          )
        );
        // compactSession pushes its own "/compact" marker for Codex; for Claude
        // it sends the slash command as a turn. Either way the ghost we just
        // un-flagged stands in, so route through the raw provider action here.
        const provider = rl.provider;
        if (provider === 'openai') {
          update(sessions => sessions.map(s => s.id === id ? { ...s, ...newTurnReset, status: 'querying' as const, lastActivityAt: Date.now() } : s));
          try {
            await invoke('compact_sdk_session', { id });
          } catch (error) {
            update(sessions =>
              sessions.map(s =>
                s.id === id
                  ? { ...s, status: 'error' as const, messages: [...s.messages, { type: 'error' as const, content: String(error), timestamp: Date.now() }] }
                  : s
              )
            );
            throw error;
          }
        } else {
          // Claude: '/compact' is a valid slash command sent as a normal turn.
          update(sessions => sessions.map(s => s.id === id ? { ...s, ...newTurnReset, status: 'querying' as const, lastActivityAt: Date.now(), inFlightPrompt: '/compact', inFlightImages: null } : s));
          try {
            await invoke('send_sdk_prompt', { id, prompt: '/compact', images: null });
          } catch (error) {
            update(sessions =>
              sessions.map(s =>
                s.id === id
                  ? { ...s, status: 'error' as const, inFlightPrompt: null, inFlightImages: null, messages: [...s.messages, { type: 'error' as const, content: String(error), timestamp: Date.now() }] }
                  : s
              )
            );
            throw error;
          }
        }
        return;
      }

      update(sessions =>
        sessions.map(s =>
          s.id === id
            ? {
                ...s,
                ...newTurnReset,
                status: 'querying' as const,
                lastActivityAt: Date.now(),
                parkedTurns: withoutTurn(s),
                // The parked ghost turn is now sending — drop the queued flag AND
                // move it to the end with a fresh timestamp. While parked it was
                // pinned to the bottom of the transcript, but in the array it can be
                // buried mid-stream (streamed assistant text/tools appended after it
                // while the scope stayed busy). buildRenderItems orders by array
                // position, so re-appending keeps it at the bottom where the user
                // last saw it instead of snapping back to its original slot.
                messages: rl.continuation
                  ? [...s.messages, { type: 'notification' as const, content: 'Continuing after the usage limit.', timestamp: Date.now() }]
                  : releaseQueuedToEnd(s.messages, rl),
                inFlightPrompt: prompt,
                inFlightImages: images,
                stopRequestedAt: undefined,
                rateLimitCancelled: false,
                rateLimitRetryAttempts: automatic ? (rl.retryAttempts ?? 0) + 1 : 0,
                rateLimitRetryMessageOffset: s.messages.length,
              }
            : s
        )
      );

      try {
        debouncedSave(id);
        await invoke('send_sdk_prompt', { id, prompt, images });
      } catch (error) {
        update(sessions =>
          sessions.map(s =>
            s.id === id
              ? { ...s, status: 'error' as const, inFlightPrompt: null, inFlightImages: null, messages: [...s.messages, { type: 'error' as const, content: String(error), timestamp: Date.now() }] }
              : s
          )
        );
        throw error;
      }
    },

    /**
     * Smart Queue: cancel a parked pending turn. `turnId` picks one of possibly several;
     * omitted = the oldest.
     * - For a user-deferred turn (`reason === 'scheduled'` or `'after_sessions'`), the user
     *   message was pushed but never sent — remove its ghost bubble (paired by turn id, with
     *   the legacy trailing prompt-match fallback, so a real turn is never deleted).
     * - For a rate-limit turn (`reason === 'rate_limit'`, a real turn that got rejected mid-run),
     *   leave the transcript untouched — just drop the parked turn.
     */
    clearRateLimited(id: string, turnId?: string): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id) return s;
          const rl = turnId ? parkedTurnsOf(s).find(t => t.id === turnId) : primaryParkedTurn(s);
          if (!rl) return s;
          let messages = s.messages;
          if (rl.reason !== 'rate_limit') {
            // Drop this turn's ghost bubble. It may be buried mid-transcript (a still-running
            // turn keeps appending after it), so remove it by identity rather than assuming
            // it's the trailing message.
            const ghost = findParkedGhostMessage(messages, rl);
            if (ghost) messages = messages.filter(m => m !== ghost);
          }
          return {
            ...s,
            parkedTurns: parkedTurnsOf(s).filter(t => t.id !== rl.id),
            rateLimitCancelled: rl.interrupted || (rl.reason === 'rate_limit' && s.status !== 'querying')
              ? true : s.rateLimitCancelled,
            messages,
          };
        })
      );
      debouncedSave(id);
    },

    /**
     * Smart Queue "Remove from queue": revert ANY `queued` session (scheduled OR rate-limit) back
     * to an editable `setup` draft, clearing queueInfo. The baked prompt is restored as the
     * setup-view draft prompt so the user lands back in the New Session view to edit or re-launch.
     */
    unschedule(id: string): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id || s.status !== 'queued') return s;
          return {
            ...s,
            status: 'setup' as const,
            draftPrompt: s.preparedPrompt ?? s.draftPrompt,
            draftImages: s.preparedImages ?? s.draftImages,
            setupRepoPath: s.cwd || s.setupRepoPath,
            setupWorktreeMode: s.setupWorktreeMode ?? 'main',
            preparedPrompt: undefined,
            preparedImages: undefined,
            preparedSystemPrompt: undefined,
            preparedRepoRecommendation: undefined,
            queueInfo: null,
          };
        })
      );
      debouncedSave(id);
    },

    updateStatus(id: string, status: SdkSession['status']): void {
      update(sessions => sessions.map(s => s.id === id ? { ...s, status } : s));
    },

    async refreshSessionBranch(id: string): Promise<void> {
      const session = get({ subscribe }).find(s => s.id === id);
      if (!session) return;
      await syncSessionBranchMetadata(id, session.cwd);
    },

    // AskUserQuestion methods
    updateAskUserAnswer(id: string, answer: PlanningAnswer): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id || !s.askUserQuestion) return s;
          const existingIndex = s.askUserQuestion.answers.findIndex(
            a => a.questionIndex === answer.questionIndex
          );
          const newAnswers = [...s.askUserQuestion.answers];
          if (existingIndex >= 0) {
            newAnswers[existingIndex] = answer;
          } else {
            newAnswers.push(answer);
          }
          return { ...s, askUserQuestion: { ...s.askUserQuestion, answers: newAnswers } };
        })
      );
    },

    setAskUserQuestionIndex(id: string, index: number): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id || !s.askUserQuestion) return s;
          return {
            ...s,
            askUserQuestion: {
              ...s.askUserQuestion,
              currentQuestionIndex: Math.max(0, Math.min(index, s.askUserQuestion.questions.length - 1)),
            },
          };
        })
      );
    },

    async submitAskUserAnswers(id: string): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      if (!session?.askUserQuestion) throw new Error('No pending AskUserQuestion');

      // Build answers map: question text -> selected label(s), per SDK AskUserQuestionOutput format
      const answers: Record<string, string> = {};
      for (const answer of session.askUserQuestion.answers) {
        const question = session.askUserQuestion.questions[answer.questionIndex];
        if (!question) continue;

        const parts: string[] = [];
        for (const optIdx of answer.selectedOptions) {
          const opt = question.options[optIdx];
          if (opt) parts.push(opt.label);
        }
        if (answer.textInput) {
          parts.push(answer.textInput);
        }
        answers[question.question] = parts.join(', ');
      }

      // A question restored after a restart has no live canUseTool promise to resolve —
      // the sidecar that raised it is gone, and `answer_ask_user_question` would be a
      // silent no-op. Resume the session with the answers as a normal prompt instead.
      const isStale = session.askUserQuestion.stale === true;
      this.clearAskUserQuestion(id);

      if (isStale) {
        const body = Object.entries(answers)
          .map(([question, answer]) => `Q: ${question}\nA: ${answer || '(no answer)'}`)
          .join('\n\n');
        await this.sendPrompt(
          id,
          `Answering the question you asked before the app restarted (the AskUserQuestion tool call was interrupted, so here are the answers as a message):\n\n${body}`
        );
        return;
      }

      // Send answers to sidecar via Tauri command (resolves the pending canUseTool callback)
      await invoke('answer_ask_user_question', { id, answers });
    },

    clearAskUserQuestion(id: string): void {
      update(sessions =>
        sessions.map(s => {
          if (s.id !== id) return s;
          return { ...s, askUserQuestion: undefined };
        })
      );
      // Persist the clear so a dismissed/answered question doesn't come back on restart.
      debouncedSave(id);
    },

    // --- Plan Approval (ExitPlanMode interception) ---

    async approvePlan(id: string, feedback?: string): Promise<void> {
      console.log(`[sdkSessions] Approving plan (session: ${id}, feedback: ${feedback ? 'yes' : 'no'})`);
      this.clearPlanApproval(id);
      await invoke('answer_plan_approval', { id, action: 'approve', feedback: feedback ?? null });
    },

    async approvePlanNewSession(id: string): Promise<void> {
      let session: SdkSession | undefined;
      subscribe(sessions => { session = sessions.find(s => s.id === id); })();

      this.clearPlanApproval(id);
      // Allow ExitPlanMode so the planning session completes cleanly
      await invoke('answer_plan_approval', { id, action: 'approve_new_session', feedback: null });

      // Mark planning session as done
      update(sessions => sessions.map(s =>
        s.id === id ? { ...s, status: 'done' as const } : s
      ));

      if (!session) return;

      // Spawn a fresh session in the same workspace and ask Claude to implement
      // whatever plan it wrote during the planning conversation.
      const implementationId = await this.createSession(session.cwd, session.model, session.effortLevel);
      const fallbackPrompt = `The previous planning session just finished. Please review any plan files or notes created during planning (e.g. PLAN.md, TODO.md, or any file written during the last session), then implement the plan step by step.\n\nFocus on quality and maintainability. Ask if any requirements are unclear.`;
      await this.sendPrompt(implementationId, fallbackPrompt);
    },

    async denyPlan(id: string, feedback: string): Promise<void> {
      console.log(`[sdkSessions] Denying plan (session: ${id})`);
      this.clearPlanApproval(id);
      await invoke('answer_plan_approval', { id, action: 'deny', feedback });
    },

    clearPlanApproval(id: string): void {
      console.log(`[sdkSessions] Clearing plan approval (session: ${id})`);
      update(sessions => sessions.map(s => {
        if (s.id !== id) return s;
        return { ...s, pendingPlanApproval: undefined };
      }));
    },

    /** Answer a pending Codex approval request. `decision` is one of
     *  "accept" | "acceptForSession" | "decline" | "cancel". */
    async answerCodexApproval(id: string, decision: string): Promise<void> {
      const session = get({ subscribe }).find(s => s.id === id);
      const requestId = session?.pendingCodexApproval?.requestId;
      this.clearCodexApproval(id);
      if (requestId === undefined) {
        console.warn(`[sdkSessions] answerCodexApproval: no pending request (session: ${id})`);
        return;
      }
      console.log(`[sdkSessions] Answering Codex approval (session: ${id}, req: ${requestId}, decision: ${decision})`);
      await invoke('answer_codex_approval', { id, requestId, decision });
    },

    clearCodexApproval(id: string): void {
      update(sessions => sessions.map(s => {
        if (s.id !== id) return s;
        return { ...s, pendingCodexApproval: undefined };
      }));
    },

    selectSession(id: string): void {
      activeSdkSessionId.set(id);
    },

    clearSelection(): void {
      activeSdkSessionId.set(null);
    },
  };

  return storeApi;
}

export const activeSdkSessionId = {
  subscribe: focusedPaneSessionId.subscribe,
  set: (id: string | null) => panes.assignToFocusedPane(id),
};

export const sdkSessions = createSdkSessionsStore();

// Only notifies when the active session OBJECT changes (a new id, or an update to that
// session) — not on every event from any of the other sessions.
export const activeSdkSession = distinctStore<SdkSession | null>(
  derived(
    [sdkSessions, activeSdkSessionId],
    ([$sdkSessions, $activeSdkSessionId]) => {
      return $sdkSessions.find(s => s.id === $activeSdkSessionId) || null;
    }
  ),
  null
);

// Most-recently-active-first stack of session ids the user has viewed. Lets a
// close fall back to the session viewed before the one being closed (MRU),
// rather than dropping the user on an empty view or the next list item.
const activationHistory: string[] = [];
activeSdkSessionId.subscribe(id => {
  if (!id) return;
  const existing = activationHistory.indexOf(id);
  if (existing !== -1) activationHistory.splice(existing, 1);
  activationHistory.unshift(id);
});

/**
 * The session to activate after closing `closedId`: the most recently active
 * session that still exists and isn't the one being closed. Returns null when
 * there's no prior session to fall back to. Call this *before* closing the
 * session, while it (and its history entry) still exist.
 */
export function previousActiveSessionId(closedId: string): string | null {
  const live = new Set(get(sdkSessions).map(s => s.id));
  for (const id of activationHistory) {
    if (id !== closedId && live.has(id)) return id;
  }
  return null;
}

interface AppSessionUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalCostUsd: number;
  progressiveInputTokens: number;
  progressiveOutputTokens: number;
}

// Re-summed on every sessions write, but only notifies when a total actually moved — most
// events (text, tool calls) don't touch usage at all.
export const appSessionUsage = distinctStore<AppSessionUsage>(derived(
  sdkSessions,
  ($sdkSessions): AppSessionUsage => {
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheCreationTokens = 0;
    let totalCostUsd = 0;
    let progressiveInputTokens = 0;
    let progressiveOutputTokens = 0;

    for (const session of $sdkSessions) {
      if (session.usage) {
        totalInputTokens += session.usage.totalInputTokens;
        totalOutputTokens += session.usage.totalOutputTokens;
        totalCacheReadTokens += session.usage.totalCacheReadTokens;
        totalCacheCreationTokens += session.usage.totalCacheCreationTokens;
        totalCostUsd += session.usage.totalCostUsd;
        progressiveInputTokens += session.usage.progressiveInputTokens;
        progressiveOutputTokens += session.usage.progressiveOutputTokens;
      }
    }

    return {
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      totalCacheCreationTokens,
      totalCostUsd,
      progressiveInputTokens,
      progressiveOutputTokens,
    };
  }
), {
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheReadTokens: 0,
  totalCacheCreationTokens: 0,
  totalCostUsd: 0,
  progressiveInputTokens: 0,
  progressiveOutputTokens: 0,
}, shallowEqual);
