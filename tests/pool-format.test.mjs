import test from 'node:test';
import assert from 'node:assert/strict';
import { run, sandbox } from './helpers.mjs';
import { FAMILY, seedPool } from './pool-helpers.mjs';
import { formatDuration, formatRelative, formatClock, formatWindow, formatShort, formatLast, orderedPools, renderTable, renderQuotaTable, renderTripNote, renderCooldowns } from '../companion/pool/format.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 9, 11, 12, 0, 0).getTime(); // local noon

test('durations and relative times use the compact forms', () => {
  assert.equal(formatDuration(0), '<1m');
  assert.equal(formatDuration(59_999), '<1m');
  assert.equal(formatDuration(12 * MIN), '12m');
  assert.equal(formatDuration(HOUR + 2 * MIN), '1h02m');
  assert.equal(formatDuration(4 * HOUR + 12 * MIN), '4h12m');
  assert.equal(formatDuration(23 * HOUR + 59 * MIN), '23h59m');
  assert.equal(formatDuration(27 * HOUR), '1d 3h');
  assert.equal(formatDuration(6 * 24 * HOUR + 2 * HOUR), '6d 2h');
  assert.equal(formatRelative(-9 * MIN), '9m ago');
  assert.equal(formatRelative(4 * HOUR + 12 * MIN), 'in 4h12m');
  assert.equal(formatRelative(-5000), '<1m ago');
});

test('clock is HH:MM today and MM-DD HH:MM otherwise (local time)', () => {
  assert.equal(formatClock(new Date(2026, 9, 11, 15, 5), NOW), '15:05');
  assert.equal(formatClock(new Date(2026, 9, 12, 10, 40), NOW), '10-12 10:40');
  assert.equal(formatClock(new Date(2026, 9, 10, 23, 59), NOW), '10-10 23:59');
});

