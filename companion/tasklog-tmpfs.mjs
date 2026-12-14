/** Keep agy's background-task logs off the disk while an interactive session runs.
 *
 *  agy mirrors each background command's output into
 *  brain/<conversation>/.system_generated/tasks/task-<n>.log and rewrites the
 *  whole file on every burst of output, so a chatty task wears the SSD. The
 *  logs are only a mirror (the transcript keeps the output preview; resuming a
 *  conversation never reads them), so this points every conversation's tasks/
 *  at a directory in tmpfs for the length of the session, and puts the logs
 *  back on disk when agy exits. agy has no setting for the location; it
 *  creates tasks/ lazily with its first background command and follows a
 *  symlink there, so the link must be in place before that.
 *
 *  Sessions sharing one HOME (several `start` in the shared home) share one
 *  tmpfs directory and register their pids in it; the last one to exit puts
 *  the logs back, so an early exit never sends the others' logs to disk.
 *
 *  Linux only (needs a tmpfs); AGY_CREW_TASKLOG_TMPFS=0 turns it off. If
 *  agy-crew is killed hard its logs stay in tmpfs and the next start picks
 *  them up; after a reboot the dangling links are replaced. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const TMPFS_MAGIC = 0x01021994;
const MARK = 'agy-crew-tasklogs';
const POLL_MS = 20;

const isTmpfs = (dir) => { try { return fs.statfsSync(dir).type === TMPFS_MAGIC; } catch { return false; } };

/** A writable tmpfs directory to hold the logs, or null. */
export function tmpfsBase(env = process.env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  for (const dir of [env.XDG_RUNTIME_DIR, `/run/user/${uid}`, '/dev/shm']) {
    if (!dir || !isTmpfs(dir)) continue;
    try { fs.accessSync(dir, fs.constants.W_OK); return dir; } catch { /* next */ }
  }
  return null;
}

const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Begin redirecting. Returns { stop() }; a no-op handle where it does not apply. */
export function redirectTaskLogs(home, env = process.env, platform = process.platform) {
  const off = { active: false, stop() {} };
  if (platform !== 'linux' || env.AGY_CREW_TASKLOG_TMPFS === '0') return off;
  const base = tmpfsBase(env);
  if (!base) return off;
  const brain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  const root = path.join(base, `${MARK}-${createHash('sha1').update(home).digest('hex').slice(0, 10)}`);
  const logs = path.join(root, 'logs');       // logs/<conversation>/
  const pids = path.join(root, 'sessions');   // one file per running session
  const waiting = new Set(); // known conversations without .system_generated yet
  const seen = new Set();
  const tasksOf = (id) => path.join(brain, id, '.system_generated', 'tasks');
  const ours = (link) => { try { return path.resolve(path.dirname(link), fs.readlinkSync(link)).startsWith(logs + path.sep); } catch { return false; } };

  const adopt = (id) => {
    const sg = path.join(brain, id, '.system_generated');
    if (!lstat(sg)?.isDirectory()) { waiting.add(id); return; }
    waiting.delete(id);
    const tasks = tasksOf(id);
    let st = lstat(tasks);
    if (st?.isSymbolicLink()) {
      const target = (() => { try { return fs.readlinkSync(tasks); } catch { return ''; } })();
      if (ours(tasks)) { try { fs.mkdirSync(path.join(logs, id), { recursive: true }); } catch { /* ignore */ } return; } // also revives it after a reboot
      if (!target.includes(MARK) || fs.existsSync(tasks)) return; // someone else's link stays; only a dead agy-crew one is replaced
      fs.unlinkSync(tasks); st = null;
    }
    if (st && !st.isDirectory()) return;
    const dst = path.join(logs, id);
    try {
      fs.mkdirSync(dst, { recursive: true });
      if (st) { // tasks/ already on disk: carry its logs over, then swap the directory for the link
        for (const f of fs.readdirSync(tasks)) fs.copyFileSync(path.join(tasks, f), path.join(dst, f));
        fs.rmSync(tasks, { recursive: true, force: true });
      }
      fs.symlinkSync(dst, tasks);
    } catch { /* leave this conversation on disk, or another session got there first */ }
  };

  const scan = () => {
    let ids = [];
    try { ids = fs.readdirSync(brain); } catch { return; }
    for (const id of ids) if (!seen.has(id)) { seen.add(id); adopt(id); }
    for (const id of [...waiting]) adopt(id);
  };

  const mine = path.join(pids, String(process.pid));
  try {
    fs.mkdirSync(pids, { recursive: true, mode: 0o700 });
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(mine, '');
  } catch { return off; }
  scan(); // existing conversations first, so a resumed one is covered before agy starts
  const timer = setInterval(scan, POLL_MS);
  timer.unref?.();

  /** Put every redirected conversation's logs back on disk. */
  const restore = () => {
    let ids = [];
    try { ids = fs.readdirSync(logs); } catch { return; }
    for (const id of ids) {
      const tasks = tasksOf(id);
      try {
        if (lstat(tasks)?.isSymbolicLink() && ours(tasks)) {
          fs.unlinkSync(tasks);
          fs.mkdirSync(tasks, { recursive: true });
          for (const f of fs.readdirSync(path.join(logs, id))) fs.copyFileSync(path.join(logs, id, f), path.join(tasks, f));
        }
      } catch { /* best effort: the logs are only a mirror */ }
    }
  };

  return {
    active: true, root,
    stop() {
      clearInterval(timer);
      try { fs.unlinkSync(mine); } catch { /* ignore */ }
      let others = [];
      try { others = fs.readdirSync(pids); } catch { /* ignore */ }
      for (const pid of others) {
        if (alive(Number(pid))) continue;
        try { fs.unlinkSync(path.join(pids, pid)); } catch { /* ignore */ }
      }
      let left = 0;
      try { left = fs.readdirSync(pids).length; } catch { /* ignore */ }
      if (left) return;                                          // another session still runs: it restores later
      restore();
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}
