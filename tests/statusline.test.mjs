// `start` routes agy's status line through companion/statusline.mjs: the
// payload goes on to the user's own status line unchanged, and its quota is
// stored as the lent account's snapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agyCalls, sandbox } from './helpers.mjs';
import { envCalls, globalHomeOf, readPool, runAsync, seedPool, writePool } from './pool-helpers.mjs';
import { statusLineLaunch, statusLineTapCommand } from '../companion/accounts.mjs';
import { poolsFromPayload } from '../companion/pool/statusline.mjs';

const TAP = path.join(import.meta.dirname, '..', 'companion', 'statusline.mjs');
const ON = { AGY_CREW_STATUSLINE: '1' };

const payload = (extra = {}) => ({
  version: '1.5.21', email: 'a@x', agent_state: 'idle',
  quota: {
    'gemini-5h': { remaining_fraction: 0.6, reset_time: '2031-01-01T05:00:00Z', reset_in_seconds: 100 },
    'gemini-weekly': { remaining_fraction: 0.8, reset_time: '2031-01-07T00:00:00Z', reset_in_seconds: 100 },
    '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
    '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
  },
  ...extra,
});

/** Run the tap like agy does. `keepOpen` leaves stdin open after the payload. */
function tap(sb, input, env = {}, { keepOpen = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TAP], { cwd: sb.repo, env: { ...process.env, HOME: path.join(sb.root, 'session-home'),
      AGY_CREW_HOME: globalHomeOf(sb), ...env } });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.write(typeof input === 'string' ? input : JSON.stringify(input));
    if (!keepOpen) child.stdin.end();
  });
}

const echoNext = (sb) => {
  const script = path.join(sb.root, 'next.mjs');
  fs.writeFileSync(script, "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const p=JSON.parse(s);process.stdout.write(`next saw ${p.agent_state} ${process.env.AGY_CREW_STATUSLINE_ACCOUNT ?? 'clean'}\\n`);process.exit(7)})");
  return JSON.stringify({ type: 'command', command: `"${process.execPath}" "${script}"`, padding: 1 });
};

test('payload buckets map onto the pool\'s windows; other buckets and unusable ones are left out', () => {
  assert.deepEqual(poolsFromPayload({
    'gemini-5h': { remaining_fraction: 0.5, reset_time: '2031-01-01T05:00:00Z' },
    'gemini-argon-wtu-weekly': { remaining_fraction: 0.1, reset_time: '2031-01-07T00:00:00Z' },
    'gemini-weekly': { remaining_amount: 12, reset_time: '2031-01-07T00:00:00Z' },
    '3p-weekly': { disabled: true },
    '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
  }), { gemini: { short: { remaining: 0.5, reset_at: '2031-01-01T05:00:00.000Z' } }, other: { short: { remaining: 1, reset_at: '1970-01-01T00:00:00.000Z' } } });
  assert.equal(poolsFromPayload(undefined), null, 'no quota while agy signs in');
});

test('the tap passes the payload to the user\'s status line, shows its output and exit code, and stores the quota', async () => {
  const sb = sandbox('tap-chain');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const r = await tap(sb, payload(), { AGY_CREW_STATUSLINE_ACCOUNT: 'a', AGY_CREW_STATUSLINE_NEXT: echoNext(sb) });
  assert.equal(r.stdout, 'next saw idle clean\n', 'the user\'s command sees the payload, without the tap\'s variables');
  assert.equal(r.code, 7);
  const snapshot = readPool(sb).quota.a;
  assert.equal(snapshot.source, 'statusline');
  assert.deepEqual(snapshot.pools.gemini, { short: { remaining: 0.6, reset_at: '2031-01-01T05:00:00.000Z' }, weekly: { remaining: 0.8, reset_at: '2031-01-07T00:00:00.000Z' } });
});

test('with no status line of the user\'s the tap prints nothing, and does not wait for agy to close stdin', async () => {
  const sb = sandbox('tap-alone');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const started = Date.now();
  const r = await tap(sb, payload(), { AGY_CREW_STATUSLINE_ACCOUNT: 'a' }, { keepOpen: true });
  assert.deepEqual([r.code, r.stdout], [0, '']);
  assert.ok(Date.now() - started < 5000);
  assert.equal(readPool(sb).quota.a.source, 'statusline');
});

