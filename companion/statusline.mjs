#!/usr/bin/env node
// The status line `start` gives agy (through `agy --settings`, never written
// to a settings file). Each redraw: pass the payload on to the user's own
// status line command, unchanged, and let its output be the status line;
// meanwhile store the quota in the payload as the lent account's snapshot.
//   AGY_CREW_STATUSLINE_ACCOUNT  the pool account whose credential agy uses
//   AGY_CREW_STATUSLINE_POOL     the pool directory: agy runs this with the
//                                session HOME, which may not be the user's
//   AGY_CREW_STATUSLINE_NEXT     the user's statusLine setting, as JSON; unset
//                                when there is none (agy's own line is stacked
//                                instead and this prints nothing)
// Kept light: agy redraws often and kills a status line that takes too long.
import { spawn } from 'node:child_process';

/** agy may keep stdin open after the payload (antigravity-cli#698): stop at
 *  the first complete JSON document, at end of input, or after a quiet second. */
const STDIN_IDLE_MS = 1000;

function readPayload() {
  return new Promise((resolve) => {
    const chunks = [];
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.destroy(); // an input agy holds open would keep this process alive
      resolve(Buffer.concat(chunks));
    };
    const arm = () => { clearTimeout(timer); timer = setTimeout(finish, STDIN_IDLE_MS); };
    process.stdin.on('data', (chunk) => {
      chunks.push(chunk);
      try { JSON.parse(Buffer.concat(chunks).toString('utf8')); finish(); } catch { arm(); }
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    arm();
  });
}

function nextCommand() {
  try {
    const next = JSON.parse(process.env.AGY_CREW_STATUSLINE_NEXT || 'null');
    return typeof next?.command === 'string' && next.command.trim() ? next.command : null;
  } catch {
    return null;
  }
}

/** Run the user's status line with the same payload, its output going straight
 *  to agy. Resolves to its exit code. */
function runNext(command, raw) {
  const env = { ...process.env };
  delete env.AGY_CREW_STATUSLINE_NEXT;
  delete env.AGY_CREW_STATUSLINE_ACCOUNT;
  delete env.AGY_CREW_STATUSLINE_POOL;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, { shell: true, stdio: ['pipe', 'inherit', 'inherit'], env, windowsHide: true });
    } catch {
      resolve(1);
      return;
    }
    child.on('error', () => resolve(127));
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.stdin.on('error', () => {}); // a status line that never reads its input
    child.stdin.end(raw);
  });
}

const raw = await readPayload();
const command = nextCommand();
const running = command ? runNext(command, raw) : Promise.resolve(0);
let payload = null;
try { payload = JSON.parse(raw.toString('utf8')); } catch { /* nothing to record */ }
if (payload && process.env.AGY_CREW_STATUSLINE_ACCOUNT) {
  if (process.env.AGY_CREW_STATUSLINE_POOL) process.env.AGY_CREW_HOME = process.env.AGY_CREW_STATUSLINE_POOL;
  const { recordPayloadQuota } = await import('./pool/statusline.mjs');
  recordPayloadQuota(payload, process.env.AGY_CREW_STATUSLINE_ACCOUNT);
}
// Exit as soon as the user's status line is done: nothing else may hold a redraw.
process.exit(await running);
