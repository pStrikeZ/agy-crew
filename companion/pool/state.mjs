import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PRODUCT, globalHome } from '../identity.mjs';
import { withStateLock, replaceFile } from '../state-lock.mjs';
import { readToken } from './token.mjs';
import { cooldownKey } from './results.mjs';
import { cooledSince, holdUse, refreshQuotaLater } from './after-use.mjs';

export const POOL_SCHEMA = 1;
export const RESERVED_NAMES = ['live', 'auto'];
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const LOAN_BACKUP_NAME = '.antigravity-oauth-token.agy-crew.loan-backup';
export const TOKEN_NAMES = ['antigravity-oauth-token-unified', 'antigravity-oauth-token'];
export const UNIFIED_SESSION_FLAG = 'antigravity-oauth-token-unified-session';
/** Every credential-owned file under `.gemini/antigravity-cli` that must move
 *  together during loans, shared-home swaps and re-login backups. */
export const CREDENTIAL_FILE_NAMES = [...TOKEN_NAMES, UNIFIED_SESSION_FLAG];
export const loanBackupPath = (tokenFile) =>
  path.join(path.dirname(tokenFile), `.${path.basename(tokenFile)}.agy-crew.loan-backup`);

export class PoolError extends Error {}

export function validateAccountName(name) {
  if (!NAME_RE.test(String(name || ''))) {
    throw new PoolError(`invalid account name "${name}": use 1-32 chars of a-z 0-9 . _ - starting with a letter or digit`);
  }
  if (RESERVED_NAMES.includes(name)) throw new PoolError(`"${name}" is a reserved account name`);
  return name;
}

export function poolPaths() {
  const root = globalHome();
  return { root, file: path.join(root, 'pool.json'), lock: path.join(root, 'pool.json.lock'),
    accountsDir: path.join(root, 'accounts'), enrollDir: path.join(root, 'enroll') };
}
export const accountDir = (name) => path.join(poolPaths().accountsDir, name);
export const accountHome = (name) => path.join(accountDir(name), 'home');
export const tokenDir = (home) => path.join(home, '.gemini', 'antigravity-cli');
export const tokenPaths = (home) => TOKEN_NAMES.map((name) => path.join(tokenDir(home), name));
export const credentialPaths = (home) => CREDENTIAL_FILE_NAMES.map((name) => path.join(tokenDir(home), name));
export const hasTokenFile = (home) => tokenPaths(home).some((p) => fs.existsSync(p));
export const tokenPath = (home) =>
  tokenPaths(home).find((p) => fs.existsSync(p)) || path.join(tokenDir(home), 'antigravity-oauth-token');
export const accountSettingsPath = (home) => path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
/** The Cloud Code project agy last used, which belongs to the signed-in account. */
export const projectCachePath = (home) => path.join(home, '.gemini', 'antigravity-cli', 'cache', 'default_project_id.txt');
/** The HOME of `start` without an account name: it belongs to no account, so
 *  its conversations survive switching credentials. */
export const sharedHome = () => path.join(poolPaths().root, 'shared', 'home');
/** The user's own HOME, for `start` when the pool setting `start_home` is `real`. */
export const realHome = () => os.homedir();
export const START_HOMES = ['shared', 'real'];
/** Which HOME `start` runs agy in: the pool setting, `shared` by default. */
export const startHomeMode = (pool) => (START_HOMES.includes(pool.settings?.start_home) ? pool.settings.start_home : 'shared');
export const SHARED_BACKUP_SUFFIX = '.agy-crew.shared-backup';

/** How long an account is believed to lack a model family: plans change, so recheck daily. */
export const MODEL_MISS_TTL_MS = 24 * 3_600_000;

export const emptyPool = () => ({ schema: POOL_SCHEMA, accounts: [], cooldowns: {}, leases: [], conversations: {}, loans: [], quota: {}, shared: null, settings: {}, model_misses: {} });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

export function poolExists() {
  return fs.existsSync(poolPaths().file);
}

/** Missing file = empty pool. A corrupt or newer-schema file is an error and is
 *  never reset: the pool holds the only record of conversation bindings. */
