<script module lang="ts">
  // The rail is remounted when the main view changes; keep the hidden section open across that.
  let showHidden = $state(false);
</script>

<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { onDestroy } from 'svelte';
  import RepoIcon from '$lib/components/RepoIcon.svelte';
  import { navigation } from '$lib/stores/navigation';
  import RepoRailMenu from '$lib/components/RepoRailMenu.svelte';
  import { repos, type RepoConfig, type RepoFolder } from '$lib/stores/repos';
  import { settings } from '$lib/stores/settings';
  import { modifierCombo } from '$lib/stores/ctrlHint';
  import { createAndActivateNewSession } from '$lib/utils/sessionCreation';
  import { getRepoColor } from '$lib/utils/repoIcons';
  import {
    applyRailDrop,
    buildRail,
    railOrder,
    repoKey,
    type RailDrag,
    type RailDrop,
  } from '$lib/utils/repoFolders';

  interface Props {
    currentRepoId?: string | null;
    showAddMode?: boolean;
    currentView?: string;
  }

  let { currentRepoId = null, showAddMode = false, currentView = '' }: Props = $props();

  const rail = $derived(buildRail($repos.list, $repos.folders));
  // Position in the rail, for the Ctrl+Shift+1..9 badges.
  const positions = $derived(
    new Map(railOrder($repos.list, $repos.folders).map((r, i) => [repoKey(r), i]))
  );
  const isCurrent = (repo: RepoConfig) => currentRepoId === repo.id && !showAddMode;

  // Number of changed files per repo path (summed across all its worktrees),
  // shown as a badge on the repo icon.
  let changedCounts = $state<Record<string, number>>({});

  async function refreshChangedCounts() {
    // Hidden repos are only polled while their section is open.
    const visible = $repos.list.filter((r) => showHidden || r.active !== false);
    const paths = visible.map((r) => r.path).filter((p): p is string => !!p);
    await Promise.all(
      paths.map(async (path) => {
        try {
          const count = await invoke<number>('get_git_changed_count_all_worktrees', {
            repoPath: path,
          });
          changedCounts[path] = count;
        } catch {
          changedCounts[path] = 0;
        }
      })
    );
  }

  // Refresh on mount / repo-list change, then poll so the badge stays live.
  $effect(() => {
    // Reads the repo list and showHidden, so it re-runs when either changes.
    refreshChangedCounts();
  });

  const pollTimer = setInterval(refreshChangedCounts, 15000);
  onDestroy(() => clearInterval(pollTimer));

  function openRepo(repoId: string | null) {
    navigation.showRepository(repoId);
  }

  // Ctrl/Cmd+click (or middle-click) starts a new session in that repo
  // instead of opening the repository view.
  function handleRepoClick(event: MouseEvent, repo: RepoConfig) {
    if (suppressClick) return;
    if (event.ctrlKey || event.metaKey) {
      void createAndActivateNewSession(repo.path);
    } else {
      openRepo(repo.id ?? null);
    }
  }

  function handleRepoAuxClick(event: MouseEvent, repo: RepoConfig) {
    if (event.button === 1) {
      void createAndActivateNewSession(repo.path);
    }
  }

  function toggleFolder(folder: RepoFolder) {
    if (suppressClick) return;
    void repos.updateFolder(folder.id, { collapsed: !folder.collapsed });
  }

  function folderChangedCount(members: RepoConfig[]): number {
    return members.reduce((sum, r) => sum + (changedCounts[r.path] ?? 0), 0);
  }

  /** Ctrl+Shift+number hint on a collapsed folder: the numbers of the repos inside. */
  function folderNumbers(members: RepoConfig[]): string {
    const numbers = members.map((r) => (positions.get(repoKey(r)) ?? 9) + 1).filter((n) => n <= 9);
    if (numbers.length < 2) return numbers.join('');
    return `${numbers[0]}–${numbers[numbers.length - 1]}`;
  }

  const repoNames = (list: RepoConfig[]) => list.map((r) => r.name).join(', ');

  function repoTitle(repo: RepoConfig, position: number, place: 'top' | 'member' | 'hidden') {
    const lines = [repo.name, 'Ctrl+Click or Middle-Click: new session'];
    if (position < 9) lines.push(`Ctrl+Shift+${position + 1}: new session`);
    if (place !== 'hidden') lines.push('Drag to reorder, or onto another repository to make a folder');
    lines.push('Right-click: more');
    return lines.join('\n');
  }

  function folderTitle(folder: RepoFolder, members: RepoConfig[]) {
    const action = folder.collapsed ? 'open' : 'close';
    return `${folder.name}\n${repoNames(members)}\nClick to ${action}, drag to move, right-click to rename`;
  }

  let menu = $state<{ x: number; y: number; repoKey?: string; folderId?: string } | null>(null);
  // Looked up live so the menu follows edits made from it.
  const menuRepo = $derived($repos.list.find((r) => menu?.repoKey === repoKey(r)));
  const menuFolder = $derived($repos.folders.find((f) => f.id === menu?.folderId));

  function openMenu(event: MouseEvent, target: { repoKey: string } | { folderId: string }) {
    event.preventDefault();
    if (drag) return;
    menu = { x: event.clientX, y: event.clientY, ...target };
  }

  // Drag to reorder and group: the middle of an icon groups, its edges reorder. Pointer-event based rather than HTML5
  // drag-and-drop: Tauri's native file-drop handler (dragDropEnabled, on by
  // default) swallows HTML5 dragover/drop events in the Windows webview.
  const DRAG_THRESHOLD_PX = 5;
  const AUTO_SCROLL_EDGE_PX = 28;

  let scrollEl = $state<HTMLDivElement | null>(null);

  // Set once the pointer passes the threshold.
  let drag = $state<RailDrag | null>(null);
  let drop = $state<RailDrop | null>(null);

  let pressed: RailDrag | null = null;
  let pressY = 0;
  // A completed drag ends with a click on whatever is under the pointer; swallow it.
  let suppressClick = false;

  function handlePointerDown(event: PointerEvent, target: RailDrag) {
    if (event.button !== 0) return;
    pressed = target;
    pressY = event.clientY;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('keydown', handleDragKeydown);
  }

  const isDragged = (target: RailDrag) =>
    target.kind === 'repo'
      ? drag?.kind === 'repo' && drag.key === target.key
      : drag?.kind === 'folder' && drag.id === target.id;

  function computeDrop(clientY: number, dragged: RailDrag): RailDrop | null {
    const elements = [...(scrollEl?.querySelectorAll<HTMLElement>('[data-rail-item]') ?? [])];
    for (const [i, item] of rail.items.entries()) {
      const rect = elements[i]?.getBoundingClientRect();
      if (!rect) return null;
      const isLast = i === rail.items.length - 1;
      if (clientY >= rect.bottom && !isLast) continue;

      const anchor: RailDrag =
        item.kind === 'repo'
          ? { kind: 'repo', key: repoKey(item.repo) }
          : { kind: 'folder', id: item.folder.id };
      if (isDragged(anchor) && clientY < rect.bottom) return null;
      const beside = (side: 'before' | 'after'): RailDrop => ({ kind: 'beside', anchor, side });
      if (clientY >= rect.bottom) return beside('after');
      // Folders don't nest, so a dragged folder only reorders.
      if (dragged.kind === 'folder') {
        return beside(clientY < rect.top + rect.height / 2 ? 'before' : 'after');
      }

      const tile = elements[i].querySelector('[data-rail-folder]')?.getBoundingClientRect() ?? rect;
      const position = (clientY - tile.top) / tile.height;
      if (position < 0.25) return beside('before');
      if (item.kind === 'repo') {
        return position > 0.75 ? beside('after') : { kind: 'group', key: repoKey(item.repo) };
      }
      const folderId = item.folder.id;
      if (item.folder.collapsed) {
        return position > 0.75 ? beside('after') : { kind: 'join', folderId, at: 'end' };
      }
      if (position < 1) return { kind: 'join', folderId, at: 'start' };
      const members = [...elements[i].querySelectorAll<HTMLElement>('[data-rail-member]')];
      for (const [m, member] of item.members.entries()) {
        const memberRect = members[m]?.getBoundingClientRect();
        if (!memberRect || clientY >= memberRect.bottom) continue;
        const key = repoKey(member);
        if (isDragged({ kind: 'repo', key })) return null;
        const side = clientY < memberRect.top + memberRect.height / 2 ? 'before' : 'after';
        return { kind: 'member', folderId, key, side };
      }
      return { kind: 'join', folderId, at: 'end' };
    }
    return null;
  }

  const isBeside = (anchor: RailDrag, side: 'before' | 'after') =>
    drop?.kind === 'beside' &&
    drop.side === side &&
    (drop.anchor.kind === 'repo'
      ? anchor.kind === 'repo' && drop.anchor.key === anchor.key
      : anchor.kind === 'folder' && drop.anchor.id === anchor.id);

  const isDropLine = (key: string, side: 'before' | 'after') =>
    isBeside({ kind: 'repo', key }, side) ||
    (drop?.kind === 'member' && drop.key === key && drop.side === side);

  function autoScroll(clientY: number) {
    if (!scrollEl) return;
    const rect = scrollEl.getBoundingClientRect();
    if (clientY < rect.top + AUTO_SCROLL_EDGE_PX) scrollEl.scrollBy({ top: -12 });
    else if (clientY > rect.bottom - AUTO_SCROLL_EDGE_PX) scrollEl.scrollBy({ top: 12 });
  }

  function handlePointerMove(event: PointerEvent) {
    if (pressed === null) return;
    if (drag === null) {
      if (Math.abs(event.clientY - pressY) < DRAG_THRESHOLD_PX) return;
      drag = pressed;
      document.body.classList.add('repo-rail-dragging');
    }
    event.preventDefault();
    autoScroll(event.clientY);
    drop = computeDrop(event.clientY, drag);
  }

  function handlePointerUp(event: PointerEvent) {
    if (drag !== null) {
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
      if (drop !== null) void commitDrop(drag, drop, event.clientX, event.clientY);
    }
    cancelDrag();
  }

  async function commitDrop(from: RailDrag, to: RailDrop, x: number, y: number) {
    const id = crypto.randomUUID();
    const target =
      to.kind === 'group' ? $repos.list.find((r) => repoKey(r) === to.key) : undefined;
    await repos.updateRail((state) =>
      applyRailDrop(state, from, to, () => ({
        id,
        name: 'New folder',
        color: getRepoColor(target ?? null),
        collapsed: false,
      }))
    );
    // Name a new folder right away.
    if (to.kind === 'group') menu = { x, y, folderId: id };
  }

  function handleDragKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && drag !== null) {
      event.preventDefault();
      cancelDrag();
    }
  }

  function cancelDrag() {
    pressed = null;
    drag = null;
    drop = null;
    document.body.classList.remove('repo-rail-dragging');
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('pointerup', handlePointerUp);
    window.removeEventListener('pointercancel', cancelDrag);
    window.removeEventListener('keydown', handleDragKeydown);
  }

  onDestroy(cancelDrag);

  function openAddRepo() {
    navigation.showRepositoryAdd();
  }

  function toggleBoard() {
    if (currentView === 'board') {
      navigation.showSessions();
    } else {
      navigation.showBoard();
    }
  }

  function toggleSpareTokens() {
    if (currentView === 'sparetokens') {
      navigation.showSessions();
    } else {
      navigation.showSpareTokens();
    }
  }
