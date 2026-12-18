import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agyCalls, run, sandbox } from './helpers.mjs';
import { FAMILY, accountHomeOf, deadPid, emailOfToken, envCalls, globalHomeOf, poolFile, readPool, runAsync, seedPool, tokenFileOf, tokenJson, writePool } from './pool-helpers.mjs';

const login = (sb, name, email, extra = {}) => run(sb, ['accounts', 'login', name], { FAKE_AGY_LOGIN_EMAIL: email, ...extra });
const list = (sb) => JSON.parse(run(sb, ['accounts', 'list', '--json']).stdout);

test('login enrolls an account, lists it, and the staging area is cleaned up', () => {
  const sb = sandbox('pool-login');
  const r = login(sb, 'work', 'work@example.com');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(emailOfToken(tokenFileOf(sb, 'work')), 'work@example.com');
  const pool = readPool(sb);
  assert.equal(pool.schema, 1);
  assert.deepEqual(pool.accounts.map((a) => [a.name, a.email, a.disabled]), [['work', 'work@example.com', false]]);
  assert.equal(fs.existsSync(path.join(globalHomeOf(sb), 'enroll')) && fs.readdirSync(path.join(globalHomeOf(sb), 'enroll')).length, 0);

  const listed = list(sb);
  assert.equal(listed.accounts[0].state, 'ready');
  assert.match(listed.live.description, /never pooled/);
  const text = run(sb, ['accounts', 'list']);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /work +work@example\.com +ready/);
  assert.doesNotMatch(text.stdout, /^live /m, 'no live row once the pool has accounts');
  assert.equal(fs.existsSync(path.join(sb.repo, '.agy-crew')), false, 'accounts never touches the repo state dir');
});

test('an empty pool lists the live row: runs fall back to your own agy login', () => {
  const sb = sandbox('pool-list-empty');
  const text = run(sb, ['accounts', 'list']);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /No pool accounts/);
  assert.match(text.stdout, /^live +your own agy login, never pooled/m);
});

test('login refuses duplicate emails, bad names, and a login that wrote no token', () => {
  const sb = sandbox('pool-login-refuse');
  assert.equal(login(sb, 'one', 'same@example.com').code, 0);
  const dup = login(sb, 'two', 'same@example.com');
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /same@example.com is already enrolled as account "one"/);
  assert.equal(fs.existsSync(path.join(globalHomeOf(sb), 'accounts', 'two')), false);
  assert.equal(fs.readdirSync(path.join(globalHomeOf(sb), 'enroll')).length, 0);

  for (const bad of ['Bad Name', 'live']) {
    const r = login(sb, bad, 'x@example.com');
    assert.equal(r.code, 1, bad);
    assert.match(r.stderr, /invalid account name|reserved account name/);
  }
  const failed = login(sb, 'three', 'three@example.com', { FAKE_AGY_LOGIN_FAIL: '1' });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /file-based token storage/);
  assert.equal(readPool(sb).accounts.length, 1);
});

test('re-login clears the auth error, keeps the email, and restores the token on mismatch', () => {
  const sb = sandbox('pool-relogin');
  seedPool(sb, [{ name: 'a', email: 'a@example.com', auth_error_at: '2026-01-01T00:00:00Z', auth_error: '401' }]);
  assert.match(list(sb).accounts[0].state, /needs login/);

  const wrong = login(sb, 'a', 'other@example.com');
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /re-login produced other@example.com/);
  assert.equal(emailOfToken(tokenFileOf(sb, 'a')), 'a@example.com');
  assert.equal(fs.existsSync(tokenFileOf(sb, 'a') + '.agy-crew.login-backup'), false);
  assert.match(list(sb).accounts[0].state, /needs login/);

  const ok = login(sb, 'a', 'a@example.com');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(readPool(sb).accounts[0].auth_error_at, null);
  assert.equal(list(sb).accounts[0].state, 'ready');
});

test('re-login is refused while the account is leased', () => {
  const sb = sandbox('pool-relogin-busy');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => p.leases.push({ id: 'l', account: 'a', pid: process.pid, job_id: null, role: 'run', started_at: '' }));
  const r = login(sb, 'a', 'a@example.com');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /in use/);
});

test('import copies token and settings from a HOME-shaped directory', () => {
  const sb = sandbox('pool-import');
  const src = path.join(sb.root, 'manager-account');
  const dir = path.join(src, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify(tokenJson('imp@example.com')));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ permissions: { allow: ['command(x)'] } }));

  const r = run(sb, ['accounts', 'import', 'imp', '--home', src]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(emailOfToken(tokenFileOf(sb, 'imp')), 'imp@example.com');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(accountHomeOf(sb, 'imp'), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')).permissions.allow, ['command(x)']);

  const dup = run(sb, ['accounts', 'import', 'imp2', '--home', src]);
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /already enrolled as account "imp"/);
  const live = run(sb, ['accounts', 'import', 'self', '--home', sb.home]);
  assert.equal(live.code, 1);
  assert.match(live.stderr, /live home/);
  const missing = run(sb, ['accounts', 'import', 'nope', '--home', path.join(sb.root, 'absent')]);
  assert.equal(missing.code, 1);
  assert.equal(readPool(sb).accounts.length, 1);
});

