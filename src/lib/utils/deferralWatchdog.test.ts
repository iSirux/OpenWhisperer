// Run: npx tsx --test src/lib/utils/deferralWatchdog.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitingRunningCommands, COMMAND_TASK_MAX_MS } from './deferralWatchdog';

const MIN = 60_000;
const now = 10 * 60 * MIN;

test('a 20-minute-old background command keeps the deferral waiting', () => {
  assert.equal(awaitingRunningCommands(0, [{ kind: 'command', startedAt: now - 20 * MIN }], now), true);
});

test('a command older than the ceiling finalizes', () => {
  assert.equal(
    awaitingRunningCommands(0, [{ kind: 'command', startedAt: now - COMMAND_TASK_MAX_MS }], now),
    false
  );
});

test('a live subagent keeps the old behavior (finalize on silence)', () => {
  assert.equal(awaitingRunningCommands(1, [{ kind: 'command', startedAt: now - 20 * MIN }], now), false);
});

test('a stuck agent task finalizes even next to a running command', () => {
  assert.equal(
    awaitingRunningCommands(
      0,
      [
        { kind: 'command', startedAt: now - 20 * MIN },
        { kind: 'agent', startedAt: now - 20 * MIN },
      ],
      now
    ),
    false
  );
});

test('server tasks are ignored; nothing else live means nothing to wait on', () => {
  assert.equal(awaitingRunningCommands(0, [{ kind: 'server', startedAt: now - 20 * MIN }], now), false);
  assert.equal(
    awaitingRunningCommands(
      0,
      [
        { kind: 'server', startedAt: now - 5 * 60 * MIN },
        { kind: 'command', startedAt: now - 20 * MIN },
      ],
      now
    ),
    true
  );
});
