// Run: npx tsx --test src/lib/utils/changedFilesSchedule.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSY_INTERVAL_MS, QUIET_INTERVAL_MS, dueChecks, owningWorktree } from './changedFilesSchedule';

const NOW = 10_000_000;
const state = (o: { checked?: Record<string, number>; busy?: string[]; urgent?: string[] } = {}) => ({
  now: NOW,
  checkedAt: new Map(Object.entries(o.checked ?? {}).map(([p, ago]) => [p, NOW - ago])),
  busy: new Set(o.busy),
  urgent: new Set(o.urgent),
});

test('a worktree never checked is due, but unhurried', () => {
  assert.deepEqual(dueChecks(['a'], state()), { fast: [], slow: ['a'] });
});

test('a busy worktree comes back after the short interval, a quiet one does not', () => {
  const checked = { busy: BUSY_INTERVAL_MS, quiet: BUSY_INTERVAL_MS };
  assert.deepEqual(dueChecks(['busy', 'quiet'], state({ checked, busy: ['busy'] })), { fast: ['busy'], slow: [] });
  const recent = { busy: BUSY_INTERVAL_MS - 1 };
  assert.deepEqual(dueChecks(['busy'], state({ checked: recent, busy: ['busy'] })), { fast: [], slow: [] });
});

test('urgent beats a recent check; untracked urgent paths are ignored', () => {
  assert.deepEqual(dueChecks(['a'], state({ checked: { a: 1 }, urgent: ['a', 'elsewhere'] })), { fast: ['a'], slow: [] });
});

test('the longest-waiting quiet worktree goes first', () => {
  const checked = { a: QUIET_INTERVAL_MS, b: QUIET_INTERVAL_MS + 5, c: QUIET_INTERVAL_MS - 1 };
  assert.deepEqual(dueChecks(['a', 'b', 'c', 'new', 'new2'], state({ checked })).slow, ['new', 'new2', 'b', 'a']);
});

test('a session belongs to the closest worktree around its folder', () => {
  const tracked = new Set(['f:/repos/app', 'f:/repos/app/.claude/worktrees/x']);
  assert.equal(owningWorktree('f:/repos/app', tracked), 'f:/repos/app');
  assert.equal(owningWorktree('f:/repos/app/src/lib', tracked), 'f:/repos/app');
  assert.equal(owningWorktree('f:/repos/app/.claude/worktrees/x/src', tracked), 'f:/repos/app/.claude/worktrees/x');
  assert.equal(owningWorktree('f:/repos/app-worktrees/y', tracked), null);
  assert.equal(owningWorktree('/', tracked), null);
});
