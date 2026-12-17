import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { COMPANION, FAKE_AGY, run, sandbox } from './helpers.mjs';
import { globalHomeOf } from './pool-helpers.mjs';
import { accountHomeOf, readPool, runAsync, seedPool, tokenFileOf, tokenJson, writePool } from './pool-helpers.mjs';
import { RETRY_WINDOW_MS, STALE_REFRESH_MS, planRefresh, warmUp } from '../companion/pool/quota.mjs';
import { refreshProgress } from '../companion/accounts.mjs';

const bucket = (id, window, remaining_fraction, reset_time) => ({ id, name: id, window, remaining_fraction, reset_time });
/** What `agy -p /usage` prints under command.data.groups. */
const USAGE = [
  { name: 'Gemini Models', buckets: [bucket('gemini-weekly', 'weekly', 0.5, '2031-01-07T00:00:00Z'), bucket('gemini-5h', '5h', 0.25, '2031-01-01T05:00:00Z')] },
  { name: 'Claude and GPT models', buckets: [bucket('3p-5h', '5h', 0.9, '2031-01-01T05:00:00Z')] },
];
const usageEnv = (groups) => ({ FAKE_AGY_USAGE: JSON.stringify(groups) });

test('refresh stores snapshots from agy /usage, clears recovered cooldowns, and never prints tokens', async () => {
  const sb = sandbox('pool-quota');
  seedPool(sb, [{ name: 'a', email: 'a@x' }], (p) => {
    p.cooldowns[`a|gemini`] = { retry_at: new Date(Date.now() + 3600_000).toISOString() };
    p.cooldowns['a|claude-sonnet-4-6'] = { retry_at: new Date(Date.now() + 3600_000).toISOString() };
  });
  const envFile = path.join(sb.root, 'usage-env.jsonl');
  const cwdFile = path.join(sb.root, 'usage-cwd');
  const r = await runAsync(sb, ['refresh', '--json'], { ...usageEnv(USAGE), FAKE_AGY_ENV_FILE: envFile, FAKE_AGY_CWD_FILE: cwdFile });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes('fake-access') && !r.stderr.includes('fake-access'));
  const argv = JSON.parse(fs.readFileSync(sb.argvFile, 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(argv.slice(0, 4), ['-p', '/usage', '--output-format', 'json']);
  assert.equal(argv[4], '--log-file');
  const [env] = fs.readFileSync(envFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(env.HOME, accountHomeOf(sb, 'a'), 'agy reads the quota as that account');
  assert.equal(env.SSH_CONNECTION, '127.0.0.1 1 127.0.0.1 1');
  assert.equal(fs.readFileSync(cwdFile, 'utf8'), accountHomeOf(sb, 'a'));

  const snapshot = readPool(sb).quota.a;
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.pools.gemini.short, { remaining: 0.25, reset_at: '2031-01-01T05:00:00.000Z' });
  assert.equal(snapshot.pools.gemini.weekly.remaining, 0.5);
  assert.equal(snapshot.pools.other.short.remaining, 0.9);
  assert.deepEqual(readPool(sb).cooldowns, {}, 'quota left in both pools clears the cooldowns');

  const listed = run(sb, ['accounts', 'list']);
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /━──── 25% 99d  ━━╸── 50% 99d  ━━━━╸ 90% 99d {6}-/);
  assert.equal(run(sb, ['accounts', 'quota']).code, 1, 'accounts quota command was removed');
});