test('enable and disable toggle selection state', () => {
  const sb = sandbox('pool-toggle');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }]);
  assert.equal(run(sb, ['accounts', 'disable', 'a']).code, 0);
  assert.equal(list(sb).accounts[0].state, 'disabled');
  assert.equal(run(sb, ['accounts', 'enable', 'a']).code, 0);
  assert.equal(list(sb).accounts[0].state, 'ready');
  const unknown = run(sb, ['accounts', 'enable', 'ghost']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown account "ghost"/);
});

test('accounts parallel sets and shows the per-account run limit', () => {
  const sb = sandbox('pool-parallel');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }]);
  assert.equal(list(sb).accounts[0].parallel, 1, 'unset means one');

  const r = run(sb, ['accounts', 'parallel', 'a', '3']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readPool(sb).accounts[0].parallel, 3);
  assert.match(run(sb, ['accounts', 'parallel', 'a']).stdout, /at most 3 concurrent/);

  for (const bad of ['0', '1.5', '65']) {
    const refused = run(sb, ['accounts', 'parallel', 'a', bad]);
    assert.equal(refused.code, 1, bad);
    assert.match(refused.stderr, /parallel must be an integer from 1 to 64/);
  }
  assert.equal(run(sb, ['accounts', 'parallel', 'ghost', '2']).code, 1);
  assert.match(run(sb, ['accounts', 'parallel']).stderr, /usage: accounts parallel <name> \[<n>\]/);

  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => p.leases.push({ id: 'l', account: 'a', pid: process.pid, role: 'run' }));
  assert.equal(run(sb, ['accounts', 'parallel', 'a', '2']).code, 0, 'changing the limit does not require an idle account');
  assert.match(run(sb, ['accounts', 'list']).stdout, /a +a@example\.com +busy 1 +never +2$/m);
});

test('remove previews without --yes, then deletes account data and bindings', () => {
  const sb = sandbox('pool-remove');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }], (p) => {
    p.cooldowns[`a|gemini`] = { retry_at: new Date(Date.now() + 3600_000).toISOString() };
    p.quota.a = { refreshed_at: 'x', pools: {} };
    p.conversations.c1 = { account: 'a' };
    p.conversations.c2 = { account: 'a' };
    p.conversations.c3 = { account: 'b' };
  });
  const preview = run(sb, ['accounts', 'remove', 'a']);
  assert.equal(preview.code, 0);
  assert.equal(readPool(sb).accounts.length, 2);

  const done = run(sb, ['accounts', 'remove', 'a', '--yes']);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /2 conversation\(s\) bound to it can no longer be continued/);
  const pool = readPool(sb);
  assert.deepEqual(pool.accounts.map((a) => a.name), ['b']);
  assert.deepEqual(pool.cooldowns, {});
  assert.equal(pool.quota.a, undefined);
  assert.deepEqual(Object.keys(pool.conversations), ['c3']);
  assert.equal(fs.existsSync(path.join(globalHomeOf(sb), 'accounts', 'a')), false);
});

test('remove refuses while the account is leased or lending', () => {
  const sb = sandbox('pool-remove-busy');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => p.leases.push({ id: 'l', account: 'a', pid: process.pid, role: 'run' }));
  const r = run(sb, ['accounts', 'remove', 'a', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /in use/);
  assert.equal(readPool(sb).accounts.length, 1);
});

test('cooldown clear removes one quota pool or all of an account', () => {
  const sb = sandbox('pool-cooldown');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => {
    p.cooldowns[`a|gemini`] = { retry_at: later };
    p.cooldowns['a|claude-sonnet-4-6'] = { retry_at: later };
  });
  assert.match(list(sb).accounts[0].state, new RegExp(`cooling .* until ${later}`));
  assert.equal(run(sb, ['accounts', 'cooldown', 'clear', 'a', '--family', FAMILY]).code, 0);
  assert.deepEqual(Object.keys(readPool(sb).cooldowns), ['a|other']);
  assert.equal(run(sb, ['accounts', 'cooldown', 'clear', 'a']).code, 0);
  assert.deepEqual(readPool(sb).cooldowns, {});
});

test('hold acquire keeps agy-crew off an account until release', () => {
  const sb = sandbox('pool-hold');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }]);
  const acquire = (...extra) => run(sb, ['accounts', 'hold', 'acquire', 'a', '--pid', String(process.pid), '--family', FAMILY, '--json', ...extra]);
  const held = acquire();
  assert.equal(held.code, 0, held.stderr);
  const { hold } = JSON.parse(held.stdout);
  assert.deepEqual([hold.account, hold.role, hold.pid], ['a', 'hold', process.pid]);
  assert.equal(JSON.parse(acquire().stdout).hold.id, hold.id, 'the same process gets its hold back');
  assert.equal(list(sb).accounts[0].state, 'held');

  const other = run(sb, ['accounts', 'hold', 'acquire', 'a', '--pid', '2', '--json']);
  assert.equal(other.code, 1);
  assert.equal(JSON.parse(other.stdout).refused.reason, 'busy');
  const removed = run(sb, ['accounts', 'remove', 'a', '--yes']);
  assert.equal(removed.code, 1);
  assert.match(removed.stderr, /in use/);
  const ask = run(sb, ['ask', '--account', 'a', '--prompt', 'hi']);
  assert.equal(ask.code, 1);
  assert.match(ask.stderr, /held by another process/);

  const released = run(sb, ['accounts', 'hold', 'release', hold.id, '--json']);
  assert.deepEqual(JSON.parse(released.stdout), { released: true });
  assert.deepEqual(JSON.parse(run(sb, ['accounts', 'hold', 'release', hold.id, '--json']).stdout), { released: false });
  assert.equal(list(sb).accounts[0].state, 'ready');
});