test('window cells show percent, reset, or stale data', () => {
  const at = (ms) => new Date(NOW + ms).toISOString();
  assert.match(formatWindow({ remaining: 0.994, reset_at: at(4 * HOUR + 12 * MIN) }, NOW), /^99%  resets in 4h12m \(/);
  assert.equal(formatWindow({ remaining: 1, reset_at: null }, NOW, 4), '100%');
  assert.equal(formatWindow({ remaining: 0.5, reset_at: at(-HOUR) }, NOW, 3), '50%  reset since refresh');
  assert.equal(formatWindow({ remaining: 0.07 }, NOW, 3), ' 7%');
  assert.equal(formatWindow(undefined, NOW), '');
});

test('pools are ordered gemini, other, then alphabetically', () => {
  assert.deepEqual(orderedPools(['zeta', 'other', 'alpha', 'gemini']), ['gemini', 'other', 'alpha', 'zeta']);
});

test('tables pad by content, never leave trailing spaces, and message rows do not widen columns', () => {
  const lines = renderTable(['A', 'BB', 'C'], [['xxxx', 'y', ''], { lead: ['k'], text: 'a long message that spans' }]);
  assert.deepEqual(lines, ['A     BB  C', 'xxxx  y', 'k     a long message that spans']);
  assert.ok(lines.every((l) => l === l.trimEnd()));
});

test('short times have no decimals: minutes, hours, then days', () => {
  assert.equal(formatShort(40 * MIN), '40m');
  assert.equal(formatShort(10_000), '1m');
  assert.equal(formatShort(59.6 * MIN), '1h');
  assert.equal(formatShort(1.7 * HOUR), '2h');
  assert.equal(formatShort(23.4 * HOUR), '23h');
  assert.equal(formatShort(23.6 * HOUR), '1d');
  assert.equal(formatShort(110 * HOUR), '5d');
  assert.equal(formatLast(null, NOW), '-');
  assert.equal(formatLast(new Date(NOW - 20_000).toISOString(), NOW), 'now');
  assert.equal(formatLast(new Date(NOW - 3 * HOUR).toISOString(), NOW), '3h');
});

const iso = (ms) => new Date(NOW + ms).toISOString();
const win = (remaining, ms) => ({ remaining, reset_at: iso(ms) });
const snap = (pools, ago = 0, extra = {}) => ({ refreshed_at: iso(-ago), error: null, pools, ...extra });
const strip = (lines) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
/** The account name of a wide row: after the 2-column marker and the LAST column. */
const nameOf = (line) => /^.{2}\S+(?: ago| use)?\s+(\S+)/.exec(line)[1];

test('wide quota table: LAST, then the name against its quota; lines for windows, full ones only a dim line', () => {
  const lines = renderQuotaTable([
    { name: 'a', last_used_at: iso(-2 * HOUR), snapshot: snap({
      gemini: { short: win(0.71, 1.7 * HOUR), weekly: win(0.13, 110 * HOUR) },
      other: { short: win(1, HOUR), weekly: win(0.27, 120 * HOUR) } }) },
    { name: 'bb', last_used_at: null, snapshot: snap({ gemini: { short: win(0.97, HOUR), weekly: win(0.5, 2 * HOUR) } }) },
  ], NOW);
  assert.ok(lines.every((l) => l === l.trimEnd() && l.length < 80), 'under 80 columns, no trailing spaces');
  assert.match(lines[0], /^ {2}LAST +GEMINI 5H +7D +CLAUDE 5H +7D$/);
  assert.match(lines[1], /^ {2}2h {3}a {4}━━━╸─ 71%  2h  ╸──── 13%  5d  ━━━━━ {10}━──── 27%  5d$/);
  assert.match(lines[2], /^ {2}- {4}bb {3}━━━━╸ 97%  1h  ━━╸── 50%  2h {6}- {14}-$/);
  assert.equal(lines[0].indexOf('GEMINI'), lines[1].indexOf('━'), 'headings sit over their cells');
  assert.equal(lines.length, 3, 'nothing cached long enough to warrant a hint');
});

test('quota table orders by tier (paid, gemini only, gemini 7D only), then gemini left, then claude; trouble below; list order kept', () => {
  const names = (opts, extra = []) => strip(renderQuotaTable([
    { name: 'low', snapshot: snap({ gemini: { short: win(0.9, HOUR), weekly: win(0.1, HOUR) } }) },
    { name: 'none', snapshot: snap({}) },
    { name: 'claude', snapshot: snap({ gemini: { short: win(0.2, HOUR), weekly: win(0.9, HOUR) }, other: { short: win(0.7, HOUR), weekly: win(0.6, HOUR) } }) },
    { name: 'high', snapshot: snap({ gemini: { short: win(0.8, HOUR), weekly: win(0.95, HOUR) } }) },
    { name: 'past', snapshot: snap({ gemini: { short: win(0, -HOUR), weekly: win(0.3, HOUR) } }) },
    { name: 'free', snapshot: snap({ gemini: { weekly: win(1, HOUR) } }) },
    { name: 'paid2', snapshot: snap({ gemini: { short: win(0.9, HOUR), weekly: win(0.2, HOUR) }, other: { short: win(1, HOUR), weekly: win(1, HOUR) } }) },
    { name: 'paid3', snapshot: snap({ gemini: { short: win(0.2, HOUR), weekly: win(0.9, HOUR) }, other: { short: win(0.1, HOUR), weekly: win(1, HOUR) } }) },
    ...extra,
  ], NOW, opts)).slice(1).filter((l) => l.trim()).map(nameOf);
  assert.deepEqual(names({}).slice(0, 8), ['paid2', 'claude', 'paid3', 'high', 'past', 'low', 'free', 'none'],
    'paid by gemini then claude; gemini only by gemini; then gemini 7D only and no numbers at all');
  assert.deepEqual(names({ sink: false }).slice(0, 5), ['low', 'none', 'claude', 'high', 'past'], 'accounts list keeps the account order');
  const failed = { name: 'bad', snapshot: { ...snap({}), error: 'x', error_kind: 'timeout', last_good: { refreshed_at: iso(-HOUR), pools: { gemini: { short: win(1, HOUR), weekly: win(1, HOUR) } } } } };
  assert.equal(names({}, [failed])[8], 'bad', 'a failed account stays below even with the most headroom');
});

test('quota windows: half strokes per 10%, never a full line below 100%, reset passed counts as full, colours by level', () => {
  const row = (remaining, reset = HOUR) => strip(renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(remaining, reset), weekly: win(1, HOUR) } }) }], NOW))[1];
  assert.match(row(0.04), /─────  4%  1h/);
  assert.match(row(0.13), /╸──── 13%  1h/);
  assert.match(row(0.99), /━━━━╸ 99%  1h/);
  assert.match(row(0), /─────  0%  1h/);
  assert.match(row(0.2, -HOUR), / {4}━━━━━ {10}━━━━━ /, 'a window past its reset is shown full');
  const colored = renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.04, HOUR), weekly: win(0.2, HOUR) } }) }], NOW, { color: true });
  assert.ok(colored[1].includes('\x1b[31m  4%\x1b[0m'), 'under 10% is red');
  assert.ok(colored[1].includes('\x1b[33m 20%\x1b[0m'), '10-24% is yellow');
  const green = renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.5, HOUR), weekly: win(0.49, HOUR) } }) }], NOW, { color: true })[1];
  assert.ok(green.includes('\x1b[32m 50%\x1b[0m'), '50% and up is green');
  assert.ok(green.includes(' 49%') && !green.includes('\x1b[32m 49%'), '25-49% is plain');
  const full = renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(1, HOUR), weekly: win(1, HOUR) } }) }], NOW, { color: true })[1];
  assert.ok(full.includes('\x1b[2;32m━━━━━\x1b[0m'), 'a full window is a dim green line');
  assert.ok(!renderQuotaTable([{ name: 'a', snapshot: snap({}) }], NOW).join('\n').includes('\x1b'), 'no colour unless asked');
});