test('refresh leaves a borrower alone while its token is on loan, so it never reports the lender quota', async () => {
  const sb = sandbox('pool-quota-loan');
  const stale = { refreshed_at: '2026-01-01T00:00:00.000Z', error: null,
    pools: { gemini: { short: { remaining: 0, reset_at: '2031-01-01T05:00:00.000Z' } } } };
  seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }], (p) => { p.quota.a = stale; });
  // Mid-loan state: a (cooling down) runs on b's credential; its own is in the backup.
  const backup = path.join(path.dirname(tokenFileOf(sb, 'a')), '.antigravity-oauth-token.agy-crew.loan-backup');
  fs.renameSync(tokenFileOf(sb, 'a'), backup);
  const lent = tokenJson('b@x'); lent.token.access_token = 'lender-access';
  fs.writeFileSync(tokenFileOf(sb, 'a'), JSON.stringify(lent));
  fs.writeFileSync(tokenFileOf(sb, 'b'), JSON.stringify(lent));
  const pool = readPool(sb);
  pool.loans.push({ id: 'L1', borrower: 'a', lender: 'b', pid: process.pid, job_id: null, host_had_token: true, started_at: new Date().toISOString() });
  pool.leases.push({ id: 'x1', account: 'b', pid: process.pid, role: 'lender', loan_id: 'L1' }, { id: 'x2', account: 'a', pid: process.pid, role: 'run', loan_id: 'L1' });
  writePool(sb, pool);
  const envFile = path.join(sb.root, 'loan-env.jsonl');
  const lenderQuota = [{ name: 'Gemini Models', buckets: [bucket('gemini-5h', '5h', 0.9, '2031-01-01T05:00:00Z')] }];
  const r = await runAsync(sb, ['refresh'], { ...usageEnv(lenderQuota), FAKE_AGY_ENV_FILE: envFile });
  assert.equal(r.code, 0, r.stderr);
  const after = readPool(sb);
  assert.deepEqual(after.quota.a, stale, 'the borrower keeps its last real snapshot');
  assert.equal(after.quota.b.pools.gemini.short.remaining, 0.9, 'the lender is still refreshed');
  const asked = fs.readFileSync(envFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l).HOME);
  assert.deepEqual(asked, [accountHomeOf(sb, 'b')], 'agy was not run for the borrower');
  assert.equal(r.stderr, '', 'progress is for terminals only');
  assert.match(r.stdout, /^~ in use a +/m, 'the borrower is marked in use, with its last real data');
  assert.equal(JSON.parse(fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8')).token.access_token, 'lender-access', 'the loaned token file is untouched');
});

test('an empty gemini window keeps auto selection away from the account until its reset', async () => {
  const sb = sandbox('pool-quota-exhausted');
  seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }]);
  const empty = [{ name: 'Gemini Models', buckets: [bucket('gemini-5h', '5h', 0, '2031-01-01T05:00:00Z')] }];
  const r = await runAsync(sb, ['refresh', 'a'], usageEnv(empty));
  assert.equal(r.code, 0, r.stderr);
  const envFile = path.join(sb.root, 'env.jsonl');
  assert.equal(run(sb, ['ask', '--prompt', 'hi'], { FAKE_AGY_ENV_FILE: envFile }).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(envFile, 'utf8').trim()).account_email, 'b@x');
});

test('a signed-out agy marks the account as needing login', async () => {
  const sb = sandbox('pool-quota-auth');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const r = await runAsync(sb, ['refresh', '--json'], { FAKE_AGY_USAGE_AUTH_FAIL: '1' });
  assert.equal(r.code, 0, r.stderr);
  const pool = readPool(sb);
  assert.match(pool.quota.a.error, /authentication failed/);
  assert.equal(pool.quota.a.error_kind, 'auth');
  assert.ok(pool.accounts[0].auth_error_at);
  const list = JSON.parse(run(sb, ['accounts', 'list', '--json']).stdout);
  assert.equal(list.accounts[0].state, 'needs login');
});

test('a report that did not come from file-backed token storage is refused, since it could be another account\'s', async () => {
  const sb = sandbox('pool-quota-keyring');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const r = await runAsync(sb, ['refresh', '--json'], { ...usageEnv(USAGE), FAKE_AGY_USAGE_KEYRING: '1' });
  assert.equal(r.code, 0, r.stderr);
  const pool = readPool(sb);
  assert.match(pool.quota.a.error, /file-based token storage/);
  assert.equal(pool.quota.a.error_kind, 'storage');
  assert.deepEqual(pool.quota.a.pools, {});
  assert.equal(pool.accounts[0].auth_error_at, null, 'not a login problem');
});

test('refresh for an unknown account is an error', () => {
  const sb = sandbox('pool-quota-unknown');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const r = run(sb, ['refresh', 'ghost']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown account "ghost"/);
});

