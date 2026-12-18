/**
 * `accounts` subcommands: manage the pool of private agy logins.
 *
 * Pool state lives in <globalHome()>/pool.json, never in the repository, so
 * nothing here calls the companion's ensureStateDir. Failures are thrown as
 * PoolError; main() prints them and exits 1.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PRODUCT } from './identity.mjs';
import { accountEnv } from './pool/env.mjs';
import { accountDir, accountHome, accountSettingsPath, beginSharedFiles, credentialPaths, hasTokenFile, loadPool, poolExists, poolPaths, settleShared,
  realHome, sharedHome, START_HOMES, startHomeMode, TOKEN_NAMES, tokenDir, tokenPath, UNIFIED_SESSION_FLAG, updatePool, validateAccountName, PoolError } from './pool/state.mjs';
import { accountInLoan, beginLoan, endLoan } from './pool/loans.mjs';
import { cooledSince, holdUse, refreshQuotaLater } from './pool/after-use.mjs';
import { recordExhaustedWindow } from './pool/lease.mjs';
import { activeCooldown, chooseLender, DEFAULT_PARALLEL, exhaustedSnapshot, findAccount, holdOn, leasesOn, parallelOf } from './pool/select.mjs';
import { cooldownKey, modelFamily } from './pool/results.mjs';
import { parseTokenFile, readToken } from './pool/token.mjs';
import { planRefresh, refreshQuotas, usageTimeoutMs } from './pool/quota.mjs';
import { formatAgo, renderCooldowns, renderQuotaTable, renderTable, renderTripNote, stateTone } from './pool/format.mjs';
import { replaceFile } from './state-lock.mjs';

const out = (text) => process.stdout.write(text + '\n');
const printJson = (value) => out(JSON.stringify(value, null, 2));
const FILE_TOKEN_MARKER = 'Using file-based token storage';

/** Current pool with dead leases and loans reaped (only when a pool exists). */
function currentPool() {
  if (!poolExists()) return loadPool();
  return updatePool((pool) => structuredClone(pool));
}

const busy = (pool, name) => pool.leases.some((l) => l.account === name) || accountInLoan(pool, name);

function requireAccount(pool, name) {
  if (!name) throw new PoolError('this command needs an account name (see `accounts list`)');
  const account = pool.accounts.find((a) => a.name === name);
  if (!account) throw new PoolError(`unknown account "${name}" (see \`accounts list\`)`);
  return account;
}

function accountState(pool, account, now) {
  if (account.disabled) return 'disabled';
  if (account.auth_error_at || !hasTokenFile(accountHome(account.name))) return 'needs login';
  const cooling = Object.entries(pool.cooldowns).filter(([key, c]) => key.startsWith(`${account.name}|`) && Date.parse(c.retry_at) > now);
  if (cooling.length) return cooling.map(([key, c]) => `cooling ${key.split('|')[1]} until ${c.retry_at}`).join('; ');
  const hold = holdOn(pool, account.name);
  if (hold) return hold.shared ? 'shared' : 'held';
  const n = pool.leases.filter((l) => l.account === account.name).length;
  return n ? `busy ${n}` : 'ready';
}

/** Text-mode state: the per-family cooldown detail lives in the COOLDOWNS section. */
const stateLabel = (state) => (state.startsWith('cooling ') ? 'cooling' : state);

/** Rows for renderQuotaTable: each account's snapshot plus what the table needs to
 *  mark it (last use, failed or not reached by the last refresh, credential on loan,
 *  held by an interactive `start`). */
function quotaEntries(pool, rows) {
  const pending = new Set(pool.quota_run?.pending || []);
  return rows.map((r) => ({
    name: r.name,
    snapshot: r.snapshot,
    last_used_at: pool.accounts.find((a) => a.name === r.name)?.last_used_at || null,
    pending: pending.has(r.name),
    busy: pool.loans.some((l) => l.borrower === r.name),
    held: Boolean(holdOn(pool, r.name)),
    disabled: Boolean(pool.accounts.find((a) => a.name === r.name)?.disabled),
  }));
}

/** Width and colour of the QUOTA table: the terminal's, and plain 80 columns off a terminal. */
const quotaTableOptions = (hint = true, sink = true) => ({
  width: process.stdout.isTTY ? process.stdout.columns || 80 : 80,
  color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
  hint,
  sink,
});

function cmdList(opts) {
  const pool = currentPool();
  const now = Date.now();
  const rows = pool.accounts.map((a) => ({
    name: a.name, email: a.email, state: accountState(pool, a, now), last_used_at: a.last_used_at || null,
    parallel: parallelOf(a),
    quota: pool.quota[a.name] || null,
    cooldowns: Object.entries(pool.cooldowns).filter(([k]) => k.startsWith(`${a.name}|`)).map(([k, c]) => ({ family: k.split('|')[1], ...c })),
  }));
  if (opts.json) return printJson({ accounts: rows, live: { description: 'your own agy login; never pooled' } });
  if (!rows.length) out('No pool accounts. Add one with `accounts login <name>`.');
  const color = quotaTableOptions().color;
  const table = rows.map((r) => [r.name, r.email || 'unknown', stateLabel(r.state), formatAgo(r.last_used_at, now), String(r.parallel)]);
  // The live row is only a hint that an empty pool falls back to your own agy login.
  if (!rows.length) table.push({ lead: ['live'], text: 'your own agy login, never pooled' });
  // A disabled account is greyed out whole, so the usable ones stand out; otherwise the name is bold,
  // the state carries the colour and the rest is secondary.
  const tones = [(state) => (state === 'disabled' ? 'dim' : 'b'), () => 'dim', stateTone, () => 'dim', () => 'dim'];
  const lines = renderTable(['ACCOUNT', 'EMAIL', 'STATE', 'LAST USED', 'PARALLEL'], table, {
    color,
    cell: (c, i, row, n) => (Array.isArray(row) ? (rows[n].state === 'disabled' ? 'dim' : tones[i](stateLabel(rows[n].state))) : 'dim'),
    text: () => 'dim',
  });
  if (rows.length) lines.push('', ...renderQuotaTable(quotaEntries(pool, rows.map((r) => ({ name: r.name, snapshot: r.quota }))), now, quotaTableOptions(true, false)));
  const cooling = rows.flatMap((r) => r.cooldowns.filter((c) => Date.parse(c.retry_at) > now).map((c) => ({ name: r.name, ...c })));
  if (cooling.length) lines.push('', ...renderCooldowns(cooling, now, { color }));
  out(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// login / import
// ---------------------------------------------------------------------------

/** Copy only the permission rules from the live settings file, so a pooled run
 *  gets the same allow/deny lists without inheriting anything else. */
function seedSettings(home, liveSettings) {
  const target = accountSettingsPath(home);
  if (fs.existsSync(target)) return;
  try {
    const live = JSON.parse(fs.readFileSync(liveSettings, 'utf8'));
    if (!live.permissions) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ permissions: live.permissions }, null, 2) + '\n');
  } catch { /* no usable live settings: the account starts with agy defaults */ }
}

