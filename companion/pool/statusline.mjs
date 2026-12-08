// Quota that agy reports on its own: every status-line redraw of an
// interactive agy carries the signed-in account's quota buckets. `start`
// routes the status line through companion/statusline.mjs, which hands each
// payload here before passing it on to the user's own status line.
import { loadPool, poolExists, updatePool } from './state.mjs';

/** Payload bucket id -> [quota pool, window]. Only these four: other ids
 *  (such as a model's own weekly bucket on some plans) are not the pool's. */
const BUCKETS = {
  'gemini-5h': ['gemini', 'short'],
  'gemini-weekly': ['gemini', 'weekly'],
  '3p-5h': ['other', 'short'],
  '3p-weekly': ['other', 'weekly'],
};

/** How long an unchanged reading goes without being written again, so its age
 *  in the quota table stays honest without a write on every redraw. */
export const REWRITE_AFTER_MS = 60_000;
/** A `/usage` reading this recent beats the status line, whose numbers agy
 *  may have fetched a while ago. */
const USAGE_PRECEDENCE_MS = 60_000;
/** A redraw never waits longer than this for the pool lock. */
const LOCK_WAIT_MS = 300;

/** `quota` of a status-line payload -> snapshot pools, or null when it has no
 *  usable bucket (agy sends none while it is still signing in). */
export function poolsFromPayload(quota) {
  if (!quota || typeof quota !== 'object') return null;
  const pools = {};
  for (const [id, bucket] of Object.entries(quota)) {
    const target = BUCKETS[id];
    if (!target || !bucket || bucket.disabled) continue;
    const remaining = bucket.remaining_fraction;
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
    const reset = bucket.reset_time ? new Date(bucket.reset_time) : null;
    if (reset && Number.isNaN(reset.getTime())) continue;
    (pools[target[0]] ||= {})[target[1]] = { remaining, reset_at: reset ? reset.toISOString() : null };
  }
  return Object.keys(pools).length ? pools : null;
}

const sameWindow = (a, b) => !!a && !!b && Math.abs(a.remaining - b.remaining) < 1e-9 && a.reset_at === b.reset_at;
const samePools = (a = {}, b = {}) => {
  const keys = (p) => Object.entries(p).flatMap(([g, w]) => Object.keys(w || {}).map((k) => `${g}.${k}`)).sort().join();
  if (keys(a) !== keys(b)) return false;
  return Object.entries(a).every(([g, w]) => Object.entries(w).every(([k, v]) => sameWindow(v, b[g]?.[k])));
};

/** Why this payload is not written for `account` now, or null when it should be. */
function skipReason(pool, account, payload, pools, now) {
  const record = pool.accounts.find((a) => a.name === account);
  if (!record) return 'unknown_account';
  // The payload says whose quota it is; it must be the account `start` lent.
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (email && record.email && email !== record.email.toLowerCase()) return 'email_mismatch';
  // A borrower's HOME holds the lender's token, so its quota would be someone else's.
  if (pool.loans?.some((l) => l.borrower === account)) return 'on_loan';
  const current = pool.quota?.[account];
  const age = current ? now - Date.parse(current.refreshed_at) : Infinity;
  if (current && !current.error && current.source !== 'statusline' && age >= 0 && age < USAGE_PRECEDENCE_MS) return 'recent_usage';
  if (current?.source === 'statusline' && age >= 0 && age < REWRITE_AFTER_MS && samePools(current.pools, keepObserved(current, pools, now))) return 'unchanged';
  return null;
}

/** The reading to store: the payload's, except that a window a quota failure
 *  emptied stays empty until its reset. agy's status-line numbers can lag a
 *  turn behind, so they never undo what a failure said. */
function keepObserved(current, pools, now) {
  const merged = JSON.parse(JSON.stringify(pools));
  for (const [group, windows] of Object.entries(current?.pools || {})) {
    for (const [key, w] of Object.entries(windows || {})) {
      if (w?.source === 'quota_exhausted' && Date.parse(w.reset_at) > now) (merged[group] ||= {})[key] = w;
    }
  }
  return merged;
}

/** Store the quota of one status-line payload as `account`'s snapshot.
 *  Returns 'written', or why not ('no_quota', 'unknown_account',
 *  'email_mismatch', 'on_loan', 'recent_usage', 'unchanged', 'busy').
 *  Never clears a cooldown: a lagging reading must not reopen an account a
 *  run just found empty. Never throws. */
export function recordPayloadQuota(payload, account, { now = Date.now(), waitMs = LOCK_WAIT_MS } = {}) {
  try {
    const pools = poolsFromPayload(payload?.quota);
    if (!pools) return 'no_quota';
    if (!account || !poolExists()) return 'unknown_account';
    // Most redraws change nothing: decide that from a plain read, without the lock.
    const early = skipReason(loadPool(), account, payload, pools, now);
    if (early) return early;
    return updatePool((pool) => {
      const reason = skipReason(pool, account, payload, pools, now);
      if (reason) return reason;
      pool.quota ||= {};
      pool.quota[account] = { refreshed_at: new Date(now).toISOString(), pools: keepObserved(pool.quota[account], pools, now),
        error: null, error_kind: null, source: 'statusline' };
      return 'written';
    }, { waitMs });
  } catch (error) {
    return error?.code === 'ELOCKBUSY' ? 'busy' : 'error';
  }
}