const accounts4 = [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }, { name: 'c', email: 'c@x' }, { name: 'd', email: 'd@x' }];
const FAST_TIMEOUT = { AGY_CREW_USAGE_TIMEOUT_MS: '300' };
const askedHomes = (sb, file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => path.basename(path.dirname(JSON.parse(l).HOME))) : []);

test('a failed refresh keeps the last good data for display, but dispatch sees no numbers for it', async () => {
  const sb = sandbox('pool-quota-lastgood');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  assert.equal((await runAsync(sb, ['refresh'], usageEnv(USAGE))).code, 0);
  const good = readPool(sb).quota.a;
  const failed = await runAsync(sb, ['refresh', '--all'], { FAKE_AGY_USAGE_AUTH_FAIL: '1' });
  assert.equal(failed.code, 0, failed.stderr);
  const snap = readPool(sb).quota.a;
  assert.deepEqual(snap.pools, {}, 'selection reads pools, so it sees no stale numbers');
  assert.deepEqual(snap.last_good, { refreshed_at: good.refreshed_at, pools: good.pools });
  assert.match(failed.stdout, /^! \d+m ago a +━──── 25%/m, 'the table still shows the old data, marked with its age');
  assert.match(failed.stdout, /^! a {2}expired · run accounts login a$/m);
  await runAsync(sb, ['refresh', '--all'], { FAKE_AGY_USAGE_AUTH_FAIL: '1' });
  assert.deepEqual(readPool(sb).quota.a.last_good.pools, good.pools, 'a second failure still points at the last good data');
});

test('two failures in a row that are not the account\'s own stop the run and leave the rest on their old data', async () => {
  const sb = sandbox('pool-quota-trip');
  const before = { refreshed_at: new Date(Date.now() - 3 * 3600_000).toISOString(), error: null, pools: { gemini: { short: { remaining: 0.5, reset_at: '2031-01-01T05:00:00.000Z' } } } };
  seedPool(sb, accounts4, (p) => { p.quota.d = before; });
  const r = await runAsync(sb, ['refresh', '--all'], { FAKE_AGY_USAGE_HANG: 'b@x,c@x', ...FAST_TIMEOUT });
  assert.equal(r.code, 0, r.stderr);
  const pool = readPool(sb);
  assert.equal(pool.quota.a.error, null);
  assert.equal(pool.quota.b.error_kind, 'timeout');
  assert.equal(pool.quota.c.error_kind, 'timeout');
  assert.deepEqual(pool.quota.d, before, 'd was never asked, so its snapshot is untouched');
  assert.deepEqual(pool.quota_run.pending, ['b', 'c', 'd']);
  assert.match(r.stdout, /^✗ 2 timeouts in a row · stopped at 3\/4 · 1 left on cache$/m);
  assert.match(r.stdout, /^! b {2}timeout 0\.3s$/m);
  assert.match(r.stdout, /^! 3h ago d +━━╸── 50%/m, 'd is shown with its old data and the age of it');
});

test('a signed-out account does not stop the run, and an answer in between resets the count', async () => {
  const sb = sandbox('pool-quota-continue');
  seedPool(sb, accounts4);
  const envFile = path.join(sb.root, 'asked.jsonl');
  const auth = await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_AUTH_FAIL: '1', FAKE_AGY_ENV_FILE: envFile });
  assert.equal(auth.code, 0, auth.stderr);
  assert.deepEqual(askedHomes(sb, envFile), ['a', 'b', 'c', 'd'], 'every account was asked');
  const pool = readPool(sb);
  for (const name of ['a', 'b', 'c', 'd']) assert.equal(pool.quota[name].error_kind, 'auth', `${name} was asked`);
  assert.doesNotMatch(auth.stdout, /stopped at/);
  const sb2 = sandbox('pool-quota-streak');
  seedPool(sb2, accounts4);
  const mixed = await runAsync(sb2, ['refresh'], { FAKE_AGY_USAGE_HANG: 'a@x,c@x', FAKE_AGY_USAGE_AUTH_FAIL: 'b@x', ...FAST_TIMEOUT });
  assert.equal(mixed.code, 0, mixed.stderr);
  const p2 = readPool(sb2);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((n) => p2.quota[n]?.error_kind), ['timeout', 'auth', 'timeout', null]);
  assert.doesNotMatch(mixed.stdout, /stopped at/);
});

