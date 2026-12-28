import type { SdkSession } from '$lib/stores/sdkSessions';

const LABEL_CHARS = 60;
const MAX_LABELS = 5;

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * The work that dies with a session's running turn, in words: a stop ends the whole
 * agent process, so subagents and background commands go with it and can't be resumed.
 * Null when nothing would be lost. A dev server alone doesn't count (the agent just
 * starts it again), but it is listed next to work that does.
 */
export function describeLiveWork(
  s: Pick<SdkSession, 'liveSubagentIds' | 'liveBackgroundTasks'>
): string | null {
  const tasks = s.liveBackgroundTasks ?? [];
  const agentTasks = tasks.filter((t) => t.kind === 'agent');
  const commands = tasks.filter((t) => t.kind === 'command');
  const servers = tasks.filter((t) => t.kind === 'server');
  // The same subagent usually arrives on both channels, and either can miss one.
  const agentCount = Math.max(agentTasks.length, (s.liveSubagentIds ?? []).length);
  if (agentCount === 0 && commands.length === 0) return null;

  const counts: string[] = [];
  if (agentCount > 0) counts.push(plural(agentCount, 'subagent'));
  if (commands.length > 0) counts.push(plural(commands.length, 'background command'));
  if (servers.length > 0) counts.push(plural(servers.length, 'dev server'));

  const labels = [...agentTasks, ...commands, ...servers]
    .map((t) => t.label.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((l) => `"${l.length > LABEL_CHARS ? `${l.slice(0, LABEL_CHARS - 1)}…` : l}"`);
  if (labels.length === 0) return counts.join(', ');
  const more = labels.length > MAX_LABELS ? `, and ${labels.length - MAX_LABELS} more` : '';
  return `${counts.join(', ')} (${labels.slice(0, MAX_LABELS).join(', ')}${more})`;
}
