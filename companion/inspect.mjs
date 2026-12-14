// `inspect`: a live, human-readable view of a job's AGY event stream.
// Read-only: it tails <job>.events.jsonl and never touches state.json, so it
// can run beside `wait` without resetting deadlines. Detaching never cancels.
import fs from 'node:fs';
import { createParser, excerpt } from './observation.mjs';
import { truncateAnsi, visibleWidth } from './textwidth.mjs';
import { palette } from './palette.mjs';
import { createMarkdown } from './markdown.mjs';
import { commandResult, describeCall, describeResult } from './toolview.mjs';

const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

const oneLine = (value, limit) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return excerpt(text.replace(/\s+/g, ' ').trim(), limit).text;
};

const fmtDuration = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};

const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

/** Turns AGY events into display lines. Pure: no I/O, so it is unit-testable.
 *  accept(event) → string[] of finished lines; stats feeds the footer. */
export function createRenderer({ color = false, markdown = color } = {}) {
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const muted = (text) => paint(palette('muted'), text);
  const stats = { steps: 0, tools: 0, errors: 0, input_tokens: 0, output_tokens: 0, last_tool: null };
  const tools = new Map();   // step_index -> { name, params }, for the DONE lines
  const usageSeen = new Set();
  let partial = '';          // response text not yet ended by a newline
  let inText = false;        // a response block has started: its first line carries the bullet
  let afterTool = false;     // the last thing shown was a tool call or result
  let cwd = null;
  let lastSteps = null;      // the plan as last shown, so a repeat prints only what changed

  // Model text reads as a bullet block, like a harness: `● first line`, continuation lines indented.
  const md = markdown ? createMarkdown() : null;   // styled Markdown only where there is colour to carry it
  const pushText = (lines, raw) => {
    for (const dirty of raw) {
      const line = dirty.replace(CONTROL, '');   // model text is untrusted: no escape sequences of its own
      const shown = md ? md.line(line) : line;
      if (shown === null) continue;                 // a code fence marker
      if (shown === '') { lines.push(''); continue; }
      if (!inText && afterTool) lines.push('');   // a gap between tool output and what the model says next
      lines.push(`${inText ? '  ' : `${paint('1', '●')} `}${shown}`);
      inText = true; afterTool = false;
    }
  };
  const closeText = (lines) => {
    if (partial) pushText(lines, [partial]);
    partial = '';
  };

  const accept = (event) => {
    const lines = [];
    if (event.event === 'init') {
      const init = event.init || {};
      cwd = init.cwd || cwd;
      const bits = [['session', event.conversation_id], ['model', init.model], ['cwd', init.cwd]].filter(([, v]) => v);
      if (bits.length) lines.push(muted(bits.map(([k, v]) => `${k} ${v}`).join('  ')));
      return lines;
    }
    if (event.event === 'result') {
      closeText(lines); inText = false;
      const r = event.result || {};
      lines.push(paint(r.status === 'SUCCESS' ? '32' : '31', `■ result ${r.status || '?'}`));
      return lines;
    }
    const step = event.step_update;
    if (event.event !== 'step_update' || !step || !Number.isInteger(step.step_index)) return lines;

    const usage = step.usage;
    if (usage && !usageSeen.has(step.step_index)) {
      usageSeen.add(step.step_index);
      stats.input_tokens += usage.input_tokens || 0;
      stats.output_tokens += usage.output_tokens || 0;
    }

    if (step.step_type === 'agent_response') {
      if (typeof step.text_delta === 'string' && step.text_delta) {
        const parts = (partial + step.text_delta).split('\n');
        partial = parts.pop();
        pushText(lines, parts);
      }
      if (step.state === 'DONE') { closeText(lines); inText = false; md?.reset(); stats.steps++; }
      return lines;
    }

    closeText(lines); inText = false;
    if (step.step_type !== 'tool') return lines;
    afterTool = true;

    const info = step.tool_info || {};
    const known = tools.get(step.step_index);
    const name = step.tool_name || info.name || known?.name || 'tool';
    if (step.state === 'ACTIVE') {
      if (!known) { stats.tools++; stats.steps++; }
      if (info.parameters !== undefined || !known) tools.set(step.step_index, { name, params: info.parameters });
      stats.last_tool = name;
      const { title, arg } = describeCall(name, info.parameters ?? known?.params, cwd);
      lines.push(`${paint('36', '●')} ${paint('1', title)}${arg ? `${muted('(')}${arg}${muted(')')}` : ''}`);
    } else if (step.state === 'DONE' || /ERROR|FAIL/.test(step.state || '')) {
      if (!known) { stats.tools++; stats.steps++; }
      const exit = name === 'run_command' ? commandResult(info.output).code : null;   // a non-zero exit is a failure agy reports as DONE
      const failed = !!(info.error || step.error || /ERROR|FAIL/.test(step.state || '')) || (exit !== null && exit !== 0);
      if (failed) stats.errors++;
      const params = info.parameters ?? known?.params;
      const rows = describeResult(name, info, params, { failed, seconds: step.duration_seconds, error: info.error || step.error, previousSteps: lastSteps });
      if (name === 'update_steps' && Array.isArray(params?.steps)) lastSteps = params.steps;
      const tone = { dim: muted, plain: (t) => t, warn: (t) => paint('33', t), err: (t) => paint('31', t), add: (t) => paint('32', t), del: (t) => paint('31', t) };
      rows.forEach((row, i) => {
        lines.push(`${i === 0 ? `  ${muted('⎿')}  ` : '     '}${row.mark ? `${tone[row.markTone](row.mark)} ` : ''}${tone[row.tone](row.text)}${row.time ? `  ${muted(row.time)}` : ''}`);
      });
    }
    return lines;
  };

  return { accept, stats, flush: () => { const lines = []; closeText(lines); inText = false; return lines; } };
}

