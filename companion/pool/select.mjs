import fs from 'node:fs';
import { MODEL_MISS_TTL_MS, accountHome, tokenPath } from './state.mjs';
import { accountInLoan } from './loans.mjs';
import { cooldownKey, quotaPool } from './results.mjs';

export const findAccount = (pool, name) => pool.accounts.find((a) => a.name === name) || null;
export const leasesOn = (pool, name) => pool.leases.filter((l) => l.account === name);
/** A hold means a process outside agy-crew is using the account's credential. */
export const holdOn = (pool, name) => pool.leases.find((l) => l.account === name && l.role === 'hold') || null;
const defaultHasToken = (name) => fs.existsSync(tokenPath(accountHome(name)));

/** How many concurrent agent-dispatched runs an account accepts; unset means one. */
export const DEFAULT_PARALLEL = 1;
export const parallelOf = (account) =>
  (Number.isInteger(account?.parallel) && account.parallel > 0 ? account.parallel : DEFAULT_PARALLEL);

/** True when the account cannot take another run: a lent credential is always
 *  exclusive, and otherwise its parallel limit decides. */
const atParallel = (pool, name) => {
  if (accountInLoan(pool, name)) return true;
  const account = findAccount(pool, name);
  return leasesOn(pool, name).length >= parallelOf(account);
};

/** agy rejected this model family on this account within the last day. */
export function modelMissing(pool, name, family, now) {
  const m = pool.model_misses?.[`${name}|${family}`];
  return m && now - Date.parse(m.recorded_at) < MODEL_MISS_TTL_MS ? m : null;
}

export function activeCooldown(pool, name, family, now) {
  const c = pool.cooldowns[cooldownKey(name, family)];
  return c && Date.parse(c.retry_at) > now ? c : null;
}

/** Cloud Code snapshot says a window of this family's quota pool is empty and not yet reset. */
export function exhaustedSnapshot(pool, name, family, now) {
  const group = pool.quota?.[name]?.pools?.[quotaPool(family)];
  if (!group) return null;
  for (const window of ['short', 'weekly']) {
    const w = group[window];
    if (w && w.remaining === 0 && Date.parse(w.reset_at) > now) return w;
  }
  return null;
}

/** Smallest known remaining fraction across windows, or null when unknown. */
function knownRemaining(pool, name, family) {
  const group = pool.quota?.[name]?.pools?.[quotaPool(family)];
  const values = ['short', 'weekly'].map((w) => group?.[w]?.remaining).filter((v) => typeof v === 'number');
  return values.length ? Math.min(...values) : null;
}

function usable(pool, a, family, now, hasToken) {
  return !a.disabled && !a.auth_error_at && hasToken(a.name) && !holdOn(pool, a.name) &&
    !activeCooldown(pool, a.name, family, now) && !exhaustedSnapshot(pool, a.name, family, now);
}

// Remaining quota counts in 5% steps: accounts that are about equally full
// rotate by least recent use instead of the fullest one winning every time.
const QUOTA_STEPS = 20;
const quotaBucket = (remaining) => (remaining === null ? -1 : Math.round(remaining * QUOTA_STEPS));

// fewer leases, then more known quota (unknown after known > 0), then least recently used, then insertion order
function rank(pool, family, withLeases) {
  return (a, b) => {
    if (withLeases) {
      const d = leasesOn(pool, a.name).length - leasesOn(pool, b.name).length;
      if (d) return d;
    }
    const ra = quotaBucket(knownRemaining(pool, a.name, family));
    const rb = quotaBucket(knownRemaining(pool, b.name, family));
    if (ra !== rb) return rb - ra;
    const ua = a.last_used_at || '', ub = b.last_used_at || '';
    if (ua !== ub) return ua < ub ? -1 : 1;
    return pool.accounts.indexOf(a) - pool.accounts.indexOf(b);
  };
}

const unavailableCooldown = (c) => c?.reason === 'upstream_unavailable';

/** Why an account cannot take another run now, naming the remedy. */
function parallelMessage(pool, name) {
  if (accountInLoan(pool, name)) {
    return `account ${name} is part of a credential loan (a lent credential supports one run only); wait for the loan to finish`;
  }
  const account = findAccount(pool, name);
  const cap = parallelOf(account);
  return `account ${name} is at its concurrency limit (${leasesOn(pool, name).length}/${cap} slot(s) in use). ` +
    `Wait for one to finish, or raise the limit with \`accounts parallel ${name} <n>\`.`;
}

function coolingError(pool, accounts, family, now) {
  const rows = accounts.map((a) => {
    const c = activeCooldown(pool, a.name, family, now);
    const s = exhaustedSnapshot(pool, a.name, family, now);
    return { name: a.name, at: c?.retry_at || s?.reset_at || null, capacity: unavailableCooldown(c) && !s };
  });
  const times = rows.map((r) => r.at).filter(Boolean).sort();
  const detail = rows.map((r) => `  ${r.name}: ${r.at ? `retry after ${r.at}` : 'unavailable'}`).join('\n');
  const capacity = rows.every((r) => r.capacity);
  const reason = capacity ? 'upstream_unavailable' : 'quota_exhausted';
  const intro = capacity
    ? `every pool account recently got ${family} unavailable upstream (503, upstream_unavailable).`
    : `every pool account is out of ${family} quota (quota_exhausted).`;
  return { error: { reason, retry_at: times[0] || null,
    message: `${intro}\n${detail}\nUse \`--account live\` (your own agy login) or another model family.` } };
}

