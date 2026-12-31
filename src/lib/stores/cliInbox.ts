/**
 * `ow` CLI inbox — applies requests written by the `ow` CLI (run by an agent
 * inside its session, or by the user in a terminal): create a schedule, launch a
 * session now, list/update/cancel schedules, add a Pile item, add/remove a quick
 * action or prompt chip, report the accounts with live usage, register/remove a
 * repository, send a message to / stop / archive another session, reopen archived
 * ones, ping.
 * (`ow sessions` / `ow transcript` / `ow status` / `ow wait` / `ow repo list` and
 * the quick-action/chip `list` read the app's files — and `status.json`, kept by
 * `cliStatus.ts` — directly and never get here.)
 *
 * Protocol and rationale: docs/cli-scheduling-spec.md. The backend only moves
 * files (`take_cli_requests` / `write_cli_ack`); everything that needs app state
 * (repo lookup, defaults, Schedule creation, launching) happens here so the
 * schedule schema stays frontend-owned.
 */

import { get } from 'svelte/store';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { dev } from '$app/environment';

import { repos, findRepoById, type RepoConfig } from './repos';
import {
  sdkSessions,
  normalizeScopePath,
  parkedTurnsOf,
  type EffortLevel,
  type MessageSender,
  type SdkSession,
} from './sdkSessions';
import { cliSessionStatus, flushCliStatus, startCliStatus, type CliSessionStatus } from './cliStatus';
import { settings } from './settings';
import { describeLiveWork } from '$lib/utils/liveWork';
import { matchReopenTarget } from '$lib/utils/reopenSession';
import { archive } from './archive';
import { pile } from './pile';
import {
  schedules,
  describeScheduleSpec,
  evaluateSchedulesNow,
  isValidScheduleSpec,
  type Schedule,
  type ScheduleSpec,
} from './schedules';
import { launchSession, snapshotLaunchConfigForRepo } from '$lib/utils/sessionLaunch';
import {
  accountById,
  accountsForProvider,
  allowedAccountsForRepo,
  defaultAccountFor,
  defaultAccountIdForRepo,
  inheritedAccountId,
  isDefaultAccountId,
  sessionAccount,
} from '$lib/utils/accounts';
import {
  isPaceAutoSelectEnabled,
  pickAccountByPace,
  rateLimitStateFor,
  scoreAccount,
} from '$lib/utils/accountAutoSelect';
import { rateLimitStoreForAccount, type RateLimitWindow } from './rateLimits';
import type { AgentAccount, SdkProvider } from './settings';
import {
  clampEffortForModel,
  getModelById,
  getProviderForModel,
  resolveModelAlias,
} from '$lib/utils/models';

const POLL_MS = 2000;
/** Non-durable requests older than this are refused: a stale `run` must never fire later. */
const STALE_MS = 60_000;
/**
 * Requests that change durable state and are safe to apply late: the CLI leaves
 * them in the inbox when the app does not answer, and they apply on next launch.
 */
const DURABLE_KINDS: ReadonlySet<string> = new Set(['schedule', 'pile_add', 'quick_action', 'chip', 'repo_add']);
/**
 * Agent-to-agent `ow send` chain limit: a message sent by a session whose own last
 * turn came from another agent counts one hop further. Past this, the send is
 * refused until the user types into one of them, so two agents can't keep each
 * other busy forever.
 */
const MAX_AGENT_HOPS = 4;

type Provider = 'claude' | 'openai';
type CliEffort = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const EFFORTS: readonly CliEffort[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];

interface CliTarget {
  mode: 'new_session' | 'same_session';
  repoPath: string | null;
  worktreePath: string | null;
  branch: string | null;
  repo: string | null;
  model: string | null;
  effort: CliEffort | null;
  /**
   * Deprecated: the provider follows from `model` since the `--provider` flag was
   * removed. Still honored when no model was requested, so an older installed `ow`
   * binary keeps working until it is updated.
   */
  provider: Provider | null;
  /**
   * Agent account: id, label or unique part of a label, or "auto" (no inheritance —
   * picked by usage pace at launch). Absent from `ow` binaries before 0.5.0.
   */
  account?: string | null;
  newWorktree: boolean;
  /** `ow run --add-repo`: register this folder when the repository isn't registered yet. */
  register?: RepoSpec | null;
}

/** A folder to register as a repository, with what the CLI's git detection found there. */
interface RepoSpec {
  path: string;
  name?: string | null;
  /** Main worktree root of the git repository containing `path` (null = not in a git repo). */
  repoPath: string | null;
  /** Linked worktree root containing `path`, when it isn't the main checkout. */
  worktreePath: string | null;
}

interface CliRequest {
  version: number;
  id: string;
  createdAt: number;
  kind:
    | 'schedule'
    | 'run'
    | 'cancel'
    | 'update'
    | 'list'
    | 'ping'
    | 'pile_add'
    | 'quick_action'
    | 'chip'
    | 'accounts'
    | 'repo_add'
    | 'repo_remove'
    | 'send'
    | 'stop'
    | 'archive'
    | 'reopen';
  cwd: string;
  sessionId: string | null;
  prompt?: string;
  label?: string | null;
  target?: CliTarget;
  when?: ScheduleSpec;
  waitForIdle?: boolean;
  catchUp?: 'skip' | 'run_once';
  scheduleId?: string;
  /** pile_add: the item text; quick_action / chip: the entry */
  text?: string;
  /** pile_add */
  title?: string | null;
  /** quick_action / chip */
  op?: 'add' | 'remove';
  /** repo_add */
  repoSpec?: RepoSpec;
  /** repo_remove: name or path */
  repo?: string;
  /** send / stop / archive: the session to act on (id or unique prefix) */
  targetSessionId?: string;
  /** reopen: the archived sessions to bring back (ids or unique prefixes) */
  targetSessionIds?: string[];
  /** send: wait until the session is idle instead of sending now (also queues behind a pending question / plan / permission instead of refusing) */
  queue?: boolean;
  /** stop / archive: allowed to act on the invoking session itself */
  self?: boolean;
  /** stop: even if subagents / background commands die with it; archive: stop a running turn first; repo_remove: remove even with live sessions */
  force?: boolean;
}

type CliAck =
  | ({ ok: true; kind: CliRequest['kind']; message: string } & Record<string, unknown>)
  | ({ ok: false; error: string } & Record<string, unknown>);

/** A user-facing refusal (goes into the ack verbatim). Anything else is an internal error. */
class CliError extends Error {}

interface ResolvedLaunch {
  model: string;
  effortLevel: EffortLevel;
  provider: Provider;
  accountId?: string;
}

// ---------------------------------------------------------------------------
// Resolution helpers
// ---------------------------------------------------------------------------

function samePath(a: string, b: string): boolean {
  return normalizeScopePath(a) === normalizeScopePath(b);
}