/** Colour and icon per job status: [SGR colour, glyph]. */
export const STATUS_STYLE = { running: ['33', '●'], done: ['32', '✔'], error: ['31', '✘'], crashed: ['31', '✘'],
  canceled: ['35', '⊘'], attention: ['33', '!'] };

/** One-line footer: status, ids and counters, laid out like omp's status line: icon plus a few
 *  characters per field, the job on the left and the counters on the right. With `width` it
 *  always fits: first the id shortens, then fields drop, least useful first; without it
 *  (a one-off print) every field stays. The styles reset only their own foreground or
 *  intensity, so the bar may carry a background of its own. */
export function footer({ job, status, stats, now = Date.now(), color = false, currentWorktree = null, width = 0, muted = '2' }) {
  const style = (code, text) => (color && text ? `\x1b[${code}m${text}\x1b[${code === '2' || code === '1' ? '22' : '39'}m` : text);
  const [tone, glyph] = STATUS_STYLE[status] || ['0', '●'];
  const elapsed = fmtDuration(((job.finished_at ? Date.parse(job.finished_at) : now) - Date.parse(job.started_at)) / 1000);
  const elsewhere = job.worktree && job.worktree !== currentWorktree ? (job.worktree_name || job.worktree) : null;
  const shortId = `${String(job.id).split('-')[0]}·${String(job.id).split('-').pop().slice(0, 4)}`;
  // drop: higher goes first when the line is too wide.
  const fields = [
    { side: 'l', drop: 0, text: [`${glyph} ${status}`], paint: (t) => style(tone, t) },
    { side: 'l', drop: 3, text: [String(job.id), shortId], paint: (t) => t },
    { side: 'l', drop: 5, text: elsewhere && [`⎇ ${elsewhere}`], paint: (t) => style('36', t) },
    { side: 'l', drop: 6, text: job.model && [`◆ ${job.model}`], paint: (t) => style(muted, t) },
    { side: 'l', drop: 8, text: job.account && [`@${job.account}`], paint: (t) => style(muted, t) },
    { side: 'r', drop: 9, text: status === 'running' && stats.last_tool && [`› ${stats.last_tool}`], paint: (t) => style(muted, t) },
    { side: 'r', drop: 7, text: [`↓${fmtCount(stats.input_tokens)} ↑${fmtCount(stats.output_tokens)}`], paint: (t) => style(muted, t) },
    { side: 'r', drop: 4, text: [`▶ ${stats.tools}`], paint: (t) => t },
    { side: 'r', drop: 2, text: stats.errors ? [`✘ ${stats.errors}`] : null, paint: (t) => style('31', t) },
    { side: 'r', drop: 0, text: [elapsed], paint: (t) => t },
  ].filter((f) => f.text).map((f) => ({ ...f, variant: 0 }));
  const sep = style(muted, ' · ');
  const render = () => {
    const side = (which) => fields.filter((f) => f.side === which).map((f) => f.paint(f.text[f.variant])).join(sep);
    const left = side('l'), right = side('r');
    if (!width) return right ? `${left}  ${right}` : left;
    const gap = width - visibleWidth(left) - visibleWidth(right);
    return gap >= 2 ? left + ' '.repeat(gap) + right : null;
  };
  for (;;) {
    const line = render();
    if (line !== null) return line;
    const shortenable = fields.find((f) => f.variant === 0 && f.text.length > 1);
    if (shortenable) { shortenable.variant = 1; continue; }
    const victim = fields.filter((f) => f.drop > 0).sort((x, y) => y.drop - x.drop)[0];
    if (!victim) break;
    fields.splice(fields.indexOf(victim), 1);
  }
  return truncateAnsi(fields.map((f) => f.paint(f.text[f.variant])).join(sep), width);
}

