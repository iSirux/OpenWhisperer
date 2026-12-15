<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import { invoke } from '@tauri-apps/api/core';
  import { rateLimits, rateLimitData, rateLimitError, rateLimitAuthExpired, codexRateLimits, codexRateLimitData, codexRateLimitError, codexRateLimitAuthExpired, accountRateLimits, rateLimitStoreForAccount, syncAccountRateLimitStores, calculatePace, formatTimeRemaining, registerVisibilityHandler } from '$lib/stores/rateLimits';
  import { settings, type AgentAccount } from '$lib/stores/settings';
  import { openUrl } from '@tauri-apps/plugin-opener';
  import { defaultAccountFor, isDefaultAccountId } from '$lib/utils/accounts';

  let claude = $derived($rateLimitData);
  let codex = $derived($codexRateLimitData);
  let claudeError = $derived($rateLimitError);
  let codexError = $derived($codexRateLimitError);
  // An expired login keeps the pill (if it had data this run) in a "re-login" state;
  // clicking it opens the login. A provider that never had data stays hidden.
  let claudeAuthExpired = $derived($rateLimitAuthExpired);
  let codexAuthExpired = $derived($codexRateLimitAuthExpired);

  // Accounts whose login terminal is open and whose usage we are re-checking.
  let reloggingIn = $state<Record<string, boolean>>({});
  const reloginTimers = new Map<string, ReturnType<typeof setInterval>>();
  const RELOGIN_POLL_MS = 15_000;
  const RELOGIN_TIMEOUT_MS = 10 * 60_000;

  /**
   * Open the account's login terminal, then re-fetch its usage until a fetch succeeds
   * (the new login works) or the timeout passes. The credentials file of an expired
   * login still exists, so a successful usage fetch is the only real signal.
   */
  async function relogin(account: AgentAccount) {
    if (reloggingIn[account.id]) return;
    reloggingIn = { ...reloggingIn, [account.id]: true };
    try {
      await invoke('login_agent_account', { id: account.id });
    } catch (e) {
      console.error(`[RateLimits] Failed to open login for ${account.id}:`, e);
      reloggingIn = { ...reloggingIn, [account.id]: false };
      return;
    }
    const store = rateLimitStoreForAccount(account.id, account.provider === 'OpenAI' ? 'openai' : 'claude');
    const startedAt = Date.now();
    const stop = () => {
      clearInterval(timer);
      reloginTimers.delete(account.id);
      reloggingIn = { ...reloggingIn, [account.id]: false };
    };
    const timer = setInterval(async () => {
      await store.fetch();
      const s = get(store);
      if ((s.lastFetched ?? 0) > startedAt || Date.now() - startedAt > RELOGIN_TIMEOUT_MS) stop();
    }, RELOGIN_POLL_MS);
    reloginTimers.set(account.id, timer);
  }

  function tooltipFor(base: string, authExpired: boolean, accountId: string): string {
    if (!authExpired) return base;
    const head = reloggingIn[accountId]
      ? 'Login expired — waiting for the new login…'
      : 'Login expired — click to log in again';
    return `${head}\n\n${base}`;
  }

  // Non-default, non-disabled agent accounts (each polls its own per-account window).
  // The machine-login accounts are the provider indicators themselves.
  let configuredAccounts = $derived<AgentAccount[]>(
    ($settings.accounts ?? []).filter((a) => !a.disabled && !isDefaultAccountId(a.id))
  );
  let claudeDefault = $derived(defaultAccountFor('Claude', $settings.accounts));
  let codexDefault = $derived(defaultAccountFor('OpenAI', $settings.accounts));
  // A disabled default account's store stops fetching and drops its data; hide
  // the indicator outright too so it can't flash stale numbers.
  let claudeHidden = $derived((claudeAuthExpired && !claude) || !!claudeDefault.disabled);
  let codexHidden = $derived((codexAuthExpired && !codex) || !!codexDefault.disabled);

  // Calculate paces per provider
  let claudePace5h = $derived(claude?.five_hour ? calculatePace(claude.five_hour.utilization, claude.five_hour.resets_at, 5) : null);
  let claudePace7d = $derived(claude?.seven_day ? calculatePace(claude.seven_day.utilization, claude.seven_day.resets_at, 168, { dailyBudget: true }) : null);
  let codexPace5h = $derived(codex?.five_hour ? calculatePace(codex.five_hour.utilization, codex.five_hour.resets_at, 5) : null);
  let codexPace7d = $derived(codex?.seven_day ? calculatePace(codex.seven_day.utilization, codex.seven_day.resets_at, 168, { dailyBudget: true }) : null);

  function paceLabel(paceRatio: number, utilization: number): string {
    if (utilization < 1) return 'idle';
    if (paceRatio >= 1.2) return 'ahead of pace';
    if (paceRatio <= 0.8) return 'behind pace';
    return 'on pace';
  }

  function formatResetAt(isoTimestamp: string): string {
    const resetDate = new Date(isoTimestamp);
    if (Number.isNaN(resetDate.getTime())) return 'at unknown time';

    const weekday = resetDate.toLocaleDateString(undefined, { weekday: 'long' });
    const time = resetDate.toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });

    return `${weekday} at ${time}`;
  }

  function formatExpiry(isoTimestamp: string): string {
    const d = new Date(isoTimestamp);
    if (Number.isNaN(d.getTime())) return '';
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  }

  /**
   * Banked limit resets, grouped the way claude.ai shows them: one "Full reset"
   * line plus one per model-specific kind ("Fable reset · 2"), each with its
   * earliest expiry. Model-specific grants are named after the model in their
   * label (known scoped-window models first, then common model names).
   */
  function limitResetLines(data: NonNullable<typeof claude>): string[] {
    const grants = data.limit_resets ?? [];
    if (grants.length === 0) return [];
    const modelNames = [
      ...(data.scoped_windows ?? []).map((w) => w.model),
      'Fable', 'Opus', 'Sonnet', 'Haiku'
    ];
    const groups = new Map<string, { left: number; firstExpiry: string; blocked: boolean }>();
    for (const g of grants) {
      const model = g.gives_back_weekly
        ? modelNames.find((m) => new RegExp(`\\b${m}\\b`, 'i').test(g.label))
        : undefined;
      const kind = g.gives_back_weekly ? `${model ?? 'Model'} reset` : 'Full reset';
      const cur = groups.get(kind) ?? { left: 0, firstExpiry: '', blocked: true };
      cur.left += g.resets_left;
      // Offsets vary between grants, so compare instants rather than strings.
      if (g.ends_at && (!cur.firstExpiry || Date.parse(g.ends_at) < Date.parse(cur.firstExpiry))) {
        cur.firstExpiry = g.ends_at;
      }
      // A group counts as usable if any of its grants is.
      if (g.usable_now && !g.paused) cur.blocked = false;
      groups.set(kind, cur);
    }
    const total = [...groups.values()].reduce((n, g) => n + g.left, 0);
    const lines = ['', `Limit resets: ${total} available`];
    // Full reset first, then model-specific kinds.
    const ordered = [...groups.entries()].sort(([a], [b]) =>
      Number(b === 'Full reset') - Number(a === 'Full reset') || a.localeCompare(b)
    );
    for (const [kind, g] of ordered) {
      const expiry = g.firstExpiry ? formatExpiry(g.firstExpiry) : '';
      const expiryText = expiry ? `, ${g.left > 1 ? 'first expires' : 'expires'} ${expiry}` : '';
      lines.push(`  ${kind}${g.left > 1 ? ` ×${g.left}` : ''}${expiryText}${g.blocked ? ' (not usable now)' : ''}`);
    }
    return lines;
  }

  function buildTooltip(
    data: typeof claude,
    pace5hData: typeof claudePace5h,
    pace7dData: typeof claudePace7d,
    name: string,
    error: string | null = null
  ): string {
    if (!data) {
      if (error) {
        return `${name} Rate Limits\n⚠ No data available\n${error}`;
      }
      return '';
    }
    const lines: string[] = [`${name} Rate Limits`];
    if (error) {
      lines.push('⚠ Data may be stale — repeated fetches failed');
      lines.push(error);
      lines.push('');
    }
    if (data.five_hour) {
      lines.push(
        `5h window: ${data.five_hour.utilization.toFixed(1)}% used, resets in ${formatTimeRemaining(data.five_hour.resets_at)}${pace5hData ? ` (${paceLabel(pace5hData.paceRatio, data.five_hour.utilization)})` : ''}`
      );
    }
    if (data.seven_day) {
      lines.push(
        `7d window: ${data.seven_day.utilization.toFixed(1)}% used, resets ${formatResetAt(data.seven_day.resets_at)}${pace7dData ? ` (${paceLabel(pace7dData.paceRatio, data.seven_day.utilization)})` : ''}`
      );
      if (pace7dData?.budgetUntil) {
        lines.push(
          `  today's budget: up to ${Math.round(pace7dData.expectedPercent)}% by ${formatResetAt(new Date(pace7dData.budgetUntil).toISOString())}`
        );
      }
    }
    // Per-model weekly caps (e.g. Fable) — separate buckets that don't count
    // against the all-model 7d window. Active ones first, then by utilization.
    const scoped = [...(data.scoped_windows ?? [])].sort(
      (a, b) => Number(b.is_active) - Number(a.is_active) || b.utilization - a.utilization
    );
    for (const w of scoped) {
      lines.push(
        `${w.model} (7d): ${w.utilization.toFixed(1)}% used, resets ${formatResetAt(w.resets_at)}${w.is_active ? '' : ' (inactive)'}`
      );
    }
    lines.push(...limitResetLines(data));
    lines.push('');
    lines.push('Colors: green = low, white = on target, red = high');
    return lines.join('\n');
  }

  function getPaceColor(paceRatio: number, utilization: number): string {
    if (utilization < 1) return 'var(--color-text-muted)';
    if (paceRatio >= 1.2) return 'var(--color-error)';
    if (paceRatio <= 0.8) return 'var(--color-success)';
    return 'var(--color-text-primary)';
  }

  function usageUrlFor(name: 'Claude' | 'Codex'): string {
    return name === 'Claude'
      ? 'https://claude.ai/settings/usage'
      : 'https://chatgpt.com/codex/settings/usage';
  }

  let unsubSettings: (() => void) | null = null;

  onMount(() => {
    registerVisibilityHandler();
    // Reconcile rate-limit stores against the configured accounts on every
    // settings change (starts/stops the default-login stores, creates/retires
    // + auto-refreshes per-account stores). Fires immediately on subscribe.
    unsubSettings = settings.subscribe((s) => syncAccountRateLimitStores(s.accounts ?? []));
  });

  onDestroy(() => {
    rateLimits.stopAutoRefresh();
    codexRateLimits.stopAutoRefresh();
    unsubSettings?.();
    for (const t of reloginTimers.values()) clearInterval(t);
    reloginTimers.clear();
  });
