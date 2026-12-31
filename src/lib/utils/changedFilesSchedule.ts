/**
 * Which worktrees need their changed-file count taken now, for the badges.
 *
 * Every check starts processes, and with a few hundred worktrees "all of them, every
 * 15 s" stuttered the whole PC. So only worktrees where something happens are checked
 * often; the rest wait for a slow pass. Pure logic; the driver is `stores/changedFiles.ts`.
 */

/** Worktrees where a session is working. */
export const BUSY_INTERVAL_MS = 15_000;
/** Every other worktree: only a safety net for changes made from elsewhere. */
export const QUIET_INTERVAL_MS = 30 * 60_000;

export interface CheckState {
  now: number;
  /** When each worktree was last checked. */
  checkedAt: ReadonlyMap<string, number>;
  /** Worktrees where a session is working. */
  busy: ReadonlySet<string>;
  /** Worktrees to check once as soon as possible (a session just finished, the repo was opened). */
  urgent: ReadonlySet<string>;
}

export interface DueChecks {
  /** Something happened here: check right away. */
  fast: string[];
  /** Nothing special: check one at a time, unhurried. */
  slow: string[];
}

/** The due worktrees out of `tracked`, longest-waiting first. */
export function dueChecks(tracked: Iterable<string>, state: CheckState): DueChecks {
  const age = (path: string) => state.now - (state.checkedAt.get(path) ?? -Infinity);
  const fast: string[] = [];
  const slow: string[] = [];
  for (const path of tracked) {
    if (state.urgent.has(path) || (state.busy.has(path) && age(path) >= BUSY_INTERVAL_MS)) fast.push(path);
    else if (age(path) >= QUIET_INTERVAL_MS) slow.push(path);
  }
  const byAge = (a: string, b: string) => {
    const [x, y] = [state.checkedAt.get(a) ?? -Infinity, state.checkedAt.get(b) ?? -Infinity];
    return x === y ? 0 : x - y;
  };
  return { fast: fast.sort(byAge), slow: slow.sort(byAge) };
}

/**
 * The tracked worktree a session in `cwd` works in: `cwd` itself or the closest parent
 * (a session can run in a subfolder, and a worktree can sit inside the main checkout).
 */
export function owningWorktree(cwd: string, tracked: ReadonlySet<string>): string | null {
  for (let path = cwd; path; path = path.slice(0, Math.max(0, path.lastIndexOf('/')))) {
    if (tracked.has(path)) return path;
  }
  return null;
}
