// How a tool call and its result read in `inspect`, in the style of a coding
// harness: `● Bash(git status)` then `  ⎿  clean`. Pure functions over agy's
// tool_info, so the renderer stays small and this is unit-testable.
import os from 'node:os';
import { excerpt } from './observation.mjs';

const oneLine = (value, limit) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return excerpt(text.replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim(), limit).text;
};

const TITLES = { run_command: 'Bash', read_file: 'Read', edit_file: 'Update', write_file: 'Write', search_web: 'Search',
  update_steps: 'Plan', manage_task: 'Task', view_file: 'Read', replace_file_content: 'Update', schedule: 'Wait', send_message: 'Message', invoke_subagent: 'Agent', manage_subagents: 'Agents',
  ask_question: 'Ask' };

/** A path as the user thinks of it: relative to the job's cwd, else under ~, else as is. */
export function relPath(p, cwd, home = os.homedir()) {
  if (typeof p !== 'string' || !p) return '';
  if (cwd && p.startsWith(cwd.replace(/\/$/, '') + '/')) return p.slice(cwd.replace(/\/$/, '').length + 1);
  if (home && p.startsWith(home + '/')) return `~${p.slice(home.length)}`;
  return p;
}

const lineCount = (text) => (typeof text === 'string' && text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0);

/** { title, arg } for the header line of a call. */
export function describeCall(name, params, cwd) {
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const title = TITLES[name] || name;
  const path = relPath(p.Path ?? p.AbsolutePath ?? p.TargetFile, cwd);
  let arg = '';
  switch (name) {
    case 'run_command': arg = oneLine(p.CommandLine ?? '', 140); break;
    case 'read_file':
      arg = path + (Number.isInteger(p.StartLine) && Number.isInteger(p.EndLine) ? `:${p.StartLine}-${p.EndLine}` : ''); break;
    case 'edit_file': case 'write_file': case 'replace_file_content': case 'view_file': arg = path; break;
    case 'schedule': arg = [Number.isFinite(p.DurationSeconds) ? `${p.DurationSeconds}s` : '', p.Prompt ? oneLine(p.Prompt, 80) : ''].filter(Boolean).join(' · '); break;
    case 'search_web': arg = p.query ? `"${oneLine(p.query, 80)}"` : ''; break;
    case 'update_steps': arg = Array.isArray(p.steps) ? `${p.steps.filter((x) => x?.status === 'done').length}/${p.steps.length}` : ''; break;
    case 'manage_task': arg = [p.Action, p.TaskId].filter(Boolean).join(' '); break;
    case 'send_message': arg = p.Recipient || ''; break;
    case 'invoke_subagent': arg = [p.TypeName, p.Role].filter(Boolean).join(': '); break;
    case 'ask_question': arg = Array.isArray(p.questions) ? `${p.questions.length} question${p.questions.length === 1 ? '' : 's'}` : ''; break;
    default: arg = Object.keys(p).length ? oneLine(p, 100) : '';
  }
  return { title, arg };
}

const SHOWN = 3;

/** agy wraps a command's output in boilerplate (`Command exited with code N.`, `Duration: 5s`,
 *  `Command output:`, `No output from the command.`). The exit code and the output proper. */
export function commandResult(output) {
  const text = typeof output === 'string' ? output : '';
  const code = /^Command exited with code (-?\d+)/m.exec(text);
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() && !/^(Command exited with code |Duration: |Command output:$|No output from the command)/.test(l));
  return { code: code ? Number(code[1]) : null, lines };
}

/** Result lines as [{ text, tone }]; tone is 'dim', 'err', 'add' or 'del'. The first line
 *  carries the duration. Empty output reads `(no output)`. */
const PLAN_MARK = { done: ['✔', 'add', 'dim'], in_progress: ['▸', 'warn', 'plain'] };
const PLAN_SHOWN = 12;

/** A plan update as rows. The first one lists every step; after that, while the steps are the same,
 *  only those whose status changed (the call repeats the whole list each time, and nearly all of it
 *  is unchanged). */