test('a refresh soon after one that left accounts unfinished asks only those; once fresh, only --all asks everyone', async () => {
  const sb = sandbox('pool-quota-retry');
  seedPool(sb, accounts4);
  const first = path.join(sb.root, 'first.jsonl');
  await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_HANG: 'b@x,c@x', FAKE_AGY_ENV_FILE: first, ...FAST_TIMEOUT });
  assert.deepEqual(askedHomes(sb, first), ['a', 'b', 'c']);
  const second = path.join(sb.root, 'second.jsonl');
  const r2 = await runAsync(sb, ['refresh'], { FAKE_AGY_ENV_FILE: second });
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(askedHomes(sb, second), ['b', 'c', 'd'], 'only what was left over');
  assert.deepEqual(readPool(sb).quota_run.pending, []);
  assert.match(r2.stdout, /^ +LAST/m, 'the whole table is still printed');
  assert.equal(r2.stdout.split('\n').filter((l) => /^. \S+ +[abcd] /.test(l)).length, 4);
  const third = path.join(sb.root, 'third.jsonl');
  const r3 = await runAsync(sb, ['refresh'], { FAKE_AGY_ENV_FILE: third });
  assert.equal(r3.code, 0, r3.stderr);
  assert.deepEqual(askedHomes(sb, third), [], 'after a complete refresh, fresh unused accounts are skipped');
  assert.match(r3.stdout, /all accounts up to date/);
  const fourth = path.join(sb.root, 'fourth.jsonl');
  await runAsync(sb, ['refresh', '--all'], { FAKE_AGY_ENV_FILE: fourth });
  assert.deepEqual(askedHomes(sb, fourth), ['a', 'b', 'c', 'd'], '--all forces every account');
});

test('default refresh asks only accounts used since last refresh or not refreshed in 7 days', async () => {
  const sb = sandbox('pool-quota-selective');
  const now = Date.now();
  const snap = (agoMs) => ({ refreshed_at: new Date(now - agoMs).toISOString(), error: null, error_kind: null,
    pools: { gemini: { short: { remaining: 0.8, reset_at: '2031-01-01T05:00:00.000Z' } } } });
  seedPool(sb, [
    { name: 'fresh', email: 'fresh@x' },
    { name: 'used', email: 'used@x' },
    { name: 'stale', email: 'stale@x' },
    { name: 'never', email: 'never@x' },
  ], (p) => {
    p.quota.fresh = snap(60 * 60_000);
    p.accounts.find((a) => a.name === 'fresh').last_used_at = new Date(now - 2 * 60 * 60_000).toISOString();
    p.quota.used = snap(2 * 60 * 60_000);
    p.accounts.find((a) => a.name === 'used').last_used_at = new Date(now - 30 * 60_000).toISOString();
    p.quota.stale = snap(STALE_REFRESH_MS + 60_000);
  });
  const asked = path.join(sb.root, 'selective.jsonl');
  const r = await runAsync(sb, ['refresh'], { FAKE_AGY_ENV_FILE: asked });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(askedHomes(sb, asked), ['used', 'stale', 'never'], 'fresh unused account is skipped');
  const again = path.join(sb.root, 'again.jsonl');
  await runAsync(sb, ['refresh'], { FAKE_AGY_ENV_FILE: again });
  assert.deepEqual(askedHomes(sb, again), [], 'now all four are up to date');
  const forced = path.join(sb.root, 'forced.jsonl');
  await runAsync(sb, ['refresh', '--all'], { FAKE_AGY_ENV_FILE: forced });
  assert.deepEqual(askedHomes(sb, forced), ['fresh', 'used', 'stale', 'never']);
});