function assertUniqueEmail(pool, email, self = null) {
  if (!email) throw new PoolError('could not read an email from the token; refusing to add an account that cannot be told apart');
  const dup = pool.accounts.find((a) => a.email === email && a.name !== self);
  if (dup) throw new PoolError(`${email} is already enrolled as account "${dup.name}"`);
}

function newAccountRecord(name, email) {
  return { name, email, added_at: new Date().toISOString(), last_used_at: null, disabled: false, auth_error_at: null, auth_error: null,
    parallel: DEFAULT_PARALLEL };
}

function interactiveLogin(home, logDir, { agyCommand }) {
  fs.mkdirSync(home, { recursive: true });
  const log = path.join(logDir, `${PRODUCT}-login.log`);
  out(`Signing in to a private agy home: ${home}\n` +
    'agy opens a browser sign-in. Complete it, then exit agy once its prompt appears (Ctrl+C or /exit).');
  const agy = agyCommand(['--log-file', log]);
  const r = spawnSync(agy.cmd, agy.args, { cwd: home, env: accountEnv(home), stdio: 'inherit', windowsHide: true });
  if (r.error) throw new PoolError(`failed to launch agy: ${r.error.message}`);
  let logText = '';
  try { logText = fs.readFileSync(log, 'utf8'); } catch {}
  if (!logText.includes(FILE_TOKEN_MARKER)) {
    throw new PoolError(`agy did not report file-based token storage (see ${log}); the pool needs file-backed tokens`);
  }
  const token = readToken(home);
  if (!token) throw new PoolError(`login did not produce a token file at ${tokenPath(home)} (or antigravity-oauth-token-unified)`);
  return token;
}

function cmdLogin(opts, deps) {
  const name = validateAccountName(opts._[1]);
  const existing = currentPool().accounts.find((a) => a.name === name);
  return existing ? reLogin(existing, deps) : firstLogin(name, deps);
}