/** Incrementally feeds new bytes of an NDJSON file to onEvent.
 *  pull() → false when the file does not exist (yet, or any more). */
export function createTail(getFile, onEvent) {
  const parser = createParser(onEvent, () => {});
  let offset = 0;
  return {
    end: () => parser.end(),
    pull() {
      const file = getFile();
      if (!file) return false;
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        if (size < offset) offset = 0;
        while (offset < size) {
          const buffer = Buffer.alloc(Math.min(size - offset, 1 << 20));
          const n = fs.readSync(fd, buffer, 0, buffer.length, offset);
          if (!n) break;
          offset += n;
          parser.write(buffer.subarray(0, n));
        }
        return true;
      } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
    },
  };
}

/** Tail the job's event file until the job leaves `running`.
 *  getJob() re-reads the (read-only) job record; getStatus(job) resolves it.
 *  Resolves with the final status. */
export async function follow({ getJob, getStatus, out = process.stdout, input = process.stdin,
  follow: live = true, color = false, currentWorktree = null, pollMs = 150, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const tty = !!out.isTTY && live;
  const renderer = createRenderer({ color });
  const width = () => Math.max(20, out.columns || 100);
  const clip = (line) => {
    // Clip only visible text on a TTY; escape sequences carry no width.
    const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
    return plain.length <= width() ? line : excerpt(plain, width() - 1).text + '…';
  };
  let job = getJob();
  let status = getStatus(job);
  let footerShown = false;
  const showFooter = () => {
    if (!tty) return;
    out.write('\r\x1b[2K' + clip(footer({ job, status, stats: renderer.stats, color, currentWorktree, width: width() - 1 })));
    footerShown = true;
  };
  const write = (lines) => {
    if (!lines.length) return;
    if (footerShown) { out.write('\r\x1b[2K'); footerShown = false; }
    out.write(lines.map((l) => (tty ? clip(l) : l)).join('\n') + '\n');
  };

  const tail = createTail(() => job.events_file, (event) => write(renderer.accept(event)));
  const drain = () => tail.pull();
  let stop = false;

  // q / Ctrl-C detach from the view. The job itself keeps running.
  let restore = () => {};
  if (tty && input.isTTY && typeof input.setRawMode === 'function') {
    input.setRawMode(true); input.resume();
    const onKey = (key) => { if (key[0] === 3 || key[0] === 0x71 || key[0] === 0x51) stop = true; };
    input.on('data', onKey);
    restore = () => { input.off('data', onKey); input.setRawMode(false); input.pause(); };
  }

  try {
    let announced = false;
    for (;;) {
      const seen = drain();
      if (!seen && !announced && status !== 'running') {
        write(['No event stream is kept for this job (it finished cleanly and its raw output was cleaned up). ' +
          `Use \`result ${job.id}\` for the report.`]);
        announced = true;
      }
      if (status !== 'running' || !live || stop) break;
      showFooter();
      await sleep(pollMs);
      job = getJob() || job;
      status = getStatus(job);
      if (status !== 'running') drain();   // last bytes written before exit
    }
    tail.end();
    write(renderer.flush());
    if (stop && status === 'running') {
      write([`detached; ${job.id} keeps running (inspect ${job.id} to rejoin, cancel ${job.id} to stop it)`]);
    } else if (tty || !live) {
      out.write(footer({ job, status, stats: renderer.stats, color, currentWorktree, width: tty ? width() - 1 : 0 }) + '\n');
    }
    return { status, detached: stop && status === 'running' };
  } finally {
    restore();
  }
}
