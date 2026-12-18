#!/usr/bin/env node
/**
 * Fake `agy` CLI used by the companion regression tests.
 *
 * Never touches the network. Two behaviours:
 *   --version  → print a version string and exit 0 (what `setup` probes)
 *   otherwise  → append the full argv (JSON array, one line) to
 *                $FAKE_AGY_ARGV_FILE and print a single-line JSON payload
 *                shaped like a real `agy --output-format json` result.
 *
 * Env knobs (all optional):
 *   FAKE_AGY_ARGV_FILE       where to record argv (JSONL)
 *   FAKE_AGY_RESPONSE        response text            (default "fake answer")
 *   FAKE_AGY_STATUS          status field             (default "SUCCESS")
 *   FAKE_AGY_CONVERSATION_ID conversation id          (default "conv-1")
 *   FAKE_AGY_SLEEP_MS        stall before answering   (default 0)
 *   FAKE_AGY_EXIT            process exit code        (default 0)
 *   FAKE_AGY_TOUCH_FILE      create this file mid-"run" (default: touch nothing)
 *                            — simulates agy dirtying the working tree, which
 *                            the review/research delta report must catch
 *   FAKE_AGY_STDERR          text written to stderr alongside the payload
 *                            (or before dying under FAKE_AGY_NO_JSON)
 *   FAKE_AGY_ERROR           payload `error` field (default: absent)
 *   FAKE_AGY_DENIED          JSON for payload `denied_actions` (default: absent)
 *   FAKE_AGY_NO_JSON         die before printing any payload (default exit 1),
 *                            with FAKE_AGY_STDERR on stderr — simulates agy
 *                            being killed by a harness sandbox pre-JSON
 *   FAKE_AGY_ENV_FILE        append JSON {HOME, USERPROFILE, SSH_CONNECTION,
 *                            account_email, AGY_CREW_HOME,
 *                            statusline: AGY_CREW_STATUSLINE_*} per invocation (email from the
 *                            token under $HOME) — pool isolation checks
 *   FAKE_AGY_LOGIN_EMAIL     login simulation (argv has --log-file, no -p):
 *                            write the file-token marker to the log and a token
 *                            for this email under $HOME; FAKE_AGY_LOGIN_FAIL=1
 *                            writes nothing and exits 1
 *   FAKE_AGY_QUOTA_RESETS_IN the "Resets in" of that failure (default 2h3m)
 *   FAKE_AGY_QUOTA_EMAILS    comma list: runs whose $HOME token email is listed
 *                            answer ERROR / empty / RESOURCE_EXHAUSTED
 *                            (FAKE_AGY_QUOTA_AFTER_CONVERSATION=0 omits the
 *                            conversation id, to exercise failover)
 *   FAKE_AGY_UNAVAILABLE_EMAILS  comma list: runs whose $HOME token email is
 *                            listed answer ERROR / empty / UNAVAILABLE 503
 *                            (no capacity); FAKE_AGY_QUOTA_AFTER_CONVERSATION=0
 *                            omits the conversation id, and
 *                            FAKE_AGY_UNAVAILABLE_WRITE=<name> first creates
 *                            that file in the cwd, as if agy had edited
 *   FAKE_AGY_MODELS_BY_EMAIL  `models` output per $HOME token email (JSON object)
 *   FAKE_AGY_NO_MODEL_EMAILS  comma list: runs whose $HOME token email is listed
 *                            answer like agy 1.5.21 when the plan lacks the model
 *                            (ERROR, empty conversation id, finished_reason error,
 *                            exit 1, "Available models" on stderr)
 *   FAKE_AGY_USAGE           `-p /usage` answer: a JSON array of usage groups, or
 *                            {"by_email": {"<email>": [...groups]}} to answer per
 *                            account (default: one gemini group at 75%/50%);
 *                            FAKE_AGY_USAGE_AUTH_FAIL=1 answers like a signed-out
 *                            agy (or a comma list of token emails that do),
 *                            FAKE_AGY_USAGE_HANG=1 never answers (or a comma list
 *                            of token emails that never do),
 *                            FAKE_AGY_USAGE_KEYRING=1 skips the file-token
 *                            marker in the --log-file (also a comma list of emails)
 *   FAKE_AGY_REFRESH_TOKEN   mark the $HOME token as rewritten by this run
 *   FAKE_AGY_NEW_ACCESS_TOKEN  store this access_token in the $HOME token
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
if (process.env.FAKE_AGY_CWD_FILE) fs.writeFileSync(process.env.FAKE_AGY_CWD_FILE, process.cwd());

const argvFile = process.env.FAKE_AGY_ARGV_FILE;
if (argv.includes('--version')) {
  if (argvFile && process.env.FAKE_AGY_RECORD_VERSION) {
    try { fs.appendFileSync(argvFile, JSON.stringify(argv) + '\n'); } catch {}
  }
  process.stdout.write((process.env.FAKE_AGY_VERSION ?? '1.1.13-fake') + '\n');
  process.exit(0);
}

// Pool helpers: the account a run belongs to is whatever token lives in $HOME.
const homeDir = process.env.HOME || process.env.USERPROFILE || '';
const tokenDir = path.join(homeDir, '.gemini', 'antigravity-cli');
const tokenFile = path.join(tokenDir, process.env.FAKE_AGY_TOKEN_NAME || 'antigravity-oauth-token');
function tokenEmail() {
  for (const name of ['antigravity-oauth-token-unified', 'antigravity-oauth-token']) {
    try {
      const json = JSON.parse(fs.readFileSync(path.join(tokenDir, name), 'utf8'));
      const jwt = json.token?.id_token || json.id_token;
      if (jwt) return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).email || null;
      if (json.id_token_email) return json.id_token_email;
    } catch {}
  }
  return null;
}
if (process.env.FAKE_AGY_ENV_FILE && !argv.includes('--version')) {
  try {
    fs.appendFileSync(process.env.FAKE_AGY_ENV_FILE, JSON.stringify({
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SSH_CONNECTION: process.env.SSH_CONNECTION,
      account_email: tokenEmail(), AGY_CREW_HOME: process.env.AGY_CREW_HOME,
      statusline: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('AGY_CREW_STATUSLINE_'))),
    }) + '\n');
  } catch { /* recording is best-effort */ }
}