test('hold acquire refuses unknown, busy and cooling accounts, but not disabled or signed-out ones', () => {
  const sb = sandbox('pool-hold-refused');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [
    { name: 'busy', email: 'busy@example.com' },
    { name: 'cool', email: 'cool@example.com' },
    { name: 'off', email: 'off@example.com', disabled: true },
    { name: 'out', email: 'out@example.com', auth_error_at: '2026-01-01T00:00:00Z' },
  ], (p) => {
    p.leases.push({ id: 'l', account: 'busy', pid: process.pid, role: 'run' });
    p.cooldowns[`cool|gemini`] = { retry_at: later };
  });
  const refused = (name) => {
    const r = run(sb, ['accounts', 'hold', 'acquire', name, '--pid', String(process.pid), '--family', FAMILY, '--json']);
    assert.equal(r.code, 1, name);
    return JSON.parse(r.stdout).refused;
  };
  assert.equal(refused('nobody').reason, 'unknown');
  assert.equal(refused('busy').reason, 'busy');
  assert.deepEqual([refused('cool').reason, refused('cool').retry_at], ['quota_exhausted', later]);
  for (const name of ['off', 'out']) {
    assert.equal(run(sb, ['accounts', 'hold', 'acquire', name, '--pid', String(process.pid)]).code, 0, name);
  }
  const plain = run(sb, ['accounts', 'hold', 'acquire', 'cool', '--pid', String(process.pid)]);
  assert.equal(plain.code, 0, 'without --family a cooldown does not refuse the hold');
  assert.equal(run(sb, ['accounts', 'hold', 'acquire', 'cool']).code, 1, '--pid is required');
});

test('hold acquire --borrow holds a cooling account on a lent credential until release', () => {
  const sb = sandbox('pool-hold-borrow');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }],
    (p) => { p.cooldowns[`a|gemini`] = { retry_at: later }; });
  const ownToken = fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8');
  const acquire = (...extra) => run(sb, ['accounts', 'hold', 'acquire', 'a', '--pid', String(process.pid), '--family', FAMILY, '--json', ...extra]);
  assert.equal(run(sb, ['accounts', 'hold', 'acquire', 'a', '--pid', String(process.pid), '--borrow']).code, 1, '--borrow needs --family');

  const held = acquire('--borrow');
  assert.equal(held.code, 0, held.stderr);
  const { hold } = JSON.parse(held.stdout);
  assert.deepEqual([hold.account, hold.role, hold.lender], ['a', 'loan', 'b']);
  assert.equal(emailOfToken(tokenFileOf(sb, 'a')), 'b@example.com', "a's HOME runs on b's credential");
  assert.equal(JSON.parse(acquire('--borrow').stdout).refused.reason, 'busy', 'a lent credential supports one run');
  assert.equal(JSON.parse(run(sb, ['accounts', 'hold', 'acquire', 'b', '--pid', String(process.pid), '--json']).stdout).refused.reason, 'busy');

  assert.deepEqual(JSON.parse(run(sb, ['accounts', 'hold', 'release', hold.id, '--json']).stdout), { released: true });
  assert.equal(fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8'), ownToken);
  assert.equal(emailOfToken(tokenFileOf(sb, 'b')), 'b@example.com');
  assert.deepEqual([readPool(sb).loans, readPool(sb).leases], [[], []]);

  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }],
    (p) => { p.cooldowns[`a|gemini`] = { retry_at: later }; p.cooldowns[`b|gemini`] = { retry_at: later }; });
  const refused = JSON.parse(acquire('--borrow').stdout).refused;
  assert.deepEqual([refused.reason, refused.retry_at], ['quota_exhausted', later], 'without a lender the quota refusal stands');
});

test('cooldown record adds a quota cooldown and never shortens one in force', () => {
  const sb = sandbox('pool-cooldown-record');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }]);
  const record = (at) => run(sb, ['accounts', 'cooldown', 'record', 'a', '--family', FAMILY, '--retry-at', at, '--json']);
  const later = new Date(Date.now() + 2 * 3600_000).toISOString();
  const sooner = new Date(Date.now() + 3600_000).toISOString();
  assert.equal(JSON.parse(record(later).stdout).cooldown.retry_at, later);
  assert.equal(JSON.parse(record(sooner).stdout).cooldown.retry_at, later);
  assert.equal(readPool(sb).cooldowns[`a|gemini`].reason, 'quota_exhausted');
  assert.equal(JSON.parse(record('2000-01-01T00:00:00Z').stdout).cooldown.retry_at, later);
  assert.equal(run(sb, ['accounts', 'cooldown', 'record', 'a', '--family', FAMILY, '--retry-at', 'soon']).code, 1);
  assert.equal(run(sb, ['accounts', 'cooldown', 'record', 'a', '--retry-at', later]).code, 1);
});

