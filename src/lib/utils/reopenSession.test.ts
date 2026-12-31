// Run: npx tsx --test src/lib/utils/reopenSession.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchReopenTarget, withoutPendingWork } from './reopenSession';
import type { SdkSession } from '../stores/sdkSessions';

const live = [{ id: 'aaaa1111', name: 'Live' }];
const archived = [
  { id: 'aaaa2222', name: 'Old A' },
  { id: 'bbbb3333', name: 'Old B' },
];

test('full ids and unique prefixes find archived and live sessions', () => {
  assert.deepEqual(matchReopenTarget('bbbb', live, archived), { kind: 'archived', session: archived[1] });
  assert.deepEqual(matchReopenTarget('aaaa2222', live, archived), { kind: 'archived', session: archived[0] });
  assert.deepEqual(matchReopenTarget('aaaa1', live, archived), { kind: 'live', session: live[0] });
  assert.deepEqual(matchReopenTarget('ffff', live, archived), { kind: 'none' });
});

test('a prefix shared by a live and an archived session is ambiguous', () => {
  const match = matchReopenTarget('aaaa', live, archived);
  assert.equal(match.kind, 'ambiguous');
  assert.deepEqual(match.kind === 'ambiguous' && match.matches.map((m) => [m.id, m.live]), [
    ['aaaa1111', true],
    ['aaaa2222', false],
  ]);
});

test('an exact id wins over longer ids it is a prefix of, and live over an archive copy', () => {
  const longer = [{ id: 'aaaa11112', name: 'Longer' }, { id: 'aaaa1111', name: 'Stale copy' }];
  assert.deepEqual(matchReopenTarget('aaaa1111', live, longer), { kind: 'live', session: live[0] });
});

const session = (over: object) =>
  ({ id: 's', cwd: '/repo', status: 'idle', messages: [], ...over }) as unknown as SdkSession;

test('waiting turns and their ghosts are dropped, the conversation stays', () => {
  const said = { type: 'user', content: 'Do it', timestamp: 1 };
  const reply = { type: 'text', content: 'Done', timestamp: 2 };
  const ghost = { type: 'user', content: 'Later', queued: 'session_idle', queuedTurnId: 't', timestamp: 3 };
  const result = withoutPendingWork(
    session({
      messages: [said, ghost, reply],
      parkedTurns: [{ id: 't', reason: 'after_sessions', provider: 'claude', prompt: 'Later', queuedAt: 3 }],
    })
  );
  assert.deepEqual(result.session.messages, [said, reply]);
  assert.equal(result.session.parkedTurns, undefined);
  assert.deepEqual(result.droppedTurns, ['Later']);
});

test('a session with nothing waiting is returned as it is', () => {
  const s = session({ messages: [{ type: 'user', content: 'Hi', timestamp: 1 }] });
  assert.equal(withoutPendingWork(s).session, s);
});

test('a queued launch becomes a draft instead of launching', () => {
  const { session: s } = withoutPendingWork(
    session({ status: 'queued', preparedPrompt: 'Build it', queueInfo: { reason: 'scheduled', targetStartAt: 1 } })
  );
  assert.equal(s.status, 'setup');
  assert.equal(s.draftPrompt, 'Build it');
  assert.equal(s.queueInfo, null);
});