const logIndex = argv.indexOf('--log-file');
if (logIndex >= 0 && !argv.includes('-p')) {
  if (process.env.FAKE_AGY_LOGIN_FAIL === '1') process.exit(1);
  const email = process.env.FAKE_AGY_LOGIN_EMAIL || 'login@example.com';
  fs.writeFileSync(argv[logIndex + 1], 'Using file-based token storage\n');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, JSON.stringify({ token: {
    access_token: 'fake-access', expiry: new Date(Date.now() + 3600_000).toISOString(),
    id_token: `${b64({ alg: 'none' })}.${b64({ email })}.`,
  } }));
  process.exit(0);
}

if (argvFile) {
  try {
    fs.appendFileSync(argvFile, JSON.stringify(argv) + '\n');
  } catch {
    /* recording is best-effort */
  }
}

if (argv[0] === 'models' || argv.includes('models')) {
  if (process.env.FAKE_AGY_MODELS_ERROR) {
    process.stderr.write(process.env.FAKE_AGY_MODELS_ERROR + '\n');
    process.exit(Number(process.env.FAKE_AGY_MODELS_EXIT || 1));
  }
  const byEmail = process.env.FAKE_AGY_MODELS_BY_EMAIL ? JSON.parse(process.env.FAKE_AGY_MODELS_BY_EMAIL)[tokenEmail()] : undefined;
  const defaultModels =
    byEmail ?? process.env.FAKE_AGY_MODELS_OUTPUT ??
    [
      '\r⠋ Fetching available models...\r\x1b[K',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      'gemini-4-carbon-high\tGemini 4 Carbon (High)',
      'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
      'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
      'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
      'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    ].join('\n');
  process.stdout.write(defaultModels + '\n');
  process.exit(0);
}

// Side effect knob: write a file while the "model" is working, i.e. strictly
// between the companion's before/after `git status --porcelain` snapshots.
const touch = process.env.FAKE_AGY_TOUCH_FILE;
if (touch) {
  const target = path.resolve(touch);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'written by fake agy\n');
}

