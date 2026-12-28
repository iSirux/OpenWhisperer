// Run: npx tsx --test src/lib/utils/liveWork.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeLiveWork } from './liveWork';

const task = (kind: 'agent' | 'command' | 'server', label: string) => ({
  taskId: label,
  kind,
  label,
  startedAt: 0,
});

test('nothing running, or only a dev server, is nothing to lose', () => {
  assert.equal(describeLiveWork({}), null);
  assert.equal(describeLiveWork({ liveSubagentIds: [], liveBackgroundTasks: [] }), null);
  assert.equal(describeLiveWork({ liveBackgroundTasks: [task('server', 'npm run dev')] }), null);
});

test('names subagents first, then commands and servers', () => {
  assert.equal(
    describeLiveWork({
      liveBackgroundTasks: [
        task('server', 'npm run dev'),
        task('command', 'pnpm\n  check'),
        task('agent', 'Dark: the picture'),
      ],
    }),
    '1 subagent, 1 background command, 1 dev server ("Dark: the picture", "pnpm check", "npm run dev")'
  );
});

test('a subagent seen on both channels counts once; one seen only by the hook still counts', () => {
  assert.equal(
    describeLiveWork({ liveSubagentIds: ['a1'], liveBackgroundTasks: [task('agent', 'Build')] }),
    '1 subagent ("Build")'
  );
  assert.equal(describeLiveWork({ liveSubagentIds: ['a1', 'a2'] }), '2 subagents');
});

test('long labels are cut and long lists are capped', () => {
  const text = describeLiveWork({
    liveBackgroundTasks: [
      task('command', 'x'.repeat(200)),
      ...[1, 2, 3, 4, 5, 6].map((n) => task('command', `c${n}`)),
    ],
  });
  assert.equal(text, `7 background commands ("${'x'.repeat(59)}…", "c1", "c2", "c3", "c4", and 2 more)`);
});