function firstLogin(name, deps) {
  const staging = path.join(poolPaths().enrollDir, randomUUID().slice(0, 8));
  const home = path.join(staging, 'home');
  try {
    const token = interactiveLogin(home, staging, deps);
    seedSettings(home, deps.liveSettings);
    const dest = accountDir(name);
    updatePool((pool) => {
      if (pool.accounts.some((a) => a.name === name)) throw new PoolError(`account "${name}" already exists`);
      assertUniqueEmail(pool, token.email);
      fs.mkdirSync(dest, { recursive: true });
      fs.renameSync(home, path.join(dest, 'home'));
      pool.accounts.push(newAccountRecord(name, token.email));
    });
    out(`Added account ${name} <${token.email}>.`);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function reLogin(account, deps) {
  const home = accountHome(account.name);
  updatePool((pool) => { if (busy(pool, account.name)) throw new PoolError(`account ${account.name} is in use (lease or loan); try again when it is idle`); });
  const backups = [];
  for (const file of credentialPaths(home)) {
    if (!fs.existsSync(file)) continue;
    const backup = `${file}.agy-crew.login-backup`;
    replaceFile(file, backup);
    backups.push([backup, file]);
  }
  const restore = () => {
    for (const file of credentialPaths(home)) fs.rmSync(file, { force: true });
    for (const [backup, file] of backups) if (fs.existsSync(backup)) replaceFile(backup, file);
  };
  try {
    const fresh = interactiveLogin(home, accountDir(account.name), deps);
    if (account.email && fresh.email !== account.email) {
      throw new PoolError(`re-login produced ${fresh.email}, but account ${account.name} is ${account.email}; restored the previous token`);
    }
    updatePool((pool) => {
      const a = requireAccount(pool, account.name);
      assertUniqueEmail(pool, fresh.email, a.name);
      a.email = fresh.email;
      a.auth_error_at = null;
      a.auth_error = null;
    });
  } catch (error) {
    restore();
    throw error;
  }
  for (const [backup] of backups) fs.rmSync(backup, { force: true });
  out(`Re-login complete for ${account.name}.`);
}

/** Token and settings files of a HOME-shaped directory (e.g. an agy-cli-manager
 *  account dir) or a bare `.gemini/antigravity-cli` style tree. */
function findTokenFile(dir) {
  const candidates = [
    path.join(dir, '.gemini', 'antigravity-cli'), path.join(dir, 'antigravity-cli'), dir,
  ];
  for (const base of candidates) {
    for (const name of TOKEN_NAMES) {
      const file = path.join(base, name);
      if (fs.existsSync(file)) {
        return {
          token: file,
          unifiedSession: path.join(base, UNIFIED_SESSION_FLAG),
          settings: path.join(base, 'settings.json'),
        };
      }
    }
  }
  return null;
}

function cmdImport(opts) {
  const name = validateAccountName(opts._[1]);
  if (!opts.home) throw new PoolError('accounts import needs --home <dir>');
  const dir = path.resolve(opts.home);
  if (!fs.existsSync(dir)) throw new PoolError(`--home directory does not exist: ${dir}`);
  const real = fs.realpathSync.native(dir);
  if (real === fs.realpathSync.native(os.homedir())) throw new PoolError('refusing to import the live home: your own agy login is never pooled');
  const found = findTokenFile(dir);
  if (!found) throw new PoolError(`no antigravity-oauth-token or antigravity-oauth-token-unified found under ${dir}`);
  const home = accountHome(name);
  const staged = readTokenFrom(found.token);
  updatePool((pool) => {
    if (pool.accounts.some((a) => a.name === name)) throw new PoolError(`account "${name}" already exists`);
    assertUniqueEmail(pool, staged.email);
    fs.mkdirSync(tokenDir(home), { recursive: true });
    fs.copyFileSync(found.token, path.join(tokenDir(home), path.basename(found.token)));
    if (fs.existsSync(found.unifiedSession)) {
      fs.copyFileSync(found.unifiedSession, path.join(tokenDir(home), UNIFIED_SESSION_FLAG));
    }
    if (fs.existsSync(found.settings)) fs.copyFileSync(found.settings, accountSettingsPath(home));
    pool.accounts.push(newAccountRecord(name, staged.email));
  });
  out(`Imported account ${name} <${staged.email}>.`);
}

function readTokenFrom(file) {
  const token = parseTokenFile(file);
  if (!token) throw new PoolError(`cannot read the token file ${file}`);
  return token;
}

// ---------------------------------------------------------------------------
// remove / enable / disable / cooldown
// ---------------------------------------------------------------------------

function cmdRemove(opts) {
  const name = opts._[1];
  if (!opts.yes) {
    const pool = currentPool();
    requireAccount(pool, name);
    const bound = Object.values(pool.conversations).filter((c) => c.account === name).length;
    out(`Would delete account ${name}: ${accountDir(name)}, its cooldowns, quota snapshot and ${bound} conversation binding(s).\nRerun with --yes to delete.`);
    return;
  }
  const bound = updatePool((pool) => {
    requireAccount(pool, name);
    if (busy(pool, name)) throw new PoolError(`account ${name} is in use (lease or loan); try again when it is idle`);
    pool.accounts = pool.accounts.filter((a) => a.name !== name);
    for (const key of Object.keys(pool.cooldowns)) if (key.startsWith(`${name}|`)) delete pool.cooldowns[key];
    delete pool.quota[name];
    if (pool.quota_run?.pending) pool.quota_run.pending = pool.quota_run.pending.filter((n) => n !== name);
    const gone = Object.entries(pool.conversations).filter(([, c]) => c.account === name).map(([id]) => id);
    for (const id of gone) delete pool.conversations[id];
    fs.rmSync(accountDir(name), { recursive: true, force: true });
    return gone.length;
  });
  out(`Removed account ${name}. ${bound} conversation(s) bound to it can no longer be continued.`);
}

/** `accounts rename <old> <new>`: the name keys the account's directory, cooldowns,
 *  quota snapshot and conversation bindings, so all of them move together. */
function cmdRename(opts) {
  const [, from, to] = opts._;
  if (!from || !to) throw new PoolError('usage: accounts rename <old> <new>');
  validateAccountName(to);
  updatePool((pool) => {
    requireAccount(pool, from);
    if (from === to) throw new PoolError(`account ${from} already has that name`);
    if (pool.accounts.some((a) => a.name === to)) throw new PoolError(`account "${to}" already exists`);
    if (busy(pool, from)) throw new PoolError(`account ${from} is in use (lease or loan); try again when it is idle`);
    if (pool.shared?.account === from) throw new PoolError(`account ${from} lends the credential of the shared session; exit it first`);
    if (fs.existsSync(accountDir(to))) throw new PoolError(`${accountDir(to)} already exists; remove it or pick another name`);
    fs.renameSync(accountDir(from), accountDir(to));
    pool.accounts.find((a) => a.name === from).name = to;
    for (const [key, value] of Object.entries(pool.cooldowns)) {
      if (!key.startsWith(`${from}|`)) continue;
      delete pool.cooldowns[key];
      pool.cooldowns[`${to}|${key.slice(from.length + 1)}`] = value;
    }
    if (pool.quota[from]) { pool.quota[to] = pool.quota[from]; delete pool.quota[from]; }
    if (pool.quota_run?.pending) pool.quota_run.pending = pool.quota_run.pending.map((n) => (n === from ? to : n));
    for (const c of Object.values(pool.conversations)) if (c.account === from) c.account = to;
  });
  out(`Renamed account ${from} to ${to}.`);
}

/** `accounts refresh-email [<name>...]`: re-read the email from each account's
 *  token file (offline; `quota --refresh` renews tokens through agy first) and
 *  update the pool record. A token without an email, or one that another
 *  account already carries, leaves the record alone and is reported. */
function cmdRefreshEmail(opts) {
  const names = opts._.slice(1);
  const results = updatePool((pool) => {
    for (const name of names) requireAccount(pool, name);
    const targets = names.length ? pool.accounts.filter((a) => names.includes(a.name)) : pool.accounts;
    return targets.map((account) => {
      const previous = account.email || null;
      const token = readToken(accountHome(account.name));
      if (!token) return { name: account.name, previous, email: previous, status: 'no token (accounts login ' + account.name + ')' };
      if (!token.email) return { name: account.name, previous, email: previous, status: 'token carries no email' };
      const dup = pool.accounts.find((a) => a.email === token.email && a.name !== account.name);
      if (dup) return { name: account.name, previous, email: previous, status: `token is ${token.email}, already enrolled as "${dup.name}"` };
      account.email = token.email;
      return { name: account.name, previous, email: token.email, status: previous === token.email ? 'unchanged' : 'updated' };
    });
  });
  if (opts.json) return printJson({ accounts: results });
  if (!results.length) return out('No pool accounts. Add one with `accounts login <name>`.');
  out(renderTable(['ACCOUNT', 'EMAIL', 'RESULT'], results.map((r) => [r.name, r.email || 'unknown',
    r.status === 'updated' ? `updated (was ${r.previous || 'unknown'})` : r.status])).join('\n'));
}

function cmdToggle(opts, disabled) {
  const name = opts._[1];
  updatePool((pool) => { requireAccount(pool, name).disabled = disabled; });
  out(`Account ${name} ${disabled ? 'disabled' : 'enabled'}.`);
}

const PARALLEL_USAGE = 'usage: accounts parallel <name> [<n>]';
const MAX_PARALLEL = 64;

/** `<name>` alone prints the account's limit; with `<n>` it sets how many
 *  agy-crew runs may hold the account at once (default 1). */
function cmdParallel(opts) {
  const name = opts._[1];
  if (!name) throw new PoolError(PARALLEL_USAGE);
  if (opts._[2] === undefined) {
    const account = requireAccount(currentPool(), name);
    return out(`Account ${name}: at most ${parallelOf(account)} concurrent agy-crew run(s).`);
  }
  const raw = opts._[2];
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PARALLEL) {
    throw new PoolError(`parallel must be an integer from 1 to ${MAX_PARALLEL} (got "${raw}")`);
  }
  updatePool((pool) => { requireAccount(pool, name).parallel = n; });
  out(`Account ${name}: at most ${n} concurrent agy-crew run(s).`);
}

const START_HOME_USAGE = `usage: accounts start-home [${START_HOMES.join('|')}]`;

/** No argument prints the HOME `start` runs agy in; `shared` or `real` sets it. */
function cmdStartHome(opts) {
  const value = opts._[1];
  if (value === undefined) {
    const mode = startHomeMode(currentPool());
    return out(`start runs agy in the ${mode} home (${mode === 'real' ? realHome() : sharedHome()}).`);
  }
  if (!START_HOMES.includes(value) || opts._.length > 2) throw new PoolError(START_HOME_USAGE);
  updatePool((pool) => { pool.settings = { ...pool.settings, start_home: value }; });
  out(`start now runs agy in the ${value} home (${value === 'real' ? realHome() : sharedHome()}).`);
}

const COOLDOWN_USAGE = 'usage: accounts cooldown clear <name> [--family <family>] | accounts cooldown record <name> --family <family> --retry-at <time>';

function cmdCooldown(opts) {
  if (opts._[1] === 'record') return cmdCooldownRecord(opts);
  if (opts._[1] !== 'clear') throw new PoolError(COOLDOWN_USAGE);
  const name = opts._[2];
  const cleared = updatePool((pool) => {
    requireAccount(pool, name);
    const keys = Object.keys(pool.cooldowns).filter((k) => k.startsWith(`${name}|`) && (!opts.family || k === cooldownKey(name, opts.family)));
    for (const key of keys) delete pool.cooldowns[key];
    return keys.length;
  });
  out(`Cleared ${cleared} cooldown(s) for ${name}.`);
}

/** A quota cooldown learned outside agy-crew. It never shortens a cooldown already in force. */
function cmdCooldownRecord(opts) {
  const name = opts._[2];
  const retryAt = Date.parse(opts['retry-at'] || '');
  if (!opts.family || Number.isNaN(retryAt)) throw new PoolError(COOLDOWN_USAGE);
  const cooldown = updatePool((pool) => {
    requireAccount(pool, name);
    const key = cooldownKey(name, opts.family);
    const current = pool.cooldowns[key];
    if (retryAt <= Date.now() || (current && Date.parse(current.retry_at) >= retryAt)) return current || null;
    pool.cooldowns[key] = { retry_at: new Date(retryAt).toISOString(), reason: 'quota_exhausted',
      recorded_at: new Date().toISOString(), job_id: null, message: '' };
    recordExhaustedWindow(pool, name, opts.family, retryAt - Date.parse(pool.cooldowns[key].recorded_at), pool.cooldowns[key]);
    return pool.cooldowns[key];
  });
  if (opts.json) return printJson({ cooldown });
  out(cooldown ? `Cooldown for ${name} ${opts.family} until ${cooldown.retry_at}.` : `No cooldown recorded for ${name} ${opts.family}: ${opts['retry-at']} has passed.`);
}

const HOLD_USAGE = 'usage: accounts hold acquire <name> --pid <pid> [--family <family> [--borrow]] [--json] | accounts hold release <id> [--json]';

/** Why a process outside agy-crew may not hold this account now, or null.
 *  The holder runs its own copy of the credential, so only what concerns the
 *  account itself refuses: another process using it, or its quota. */
function holdRefusal(pool, name, family, pid, now) {
  if (!pool.accounts.some((a) => a.name === name)) return { reason: 'unknown', message: `unknown account "${name}" (see \`accounts list\`)` };
  if (accountInLoan(pool, name) || pool.leases.some((l) => l.account === name && !(l.role === 'hold' && l.pid === pid))) {
    return { reason: 'busy', message: `account ${name} is in use; try again when it is idle` };
  }
  if (!family) return null;
  const cooling = activeCooldown(pool, name, family, now);
  const exhausted = exhaustedSnapshot(pool, name, family, now);
  if (!cooling && !exhausted) return null;
  const retryAt = cooling?.retry_at || exhausted.reset_at;
  return { reason: cooling?.reason || 'quota_exhausted', retry_at: retryAt, message: `account ${name} has no ${family} quota until ${retryAt}` };
}

/** A hold on `name` that runs with another account's credential, for a
 *  process that continues a conversation kept in `name`'s HOME while `name`
 *  has no quota: the loan agy-crew's own runs take, owned by `pid`. Needs an
 *  account nothing else uses, since its HOME carries the lent token. */
function borrowingHold(pool, name, family, pid, now) {
  if (leasesOn(pool, name).length) return null;
  const lender = chooseLender(pool, { family, exclude: [name], now });
  if (!lender) return null;
  const loan = beginLoan(pool, { borrower: name, lender, pid });
  loan.hold = true;
  return { id: loan.id, account: name, role: 'loan', pid, lender, started_at: loan.started_at };
}

/** Let another process that runs agy with this account's credential keep
 *  agy-crew off it: a held account is never picked, never lends, and refuses
 *  an explicit --account. With --borrow, an account out of quota for --family
 *  is held on a credential lent by an idle account instead of refused. The
 *  hold ends with `release`, or when its process exits. */
function cmdHold(opts) {
  const action = opts._[1];
  if (action === 'acquire') {
    const name = opts._[2];
    const pid = Number(opts.pid);
    if (!Number.isInteger(pid) || pid <= 1) throw new PoolError(HOLD_USAGE);
    if (!name || (opts.borrow && !opts.family)) throw new PoolError(HOLD_USAGE);
    const outcome = updatePool((pool) => {
      const now = Date.now();
      const refused = holdRefusal(pool, name, opts.family, pid, now);
      const borrowed = refused?.retry_at && opts.borrow ? borrowingHold(pool, name, opts.family, pid, now) : null;
      if (borrowed) return { hold: borrowed };
      if (refused) return { refused };
      const current = holdOn(pool, name);
      if (current) return { hold: current };
      const hold = { id: randomUUID().slice(0, 8), account: name, role: 'hold', pid, job_id: null, started_at: new Date().toISOString() };
      pool.leases.push(hold);
      return { hold };
    });
    if (outcome.refused) {
      if (opts.json) printJson(outcome);
      throw new PoolError(outcome.refused.message);
    }
    return opts.json ? printJson(outcome) : out(`Holding account ${name} (hold ${outcome.hold.id}).`);
  }
  if (action === 'release') {
    const id = opts._[2];
    if (!id) throw new PoolError(HOLD_USAGE);
    const ended = new Date().toISOString();
    const { released, use } = updatePool((pool) => {
      const entry = pool.loans.find((l) => l.id === id && l.hold) || pool.leases.find((l) => l.id === id && l.role === 'hold');
      if (!entry) return { released: false };
      const used = holdUse(entry);
      if (entry.lender) endLoan(pool, id);
      else pool.leases = pool.leases.filter((l) => !(l.id === id && l.role === 'hold'));
      return { released: true, use: used && !cooledSince(pool, used.name, used.started_at) ? used : null };
    });
    if (use) refreshQuotaLater(use.name, ended);
    return opts.json ? printJson({ released }) : out(released ? `Released hold ${id}.` : `No hold ${id}.`);
  }
  throw new PoolError(HOLD_USAGE);
}

const START_USAGE = 'usage: start [<name>] [--model <id>] [--real-home|--shared-home] [-- <agy args>...]';

/** What `start --help` prints: usage, the accounts and examples. */
export function startHelp() {
  const pool = currentPool();
  const now = Date.now();
  const mode = startHomeMode(pool);
  const lines = [`usage: ${PRODUCT} start [<name>] [--model <id>] [--real-home|--shared-home] [-- <agy args>...]`,
    'Runs agy interactively in this directory, holding the account it uses until agy exits.',
    `By default agy runs in the shared home (${sharedHome()}), which belongs to no account:`,
    'its conversations stay there whichever account lends the credential, so /resume finds them.',
    `--real-home runs it in your own HOME (${realHome()}) instead, so plugins and settings installed there`,
    'apply; the credential there is put aside and restored when agy exits. --shared-home forces the default.',
    `Current default: ${mode} (change it with \`${PRODUCT} accounts start-home <shared|real>\`).`,
    '<name> lends its credential; without it, an idle account with quota for --model',
    '(default: the family of the default model) does. A start while a shared session runs',
    'joins it on the same credential.',
    'Arguments after -- go to agy unchanged; --model is passed on to agy too.', ''];
  if (!pool.accounts.length) return [...lines, `No pool accounts yet. Add one with \`${PRODUCT} accounts login <name>\`.`].join('\n');
  const rows = pool.accounts.map((a) => ({ name: a.name, email: a.email, state: stateLabel(accountState(pool, a, now)) }));
  lines.push(...renderTable(['ACCOUNT', 'EMAIL', 'STATE'], rows.map((r) => [r.name, r.email || 'unknown', r.state])));
  lines.push('', `example: ${PRODUCT} start --model gemini-4-hydrogen-high`);
  const ready = rows.find((r) => r.state === 'ready' || r.state === 'cooling');
  if (ready) lines.push(`example: ${PRODUCT} start ${ready.name}`);
  return lines.join('\n');
}

/** The value of --model in agy's own arguments, if any. */
function agyModelArg(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model') return args[i + 1] ?? null;
    if (args[i].startsWith('--model=')) return args[i].slice('--model='.length);
  }
  return null;
}