const streaming = argv[argv.indexOf('--output-format') + 1] === 'stream-json';
if (streaming && !process.env.FAKE_AGY_NO_JSON) {
  process.stdout.write(JSON.stringify({ event: 'init', init: { conversation_id: process.env.FAKE_AGY_CONVERSATION_ID ?? 'conv-1' } }) + '\n');
  if (process.env.FAKE_AGY_EVENTS) {
    for (const event of JSON.parse(process.env.FAKE_AGY_EVENTS)) process.stdout.write(JSON.stringify(event) + '\n');
  }
}

const pIndex = argv.indexOf('-p');
if (pIndex >= 0 && argv[pIndex + 1] === '/usage') {
  const reply = (payload, code = 0) => { process.stdout.write(JSON.stringify(payload) + '\n'); process.exit(code); };
  const listed = (name) => { const v = process.env[name]; return v === '1' || (v ? v.split(',').includes(tokenEmail()) : false); };
  if (listed('FAKE_AGY_USAGE_HANG')) {
    if (process.env.FAKE_AGY_IGNORE_TERM) process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (listed('FAKE_AGY_USAGE_AUTH_FAIL')) {
    process.stderr.write('Authentication required. Please visit the URL to log in:\n');
    reply({ conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out', duration_seconds: 0, num_turns: 0 }, 1);
  }
  if (logIndex >= 0 && !listed('FAKE_AGY_USAGE_KEYRING')) fs.writeFileSync(argv[logIndex + 1], 'Using file-based token storage\n');
  const bucket = (id, window, remaining_fraction, reset_time) => ({ id, name: id, window, remaining_fraction, reset_time });
  let groups = [{ name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen', buckets: [
    bucket('gemini-weekly', 'weekly', 0.5, '2031-01-07T00:00:00Z'), bucket('gemini-5h', '5h', 0.25, '2031-01-01T05:00:00Z')] }];
  if (process.env.FAKE_AGY_USAGE) {
    const given = JSON.parse(process.env.FAKE_AGY_USAGE);
    groups = Array.isArray(given) ? given : given.by_email[tokenEmail()] || groups;
  }
  reply({ conversation_id: '', status: 'SUCCESS', response: '', duration_seconds: 0, num_turns: 0, command: { name: 'usage', data: { description: 'fake', groups } } });
}

if (process.env.FAKE_AGY_CHILD_PID_FILE) {
  const descendantCode = "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 30000); setInterval(() => {}, 1000)";
  if (process.env.FAKE_AGY_ORPHAN_RELEASE_FILE) {
    const intermediary = `const fs = require('fs'); const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}], { detached: true, stdio: 'ignore' }); child.unref(); fs.writeFileSync(process.env.FAKE_AGY_CHILD_PID_FILE, String(child.pid)); setInterval(() => { if (fs.existsSync(process.env.FAKE_AGY_ORPHAN_RELEASE_FILE)) process.exit(0); }, 25);`;
    spawn(process.execPath, ['-e', intermediary], { stdio: 'ignore' });
  } else {
    const child = spawn(process.execPath, ['-e', descendantCode], { detached: !process.env.FAKE_AGY_INHERIT_STDIO, stdio: process.env.FAKE_AGY_INHERIT_STDIO ? ['ignore', 1, 2] : 'ignore' });
    fs.writeFileSync(process.env.FAKE_AGY_CHILD_PID_FILE, String(child.pid));
  }
}
if (process.env.FAKE_AGY_IGNORE_TERM) process.on('SIGTERM', () => {});

const sleepMs = Number(process.env.FAKE_AGY_SLEEP_MS || 0);
if (sleepMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, sleepMs));
}
if (process.env.FAKE_AGY_RELEASE_FILE) {
  while (!fs.existsSync(process.env.FAKE_AGY_RELEASE_FILE)) await new Promise(resolve => setTimeout(resolve, 25));
}

// Crash knob: emulate agy dying before it can print JSON (e.g. blocked by a
// harness sandbox). Writes FAKE_AGY_STDERR to stderr, prints no payload.
if (process.env.FAKE_AGY_NO_JSON) {
  if (process.env.FAKE_AGY_STDOUT) process.stdout.write(process.env.FAKE_AGY_STDOUT + '\n');
  if (process.env.FAKE_AGY_STDERR) process.stderr.write(process.env.FAKE_AGY_STDERR + '\n');
  process.exit(Number(process.env.FAKE_AGY_EXIT || 1));
}

