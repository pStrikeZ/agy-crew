import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { accountEnv } from './env.mjs';
import { accountDir, accountHome, poolPaths, updatePool } from './state.mjs';
import { quotaPool } from './results.mjs';
import { readToken } from './token.mjs';

const WARM_UP_TIMEOUT_MS = 30_000;
const WARM_UP_POLL_MS = 100;

const tokenChanged = (before, after) => {
  if (!after?.access_token) return false;
  if (!before?.access_token) return true;
  if (after.access_token !== before.access_token) return true;
  return Boolean(after.expiry_ms && before.expiry_ms && after.expiry_ms > before.expiry_ms);
};

/** Run agy once so it refreshes the file-backed token itself, then stop it as
 *  soon as the token file changes. A real agy can refresh the token in a few
 *  hundred milliseconds but keep the print turn open indefinitely; waiting for
 *  the process to exit would make every refresh look like a timeout. Async so
 *  the progress line keeps drawing meanwhile. */
export async function warmUp(home, agyCommand) {
  const before = readToken(home);
  const agy = agyCommand(['-p', 'reply with one word: pong', '--output-format', 'json']);
  return new Promise((resolve) => {
    let settled = false;
    let poll = null;
    let deadline = null;
    let child = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (poll) clearInterval(poll);
      if (deadline) clearTimeout(deadline);
      try { child?.kill(); } catch { /* already gone */ }
      resolve();
    };
    try {
      child = spawn(agy.cmd, agy.args, { cwd: home, env: accountEnv(home), stdio: 'ignore', timeout: WARM_UP_TIMEOUT_MS, windowsHide: true });
    } catch {
      finish();
      return;
    }
    child.on('error', finish);
    child.on('close', finish);
    poll = setInterval(() => {
      if (tokenChanged(before, readToken(home))) finish();
    }, WARM_UP_POLL_MS);
    deadline = setTimeout(finish, WARM_UP_TIMEOUT_MS);
  });
}

const bucketId = (b) => b.id || b.name || '';

/** Quota pool of one agy usage group: bucket id prefixes first, then its labels. */
function groupPool(group, buckets) {
  for (const b of buckets) {
    const id = String(bucketId(b));
    if (id.startsWith('gemini-')) return 'gemini';
    if (id.startsWith('3p-')) return 'other';
  }
  const label = `${group.name || ''} ${group.description || ''}`.toLowerCase();
  if (label.includes('gemini')) return 'gemini';
  if (/claude|gpt/.test(label)) return 'other';
  return null;
}

/** Pools from the `groups` of `agy -p /usage`: { gemini|other: { short|weekly: { remaining, reset_at } } }. */
export function parseQuotaSummary(data) {
  const pools = {};
  for (const group of data?.groups || []) {
    const buckets = group.buckets || [];
    const name = groupPool(group, buckets);
    if (!name) continue;
    for (const b of buckets) {
      const window = String(b.window || '').toLowerCase();
      const key = window === '5h' ? 'short' : window === 'weekly' ? 'weekly' : null;
      if (!key) continue;
      // proto3 JSON omits a zero fraction, so a bucket with a reset time but no fraction is empty
      const remaining = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : b.reset_time ? 0 : null;
      if (remaining === null) continue;
      (pools[name] ||= {})[key] = { remaining, reset_at: b.reset_time ? new Date(b.reset_time).toISOString() : null };
    }
  }
  return pools;
}

const DEFAULT_USAGE_TIMEOUT_MS = 20_000; // a signed-out agy would wait a minute for a browser login
/** How long `agy /usage` may take. Overridable so tests need not wait twenty seconds. */
export const usageTimeoutMs = () => {
  const given = Number(process.env.AGY_CREW_USAGE_TIMEOUT_MS);
  return Number.isFinite(given) && given > 0 ? given : DEFAULT_USAGE_TIMEOUT_MS;
};
/** A second refresh within this long of one that left accounts unfinished only
 *  asks for those accounts. */
export const RETRY_WINDOW_MS = 3 * 60_000;
/** Accounts not successfully refreshed within this long are refreshed by default. */
export const STALE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** This many failures in a row that are not the account's own end the run. */
export const TRIP_AFTER = 2;
const USAGE_OUTPUT_LIMIT = 64 * 1024;
const KILL_AFTER_MS = 1500; // SIGKILL for an agy that ignores SIGTERM