/** `start` arguments: [<name>] [--model <id>] [-- <agy args>...]. Everything
 *  after `--` goes to agy untouched, so it is never parsed here. */
export function parseStartArgs(rest) {
  const split = rest.indexOf('--');
  const own = split < 0 ? rest : rest.slice(0, split);
  let agyArgs = split < 0 ? [] : rest.slice(split + 1);
  let name = null, model = null, help = false, home = null;
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    if (a === '--help' || a === '-h') help = true;
    else if (a === '--real-home' || a === '--shared-home') {
      const wanted = a === '--real-home' ? 'real' : 'shared';
      if (home && home !== wanted) throw new PoolError('give either --real-home or --shared-home, not both');
      home = wanted;
    } else if (a === '--model') {
      model = own[++i];
      if (!model || model.startsWith('-')) throw new PoolError('flag --model needs a value');
    } else if (a.startsWith('--model=')) model = a.slice('--model='.length);
    else if (a.startsWith('-')) throw new PoolError(`unknown flag ${a} (${START_USAGE}; agy's own flags go after --)`);
    else if (name) throw new PoolError(START_USAGE);
    else name = a;
  }
  if (model) {
    if (agyModelArg(agyArgs)) throw new PoolError('give --model once: either before -- or in agy\'s arguments');
    agyArgs = ['--model', model, ...agyArgs];
  }
  return { name, model: model || agyModelArg(agyArgs), agyArgs, help, home };
}