test('a pool.json from a newer version is refused, never reset', () => {
  const sb = sandbox('pool-newer');
  fs.mkdirSync(globalHomeOf(sb), { recursive: true });
  const body = JSON.stringify({ schema: 2, accounts: [], future: true });
  fs.writeFileSync(poolFile(sb), body);
  const r = run(sb, ['accounts', 'list']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /pool\.json was written by a newer agy-crew/);
  const ask = run(sb, ['ask', '--prompt', 'hi']);
  assert.equal(ask.code, 1);
  assert.match(ask.stderr, /newer agy-crew/);
  assert.equal(fs.readFileSync(poolFile(sb), 'utf8'), body);
});

test('a corrupt pool.json is an error and is left alone', () => {
  const sb = sandbox('pool-corrupt');
  fs.mkdirSync(globalHomeOf(sb), { recursive: true });
  fs.writeFileSync(poolFile(sb), '{ not json');
  const r = run(sb, ['accounts', 'list']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /pool\.json is corrupt/);
  assert.equal(fs.readFileSync(poolFile(sb), 'utf8'), '{ not json');
});

test('leases of dead processes are reaped on the next update', async () => {
  const sb = sandbox('pool-reap-lease');
  const dead = await deadPid();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => {
    p.leases.push({ id: 'dead', account: 'a', pid: dead, job_id: null, role: 'run', started_at: '' });
    p.leases.push({ id: 'live', account: 'a', pid: process.pid, job_id: null, role: 'run', started_at: '' });
    p.cooldowns[`a|gemini`] = { retry_at: '2000-01-01T00:00:00Z' };
  });
  assert.match(list(sb).accounts[0].state, /^busy 1$/);
  const pool = readPool(sb);
  assert.deepEqual(pool.leases.map((l) => l.id), ['live']);
  assert.deepEqual(pool.cooldowns, {}, 'expired cooldowns are dropped');
});

test('a loan whose process died is rolled back: tokens restored, refreshed credential returned', async () => {
  const sb = sandbox('pool-reap-loan');
  const dead = await deadPid();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }]);
  // State left behind mid-loan: a holds b's (refreshed) credential, its own is in the backup.
  const original = fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8');
  const backup = path.join(path.dirname(tokenFileOf(sb, 'a')), '.antigravity-oauth-token.agy-crew.loan-backup');
  fs.renameSync(tokenFileOf(sb, 'a'), backup);
  fs.writeFileSync(tokenFileOf(sb, 'a'), JSON.stringify({ ...tokenJson('b@example.com'), refreshed_by_run: true }));
  const pool = JSON.parse(fs.readFileSync(poolFile(sb), 'utf8'));
  pool.loans.push({ id: 'L1', borrower: 'a', lender: 'b', pid: dead, job_id: null, host_had_token: true, started_at: '' });
  pool.leases.push({ id: 'x1', account: 'b', pid: dead, role: 'lender', loan_id: 'L1' }, { id: 'x2', account: 'a', pid: dead, role: 'run', loan_id: 'L1' });
  writePool(sb, pool);

  assert.equal(run(sb, ['accounts', 'list']).code, 0);
  assert.equal(fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8'), original);
  assert.equal(fs.existsSync(backup), false);
  assert.equal(JSON.parse(fs.readFileSync(tokenFileOf(sb, 'b'), 'utf8')).refreshed_by_run, true);
  const after = readPool(sb);
  assert.deepEqual([after.loans, after.leases], [[], []]);
});