</script>

{#snippet providerIndicator(data: typeof claude, p5h: typeof claudePace5h, p7d: typeof claudePace7d, name: 'Claude' | 'Codex', error: string | null, hidden: boolean, account: AgentAccount, authExpired: boolean)}
  {#if (data || error) && !hidden}
    <button
      class="indicator indicator-account"
      class:indicator-claude={name === 'Claude'}
      class:indicator-codex={name === 'Codex'}
      class:indicator-stale={!!error || authExpired}
      style="--account-color: {account.color};"
      onclick={() => (authExpired ? relogin(account) : openUrl(usageUrlFor(name)))}
      title={tooltipFor(buildTooltip(data, p5h, p7d, `${account.label} — ${name}`, error), authExpired, account.id)}
    >
      <div class="row">
        {#if data?.five_hour}
          {#if !data.seven_day}<span class="window-label">5h</span>{/if}
          <span class="val" style="color: {p5h ? getPaceColor(p5h.paceRatio, data.five_hour.utilization) : 'var(--color-text-secondary)'}">
            {Math.round(data.five_hour.utilization)}%
          </span>
        {/if}
        {#if data?.five_hour && data.seven_day}<span class="sep">·</span>{/if}
        {#if data?.seven_day}
          <span class="val" style="color: {p7d ? getPaceColor(p7d.paceRatio, data.seven_day.utilization) : 'var(--color-text-secondary)'}">
            {Math.round(data.seven_day.utilization)}%
          </span>
        {:else if !data?.five_hour}
          <span class="val">N/A</span>
        {/if}
      </div>
      <div class="row sub">
        {#if authExpired}
          <span class="stale-label">{reloggingIn[account.id] ? 'waiting…' : 're-login'}</span>
        {:else if error}
          <span class="stale-label">stale</span>
        {:else if data}
          <span>{formatTimeRemaining((data.five_hour ?? data.seven_day)?.resets_at ?? '')}</span>
        {:else}
          <span>no data</span>
        {/if}
      </div>
    </button>
  {/if}
{/snippet}

{#snippet accountIndicator(account: AgentAccount)}
  {@const state = $accountRateLimits[account.id]}
  {@const data = state?.data ?? null}
  {@const authExpired = state?.authExpired ?? false}
  {@const p5h = data?.five_hour ? calculatePace(data.five_hour.utilization, data.five_hour.resets_at, 5) : null}
  {@const p7d = data?.seven_day ? calculatePace(data.seven_day.utilization, data.seven_day.resets_at, 168, { dailyBudget: true }) : null}
  {@const isCodex = account.provider === 'OpenAI'}
  <!-- Only accounts with usage data earn a header pill; a never-logged-in
       account's status lives in Settings → Accounts, not the header. -->
  {#if data}
    <button
      class="indicator indicator-account"
      class:indicator-claude={!isCodex}
      class:indicator-codex={isCodex}
      class:indicator-stale={!!state?.error || authExpired}
      style="--account-color: {account.color};"
      onclick={() => (authExpired ? relogin(account) : openUrl(usageUrlFor(isCodex ? 'Codex' : 'Claude')))}
      title={tooltipFor(buildTooltip(data, p5h, p7d, `${account.label} — ${isCodex ? 'Codex' : 'Claude'}`, state?.error ?? null), authExpired, account.id)}
    >
      <div class="row">
        {#if data.five_hour}
          {#if !data.seven_day}<span class="window-label">5h</span>{/if}
          <span class="val" style="color: {p5h ? getPaceColor(p5h.paceRatio, data.five_hour.utilization) : 'var(--color-text-secondary)'}">
            {Math.round(data.five_hour.utilization)}%
          </span>
        {/if}
        {#if data.five_hour && data.seven_day}<span class="sep">·</span>{/if}
        {#if data.seven_day}
          <span class="val" style="color: {p7d ? getPaceColor(p7d.paceRatio, data.seven_day.utilization) : 'var(--color-text-secondary)'}">
            {Math.round(data.seven_day.utilization)}%
          </span>
        {:else if !data.five_hour}
          <span class="val">N/A</span>
        {/if}
      </div>
      <div class="row sub">
        {#if authExpired}
          <span class="stale-label">{reloggingIn[account.id] ? 'waiting…' : 're-login'}</span>
        {:else if state?.error}
          <span class="stale-label">stale</span>
        {:else}
          <span>{formatTimeRemaining((data.five_hour ?? data.seven_day)?.resets_at ?? '')}</span>
        {/if}
      </div>
    </button>
  {/if}
{/snippet}

{@render providerIndicator(claude, claudePace5h, claudePace7d, 'Claude', claudeError, claudeHidden, claudeDefault, claudeAuthExpired)}
{@render providerIndicator(codex, codexPace5h, codexPace7d, 'Codex', codexError, codexHidden, codexDefault, codexAuthExpired)}
{#each configuredAccounts as account (account.id)}
  {@render accountIndicator(account)}
{/each}

<style>
  .indicator {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0px;
    padding: 0px 6px;
    border-radius: 4px;
    cursor: pointer;
    font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
    background: var(--color-surface-elevated);
    border: 1px solid var(--color-border);
    transition: border-color 0.15s ease;
    white-space: nowrap;
  }

  .indicator-claude {
    background: rgb(249 115 22 / 0.07);
    border-color: rgb(249 115 22 / 0.25);
  }

  .indicator-claude:hover {
    border-color: rgb(249 115 22 / 0.6);
  }

  .indicator-codex {
    background: rgb(34 197 94 / 0.07);
    border-color: rgb(34 197 94 / 0.25);
  }

  .indicator-codex:hover {
    border-color: rgb(34 197 94 / 0.6);
  }

  /* Account indicators: background tint = provider (via indicator-claude/-codex),
     border = account color — the border is the account's only visual identity
     (no label row), the tooltip has the name. Declared after the provider rules
     so the border override wins at equal specificity. */
  .indicator-account {
    border-color: color-mix(in srgb, var(--account-color) 55%, var(--color-border));
  }

  .indicator-account:hover {
    border-color: color-mix(in srgb, var(--account-color) 85%, var(--color-border));
  }

  .row {
    display: flex;
    align-items: center;
    gap: 3px;
    font-size: 10px;
  }

  .row.sub {
    font-size: 9px;
    color: var(--color-text-muted);
  }

  .val {
    font-weight: 600;
  }

  .window-label {
    color: var(--color-text-muted);
    font-size: 8px;
  }

  .sep {
    color: var(--color-text-muted);
    opacity: 0.5;
  }

  .indicator-stale {
    opacity: 0.5;
  }

  .stale-label {
    color: var(--color-warning, #f59e0b);
    font-style: italic;
  }

</style>
