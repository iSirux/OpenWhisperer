// Run: npx tsx --test src/lib/utils/accounts.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inheritedAccountId } from './accounts';

test('a caller on the machine login pins the launch to it, not to a pace pick', () => {
  assert.equal(inheritedAccountId(undefined, 'Claude'), 'default-claude');
  assert.equal(inheritedAccountId(null, 'OpenAI'), 'default-openai');
  assert.equal(inheritedAccountId('', 'Claude'), 'default-claude');
});

test('a caller on a configured account passes that account on', () => {
  assert.equal(inheritedAccountId('acct-d24de89dbdec', 'Claude'), 'acct-d24de89dbdec');
});