test('setup lists pool account settings in the dry run and writes them with --apply', () => {
  const sb = sandbox('pool-setup');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }]);
  const settings = path.join(accountHomeOf(sb, 'a'), '.gemini', 'antigravity-cli', 'settings.json');

  const dry = run(sb, ['setup']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.ok(dry.stdout.includes(settings), dry.stdout);
  assert.equal(fs.existsSync(settings), false);
  assert.equal(fs.existsSync(path.join(sb.home, '.gemini', 'antigravity-cli', 'settings.json')), false);

  const apply = run(sb, ['setup', '--apply']);
  assert.equal(apply.code, 0, apply.stderr);
  assert.ok(apply.stdout.includes(settings));
  const written = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.ok(written.permissions.allow.includes('command(git)'));
  assert.ok(written.permissions.deny.includes('command(git push)'));
  const live = JSON.parse(fs.readFileSync(path.join(sb.home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.ok(live.permissions.allow.includes('command(git)'));

  const again = run(sb, ['setup', '--apply']);
  assert.match(again.stdout, /already installed/);
});

test('login seeds the new account permissions from the live settings file', () => {
  const sb = sandbox('pool-seed');
  const liveDir = path.join(sb.home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(path.join(liveDir, 'settings.json'), JSON.stringify({ theme: 'x', permissions: { allow: ['command(ls)'] } }));
  assert.equal(login(sb, 'a', 'a@example.com').code, 0);
  const seeded = JSON.parse(fs.readFileSync(path.join(accountHomeOf(sb, 'a'), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.deepEqual(seeded, { permissions: { allow: ['command(ls)'] } });
});

const sharedHomeOf = (sb) => path.join(globalHomeOf(sb), 'shared', 'home');
const sharedToken = (sb) => path.join(sharedHomeOf(sb), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const projectCacheOf = (home) => path.join(home, '.gemini', 'antigravity-cli', 'cache', 'default_project_id.txt');

async function leasesWhileRunning(sb, n = 1) {
  let leases = [];
  for (let i = 0; i < 200 && leases.length < n; i++) {
    await new Promise((r) => setTimeout(r, 20));
    try { leases = readPool(sb).leases; } catch {}
  }
  return leases;
}

test('start <name> runs agy in this directory in the shared home with that account\'s credential, holding it until agy exits', async () => {
  const sb = sandbox('pool-start');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }]);
  const envFile = path.join(sb.root, 'env.jsonl');
  const cwdFile = path.join(sb.root, 'cwd.txt');
  const running = runAsync(sb, ['start', 'b', '--', '--model', 'x', '--json'],
    { FAKE_AGY_ENV_FILE: envFile, FAKE_AGY_CWD_FILE: cwdFile, FAKE_AGY_SLEEP_MS: '1500', FAKE_AGY_EXIT: '3' });
  let leases = [];
  for (let i = 0; i < 100 && !leases.length; i++) {
    await new Promise((r) => setTimeout(r, 20));
    try { leases = readPool(sb).leases; } catch {}
  }
  assert.deepEqual(leases.map((l) => [l.account, l.role]), [['b', 'hold']], 'b is held while agy runs');
  const r = await running;
  assert.equal(r.code, 3, 'agy\'s exit code is passed on');
  assert.deepEqual(agyCalls(sb), [['--model', 'x', '--json']], 'args after -- reach agy untouched');
  assert.deepEqual(envCalls(envFile).map((c) => [c.HOME, c.account_email]), [[sharedHomeOf(sb), 'b@example.com']]);
  assert.equal(fs.readFileSync(cwdFile, 'utf8'), sb.repo);
  const pool = readPool(sb);
  assert.deepEqual(pool.leases, [], 'the hold ends with agy');
  assert.equal(pool.shared, null);
  assert.ok(pool.accounts.find((a) => a.name === 'b').last_used_at);
});

test('start-home real (or --real-home) runs agy in the real HOME and puts the user\'s own login back afterwards', async () => {
  const sb = sandbox('pool-start-real');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }]);
  const realToken = path.join(sb.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(realToken), { recursive: true });
  fs.writeFileSync(realToken, JSON.stringify(tokenJson('own@example.com')));
  const envFile = path.join(sb.root, 'env.jsonl');

  assert.match(run(sb, ['accounts', 'start-home']).stdout, /shared home/);
  assert.match(run(sb, ['accounts', 'start-home', 'bogus']).stderr, /usage: accounts start-home/);
  assert.match(run(sb, ['start', '--real-home', '--shared-home']).stderr, /not both/);

  const viaFlag = await runAsync(sb, ['start', '--real-home'], { FAKE_AGY_ENV_FILE: envFile });
  assert.equal(viaFlag.code, 0);
  assert.deepEqual(envCalls(envFile).map((c) => [c.HOME, c.account_email]), [[sb.home, 'a@example.com']]);
  assert.equal(emailOfToken(realToken), 'own@example.com', 'the user\'s own token is back');
  assert.deepEqual(fs.readdirSync(path.dirname(realToken)).filter((f) => f.includes('backup')), []);
  assert.equal(readPool(sb).shared, null);

  assert.match(run(sb, ['accounts', 'start-home', 'real']).stdout, /real home/);
  fs.rmSync(envFile, { force: true });
  const viaSetting = await runAsync(sb, ['start'], { FAKE_AGY_ENV_FILE: envFile });
  assert.equal(viaSetting.code, 0);
  assert.equal(envCalls(envFile)[0].HOME, sb.home, 'the setting is the default');
  fs.rmSync(envFile, { force: true });
  await runAsync(sb, ['start', '--shared-home'], { FAKE_AGY_ENV_FILE: envFile });
  assert.equal(envCalls(envFile)[0].HOME, sharedHomeOf(sb), '--shared-home overrides the setting');
});

test('start refuses unknown, busy, disabled and signed-out accounts without launching agy', () => {
  const sb = sandbox('pool-start-refused');
  seedPool(sb, [
    { name: 'busy', email: 'busy@example.com' },
    { name: 'off', email: 'off@example.com', disabled: true },
    { name: 'out', email: 'out@example.com', auth_error_at: '2026-01-01T00:00:00Z' },
  ], (p) => p.leases.push({ id: 'l', account: 'busy', pid: process.pid, role: 'run' }));
  for (const [name, why] of [['nobody', /unknown account/], ['busy', /in use/], ['off', /disabled/], ['out', /needs login/]]) {
    const r = run(sb, ['start', name]);
    assert.equal(r.code, 1, name);
    assert.match(r.stderr, why, name);
  }
  const help = run(sb, ['start', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /busy +busy@example\.com +busy 1/, 'start --help lists the accounts');
  assert.match(run(sb, ['start', 'a', 'b']).stderr, /usage: start \[<name>\]/);
  assert.match(run(sb, ['start', '--json']).stderr, /unknown flag --json .*agy's own flags go after --/);
  assert.match(run(sb, ['start', 'a', '--model', 'x', '--', '--model', 'y']).stderr, /give --model once/);
  assert.deepEqual(agyCalls(sb), []);
  assert.deepEqual(readPool(sb).leases.map((l) => l.id), ['l']);
});

test('start notes a cooldown but still launches', () => {
  const sb = sandbox('pool-start-cooling');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => { p.cooldowns[`a|gemini`] = { retry_at: later }; });
  const r = run(sb, ['start', 'a']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`no ${FAMILY} quota until ${later}`));
  assert.equal(agyCalls(sb).length, 1);
});

test('start without a name on an empty pool says how to add an account', () => {
  const sb = sandbox('pool-start-empty');
  assert.match(run(sb, ['start', '--help']).stdout, /No pool accounts yet\. Add one with `agy-crew accounts login <name>`/);
  const r = run(sb, ['start']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No pool accounts yet\. Add one with `agy-crew accounts login <name>`/);
});

test('start without a name runs in the shared home with an idle account\'s credential and gives it back', async () => {
  const sb = sandbox('pool-start-shared');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }, { name: 'c', email: 'c@example.com' }],
    (p) => {
      p.cooldowns[`a|gemini-3.1-pro`] = { retry_at: later };
      p.leases.push({ id: 'busy', account: 'b', pid: process.pid, role: 'run' });
    });
  fs.mkdirSync(path.dirname(projectCacheOf(accountHomeOf(sb, 'c'))), { recursive: true });
  fs.writeFileSync(projectCacheOf(accountHomeOf(sb, 'c')), 'project-of-c');
  fs.mkdirSync(path.dirname(projectCacheOf(sharedHomeOf(sb))), { recursive: true });
  fs.writeFileSync(projectCacheOf(sharedHomeOf(sb)), 'project-of-someone-else');
  const envFile = path.join(sb.root, 'env.jsonl');
  const cwdFile = path.join(sb.root, 'cwd.txt');
  const running = runAsync(sb, ['start', '--model', 'gemini-3.1-pro-high', '--', '--continue'],
    { FAKE_AGY_ENV_FILE: envFile, FAKE_AGY_CWD_FILE: cwdFile, FAKE_AGY_SLEEP_MS: '1500', FAKE_AGY_NEW_ACCESS_TOKEN: 'refreshed' });
  const leases = await leasesWhileRunning(sb, 2);
  assert.deepEqual(leases.map((l) => [l.account, l.role, !!l.shared]), [['b', 'run', false], ['c', 'hold', true]],
    'a is out of pro quota and b is busy, so c lends and is held');
  assert.equal(readPool(sb).shared.account, 'c');
  assert.equal(list(sb).accounts.find((x) => x.name === 'c').state, 'shared');
  const r = await running;
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(agyCalls(sb), [['--model', 'gemini-3.1-pro-high', '--continue']], '--model is passed on to agy');
  assert.deepEqual(envCalls(envFile).map((c) => [c.HOME, c.account_email]), [[sharedHomeOf(sb), 'c@example.com']]);
  assert.equal(fs.readFileSync(cwdFile, 'utf8'), sb.repo);
  assert.equal(fs.readFileSync(projectCacheOf(sharedHomeOf(sb)), 'utf8'), 'project-of-c', 'the account\'s Cloud Code project comes along');
  const pool = readPool(sb);
  assert.deepEqual(pool.leases.map((l) => l.id), ['busy'], 'the hold ends with agy');
  assert.equal(pool.shared, null);
  assert.equal(fs.existsSync(sharedToken(sb)), false, 'the shared home keeps no credential between sessions');
  assert.equal(JSON.parse(fs.readFileSync(tokenFileOf(sb, 'c'), 'utf8')).token.access_token, 'refreshed', 'the refreshed token goes back to c');
  assert.equal(emailOfToken(tokenFileOf(sb, 'c')), 'c@example.com');
});