/** `start`: resolves to agy's exit code.
 *  deps: { agyCommand, liveSettings, defaultModel }. */
export async function cmdStart(rest, deps) {
  const { name, model, agyArgs, help, home } = parseStartArgs(rest);
  if (help) { out(startHelp()); return 0; }
  const family = modelFamily(model || deps.defaultModel);
  return startShared(name, family, agyArgs, deps, home);
}

const holdRecord = (account, extra = {}) =>
  ({ id: randomUUID().slice(0, 8), account, role: 'hold', pid: process.pid, job_id: null, started_at: new Date().toISOString(), ...extra });

/** Why an account has no quota for this family now, or null. */
function noQuota(pool, name, family, now) {
  const cooling = activeCooldown(pool, name, family, now);
  const exhausted = exhaustedSnapshot(pool, name, family, now);
  return cooling || exhausted ? { family, retry_at: cooling?.retry_at || exhausted.reset_at } : null;
}

/** Why a named start cannot have this account's credential, or null. */
function namedRefusal(pool, name) {
  const account = findAccount(pool, name);
  if (account?.disabled) return `account ${name} is disabled (accounts enable ${name})`;
  if (account && (account.auth_error_at || !hasTokenFile(accountHome(name)))) {
    return `account ${name} needs login (accounts login ${name})`;
  }
  return holdRefusal(pool, name, null, process.pid, Date.now())?.message || null;
}