test('naming accounts, or waiting past the retry window, asks exactly the named accounts or due accounts', async () => {
  const sb = sandbox('pool-quota-retry-edges');
  seedPool(sb, accounts4);
  await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_HANG: 'b@x,c@x', ...FAST_TIMEOUT });
  const named = path.join(sb.root, 'named.jsonl');
  await runAsync(sb, ['refresh', 'a'], { FAKE_AGY_ENV_FILE: named });
  assert.deepEqual(askedHomes(sb, named), ['a']);
  assert.deepEqual(readPool(sb).quota_run.pending, ['b', 'c', 'd'], 'a named refresh does not clear what is still owed');
  const pool = readPool(sb);
  pool.quota_run.finished_at = new Date(Date.now() - RETRY_WINDOW_MS - 1000).toISOString();
  writePool(sb, pool);
  const late = path.join(sb.root, 'late.jsonl');
  await runAsync(sb, ['refresh'], { FAKE_AGY_ENV_FILE: late });
  assert.deepEqual(askedHomes(sb, late), ['b', 'c', 'd'], 'a succeeded recently and was not used, so only unrefreshed/failed accounts are asked');
});

test('naming accounts never starts, extends or hijacks the retry window', async () => {
  const sb = sandbox('pool-quota-named-window');
  seedPool(sb, accounts4);
  await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_HANG: 'b@x,c@x', ...FAST_TIMEOUT });
  const pool = readPool(sb);
  pool.quota_run.finished_at = new Date(Date.now() - RETRY_WINDOW_MS - 60_000).toISOString();
  writePool(sb, pool);
  await runAsync(sb, ['refresh', 'a']);
  const asked = path.join(sb.root, 'all.jsonl');
  await runAsync(sb, ['refresh', '--all'], { FAKE_AGY_ENV_FILE: asked });
  assert.deepEqual(askedHomes(sb, asked), ['a', 'b', 'c', 'd'], 'an expired list is not revived by a named refresh');
  const sb2 = sandbox('pool-quota-named-fail');
  seedPool(sb2, accounts4);
  await runAsync(sb2, ['refresh', 'a'], { FAKE_AGY_USAGE_AUTH_FAIL: 'a@x' });
  const all = path.join(sb2.root, 'all.jsonl');
  await runAsync(sb2, ['refresh'], { FAKE_AGY_ENV_FILE: all });
  assert.deepEqual(askedHomes(sb2, all), ['a', 'b', 'c', 'd'], 'a failed named refresh does not narrow the next full one');
});

test('rename and remove keep quota_run.pending in step with the accounts', async () => {
  const sb = sandbox('pool-quota-pending-names');
  seedPool(sb, accounts4);
  await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_HANG: 'b@x,c@x', ...FAST_TIMEOUT });
  assert.equal(run(sb, ['accounts', 'rename', 'd', 'delta']).code, 0);
  assert.deepEqual(readPool(sb).quota_run.pending, ['b', 'c', 'delta']);
  assert.equal(run(sb, ['accounts', 'remove', 'c', '--yes']).code, 0);
  assert.deepEqual(readPool(sb).quota_run.pending, ['b', 'delta']);
});

test('a mixed streak is called failures, a missing token never resets it, and a repeated name is asked once', async () => {
  const sb = sandbox('pool-quota-mixed');
  seedPool(sb, accounts4);
  const mixed = await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_KEYRING: 'a@x', FAKE_AGY_USAGE_HANG: 'b@x', ...FAST_TIMEOUT });
  assert.match(mixed.stdout, /^✗ 2 failures in a row · stopped at 2\/4 · 2 left on cache$/m);
  const sb2 = sandbox('pool-quota-notoken');
  seedPool(sb2, accounts4);
  fs.rmSync(tokenFileOf(sb2, 'b'));
  const noToken = await runAsync(sb2, ['refresh'], { FAKE_AGY_USAGE_HANG: 'a@x,c@x', ...FAST_TIMEOUT });
  const p2 = readPool(sb2);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((n) => p2.quota[n]?.error_kind), ['timeout', 'no_token', 'timeout', undefined], 'b never ran agy, so it does not break the streak: c trips the run');
  assert.match(noToken.stdout, /^✗ 2 timeouts in a row · stopped at 3\/4 · 1 left on cache$/m);
  const sb3 = sandbox('pool-quota-dupes');
  seedPool(sb3, accounts4);
  const asked = path.join(sb3.root, 'dupes.jsonl');
  await runAsync(sb3, ['refresh', 'a', 'a', 'b'], { FAKE_AGY_USAGE_HANG: 'a@x', FAKE_AGY_ENV_FILE: asked, ...FAST_TIMEOUT });
  assert.deepEqual(askedHomes(sb3, asked), ['a', 'b']);
});

