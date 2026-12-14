/**
 * Human-readable rendering of the account pool: durations, clock times and
 * aligned tables. Pure functions; every time-dependent one takes `now`.
 */

const pad2 = (n) => String(n).padStart(2, '0');

/** Length of a span of time, e.g. `<1m`, `12m`, `1h02m`, `1d 3h`. Sign is ignored. */
export function formatDuration(ms) {
  const minutes = Math.floor(Math.abs(ms) / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h${pad2(minutes % 60)}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

/** `delta` is target minus now in ms: negative reads "12m ago", otherwise "in 12m". */
export function formatRelative(delta) {
  const text = formatDuration(delta);
  return delta < 0 ? `${text} ago` : `in ${text}`;
}

/** Local `HH:MM` when `date` is on the same local day as `now`, else `MM-DD HH:MM`. */
export function formatClock(date, now) {
  const d = new Date(date);
  const n = new Date(now);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return time;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}

/** Relative age of an ISO timestamp, or `never` when it is missing. */
export function formatAgo(iso, now) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? formatRelative(t - now) : 'never';
}

export const formatPercent = (remaining) => `${Math.round(remaining * 100)}%`;

/** `<pct>  resets in <rel> (<clock>)`; pct is padded to `pctWidth` (right-aligned). */
export function formatWindow(window, now, pctWidth = 0) {
  if (!window || typeof window.remaining !== 'number') return '';
  const pct = formatPercent(window.remaining).padStart(pctWidth);
  const reset = Date.parse(window.reset_at);
  if (!Number.isFinite(reset)) return pct;
  if (reset <= now) return `${pct}  reset since refresh`;
  return `${pct}  resets in ${formatDuration(reset - now)} (${formatClock(reset, now)})`;
}

/** Pool names in display order: gemini, other, then the rest alphabetically. */
export function orderedPools(names) {
  const rank = (n) => (n === 'gemini' ? 0 : n === 'other' ? 1 : 2);
  return [...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * Plain-text table. Cells are padded to the widest entry of their column and
 * joined with two spaces; lines carry no trailing spaces. A row is an array of
 * cells, or `{ lead: [cells], text }` for a message that runs on after its
 * leading cells (it does not widen any column beyond its lead cells).
 */
export function renderTable(headers, rows, { color = false, header = 'dim', cell = null, text = null } = {}) {
  const widths = headers.map((h) => h.length);
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : row.lead;
    cells.forEach((c, i) => { widths[i] = Math.max(widths[i], String(c).length); });
  }
  const paint1 = (tone, value) => (color && tone && value ? `\x1b[${ANSI[tone]}m${value}\x1b[0m` : value);
  // Style the text, not its padding, so a background-less line still ends without trailing spaces.
  const line = (cells, tones, last) => cells.map((c, i) => {
    const raw = String(c);
    const gap = i === cells.length - 1 && last ? '' : ' '.repeat(widths[i] - raw.length);
    return paint1(tones[i], raw) + gap;
  }).join('  ');
  const lines = [line(headers, headers.map(() => header), true).trimEnd()];
  rows.forEach((row, n) => {
    if (Array.isArray(row)) lines.push(line(row, row.map((c, i) => cell?.(String(c), i, row, n)), true).trimEnd());
    else lines.push(`${line(row.lead, row.lead.map((c, i) => cell?.(String(c), i, row, n)), false)}  ${paint1(text?.(row, n), row.text)}`.trimEnd());
  });
  return lines;
}

/** Tone of an account STATE cell. */
export function stateTone(state) {
  if (state === 'ready') return 'g';
  if (state === 'needs login') return 'r';
  if (state === 'disabled') return 'dim';
  if (state === 'shared' || state === 'held') return 'c';
  return 'y'; // busy n, cooling
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);

// ---------------------------------------------------------------------------
// QUOTA table
// ---------------------------------------------------------------------------

/** A countdown or age with no decimals: `40m`, `2h`, `5d`. */
export function formatShort(ms) {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.round(Math.abs(ms) / 3_600_000);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(Math.abs(ms) / 86_400_000)}d`;
}

/** Age of an ISO timestamp for the LAST column: `now`, `12m`, `3h`, `2d`, or `-` when unknown. */
export function formatLast(iso, now) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '-';
  return now - t < 60_000 ? 'now' : formatShort(now - t);
}

const CELL = 13;
const POOL_LABELS = { gemini: 'gemini', other: 'claude' };
const poolLabel = (name) => POOL_LABELS[name] || String(name).slice(0, 6);
const FRESH_MS = 10 * 60_000;
const ANSI = { dim: '2', y: '33', r: '31', g: '32', gd: '2;32', c: '36', b: '1' };

/** One quota window as styled segments, always CELL columns wide: a 5-column line (heavy for what
 *  is left, a half stroke per 10%, light for what is used), the percent and the time to reset.
 *  A full window is only a dim green line, a missing one a dim `-`. */
function windowCell(window, now) {
  const blank = (used) => [' '.repeat(CELL - used), ''];
  if (!window || !Number.isFinite(window.remaining)) return [['    -', 'dim'], blank(5)];
  const reset = Date.parse(window.reset_at);
  const pct = Number.isFinite(reset) && reset <= now ? 100 : Math.min(100, Math.max(0, window.remaining * 100));
  if (pct >= 99.5) return [['━━━━━', 'gd'], blank(5)];
  const shown = Math.round(pct); // line and colour follow the printed percent, never a hidden fraction of it
  const halves = Math.min(9, Math.floor(shown / 10));
  const whole = Math.floor(halves / 2);
  const half = halves % 2;
  const tone = shown < 10 ? 'r' : shown < 25 ? 'y' : shown >= 50 ? 'g' : '';
  const cell = [];
  if (whole + half) cell.push(['━'.repeat(whole) + (half ? '╸' : ''), tone]);
  if (whole + half < 5) cell.push(['─'.repeat(5 - whole - half), 'dim']);
  cell.push([` ${`${shown}%`.padStart(3)}`, tone]);
  const left = Number.isFinite(reset) ? formatShort(reset - now) : '';
  cell.push([` ${(left.length > 3 ? '99d' : left).padStart(3)}`, 'dim']);
  return cell;
}

/** Tightest window of the gemini pool (which = 'gemini') or of the best other pool (which = 'other'),
 *  as a fraction; a window past its reset counts as full. null when there are no numbers. */
function tightest(data, which, now) {
  let best = null;
  for (const [name, pool] of Object.entries(data?.pools || {})) {
    if ((name === 'gemini') !== (which === 'gemini')) continue;
    const left = ['short', 'weekly'].map((w) => pool?.[w]).filter((w) => w && Number.isFinite(w.remaining))
      .map((w) => (Date.parse(w.reset_at) <= now ? 1 : w.remaining));
    if (left.length && (best === null || Math.min(...left) > best)) best = Math.min(...left);
  }
  return best;
}

/** 0 when the account has numbers for gemini 5H and for claude (paid), 1 without claude (gemini only),
 *  2 without gemini 5H (free: gemini 7D only). */
function gap(data) {
  const has = (w) => Number.isFinite(w?.remaining);
  if (!has(data?.pools?.gemini?.short)) return 2;
  return Object.entries(data.pools).some(([name, p]) => name !== 'gemini' && (has(p?.short) || has(p?.weekly))) ? 0 : 1;
}

const pad = (text, width) => String(text).padEnd(width);
/** Join styled segments into lines. Trailing blanks go first, so a line never ends in spaces
 *  hidden behind a colour code. */
const paint = (lines, color) => lines.map((segs) => {
  const parts = segs.map(([text, tone]) => [text, tone]);
  while (parts.length && !parts.at(-1)[0].trim()) parts.pop();
  if (parts.length) parts[parts.length - 1][0] = parts.at(-1)[0].trimEnd();
  return parts.map(([text, tone]) => (color && tone ? `\x1b[${ANSI[tone]}m${text}\x1b[0m` : text)).join('');
});

/** Why a refresh failed, in a few words and, when there is one, the command that fixes it. */
export function failureReason(snapshot, name) {
  switch (snapshot.error_kind) {
    case 'auth': return `expired · run accounts login ${name}`;
    case 'no_token': return `no token · run accounts login ${name}`;
    case 'timeout': { const secs = /within ([\d.]+)s/.exec(snapshot.error || '')?.[1]; return secs ? `timeout ${secs}s` : 'timeout'; }
    case 'launch': return 'agy did not start';
    case 'storage': return 'token storage';
    default: return clip(String(snapshot.error || 'error').replace(/\s+/g, ' '), 40); // bad_report and old snapshots: agy's own words
  }
}

/** The note for a run that stopped early: `trip` is what refreshQuotas reported. */
export function renderTripNote(trip, color = false) {
  if (!trip) return [];
  const what = trip.kind === 'timeout' ? 'timeouts' : 'failures';
  return paint([[['', '']], [['✗ ', 'r'], [`${trip.streak} ${what} in a row · stopped at ${trip.at}/${trip.total} · ${trip.left} left on cache`, 'dim']]], color);
}

/**
 * QUOTA table lines. `entries` is [{ name, snapshot, last_used_at, pending, busy, held }]:
 * pending = failed or not reached by the last refresh, busy = credential on loan,
 * held = an interactive `start` is using the account (marked `*`, and never sunk),
 * disabled = left out of the cached-age hint.
 * opts: { width, color, hint, sink } width is the terminal's; sink: false keeps the given order; 80 and up gets one row
 * per account, narrower gets the account name over one row per pool.
 * Accounts are ordered by tier (gemini 5H and claude, then no claude, then no gemini 5H), then the most gemini left, then the most claude; those whose data is old or failed sink to the bottom (unless held), keeping their order.
 */
export function renderQuotaTable(entries, now, { width = 80, color = false, hint = true, sink = true } = {}) {
  const model = entries.map((entry) => {
    const { name, snapshot } = entry;
    const failed = Boolean(snapshot?.error);
    const data = failed ? snapshot.last_good : snapshot;
    const pools = orderedPools(Object.keys(data?.pools || {}))
      .map((pool) => ({ label: poolLabel(pool), short: data.pools[pool].short, weekly: data.pools[pool].weekly }))
      .filter((p) => p.short || p.weekly);
    const bad = failed || Boolean(entry.pending);
    let mark = [entry.held ? '* ' : '  ', ''];
    let sub = [formatLast(entry.last_used_at, now), 'dim'];
    if (entry.busy) { mark = ['~ ', 'dim']; sub = ['in use', 'dim']; }
    else if (bad) {
      mark = ['! ', failed ? 'r' : 'dim'];
      if (Number.isFinite(Date.parse(data?.refreshed_at))) sub = [`${formatShort(now - Date.parse(data.refreshed_at))} ago`, failed ? 'r' : 'dim'];
    }
    let message = null;
    if (!snapshot) message = 'not refreshed (run `accounts quota --refresh`)';
    else if (!pools.length) message = failed ? 'no data' : 'no quota data';
    return { name, snapshot, failed, pools, mark, sub, message, bad, disabled: Boolean(entry.disabled), sinks: bad && !entry.held, gemini: tightest(data, 'gemini', now), claude: tightest(data, 'other', now), gap: gap(data) };
  });
  // paid accounts (gemini 5H and claude) first, then gemini-only, then gemini-7D-only; within each the
  // most gemini left first, then the most claude. Trouble sinks below, and never the account in your
  // hands. Stable, so ties keep the pool order.
  const more = (x, y) => (y ?? -1) - (x ?? -1);
  if (sink) model.sort((a, b) => Number(a.sinks) - Number(b.sinks) ||
    (a.sinks ? 0 : a.gap - b.gap || more(a.gemini, b.gemini) || more(a.claude, b.claude)));
  const nameW = Math.max(5, ...model.map((m) => m.name.length + 1)); // one column of air after the longest name
  const lastW = Math.max(5, ...model.map((m) => m.sub[0].length + 1));
  const wideW = 2 + nameW + lastW + 4 * CELL + 6;
  const lines = [];
  const cells = (pool) => [...windowCell(pool?.short, now), ['  ', ''], ...windowCell(pool?.weekly, now)];
  if (width >= 80 && wideW < width) { // never fill the last column: terminals may wrap there
    lines.push([[`  ${pad('LAST', lastW)}${pad('', nameW)}${pad('GEMINI 5H', CELL)}  ${pad('7D', CELL)}  ${pad('CLAUDE 5H', CELL)}  ${pad('7D', CELL)}`, 'dim']]);
    for (const m of model) {
      const row = [[m.mark[0], m.mark[1]], [pad(m.sub[0], lastW), m.sub[1]], [pad(m.name, nameW), '']]; // the name sits against its quota
      if (m.message) { lines.push([...row, [m.message, 'dim']]); continue; }
      const byLabel = Object.fromEntries(m.pools.map((p) => [p.label, p]));
      lines.push([...row, ...cells(byLabel.gemini), ['  ', ''], ...cells(byLabel.claude)]);
    }
  } else {
    lines.push([[`${pad('', 9)}${pad('5H', CELL)}  ${pad('7D', CELL)}`, 'dim']]);
    for (const m of model) {
      lines.push([[m.mark[0], m.mark[1]], [pad(m.name, 7), ''], [` ${m.sub[0]}`, m.sub[1]]]); // the name heads its pool rows
      if (m.message) { lines.push([['  ', ''], [m.message, 'dim']]); continue; }
      for (const p of m.pools) lines.push([['  ', ''], [pad(p.label, 7), 'dim'], ...cells(p)]);
    }
  }
  const trouble = model.filter((m) => m.failed);
  if (trouble.length) {
    lines.push([['', '']]);
    for (const m of trouble) lines.push([['! ', 'r'], [`${m.name}  `, ''], [failureReason(m.snapshot, m.name), 'dim']]);
  }
  if (hint) {
    const times = model.filter((m) => !m.bad && !m.disabled && m.snapshot?.refreshed_at).map((m) => Date.parse(m.snapshot.refreshed_at)).filter(Number.isFinite);
    const oldest = times.length ? Math.min(...times) : NaN;
    if (Number.isFinite(oldest) && now - oldest > FRESH_MS) {
      if (!trouble.length) lines.push([['', '']]);
      lines.push([[`cached ${formatShort(now - oldest)} ago · run accounts quota --refresh`, 'dim']]);
    }
  }
  return paint(lines, color);
}

/** COOLDOWNS lines (header included), or [] when `cooldowns` is empty. Items: { name, family, retry_at }. */
export function renderCooldowns(cooldowns, now, { color = false } = {}) {
  if (!cooldowns.length) return [];
  const rows = cooldowns.map((c) => [c.name, c.family,
    `until ${formatClock(c.retry_at, now)} (${formatRelative(Date.parse(c.retry_at) - now)})`]);
  const tones = ['b', 'dim', 'y'];
  return [color ? `\x1b[${ANSI.b}mCOOLDOWNS\x1b[0m` : 'COOLDOWNS',
    ...renderTable(['', '', ''], rows, { color, cell: (_c, i) => tones[i] }).slice(1)];
}