/** Why no account can lend the shared session a credential. */
function noLenderMessage(pool, family, now) {
  const rows = pool.accounts.map((a) => {
    const q = noQuota(pool, a.name, family, now);
    const state = q ? `no ${family} quota until ${q.retry_at}` : accountState(pool, a, now);
    return `  ${a.name}: ${state}`;
  });
  return `no pool account is idle with ${family} quota to lend the shared session a credential:\n${rows.join('\n')}\n` +
    'Wait for a busy account, pass --model with another family, or name an account with `start <name>`.';
}

const sharedPids = (pool) => pool.leases.filter((l) => l.shared).map((l) => l.pid).join(', ');

/** Why a start cannot join the running shared session: it wants another
 *  account, or the session's credential has no quota for the family. The
 *  shared HOME holds one credential at a time. */
function joinRefusal(pool, wanted, cooling) {
  const running = `the running shared session (agy-crew pid ${sharedPids(pool)}) uses account ${pool.shared.account}`;
  const why = wanted ? '' : `, which has no ${cooling.family} quota until ${cooling.retry_at}`;
  return `${running}${why}.\nThe shared home holds one credential at a time: exit every shared agy, then start again` +
    (wanted ? ` to use ${wanted}.` : ' so an account with quota is picked.');
}

/** Run agy interactively in this directory in the shared HOME, which belongs
 *  to no account, so its conversations stay put whichever account lends the
 *  credential. The lender is <name> when given, otherwise an idle account with
 *  quota for the family; it is held for the whole session (the same lease as
 *  `accounts hold`, owned by this process), so background runs stay off it and
 *  its token is never swapped by a loan meanwhile. A start while a shared
 *  session runs joins it on the same credential, since the HOME has room for
 *  only one; the credential goes back when the last of them exits. */
async function startShared(wanted, family, agyArgs, deps, homeFlag = null) {
  const outcome = updatePool((pool) => {
    if (!pool.accounts.length) return { refused: `No pool accounts yet. Add one with \`${PRODUCT} accounts login <name>\`` };
    const now = Date.now();
    const joined = !!pool.shared;
    let name;
    if (joined) {
      name = pool.shared.account;
      if (wanted && wanted !== name) {
        return { refused: findAccount(pool, wanted) ? joinRefusal(pool, wanted) : `unknown account "${wanted}" (see \`accounts list\`)` };
      }
      const cooling = wanted ? null : noQuota(pool, name, family, now);
      if (cooling) return { refused: joinRefusal(pool, null, cooling) };
    } else if (wanted) {
      const refused = namedRefusal(pool, wanted);
      if (refused) return { refused };
      name = wanted;
    } else {
      name = chooseLender(pool, { family, now });
      if (!name) return { refused: noLenderMessage(pool, family, now) };
    }
    const account = findAccount(pool, name);
    let sessionHome = pool.shared?.home || sharedHome();
    if (!joined) {
      sessionHome = (homeFlag || startHomeMode(pool)) === 'real' ? realHome() : sharedHome();
      const backups = beginSharedFiles(name, sessionHome);
      pool.shared = { account: name, email: account.email || null, started_at: new Date(now).toISOString(),
        ...(backups.length ? { home: sessionHome, backups } : {}) };
    }
    const hold = holdRecord(name, { shared: true });
    pool.leases.push(hold);
    account.last_used_at = hold.started_at;
    return { hold, name, email: account.email, joined, sessionHome, cooling: wanted ? noQuota(pool, name, family, now) : null };
  });
  if (outcome.refused) throw new PoolError(outcome.refused);
  const { hold, name, email, joined, cooling, sessionHome: home } = outcome;
  const real = home !== sharedHome();
  if (!real) seedSettings(home, deps.liveSettings);
  const who = `account ${name}${email ? ` <${email}>` : ''}`;
  process.stderr.write(joined
    ? `${PRODUCT}: joining the running shared session, which uses ${who}\n`
    : `${PRODUCT}: ${real ? `real home (${home})` : 'shared home'}, credential from ${who}\n`);
  if (cooling) process.stderr.write(`${PRODUCT}: note: account ${name} has no ${cooling.family} quota until ${cooling.retry_at}\n`);
  const launch = statusLineLaunch(home, agyArgs, name);
  return runInteractive(home, launch.args, deps,
    () => updatePool((pool) => { pool.leases = pool.leases.filter((l) => l.id !== hold.id); settleShared(pool); }), launch.env);
}

const STATUSLINE_TAP_URL = new URL('./statusline.mjs', import.meta.url).href;
const STATUSLINE_TAP = fileURLToPath(STATUSLINE_TAP_URL);