test('an agy that ignores SIGTERM is killed, and the next account starts only after it is gone', { skip: process.platform === 'win32' && 'child.kill() is TerminateProcess on Windows; agy cannot ignore it, so there is nothing to escalate' }, async () => {
  const sb = sandbox('pool-quota-sigkill');
  seedPool(sb, accounts4);
  const asked = path.join(sb.root, 'kill.jsonl');
  const started = Date.now();
  const r = await runAsync(sb, ['refresh'], { FAKE_AGY_USAGE_HANG: 'b@x', FAKE_AGY_IGNORE_TERM: '1', FAKE_AGY_ENV_FILE: asked, ...FAST_TIMEOUT });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(Date.now() - started > 1500, 'the run waited for the SIGKILL escalation before moving on');
  assert.deepEqual(askedHomes(sb, asked), ['a', 'b', 'c', 'd']);
  assert.equal(readPool(sb).quota.b.error_kind, 'timeout');
});

test('the progress line fits the terminal, restarts its clock per account, and goes yellow then red', async () => {
  const writes = [];
  const stream = { isTTY: true, columns: 40, write: (t) => { writes.push(t); } };
  let cleanup = () => {};
  const prior = process.env.AGY_CREW_USAGE_TIMEOUT_MS;
  const priorColor = process.env.NO_COLOR;
  process.env.AGY_CREW_USAGE_TIMEOUT_MS = '400';
  delete process.env.NO_COLOR;
  try {
    const p = refreshProgress(10, { retry: true, stream });
    cleanup = () => p.finish();
    p.stage('a-very-long-account-name-of-thirty-two', 'start');
    p.stage('a-very-long-account-name-of-thirty-two', 'query');
    const plain = (t) => t.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
    const first = plain(writes.at(-1));
    assert.ok(first.length <= 39, first);
    assert.match(first, /^. 1\/10 {2}a-very-.*… · 0\.\ds {2}retry$/);
    // The line redraws every 100 ms; poll instead of sleeping a fixed time, so a loaded machine cannot miss a redraw.
    const firstWith = async (code) => {
      for (const deadline = Date.now() + 5000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 20))) {
        const at = writes.findIndex((t) => t.includes(code));
        if (at >= 0) return at;
      }
      return -1;
    };
    const yellow = await firstWith('\x1b[33m');
    assert.ok(yellow >= 0, 'yellow past half the timeout');
    const red = await firstWith('\x1b[31m');
    assert.ok(red > yellow, 'red past 80%, after yellow');
    p.done('a', { error: 'x' });
    p.stage('b', 'start');
    assert.match(plain(writes.at(-1)), /^. 2\/10 {2}b · 0\.0s {2}retry {2}!1$/, 'a new account restarts the clock and the failure count shows');
    p.finish();
    assert.equal(writes.at(-1), '\r\x1b[K', 'the line is erased at the end');
    assert.deepEqual(refreshProgress(3, { stream: { isTTY: false, write: () => assert.fail('writes off a terminal') } }).finish(), undefined);
  } finally {
    cleanup(); // a failed assertion must not leave the redraw timer running
    if (prior === undefined) delete process.env.AGY_CREW_USAGE_TIMEOUT_MS; else process.env.AGY_CREW_USAGE_TIMEOUT_MS = prior;
    if (priorColor !== undefined) process.env.NO_COLOR = priorColor;
  }
});

test('Ctrl+C ends the refresh, keeps what was fetched, leaves the rest pending, and exits 130', { skip: process.platform === 'win32' && "child.kill('SIGINT') is TerminateProcess on Windows; the companion's handler never runs" }, async () => {
  const sb = sandbox('pool-quota-sigint');
  seedPool(sb, accounts4);
  const asked = path.join(sb.root, 'asked.jsonl');
  const child = spawn(process.execPath, [COMPANION, 'refresh'], {
    cwd: sb.repo,
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, AGY_CREW_HOME: globalHomeOf(sb), AGY_BIN: FAKE_AGY, FAKE_AGY_ARGV_FILE: sb.argvFile,
      FAKE_AGY_USAGE_HANG: 'b@x', AGY_CREW_USAGE_TIMEOUT_MS: '20000', FAKE_AGY_ENV_FILE: asked },
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  const deadline = Date.now() + 10_000;
  while (askedHomes(sb, asked).length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50)); // b's agy is running and hanging
  child.kill('SIGINT');
  assert.equal(await done, 130);
  const pool = readPool(sb);
  assert.equal(pool.quota.a?.error, null, 'what was fetched before the interrupt is kept');
  assert.equal(pool.quota.b, undefined, 'the interrupted account is not recorded as a failure');
  assert.deepEqual(pool.quota_run.pending, ['b', 'c', 'd']);
  assert.match(stdout, /^! - +b +not refreshed/m);
});

