/**
 * `inspect`: the live human-readable view of a job's event stream.
 * The renderer is pure; the command is checked end to end against fake agy.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, footer } from '../companion/inspect.mjs';
import { visibleWidth } from '../companion/textwidth.mjs';
import { sandbox, run, jobIdOf, waitForJob } from './helpers.mjs';

const step = (index, type, state, extra = {}) => ({ event: 'step_update', step_update: { conversation_id: 'c', step_index: index, step_type: type, state, ...extra } });

describe('renderer', () => {
  test('a tool call reads like a harness: a bullet header, then its result under ⎿', () => {
    const r = createRenderer();
    r.accept({ event: 'init', init: { cwd: '/w/repo' } });
    assert.deepEqual(r.accept(step(2, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'git status' } } })),
      ['● Bash(git status)']);
    assert.deepEqual(r.accept(step(2, 'tool', 'DONE', { duration_seconds: 0.57, tool_info: { output: 'clean\r\n' } })),
      ['  ⎿  clean  0.6s']);
    r.accept(step(3, 'tool', 'ACTIVE', { tool_name: 'view_file' }));
    const lines = r.accept(step(3, 'tool', 'DONE', { tool_info: { error: 'no such file' } }));
    assert.deepEqual(lines, ['  ⎿  no such file']);
    assert.equal(r.stats.tools, 2);
    assert.equal(r.stats.errors, 1);
  });

  test('paths are shown relative to the job cwd; reads show their line range', () => {
    const r = createRenderer();
    r.accept({ event: 'init', init: { cwd: '/w/repo' } });
    assert.deepEqual(r.accept(step(1, 'tool', 'ACTIVE', { tool_name: 'read_file', tool_info: { parameters: { Path: '/w/repo/src/a.mjs', StartLine: 1, EndLine: 40 } } })),
      ['● Read(src/a.mjs:1-40)']);
  });

  test('an edit shows its size and a small diff; long output is cut to three lines plus a count', () => {
    const r = createRenderer();
    const params = { Path: '/w/a.txt', Target: 'one\ntwo', Replacement: 'uno\ndos\ntres' };
    r.accept(step(1, 'tool', 'ACTIVE', { tool_name: 'edit_file', tool_info: { parameters: params } }));
    assert.deepEqual(r.accept(step(1, 'tool', 'DONE', { tool_name: 'edit_file', tool_info: { output: 'ok' } })),
      ['  ⎿  +3 −2 lines', '     - one', '     - two', '     + uno', '     + dos', '     + tres']);
    r.accept(step(2, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'seq 9' } } }));
    assert.deepEqual(r.accept(step(2, 'tool', 'DONE', { tool_info: { output: '1\n2\n3\n4\n5\n' } })),
      ['  ⎿  1', '     2', '     3', '     … +2 lines']);
    r.accept(step(3, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'true' } } }));
    assert.deepEqual(r.accept(step(3, 'tool', 'DONE', { tool_info: { output: '' } })), ['  ⎿  (no output)']);
  });

  test('a command shows its exit code and output without agy\'s boilerplate; a non-zero exit counts as an error', () => {
    const r = createRenderer();
    r.accept(step(1, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'sleep 1' } } }));
    assert.deepEqual(r.accept(step(1, 'tool', 'DONE', { duration_seconds: 1.2, tool_info: { output: 'Duration: 1s\nCommand exited with code 0.\nNo output from the command.' } })),
      ['  ⎿  (no output)  1.2s']);
    assert.equal(r.stats.errors, 0);
    r.accept(step(2, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls /nope' } } }));
    assert.deepEqual(r.accept(step(2, 'tool', 'DONE', { tool_info: { output: 'Command exited with code 2.\n\nCommand output:\nls: cannot access /nope\r\n' } })),
      ['  ⎿  exit 2', '     ls: cannot access /nope']);
    assert.equal(r.stats.errors, 1, 'the status bar counts it');
  });

  test('a plan lists its steps once, then only what changed; edits without content in the stream just say so', () => {
    const r = createRenderer();
    const plan = (...status) => status.map((s, i) => ({ status: s, title: `step ${i + 1}` }));
    const call = (i, name, parameters, output) => {
      r.accept(step(i, 'tool', 'ACTIVE', { tool_name: name, tool_info: { parameters } }));
      return r.accept(step(i, 'tool', 'DONE', { tool_name: name, tool_info: { parameters, ...(output ? { output } : {}) } }));
    };
    assert.deepEqual(call(1, 'update_steps', { steps: plan('in_progress', 'pending', 'pending') }, 'Created At: x\nCompleted At: y\nOK'),
      ['  ⎿  ▸ step 1', '     ○ step 2', '     ○ step 3']);
    assert.deepEqual(call(2, 'update_steps', { steps: plan('done', 'in_progress', 'pending') }), ['  ⎿  ✔ step 1', '     ▸ step 2']);
    assert.deepEqual(call(3, 'update_steps', { steps: plan('done', 'in_progress', 'pending') }), ['  ⎿  no change']);
    assert.deepEqual(call(4, 'write_file', { Path: '/w/a.txt' }), ['  ⎿  written']);
    assert.deepEqual(call(5, 'replace_file_content', { TargetFile: '/w/b.rs' }), ['  ⎿  edited']);
    assert.deepEqual(r.accept(step(6, 'tool', 'ACTIVE', { tool_name: 'update_steps', tool_info: { parameters: { steps: plan('done', 'done', 'pending') } } })), ['● Plan(2/3)']);
    assert.deepEqual(r.accept(step(7, 'tool', 'ACTIVE', { tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: '/w/c.rs' } } })), ['● Read(/w/c.rs)']);
    assert.deepEqual(r.accept(step(8, 'tool', 'ACTIVE', { tool_name: 'schedule', tool_info: { parameters: { DurationSeconds: 2, Prompt: 'check clippy' } } })), ['● Wait(2s · check clippy)']);
  });

  test('response text is a bullet block with a hanging indent, set off from tool output; deltas join across events', () => {
    const r = createRenderer();
    assert.deepEqual(r.accept(step(5, 'agent_response', 'ACTIVE', { text_delta: 'Hel' })), []);
    assert.deepEqual(r.accept(step(5, 'agent_response', 'ACTIVE', { text_delta: 'lo\nwor' })), ['● Hello']);
    assert.deepEqual(r.accept(step(5, 'agent_response', 'DONE', { text_delta: 'ld' })), ['  world']);
    r.accept(step(6, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'x' } } }));
    r.accept(step(6, 'tool', 'DONE', { tool_info: { output: 'y' } }));
    assert.deepEqual(r.accept(step(7, 'agent_response', 'DONE', { text_delta: 'Done.' })), ['', '● Done.']);
  });

  test('an open text fragment is flushed before the next tool line', () => {
    const r = createRenderer();
    r.accept(step(5, 'agent_response', 'ACTIVE', { text_delta: 'thinking' }));
    assert.deepEqual(r.accept(step(6, 'tool', 'ACTIVE', { tool_name: 'grep' })), ['● thinking', '● grep']);
  });

  test('usage is counted once per step; unknown events are ignored', () => {
    const r = createRenderer();
    const usage = { input_tokens: 10, output_tokens: 2 };
    r.accept(step(1, 'agent_response', 'ACTIVE', { usage }));
    r.accept(step(1, 'agent_response', 'DONE', { usage }));
    assert.deepEqual(r.accept({ event: 'mystery' }), []);
    assert.equal(r.stats.input_tokens, 10);
    assert.equal(r.stats.output_tokens, 2);
  });

  test('footer reports status, counters and the last tool while running', () => {
    const r = createRenderer();
    r.accept(step(2, 'tool', 'ACTIVE', { tool_name: 'grep' }));
    const job = { id: 'j1', model: 'm', started_at: new Date(0).toISOString() };
    const text = footer({ job, status: 'running', stats: r.stats, now: 65_000 });
    assert.match(text, /^● running · j1 · ◆ m {2}› grep · ↓0 ↑0 · ▶ 1 · 1m05s$/);
  });

  test('footer always fits the width: the id shortens, then low-value fields drop, the status and time stay', () => {
    const job = { id: 'research-mvwgxqz7-e58263f0', model: 'gemini-4-hydrogen', account: 'work1', started_at: new Date(0).toISOString() };
    const stats = { tools: 42, errors: 2, input_tokens: 123456, output_tokens: 4567, last_tool: 'run_command' };
    for (const width of [200, 120, 100, 80, 60, 40, 24, 12]) {
      const line = footer({ job, status: 'running', stats, now: 65_000, width });
      assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)} wide`);
      if (width >= 24) assert.match(line, /^● running.*1m05s$/, `${width} keeps status and time`);
    }
    assert.match(footer({ job, status: 'running', stats, now: 65_000, width: 100 }), /research·e582/, 'the id shortens before anything is dropped');
    assert.doesNotMatch(footer({ job, status: 'running', stats, now: 65_000, width: 60 }), /@work1|◆/, 'model and account go first');
  });

  test('footer colours the status and errors, resetting only the foreground so a bar background survives', () => {
    const job = { id: 'j1', started_at: new Date(0).toISOString() };
    const line = footer({ job, status: 'error', stats: { tools: 0, errors: 3, input_tokens: 0, output_tokens: 0 }, now: 1000, color: true });
    assert.match(line, /\x1b\[31m✘ error\x1b\[39m/);
    assert.match(line, /\x1b\[31m✘ 3\x1b\[39m/);
    assert.doesNotMatch(line, /\x1b\[0m/, 'no full reset');
  });
});

describe('inspect command', () => {
  test('follows a running job to its end and exits with the job code', async () => {
    const sb = sandbox('inspect-follow');
    const events = [
      step(2, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' } } }),
      step(2, 'tool', 'DONE', { tool_info: { output: 'a.txt' } }),
    ];
    const started = run(sb, ['research', '--prompt', 'a topic'], { FAKE_AGY_EVENTS: JSON.stringify(events), FAKE_AGY_SLEEP_MS: '600' });
    const id = jobIdOf(started.stdout);
    const view = run(sb, ['inspect', id]);
    assert.equal(view.code, 0, view.stderr);
    assert.match(view.stdout, /● Bash\(ls\)\n {2}⎿ {2}a\.txt/);
    await waitForJob(sb, id);
  });

  test('--no-follow prints what exists and unknown jobs fail', () => {
    const sb = sandbox('inspect-nofollow');
    assert.equal(run(sb, ['inspect', 'no-such-job']).code, 1);
    assert.equal(run(sb, ['inspect', '--no-follow']).code, 1, 'no jobs recorded');
  });
});
