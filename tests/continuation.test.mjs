import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { sandbox, run, jobIdOf, agyCalls, waitForCalls, COMPANION, FAKE_AGY } from './helpers.mjs';

const stateFile = sb => path.join(sb.repo, '.agy-crew/state.json');
const state = sb => JSON.parse(fs.readFileSync(stateFile(sb), 'utf8'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await pause(20);
  assert.ok(predicate(), 'test checkpoint not reached');
}
function refused(result, active) {
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(`job ${active} is still running (status: running)`), result.stderr);
  assert.match(result.stderr, /not accepted or queued/, result.stderr);
  assert.ok(result.stderr.includes(`wait ${active}`), result.stderr);
  assert.ok(result.stderr.includes(`cancel ${active}`), result.stderr);
  assert.equal(result.stdout, '');
}

test('initializing jobs reject follow-ups before a conversation or PID is available', () => {
  const sb = sandbox('continue-initializing');
  fs.mkdirSync(path.dirname(stateFile(sb)));
  const original = { jobs: [{ id: 'starting', mode: 'staffer', status: 'running', pid: null, conversation_id: null }] };
  fs.writeFileSync(stateFile(sb), JSON.stringify(original));
  refused(run(sb, ['continue', '--job', 'starting', '--prompt', 'next']), 'starting');
  assert.deepEqual(state(sb), original);
  assert.equal(agyCalls(sb).length, 0);
});

test('all follow-up entrypoints reject an active successor while other conversations remain usable', async t => {
  const sb = sandbox('continue-successor');
  const release = path.join(sb.root, 'release');
  t.after(() => { for (const j of state(sb).jobs) run(sb, ['cancel', j.id]); });
  const first = jobIdOf(run(sb, ['research', '--prompt', 'first']).stdout);
  assert.equal(run(sb, ['wait', first]).code, 0);
  const conversation = state(sb).jobs.find(j => j.id === first).conversation_id;
  const active = jobIdOf(run(sb, ['continue', '--job', first, '--prompt', 'active'], { FAKE_AGY_RELEASE_FILE: release }).stdout);
  await waitForCalls(sb, 2);
  const requests = [
    ['continue', '--job', first], ['continue', '--job', active],
    ['continue', '--conversation', conversation], ['continue'], ['research', '--continue'],
    ...['staffer', 'research', 'review', 'implement', 'ask'].map(mode => [mode, '--conversation', conversation]),
  ];
  const filesBefore = fs.readdirSync(path.join(sb.repo, '.agy-crew/jobs')).sort();
  for (const request of requests) refused(run(sb, [...request, '--prompt', 'must not run']), active);
  assert.equal(agyCalls(sb).length, 2);
  assert.equal(state(sb).jobs.length, 2);
  assert.deepEqual(fs.readdirSync(path.join(sb.repo, '.agy-crew/jobs')).sort(), filesBefore);
  assert.equal(state(sb).jobs.find(j => j.id === active).cancel_requested_at, undefined);
  const unrelated = jobIdOf(run(sb, ['staffer', '--prompt', 'independent'], { FAKE_AGY_CONVERSATION_ID: 'independent' }).stdout);
  assert.equal(run(sb, ['wait', unrelated]).code, 0);
  fs.writeFileSync(release, 'finish');
  assert.equal(run(sb, ['wait', active]).code, 0);
  const next = jobIdOf(run(sb, ['continue', '--job', first, '--prompt', 'now allowed']).stdout);
  assert.equal(run(sb, ['wait', next]).code, 0);
  assert.equal(state(sb).jobs.find(j => j.id === next).conversation_id, conversation);
});

const rmdirIfFree = (dir) => {
  try { fs.rmdirSync(dir); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
};

test('simultaneous follow-ups recheck occupancy inside registration and leave no rejected spec', async t => {
  const sb = sandbox('continue-registration-race');
  const release = path.join(sb.root, 'release');
  const dir = path.join(sb.repo, '.agy-crew');
  const lock = path.join(dir, 'state.json.lock');
  const owner = `owner-${process.pid}-${randomUUID()}`;
  let pending = [];
  t.after(async () => {
    if (fs.existsSync(path.join(lock, owner))) { fs.unlinkSync(path.join(lock, owner)); rmdirIfFree(lock); }
    await Promise.allSettled(pending);
    fs.writeFileSync(release, 'finish');
    for (const j of state(sb).jobs) run(sb, ['cancel', j.id]);
  });
  const first = jobIdOf(run(sb, ['staffer', '--prompt', 'seed']).stdout);
  assert.equal(run(sb, ['wait', first]).code, 0);
  await until(() => state(sb).jobs[0].status === 'done' && !fs.existsSync(lock));
  const conversation = state(sb).jobs[0].conversation_id;
  fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, owner), '');
  const invoke = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COMPANION, 'continue', '--conversation', conversation, '--prompt', 'contender'], {
      cwd: sb.repo, env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, AGY_BIN: FAKE_AGY,
        FAKE_AGY_ARGV_FILE: sb.argvFile, FAKE_AGY_RELEASE_FILE: release },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
  pending = [invoke(), invoke()];
  // Both callers have passed the first guard and are waiting for this lock.
  await until(() => fs.readdirSync(dir).filter(n => n.startsWith('state.json.lock.owner-')).length === 2);
  // Once the marker is gone a waiting contender may rename its own lock into
  // place before this rmdir; that is a normal acquisition, not a failure.
  fs.unlinkSync(path.join(lock, owner)); rmdirIfFree(lock);
  const results = await Promise.all(pending);
  assert.deepEqual(results.map(r => r.code).sort(), [0, 1]);
  const active = jobIdOf(results.find(r => r.code === 0).stdout);
  refused(results.find(r => r.code === 1), active);
  assert.equal(state(sb).jobs.length, 2);
  assert.equal(fs.readdirSync(path.join(dir, 'jobs')).filter(n => n.endsWith('.spec.json')).length, 2);
  await waitForCalls(sb, 2);
  assert.equal(agyCalls(sb).length, 2);
  fs.writeFileSync(release, 'finish');
  assert.equal(run(sb, ['wait', active]).code, 0);
});