function planRows(steps, previous) {
  const same = Array.isArray(previous) && previous.length === steps.length && previous.every((x, i) => x?.title === steps[i]?.title);
  const shown = steps.filter((x, i) => !same || x?.status !== previous[i]?.status);
  const rows = shown.slice(0, PLAN_SHOWN).map((x) => {
    const [mark, markTone, tone] = PLAN_MARK[x?.status] || ['○', 'dim', 'dim'];
    return { mark, markTone, text: oneLine(x?.title ?? '', 150), tone };
  });
  if (shown.length > PLAN_SHOWN) rows.push({ text: `… +${shown.length - PLAN_SHOWN} more`, tone: 'dim' });
  return rows;
}

/** What agy leaves out of the event stream: an edit's content, so only the fact is shown. */
const EDIT_DONE = { edit_file: 'edited', replace_file_content: 'edited', write_file: 'written' };

export function describeResult(name, info, params, { failed = false, seconds = null, error = undefined, previousSteps = null } = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const rows = [];
  const body = error !== undefined && error !== '' ? error : info?.output;
  const text = typeof body === 'string' ? body : body === undefined || body === null ? '' : JSON.stringify(body);
  // agy's stream-json leaves an edit's Target/Replacement/Content out (only the path comes through), so
  // this diff shows only for a stream that carries them; the plain `edited` / `written` below is what real jobs get.
  if (!failed && name === 'edit_file' && (typeof p.Target === 'string' || typeof p.Replacement === 'string')) {
    const del = lineCount(p.Target), add = lineCount(p.Replacement);
    rows.push({ text: `+${add} −${del} lines`, tone: 'dim' });
    const diff = (value, sign, tone) => {
      const lines = String(value ?? '').replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => l.trim());
      for (const l of lines.slice(0, SHOWN)) rows.push({ text: `${sign} ${oneLine(l, 150)}`, tone });
      if (lines.length > SHOWN) rows.push({ text: `  … +${lines.length - SHOWN} lines`, tone: 'dim' });
    };
    diff(p.Target, '-', 'del');
    diff(p.Replacement, '+', 'add');
  } else if (!failed && name === 'write_file' && typeof p.Content === 'string') {
    rows.push({ text: `wrote ${lineCount(p.Content)} lines`, tone: 'dim' });
  } else if (!failed && name === 'update_steps' && Array.isArray(p.steps)) {
    rows.push(...planRows(p.steps, previousSteps));
    if (!rows.length) rows.push({ text: 'no change', tone: 'dim' });
  } else if (!failed && EDIT_DONE[name] && !text) {
    rows.push({ text: EDIT_DONE[name], tone: 'dim' });
  } else if (name === 'run_command' && error === undefined) {
    const { code, lines } = commandResult(info?.output);
    if (code) rows.push({ text: `exit ${code}`, tone: 'err' });
    for (const l of lines.slice(0, SHOWN)) rows.push({ text: oneLine(l, 160), tone: 'dim' });
    if (lines.length > SHOWN) rows.push({ text: `… +${lines.length - SHOWN} lines`, tone: 'dim' });
    if (!rows.length) rows.push({ text: '(no output)', tone: 'dim' });
  } else {
    const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() && !/^(Created At|Completed At):/.test(l) && !(name === 'update_steps' && l === 'OK'));
    for (const l of lines.slice(0, SHOWN)) rows.push({ text: oneLine(l, 160), tone: failed ? 'err' : 'dim' });
    if (lines.length > SHOWN) rows.push({ text: `… +${lines.length - SHOWN} lines`, tone: 'dim' });
    if (!lines.length) rows.push({ text: failed ? 'failed' : '(no output)', tone: failed ? 'err' : 'dim' });
  }
  if (typeof seconds === 'number' && seconds >= 0.1) rows[0].time = `${seconds.toFixed(1)}s`;
  return rows;
}