/** kind: auth | no_token | timeout | launch | storage | bad_report | aborted */
class UsageError extends Error {
  constructor(message, { authFailed = false, kind = 'bad_report' } = {}) {
    super(message);
    this.authFailed = authFailed;
    this.kind = authFailed ? 'auth' : kind;
  }
}

/** A failure of the account itself (signed out, no token). Anything else (no
 *  answer, agy cannot start, an unreadable report) may be the machine or the
 *  network, so several in a row end the run instead of waiting out every account. */
export const isAccountError = (kind) => kind === 'auth' || kind === 'no_token';

const AUTH_REQUIRED = /Authentication required|authentication (?:failed|interrupted)/i;

/** Run `agy -p /usage --output-format json` with the account's HOME. agy reads
 *  the quota itself (renewing the token if it must), so the pool never talks to
 *  the provider directly. Resolves to the parsed print-mode payload. */
function runUsage(name, agyCommand, signal) {
  const home = accountHome(name);
  const logFile = path.join(accountDir(name), 'usage.log');
  try { fs.rmSync(logFile, { force: true }); } catch { /* best effort */ }
  const agy = agyCommand(['-p', '/usage', '--output-format', 'json', '--log-file', logFile]);
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child = null;
    let exited = false;
    // Settle once agy is really gone, so the next account never starts while this one still runs.
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (!child || exited) { fn(value); return; }
      const escalate = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, KILL_AFTER_MS);
      child.once('close', () => { clearTimeout(escalate); fn(value); });
      try { child.kill(); } catch { fn(value); }
    };
    const failure = (message, kind) => new UsageError(message, { authFailed: AUTH_REQUIRED.test(`${stdout}\n${stderr}`), kind });
    const timeout = usageTimeoutMs();
    const deadline = setTimeout(() => finish(reject, failure(`agy /usage did not answer within ${timeout / 1000}s`, 'timeout')), timeout);
    const onAbort = () => finish(reject, new UsageError('interrupted', { kind: 'aborted' }));
    if (signal?.aborted) { clearTimeout(deadline); reject(new UsageError('interrupted', { kind: 'aborted' })); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      child = spawn(agy.cmd, agy.args, { cwd: home, env: accountEnv(home), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish(reject, new UsageError(`failed to launch agy: ${error.message}`, { kind: 'launch' }));
      return;
    }
    child.stdout.on('data', (c) => { if (stdout.length < USAGE_OUTPUT_LIMIT) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < USAGE_OUTPUT_LIMIT) stderr += c; });
    child.on('error', (error) => { exited = true; finish(reject, new UsageError(`failed to launch agy: ${error.message}`, { kind: 'launch' })); });
    child.on('close', (code, exitSignal) => {
      exited = true;
      // Ctrl+C reaches agy as well as agy-crew: a dying agy is an interruption, not a failure.
      if (exitSignal === 'SIGINT') { finish(reject, new UsageError('interrupted', { kind: 'aborted' })); return; }
      let print = null;
      try { print = JSON.parse(stdout.trim()); } catch { /* not JSON */ }
      const groups = print?.command?.data?.groups;
      if (print?.status === 'SUCCESS' && Array.isArray(groups)) {
        // Without file-backed storage agy would read the OS keyring, shared by
        // every HOME, and report some other account's quota.
        let log = '';
        try { log = fs.readFileSync(logFile, 'utf8'); } catch { /* checked below */ }
        if (!log.includes('Using file-based token storage')) {
          finish(reject, new UsageError('agy did not use file-based token storage', { kind: 'storage' }));
        } else finish(resolve, { groups });
        return;
      }
      const reason = print?.error || (print ? `agy /usage reported ${print.status}` : `agy /usage exited with ${code} without a readable report`);
      finish(reject, failure(String(reason), 'bad_report'));
    });
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const USAGE_LOCK_POLL_MS = 200;
/** A lock this old outlived any /usage (each is killed at its timeout): its
 *  pid can only have been reused by another process. */
const USAGE_LOCK_STALE_MS = 5 * 60_000;

/** Only one `agy -p /usage` runs on this machine at a time, whoever starts it (a
 *  `quota --refresh`, or the refresh after a job): parallel requests for
 *  several Google accounts from one machine look like abuse. The lock is a
 *  file holding its owner's pid, taken per account, so a holder keeps it for
 *  one /usage at most. A waiter waits for it to be released; a dead owner's
 *  lock, or one older than any /usage could take, is taken over. Resolves to a
 *  release function, or null when `signal` aborts the wait. */
export async function acquireUsageLock({ signal } = {}) {
  const file = path.join(poolPaths().root, 'quota-usage.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (;;) {
    if (signal?.aborted) return null;
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file, { force: true }); } catch { /* gone */ } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let owner = NaN, age = 0;
    try { owner = Number(fs.readFileSync(file, 'utf8')); age = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
    if (!(owner > 0) || !alive(owner) || age > USAGE_LOCK_STALE_MS) { try { fs.rmSync(file, { force: true }); } catch { /* raced */ } continue; }
    await new Promise((resolve) => setTimeout(resolve, USAGE_LOCK_POLL_MS));
  }
}