test('failed and unreached accounts keep their last data, show its age in LAST, and sink below the healthy ones', () => {
  const good = snap({ gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } });
  const lines = strip(renderQuotaTable([
    { name: 'bad', last_used_at: iso(-HOUR), snapshot: { refreshed_at: iso(0), pools: {}, error: 'auth', error_kind: 'auth',
      last_good: { refreshed_at: iso(-3 * HOUR), pools: good.pools } } },
    { name: 'ok', last_used_at: iso(-2 * HOUR), snapshot: good },
    { name: 'held', last_used_at: iso(-HOUR), pending: true, snapshot: snap(good.pools, 30 * MIN) },
    { name: 'loan', last_used_at: iso(-HOUR), busy: true, snapshot: good },
    { name: 'none', snapshot: { refreshed_at: iso(0), pools: {}, error: 'x', error_kind: 'timeout' } },
  ], NOW));
  const names = lines.slice(1, 6).map(nameOf);
  assert.deepEqual(names, ['ok', 'loan', 'bad', 'held', 'none'], 'only trouble moves, in its original order');
  assert.match(lines[1], /^ {2}2h +ok +━━╸/);
  assert.match(lines[2], /^~ in use +loan +━━╸/);
  assert.match(lines[3], /^! 3h ago +bad +━━╸──/);
  assert.match(lines[4], /^! 30m ago held +━━╸/);
  assert.match(lines[5], /^! - +none +no data$/);
  const tail = lines.slice(6).filter(Boolean);
  assert.deepEqual(tail, ['! bad  expired · run accounts login bad', '! none  timeout']);
});

test('an account an interactive start holds is marked * and keeps its place even when its refresh failed', () => {
  const good = snap({ gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } });
  const failed = { refreshed_at: iso(0), pools: {}, error: 'x', error_kind: 'timeout', last_good: { refreshed_at: iso(-HOUR), pools: good.pools } };
  const lines = strip(renderQuotaTable([
    { name: 'held-ok', held: true, snapshot: good },
    { name: 'held-bad', held: true, snapshot: failed },
    { name: 'plain', snapshot: good },
    { name: 'bad', snapshot: failed },
  ], NOW));
  assert.deepEqual(lines.slice(1, 5).map(nameOf), ['held-ok', 'held-bad', 'plain', 'bad'], 'only the account nobody holds sinks');
  assert.match(lines[1], /^\* /);
  assert.match(lines[2], /^! /, 'a failure still shows its own marker');
  assert.match(lines[3], /^ {2}/);
  assert.match(lines[4], /^! /);
});

test('narrow quota table: account over one row per pool, ago in the account row, absent pools left out', () => {
  const lines = strip(renderQuotaTable([
    { name: 'a', last_used_at: iso(-HOUR), snapshot: snap({ gemini: { short: win(0.71, 1.7 * HOUR), weekly: win(1, HOUR) } }) },
    { name: 'b', snapshot: snap({ gemini: { short: win(1, HOUR), weekly: win(1, HOUR) }, other: { short: win(0.4, HOUR), weekly: win(1, HOUR) } }),
      pending: true },
  ], NOW, { width: 50 }));
  assert.ok(lines.every((l) => l.length <= 50));
  assert.match(lines[0], /^ {9}5H {13}7D$/);
  assert.match(lines[1], /^ {2}a +1h$/);
  assert.match(lines[2], /^ {2}gemini ━━━╸─ 71%  2h  ━━━━━$/);
  assert.match(lines[lines.findIndex((l) => /^! b/.test(l))], /^! b +1m ago$/);
  assert.equal(lines.filter((l) => /^ {2}gemini/.test(l)).length, 2);
  assert.equal(lines.filter((l) => /^ {2}claude/.test(l)).length, 1, 'a has no claude pool, so no row for it');
});