test('synchronous ask records a job ID, supports continue --job, and does not hijack default wait/result', () => {
  const sb = sandbox('ask-job-record');
  const bg = jobIdOf(run(sb, ['research', '--prompt', 'background research'], { FAKE_AGY_CONVERSATION_ID: 'conv-bg' }).stdout);
  assert.equal(run(sb, ['wait', bg]).code, 0);

  const ask1 = run(sb, ['ask', '--model', 'gemini-4-hydrogen-medium', '--prompt', 'first question'], {
    FAKE_AGY_CONVERSATION_ID: 'conv-ask',
    FAKE_AGY_RESPONSE: 'first answer',
  });
  assert.equal(ask1.code, 0, ask1.stderr);
  assert.equal(ask1.stdout, 'first answer\n');
  const askJob1 = jobIdOf(ask1.stderr);
  assert.match(askJob1, /^ask-/);
  assert.match(ask1.stderr, new RegExp(`conversation: conv-ask \\(follow up with continue --job ${askJob1}\\)`));

  // Bare wait/result still default to the latest background job, while explicit askJob1 works.
  assert.match(run(sb, ['wait']).stdout, new RegExp(`# Job ${bg} \\(research, done\\)|fake answer`));
  assert.match(run(sb, ['result']).stdout, new RegExp(`# Job ${bg} \\(research, done\\)`));
  assert.match(run(sb, ['result', askJob1]).stdout, new RegExp(`# Job ${askJob1} \\(ask, done\\)[\\s\\S]*first answer`));
  // observe and inspect tolerate null events_file/progress_file on ask jobs.
  const obs = run(sb, ['observe', askJob1]);
  assert.equal(obs.code, 0, obs.stderr);
  assert.equal(JSON.parse(obs.stdout).job_id, askJob1);
  const insp = run(sb, ['inspect', askJob1, '--no-follow']);
  assert.equal(insp.code, 0, insp.stderr);

  const ask2 = run(sb, ['continue', '--job', askJob1, '--prompt', 'follow-up question'], {
    FAKE_AGY_CONVERSATION_ID: 'conv-ask',
    FAKE_AGY_RESPONSE: 'second answer',
  });
  assert.equal(ask2.code, 0, ask2.stderr);
  assert.equal(ask2.stdout, 'second answer\n');
  const askJob2 = jobIdOf(ask2.stderr);
  assert.notEqual(askJob2, askJob1);
  const record2 = state(sb).jobs.find(j => j.id === askJob2);
  assert.equal(record2.mode, 'ask');
  assert.equal(record2.parent_job_id, askJob1);
  assert.equal(record2.model, 'gemini-4-hydrogen-medium');
  assert.equal(record2.profile, 'restricted');
  assert.equal(record2.conversation_id, 'conv-ask');
  assert.equal(record2.events_file, null);
  assert.equal(record2.progress_file, null);
});

test('legacy continuation selectors still work but emit a one-line deprecation warning naming continue --job', () => {
  const sb = sandbox('legacy-continuation-warnings');
  const ask = run(sb, ['ask', '--prompt', 'seed'], { FAKE_AGY_CONVERSATION_ID: 'conv-seed' });
  assert.equal(ask.code, 0, ask.stderr);
  let latestJob = jobIdOf(ask.stderr);

  const cases = [
    ['continue', '--conversation', 'conv-seed', '--prompt', 'via continue --conversation'],
    ['continue', '--prompt', 'via bare continue'],
    ['ask', '--continue', '--prompt', 'via mode --continue'],
    ['ask', '--conversation', 'conv-seed', '--prompt', 'via mode --conversation'],
  ];
  for (const args of cases) {
    const res = run(sb, args, { FAKE_AGY_CONVERSATION_ID: 'conv-seed' });
    assert.equal(res.code, 0, `${args.join(' ')}: ${res.stderr}`);
    const warnings = res.stderr.split('\n').filter(l => l.includes('is deprecated and will be removed in a later release'));
    assert.equal(warnings.length, 1, `expected exactly one deprecation warning for ${args.join(' ')}, got:\n${res.stderr}`);
    assert.match(warnings[0], new RegExp(`continue --job ${latestJob} --prompt`));
    latestJob = jobIdOf(res.stderr);
  }

  // Passing a conversation ID to --job gives a migration hint without launching agy.
  const callsBefore = agyCalls(sb).length;
  const wrongId = run(sb, ['continue', '--job', 'conv-seed', '--prompt', 'wrong id']);
  assert.equal(wrongId.code, 1);
  assert.match(wrongId.stderr, new RegExp(`conv-seed is the conversation ID for job ${latestJob}; run \`continue --job ${latestJob} --prompt`));
  assert.equal(agyCalls(sb).length, callsBefore);
});