/** Ask agy for one account's quota. Never throws, never prints tokens.
 *  onStage('query') reports what it is waiting on. */
export async function fetchSnapshot(name, { agyCommand }, onStage = () => {}, signal = undefined) {
  const snapshot = { refreshed_at: new Date().toISOString(), pools: {}, error: null, error_kind: null };
  let authFailed = false;
  let kind = null;
  try {
    if (!readToken(accountHome(name))?.access_token) throw new UsageError('no access token (run `accounts login`)', { kind: 'no_token' });
    onStage('query');
    snapshot.pools = parseQuotaSummary(await runUsage(name, agyCommand, signal));
  } catch (error) {
    authFailed = Boolean(error.authFailed);
    kind = error.kind || 'bad_report';
    snapshot.error = String(error.message || error).slice(0, 300);
    snapshot.error_kind = kind;
  }
  return { snapshot, authFailed, kind };
}

/** What a failed refresh keeps showing: the last snapshot that had data. The
 *  failed snapshot itself carries no pools, so dispatch never trusts old numbers. */
function lastGood(previous) {
  if (!previous) return null;
  if (previous.error) return previous.last_good || null;
  return Object.keys(previous.pools || {}).length ? { refreshed_at: previous.refreshed_at, pools: previous.pools } : null;
}

/** Whether `name` needs a refresh under the default `refresh` rule: never
 *  successfully refreshed, last successful refresh at least STALE_REFRESH_MS
 *  ago (7 days), or used since its last successful refresh. */
export function needsRefresh(pool, name, now = Date.now()) {
  const snap = pool.quota?.[name];
  const goodAt = snap && !snap.error ? Date.parse(snap.refreshed_at) : Date.parse(snap?.last_good?.refreshed_at);
  if (!Number.isFinite(goodAt) || now - goodAt >= STALE_REFRESH_MS) return true;
  const account = pool.accounts?.find((a) => a.name === name);
  const usedAt = account?.last_used_at ? Date.parse(account.last_used_at) : NaN;
  return Number.isFinite(usedAt) && usedAt > goodAt;
}

/** Which accounts `refresh` should ask. Naming accounts (`explicit: true`)
 *  always asks exactly those; `--all` (`all: true`) always asks everyone.
 *  Otherwise, when the previous refresh left accounts failed or unreached and
 *  ended less than RETRY_WINDOW_MS ago, only those are asked; else only
 *  accounts used since their last refresh or not refreshed within 7 days. */
export function planRefresh(pool, names, { explicit = false, all = false, now = Date.now() } = {}) {
  if (explicit || all) return { targets: names, retry: false };
  const run = pool.quota_run;
  const age = run ? now - Date.parse(run.finished_at) : NaN;
  if (run?.pending?.length && age >= 0 && age < RETRY_WINDOW_MS) {
    const pending = names.filter((n) => run.pending.includes(n));
    if (pending.length) return { targets: pending, retry: true };
  }
  return { targets: names.filter((n) => needsRefresh(pool, n, now)), retry: false };
}

/** Borrowers of a live credential loan. Reaps dead loans first, which puts
 *  their tokens back. */
const loanBorrowers = () => updatePool((pool) => new Set(pool.loans.map((l) => l.borrower)));

/** Fetch snapshots one account at a time (parallel requests from one machine
 *  for several Google accounts look like abuse), then store them in one locked
 *  update. A pool with quota left clears that account's cooldowns for its
 *  families. An account whose credential is on loan is skipped and keeps its
 *  last snapshot: its token file holds the lender's credential, so asking
 *  agy would store the lender's quota under the borrower's name.
 *
 *  A failure that is the account's own (signed out) does not stop the run.
 *  TRIP_AFTER failures in a row that are not (timeouts, agy missing, unreadable
 *  reports) end it, since the rest would only wait out the same fault; the
 *  accounts not reached keep their snapshots. An abort through `signal` ends it
 *  the same way.
 *  progress: { stage(name, stage), done(name, snapshot), skip(name, reason), trip(info) }.
 *  Returns { snapshots, tripped, aborted, pending } where pending lists the
 *  accounts that failed or were not reached; the next refresh can ask just them. */