test('coloured output carries no trailing blanks, and bar, colour and printed percent always agree', () => {
  const wide = renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.71, HOUR), weekly: { remaining: 0.5, reset_at: null } } }) }], NOW, { color: true });
  const narrow = renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.71, HOUR), weekly: win(0.5, HOUR) } }) }], NOW, { color: true, width: 50 });
  for (const line of [...wide, ...narrow]) assert.equal(line.replace(/\x1b\[[0-9;]*m/g, ''), line.replace(/\x1b\[[0-9;]*m/g, '').trimEnd(), JSON.stringify(line));
  assert.ok(!wide.join('').includes('\x1b[2m\x1b[0m'), 'no empty colour spans');
  const cell = (remaining) => strip(renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(remaining, HOUR), weekly: win(1, HOUR) } }) }], NOW))[1];
  const tone = (remaining) => renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(remaining, HOUR), weekly: win(1, HOUR) } }) }], NOW, { color: true })[1];
  assert.match(cell(0.097), /╸──── 10%/, '9.7% prints as 10% and so gets its half stroke');
  assert.ok(tone(0.097).includes('\x1b[33m'), '...and the yellow of 10%');
  assert.ok(!tone(0.247).includes('\x1b[33m') && !tone(0.247).includes('\x1b[31m'), '24.7% prints as 25%: no colour');
  assert.match(cell(0.197), /━──── 20%/);
  assert.match(cell(0.994), /━━━━╸ 99%/);
  assert.match(cell(0.995), /^ {2}- +a +━━━━━ {10}━━━━━ /, '99.5% and up is drawn full');
  assert.match(cell(NaN), /^ {2}- +a {8}- {10}━━━━━ /, 'no number is a dim -');
  assert.match(cell(-0.1), /─────  0%/);
});

test('sink: false keeps the given order; failure reasons name each kind', () => {
  const good = snap({ gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } });
  const failed = { refreshed_at: iso(0), pools: {}, error: 'x', error_kind: 'auth' };
  const entries = [{ name: 'bad', snapshot: failed }, { name: 'ok', snapshot: good }];
  const order = (opts) => strip(renderQuotaTable(entries, NOW, opts)).slice(1, 3).map(nameOf);
  assert.deepEqual(order({}), ['ok', 'bad']);
  assert.deepEqual(order({ sink: false }), ['bad', 'ok']);
  const reason = (extra) => strip(renderQuotaTable([{ name: 'n', snapshot: { ...failed, ...extra } }], NOW)).at(-1);
  assert.equal(reason({ error_kind: 'no_token' }), '! n  no token · run accounts login n');
  assert.equal(reason({ error_kind: 'timeout', error: 'agy /usage did not answer within 20s' }), '! n  timeout 20s');
  assert.equal(reason({ error_kind: 'launch' }), '! n  agy did not start');
  assert.equal(reason({ error_kind: 'storage' }), '! n  token storage');
  assert.equal(reason({ error_kind: 'bad_report', error: 'Eligibility check failed: Your current account is not eligible' }), '! n  Eligibility check failed: Your curren...');
  assert.equal(reason({ error_kind: null, error: 'something\nodd' }), '! n  something odd');
});

test('pools without any window are left out, and an unparseable time does not break the table', () => {
  const narrow = strip(renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.71, HOUR) }, other: {} }) }], NOW, { width: 50 }));
  assert.equal(narrow.filter((l) => /^ {2}claude/.test(l)).length, 0);
  assert.match(strip(renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: {} }) }], NOW))[1], /no quota data$/);
  const odd = renderQuotaTable([
    { name: 'a', snapshot: { refreshed_at: 'garbage', error: null, pools: { gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } } } },
    { name: 'b', pending: true, snapshot: { refreshed_at: 'garbage', error: null, pools: { gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } } } },
  ], NOW);
  assert.ok(!odd.join('\n').includes('NaN'));
});

