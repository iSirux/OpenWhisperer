/** How long the deferral watchdog waits on a running background Bash command before it gives up. */
export const COMMAND_TASK_MAX_MS = 2 * 60 * 60_000;

/**
 * Whether a deferred completion is only waiting on background Bash commands that are still
 * plausibly running, so the deferral watchdog should re-arm instead of finalizing.
 *
 * A `run_in_background` command emits no events while it runs, so 15 minutes of silence doesn't
 * mean its lifecycle events were lost. Finalizing then fired Done, the completion sound and the
 * AI analysis mid-work, and freed the worktree for `after_sessions` items (9 of 19 watchdog
 * firings in the week to 11-30, e.g. a 31-minute rebuild finalized at minute 15).
 * Subagents do stream events while they work, so any live subagent keeps the old behavior.
 */
export function awaitingRunningCommands(
  liveSubagentCount: number,
  liveTasks: ReadonlyArray<{ kind: string; startedAt: number }>,
  now: number,
  maxMs: number = COMMAND_TASK_MAX_MS
): boolean {
  const tasks = liveTasks.filter(t => t.kind !== 'server');
  return (
    liveSubagentCount === 0 &&
    tasks.length > 0 &&
    tasks.every(t => t.kind === 'command' && now - t.startedAt < maxMs)
  );
}
