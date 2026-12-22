<script lang="ts">
  // Right-click menu of the repository rail: folder name/color, or repo actions.
  import { repos, type RepoConfig, type RepoFolder } from '$lib/stores/repos';
  import { REPO_COLORS } from '$lib/utils/repoIcons';
  import { removeFromFolder, repoKey, ungroup } from '$lib/utils/repoFolders';
  import { createAndActivateNewSession } from '$lib/utils/sessionCreation';

  interface Props {
    x: number;
    y: number;
    /** Exactly one of the two is set. */
    repo?: RepoConfig;
    folder?: RepoFolder;
    onclose: () => void;
  }

  let { x, y, repo, folder, onclose }: Props = $props();

  // svelte-ignore state_referenced_locally
  let name = $state(folder?.name ?? '');
  let height = $state(0);
  let windowHeight = $state(0);
  const top = $derived(Math.max(8, Math.min(y, windowHeight - height - 8)));

  function focusAndSelect(node: HTMLInputElement) {
    node.focus();
    node.select();
  }

  // onclose() clears the live `repo` / `folder` props, so actions take their target first.
  async function close() {
    const target = folder;
    const trimmed = name.trim();
    onclose();
    if (target && trimmed && trimmed !== target.name) {
      await repos.updateFolder(target.id, { name: trimmed });
    }
  }

  function ungroupFolder({ id }: RepoFolder) {
    onclose();
    void repos.updateRail((rail) => ungroup(rail, id));
  }

  function startSession({ path }: RepoConfig) {
    onclose();
    void createAndActivateNewSession(path);
  }

  function takeOut(target: RepoConfig) {
    const key = repoKey(target);
    onclose();
    void repos.updateRail((rail) => removeFromFolder(rail, key));
  }

  function toggleActive(target: RepoConfig) {
    const index = $repos.list.findIndex((r) => repoKey(r) === repoKey(target));
    const active = target.active === false;
    onclose();
    if (index >= 0) void repos.setRepoActive(index, active);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onclose();
    }
  }
</script>

<svelte:window onkeydowncapture={handleKeydown} bind:innerHeight={windowHeight} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="menu-overlay"
  onclick={close}
  oncontextmenu={(e) => {
    e.preventDefault();
    void close();
  }}
>
  <div
    class="menu"
    style="left: {x}px; top: {top}px;"
    bind:clientHeight={height}
    onclick={(e) => e.stopPropagation()}
  >
    {#if folder}
      <input
        class="name-input"
        bind:value={name}
        use:focusAndSelect
        placeholder="Folder name"
        aria-label="Folder name"
        onkeydown={(e) => {
          if (e.key === 'Enter') void close();
        }}
      />
      <div class="swatches">
        {#each REPO_COLORS as color (color)}
          <button
            class="swatch"
            class:is-selected={folder.color === color}
            style="background: {color};"
            aria-label="Folder color {color}"
            onclick={() => repos.updateFolder(folder.id, { color })}
          ></button>
        {/each}
      </div>
      <button
        class="menu-item"
        onclick={() => ungroupFolder(folder)}
      >
        Ungroup
      </button>
    {:else if repo}
      <div class="menu-title">{repo.name}</div>
      <button
        class="menu-item"
        onclick={() => startSession(repo)}
      >
        New session
      </button>
      {#if repo.folder_id && repo.active !== false}
        <button
          class="menu-item"
          onclick={() => takeOut(repo)}
        >
          Remove from folder
        </button>
      {/if}
      <button
        class="menu-item"
        title="Inactive repositories are also left out of repo pickers and auto-select"
        onclick={() => toggleActive(repo)}
      >
        {repo.active === false ? 'Show in rail (mark active)' : 'Hide (mark inactive)'}
      </button>
    {/if}
  </div>
</div>

<style>
  .menu-overlay {
    position: fixed;
    inset: 0;
    z-index: 100;
  }

  .menu {
    position: fixed;
    width: 13rem;
    background: var(--color-surface-elevated);
    border: 1px solid var(--color-border);
    border-radius: 0.5rem;
    padding: 0.25rem;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  }

  .menu-title {
    padding: 0.3rem 0.5rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--color-text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .menu-item {
    display: block;
    width: 100%;
    padding: 0.4rem 0.5rem;
    border-radius: 0.3rem;
    font-size: 0.8rem;
    text-align: left;
    color: var(--color-text-primary);
  }

  .menu-item:hover,
  .menu-item:focus-visible {
    outline: none;
    background: color-mix(in srgb, var(--color-accent) 16%, transparent);
  }

  .name-input {
    width: 100%;
    box-sizing: border-box;
    padding: 0.35rem 0.5rem;
    font-size: 0.8rem;
    color: var(--color-text-primary);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 0.3rem;
  }

  .name-input:focus {
    outline: none;
    border-color: var(--color-accent);
  }

  .swatches {
    display: grid;
    grid-template-columns: repeat(10, 1fr);
    gap: 0.25rem;
    padding: 0.5rem 0.25rem;
  }

  .swatch {
    aspect-ratio: 1;
    border-radius: 999px;
  }

  .swatch.is-selected {
    box-shadow:
      0 0 0 2px var(--color-surface-elevated),
      0 0 0 3.5px var(--color-text-primary);
  }
</style>