export function loadPool() {
  const { file } = poolPaths();
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return emptyPool();
    throw new PoolError(`cannot read ${file}: ${error.message}`);
  }
  let pool;
  try { pool = JSON.parse(raw); } catch { throw new PoolError(`pool.json is corrupt: ${file} - fix or delete it, then retry`); }
  if (!pool || typeof pool !== 'object') throw new PoolError(`pool.json is corrupt: ${file} - fix or delete it, then retry`);
  if (pool.schema > POOL_SCHEMA) throw new PoolError(`pool.json was written by a newer ${PRODUCT} (schema ${pool.schema}); upgrade before using the account pool: ${file}`);
  return { ...emptyPool(), ...pool };
}

function savePool(pool) {
  const { file } = poolPaths();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(pool, null, 2) + '\n');
  replaceFile(tmp, file);
}

const copyAtomic = (from, to) => {
  const tmp = `${to}.tmp-${process.pid}`;
  fs.copyFileSync(from, tmp);
  replaceFile(tmp, to);
};

/** Undo a credential loan's file swap: the borrower's current token (agy may
 *  have refreshed the lender's credential in it) goes back to the lender, the
 *  borrower's own token returns from its backup. Idempotent. */
export function restoreLoanFiles(loan) {
  const borrowerHome = accountHome(loan.borrower);
  const lenderDir = tokenDir(accountHome(loan.lender));
  if (fs.existsSync(lenderDir)) {
    for (const tb of credentialPaths(borrowerHome)) {
      if (fs.existsSync(tb)) copyAtomic(tb, path.join(lenderDir, path.basename(tb)));
    }
  }
  for (const tb of credentialPaths(borrowerHome)) fs.rmSync(tb, { force: true });
  const hostTokens = Array.isArray(loan.host_tokens)
    ? loan.host_tokens
    : (loan.host_had_token ? ['antigravity-oauth-token'] : []);
  for (const name of hostTokens) {
    const tb = path.join(tokenDir(borrowerHome), name);
    const backup = loanBackupPath(tb);
    if (fs.existsSync(backup)) replaceFile(backup, tb);
  }
}

/** The files a shared session takes from its account: the credential (token +
 *  unified-session flag) and the account's Cloud Code project. Everything else
 *  in the shared HOME stays. */
const SHARED_FILES = [
  ...CREDENTIAL_FILE_NAMES.map((name) => (home) => path.join(tokenDir(home), name)),
  projectCachePath,
];

/** Put an account's credential into the HOME of a shared session and return
 *  the backups to record in `pool.shared`. The shared HOME is ours; the user's
 *  real HOME may hold a login of its own, so what is there is moved aside and
 *  comes back when the session settles. Called inside updatePool. */
export function beginSharedFiles(account, home = sharedHome()) {
  const real = home !== sharedHome();
  const targets = SHARED_FILES.map((file) => file(home));
  if (real) {
    const stale = targets.find((to) => fs.existsSync(to + SHARED_BACKUP_SUFFIX));
    if (stale) throw new PoolError(`a backup already exists: ${stale}${SHARED_BACKUP_SUFFIX}; resolve it before starting in the real home`);
  }
  const backups = [];
  SHARED_FILES.forEach((file, i) => {
    const from = file(accountHome(account)), to = targets[i];
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (real) {
      const existed = fs.existsSync(to);
      if (existed) replaceFile(to, to + SHARED_BACKUP_SUFFIX);
      backups.push({ file: to, existed });
    }
    if (fs.existsSync(from)) copyAtomic(from, to); else fs.rmSync(to, { force: true });
  });
  return backups;
}

/** End the shared session once its last holder is gone: the credential goes
 *  back to its account (agy may have refreshed it), unless it is no longer that
 *  account's (someone signed in to another one inside agy), and the session's
 *  HOME is left without a credential; a real HOME gets its own files back.
 *  Idempotent. */