/** Pick the account for a run. Pure: callers add the lease. Returns
 *  { account, auto?, needsLoan?, retry_at? } or { error: { message, reason?, retry_at? } }. */
export function chooseAccount(pool, { requested = 'auto', family, conversation = null, conversationAccount = null, now = Date.now(), hasToken = defaultHasToken }) {
  const explicit = requested && requested !== 'auto';
  if (conversationAccount) {
    if (explicit && requested !== conversationAccount) {
      return { error: { message: `conversation ${conversation} belongs to account ${conversationAccount}; --account ${requested} cannot continue it` } };
    }
    if (conversationAccount === 'live') return { account: 'live' };
    const a = findAccount(pool, conversationAccount);
    if (!a) return { error: { message: `conversation ${conversation} belongs to account ${conversationAccount}, which no longer exists` } };
    if (a.disabled) return { error: { message: `conversation ${conversation} belongs to account ${a.name}, which is disabled (accounts enable ${a.name})` } };
    if (a.auth_error_at || !hasToken(a.name)) return { error: { message: `conversation ${conversation} belongs to account ${a.name}, which needs login (accounts login ${a.name})` } };
    if (holdOn(pool, a.name)) return { account: a.name, needsLoan: true, retry_at: null, reason: 'held' };
    if (atParallel(pool, a.name)) return { error: { reason: 'busy', message: parallelMessage(pool, a.name) } };
    const c = activeCooldown(pool, a.name, family, now);
    if (c) return { account: a.name, needsLoan: true, retry_at: c.retry_at, reason: c.reason || 'quota_exhausted' };
    return { account: a.name };
  }
  if (requested === 'live') return { account: 'live' };
  if (explicit) {
    const a = findAccount(pool, requested);
    if (!a) return { error: { message: `unknown account "${requested}" (see \`accounts list\`)` } };
    if (a.disabled) return { error: { message: `account ${a.name} is disabled (accounts enable ${a.name})` } };
    if (a.auth_error_at || !hasToken(a.name)) return { error: { message: `account ${a.name} needs login (accounts login ${a.name})` } };
    if (holdOn(pool, a.name)) return { error: { reason: 'held', message: `account ${a.name} is held by another process. Use \`--account auto\` or another account.` } };
    if (atParallel(pool, a.name)) return { error: { reason: 'busy', message: parallelMessage(pool, a.name) } };
    const c = activeCooldown(pool, a.name, family, now);
    if (c) {
      const why = unavailableCooldown(c) ? `was unavailable upstream (503) for ${family}; retry after` : `has no ${family} quota until`;
      return { error: { reason: c.reason || 'quota_exhausted', retry_at: c.retry_at,
        message: `account ${a.name} ${why} ${c.retry_at}. Use \`--account auto\`, another account, or another model family.` } };
    }
    return { account: a.name };
  }
  const enabled = pool.accounts.filter((a) => !a.disabled);
  if (!enabled.length) return { account: 'live' };
  const lacks = (a) => !!modelMissing(pool, a.name, family, now);
  const candidates = enabled.filter((a) => !lacks(a) && usable(pool, a, family, now, hasToken) && !atParallel(pool, a.name));
  if (!candidates.length) {
    const blocked = enabled.filter((a) => !lacks(a) && usable(pool, a, family, now, hasToken) && atParallel(pool, a.name));
    if (blocked.length) {
      const rows = blocked.map((a) => accountInLoan(pool, a.name)
        ? `  ${a.name}: credential on loan, one run only`
        : `  ${a.name}: ${leasesOn(pool, a.name).length}/${parallelOf(a)} slot(s) in use`);
      return { error: { reason: 'busy',
        message: `every usable pool account is busy:\n${rows.join('\n')}\n` +
          'Wait for a run or loan to finish, or raise a limit with `accounts parallel <name> <n>`.' } };
    }
    const cooling = enabled.filter((a) => !lacks(a) && (activeCooldown(pool, a.name, family, now) || exhaustedSnapshot(pool, a.name, family, now)));
    if (cooling.length) return coolingError(pool, cooling, family, now);
    const lacking = enabled.filter(lacks);
    if (lacking.length) {
      return { error: { reason: 'model_unavailable',
        message: `no pool account offers ${family}: agy rejected it on ${lacking.map((a) => a.name).join(', ')} in the last day. ` +
          'Choose another model (gemini-4-hydrogen is on every plan), or name an account with `--account <name>` to try it again.' } };
    }
    return { error: { message: 'no pool account is ready: each enabled account needs login (see `accounts list`)' } };
  }
  candidates.sort(rank(pool, family, true));
  return { account: candidates[0].name, auto: true };
}

/** An idle account that can lend its credential to a borrower. */
export function chooseLender(pool, { family, exclude = [], now = Date.now(), hasToken = defaultHasToken }) {
  const inLoan = new Set(pool.loans.flatMap((l) => [l.borrower, l.lender]));
  const candidates = pool.accounts.filter((a) => !exclude.includes(a.name) && !inLoan.has(a.name) &&
    leasesOn(pool, a.name).length === 0 && usable(pool, a, family, now, hasToken));
  candidates.sort(rank(pool, family, false));
  return candidates[0]?.name || null;
}

