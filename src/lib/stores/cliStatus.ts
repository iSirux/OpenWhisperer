/**
 * Live session status for the `ow` CLI (`ow status`, `ow wait`, the status line
 * of `ow send` / `ow stop`).
 *
 * The session files on disk lag the app by a few seconds (debounced autosave) and
 * miss runtime-only state (a pending Codex approval), so the app keeps one small
 * snapshot of every live session in `<inbox dir>/status.json`. It is rewritten
 * whenever a session's state changes (throttled), plus a heartbeat so the CLI can
 * tell a running app from one that crashed; a clean exit removes it
 * (`remove_cli_status` in the backend). Protocol: docs/cli-scheduling-spec.md.
 */

import { invoke } from '@tauri-apps/api/core';
import { get } from 'svelte/store';

import { sdkSessions, parkedTurnsOf, type SdkSession, type SdkMessage } from './sdkSessions';

/** Snapshot format version (the CLI refuses a newer one). */
const STATUS_VERSION = 1;
/** Rewrite at least this often, so the CLI can judge whether the app is alive. */
export const CLI_STATUS_HEARTBEAT_MS = 15_000;
/** Coalesce bursts of changes (streaming) into one write per this interval. */
const WRITE_THROTTLE_MS = 500;
const SNIPPET_CHARS = 160;

/**
 * What a supervising agent needs to know about a session:
 * - `working`: a turn is running (background work it waits for included)
 * - `waiting`: the turn is blocked on the user (question, plan approval, permission)
 * - `idle`: the turn finished; the session waits for its next prompt
 * - `failed`: the last turn ended in an error
 * - `queued`: launched but not started yet (Smart Queue: usage window, schedule, worktree busy)
 * - `draft`: not launched (setup form, prepared, pending transcription/repo choice) — needs the user
 */
export type CliSessionState = 'working' | 'waiting' | 'idle' | 'failed' | 'queued' | 'draft';

export interface CliWaitingFor {
  kind: 'question' | 'plan' | 'permission';
  /** One line: the question, the plan's first line, or the command needing approval. */
  summary: string;
}

export interface CliSessionStatus {
  id: string;
  name: string | null;
  state: CliSessionState;
  /** Raw app status (`querying`, `idle`, …) */
  status: SdkSession['status'];
  waitingFor: CliWaitingFor | null;
  /** Transcript length; the CLI waits until the session file has caught up with it. */
  messageCount: number;
  lastActivityAt: number;
  cwd: string;
  repoId: string | null;
  model: string;
  provider: 'claude' | 'openai';
  /** Parked turns that go out as soon as the session (or its worktree) is idle. */
  pendingTurns: number;
  /** Every parked turn, including ones waiting for a usage reset or a set time. */
  queuedTurns: number;
  /** Background commands/subagents still running (dev servers excluded). */
  backgroundTasks: number;
  /** Why a `queued` session hasn't started: 'rate_limit' | 'scheduled' | 'after_sessions' */
  queueReason: string | null;
  /** Start of the agent's last reply, one line. */
  lastText: string | null;
  /** The last error, one line (state `failed`). */
  lastError: string | null;
}

function oneLine(text: string | undefined, max = SNIPPET_CHARS): string | null {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function lastTopLevel(messages: SdkMessage[], type: SdkMessage['type']): SdkMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === type && !m.parentToolUseId && !m.queued) return m;
  }
  return undefined;
}

function waitingFor(s: SdkSession): CliWaitingFor | null {
  if (s.askUserQuestion) {
    const q = s.askUserQuestion.questions[s.askUserQuestion.currentQuestionIndex] ?? s.askUserQuestion.questions[0];
    return { kind: 'question', summary: oneLine(q?.question) ?? 'a question for the user' };
  }
  if (s.pendingPlanApproval) {
    return { kind: 'plan', summary: oneLine(s.pendingPlanApproval.plan) ?? 'approve the plan' };
  }
  if (s.pendingCodexApproval) {
    const a = s.pendingCodexApproval;
    return {
      kind: 'permission',
      summary: a.kind === 'exec' ? `run: ${oneLine(a.command) ?? 'a command'}` : `apply a file change${a.reason ? ` (${oneLine(a.reason, 80)})` : ''}`,
    };
  }
  return null;
}

function stateOf(s: SdkSession, waiting: CliWaitingFor | null): CliSessionState {
  // A restored (stale) question leaves the session idle but still blocked on the user.
  if (waiting) return 'waiting';
  switch (s.status) {
    case 'querying':
    case 'initializing':
      return 'working';
    case 'queued':
      return 'queued';
    case 'error':
      return 'failed';
    case 'idle':
    case 'done':
      return 'idle';
    default:
      return 'draft';
  }
}

export function cliSessionStatus(s: SdkSession): CliSessionStatus {
  const waiting = waitingFor(s);
  const parked = parkedTurnsOf(s);
  return {
    id: s.id,
    name: s.aiMetadata?.name ?? null,
    state: stateOf(s, waiting),
    status: s.status,
    waitingFor: waiting,
    messageCount: s.messages.length,
    lastActivityAt: s.lastActivityAt,
    cwd: s.cwd,
    repoId: s.repoId ?? null,
    model: s.model,
    provider: s.provider ?? 'claude',
    pendingTurns: parked.filter((t) => t.reason === 'after_sessions' || t.restartResume).length,
    queuedTurns: parked.length,
    backgroundTasks: (s.liveBackgroundTasks ?? []).filter((t) => t.kind !== 'server').length,
    queueReason: s.status === 'queued' ? (s.queueInfo?.reason ?? null) : null,
    lastText: oneLine(lastTopLevel(s.messages, 'text')?.content),
    lastError: s.status === 'error' ? oneLine(lastTopLevel(s.messages, 'error')?.content, 300) : null,
  };
}

let lastWritten = '';
let throttleTimer: ReturnType<typeof setTimeout> | null = null;

function snapshotSessions(): CliSessionStatus[] {
  return get(sdkSessions).map(cliSessionStatus);
}

async function write(sessions: CliSessionStatus[]): Promise<void> {
  try {
    await invoke('write_cli_status', {
      status: {
        version: STATUS_VERSION,
        updatedAt: Date.now(),
        heartbeatMs: CLI_STATUS_HEARTBEAT_MS,
        sessions,
      },
    });
  } catch (error) {
    console.error('[cli-status] Failed to write status:', error);
  }
}

/** Write the snapshot now (the inbox calls this before acking a send/stop/run, so an
 *  immediate `ow wait` already sees the new state). */
export async function flushCliStatus(): Promise<void> {
  if (throttleTimer) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
  const sessions = snapshotSessions();
  lastWritten = JSON.stringify(sessions);
  await write(sessions);
}

function scheduleWrite(): void {
  if (throttleTimer) return;
  throttleTimer = setTimeout(() => {
    throttleTimer = null;
    const sessions = snapshotSessions();
    const json = JSON.stringify(sessions);
    if (json === lastWritten) return;
    lastWritten = json;
    void write(sessions);
  }, WRITE_THROTTLE_MS);
}

let started = false;

/** Start keeping `status.json` current. Idempotent; called with the CLI inbox. */
export function startCliStatus(): () => void {
  if (started) return () => {};
  started = true;
  void flushCliStatus();
  const unsubscribe = sdkSessions.subscribe(() => scheduleWrite());
  const heartbeat = setInterval(() => void flushCliStatus(), CLI_STATUS_HEARTBEAT_MS);
  return () => {
    started = false;
    unsubscribe();
    clearInterval(heartbeat);
    if (throttleTimer) clearTimeout(throttleTimer);
    throttleTimer = null;
  };
}