export function settleShared(pool) {
  if (!pool.shared || pool.leases.some((l) => l.shared)) return;
  const { account, email } = pool.shared;
  const home = pool.shared.home || sharedHome();
  const accountTokenDir = tokenDir(accountHome(account));
  const token = readToken(home);
  if (token && (!email || token.email === email) && fs.existsSync(accountTokenDir)) {
    for (const ts of credentialPaths(home)) {
      if (fs.existsSync(ts)) copyAtomic(ts, path.join(accountTokenDir, path.basename(ts)));
    }
  }
  for (const ts of credentialPaths(home)) fs.rmSync(ts, { force: true });
  for (const { file, existed } of pool.shared.backups || []) {
    fs.rmSync(file, { force: true });
    if (existed && fs.existsSync(file + SHARED_BACKUP_SUFFIX)) replaceFile(file + SHARED_BACKUP_SUFFIX, file);
  }
  pool.shared = null;
}

/** Drop what belongs to dead processes. Runs at the start of every locked
 *  update so a crashed run never keeps an account busy or a token swapped. */
/** What `reap` would leave, for a read without the lock: leases and loans of dead
 *  processes are dropped and old cooldown keys moved, in memory only. A dead loan's
 *  files are restored by the next locked update, not here. */
export function liveView(pool) {
  const deadLoans = new Set(pool.loans.filter((l) => !alive(l.pid)).map((l) => l.id));
  pool.leases = pool.leases.filter((l) => alive(l.pid) && !deadLoans.has(l.loan_id));
  pool.loans = pool.loans.filter((l) => !deadLoans.has(l.id));
  poolCooldowns(pool);
  return pool;
}

export function reap(pool, now = Date.now(), ended = []) {
  // A process outside agy-crew that dies holding an account has used it all the same.
  for (const lease of pool.leases) if (!alive(lease.pid)) { const use = holdUse(lease); if (use) ended.push(use); }
  pool.leases = pool.leases.filter((l) => alive(l.pid));
  const keep = [];
  for (const loan of pool.loans) {
    if (alive(loan.pid)) { keep.push(loan); continue; }
    try { restoreLoanFiles(loan); } catch { keep.push(loan); continue; } // retry on the next update
    pool.leases = pool.leases.filter((l) => l.loan_id !== loan.id);
    const use = holdUse(loan);
    if (use) ended.push(use);
  }
  pool.loans = keep;
  try { settleShared(pool); } catch { /* retry on the next update */ }
  for (const [key, c] of Object.entries(pool.cooldowns)) if (Date.parse(c.retry_at) <= now) delete pool.cooldowns[key];
  for (const [key, m] of Object.entries(pool.model_misses)) if (!(now - Date.parse(m.recorded_at) < MODEL_MISS_TTL_MS)) delete pool.model_misses[key];
  poolCooldowns(pool);
  // Decided after expired cooldowns are gone: only one still in force keeps the account from a refresh.
  ended.splice(0, ended.length, ...ended.filter((u) => !cooledSince(pool, u.name, u.started_at)));
  return pool;
}

/** Cooldowns recorded per model family (before they were kept per quota pool) move to their
 *  pool's key; families of one pool merge into the cooldown that ends last. */
function poolCooldowns(pool) {
  for (const [key, c] of Object.entries(pool.cooldowns)) {
    const [account, family] = key.split('|');
    const pooled = cooldownKey(account, family);
    if (pooled === key) continue;
    delete pool.cooldowns[key];
    const known = pool.cooldowns[pooled];
    if (!known || Date.parse(c.retry_at) > Date.parse(known.retry_at)) pool.cooldowns[pooled] = c;
  }
}

export function updatePool(change, { waitMs } = {}) {
  const { root, lock } = poolPaths();
  fs.mkdirSync(root, { recursive: true });
  const ended = [];
  const value = withStateLock(lock, () => {
    const pool = reap(loadPool(), Date.now(), ended);
    const value = change(pool);
    savePool(pool);
    return value;
  }, waitMs === undefined ? {} : { waitMs });
  // Holds whose process died: refresh what they used, once the lock is free.
  const at = new Date().toISOString();
  for (const name of new Set(ended.map((u) => u.name))) refreshQuotaLater(name, at);
  return value;
}
