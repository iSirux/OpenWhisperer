import { invoke } from '@tauri-apps/api/core';
import { derived, get, writable } from 'svelte/store';
import { normalizeScopePath, sdkSessions, type SdkSession } from './sdkSessions';
import { dueChecks, owningWorktree } from '$lib/utils/changedFilesSchedule';

/**
 * Changed-file counts per worktree, for the badges on the repository rail and the session
 * list. The one place that runs `git status` regularly; see `utils/changedFilesSchedule.ts`
 * for which worktree is checked when, and why so few.
 *
 * Nothing is checked while the window isn't focused. What happened meanwhile is remembered
 * and checked when the user comes back.
 */

const TICK_MS = 5_000;
/** How often the worktrees of each repo are listed again (reads files, starts nothing). */
const RELIST_MS = 60_000;
/** Pause between two unhurried checks. */
const SLOW_PAUSE_MS = 250;
/** Opening a repo doesn't check worktrees again that were checked this recently. */
const OPEN_REPO_MIN_AGE_MS = 60_000;

/** Same worktree, same key, whichever way its path is written. */
export const worktreeKey = normalizeScopePath;

const counts = writable<Record<string, number>>({});
/** Worktree keys per repo path. */
const repoWorktrees = writable<Record<string, string[]>>({});

/** Changed files per worktree; look up with `worktreeKey(path)`. */
export const changedFileCounts = { subscribe: counts.subscribe };

/** Changed files per repo path, summed across its worktrees. */
export const repoChangedCounts = derived([counts, repoWorktrees], ([$counts, $worktrees]) => {
  const totals: Record<string, number> = {};
  for (const [repo, keys] of Object.entries($worktrees)) {
    totals[repo] = keys.reduce((sum, key) => sum + ($counts[key] ?? 0), 0);
  }
  return totals;
});

/** Key → path as git or the config writes it. */
const pathByKey = new Map<string, string>();
const checkedAt = new Map<string, number>();
const urgent = new Set<string>();
const inFlight = new Set<string>();
let repoPaths: string[] = [];
let listedKeys: string[] = [];
/** Folders sessions are working in. */
let busyCwds = new Set<string>();

let mounts = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let watchingSessions = false;
let relistedAt = 0;

const isActive = () => mounts > 0 && document.hasFocus();

function toKey(path: string): string {
  const key = worktreeKey(path);
  pathByKey.set(key, path);
  return key;
}

function trackedKeys(): Set<string> {
  const worktrees = get(repoWorktrees);
  return new Set([...repoPaths.flatMap((repo) => worktrees[repo] ?? []), ...listedKeys]);
}

function owners(cwds: Iterable<string>, tracked: ReadonlySet<string>): Set<string> {
  const keys = [...cwds].map((cwd) => owningWorktree(cwd, tracked));
  return new Set(keys.filter((key) => key !== null));
}

async function relist(): Promise<void> {
  relistedAt = Date.now();
  if (repoPaths.length === 0) return;
  try {
    const listed = await invoke<Record<string, string[]>>('list_worktree_paths', { repoPaths });
    const keys = Object.entries(listed).map(([repo, paths]) => [repo, paths.map(toKey)]);
    repoWorktrees.update((known) => ({ ...known, ...Object.fromEntries(keys) }));
  } catch (error) {
    console.warn('[changedFiles] Failed to list worktrees:', error);
  }
}

async function check(key: string): Promise<void> {
  // Cleared first: a session finishing during the check asks for another one.
  urgent.delete(key);
  inFlight.add(key);
  let count = 0;
  try {
    count = await invoke<number>('get_git_changed_count', { repoPath: pathByKey.get(key) ?? key });
  } catch {
    // Not a git folder, or removed: no badge.
  }
  inFlight.delete(key);
  checkedAt.set(key, Date.now());
  counts.update((all) => (all[key] === count ? all : { ...all, [key]: count }));
}

/** The next worktree to check, unless another lane is on it. */
function nextDue(includeSlow: boolean): { key: string; slow: boolean } | null {
  if (!isActive()) return null;
  const tracked = trackedKeys();
  const due = dueChecks(tracked, { now: Date.now(), checkedAt, busy: owners(busyCwds, tracked), urgent });
  const free = (key: string) => !inFlight.has(key);
  const fast = due.fast.find(free);
  if (fast) return { key: fast, slow: false };
  const slow = includeSlow ? due.slow.find(free) : undefined;
  return slow ? { key: slow, slow: true } : null;
}

// Two lanes, so at most two checks at once: one is kept free for worktrees where
// something happened, the other also does the unhurried ones.
const laneRunning = [false, false];

async function runLane(lane: number): Promise<void> {
  if (laneRunning[lane]) return;
  laneRunning[lane] = true;
  try {
    for (let next; (next = nextDue(lane === 1)); ) {
      await check(next.key);
      if (next.slow) await new Promise((resolve) => setTimeout(resolve, SLOW_PAUSE_MS));
    }
  } finally {
    laneRunning[lane] = false;
  }
}

function run(): void {
  void runLane(0);
  void runLane(1);
}

function tick(): void {
  if (!isActive()) return;
  if (Date.now() - relistedAt >= RELIST_MS) void relist().then(run);
  run();
}

/** Called for every session update (many per second while streaming), so it stops early. */
function watchBusy(sessions: SdkSession[]): void {
  const now = new Set<string>();
  for (const s of sessions) {
    if ((s.status === 'querying' || s.status === 'initializing') && s.cwd && s.cwd !== '.') {
      now.add(worktreeKey(s.cwd));
    }
  }
  const finished = [...busyCwds].filter((cwd) => !now.has(cwd));
  const started = [...now].some((cwd) => !busyCwds.has(cwd));
  if (!started && finished.length === 0) return;
  busyCwds = now;
  // List first: the session may work in a worktree created a moment ago.
  void relist().then(() => {
    for (const key of owners(finished, trackedKeys())) urgent.add(key);
    run();
  });
}

export const changedFiles = {
  /** Keep the counts up to date while a view shows them. Returns the stop function. */
  start(): () => void {
    mounts++;
    if (!watchingSessions) {
      // Never stopped: a session finishing while no badge is on screen still counts.
      watchingSessions = true;
      sdkSessions.subscribe(watchBusy);
    }
    if (mounts === 1) {
      timer = setInterval(tick, TICK_MS);
      window.addEventListener('focus', tick);
    }
    tick();
    return () => {
      if (--mounts > 0) return;
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  },

  /** The repos whose worktrees are counted. */
  setRepos(paths: string[]): void {
    const next = paths.filter(Boolean);
    if (next.join('\n') === repoPaths.join('\n')) return;
    repoPaths = next;
    void relist().then(run);
  },

  /** Extra worktrees shown on their own, whichever repo they belong to. */
  setListed(paths: string[]): void {
    listedKeys = paths.map(toKey);
    run();
  },

  /** The user opened this repo: bring its count up to date now. */
  refreshRepo(path: string): void {
    void relist().then(() => {
      for (const key of get(repoWorktrees)[path] ?? []) {
        if (Date.now() - (checkedAt.get(key) ?? 0) >= OPEN_REPO_MIN_AGE_MS) urgent.add(key);
      }
      run();
    });
  },
};