test('a second shared start joins the running session on the same credential', async () => {
  const sb = sandbox('pool-start-shared-join');
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }]);
  const envFile = path.join(sb.root, 'env.jsonl');
  const first = runAsync(sb, ['start'], { FAKE_AGY_ENV_FILE: envFile, FAKE_AGY_SLEEP_MS: '2500' });
  await leasesWhileRunning(sb, 1);
  const second = runAsync(sb, ['start'], { FAKE_AGY_ENV_FILE: envFile, FAKE_AGY_SLEEP_MS: '300' });
  const r2 = await second;
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(fs.existsSync(sharedToken(sb)), 'the credential stays while the first session runs');
  assert.deepEqual(readPool(sb).leases.map((l) => [l.account, !!l.shared]), [['a', true]]);
  const r1 = await first;
  assert.equal(r1.code, 0, r1.stderr);
  assert.deepEqual(envCalls(envFile).map((c) => [c.HOME, c.account_email]),
    [[sharedHomeOf(sb), 'a@example.com'], [sharedHomeOf(sb), 'a@example.com']]);
  assert.equal(readPool(sb).shared, null);
  assert.equal(fs.existsSync(sharedToken(sb)), false);
});

test('a shared start does not join a session whose credential has no quota for its family', async () => {
  const sb = sandbox('pool-start-shared-join-cooling');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }],
    (p) => { p.cooldowns['a|other'] = { retry_at: later }; });
  const first = runAsync(sb, ['start'], { FAKE_AGY_SLEEP_MS: '1500' });
  await leasesWhileRunning(sb, 1);
  assert.equal(readPool(sb).shared.account, 'a');
  const r = run(sb, ['start', '--model', 'claude-sonnet-4-6']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`running shared session \\(agy-crew pid \\d+\\) uses account a, which has no claude-sonnet-4-6 quota until ${later}`));
  assert.deepEqual(readPool(sb).leases.map((l) => l.account), ['a'], 'no second hold');
  assert.equal((await first).code, 0);
  assert.equal(agyCalls(sb).length, 1, 'agy ran only for the first start');
});

