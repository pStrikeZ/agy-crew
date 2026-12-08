import { randomUUID } from 'node:crypto';
import { accountEnv } from './env.mjs';
import { accountHome, liveView, loadPool, poolExists, updatePool } from './state.mjs';
import { cooldownKey, exhaustedWindow, parseResetsIn, quotaPool } from './results.mjs';
import { chooseAccount, chooseLender, findAccount, leasesOn } from './select.mjs';
import { beginLoan, endLoan } from './loans.mjs';

export const boundAccount = (pool, conversation) =>
  conversation ? pool.conversations[conversation]?.account || 'live' : null;

const request = (req, pool) => ({
  requested: req.requested, family: req.family, conversation: req.conversation || null,
  conversationAccount: boundAccount(pool, req.conversation), now: Date.now(),
});

/** Read-only check used before a background job is registered. Returns an error
 *  object or null. Never locks or creates anything. */
export function preflight(req) {
  const pool = liveView(loadPool()); // a crashed run's lease must not refuse the job that acquireRun would accept
  return chooseAccount(pool, request(req, pool)).error || null;
}

const liveHeld = (pool, extra = {}) => ({ account: 'live', env: undefined, pooled: pool.accounts.length > 0, release() {}, ...extra });

/** Selection and lease insertion are one locked update, so two runs starting
 *  together cannot both see the same account as idle. Returns
 *  { held } or { error }. held.release() must run after the agy process ends. */
export function acquireRun(req) {
  if (!poolExists()) {
    const pool = loadPool();
    const pick = chooseAccount(pool, request(req, pool));
    return pick.error ? { error: pick.error } : { held: liveHeld(pool) };
  }
  const outcome = updatePool((pool) => {
    const pick = chooseAccount(pool, request(req, pool));
    if (pick.error) return { error: pick.error };
    if (pick.account === 'live') return { held: { account: 'live', pooled: pool.accounts.length > 0 } };
    const base = { pid: process.pid, job_id: req.jobId || null, started_at: new Date().toISOString() };
    const account = findAccount(pool, pick.account);
    account.last_used_at = base.started_at;
    if (pick.needsLoan) {
      // A lent credential supports one run only. The borrower's HOME carries
      // the lender's token for the loan's duration, so a second run there
      // would share the lent credential.
      if (leasesOn(pool, pick.account).some((lease) => lease.role !== 'hold')) {
        return { error: { reason: 'busy',
          message: `account ${pick.account} cannot borrow a credential while another run uses it; retry when that run finishes.` } };
      }
      const lender = chooseLender(pool, { family: req.family, exclude: [pick.account] });
      if (!lender) {
        const why = pick.reason === 'held' ? 'is held by another process'
          : `${pick.reason === 'upstream_unavailable' ? 'is unavailable upstream (503)' : 'has no quota'} for ${req.family} until ${pick.retry_at}`;
        return { error: { reason: pick.reason, retry_at: pick.retry_at,
          message: `account ${pick.account} ${why} and no other pool account is idle to lend a credential.` } };
      }
      const loan = beginLoan(pool, { borrower: pick.account, lender, jobId: req.jobId });
      return { held: { account: pick.account, lender, loanId: loan.id, pooled: true } };
    }
    const id = randomUUID().slice(0, 8);
    pool.leases.push({ ...base, id, account: pick.account, role: 'run' });
    return { held: { account: pick.account, leaseId: id, auto: !!pick.auto, pooled: true } };
  });
  if (outcome.error) return outcome;
  const held = outcome.held;
  held.env = held.account === 'live' ? undefined : accountEnv(accountHome(held.account));
  held.release = () => {
    if (!held.leaseId && !held.loanId) return;
    const { leaseId, loanId } = held;
    held.leaseId = held.loanId = null;
    updatePool((pool) => {
      if (loanId) endLoan(pool, loanId);
      if (leaseId) pool.leases = pool.leases.filter((l) => l.id !== leaseId);
    });
  };
  return { held };
}

const DEFAULT_COOLDOWN_MS = 60 * 60_000;
const UNAVAILABLE_COOLDOWN_MS = 3 * 60_000;

/** Record a cooldown for the account whose credential made the request.
 *  A quota failure lasts until the reported reset (one hour when agy did not
 *  say); an upstream_unavailable (503) one is a few minutes, just long enough
 *  that the next run picks another account, and never shortens a quota
 *  cooldown that is still running. Returns the cooldown now in force. */
export function recordCooldown(name, family, text, jobId, kind = 'quota_exhausted') {
  const now = Date.now();
  const resetsIn = kind === 'quota_exhausted' ? parseResetsIn(text) : null;
  const wait = kind === 'upstream_unavailable' ? UNAVAILABLE_COOLDOWN_MS : (resetsIn ?? DEFAULT_COOLDOWN_MS);
  const cooldown = { retry_at: new Date(now + wait).toISOString(),
    reason: kind, recorded_at: new Date(now).toISOString(), job_id: jobId || null,
    message: String(text).trim().slice(0, 500) };
  return updatePool((pool) => {
    if (resetsIn) recordExhaustedWindow(pool, name, family, resetsIn, cooldown);
    const key = cooldownKey(name, family);
    const current = pool.cooldowns[key];
    if (kind === 'upstream_unavailable' && current && Date.parse(current.retry_at) > Date.parse(cooldown.retry_at)) return current;
    pool.cooldowns[key] = cooldown;
    return cooldown;
  });
}

/** A quota failure is a quota reading too: the window it names is empty until
 *  the reported reset (also for one reported by `accounts cooldown record`). It goes into the account's snapshot (and the last good
 *  data a failed refresh keeps showing), so the quota table and account
 *  ranking agree with the cooldown without asking agy. The other window keeps
 *  its last reading. Only a failure that said when it resets is recorded. */
export function recordExhaustedWindow(pool, name, family, resetsIn, cooldown) {
  if (!pool.accounts.some((a) => a.name === name)) return;
  const window = { remaining: 0, reset_at: cooldown.retry_at, observed_at: cooldown.recorded_at, source: 'quota_exhausted' };
  const group = quotaPool(family);
  const key = exhaustedWindow(resetsIn);
  pool.quota ||= {};
  const snapshot = pool.quota[name] ||= { refreshed_at: null, pools: {}, error: null, error_kind: null };
  (snapshot.pools[group] ||= {})[key] = window;
  if (snapshot.error && snapshot.last_good?.pools) (snapshot.last_good.pools[group] ||= {})[key] = { ...window };
}

/** agy rejected the model on this account: auto selection skips it for this family for a day. */
export function recordModelMiss(name, family, text) {
  updatePool((pool) => {
    pool.model_misses[`${name}|${family}`] = { recorded_at: new Date().toISOString(), message: String(text).trim().slice(0, 300) };
  });
}

/** An authentication failure parks the account until `accounts login`. */
export function markAuthError(name, text) {
  updatePool((pool) => {
    const account = findAccount(pool, name);
    if (account) { account.auth_error_at = new Date().toISOString(); account.auth_error = String(text).trim().slice(0, 300); }
  });
}