function basename(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

function sessionName(s: SdkSession): string {
  return s.aiMetadata?.name || s.id.slice(0, 8);
}

function findSession(id: string | null | undefined): SdkSession | undefined {
  if (!id) return undefined;
  return get(sdkSessions).find((s) => s.id === id);
}

function requireTarget(req: CliRequest): CliTarget {
  const t = req.target;
  if (!t || typeof t !== 'object') throw new CliError('Missing target');
  if (t.effort != null && !EFFORTS.includes(t.effort)) {
    throw new CliError(`Invalid effort "${t.effort}" (use ${EFFORTS.join('|')})`);
  }
  if (t.provider != null && t.provider !== 'claude' && t.provider !== 'openai') {
    throw new CliError(`Invalid provider "${t.provider}" (use claude|openai)`);
  }
  return t;
}

function requirePrompt(req: CliRequest): string {
  const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
  if (!prompt) throw new CliError('The prompt is empty');
  return prompt;
}

function requireRepoId(repo: RepoConfig): string {
  if (!repo.id) throw new CliError(`Repository "${repo.name}" has no id yet; reopen the app and retry`);
  return repo.id;
}

/**
 * `--repo` override (name, case-insensitive, or path) wins; otherwise the main
 * worktree root the CLI detected must be a registered repository. The CLI's cwd
 * is tried last so a non-git folder that is itself a registered repo still works.
 */
function resolveRepo(target: CliTarget, cwd: string): RepoConfig {
  const list = get(repos).list;
  const override = target.repo?.trim();
  if (override) {
    const q = override.toLowerCase();
    const found =
      list.find((r) => r.name.toLowerCase() === q) ?? list.find((r) => samePath(r.path, override));
    if (!found) {
      const names = list.map((r) => r.name).join(', ') || '(none)';
      const looksLikePath = /[\\/]/.test(override);
      throw new CliError(
        `Unknown repository "${override}". Registered: ${names}${
          looksLikePath ? '. To register this folder: pass --add-repo, or run `ow repo add <path>` first.' : ''
        }`
      );
    }
    return found;
  }
  for (const p of [target.repoPath, target.worktreePath, cwd]) {
    if (!p) continue;
    const found = list.find((r) => samePath(r.path, p));
    if (found) return found;
  }
  if (target.repoPath) {
    throw new CliError(
      `Not a registered OpenWhisperer repository: ${target.repoPath}. Pass --add-repo to register it (or run \`ow repo add\`), or pass --repo <name>.`
    );
  }
  throw new CliError('Not inside a git repository. Run ow from a repository, or pass --repo <name>.');
}

/** The existing worktree to run in — only when it belongs to the resolved repo. */
function resolveWorktree(target: CliTarget, repo: RepoConfig): string | undefined {
  if (target.newWorktree) return undefined;
  const wt = target.worktreePath?.trim();
  if (!wt || samePath(wt, repo.path)) return undefined;
  if (target.repoPath && !samePath(target.repoPath, repo.path)) return undefined; // --repo pointed elsewhere
  return wt;
}

/**
 * Turn a requested model name into a concrete catalog id. Short aliases are the
 * documented way to ask for a model from the CLI ("opus", "astra", "5.6-terra"),
 * so an unmatched name is a typo, not a new model: refuse it here rather than
 * letting session creation fail later where nothing surfaces the reason.
 */
function resolveModelName(requested: string): string {
  const resolved = resolveModelAlias(requested);
  if (getModelById(resolved)) return resolved;
  const s = get(settings);
  const known = [
    ...(s.enabled_providers.claude ? s.enabled_models : []),
    ...(s.enabled_providers.openai ? s.enabled_openai_models : []),
  ]
    .map((id) => getModelById(id)?.id)
    .filter((id): id is string => !!id);
  throw new CliError(`Unknown model "${requested}". Available: ${known.join(', ') || '(none enabled)'}`);
}

/**
 * Model/effort/account: explicit request values → the invoking session's (when the
 * CLI ran inside one) → the app defaults for the repo. **The provider follows from
 * the model** — there is no separate provider choice.
 */
function resolveLaunch(target: CliTarget, repo: RepoConfig, invoking?: SdkSession): ResolvedLaunch {
  const s = get(settings);
  const base = snapshotLaunchConfigForRepo(repo);
  const requested = target.model?.trim();

  const requestedAccount = target.account?.trim() || undefined;
  const autoAccount = requestedAccount?.toLowerCase() === 'auto';
  const account =
    requestedAccount && !autoAccount
      ? findAccount(requestedAccount, invoking?.provider ?? base.provider)
      : undefined;

  // Without a model, a requested account picks the provider (an account belongs to
  // one). `target.provider` only survives for older `ow` binaries that still send
  // it; a requested model always wins over both.
  const pinnedProvider = requested
    ? undefined
    : account
      ? toProvider(account.provider)
      : (target.provider ?? undefined);

  const model = requested
    ? resolveModelName(requested)
    : pinnedProvider
      ? pinnedProvider === (invoking?.provider ?? base.provider)
        ? (invoking?.model ?? base.model)
        : pinnedProvider === 'openai'
          ? s.openai_model
          : s.default_model
      : (invoking?.model ?? base.model);

  const provider = getProviderForModel(model);
  if (!(provider === 'openai' ? s.enabled_providers.openai : s.enabled_providers.claude)) {
    throw new CliError(
      `Model "${model}" needs the ${provider === 'openai' ? 'Codex' : 'Claude'} provider, which is disabled in Settings → General`
    );
  }

  // Effort follows the invoking session even across providers (the model may have
  // moved the run to Codex; the requested thinking depth still applies), clamped to
  // what the chosen model actually accepts.
  const effortLevel: EffortLevel = clampEffortForModel(
    target.effort
      ? target.effort === 'off'
        ? null
        : target.effort
      : (invoking?.effortLevel ?? base.effortLevel),
    model
  );

  // An account belongs to one provider, so it is only inheritable within it.
  // "auto" skips inheritance: the account is left open and picked at launch (by
  // usage pace when that is on, else the repo's preferred account).
  const accountId = account
    ? checkAccountForLaunch(account, repo, provider)
    : autoAccount
      ? undefined
      : invoking && (invoking.provider ?? 'claude') === provider
        ? inheritedAccountId(invoking.accountId, toSdkProvider(provider))
        : provider === base.provider
          ? base.accountId
          : s.account_auto_select === 'pace'
            ? undefined // picked by usage pace at launch
            : defaultAccountIdForRepo(s.accounts, repo, toSdkProvider(provider));

  return { model, effortLevel, provider, accountId };
}

function toProvider(provider: SdkProvider): Provider {
  return provider === 'OpenAI' ? 'openai' : 'claude';
}

function toSdkProvider(provider: Provider): SdkProvider {
  return provider === 'openai' ? 'OpenAI' : 'Claude';
}

function providerName(provider: Provider): string {
  return provider === 'openai' ? 'Codex' : 'Claude';
}

/** Every account of an enabled provider, machine logins included (disabled ones too). */
function knownAccounts(): AgentAccount[] {
  const s = get(settings);
  return [
    defaultAccountFor('Claude', s.accounts),
    defaultAccountFor('OpenAI', s.accounts),
    ...(s.accounts ?? []).filter((a) => !isDefaultAccountId(a.id)),
  ].filter((a) => (a.provider === 'OpenAI' ? s.enabled_providers.openai : s.enabled_providers.claude));
}

function describeAccount(a: AgentAccount): string {
  return `"${a.label}" (${a.id}, ${providerName(toProvider(a.provider))})`;
}

/**
 * The account `--account` names: exact id, then exact label, then a unique part of
 * a label (or id prefix) — all case-insensitive. Ties across providers go to
 * `preferProvider` ("default" matches both machine logins).
 */
function findAccount(requested: string, preferProvider: Provider): AgentAccount {
  const all = knownAccounts();
  const q = requested.toLowerCase();
  const byId = all.filter((a) => a.id.toLowerCase() === q);
  const byLabel = all.filter((a) => a.label.trim().toLowerCase() === q);
  const byPart = all.filter((a) => a.label.toLowerCase().includes(q) || a.id.toLowerCase().startsWith(q));
  let matches = byId.length > 0 ? byId : byLabel.length > 0 ? byLabel : byPart;
  if (matches.length > 1) {
    const preferred = matches.filter((a) => toProvider(a.provider) === preferProvider);
    if (preferred.length > 0) matches = preferred;
  }
  if (matches.length === 0) {
    throw new CliError(
      `Unknown account "${requested}". Accounts: ${all.map(describeAccount).join(', ')} (see \`ow accounts\`)`
    );
  }
  if (matches.length > 1) {
    throw new CliError(`Account "${requested}" is ambiguous: ${matches.map(describeAccount).join(', ')}`);
  }
  return matches[0];
}

/** Refuse an account the launch can't use; returns its id (machine logins as `default-*`). */
function checkAccountForLaunch(account: AgentAccount, repo: RepoConfig, provider: Provider): string {
  if (toProvider(account.provider) !== provider) {
    throw new CliError(
      `Account "${account.label}" is a ${providerName(toProvider(account.provider))} account, but the model runs on ${providerName(provider)}. Pick a ${providerName(provider)} account or a matching --model.`
    );
  }
  if (account.disabled) {
    throw new CliError(`Account "${account.label}" is disabled in Settings → Accounts`);
  }
  const allowed = allowedAccountsForRepo(get(settings).accounts, repo, account.provider);
  if (!allowed.some((a) => a.id === account.id)) {
    throw new CliError(
      `Account "${account.label}" is not allowed in repository "${repo.name}". Allowed: ${allowed.map((a) => `"${a.label}"`).join(', ')}`
    );
  }
  // A `default-*` id is kept as an explicit machine-login pick, so pace auto-select
  // doesn't re-route it (normalized to undefined when the session is created).
  return account.id;
}

/** How a launch's account reads in an ack. */
function accountNote(accountId: string | undefined): string {
  if (accountId) {
    const account = accountById(get(settings).accounts, accountId);
    return ` · account "${account?.label ?? accountId}"`;
  }
  return isPaceAutoSelectEnabled() ? ' · account picked by usage pace at launch' : '';
}

function targetSummary(schedule: Schedule): string {
  if (schedule.target.kind === 'message') {
    const session = findSession(schedule.target.sessionId);
    return `follow-up in session "${session ? sessionName(session) : schedule.target.sessionId}"`;
  }
  const repo = findRepoById(get(repos).list, schedule.target.repoId);
  const where = schedule.target.useWorktree
    ? ' (new worktree)'
    : schedule.target.worktreePath
      ? ` (worktree ${basename(schedule.target.worktreePath)})`
      : '';
  return `new session · ${repo?.name ?? 'unknown repo'}${where}${accountNote(schedule.target.accountId)}`;
}

function isBusy(session: SdkSession): boolean {
  return session.status === 'querying' || session.status === 'initializing';
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleSchedule(req: CliRequest): Promise<CliAck> {
  const target = requireTarget(req);
  const prompt = requirePrompt(req);
  if (!isValidScheduleSpec(req.when)) throw new CliError('Invalid or missing schedule timing');
  if (req.when.kind === 'at' && req.when.at <= Date.now()) {
    throw new CliError(`That time is already in the past (${new Date(req.when.at).toLocaleString()})`);
  }

  const invoking = findSession(req.sessionId);
  const repo = resolveRepo(target, req.cwd);
  const repoId = requireRepoId(repo);
  const worktreePath = resolveWorktree(target, repo);
  const launch = resolveLaunch(target, repo, invoking);

  let scheduleTarget: Schedule['target'];
  if (target.mode === 'same_session') {
    if (!invoking) {
      throw new CliError('--same-session needs a live OpenWhisperer session (run ow from inside one)');
    }
    scheduleTarget = {
      kind: 'message',
      sessionId: invoking.id,
      ifSessionGone: 'launch_new',
      fallback: { repoId, ...launch, ...(worktreePath ? { worktreePath } : {}) },
    };
  } else {
    scheduleTarget = {
      kind: 'session',
      repoId,
      ...launch,
      useWorktree: !!target.newWorktree,
      ...(worktreePath ? { worktreePath } : {}),
    };
  }

  const item = schedules.add({
    target: scheduleTarget,
    prompt,
    when: req.when,
    label: req.label?.trim() || undefined,
    waitForIdle: !!req.waitForIdle,
    catchUp: req.catchUp === 'skip' ? 'skip' : 'run_once',
    source: 'cli',
  });
  if (item.nextFireAt == null) {
    schedules.remove(item.id);
    throw new CliError('That schedule would never fire (no upcoming occurrence)');
  }
  if (item.nextFireAt <= Date.now()) void evaluateSchedulesNow();

  return {
    ok: true,
    kind: 'schedule',
    message: `Scheduled "${item.label}" — ${describeScheduleSpec(item.when)} · ${targetSummary(item)}`,
    scheduleId: item.id,
    label: item.label,
    nextFireAt: item.nextFireAt,
    repo: repo.name,
    cwd: worktreePath ?? repo.path,
  };
}

async function handleRun(req: CliRequest): Promise<CliAck> {
  const target = requireTarget(req);
  const prompt = requirePrompt(req);
  const invoking = findSession(req.sessionId);
  let repo: RepoConfig;
  let registered: string | null = null;
  try {
    repo = resolveRepo(target, req.cwd);
  } catch (error) {
    // `--add-repo`: register the folder, then launch in it.
    if (!(error instanceof CliError) || !target.register || target.mode === 'same_session') throw error;
    const result = await registerRepo(target.register);
    repo = result.repo;
    registered = result.message;
  }
  const repoId = requireRepoId(repo);
  const worktreePath = resolveWorktree(target, repo);
  const launch = resolveLaunch(target, repo, invoking);

  if (target.mode === 'same_session') {
    if (!invoking) {
      throw new CliError('--same-session needs a live OpenWhisperer session (run ow from inside one)');
    }
    // Park it as a due message-target schedule rather than calling sendPrompt directly:
    // the driver waits for the session to be idle instead of colliding with a running
    // turn, and the run shows up in the schedule history.
    const now = Date.now();
    const item = schedules.add({
      target: {
        kind: 'message',
        sessionId: invoking.id,
        ifSessionGone: 'launch_new',
        fallback: { repoId, ...launch, ...(worktreePath ? { worktreePath } : {}) },
      },
      prompt,
      when: { kind: 'at', at: now },
      nextFireAt: now,
      label: req.label?.trim() || undefined,
      waitForIdle: false,
      catchUp: 'run_once',
      source: 'cli',
    });
    void evaluateSchedulesNow();
    const name = sessionName(invoking);
    return {
      ok: true,
      kind: 'run',
      message: isBusy(invoking)
        ? `Queued follow-up for session "${name}" — it will be sent when the session is idle`
        : `Sent follow-up to session "${name}"`,
      sessionId: invoking.id,
      scheduleId: item.id,
      repo: repo.name,
      cwd: invoking.cwd,
    };
  }

  // `--wait-idle` rides the Smart Queue's after_sessions rail: parked until the
  // target repo/worktree scope has no running session.
  const sessionId = await launchSession({
    prompt,
    repo,
    ...launch,
    useWorktree: !!target.newWorktree,
    ...(worktreePath ? { worktreePath } : {}),
    ...(req.waitForIdle ? { schedule: 'after_sessions' as const } : {}),
    onWorktreeError: 'fail',
  });
  const where = target.newWorktree
    ? ' (new worktree)'
    : worktreePath
      ? ` (worktree ${basename(worktreePath)})`
      : '';
  const launched = findSession(sessionId);
  const parked = launched?.status === 'queued';
  // A started session carries its resolved account; a parked one may still pick it at dispatch.
  const account = parked
    ? launch.accountId
      ? accountById(get(settings).accounts, launch.accountId)
      : undefined
    : launched
      ? sessionAccount(get(settings).accounts, launched.accountId, launched.provider ?? launch.provider)
      : undefined;
  const onAccount = account ? ` on account "${account.label}"` : '';
  await flushCliStatus();
  return {
    ok: true,
    kind: 'run',
    message: (registered ? `${registered}\n` : '') + (parked
      ? req.waitForIdle
        ? `Session queued in ${repo.name}${where}${onAccount} — starts when the worktree is idle`
        : `Session queued in ${repo.name}${where}${onAccount} — the account's usage window is exhausted; it starts at reset`
      : `Started session in ${repo.name}${where}${onAccount}`),
    ...(registered ? { registered } : {}),
    sessionId,
    repo: repo.name,
    cwd: worktreePath ?? repo.path,
    account: account ? { id: account.id, label: account.label } : null,
  };
}

/** The one schedule a full id or unambiguous id prefix names. */
function findScheduleById(raw: string | undefined): Schedule {
  const q = (raw ?? '').trim();
  if (!q) throw new CliError('Missing schedule id');
  const all = get(schedules);
  let matches = all.filter((s) => s.id === q);
  if (matches.length === 0) matches = all.filter((s) => s.id.startsWith(q));
  if (matches.length === 0) throw new CliError(`No schedule with id ${q}`);
  if (matches.length > 1) throw new CliError(`Ambiguous id prefix ${q} (${matches.length} matches)`);
  return matches[0];
}

function handleCancel(req: CliRequest): CliAck {
  const match = findScheduleById(req.scheduleId);
  schedules.remove(match.id);
  return { ok: true, kind: 'cancel', message: `Deleted schedule "${match.label}" (${match.id})` };
}

/**
 * Edit a schedule's prompt and/or label in place. The id, timing, history and
 * run count stay, so a recurring job keeps its cadence and record — unlike
 * cancelling and scheduling it again.
 */
function handleUpdate(req: CliRequest): CliAck {
  const match = findScheduleById(req.scheduleId);
  const prompt = typeof req.prompt === 'string' && req.prompt.trim() ? req.prompt : undefined;
  const label = typeof req.label === 'string' ? req.label : undefined;
  if (prompt === undefined && label === undefined) {
    throw new CliError('Nothing to update: pass a new prompt and/or --label');
  }
  schedules.update(match.id, {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(label !== undefined ? { label } : {}),
  });
  const updated = schedules.getSchedule(match.id) ?? match;
  const changed = [prompt !== undefined ? 'prompt' : null, label !== undefined ? 'label' : null]
    .filter(Boolean)
    .join(' and ');
  return {
    ok: true,
    kind: 'update',
    message: `Updated the ${changed} of schedule "${updated.label}" (${updated.id})`,
    schedule: listItem(updated),
  };
}

/** One schedule as `list` (and `update`) report it, prompt included. */
function listItem(s: Schedule) {
  return {
    id: s.id,
    label: s.label,
    when: describeScheduleSpec(s.when),
    nextFireAt: s.nextFireAt,
    enabled: s.enabled,
    target: targetSummary(s),
    source: s.source ?? 'app',
    prompt: s.prompt,
    lastRunAt: s.lastRunAt ?? null,
    runCount: s.runCount,
  };
}

function handleList(): CliAck {
  const items = [...get(schedules)].sort(
    (a, b) => (a.nextFireAt ?? Number.MAX_SAFE_INTEGER) - (b.nextFireAt ?? Number.MAX_SAFE_INTEGER)
  );
  return {
    ok: true,
    kind: 'list',
    message: `${items.length} schedule${items.length === 1 ? '' : 's'}`,
    schedules: items.map(listItem),
  };
}

function firstLine(text: string, max = 60): string {
  const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * `ow pile add`: a text item in the Pile (no dictation cleanup — the text is
 * agent-written), tagged with the invoking session. The repo comes from `--repo`
 * (unknown name → refused) or the CLI's cwd; an unregistered cwd just leaves the
 * repo open for the Pile's usual LLM recommendation.
 */
function handlePileAdd(req: CliRequest): CliAck {
  if (!pile.isLoaded()) throw new CliError('The Pile has not loaded yet; retry in a moment');
  const text = typeof req.text === 'string' ? req.text.trim() : '';
  if (!text) throw new CliError('The text is empty');
  const target = requireTarget(req);

  let repo: RepoConfig | undefined;
  if (target.repo?.trim()) {
    repo = resolveRepo(target, req.cwd);
  } else {
    try {
      repo = resolveRepo(target, req.cwd);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
    }
  }

  const requestedModel = target.model?.trim();
  const model = requestedModel ? resolveModelName(requestedModel) : undefined;
  const invoking = findSession(req.sessionId);
  const title = req.title?.trim() || undefined;

  const itemId = pile.addTextItem({
    transcript: text,
    title,
    repoId: repo?.id,
    model,
    source: {
      kind: 'cli',
      ...(req.sessionId ? { session_id: req.sessionId } : {}),
      ...(invoking ? { session_name: sessionName(invoking) } : {}),
      ...(req.cwd ? { cwd: req.cwd } : {}),
      ...(target.branch ? { branch: target.branch } : {}),
    },
  });

  return {
    ok: true,
    kind: 'pile_add',
    message: `Added "${title ?? firstLine(text)}" to the Pile${
      repo ? ` (${repo.name})` : ' (no registered repository matched; the app will recommend one)'
    }`,
    itemId,
    repo: repo?.name ?? null,
  };
}

const LIST_EDITS = {
  quick_action: { key: 'quick_actions', noun: 'quick action', max: 60 },
  chip: { key: 'prompt_chips', noun: 'prompt chip', max: 40 },
} as const;

/**
 * `ow quick-action add|remove` / `ow chip add|remove`, applied through the
 * settings store's normal save so the in-memory config (and an open Settings
 * page) stays in sync. Entries compare case-insensitively, like Settings →
 * General; adding an existing entry is acknowledged as a no-op.
 */
async function handleListEdit(req: CliRequest, kind: 'quick_action' | 'chip'): Promise<CliAck> {
  const spec = LIST_EDITS[kind];
  const text = typeof req.text === 'string' ? req.text.trim() : '';
  if (!text) throw new CliError(`The ${spec.noun} text is empty`);
  if (req.op !== 'add' && req.op !== 'remove') {
    throw new CliError(`Unknown operation "${String(req.op)}" (use add|remove)`);
  }

  const current: string[] = get(settings)[spec.key] ?? [];
  const lower = text.toLowerCase();
  const exists = current.some((entry) => entry.toLowerCase() === lower);

  let next: string[];
  if (req.op === 'add') {
    if (exists) {
      return {
        ok: true,
        kind,
        message: `The ${spec.noun} "${text}" already exists; nothing changed`,
        changed: false,
        entries: current,
      };
    }
    if (text.length > spec.max) {
      throw new CliError(`A ${spec.noun} must be ${spec.max} characters or fewer (this one is ${text.length})`);
    }
    next = [...current, text];
  } else {
    if (!exists) {
      throw new CliError(
        `No ${spec.noun} "${text}". Current: ${current.map((entry) => `"${entry}"`).join(', ') || '(none)'}`
      );
    }
    next = current.filter((entry) => entry.toLowerCase() !== lower);
  }

  await settings.save({ ...get(settings), [spec.key]: next });
  return {
    ok: true,
    kind,
    message: `${req.op === 'add' ? 'Added' : 'Removed'} ${spec.noun} "${text}"`,
    changed: true,
    entries: next,
  };
}

/** Max wait for refreshing stale usage data before answering `ow accounts`. */
const ACCOUNTS_REFRESH_MS = 8000;

function usageWindow(w: RateLimitWindow | null | undefined) {
  if (!w) return null;
  const resetsAt = w.resets_at ? Date.parse(w.resets_at) : NaN;
  return {
    usedPercent: Math.round(w.utilization),
    resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
  };
}

/** Round a headroom number for output (null stays null). */
function round2(n: number | null): number | null {
  return n == null ? null : Math.round(n * 100) / 100;
}

/**
 * `ow accounts`: every selectable account of each enabled provider with its live
 * usage (5h / 7d windows, per-model weekly caps, extra usage), the pace headroom
 * auto-select ranks by, whether the repo of the CLI's cwd allows it, and which
 * account a new session would get right now. Stale usage is refreshed first.
 */
async function handleAccounts(req: CliRequest): Promise<CliAck> {
  const s = get(settings);
  let repo: RepoConfig | undefined;
  if (req.target) {
    try {
      repo = resolveRepo(requireTarget(req), req.cwd);
    } catch (error) {
      // Outside a registered repo: list every account, just without the repo view.
      if (!(error instanceof CliError) || req.target.repo?.trim()) throw error;
    }
  }

  const providers: Provider[] = [
    ...(s.enabled_providers.claude ? (['claude'] as const) : []),
    ...(s.enabled_providers.openai ? (['openai'] as const) : []),
  ];
  const listed = providers.map((provider) => ({
    provider,
    accounts: accountsForProvider(s.accounts, toSdkProvider(provider)),
    allowed: allowedAccountsForRepo(s.accounts, repo, toSdkProvider(provider)),
  }));

  await Promise.race([
    Promise.all(
      listed.flatMap(({ provider, accounts }) =>
        accounts.map((a) => rateLimitStoreForAccount(a.id, provider).fetchIfStale().catch(() => undefined))
      )
    ),
    new Promise((resolve) => setTimeout(resolve, ACCOUNTS_REFRESH_MS)),
  ]);

  const pace = isPaceAutoSelectEnabled();
  const now = Date.now();
  const out = listed.flatMap(({ provider, accounts, allowed }) => {
    const next = pace && allowed.length > 1 ? pickAccountByPace(allowed, rateLimitStateFor, now).account : allowed[0];
    return accounts.map((a) => {
      const state = rateLimitStateFor(a);
      const score = scoreAccount(state, a.id, now);
      const data = state?.data;
      const extra = data?.extra_usage;
      return {
        id: a.id,
        label: a.label,
        provider,
        machineLogin: isDefaultAccountId(a.id),
        allowedInRepo: allowed.some((x) => x.id === a.id),
        nextAutoPick: next?.id === a.id,
        authExpired: score.authExpired,
        fetchedAt: state?.lastFetched ?? null,
        error: data ? null : (state?.error ?? state?.lastError ?? null),
        usage: data
          ? {
              fiveHour: usageWindow(data.five_hour),
              sevenDay: usageWindow(data.seven_day),
              modelWeekly: (data.scoped_windows ?? [])
                .filter((w) => w.is_active)
                .map((w) => ({ model: w.model, ...usageWindow(w) })),
              extraUsage: extra?.is_enabled
                ? { usedCents: extra.used_credits, limitCents: extra.monthly_limit }
                : null,
            }
          : null,
        headroom: {
          score: round2(score.score),
          fiveHour: round2(score.fiveHour),
          sevenDay: round2(score.sevenDay),
          unknown: score.unknown,
        },
      };
    });
  });

  return {
    ok: true,
    kind: 'accounts',
    message: `${out.length} account${out.length === 1 ? '' : 's'}${repo ? ` · repository ${repo.name}` : ''} · auto-select ${pace ? 'by usage pace' : 'off (the repo’s first allowed account)'}`,
    repo: repo?.name ?? null,
    autoSelect: pace ? 'pace' : 'off',
    accounts: out,
  };
}

// ---------------------------------------------------------------------------
// Repositories (`ow repo add|remove`, `ow run --add-repo`)
// ---------------------------------------------------------------------------

/** The CLI sends forward-slash paths; store Windows paths the way the folder picker does. */
function nativePath(p: string): string {
  return /^[A-Za-z]:\//.test(p) || p.startsWith('//') ? p.replace(/\//g, '\\') : p;
}

function repoSummary(r: RepoConfig) {
  return { id: r.id ?? null, name: r.name, path: r.path, githubUrl: r.github_url ?? null, ghUser: r.gh_user ?? null };
}

/** Owner segment of a normalized GitHub URL ("https://host/owner/repo"). */
function githubUrlOwner(url: string): string | null {
  const parts = url.split('/').filter(Boolean);
  return parts.length >= 4 ? parts[2] : null;
}

/**
 * What the repository view does right after a repo is added by hand: detect the
 * GitHub remote, then pin the logged-in gh account whose name matches its owner.
 * Best-effort; failures leave the fields unset, as in the app.
 */
async function detectGithubDefaults(repoId: string, path: string): Promise<void> {
  try {
    const url = await invoke<string | null>('detect_github_url', { repoPath: path });
    if (!url) return;
    const updates: Partial<RepoConfig> = { github_url: url };
    try {
      const gh = await invoke<{ installed: boolean; accounts: { username: string }[] }>('list_gh_accounts');
      const owner = githubUrlOwner(url)?.toLowerCase();
      const match = owner ? gh.accounts.find((a) => a.username.toLowerCase() === owner) : undefined;
      if (match) updates.gh_user = match.username;
    } catch {
      /* gh missing: same as the app, no account pinned */
    }
    const index = get(repos).list.findIndex((r) => r.id === repoId);
    if (index >= 0) await repos.updateRepo(index, updates);
  } catch (error) {
    console.warn('[cli-inbox] GitHub remote detection failed:', error);
  }
}

/**
 * Register a folder as a repository with the same defaults as adding it by hand
 * (`add_repo` + GitHub detection). Safe to repeat: an already registered path is
 * reported, not added twice. Refuses a subfolder or linked worktree of a git repo
 * (sessions there already resolve to the main checkout) and a duplicate name.
 */
async function registerRepo(spec: RepoSpec): Promise<{ repo: RepoConfig; changed: boolean; message: string }> {
  const raw = typeof spec?.path === 'string' ? spec.path.trim() : '';
  if (!raw) throw new CliError('Missing repository path');
  const path = nativePath(raw);
  const list = get(repos).list;

  const existing = list.find((r) => samePath(r.path, path));
  if (existing) {
    return { repo: existing, changed: false, message: `Already registered: "${existing.name}" (${existing.path})` };
  }
  if (!(await invoke<boolean>('path_is_dir', { path }))) throw new CliError(`Not a folder: ${path}`);
  if (spec.repoPath && !samePath(spec.repoPath, path)) {
    if (spec.worktreePath && samePath(spec.worktreePath, path)) {
      const main = list.find((r) => samePath(r.path, spec.repoPath!));
      throw new CliError(
        `${path} is a worktree of ${nativePath(spec.repoPath)}${main ? ` (registered as "${main.name}")` : ''}; register the main checkout instead — sessions in its worktrees belong to it.`
      );
    }
    throw new CliError(`${path} is inside the git repository ${nativePath(spec.repoPath)}; register the repository root instead.`);
  }

  const name = spec.name?.trim() || basename(path);
  const clash = list.find((r) => r.name.toLowerCase() === name.toLowerCase());
  if (clash) {
    throw new CliError(`A repository named "${clash.name}" is already registered (${clash.path}). Pass --name <another name>.`);
  }

  await repos.addRepo(path, name);
  const created = get(repos).list.find((r) => samePath(r.path, path));
  if (!created?.id) throw new CliError(`Registering ${path} failed; check the app log`);
  await detectGithubDefaults(created.id, path);
  const repo = get(repos).list.find((r) => r.id === created.id) ?? created;
  return {
    repo,
    changed: true,
    message: `Registered repository "${repo.name}" (${repo.path})${
      spec.repoPath ? '' : ' — not a git repository: worktrees, branches and PR features will not work there'
    }`,
  };
}

async function handleRepoAdd(req: CliRequest): Promise<CliAck> {
  if (!req.repoSpec) throw new CliError('Missing repository path');
  const { repo, changed, message } = await registerRepo(req.repoSpec);
  return { ok: true, kind: 'repo_add', message, changed, repo: repoSummary(repo) };
}

/** Does this session work in `repo` (by id, or by a cwd in the checkout or one of its worktrees)? */
function sessionInRepo(s: SdkSession, repo: RepoConfig): boolean {
  if (repo.id && s.repoId === repo.id) return true;
  if (!s.cwd) return false;
  const cwd = normalizeScopePath(s.cwd);
  const root = normalizeScopePath(repo.path);
  return cwd === root || cwd.startsWith(`${root}/`) || cwd.startsWith(`${root}-worktrees/`);
}

/**
 * Unregister a repository (its files are untouched). Refused while live sessions
 * work in it unless forced — they would lose their repo link (icon, PR detection,
 * validation settings). Never applied late: a stale removal must not fire on launch.
 */
async function handleRepoRemove(req: CliRequest): Promise<CliAck> {
  const q = (req.repo ?? '').trim();
  if (!q) throw new CliError('Missing repository name or path');
  const list = get(repos).list;
  const ql = q.toLowerCase();
  const index = list.findIndex((r) => r.name.toLowerCase() === ql || samePath(r.path, nativePath(q)));
  if (index < 0) {
    throw new CliError(`Unknown repository "${q}". Registered: ${list.map((r) => r.name).join(', ') || '(none)'}`);
  }
  const repo = list[index];
  const live = get(sdkSessions).filter((s) => sessionInRepo(s, repo));
  if (live.length > 0 && !req.force) {
    throw new CliError(
      `${live.length} live session${live.length === 1 ? ' works' : 's work'} in "${repo.name}" (${live
        .slice(0, 5)
        .map((s) => `${s.id.slice(0, 8)} "${sessionName(s)}"`)
        .join(', ')}). Archive them first, or pass --force to remove the repository anyway.`
    );
  }
  const scheduled = get(schedules).filter(
    (sc) =>
      (sc.target.kind === 'session' && sc.target.repoId === repo.id) ||
      (sc.target.kind === 'message' && sc.target.fallback?.repoId === repo.id)
  ).length;
  await repos.removeRepo(index);
  return {
    ok: true,
    kind: 'repo_remove',
    message: `Removed repository "${repo.name}" (${repo.path}) from OpenWhisperer; its files are untouched${
      scheduled ? `. Warning: ${scheduled} schedule${scheduled === 1 ? '' : 's'} target it and will fail until it is registered again` : ''
    }`,
    repo: repoSummary(repo),
  };
}

// ---------------------------------------------------------------------------
// Driving other sessions (`ow send|stop|archive|reopen`)
// ---------------------------------------------------------------------------

/** The live session a full id or unique id prefix names. */
function findTargetSession(raw: string | undefined): SdkSession {
  const q = (raw ?? '').trim();
  if (!q) throw new CliError('Missing session id');
  const all = get(sdkSessions);
  const exact = all.find((s) => s.id === q);
  if (exact) return exact;
  const matches = all.filter((s) => s.id.startsWith(q));
  if (matches.length === 0) {
    throw new CliError(
      `No live session with id ${q}. Archived sessions can't be driven until they are reopened (\`ow reopen <id>\`, or the app's Archive); see \`ow status\` or \`ow sessions\`.`
    );
  }
  if (matches.length > 1) {
    throw new CliError(
      `Ambiguous session id prefix ${q} (${matches.length} match: ${matches
        .slice(0, 5)
        .map((s) => `${s.id.slice(0, 12)} "${sessionName(s)}"`)
        .join(', ')}${matches.length > 5 ? ', …' : ''}). Use more characters.`
    );
  }
  return matches[0];
}

function describeSession(s: SdkSession): string {
  return `"${sessionName(s)}" (${s.id})`;
}

/** First line of the prompt that started the session's current (or last) turn. */
function currentTurnPrompt(s: SdkSession): string | null {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.type === 'user' && !m.queued && !m.parentToolUseId) return firstLine(m.content ?? '', 80) || null;
  }
  return null;
}

/** How far down an agent-to-agent chain a send from `invoking` would be (1 = first hop). */
function nextHop(invoking: SdkSession | undefined): number {
  if (!invoking) return 1;
  for (let i = invoking.messages.length - 1; i >= 0; i--) {
    const m = invoking.messages[i];
    if (m.type === 'user' && !m.queued && !m.parentToolUseId) return (m.sentBy?.hop ?? 0) + 1;
  }
  return 1;
}

/**
 * Send-time provenance for an `ow send` turn, like the schedule notice:
 * descriptive only, so the receiving agent knows the words aren't the user's.
 */
function agentMessageNotice(invoking: SdkSession | undefined): string {
  const lines = invoking
    ? [
        'This message was sent by another agent session through the OpenWhisperer `ow` CLI. The user did not type it.',
        '',
        `Sender: "${sessionName(invoking)}" (session ${invoking.id})`,
      ]
    : ['This message was sent through the OpenWhisperer `ow` CLI from a terminal or script, not typed in the app.'];
  return `<system-message>\n${lines.join('\n')}\n</system-message>`;
}

/**
 * `ow send <id>`: a follow-up turn in another session, marked as agent-sent in the
 * transcript. Sent now by default — into a working session it joins the running
 * turn (stream-injected, like "Send now"). `--queue` parks it until the session is
 * idle instead (the "send when this session is idle" rail, a ghost bubble the user
 * can cancel). Blocked on the user (question / plan / permission) → refused unless
 * `--queue`, since only the user can answer those. Never to the invoking session.
 */
async function handleSend(req: CliRequest): Promise<CliAck> {
  const prompt = requirePrompt(req);
  const target = findTargetSession(req.targetSessionId);
  if (req.sessionId && target.id === req.sessionId) {
    throw new CliError('That is the session running this command. To queue a follow-up for yourself, use `ow run --same-session`.');
  }
  const invoking = findSession(req.sessionId);
  const hop = nextHop(invoking);
  if (hop > MAX_AGENT_HOPS) {
    throw new CliError(
      `Refused: this would be agent-to-agent message #${hop} in a row with no turn from the user in between (limit ${MAX_AGENT_HOPS}). Stop and report back to the user instead.`
    );
  }

  const before = cliSessionStatus(target);
  if (target.contextOverflow) {
    throw new CliError(`Session ${describeSession(target)} ran out of context and can't continue; the user has to fork it or start fresh.`);
  }
  if (before.state === 'draft') {
    throw new CliError(`Session ${describeSession(target)} hasn't been launched yet (${target.status}); only the user can start it in the app.`);
  }
  if (before.state === 'queued') {
    throw new CliError(
      `Session ${describeSession(target)} is queued and hasn't started (${before.queueReason ?? 'waiting'}); send once it runs (\`ow wait ${target.id.slice(0, 8)}\`).`
    );
  }
  if (before.waitingFor && !req.queue) {
    throw new CliError(
      `Session ${describeSession(target)} is waiting for the user (${before.waitingFor.kind}: "${before.waitingFor.summary}"). Only the user can answer that in the app. Tell the user, and send your message once it is answered.`
    );
  }

  const sentBy: MessageSender = {
    via: 'cli',
    ...(invoking ? { sessionId: invoking.id, sessionName: sessionName(invoking) } : {}),
    hop,
  };
  const parkedBefore = parkedTurnsOf(target).length;
  const cursor = target.messages.length;
  const opts = { systemNotice: agentMessageNotice(invoking), sentBy };
  // Default: send now — into a working session the message is stream-injected into
  // its running turn, like the app's "Send now". `--queue` (or a session blocked on
  // the user) parks it until the session is idle instead.
  const sendNow = !req.queue && !before.waitingFor;
  if (sendNow) {
    await sdkSessions.sendPrompt(target.id, prompt, undefined, opts);
  } else {
    await sdkSessions.queueTurnAfterSessions(target.id, prompt, undefined, 'session', undefined, opts);
  }
  await flushCliStatus();

  const after = findSession(target.id) ?? target;
  const queued = parkedTurnsOf(after).length > parkedBefore;
  const ahead = parkedBefore;
  const why = sendNow
    ? 'its usage window is exhausted'
    : before.waitingFor
      ? `it is waiting for the user (${before.waitingFor.kind})`
      : before.state === 'working'
        ? 'it is working'
        : ahead > 0
          ? `${ahead} queued turn${ahead === 1 ? ' is' : 's are'} ahead of it`
          : 'its usage window is exhausted';
  return {
    ok: true,
    kind: 'send',
    message: queued
      ? `Queued for session ${describeSession(after)} — ${why}; it is sent when the session is free${ahead > 0 && !why.includes('ahead') ? ` (${ahead} queued turn${ahead === 1 ? '' : 's'} ahead)` : ''}`
      : before.state === 'working'
        ? `Sent to session ${describeSession(after)} — it was working; the message joins its current turn`
        : `Sent to session ${describeSession(after)}`,
    sessionId: after.id,
    queued,
    cursor,
    status: cliSessionStatus(after),
  };
}

/**
 * `ow stop <id>`: interrupt the session's running turn (same as its Stop button;
 * the session stays, idle). Refuses the invoking session unless `--self`.
 * Stopping ends the whole agent process, so a session with live subagents or
 * background commands is refused unless `--force`: agents used to stop a session
 * only to message it, which `ow send` does without losing that work.
 * Nothing running → ok with `stopped: false`, so a repeat is harmless.
 */
async function handleStop(req: CliRequest): Promise<CliAck> {
  const target = findTargetSession(req.targetSessionId);
  if (req.sessionId && target.id === req.sessionId && !req.self) {
    throw new CliError('That is the session running this command. Pass --self to stop your own turn.');
  }
  const before = cliSessionStatus(target);
  if (before.state !== 'working' && before.state !== 'waiting') {
    return {
      ok: true,
      kind: 'stop',
      message: `Nothing to stop: session ${describeSession(target)} is ${before.state}`,
      sessionId: target.id,
      stopped: false,
      status: before,
    };
  }
  const liveWork = describeLiveWork(target);
  if (liveWork && !req.force) {
    throw new CliError(
      `Not stopped: session ${describeSession(target)} still has ${liveWork} running, and a stop kills that for good. To tell it something, use \`ow send ${target.id.slice(0, 8)} "…"\` without stopping: it reads the message after its current tool call and its work keeps running. Pass --force (ow 0.7.0 or newer) only if that work should be thrown away.`
    );
  }
  const turn = currentTurnPrompt(target);
  await sdkSessions.stopQuery(target.id);
  await flushCliStatus();
  const after = findSession(target.id) ?? target;
  const pending = cliSessionStatus(after).pendingTurns;
  return {
    ok: true,
    kind: 'stop',
    message: `Stopped the running turn of session ${describeSession(after)}${turn ? ` — the turn started with "${turn}"` : ''}${
      before.waitingFor ? ` (it was waiting for the user: ${before.waitingFor.kind})` : ''
    }${liveWork ? `. Killed with it: ${liveWork}` : ''}${pending > 0 ? `. ${pending} queued turn${pending === 1 ? '' : 's'} will now be sent` : ''}`,
    sessionId: after.id,
    stopped: true,
    status: cliSessionStatus(after),
  };
}

/**
 * `ow archive <id>`: close the session into the archive (the app's close/archive).
 * A running turn is refused unless `--force`, which stops it first. Refuses the
 * invoking session unless `--self`.
 */
async function handleArchive(req: CliRequest): Promise<CliAck> {
  const target = findTargetSession(req.targetSessionId);
  if (req.sessionId && target.id === req.sessionId && !req.self) {
    throw new CliError('That is the session running this command. Pass --self to archive your own session.');
  }
  const before = cliSessionStatus(target);
  const running = before.state === 'working' || before.state === 'waiting';
  if (running && !req.force) {
    const liveWork = describeLiveWork(target);
    throw new CliError(
      `Session ${describeSession(target)} is ${before.state}${liveWork ? ` with ${liveWork} running` : ''}. Let it finish (\`ow wait ${target.id.slice(0, 8)}\`), or pass --force to stop it, which kills whatever it is running, and archive it.`
    );
  }
  const name = describeSession(target);
  const hadMessages = target.messages.length > 0;
  if (running) await sdkSessions.stopQuery(target.id);
  await sdkSessions.closeSession(target.id);
  await flushCliStatus();
  return {
    ok: true,
    kind: 'archive',
    message: hadMessages
      ? `Archived session ${name}${running ? ' (its running turn was stopped)' : ''}${
          before.queuedTurns > 0 ? `; ${before.queuedTurns} queued turn${before.queuedTurns === 1 ? '' : 's'} dropped` : ''
        }. Reopen it with \`ow reopen ${target.id.slice(0, 8)}\` or from the app's Archive.`
      : `Closed session ${name}; it had no messages, so nothing was archived`,
    sessionId: target.id,
    archived: hadMessages,
  };
}

interface ReopenResult {
  ok: boolean;
  /** What the caller asked for, as typed */
  query: string;
  outcome: 'reopened' | 'already_live' | 'not_found' | 'ambiguous' | 'failed';
  message: string;
  sessionId?: string;
  /** reopened: prompts of the turns that were still waiting when it was archived */
  droppedTurns?: string[];
  status?: CliSessionStatus;
}

async function reopenOne(query: string): Promise<ReopenResult> {
  const live = get(sdkSessions);
  const match = matchReopenTarget(
    query,
    live.map((s) => ({ id: s.id, name: sessionName(s) })),
    (await archive.allRestorable()).map((e) => ({ id: e.id, name: e.name || e.id.slice(0, 8) }))
  );
  if (match.kind === 'none') {
    return {
      ok: false,
      query,
      outcome: 'not_found',
      message: `No session with id ${query}, live or archived; see \`ow sessions\`.`,
    };
  }
  if (match.kind === 'ambiguous') {
    const { matches } = match;
    return {
      ok: false,
      query,
      outcome: 'ambiguous',
      message: `Ambiguous session id prefix ${query} (${matches.length} match: ${matches
        .slice(0, 5)
        .map((m) => `${m.id.slice(0, 12)} "${m.name}"${m.live ? ' (live)' : ''}`)
        .join(', ')}${matches.length > 5 ? ', …' : ''}). Use more characters.`,
    };
  }

  const { id, name } = match.session;
  const label = `"${name}" (${id})`;
  if (match.kind === 'live') {
    const session = findSession(id);
    return {
      ok: true,
      query,
      outcome: 'already_live',
      message: `Session ${label} is already live; nothing to reopen`,
      sessionId: id,
      status: session && cliSessionStatus(session),
    };
  }

  // Over the limit, the save that follows would archive the least recently active
  // session: this one again, or another one nobody asked to close.
  const { enabled, max_sessions } = get(settings).session_persistence;
  if (enabled && live.length >= max_sessions) {
    return {
      ok: false,
      query,
      outcome: 'failed',
      message: `Session ${label} was not reopened: ${live.length} sessions are live and the app keeps at most ${max_sessions}, so it would archive another one for it. Tell the user: they can close one, or raise "Maximum Sessions to Keep" in Settings → System.`,
      sessionId: id,
    };
  }

  try {
    const restored = await archive.unarchiveEntry(id, { background: true });
    const session = findSession(id);
    if (!restored || !session) throw new Error('the app could not restore it');
    const dropped = restored.droppedTurns;
    return {
      ok: true,
      query,
      outcome: 'reopened',
      message: `Reopened session ${label}${
        dropped.length > 0
          ? `; ${dropped.length} turn${dropped.length === 1 ? '' : 's'} still queued when it was archived ${dropped.length === 1 ? 'was' : 'were'} dropped, not sent: ${dropped.map((p) => `"${firstLine(p)}"`).join(', ')}`
          : ''
      }`,
      sessionId: id,
      droppedTurns: dropped,
      status: cliSessionStatus(session),
    };
  } catch (error) {
    console.error(`[cli-inbox] Failed to reopen session ${id}:`, error);
    return {
      ok: false,
      query,
      outcome: 'failed',
      message: `Session ${label} could not be reopened: ${error instanceof Error ? error.message : String(error)}`,
      sessionId: id,
    };
  }
}

/**
 * `ow reopen <id>...`: archived sessions back into the live list, the counterpart
 * of `ow archive`. In the background: the active session and view don't change and
 * no turn starts. One that fails doesn't stop the others; the ack is `ok: false`
 * if any failed, with every outcome in `results`.
 */
async function handleReopen(req: CliRequest): Promise<CliAck> {
  const queries = (req.targetSessionIds ?? []).map((q) => String(q).trim()).filter(Boolean);
  if (queries.length === 0) throw new CliError('Missing session id');
  const results: ReopenResult[] = [];
  for (const query of queries) results.push(await reopenOne(query));
  await flushCliStatus();
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    return { ok: false, kind: 'reopen', error: failed.map((r) => r.message).join('\n'), results };
  }
  return { ok: true, kind: 'reopen', message: results.map((r) => r.message).join('\n'), results };
}