test('start <name> joins a running shared session on that account and is refused for another one', async () => {
  const sb = sandbox('pool-start-named-join');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }],
    (p) => { p.cooldowns['a|gemini-3.1-pro'] = { retry_at: later }; });
  const first = runAsync(sb, ['start', 'a'], { FAKE_AGY_SLEEP_MS: '2000' });
  await leasesWhileRunning(sb, 1);
  const other = run(sb, ['start', 'b']);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /running shared session \(agy-crew pid \d+\) uses account a\.\n.*exit every shared agy, then start again to use b/);
  assert.match(run(sb, ['start', 'nobody']).stderr, /unknown account "nobody"/);
  const same = run(sb, ['start', 'a', '--model', 'gemini-3.1-pro-high']);
  assert.equal(same.code, 0, same.stderr);
  assert.match(same.stderr, new RegExp(`note: account a has no gemini-3.1-pro quota until ${later}`), 'a named account is used even when cooling');
  assert.equal((await first).code, 0);
  assert.equal(agyCalls(sb).length, 2);
  assert.equal(readPool(sb).shared, null);
});

test('shared start is refused without launching agy when no account can lend', () => {
  const sb = sandbox('pool-start-shared-refused');
  const later = new Date(Date.now() + 3600_000).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }, { name: 'b', email: 'b@example.com' }, { name: 'off', email: 'off@example.com', disabled: true }],
    (p) => {
      p.cooldowns[`a|gemini`] = { retry_at: later };
      p.leases.push({ id: 'busy', account: 'b', pid: process.pid, role: 'run' });
    });
  const r = run(sb, ['start']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`no pool account is idle with ${FAMILY} quota`));
  assert.match(r.stderr, new RegExp(`a: no ${FAMILY} quota until ${later}`));
  assert.match(r.stderr, /b: busy 1/);
  assert.match(r.stderr, /off: disabled/);
  assert.deepEqual(agyCalls(sb), []);
  assert.equal(readPool(sb).shared, null);
  assert.equal(run(sb, ['start', '--model', 'claude-sonnet-4-6']).code, 0, 'the other quota pool still has a lender');
});

test('a shared session whose process died gives the credential back on the next pool update', async () => {
  const sb = sandbox('pool-start-shared-reap');
  const pid = await deadPid();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => {
    p.shared = { account: 'a', email: 'a@example.com', started_at: new Date().toISOString() };
    p.leases.push({ id: 'h', account: 'a', pid, role: 'hold', shared: true });
  });
  fs.mkdirSync(path.dirname(sharedToken(sb)), { recursive: true });
  fs.writeFileSync(sharedToken(sb), JSON.stringify(tokenJson('a@example.com', { refreshed_by_run: true })));
  assert.equal(list(sb).accounts[0].state, 'ready');
  assert.equal(readPool(sb).shared, null);
  assert.equal(fs.existsSync(sharedToken(sb)), false);
  assert.equal(JSON.parse(fs.readFileSync(tokenFileOf(sb, 'a'), 'utf8')).refreshed_by_run, true);
});

test('a shared credential that no longer belongs to its account is not written back', async () => {
  const sb = sandbox('pool-start-shared-foreign');
  const pid = await deadPid();
  seedPool(sb, [{ name: 'a', email: 'a@example.com' }], (p) => {
    p.shared = { account: 'a', email: 'a@example.com', started_at: new Date().toISOString() };
    p.leases.push({ id: 'h', account: 'a', pid, role: 'hold', shared: true });
  });
  fs.mkdirSync(path.dirname(sharedToken(sb)), { recursive: true });
  fs.writeFileSync(sharedToken(sb), JSON.stringify(tokenJson('stranger@example.com')));
  list(sb);
  assert.equal(emailOfToken(tokenFileOf(sb, 'a')), 'a@example.com');
  assert.equal(fs.existsSync(sharedToken(sb)), false);
});