export async function refreshQuotas(names, deps, progress = {}, { signal, explicit = false } = {}) {
  const fetched = [];
  const notReached = [];
  const onLoan = loanBorrowers();
  const askable = (list) => list.filter((n) => !onLoan.has(n));
  const kinds = []; // kinds of the current streak of failures that are not the account's own
  let tripped = null;
  let aborted = false;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (signal?.aborted) { aborted = true; notReached.push(...askable(names.slice(i))); break; }
    if (onLoan.has(name)) { progress.skip?.(name, 'credential on loan to a running job'); continue; }
    progress.stage?.(name, 'start');
    const release = await acquireUsageLock({ signal });
    if (!release) { aborted = true; notReached.push(...askable(names.slice(i))); break; }
    if (deps.skipIf?.(name)) { release(); progress.skip?.(name, 'refreshed meanwhile'); continue; }
    let result;
    try {
      result = await fetchSnapshot(name, deps, (stage) => progress.stage?.(name, stage), signal);
    } finally {
      release();
    }
    // Ctrl+C reaches agy too: let our own SIGINT handler run before a dying agy is counted as a failure.
    if (result.snapshot.error && signal) await new Promise((resolve) => setTimeout(resolve, 30));
    if (result.kind === 'aborted' || signal?.aborted) { aborted = true; notReached.push(...askable(names.slice(i))); break; }
    fetched.push([name, result]);
    progress.done?.(name, result.snapshot);
    // Only agy answering (a success or `auth`) proves the machine works; a missing token never ran agy.
    if (!result.snapshot.error || result.kind === 'auth') kinds.length = 0;
    else if (!isAccountError(result.kind)) kinds.push(result.kind);
    const rest = askable(names.slice(i + 1));
    if (kinds.length >= TRIP_AFTER && rest.length) {
      tripped = { at: i + 1, total: names.length, left: rest.length, kind: kinds.every((k) => k === kinds[0]) ? kinds[0] : 'mixed', streak: kinds.length };
      notReached.push(...rest);
      progress.trip?.(tripped);
      break;
    }
  }
  const saved = new Set();
  let pending = [];
  updatePool((pool) => {
    for (const [name, { snapshot, authFailed }] of fetched) {
      const account = pool.accounts.find((a) => a.name === name);
      // A loan that began while this account was being asked may have swapped its token in.
      if (!account || pool.loans.some((l) => l.borrower === name)) continue;
      saved.add(name);
      if (snapshot.error) snapshot.last_good = lastGood(pool.quota[name]);
      pool.quota[name] = snapshot;
      if (authFailed) { account.auth_error_at = snapshot.refreshed_at; account.auth_error = snapshot.error; }
      for (const [group, windows] of Object.entries(snapshot.pools)) {
        const values = Object.values(windows).map((w) => w.remaining);
        if (!values.length || Math.min(...values) <= 0) continue;
        for (const key of Object.keys(pool.cooldowns)) {
          const [owner, family] = key.split('|');
          if (owner === name && quotaPool(family) === group) delete pool.cooldowns[key];
        }
      }
    }
    const known = new Set(pool.accounts.map((a) => a.name));
    const owed = (pool.quota_run?.pending || []).filter((n) => known.has(n));
    if (explicit) {
      // Naming accounts neither starts nor extends the retry window: it only settles what it fixed.
      if (pool.quota_run) pool.quota_run.pending = owed.filter((n) => !(saved.has(n) && !pool.quota[n]?.error));
      pending = pool.quota_run?.pending || [];
      return;
    }
    // An account stays pending until a refresh succeeds for it, however many runs that takes.
    const carried = owed.filter((n) => !saved.has(n) && !notReached.includes(n));
    const failed = [...saved].filter((n) => pool.quota[n]?.error);
    pending = [...new Set([...carried, ...failed, ...notReached])].filter((n) => known.has(n));
    pool.quota_run = { finished_at: new Date().toISOString(), pending };
  });
  return { snapshots: Object.fromEntries(fetched.filter(([n]) => saved.has(n)).map(([name, f]) => [name, f.snapshot])), tripped, aborted, pending };
}
