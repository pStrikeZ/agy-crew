import test from 'node:test';
import assert from 'node:assert/strict';
import { agyCalls, run, sandbox } from './helpers.mjs';

const modelOf = (sb) => { const argv = agyCalls(sb).at(-1); return argv[argv.indexOf('--model') + 1]; };

test('defaults, aliases and --effort resolve to Gemini 4 ids, xhigh included', () => {
  const sb = sandbox('models-resolve');
  for (const [args, model] of [
    [[], 'gemini-4-hydrogen-low'],
    [['--effort', 'xhigh'], 'gemini-4-hydrogen-xhigh'],
    [['--model', 'neon', '--effort', 'xhigh'], 'gemini-4-neon-xhigh'],
    [['--model', 'gemini-4-hydrogen-xhigh'], 'gemini-4-hydrogen-xhigh'],
    [['--model', 'gemini-pro-orchestrator'], 'gemini-pro-orchestrator'],
  ]) {
    const r = run(sb, ['ask', ...args, '--prompt', 'hi']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(modelOf(sb), model, args.join(' '));
  }
  const carbon = run(sb, ['ask', '--model', 'carbon', '--effort', 'xhigh', '--prompt', 'hi']);
  assert.equal(carbon.code, 0, carbon.stderr);
  assert.equal(modelOf(sb), 'gemini-4-carbon-high', 'Carbon has no xhigh: its highest tier');
});

test('retired aliases and unknown efforts are refused before agy runs', () => {
  const sb = sandbox('models-refuse');
  for (const args of [['--model', 'flash'], ['--effort', 'max']]) {
    assert.equal(run(sb, ['ask', ...args, '--prompt', 'hi']).code, 1, args.join(' '));
  }
  assert.equal(agyCalls(sb).length, 0);
});