</script>

{#snippet changeBadge(count: number)}
  {#if count > 0}
    <span class="change-badge" title="{count} file{count === 1 ? '' : 's'} changed">
      {count > 99 ? '99+' : count}
    </span>
  {/if}
{/snippet}

{#snippet repoButton(repo: RepoConfig, place: 'top' | 'member' | 'hidden')}
  {@const key = repoKey(repo)}
  {@const position = positions.get(key) ?? 9}
  <button
    class="rail-btn"
    class:is-active={isCurrent(repo)}
    class:is-dragging={isDragged({ kind: 'repo', key })}
    class:is-hidden-repo={place === 'hidden'}
    class:drop-into={drop?.kind === 'group' && drop.key === key}
    class:drop-before={isDropLine(key, 'before')}
    class:drop-after={isDropLine(key, 'after')}
    data-rail-item={place === 'top' ? '' : undefined}
    data-rail-member={place === 'member' ? '' : undefined}
    onpointerdown={place === 'hidden'
      ? undefined
      : (e) => handlePointerDown(e, { kind: 'repo', key })}
    onclick={(e) => handleRepoClick(e, repo)}
    onauxclick={(e) => handleRepoAuxClick(e, repo)}
    oncontextmenu={(e) => openMenu(e, { repoKey: key })}
    title={repoTitle(repo, position, place)}
  >
    {#if position < 9 && $modifierCombo === 'ctrl+shift'}
      <span class="hotkey-number-badge" aria-hidden="true">{position + 1}</span>
    {/if}
    <span class="icon-wrap">
      <RepoIcon {repo} size="lg" />
      {@render changeBadge(changedCounts[repo.path] ?? 0)}
    </span>
  </button>
{/snippet}

<div class="repo-rail">
  <div class="repo-rail-scroll" bind:this={scrollEl}>
    {#if $settings.system.dev_mode}
      <button
        class="rail-btn"
        class:is-active={currentView === 'board'}
        onclick={toggleBoard}
        title="Brainant Board"
      >
        <span class="icon-wrap">
          <svg class="notion-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm10 0h6v6h-6v-6z" />
          </svg>
        </span>
      </button>
    {/if}
    <button
      class="rail-btn"
      class:is-active={currentView === 'sparetokens'}
      onclick={toggleSpareTokens}
      title="Spare Tokens"
    >
      <span class="icon-wrap">
        <svg class="sparetokens-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
          <rect x="2" y="7" width="18" height="10" rx="2" stroke-width="2" />
          <path stroke-linecap="round" stroke-width="2" d="M22 10v4" />
          <rect x="5" y="10" width="6" height="4" rx="1" fill="currentColor" stroke="none" />
        </svg>
      </span>
    </button>
    <div class="rail-divider"></div>
    {#each rail.items as item (item.kind === 'repo' ? repoKey(item.repo) : item.folder.id)}
      {#if item.kind === 'repo'}
        {@render repoButton(item.repo, 'top')}
      {:else}
        {@const { folder, members } = item}
        {@const anchor = { kind: 'folder' as const, id: folder.id }}
        {@const numbers = folderNumbers(members)}
        <div
          class="folder"
          class:is-open={!folder.collapsed}
          class:is-dragging={isDragged(anchor)}
          class:drop-before={isBeside(anchor, 'before')}
          class:drop-after={isBeside(anchor, 'after')}
          style="--folder-color: {folder.color ?? 'var(--color-text-muted)'};"
          data-rail-item
        >
          <button
            class="rail-btn"
            class:is-active={folder.collapsed && members.some(isCurrent)}
            class:drop-into={drop?.kind === 'join' && drop.folderId === folder.id}
            data-rail-folder
            aria-expanded={!folder.collapsed}
            aria-label="Folder {folder.name}"
            onpointerdown={(e) => handlePointerDown(e, anchor)}
            onclick={() => toggleFolder(folder)}
            oncontextmenu={(e) => openMenu(e, { folderId: folder.id })}
            title={folderTitle(folder, members)}
          >
            {#if folder.collapsed}
              {#if numbers && $modifierCombo === 'ctrl+shift'}
                <span class="hotkey-number-badge" aria-hidden="true">{numbers}</span>
              {/if}
              <span class="icon-wrap">
                <span class="folder-tile folder-grid">
                  {#each members.slice(0, 4) as member (repoKey(member))}
                    <RepoIcon repo={member} size="xs" />
                  {/each}
                </span>
                {@render changeBadge(folderChangedCount(members))}
              </span>
            {:else}
              <span class="folder-tile">
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path
                    d="M3 6a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.4.6L12 6h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z"
                  />
                </svg>
              </span>
            {/if}
          </button>
          {#if !folder.collapsed}
            {#each members as member (repoKey(member))}
              {@render repoButton(member, 'member')}
            {/each}
          {/if}
        </div>
      {/if}
    {/each}
    {#if rail.hidden.length > 0}
      <button
        class="rail-btn rail-btn-more"
        class:is-active={!showHidden && rail.hidden.some(isCurrent)}
        aria-expanded={showHidden}
        onclick={() => (showHidden = !showHidden)}
        title={`${showHidden ? 'Collapse' : 'Show'} inactive repositories:\n${repoNames(rail.hidden)}`}
      >
        {showHidden ? 'Less' : `+${rail.hidden.length}`}
      </button>
      {#if showHidden}
        {#each rail.hidden as repo (repoKey(repo))}
          {@render repoButton(repo, 'hidden')}
        {/each}
      {/if}
    {/if}
    <button
      class="rail-btn rail-btn-add"
      class:is-active={showAddMode}
      onclick={openAddRepo}
      title="Add repository"
    >
      <span class="icon-wrap add-wrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 5v14m7-7H5" />
        </svg>
      </span>
    </button>
  </div>
</div>

{#if menu && (menuRepo || menuFolder)}
  {#key menu}
    <RepoRailMenu
      x={menu.x}
      y={menu.y}
      repo={menuRepo}
      folder={menuFolder}
      onclose={() => (menu = null)}
    />
  {/key}
{/if}

<style>
  .repo-rail {
    width: 3.4rem;
    box-sizing: border-box;
    border-right: 1px solid var(--color-border);
    background: color-mix(in srgb, var(--color-surface-elevated) 72%, transparent);
    display: flex;
    flex-direction: column;
    padding: 0;
    flex-shrink: 0;
    overflow: hidden;
  }

  .repo-rail-scroll {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
  }

  .rail-btn {
    position: relative;
    width: 100%;
    height: 2.9rem;
    flex-shrink: 0;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--color-text-secondary);
    transition:
      color 0.16s ease,
      background 0.16s ease;
  }

  .rail-btn:hover {
    background: color-mix(in srgb, var(--color-surface) 88%, transparent);
    color: var(--color-text-primary);
  }

  .rail-btn:focus-visible {
    outline: none;
    background: color-mix(in srgb, var(--color-accent) 10%, var(--color-surface));
  }

  .rail-btn.is-active {
    background: color-mix(in srgb, var(--color-accent) 14%, var(--color-surface));
    color: var(--color-text-primary);
  }

  .icon-wrap {
    position: relative;
    width: 100%;
    height: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .change-badge {
    position: absolute;
    top: 0.15rem;
    right: 0.55rem;
    min-width: 1.05rem;
    height: 1.05rem;
    padding: 0 0.25rem;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.62rem;
    font-weight: 700;
    line-height: 1;
    color: #1a1205;
    background: rgb(251, 191, 36);
    border: 1px solid var(--color-surface-elevated);
    border-radius: 999px;
    pointer-events: none;
  }

  /* Ctrl+Shift+number hint, mirrors SessionListItem's Ctrl+number badge. */
  .hotkey-number-badge {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    min-width: 1.5rem;
    padding: 0 0.2rem;
    box-sizing: border-box;
    height: 1.5rem;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--color-accent);
    color: white;
    border-radius: 0.375rem;
    font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
    font-size: 0.8rem;
    font-weight: 700;
    z-index: 5;
    pointer-events: none;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
  }

  .add-wrap {
    color: var(--color-text-muted);
  }

  .rail-btn-add svg {
    width: 1.35rem;
    height: 1.35rem;
  }

  .notion-icon {
    width: 1.25rem;
    height: 1.25rem;
  }

  .sparetokens-icon {
    width: 1.35rem;
    height: 1.35rem;
  }

  .is-dragging {
    opacity: 0.4;
  }

  .is-hidden-repo:not(:hover) {
    opacity: 0.55;
  }

  .rail-btn-more {
    flex-shrink: 0;
    height: 2rem;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--color-text-muted);
  }

  .folder {
    position: relative;
    flex-shrink: 0;
  }

  .folder.is-open {
    background: color-mix(in srgb, var(--folder-color) 16%, transparent);
    box-shadow: inset 3px 0 0 0 var(--folder-color);
  }

  .folder-tile {
    width: 2.5rem;
    height: 2.5rem;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 0.5rem;
    color: var(--folder-color);
    background: color-mix(in srgb, var(--folder-color) 28%, var(--color-surface));
  }

  .folder-tile svg {
    width: 1.4rem;
    height: 1.4rem;
  }

  .folder-grid {
    display: grid;
    grid-template-columns: 1rem 1rem;
    grid-template-rows: 1rem 1rem;
    place-content: center;
    gap: 0.15rem;
  }

  :global(body.repo-rail-dragging),
  :global(body.repo-rail-dragging *) {
    cursor: grabbing !important;
    user-select: none !important;
  }

  .rail-btn.drop-into {
    background: color-mix(in srgb, var(--color-accent) 30%, var(--color-surface));
    box-shadow: inset 0 0 0 2px var(--color-accent);
  }

  .drop-before::before,
  .drop-after::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: var(--color-accent);
    z-index: 6;
    pointer-events: none;
  }

  .drop-before::before {
    top: 0;
  }

  .drop-after::after {
    bottom: 0;
  }

  .rail-divider {
    height: 1px;
    margin: 0.15rem 0.6rem;
    background: var(--color-border);
  }
</style>
