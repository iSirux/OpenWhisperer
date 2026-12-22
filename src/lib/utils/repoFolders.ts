// Arrangement of the repository rail: folders, order and drag-and-drop results.
//
// Order lives in the repo list itself and membership in `RepoConfig.folder_id`.
// `tidy` keeps a folder's members contiguous and dissolves folders with fewer
// than two members. Inactive repos keep their folder, but the rail lists them
// separately, so a folder can show fewer repos than it holds.
import type { RepoConfig, RepoFolder } from '$lib/stores/repos';

export interface RailState {
  repos: RepoConfig[];
  folders: RepoFolder[];
}

export type RailItem =
  | { kind: 'repo'; repo: RepoConfig }
  | { kind: 'folder'; folder: RepoFolder; members: RepoConfig[] };

export type RailDrag = { kind: 'repo'; key: string } | { kind: 'folder'; id: string };
export type DropSide = 'before' | 'after';

export type RailDrop =
  /** Onto a loose repo: make a new folder of the two. */
  | { kind: 'group'; key: string }
  /** Into a folder, as its first or last member. */
  | { kind: 'join'; folderId: string; at: 'start' | 'end' }
  /** Next to a repo inside a folder. */
  | { kind: 'member'; folderId: string; key: string; side: DropSide }
  /** Next to a top-level repo or folder. */
  | { kind: 'beside'; anchor: RailDrag; side: DropSide };

export const repoKey = (repo: RepoConfig): string => repo.id ?? repo.path;

const isActive = (repo: RepoConfig) => repo.active !== false;

/** What the rail shows, top to bottom, plus the hidden (inactive) repos. */
export function buildRail(
  repos: RepoConfig[],
  folders: RepoFolder[]
): { items: RailItem[]; hidden: RepoConfig[] } {
  const items: RailItem[] = [];
  const shown = new Map<string, Extract<RailItem, { kind: 'folder' }>>();
  for (const repo of repos) {
    if (!isActive(repo)) continue;
    const folder = folders.find((f) => f.id === repo.folder_id);
    // A folder left with one repo (the other was removed) reads as a loose repo.
    if (!folder || repos.filter((r) => r.folder_id === folder.id).length < 2) {
      items.push({ kind: 'repo', repo });
      continue;
    }
    const existing = shown.get(folder.id);
    if (existing) {
      existing.members.push(repo);
    } else {
      const item = { kind: 'folder' as const, folder, members: [repo] };
      shown.set(folder.id, item);
      items.push(item);
    }
  }
  return { items, hidden: repos.filter((r) => !isActive(r)) };
}

/** Active repos in rail order, including those in collapsed folders (Ctrl+Shift+1..9). */
export function railOrder(repos: RepoConfig[], folders: RepoFolder[]): RepoConfig[] {
  return buildRail(repos, folders).items.flatMap((i) => (i.kind === 'repo' ? [i.repo] : i.members));
}

function withFolder(repo: RepoConfig, folderId: string | undefined): RepoConfig {
  if ((repo.folder_id ?? undefined) === folderId) return repo;
  const { folder_id: _old, ...rest } = repo;
  return folderId ? { ...rest, folder_id: folderId } : rest;
}

function tidy({ repos, folders }: RailState): RailState {
  const kept = folders.filter((f) => repos.filter((r) => r.folder_id === f.id).length >= 2);
  const keptIds = new Set(kept.map((f) => f.id));
  const cleaned = repos.map((r) =>
    r.folder_id && !keptIds.has(r.folder_id) ? withFolder(r, undefined) : r
  );
  const placed = new Set<string>();
  const ordered: RepoConfig[] = [];
  for (const repo of cleaned) {
    if (!repo.folder_id) {
      ordered.push(repo);
    } else if (!placed.has(repo.folder_id)) {
      placed.add(repo.folder_id);
      ordered.push(...cleaned.filter((r) => r.folder_id === repo.folder_id));
    }
  }
  return { repos: ordered, folders: kept };
}

/** Result of dropping `drag` on `drop`; returns `state` itself when nothing can be done. */
export function applyRailDrop(
  state: RailState,
  drag: RailDrag,
  drop: RailDrop,
  newFolder: () => RepoFolder
): RailState {
  const { repos, folders } = tidy(state);
  const isDragged = (r: RepoConfig) =>
    drag.kind === 'repo' ? repoKey(r) === drag.key : r.folder_id === drag.id;
  const moving = repos.filter(isDragged);
  const rest = repos.filter((r) => !isDragged(r));
  if (moving.length === 0) return state;
  // Folders don't nest.
  if (drag.kind === 'folder' && drop.kind !== 'beside') return state;

  const insert = (at: number, folderId: string | undefined, list = rest, all = folders) => {
    const block = drag.kind === 'folder' ? moving : moving.map((r) => withFolder(r, folderId));
    return tidy({ repos: [...list.slice(0, at), ...block, ...list.slice(at)], folders: all });
  };
  const indexOf = (key: string) => rest.findIndex((r) => repoKey(r) === key);
  const folderStart = (id: string) => rest.findIndex((r) => r.folder_id === id);
  const folderEnd = (id: string) => rest.findLastIndex((r) => r.folder_id === id);

  switch (drop.kind) {
    case 'group': {
      const target = indexOf(drop.key);
      if (target < 0) return state;
      const folder = newFolder();
      const list = rest.map((r, i) => (i === target ? withFolder(r, folder.id) : r));
      return insert(target + 1, folder.id, list, [...folders, folder]);
    }
    case 'join': {
      const at = drop.at === 'start' ? folderStart(drop.folderId) : folderEnd(drop.folderId) + 1;
      return folderStart(drop.folderId) < 0 ? state : insert(at, drop.folderId);
    }
    case 'member': {
      const target = indexOf(drop.key);
      if (target < 0) return state;
      return insert(drop.side === 'before' ? target : target + 1, drop.folderId);
    }
    case 'beside': {
      const { anchor, side } = drop;
      const first = anchor.kind === 'repo' ? indexOf(anchor.key) : folderStart(anchor.id);
      const last = anchor.kind === 'repo' ? first : folderEnd(anchor.id);
      return first < 0 ? state : insert(side === 'before' ? first : last + 1, undefined);
    }
  }
}

/** Take a repo out of its folder, leaving it right below. */
export function removeFromFolder(state: RailState, key: string): RailState {
  const folderId = state.repos.find((r) => repoKey(r) === key)?.folder_id;
  if (!folderId) return state;
  return applyRailDrop(
    state,
    { kind: 'repo', key },
    { kind: 'beside', anchor: { kind: 'folder', id: folderId }, side: 'after' },
    () => {
      throw new Error('unreachable');
    }
  );
}

/** Dissolve a folder; its repos stay where they are. */
export function ungroup(state: RailState, folderId: string): RailState {
  return tidy({ ...state, folders: state.folders.filter((f) => f.id !== folderId) });
}
