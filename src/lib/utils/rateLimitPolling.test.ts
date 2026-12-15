// Run: npx tsx --test src/lib/utils/rateLimitPolling.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAuthError, rateLimitFetchDue } from './rateLimitPolling';

const MIN = 60_000;

test('never fetched and never tried: due', () => {
  assert.equal(rateLimitFetchDue(null, 0, 3 * MIN, 1_000_000), true);
});

test('fresh success: not due until the interval passes', () => {
  const t = 10 * MIN;
  assert.equal(rateLimitFetchDue(t, t, 3 * MIN, t + 2 * MIN), false);
  assert.equal(rateLimitFetchDue(t, t, 3 * MIN, t + 4 * MIN), true);
});

test('failure streak: waits out the backoff from the last attempt, not the last success', () => {
  const lastOk = 0;
  const lastAttempt = 60 * MIN; // failed 22x; next retry in 900s
  const backoff = 15 * MIN;
  assert.equal(rateLimitFetchDue(lastOk, lastAttempt, backoff, lastAttempt + 30_000), false);
  assert.equal(rateLimitFetchDue(lastOk, lastAttempt, backoff, lastAttempt + 14 * MIN), false);
  assert.equal(rateLimitFetchDue(lastOk, lastAttempt, backoff, lastAttempt + 16 * MIN), true);
});

test('failures before any success still respect the backoff', () => {
  const lastAttempt = 5 * MIN;
  assert.equal(rateLimitFetchDue(null, lastAttempt, 6 * MIN, lastAttempt + 30_000), false);
});

test('isAuthError: an expired refresh token (a 400, not a 401) is a dead login', () => {
  // Logged on 2026-12-09 for an account whose login had expired; it stayed pickable.
  assert.equal(
    isAuthError(
      'Token refresh failed (400 Bad Request): {"error": "invalid_grant", "error_description": "Refresh token expired"}'
    ),
    true
  );
  assert.equal(
    isAuthError('Failed to authenticate: this login reached its time limit and cannot be renewed.'),
    true
  );
  assert.equal(isAuthError('API error (401 Unauthorized) from https://api.anthropic.com/api/oauth/usage'), true);
});

test('isAuthError: rate limits, payment and network failures are not a dead login', () => {
  assert.equal(isAuthError('API error (429 Too Many Requests) from https://api.anthropic.com/api/oauth/usage?cedar_ember=1: {'), false);
  assert.equal(isAuthError('API error (402 Payment Required) from https://chatgpt.com/backend-api/wham/usage: {'), false);
  assert.equal(isAuthError('Failed to fetch from https://api.anthropic.com/api/oauth/usage: connection failed'), false);
});