/** One word of a POSIX shell command line. */
function posixShellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** True when `word` passes through Windows cmd.exe intact without quotes. */
function isWinBareSafe(word) {
  return word.length > 0 && !/[\s"&|<>()^%!;,=]/.test(word);
}

/** Build the statusLine command and any extra environment needed to run the
 *  tap. On Windows agy runs `statusLine.command` via Go's exec.Command("cmd",
 *  "/c", command), whose EscapeArg turns any `"` into `\"` — which cmd.exe
 *  does not unescape. Avoid double quotes altogether on Windows: resolve Node
 *  via PATH when its path cannot stand bare, and load the tap via
 *  AGY_CREW_STATUSLINE_TAP when its path cannot. */
export function statusLineTapCommand({
  platform = process.platform,
  execPath = process.execPath,
  tapPath = STATUSLINE_TAP,
  tapUrl = STATUSLINE_TAP_URL,
  env = process.env,
} = {}) {
  if (platform !== 'win32') {
    return { command: `${posixShellWord(execPath)} ${posixShellWord(tapPath)}`, env: {} };
  }
  const extraEnv = {};
  let nodeCmd = execPath;
  if (!isWinBareSafe(execPath)) {
    const base = path.win32.basename(execPath);
    const dir = path.win32.dirname(execPath);
    nodeCmd = isWinBareSafe(base) ? base : 'node';
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    const current = env[pathKey] || '';
    const norm = (p) => p.trim().replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '').toLowerCase();
    const want = norm(dir);
    const present = current.split(';').some((entry) => entry && norm(entry) === want);
    if (want && !present) extraEnv[pathKey] = current ? `${dir};${current}` : dir;
  }
  if (isWinBareSafe(tapPath)) {
    return { command: `${nodeCmd} ${tapPath}`, env: extraEnv };
  }
  extraEnv.AGY_CREW_STATUSLINE_TAP = tapUrl;
  return { command: `${nodeCmd} -e import(process.env.AGY_CREW_STATUSLINE_TAP)`, env: extraEnv };
}

/** The value of agy's own --settings in `args`: { index, count, value } or null. */
function settingsArg(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--settings') return { index: i, count: 2, value: args[i + 1] ?? '' };
    if (args[i].startsWith('--settings=')) return { index: i, count: 1, value: args[i].slice('--settings='.length) };
  }
  return null;
}

/** agy's `--settings` takes a JSON object inline or a file holding one. */
function readSettingsValue(value) {
  const text = value.trim().startsWith('{') ? value : fs.readFileSync(value, 'utf8');
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  return parsed;
}

/** How `start` puts its status line in front of the user's: agy arguments
 *  and environment for the session. The user's statusLine (from their own
 *  --settings after --, else the session HOME's settings.json) moves into
 *  AGY_CREW_STATUSLINE_NEXT and companion/statusline.mjs takes its place
 *  through --settings, which agy layers over settings.json for this session
 *  only: no settings file is written, so any status line tool keeps working
 *  and installs or updates as usual. With none, agy's built-in line is
 *  stacked under the tap, which prints nothing. Left alone when the user's
 *  status line is not a command, when their --settings cannot be read, or
 *  with AGY_CREW_STATUSLINE=0. */
export function statusLineLaunch(home, agyArgs, account, env = process.env) {
  const untouched = { args: agyArgs, env: {} };
  if (env.AGY_CREW_STATUSLINE === '0') return untouched;
  const given = settingsArg(agyArgs);
  let overlay = {};
  if (given) {
    try { overlay = readSettingsValue(given.value); } catch { return untouched; }
  }
  let file = {};
  try { file = JSON.parse(fs.readFileSync(accountSettingsPath(home), 'utf8')) || {}; } catch { /* no settings yet */ }
  const next = 'statusLine' in overlay ? overlay.statusLine : file.statusLine;
  const hasNext = !!next && typeof next.command === 'string' && next.command.trim() !== '';
  if (next && next.type && next.type !== 'command') return untouched;
  const tapCmd = statusLineTapCommand({ env });
  const tap = { ...(hasNext ? next : {}), type: 'command',
    command: tapCmd.command,
    stack_with_default: hasNext ? next.stack_with_default ?? false : true };
  const rest = given ? [...agyArgs.slice(0, given.index), ...agyArgs.slice(given.index + given.count)] : agyArgs;
  return { args: ['--settings', JSON.stringify({ ...overlay, statusLine: tap }), ...rest],
    env: { ...tapCmd.env, AGY_CREW_STATUSLINE_ACCOUNT: account, ...(hasNext ? { AGY_CREW_STATUSLINE_NEXT: JSON.stringify(next) } : {}) } };
}

/** agy with the terminal attached, in the current directory; release() runs
 *  when it exits. Resolves to agy's exit code. */
async function runInteractive(home, agyArgs, { agyCommand }, release, extraEnv = {}) {
  // agy owns the terminal: Ctrl+C reaches it through the process group, so this
  // process only waits; other signals are passed on.
  const ignore = () => {};
  const forward = (signal) => { try { child.kill(signal); } catch {} };
  let child;
  process.on('SIGINT', ignore);
  for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, forward);
  try {
    const agy = agyCommand(agyArgs);
    child = spawn(agy.cmd, agy.args, { cwd: process.cwd(), env: { ...accountEnv(home), ...extraEnv }, stdio: 'inherit', windowsHide: true });
    return await new Promise((resolve, reject) => {
      child.on('error', (error) => reject(new PoolError(`failed to launch agy: ${error.message}`)));
      child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + (os.constants.signals[signal] || 0) : 1)));
    });
  } finally {
    process.off('SIGINT', ignore);
    for (const s of ['SIGTERM', 'SIGHUP']) process.off(s, forward);
    release();
  }
}

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

/** Progress of `refresh` on stderr, so stdout stays the table or JSON.
 *  Only a terminal gets anything: one line that rewrites itself, saying which
 *  account is being asked and for how long (the clock restarts for each
 *  account and turns yellow, then red, as it nears the timeout). It is erased
 *  when the run ends; failures show in the table instead. */