const quotaEmails = (process.env.FAKE_AGY_QUOTA_EMAILS || '').split(',').filter(Boolean);
const quotaHit = quotaEmails.length > 0 && quotaEmails.includes(tokenEmail());
const unavailableEmails = (process.env.FAKE_AGY_UNAVAILABLE_EMAILS || '').split(',').filter(Boolean);
const unavailableHit = !quotaHit && unavailableEmails.length > 0 && unavailableEmails.includes(tokenEmail());
const withConversation = process.env.FAKE_AGY_QUOTA_AFTER_CONVERSATION !== '0';
const noModelEmails = (process.env.FAKE_AGY_NO_MODEL_EMAILS || '').split(',').filter(Boolean);
const noModelHit = noModelEmails.includes(tokenEmail());
// Token refresh simulation: a real agy rewrites its token file while it runs.
if (!quotaHit && !unavailableHit && fs.existsSync(tokenFile) && (process.env.FAKE_AGY_REFRESH_TOKEN || process.env.FAKE_AGY_NEW_ACCESS_TOKEN)) {
  const json = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  if (process.env.FAKE_AGY_REFRESH_TOKEN) json.refreshed_by_run = true;
  if (process.env.FAKE_AGY_NEW_ACCESS_TOKEN) json.token.access_token = process.env.FAKE_AGY_NEW_ACCESS_TOKEN;
  fs.writeFileSync(tokenFile, JSON.stringify(json));
}
const payload = {
  status: process.env.FAKE_AGY_STATUS || 'SUCCESS',
  response: process.env.FAKE_AGY_RESPONSE ?? 'fake answer',
  conversation_id: process.env.FAKE_AGY_CONVERSATION_ID ?? 'conv-1',
  duration_seconds: 1,
  num_turns: 1,
  usage: { input_tokens: 1, output_tokens: 1 },
};
if (process.env.FAKE_AGY_ERROR) payload.error = process.env.FAKE_AGY_ERROR;
if (quotaHit) {
  payload.status = 'ERROR';
  payload.response = '';
  payload.error = `RESOURCE_EXHAUSTED: Individual quota reached. Resets in ${process.env.FAKE_AGY_QUOTA_RESETS_IN || '2h3m'}.`;
  if (!withConversation) delete payload.conversation_id;
}
if (unavailableHit) {
  if (process.env.FAKE_AGY_UNAVAILABLE_WRITE) fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_AGY_UNAVAILABLE_WRITE), 'partial edit\n');
  payload.status = 'ERROR';
  payload.response = '';
  payload.error = 'Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen-low on the server)';
  if (!withConversation) delete payload.conversation_id;
}
if (noModelHit) {
  const model = argv[argv.indexOf('--model') + 1];
  Object.assign(payload, { status: 'ERROR', response: '', conversation_id: '', finished_reason: 'error', num_turns: 0,
    error: `invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Hydrogen (High)\n  Gemini 4 Hydrogen (Low)` });
  process.stderr.write(`error: ${payload.error}\n`);
}
if (process.env.FAKE_AGY_DENIED) payload.denied_actions = JSON.parse(process.env.FAKE_AGY_DENIED);
if (process.env.FAKE_AGY_FINISHED_REASON !== undefined) payload.finished_reason = JSON.parse(process.env.FAKE_AGY_FINISHED_REASON);

if (process.env.FAKE_AGY_STDERR) process.stderr.write(process.env.FAKE_AGY_STDERR + '\n');
await new Promise((resolve) => process.stdout.write(JSON.stringify(streaming ? { event: 'result', result: payload } : payload) + '\n', resolve));
if (process.env.FAKE_AGY_RESULT_FILE) fs.writeFileSync(process.env.FAKE_AGY_RESULT_FILE, 'result sent');
if (process.env.FAKE_AGY_AFTER_RESULT_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_AGY_AFTER_RESULT_MS)));
process.exit(Number(process.env.FAKE_AGY_EXIT || (noModelHit ? 1 : 0)));