test('a snapshot older than ten minutes adds one hint line; a trip note names where the run stopped', () => {
  const old = renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } }, 3 * HOUR) }], NOW);
  assert.equal(old.at(-1), 'cached 3h ago · run accounts quota --refresh');
  assert.ok(!renderQuotaTable([{ name: 'a', snapshot: snap({ gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } }, 3 * HOUR) }], NOW, { hint: false }).join('\n').includes('cached'));
  assert.ok(!renderQuotaTable([{ name: 'a', disabled: true, snapshot: snap({ gemini: { short: win(0.5, HOUR), weekly: win(1, HOUR) } }, 3 * HOUR) }], NOW).join('\n').includes('cached'), 'a disabled account does not age the table');
  assert.deepEqual(renderTripNote({ at: 5, total: 9, left: 4, kind: 'timeout', streak: 2 }), ['', '✗ 2 timeouts in a row · stopped at 5/9 · 4 left on cache']);
  assert.deepEqual(renderTripNote(null), []);
});

test('quota table covers a missing snapshot and an empty one; cooldowns list family and time', () => {
  const lines = strip(renderQuotaTable([
    { name: 'b', snapshot: null },
    { name: 'c', snapshot: snap({}) },
  ], NOW));
  assert.match(lines[1], /^ {2}- +b +not refreshed \(run `accounts quota --refresh`\)$/);
  assert.match(lines[2], /^ {2}- +c +no quota data$/);
  const cool = renderCooldowns([{ name: 'a', family: 'gemini-3.8-flash', retry_at: iso(62 * MIN) }], NOW);
  assert.equal(cool[0], 'COOLDOWNS');
  assert.match(cool[1], /^a {2}gemini-3.8-flash {2}until .*\(in 1h02m\)$/);
  assert.deepEqual(renderCooldowns([], NOW), []);
});

test('accounts list aligns its columns and puts quota and cooldowns in their own sections', () => {
  const sb = sandbox('pool-format-list');
  const later = (ms) => new Date(Date.now() + ms).toISOString();
  seedPool(sb, [{ name: 'a', email: 'a@x.io', last_used_at: later(-9 * MIN - 30_000) }, { name: 'longer-name', email: 'longer@example.org' }], (p) => {
    p.leases.push({ id: 'l', account: 'longer-name', pid: process.pid, job_id: null, role: 'run', started_at: '' });
    p.cooldowns[`a|gemini`] = { retry_at: later(HOUR + 5 * MIN + 30_000) };
    p.quota.a = { refreshed_at: later(-2 * MIN - 30_000), plan_type: 'pro', error: null, pools: {
      gemini: { short: { remaining: 0.25, reset_at: later(3 * HOUR + 30_000) }, weekly: { remaining: 1, reset_at: later(3 * 24 * HOUR + 30_000) } } } };
  });
  const r = run(sb, ['accounts', 'list']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.ok(lines.every((l) => l === l.trimEnd()), 'no trailing spaces');
  const head = lines[0];
  const rows = lines.filter((l) => /^(a|longer-name) /.test(l)).slice(0, 2);
  assert.equal(rows.length, 2);
  const col = head.indexOf('STATE');
  assert.equal(head.indexOf('EMAIL'), 'longer-name'.length + 2);
  assert.match(head, /LAST USED +PARALLEL$/);
  assert.match(rows[0].slice(col), /^cooling +9m ago +1$/);
  assert.match(rows[1].slice(col), /^busy 1 +never +1$/);
  assert.ok(lines.includes('live         your own agy login, never pooled'));
  // off a terminal the table counts as 80 columns, and 'longer-name' still fits the wide layout
  assert.ok(lines.some((l) => /^ {2}LAST {13}GEMINI 5H +7D +CLAUDE 5H +7D$/.test(l)), r.stdout);
  assert.ok(lines.some((l) => /^ {2}\d+m +a {11}━──── 25%  3h  ━━━━━ {14}- {14}-$/.test(l)), r.stdout);
  assert.ok(lines.some((l) => /^ {2}- {4}longer-name not refreshed \(run `accounts quota --refresh`\)$/.test(l)), r.stdout);
  const i = lines.indexOf('COOLDOWNS');
  assert.ok(i > 0);
  assert.match(lines[i + 1], /^a {2}gemini {2}until .*\(in 1h05m\)$/);
});