async function handlePing(req: CliRequest): Promise<CliAck> {
  const version = await getVersion().catch(() => 'unknown');
  const invoking = findSession(req.sessionId);
  return {
    ok: true,
    kind: 'ping',
    message: `OpenWhisperer ${version}${dev ? ' (dev)' : ''}`,
    sessionId: invoking?.id ?? null,
  };
}

async function handle(req: CliRequest): Promise<CliAck> {
  if (req.version !== 1) {
    throw new CliError(`Unsupported request version ${req.version} — update the ow CLI or the app`);
  }
  if (!DURABLE_KINDS.has(req.kind) && Date.now() - (req.createdAt ?? 0) > STALE_MS) {
    throw new CliError('Request expired before the app could handle it (was the app closed?)');
  }
  switch (req.kind) {
    case 'schedule':
      return handleSchedule(req);
    case 'run':
      return handleRun(req);
    case 'cancel':
      return handleCancel(req);
    case 'update':
      return handleUpdate(req);
    case 'list':
      return handleList();
    case 'ping':
      return handlePing(req);
    case 'accounts':
      return handleAccounts(req);
    case 'pile_add':
      return handlePileAdd(req);
    case 'quick_action':
    case 'chip':
      return handleListEdit(req, req.kind);
    case 'repo_add':
      return handleRepoAdd(req);
    case 'repo_remove':
      return handleRepoRemove(req);
    case 'send':
      return handleSend(req);
    case 'stop':
      return handleStop(req);
    case 'archive':
      return handleArchive(req);
    case 'reopen':
      return handleReopen(req);
    default:
      throw new CliError(`Unknown request kind "${String(req.kind)}"`);
  }
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

async function processRequest(entry: unknown): Promise<void> {
  const req = entry as Partial<CliRequest>;
  const id = typeof req?.id === 'string' ? req.id : null;
  if (!id) {
    console.warn('[cli-inbox] Ignoring request without id:', entry);
    return;
  }
  let ack: CliAck;
  try {
    ack = await handle(req as CliRequest);
    console.info(`[cli-inbox] ${req.kind} ${id}: ${ack.ok ? ack.message : ack.error}`);
  } catch (error) {
    const message = error instanceof CliError ? error.message : `Internal error: ${String(error)}`;
    if (!(error instanceof CliError)) console.error('[cli-inbox] Request failed:', error);
    ack = { ok: false, error: message };
  }
  try {
    await invoke('write_cli_ack', { id, ack });
  } catch (error) {
    console.error('[cli-inbox] Failed to write ack:', error);
  }
}

let polling = false;

async function poll(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const raw = await invoke<unknown[]>('take_cli_requests');
    for (const entry of raw ?? []) await processRequest(entry);
  } catch (error) {
    console.error('[cli-inbox] Poll failed:', error);
  } finally {
    polling = false;
  }
}

let started = false;
let currentTeardown: (() => void) | null = null;

/**
 * Start polling the inbox. Idempotent. Call once from `(main)/+layout.svelte`
 * after `schedules.load()` (and the settings + Pile loads before it) — a schedule
 * request needs the store to be loaded, or the resulting persist would be refused
 * (and a durable request left in the inbox is applied on the next launch anyway).
 */
export function startCliInbox(): () => void {
  if (started && currentTeardown) return currentTeardown;
  started = true;

  const stopStatus = startCliStatus();
  void poll();
  let intervalId: ReturnType<typeof setInterval> | null = null;
  if (typeof window !== 'undefined') {
    intervalId = setInterval(() => void poll(), POLL_MS);
  }

  currentTeardown = () => {
    if (!started) return;
    started = false;
    currentTeardown = null;
    if (intervalId != null) clearInterval(intervalId);
    stopStatus();
  };
  return currentTeardown;
}
