// After an account's credential has been used (a job, or a hold a process
// outside agy-crew took), ask agy once what quota it has left. The refresh
// runs in a detached `agy-crew _quota-after-use`, so nothing waits for it.
// No imports from the pool state: state.mjs calls in here while it reaps.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPANION = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agy-companion.mjs');

/** Start the refresh of `name`; `since` is when its use ended. Off with
 *  AGY_CREW_QUOTA_AFTER_USE=0. Never throws. */
export function refreshQuotaLater(name, since = new Date().toISOString()) {
  if (process.env.AGY_CREW_QUOTA_AFTER_USE === '0') return;
  try {
    const child = spawn(process.execPath, [COMPANION, '_quota-after-use', name, since],
      { cwd: path.dirname(COMPANION), detached: true, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* the next refresh catches up */ }
}

/** Whether a quota cooldown was recorded for `name` since `startedAt`. A use
 *  that ended that way is not refreshed: `/usage` could show quota left in a
 *  window and clear a cooldown that a limit /usage does not show just set. */
export function cooledSince(pool, name, startedAt) {
  const since = Date.parse(startedAt);
  return Object.entries(pool.cooldowns || {}).some(([key, c]) =>
    key.startsWith(`${name}|`) && c.reason === 'quota_exhausted' && !(Date.parse(c.recorded_at) < since));
}

/** The account a hold used, and since when, for a hold that is ending:
 *  a borrowing hold (a loan with `hold`) used its lender's credential, since
 *  the held account had run out; a plain hold used the account itself. Holds
 *  of `start` (shared) and of jobs are not a process outside agy-crew. */
export function holdUse(entry) {
  if (entry.lender) return entry.hold ? { name: entry.lender, started_at: entry.started_at } : null;
  if (entry.role !== 'hold' || entry.shared || entry.job_id || entry.loan_id) return null;
  return { name: entry.account, started_at: entry.started_at };
}