test('the tap stores nothing for another account\'s email, a borrower, or a payload without quota', async () => {
  const sb = sandbox('tap-guards');
  seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }], (pool) => {
    pool.loans.push({ id: 'l1', borrower: 'b', lender: 'a', pid: process.pid, job_id: null, host_had_token: true, started_at: new Date().toISOString() });
  });
  await tap(sb, payload({ email: 'someone@else' }), { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  await tap(sb, payload({ email: 'b@x' }), { AGY_CREW_STATUSLINE_ACCOUNT: 'b' });
  await tap(sb, payload({ quota: undefined }), { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  assert.deepEqual(readPool(sb).quota, {});
});

test('a status-line reading never undoes a quota failure, never clears a cooldown, and yields to a fresh /usage', async () => {
  const sb = sandbox('tap-precedence');
  const now = Date.now();
  const failure = { remaining: 0, reset_at: new Date(now + 3_600_000).toISOString(), observed_at: new Date(now).toISOString(), source: 'quota_exhausted' };
  seedPool(sb, [{ name: 'a', email: 'a@x' }, { name: 'b', email: 'b@x' }], (pool) => {
    pool.quota.a = { refreshed_at: null, pools: { gemini: { short: failure } }, error: null, error_kind: null };
    pool.cooldowns['a|gemini'] = { retry_at: failure.reset_at, reason: 'quota_exhausted', recorded_at: failure.observed_at, job_id: null, message: '' };
    pool.quota.b = { refreshed_at: new Date(now - 10_000).toISOString(), pools: { gemini: { short: { remaining: 0.3, reset_at: '2031-01-01T05:00:00.000Z' } } }, error: null, error_kind: null };
  });
  await tap(sb, payload(), { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  await tap(sb, payload({ email: 'b@x' }), { AGY_CREW_STATUSLINE_ACCOUNT: 'b' });
  const pool = readPool(sb);
  assert.deepEqual(pool.quota.a.pools.gemini.short, failure);
  assert.equal(pool.quota.a.pools.gemini.weekly.remaining, 0.8);
  assert.ok(pool.cooldowns['a|gemini']);
  assert.equal(pool.quota.b.source, undefined, 'a /usage from seconds ago is kept');
});

test('an unchanged reading is not rewritten within a minute; a changed one is', async () => {
  const sb = sandbox('tap-throttle');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  await tap(sb, payload(), { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  const first = readPool(sb).quota.a.refreshed_at;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await tap(sb, payload(), { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  assert.equal(readPool(sb).quota.a.refreshed_at, first);
  const changed = payload();
  changed.quota['gemini-5h'].remaining_fraction = 0.5;
  await tap(sb, changed, { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  assert.notEqual(readPool(sb).quota.a.refreshed_at, first);
  assert.equal(readPool(sb).quota.a.pools.gemini.short.remaining, 0.5);
});

test('launch: the session\'s status line moves behind the tap through --settings, and no settings file is written', () => {
  const sb = sandbox('tap-launch');
  const home = path.join(sb.root, 'home');
  const settings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const own = { type: 'command', command: 'my-hud --x', stack_with_default: true, padding: 2 };
  fs.writeFileSync(settings, JSON.stringify({ statusLine: own, permissions: { allow: [] } }));
  const before = fs.readFileSync(settings, 'utf8');

  const l = statusLineLaunch(home, ['--continue'], 'a', {});
  assert.equal(l.args[0], '--settings');
  assert.deepEqual(l.args.slice(2), ['--continue']);
  const overlay = JSON.parse(l.args[1]);
  assert.deepEqual(Object.keys(overlay), ['statusLine'], 'only the status line is overlaid');
  assert.match(overlay.statusLine.command, /statusline\.mjs/);
  assert.deepEqual([overlay.statusLine.stack_with_default, overlay.statusLine.padding], [true, 2], 'the user\'s other statusLine keys are kept');
  assert.deepEqual(JSON.parse(l.env.AGY_CREW_STATUSLINE_NEXT), own);
  assert.equal(l.env.AGY_CREW_STATUSLINE_ACCOUNT, 'a');
  assert.equal(fs.readFileSync(settings, 'utf8'), before);

  // The user's own --settings wins over the file and is merged, not replaced.
  const theirs = statusLineLaunch(home, ['--model', 'm', '--settings', JSON.stringify({ statusLine: { type: 'command', command: 'other' }, theme: 'x' })], 'a', {});
  assert.deepEqual(theirs.args.slice(2), ['--model', 'm']);
  assert.equal(JSON.parse(theirs.args[1]).theme, 'x');
  assert.equal(JSON.parse(theirs.env.AGY_CREW_STATUSLINE_NEXT).command, 'other');

  // None configured: agy's own line stays, stacked under a tap that prints nothing.
  fs.writeFileSync(settings, '{}');
  const none = statusLineLaunch(home, [], 'a', {});
  assert.equal(JSON.parse(none.args[1]).statusLine.stack_with_default, true);
  assert.equal(none.env.AGY_CREW_STATUSLINE_NEXT, undefined);

  // Left alone: a status line that is not a command, an unreadable --settings, or turned off.
  fs.writeFileSync(settings, JSON.stringify({ statusLine: { type: 'static', text: 'hi' } }));
  assert.deepEqual(statusLineLaunch(home, [], 'a', {}), { args: [], env: {} });
  assert.deepEqual(statusLineLaunch(home, ['--settings', path.join(sb.root, 'missing.json')], 'a', {}).env, {});
  assert.deepEqual(statusLineLaunch(home, ['x'], 'a', { AGY_CREW_STATUSLINE: '0' }), { args: ['x'], env: {} });
});

test('start runs agy with the tap, tells it the lent account, and pins the pool for the shared HOME', async () => {
  const sb = sandbox('tap-start');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const envFile = path.join(sb.root, 'env.jsonl');
  const r = await runAsync(sb, ['start', 'a', '--', '--continue'], { ...ON, FAKE_AGY_ENV_FILE: envFile });
  assert.equal(r.code, 0, r.stderr);
  const [argv] = agyCalls(sb);
  assert.equal(argv[0], '--settings');
  assert.match(JSON.parse(argv[1]).statusLine.command, /statusline\.mjs/);
  assert.deepEqual(argv.slice(2), ['--continue']);
  const [call] = envCalls(envFile);
  assert.deepEqual(call.statusline, { AGY_CREW_STATUSLINE_ACCOUNT: 'a' });
  assert.equal(call.HOME, path.join(globalHomeOf(sb), 'shared', 'home'));
  assert.equal(call.AGY_CREW_HOME, globalHomeOf(sb), 'the session, its status line and any agy-crew inside it find this pool');
  writePool(sb, readPool(sb)); // the pool is still readable after the session
});

test('Windows tap command never contains double quotes, even when Node or the tap path has spaces', async () => {
  const tapPath = 'C:\\Users\\alice\\.agents\\skills\\agy-crew\\companion\\statusline.mjs';
  const spacedTap = 'C:\\Users\\John Doe\\.agents\\skills\\agy-crew\\companion\\statusline.mjs';
  const spacedUrl = 'file:///C:/Users/John%20Doe/.agents/skills/agy-crew/companion/statusline.mjs';

  // Node in "D:\Program Files\nodejs\node.exe", already on Path (case-insensitive, trailing slash):
  const onPath = statusLineTapCommand({
    platform: 'win32',
    execPath: 'D:\\Program Files\\nodejs\\node.exe',
    tapPath,
    env: { Path: 'C:\\Windows\\System32;d:\\program files\\nodejs\\' },
  });
  assert.equal(onPath.command, `node.exe ${tapPath}`);
  assert.doesNotMatch(onPath.command, /"/);
  assert.deepEqual(onPath.env, {});

  // Node in "D:\Program Files\nodejs\node.exe", NOT on Path: prepends preserving Path casing.
  const offPath = statusLineTapCommand({
    platform: 'win32',
    execPath: 'D:\\Program Files\\nodejs\\node.exe',
    tapPath,
    env: { Path: 'C:\\Windows\\System32' },
  });
  assert.equal(offPath.command, `node.exe ${tapPath}`);
  assert.deepEqual(offPath.env, { Path: 'D:\\Program Files\\nodejs;C:\\Windows\\System32' });

  // Both Node and tap path have spaces: loads tap via AGY_CREW_STATUSLINE_TAP without quotes.
  const bothSpaced = statusLineTapCommand({
    platform: 'win32',
    execPath: 'D:\\Program Files\\nodejs\\node.exe',
    tapPath: spacedTap,
    tapUrl: spacedUrl,
    env: { Path: 'D:\\Program Files\\nodejs' },
  });
  assert.equal(bothSpaced.command, 'node.exe -e import(process.env.AGY_CREW_STATUSLINE_TAP)');
  assert.doesNotMatch(bothSpaced.command, /"/);
  assert.deepEqual(bothSpaced.env, { AGY_CREW_STATUSLINE_TAP: spacedUrl });

  // Bare-safe Node and tap path: used directly without touching PATH.
  const bare = statusLineTapCommand({
    platform: 'win32',
    execPath: 'C:\\nodejs\\node.exe',
    tapPath,
    env: {},
  });
  assert.equal(bare.command, `C:\\nodejs\\node.exe ${tapPath}`);
  assert.deepEqual(bare.env, {});

  // End-to-end check that the -e import(process.env.AGY_CREW_STATUSLINE_TAP) form runs the tap
  // cleanly, forwards exit code, records quota, and hides AGY_CREW_STATUSLINE_TAP from the next hook.
  const sb = sandbox('tap-env-import');
  seedPool(sb, [{ name: 'a', email: 'a@x' }]);
  const nextScript = path.join(sb.root, 'check-env.mjs');
  fs.writeFileSync(nextScript, "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{process.stdout.write(String(process.env.AGY_CREW_STATUSLINE_TAP ?? 'clean'));process.exit(5)})");
  const r = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'import(process.env.AGY_CREW_STATUSLINE_TAP)'], {
      cwd: sb.repo,
      env: {
        ...process.env,
        HOME: path.join(sb.root, 'session-home'),
        AGY_CREW_HOME: globalHomeOf(sb),
        AGY_CREW_STATUSLINE_ACCOUNT: 'a',
        AGY_CREW_STATUSLINE_TAP: new URL('../companion/statusline.mjs', import.meta.url).href,
        AGY_CREW_STATUSLINE_NEXT: JSON.stringify({ type: 'command', command: `"${process.execPath}" "${nextScript}"` }),
      },
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(payload()));
  });
  assert.deepEqual(r, { code: 5, stdout: 'clean' });
  assert.equal(readPool(sb).quota.a.source, 'statusline');
});
