// Type-only imports (erased at build), so this stays testable on its own.
import type { SdkSession } from '$lib/stores/sdkSessions';

/** What `ow reopen` needs to know about a session, live or archived. */
export interface ReopenCandidate {
  id: string;
  name: string;
}

export type ReopenMatch =
  | { kind: 'live'; session: ReopenCandidate }
  | { kind: 'archived'; session: ReopenCandidate }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matches: (ReopenCandidate & { live: boolean })[] };

/**
 * The session a full id or unique id prefix names, among live and archived ones
 * together (like `ow status`). An id in both lists counts as live.
 */
export function matchReopenTarget(
  query: string,
  live: ReopenCandidate[],
  archived: ReopenCandidate[]
): ReopenMatch {
  const liveIds = new Set(live.map((s) => s.id));
  const all = [
    ...live.map((s) => ({ ...s, live: true })),
    ...archived.filter((s) => !liveIds.has(s.id)).map((s) => ({ ...s, live: false })),
  ];
  const exact = all.find((s) => s.id === query);
  const matches = exact ? [exact] : all.filter((s) => s.id.startsWith(query));
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) return { kind: 'ambiguous', matches };
  const { live: isLive, ...session } = matches[0];
  return { kind: isLive ? 'live' : 'archived', session };
}

/**
 * The session with nothing left that would start by itself. Turns that were waiting
 * when it was archived come back with it, and the Smart Queue would send them within
 * seconds; a never-launched queued session would launch. Drops the waiting turns with
 * their ghost bubbles (`droppedTurns` = their prompts) and turns a queued launch back
 * into an editable draft, like "Remove from queue" (`sdkSessions.unschedule`).
 */
export function withoutPendingWork(session: SdkSession): { session: SdkSession; droppedTurns: string[] } {
  const parked = session.parkedTurns ?? [];
  let next = session;
  if (parked.length > 0 || session.messages.some((m) => m.queued)) {
    next = { ...next, parkedTurns: undefined, messages: session.messages.filter((m) => !m.queued) };
  }
  if (session.status === 'queued') {
    next = {
      ...next,
      status: 'setup',
      draftPrompt: session.preparedPrompt ?? session.draftPrompt,
      draftImages: session.preparedImages ?? session.draftImages,
      setupRepoPath: session.cwd || session.setupRepoPath,
      setupWorktreeMode: session.setupWorktreeMode ?? 'main',
      preparedPrompt: undefined,
      preparedImages: undefined,
      preparedSystemPrompt: undefined,
      preparedRepoRecommendation: undefined,
      queueInfo: null,
    };
  }
  return { session: next, droppedTurns: parked.map((t) => t.prompt) };
}
