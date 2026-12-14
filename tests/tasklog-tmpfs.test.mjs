import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redirectTaskLogs, tmpfsBase } from '../companion/tasklog-tmpfs.mjs';

const base = tmpfsBase();
const skip = process.platform !== 'linux' || !base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tasklog-'));
  const brain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  const sg = (id) => path.join(brain, id, '.system_generated');
  fs.mkdirSync(brain, { recursive: true });
  return { home, brain, sg };
}

test('existing tasks/ moves to tmpfs, a new conversation is linked before tasks/ exists, stop puts logs back', { skip }, async () => {
  const { home, sg } = sandbox();
  fs.mkdirSync(path.join(sg('old'), 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(sg('old'), 'tasks', 'task-1.log'), 'old output');
  fs.mkdirSync(sg('dangling'), { recursive: true });
  fs.symlinkSync(path.join(base, 'agy-crew-tasklogs-gone', 'logs', 'dangling'), path.join(sg('dangling'), 'tasks'));

  const handle = redirectTaskLogs(home);
  assert.equal(handle.active, true);
  const oldTasks = path.join(sg('old'), 'tasks');
  assert.ok(fs.lstatSync(oldTasks).isSymbolicLink());
  assert.ok(fs.realpathSync(oldTasks).startsWith(fs.realpathSync(handle.root)), 'old logs live in tmpfs');
  assert.equal(fs.readFileSync(path.join(oldTasks, 'task-1.log'), 'utf8'), 'old output');
  assert.ok(fs.statSync(path.join(sg('dangling'), 'tasks')).isDirectory(), 'dangling link replaced');

  fs.mkdirSync(sg('fresh'), { recursive: true });           // agy creates the conversation, no tasks/ yet
  await sleep(150);
  const fresh = path.join(sg('fresh'), 'tasks');
  assert.ok(fs.lstatSync(fresh).isSymbolicLink());
  fs.mkdirSync(fresh, { recursive: true });                 // agy's lazy mkdir follows the link
  fs.writeFileSync(path.join(fresh, 'task-2.log'), 'new output');

  handle.stop();
  for (const [id, text] of [['old', 'old output'], ['fresh', 'new output']]) {
    const t = path.join(sg(id), 'tasks');
    assert.ok(fs.lstatSync(t).isDirectory() && !fs.lstatSync(t).isSymbolicLink(), `${id} is a real dir again`);
    assert.equal(fs.readFileSync(path.join(t, fs.readdirSync(t)[0]), 'utf8'), text);
  }
  assert.ok(!fs.existsSync(handle.root), 'tmpfs copy removed');
});

test('sessions sharing a home: the first to exit leaves the logs in tmpfs for the rest', { skip }, async () => {
  const { home, sg } = sandbox();
  fs.mkdirSync(path.join(sg('c'), 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(sg('c'), 'tasks', 'task-1.log'), 'x');
  const a = redirectTaskLogs(home);
  // a second session in the same process looks like another pid: fake it with a live foreign pid file
  const b = redirectTaskLogs(home);
  assert.equal(a.root, b.root);
  fs.writeFileSync(path.join(a.root, 'sessions', String(process.ppid)), ''); // another live process
  a.stop();
  assert.ok(fs.lstatSync(path.join(sg('c'), 'tasks')).isSymbolicLink(), 'still in tmpfs while another session lives');
  fs.unlinkSync(path.join(a.root, 'sessions', String(process.ppid)));
  b.stop();
  assert.ok(!fs.lstatSync(path.join(sg('c'), 'tasks')).isSymbolicLink(), 'last one out restores');
  assert.equal(fs.readFileSync(path.join(sg('c'), 'tasks', 'task-1.log'), 'utf8'), 'x');
  assert.ok(!fs.existsSync(a.root));
});

test('another session\'s live link is left alone', { skip }, () => {
  const { home, sg } = sandbox();
  const elsewhere = fs.mkdtempSync(path.join(base, 'agy-crew-tasklogs-other-'));
  fs.mkdirSync(sg('c'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(sg('c'), 'tasks'));
  const handle = redirectTaskLogs(home);
  assert.equal(fs.readlinkSync(path.join(sg('c'), 'tasks')), elsewhere);
  handle.stop();
  assert.ok(fs.lstatSync(path.join(sg('c'), 'tasks')).isSymbolicLink());
  fs.rmSync(elsewhere, { recursive: true });
});

test('AGY_CREW_TASKLOG_TMPFS=0 and other platforms do nothing', () => {
  const { home, sg } = sandbox();
  fs.mkdirSync(path.join(sg('x'), 'tasks'), { recursive: true });
  assert.equal(redirectTaskLogs(home, { ...process.env, AGY_CREW_TASKLOG_TMPFS: '0' }).active, false);
  assert.equal(redirectTaskLogs(home, process.env, 'darwin').active, false);
  assert.ok(!fs.lstatSync(path.join(sg('x'), 'tasks')).isSymbolicLink());
});
