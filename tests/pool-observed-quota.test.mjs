// Quota the pool learns without asking for it: the window a quota failure
// names, and the `/usage` a finished run starts for the credential it used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agyCalls, run, sandbox } from './helpers.mjs';
import { deadPid, FAMILY, globalHomeOf, readPool, runAsync, seedPool } from './pool-helpers.mjs';

const twoAccounts = (sb, mutate) => seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }], mutate);
const usageCalls = (sb) => agyCalls(sb).filter((argv) => argv[argv.indexOf('-p') + 1] === '/usage');
const AFTER_USE = { AGY_CREW_QUOTA_AFTER_USE: '1' };
const hold = (sb, ...args) => run(sb, ['accounts', 'hold', ...args, '--json'], AFTER_USE);
const later = () => new Date(Date.now() + 3_600_000).toISOString();
const cooling = (pool, name) => { pool.cooldowns[`${name}|gemini`] = { retry_at: later(), reason: 'quota_exhausted', recorded_at: new Date(Date.now() - 60_000).toISOString(), job_id: null, message: '' }; };

async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const weeklyReading = { remaining: 0.7, reset_at: '2031-01-07T00:00:00.000Z' };

test('a quota failure that resets within five hours empties the 5-hour window and keeps the weekly reading', () => {
  const sb = sandbox('observed-short');
  twoAccounts(sb, (pool) => {
    pool.quota.a = { refreshed_at: '2030-12-31T00:00:00.000Z', pools: { gemini: { weekly: weeklyReading, short: { remaining: 0.4, reset_at: '2031-01-01T05:00:00.000Z' } } }, error: null, error_kind: null };
  });
  const r = run(sb, ['ask', '--prompt', 'hi'], { FAKE_AGY_QUOTA_EMAILS: 'a@x', FAKE_AGY_QUOTA_AFTER_CONVERSATION: '0' });
  assert.equal(r.code, 0, r.stderr);
  const pool = readPool(sb);
  const cooldown = pool.cooldowns['a|gemini'];
  assert.deepEqual(pool.quota.a.pools.gemini.short,
    { remaining: 0, reset_at: cooldown.retry_at, observed_at: cooldown.recorded_at, source: 'quota_exhausted' });
  assert.deepEqual(pool.quota.a.pools.gemini.weekly, weeklyReading);
  assert.equal(pool.quota.a.refreshed_at, '2030-12-31T00:00:00.000Z', 'no /usage ran for it');
  assert.equal(pool.quota.b, undefined);
});

test('a quota failure that resets days away empties the weekly window, even with no snapshot before', () => {
  const sb = sandbox('observed-weekly');
  twoAccounts(sb);
  const r = run(sb, ['ask', '--prompt', 'hi'], { FAKE_AGY_QUOTA_EMAILS: 'a@x', FAKE_AGY_QUOTA_AFTER_CONVERSATION: '0', FAKE_AGY_QUOTA_RESETS_IN: '139h55m13s' });
  assert.equal(r.code, 0, r.stderr);
  const a = readPool(sb).quota.a;
  assert.equal(a.pools.gemini.weekly.remaining, 0);
  assert.equal(Date.parse(a.pools.gemini.weekly.reset_at) - Date.parse(a.pools.gemini.weekly.observed_at), (139 * 3600 + 55 * 60 + 13) * 1000);
  assert.equal(a.pools.gemini.short, undefined);
});

test('after a failover the finished run refreshes the account that went through, not the one that ran out', async () => {
  const sb = sandbox('after-job-failover');
  twoAccounts(sb);
  const r = run(sb, ['ask', '--prompt', 'hi'], { FAKE_AGY_QUOTA_EMAILS: 'a@x', FAKE_AGY_QUOTA_AFTER_CONVERSATION: '0', ...AFTER_USE });
  assert.equal(r.code, 0, r.stderr);
  const b = await until(() => readPool(sb).quota.b, 'the refresh of b');
  assert.equal(b.error, null);
  assert.equal(b.pools.gemini.short.remaining, 0.25);
  assert.equal(usageCalls(sb).length, 1, 'one /usage, for b only');
  assert.equal(readPool(sb).quota.a.refreshed_at, null, 'a keeps only what its failure said');
});

test('a run on a borrowed credential refreshes the lender', async () => {
  const sb = sandbox('after-job-loan');
  twoAccounts(sb);
  const r = run(sb, ['ask', '--account', 'a', '--prompt', 'work'], { FAKE_AGY_QUOTA_EMAILS: 'a@x', ...AFTER_USE });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /account=a credential=b /);
  await until(() => readPool(sb).quota.b, 'the refresh of the lender');
  assert.equal(usageCalls(sb).length, 1);
  assert.equal(readPool(sb).quota.a.pools.gemini.short.source, 'quota_exhausted');
});

test('the refresh after a job is skipped when a newer one already has data', () => {
  const sb = sandbox('after-job-fresh');
  twoAccounts(sb, (pool) => {
    pool.quota.a = { refreshed_at: '2031-01-01T00:00:00.000Z', pools: { gemini: { weekly: weeklyReading } }, error: null, error_kind: null };
  });
  const r = run(sb, ['_quota-after-use', 'a', '2030-12-31T23:59:00.000Z']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(usageCalls(sb).length, 0);
  const again = run(sb, ['_quota-after-use', 'a', '2031-01-01T00:00:01.000Z']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(usageCalls(sb).length, 1, 'data older than the job is refreshed');
  assert.equal(readPool(sb).quota.a.pools.gemini.short.remaining, 0.25);
});

test('only one /usage runs at a time: a refresh behind a live lock waits for its release', async () => {
  const sb = sandbox('usage-lock');
  twoAccounts(sb);
  fs.mkdirSync(globalHomeOf(sb), { recursive: true });
  const lock = path.join(globalHomeOf(sb), 'quota-usage.lock');
  fs.writeFileSync(lock, String(process.pid));
  const refresh = runAsync(sb, ['accounts', 'quota', '--refresh']);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(usageCalls(sb).length, 0, 'nothing runs while the lock is held');
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid), 'a live owner\'s lock is left alone');
  fs.rmSync(lock);
  const r = await refresh;
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /✗/);
  assert.equal(usageCalls(sb).length, 2);
  assert.deepEqual(readPool(sb).quota_run.pending, []);
  assert.equal(fs.existsSync(lock), false, 'released after the run');
});