test('accounts list marks the account a start window holds with *', () => {
  const sb = sandbox('pool-quota-held');
  seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }], (p) => {
    p.leases.push({ id: 'h1', account: 'b', role: 'hold', pid: process.pid, job_id: null, started_at: new Date().toISOString() });
  });
  const r = run(sb, ['accounts', 'list']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^\* - +b +/m);
  assert.match(r.stdout, /^ {2}- +a +/m);
});

test('planRefresh is a pure rule', () => {
  const now = Date.now();
  const pool = (pending, ago) => ({ quota_run: { finished_at: new Date(now - ago).toISOString(), pending } });
  const names = ['a', 'b', 'c'];
  assert.deepEqual(planRefresh({}, names, { now }), { targets: names, retry: false });
  assert.deepEqual(planRefresh(pool(['c', 'x'], 1000), names, { now }), { targets: ['c'], retry: true });
  assert.deepEqual(planRefresh(pool(['c'], RETRY_WINDOW_MS + 1), names, { now }), { targets: names, retry: false });
  assert.deepEqual(planRefresh(pool(['c'], 1000), names, { now, explicit: true }), { targets: names, retry: false });
  assert.deepEqual(planRefresh(pool(['c'], 1000), names, { now, all: true }), { targets: names, retry: false });
  assert.deepEqual(planRefresh(pool(['x'], 1000), names, { now }), { targets: names, retry: false }, 'accounts that no longer exist do not count');

  const selective = {
    accounts: [
      { name: 'a', last_used_at: new Date(now - 2 * 3600_000).toISOString() },
      { name: 'b', last_used_at: new Date(now - 30 * 60_000).toISOString() },
      { name: 'c', last_used_at: null },
    ],
    quota: {
      a: { refreshed_at: new Date(now - 3600_000).toISOString(), error: null },
      b: { refreshed_at: new Date(now - 2 * 3600_000).toISOString(), error: null },
      c: { refreshed_at: new Date(now - STALE_REFRESH_MS).toISOString(), error: null },
    },
  };
  assert.deepEqual(planRefresh(selective, names, { now }), { targets: ['b', 'c'], retry: false }, 'used since refresh or >= 7d stale');
  assert.deepEqual(planRefresh(selective, names, { now, all: true }), { targets: names, retry: false }, '--all ignores freshness');
});

test('warmUp stops agy once the token changes instead of waiting for the print turn', async () => {
  const sb = sandbox('warmup-early');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const home = accountHomeOf(sb, 'a');
  const previous = process.env.FAKE_AGY_NEW_ACCESS_TOKEN;
  const previousAfter = process.env.FAKE_AGY_AFTER_RESULT_MS;
  process.env.FAKE_AGY_NEW_ACCESS_TOKEN = 'renewed';
  process.env.FAKE_AGY_AFTER_RESULT_MS = '5000';
  try {
    const started = Date.now();
    await warmUp(home, (args) => ({ cmd: process.execPath, args: [FAKE_AGY, ...args] }));
    assert.ok(Date.now() - started < 2000, 'returned after the token file changed, not after agy exited');
    assert.equal(JSON.parse(fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8')).token.access_token, 'renewed');
  } finally {
    if (previous === undefined) delete process.env.FAKE_AGY_NEW_ACCESS_TOKEN;
    else process.env.FAKE_AGY_NEW_ACCESS_TOKEN = previous;
    if (previousAfter === undefined) delete process.env.FAKE_AGY_AFTER_RESULT_MS;
    else process.env.FAKE_AGY_AFTER_RESULT_MS = previousAfter;
  }
});