test('help and version', () => {
  const sb = sandbox('help-version');
  const bare = run(sb, []);
  assert.equal(bare.code, 1);
  for (const arg of ['help', '--help', '-h']) {
    const r = run(sb, [arg]);
    assert.equal(r.code, 0, arg);
    assert.equal(r.stdout, bare.stderr, arg);
  }
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const arg of ['version', '--version', '-v']) {
    const r = run(sb, [arg]);
    assert.equal(r.code, 0, arg);
    assert.equal(r.stdout, `agy-crew ${version}\nagy 1.1.13-fake\n`, arg);
  }
});

test('unified token filename works across login, re-login, import, loans and start', () => {
  const sb = sandbox('pool-unified-token');
  const unifiedOf = (name) => path.join(accountHomeOf(sb, name), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');

  // Start with a legacy account, then enroll a unified-token account alongside it
  seedPool(sb, [{ name: 'leg', email: 'leg@example.com' }]);
  const enrolled = login(sb, 'uni', 'uni@example.com', { FAKE_AGY_TOKEN_NAME: 'antigravity-oauth-token-unified' });
  assert.equal(enrolled.code, 0, enrolled.stderr);
  assert.equal(emailOfToken(unifiedOf('uni')), 'uni@example.com');
  const sessionFlagOf = (name) => path.join(accountHomeOf(sb, name), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session');
  fs.writeFileSync(sessionFlagOf('uni'), '');
  assert.equal(list(sb).accounts.find((a) => a.name === 'uni').state, 'ready');

  // Credential loan: cooling legacy borrower borrows from unified lender, then restores cleanly
  writePool(sb, {
    ...readPool(sb),
    cooldowns: { [`leg|gemini`]: { retry_at: new Date(Date.now() + 3_600_000).toISOString(), reason: 'quota_exhausted' } },
  });
  const borrowed = run(sb, ['accounts', 'hold', 'acquire', 'leg', '--pid', String(process.pid), '--borrow', '--family', FAMILY, '--json']);
  assert.equal(borrowed.code, 0, borrowed.stderr);
  const { hold } = JSON.parse(borrowed.stdout);
  assert.equal(hold.lender, 'uni');
  assert.equal(fs.existsSync(tokenFileOf(sb, 'leg')), false, 'borrower legacy token is moved aside during loan');
  assert.equal(emailOfToken(unifiedOf('leg')), 'uni@example.com', 'lender unified token is lent into borrower home');
  assert.equal(fs.existsSync(sessionFlagOf('leg')), true, 'lender unified-session flag travels with the lent credential');
  const released = run(sb, ['accounts', 'hold', 'release', hold.id]);
  assert.equal(released.code, 0, released.stderr);
  assert.equal(fs.existsSync(unifiedOf('leg')), false, 'lent unified token is removed from borrower home');
  assert.equal(fs.existsSync(sessionFlagOf('leg')), false, 'lent unified-session flag is removed from borrower home');
  assert.equal(emailOfToken(tokenFileOf(sb, 'leg')), 'leg@example.com', 'borrower legacy token is restored');
  assert.equal(emailOfToken(unifiedOf('uni')), 'uni@example.com', 'lender unified token remains intact');
  assert.equal(fs.existsSync(sessionFlagOf('uni')), true, 'lender unified-session flag remains intact');

  // Re-login migrating from legacy to unified (and rollback on mismatch)
  const mismatch = login(sb, 'leg', 'wrong@example.com', { FAKE_AGY_TOKEN_NAME: 'antigravity-oauth-token-unified' });
  assert.equal(mismatch.code, 1);
  assert.equal(fs.existsSync(unifiedOf('leg')), false, 'failed re-login removes newly written unified token');
  assert.equal(emailOfToken(tokenFileOf(sb, 'leg')), 'leg@example.com', 'previous legacy token is restored');
  const migrated = login(sb, 'leg', 'leg@example.com', { FAKE_AGY_TOKEN_NAME: 'antigravity-oauth-token-unified' });
  assert.equal(migrated.code, 0, migrated.stderr);
  assert.equal(emailOfToken(unifiedOf('leg')), 'leg@example.com');

  // Import a unified token directory
  const src = path.join(sb.root, 'uni-import');
  const srcDir = path.join(src, '.gemini', 'antigravity-cli');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'antigravity-oauth-token-unified'), JSON.stringify(tokenJson('imp-uni@example.com')));
  const imp = run(sb, ['accounts', 'import', 'impuni', '--home', src]);
  assert.equal(imp.code, 0, imp.stderr);
  assert.equal(emailOfToken(unifiedOf('impuni')), 'imp-uni@example.com');

  // Shared start with a unified-token account puts it in shared home and cleans up
  const envFile = path.join(sb.root, 'env.ndjson');
  const started = run(sb, ['start', 'uni'], { FAKE_AGY_ENV_FILE: envFile });
  assert.equal(started.code, 0, started.stderr);
  assert.equal(envCalls(envFile)[0].account_email, 'uni@example.com');
  assert.equal(fs.existsSync(path.join(sharedHomeOf(sb), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')), false);
});