export function refreshProgress(total, { retry = false, stream = process.stderr } = {}) {
  const noop = () => {};
  const silent = { stage: noop, done: noop, skip: noop, trip: noop, finish: noop };
  if (!total || !stream.isTTY) return silent;
  const color = !process.env.NO_COLOR;
  const paint = (tone, text) => (color && tone ? `\x1b[${tone === 'r' ? 31 : tone === 'y' ? 33 : 2}m${text}\x1b[0m` : text);
  const limit = usageTimeoutMs();
  let current = null, finished = 0, failed = 0, frame = 0;
  const clear = () => stream.write('\r\x1b[K');
  const draw = () => {
    if (!current) return;
    const elapsed = Date.now() - current.started;
    const tone = elapsed >= limit * 0.8 ? 'r' : elapsed >= limit * 0.5 ? 'y' : '';
    const head = `${finished + 1}/${total}  `;
    const tail = ` · ${seconds(elapsed)}${retry ? '  retry' : ''}${failed ? `  !${failed}` : ''}`;
    const room = Math.max(4, (stream.columns || 120) - 1 - 2 - head.length - tail.length); // a wrapped line could not be erased
    const name = current.name.length > room ? `${current.name.slice(0, room - 1)}…` : current.name;
    const line = `${paint(tone, SPINNER[frame++ % SPINNER.length])} ${head}${name} · ${paint(tone, seconds(elapsed))}` +
      paint('dim', retry ? '  retry' : '') + (failed ? paint('r', `  !${failed}`) : '');
    clear();
    stream.write(line);
  };
  const timer = setInterval(draw, 100);
  return {
    stage(name) {
      current = { name, started: current?.name === name ? current.started : Date.now() };
      draw();
    },
    done(_name, snapshot) { current = null; finished++; if (snapshot.error) failed++; },
    skip() { finished++; },
    trip: noop,
    finish() { clearInterval(timer); clear(); },
  };
}

export async function cmdRefresh(opts, deps) {
  const pool = currentPool();
  const names = [...new Set(opts._)];
  for (const name of names) requireAccount(pool, name);
  const targets = names.length ? names : pool.accounts.map((a) => a.name);
  const plan = planRefresh(pool, targets, { explicit: names.length > 0, all: Boolean(opts.all) });
  let tripped = null;
  let interrupted = false;
  if (plan.targets.length) {
    const progress = refreshProgress(plan.targets.length, { retry: plan.retry });
    const abort = new AbortController();
    const onInterrupt = () => abort.abort();
    process.once('SIGINT', onInterrupt);
    try {
      ({ tripped, aborted: interrupted } = await refreshQuotas(plan.targets, deps, progress, { signal: abort.signal, explicit: names.length > 0 }));
    } finally {
      process.off('SIGINT', onInterrupt);
      progress.finish();
    }
  }
  const latest = currentPool();
  const now = Date.now();
  const rows = targets.map((name) => ({ name, snapshot: latest.quota[name] || null,
    cooldowns: Object.entries(latest.cooldowns).filter(([k, c]) => k.startsWith(`${name}|`) && Date.parse(c.retry_at) > now)
      .map(([k, c]) => ({ family: k.split('|')[1], retry_at: c.retry_at })) }));
  if (interrupted) process.exitCode = 130;
  if (opts.json) return printJson({ accounts: rows });
  if (!rows.length) return out('No pool accounts. Add one with `accounts login <name>`.');
  const table = quotaTableOptions(false);
  const lines = renderQuotaTable(quotaEntries(latest, rows.map((r) => ({ name: r.name, snapshot: r.snapshot }))), now, table);
  if (!plan.targets.length) {
    const note = `all accounts up to date · run \`${PRODUCT} refresh --all\` to force`;
    lines.push('', table.color ? `\x1b[2m${note}\x1b[0m` : note);
  }
  lines.push(...renderTripNote(tripped, table.color));
  const cooling = rows.flatMap((r) => r.cooldowns.map((c) => ({ name: r.name, ...c })));
  if (cooling.length) lines.push('', ...renderCooldowns(cooling, now, { color: quotaTableOptions().color }));
  out(lines.join('\n'));
}

/** `_quota-after-use <name> <since>` (internal, detached): one `/usage` for
 *  the account whose credential a finished job or an ended hold used, so the
 *  pool learns what that use cost. Skipped when the account is gone, disabled or signed out, or
 *  a refresh since the job ended already has data. Waits its turn behind any
 *  other refresh; never prints. */
export async function refreshAfterUse(name, since, deps) {
  const pool = poolExists() ? loadPool() : null;
  const account = pool && findAccount(pool, name);
  if (!account || account.disabled || account.auth_error_at) return;
  const fresh = (p) => {
    const snap = p.quota?.[name];
    return !!snap && !snap.error && snap.source !== 'statusline' && Date.parse(snap.refreshed_at) >= Date.parse(since);
  };
  if (fresh(pool)) return;
  await refreshQuotas([name], { ...deps, skipIf: () => fresh(loadPool()) }, {}, { explicit: true });
}

/** settings.json of every pool account, for `setup --apply`. */
export function poolSettingsFiles() {
  const files = loadPool().accounts.map((a) => ({ name: a.name, file: accountSettingsPath(accountHome(a.name)) }));
  if (fs.existsSync(sharedHome())) files.push({ name: 'shared home', file: accountSettingsPath(sharedHome()) });
  return files;
}

/** deps: { agyCommand, liveSettings } injected by the companion (avoids an import cycle). */
export async function cmdAccounts(opts, deps) {
  const sub = opts._[0];
  switch (sub) {
    case 'list': return cmdList(opts);
    case 'login': return cmdLogin(opts, deps);
    case 'import': return cmdImport(opts);
    case 'remove': return cmdRemove(opts);
    case 'rename': return cmdRename(opts);
    case 'refresh-email': return cmdRefreshEmail(opts);
    case 'enable': return cmdToggle(opts, false);
    case 'disable': return cmdToggle(opts, true);
    case 'parallel': return cmdParallel(opts);
    case 'start-home': return cmdStartHome(opts);
    case 'cooldown': return cmdCooldown(opts);
    case 'hold': return cmdHold(opts);
    default:
      throw new PoolError('usage: accounts <list|login|import|remove|rename|refresh-email|enable|disable|parallel|start-home|cooldown|hold> ...\n' +
        '  accounts list [--json]\n  accounts login <name>\n  accounts import <name> --home <dir>\n' +
        '  accounts remove <name> [--yes]\n  accounts rename <old> <new>\n  accounts refresh-email [<name>...] [--json]\n  accounts enable|disable <name>\n' +
        '  accounts parallel <name> [<n>]\n  accounts start-home [shared|real]\n' +
        '  accounts cooldown clear <name> [--family <f>]\n  accounts cooldown record <name> --family <f> --retry-at <time>\n' +
        '  accounts hold acquire <name> --pid <pid> [--family <f>] [--json]\n  accounts hold release <id> [--json]');
  }
}
