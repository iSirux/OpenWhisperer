/**
 * Whether a rate-limit store is due for another fetch.
 *
 * Measured from the later of the last success and the last attempt. `lastFetched` only moves
 * on success, so measuring from it alone made every `fetchIfStale` caller refetch at once
 * during a failure streak, ignoring the backoff (a 429 storm polled every 30 s while logging
 * "next retry in 900s").
 */
export function rateLimitFetchDue(
  lastFetched: number | null,
  lastAttemptAt: number,
  intervalMs: number,
  now: number
): boolean {
  const since = Math.max(lastFetched ?? 0, lastAttemptAt);
  return now - since > intervalMs;
}

/**
 * Whether a usage-fetch error means the account's login is dead (the user has to log in
 * again). Includes an expired OAuth refresh token, which arrives as a 400 rather than a 401:
 * `Token refresh failed (400 Bad Request): {"error": "invalid_grant", "error_description":
 * "Refresh token expired"}`. Missing that kept a logged-out account pickable by auto-select.
 */
export function isAuthError(errorText: string): boolean {
  return /401|unauthorized|token_expired|token is expired|authentication token is expired|invalid_grant|refresh token expired|cannot be renewed/i.test(
    errorText
  );
}