test('a dead owner\'s usage lock, or one too old for any /usage, is taken over', () => {
  const sb = sandbox('usage-lock-stale');
  twoAccounts(sb);
  fs.mkdirSync(globalHomeOf(sb), { recursive: true });
  const lock = path.join(globalHomeOf(sb), 'quota-usage.lock');
  fs.writeFileSync(lock, '999999999');
  assert.equal(run(sb, ['accounts', 'quota', '--refresh', 'a']).code, 0);
  assert.equal(usageCalls(sb).length, 1);
  fs.writeFileSync(lock, String(process.pid));
  const old = new Date(Date.now() - 6 * 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(run(sb, ['accounts', 'quota', '--refresh', 'b']).code, 0);
  assert.equal(usageCalls(sb).length, 2);
});

test('releasing a borrowing hold refreshes the lender, not the account that ran out', async () => {
  const sb = sandbox('hold-release-loan');
  twoAccounts(sb, (pool) => cooling(pool, 'a'));
  const { hold: h } = JSON.parse(hold(sb, 'acquire', 'a', '--pid', String(process.pid), '--family', FAMILY, '--borrow').stdout);
  assert.equal(h.lender, 'b');
  assert.deepEqual(JSON.parse(hold(sb, 'release', h.id).stdout), { released: true });
  await until(() => readPool(sb).quota.b, 'the refresh of the lender');
  assert.equal(usageCalls(sb).length, 1);
  assert.equal(readPool(sb).quota.a, undefined);
});

test('releasing a plain hold refreshes the held account', async () => {
  const sb = sandbox('hold-release-plain');
  twoAccounts(sb);
  const { hold: h } = JSON.parse(hold(sb, 'acquire', 'a', '--pid', String(process.pid)).stdout);
  hold(sb, 'release', h.id);
  await until(() => readPool(sb).quota.a, 'the refresh of the held account');
  assert.equal(usageCalls(sb).length, 1);
});

test('a hold that recorded a quota cooldown is not refreshed on release, and the cooldown empties its window', async () => {
  const sb = sandbox('hold-release-cooled');
  twoAccounts(sb);
  const { hold: h } = JSON.parse(hold(sb, 'acquire', 'a', '--pid', String(process.pid)).stdout);
  const resetAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
  assert.equal(run(sb, ['accounts', 'cooldown', 'record', 'a', '--family', FAMILY, '--retry-at', resetAt]).code, 0);
  hold(sb, 'release', h.id);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(usageCalls(sb).length, 0);
  const window = readPool(sb).quota.a.pools.gemini.short;
  assert.deepEqual([window.remaining, window.reset_at, window.source], [0, resetAt, 'quota_exhausted']);
  // A reset further away than five hours is the weekly window.
  const weekly = new Date(Date.now() + 3 * 86_400_000).toISOString();
  run(sb, ['accounts', 'cooldown', 'record', 'b', '--family', FAMILY, '--retry-at', weekly]);
  assert.equal(readPool(sb).quota.b.pools.gemini.weekly.reset_at, weekly);
});

test('a hold whose process died is refreshed when it is reaped; a job lease that died is not', async () => {
  const sb = sandbox('hold-reaped');
  const dead = await deadPid();
  const started = new Date(Date.now() - 60_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }, { name: 'c', email: 'c@x' }], (pool) => {
    pool.leases.push({ id: 'h1', account: 'a', role: 'hold', pid: dead, job_id: null, started_at: started });
    pool.leases.push({ id: 'j1', account: 'b', role: 'run', pid: dead, job_id: 'job-1', started_at: started });
    pool.leases.push({ id: 's1', account: 'c', role: 'hold', pid: dead, job_id: null, started_at: started, shared: true });
  });
  assert.equal(run(sb, ['accounts', 'cooldown', 'clear', 'c'], AFTER_USE).code, 0); // any locked update reaps
  await until(() => readPool(sb).quota.a, 'the refresh of the dead hold\'s account');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(usageCalls(sb).length, 1, 'neither the job lease nor the start session is a hold of an outside process');
  assert.deepEqual(readPool(sb).leases, []);
});

test('a borrowing hold whose process died gives the credential back and refreshes the lender', async () => {
  const sb = sandbox('hold-reaped-loan');
  twoAccounts(sb, (pool) => cooling(pool, 'a'));
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const { hold: h } = JSON.parse(hold(sb, 'acquire', 'a', '--pid', String(holder.pid), '--family', FAMILY, '--borrow').stdout);
  assert.equal(h.lender, 'b');
  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.on('close', resolve));
  assert.equal(run(sb, ['accounts', 'cooldown', 'clear', 'b'], AFTER_USE).code, 0);
  assert.deepEqual(readPool(sb).loans, []);
  await until(() => readPool(sb).quota.b, 'the refresh of the lender');
  assert.equal(usageCalls(sb).length, 1);
  assert.equal(readPool(sb).quota.a, undefined);
});
