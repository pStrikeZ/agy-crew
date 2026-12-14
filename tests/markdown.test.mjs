import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarkdown, inline } from '../companion/markdown.mjs';
import { createRenderer } from '../companion/inspect.mjs';
import { stripAnsi, visibleWidth, wrapAnsi } from '../companion/textwidth.mjs';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const say = (r, text, state = 'DONE', index = 1) => r.accept({ event: 'step_update', step_update: { step_index: index, step_type: 'agent_response', state, text_delta: text } });

test('inline spans: bold, italic, strike, code and links; code and urls are left alone', () => {
  assert.equal(inline('a **b** c'), 'a \x1b[1mb\x1b[22m c');
  assert.equal(inline('*i* and _j_'), '\x1b[3mi\x1b[23m and \x1b[3mj\x1b[23m');
  assert.equal(inline('~~x~~'), '\x1b[9mx\x1b[29m');
  assert.equal(plain(inline('`a **b** c`')), 'a **b** c', 'no emphasis inside code');
  assert.equal(plain(inline('[t](https://x/a_b_c)', { links: 'text' })), 't (https://x/a_b_c)', 'underscores in a url stay');
  assert.ok(inline('[t](https://x/a_b_c)').includes('https://x/a_b_c'), 'also inside the hyperlink');
  assert.equal(inline('2 * 3 * 4 and snake_case_name'), '2 * 3 * 4 and snake_case_name', 'not emphasis');
  assert.match(inline('**bold with `code`**'), /\x1b\[1mbold with \x1b\[36mcode\x1b\[39m\x1b\[22m/, 'nesting keeps both');
});

test('blocks: headings, lists, quotes, rules, tables', () => {
  const md = createMarkdown();
  assert.equal(md.line('## Title'), '\x1b[1mTitle\x1b[22m');
  assert.equal(md.line('# Top'), '\x1b[4m\x1b[1mTop\x1b[22m\x1b[24m');
  assert.equal(md.line('- one'), '• one');
  assert.equal(md.line('  * two **x**'), '  • two \x1b[1mx\x1b[22m');
  assert.equal(plain(md.line('3. third')), '3. third');
  assert.equal(plain(md.line('> q')), '▎ q');
  assert.equal(plain(md.line('---')), '─'.repeat(24));
  assert.equal(plain(md.line('| a | b |')), 'a │ b');
  assert.equal(plain(md.line('|---|:-:|')), '─'.repeat(24));
});

test('fenced code: markers drop out, lines get a gutter and are not interpreted, an unclosed fence resets', () => {
  const md = createMarkdown();
  assert.equal(plain(md.line('```js')), '▏ js');
  assert.equal(plain(md.line('const a = **1**;')), '▏ const a = **1**;');
  assert.equal(plain(md.line('')), '▏ ');
  assert.equal(md.line('```'), null);
  assert.equal(md.line('after'), 'after');
  md.line('```');
  md.reset();
  assert.equal(md.line('**x**'), '\x1b[1mx\x1b[22m', 'back to normal text');
});

test('the renderer renders Markdown only with colour, and keeps the hanging indent in code blocks', () => {
  const raw = createRenderer();
  assert.deepEqual(say(raw, '**hi**\n- x'), ['● **hi**', '  - x'], 'plain output is the Markdown source');
  const r = createRenderer({ color: true });
  const lines = say(r, '## T\n```\ncode\n\nmore\n```\ndone').map(plain);
  assert.deepEqual(lines, ['● T', '  ▏ code', '  ▏ ', '  ▏ more', '  done']);
});

test('a link shows only its label and is clickable (OSC 8); AGY_CREW_LINKS=text spells the address out', () => {
  const out = inline('see [docs](https://x.y/a_b?c=1) now');
  assert.match(out, /\x1b\]8;;https:\/\/x\.y\/a_b\?c=1\x07.*docs.*\x1b\]8;;\x07 now$/);
  assert.equal(stripAnsi(out), 'see docs now', 'no address on screen, no width taken');
  assert.equal(visibleWidth(out), 'see docs now'.length);
  assert.equal(plain(inline('[docs](https://x.y)', { links: 'text' })), 'docs (https://x.y)');
});

test('file and relative links show just their label, so reports full of them stay readable', () => {
  assert.equal(inline('see [accounts.mjs](file:///home/u/repo/companion/accounts.mjs#L10) and [b](src/b.mjs)'), 'see accounts.mjs and b');
  assert.equal(inline('[a](file:///x)', { links: 'text' }), 'a', 'also with AGY_CREW_LINKS=text');
});

test('only web and mail addresses become links, and control characters cannot end the sequence early', () => {
  assert.equal(inline('[x](javascript:alert)'), 'x');
  assert.equal(inline('[x](file:///etc/passwd)'), 'x');
  const evil = inline('[x](https://a.b/\x07\x1b]0;pwned\x07)');
  assert.equal((evil.match(/\x07/g) || []).length, 2, 'only our own open and close terminators');
  assert.match(inline('[m](mailto:a@b.c)'), /\x1b\]8;;mailto:a@b\.c\x07/);
});

test('model text cannot carry escape sequences of its own', () => {
  const r = createRenderer({ color: true });
  const [line] = say(r, 'hi \x1b]0;title\x07 \x1b[2Jthere');
  assert.ok(!/\x1b\]0;/.test(line) && !/\x1b\[2J/.test(line));
});

test('wrapping keeps a hyperlink whole: closed at the break, reopened on the next row, no width taken', () => {
  const line = `\x1b]8;;https://x.y\x07${'a'.repeat(10)}\x1b]8;;\x07 end`;
  const rows = wrapAnsi(line, 6);
  assert.deepEqual(rows.map((r) => stripAnsi(r)), ['aaaaaa', 'aaaa e', 'nd']);
  assert.ok(rows[0].endsWith('\x1b]8;;\x07'), 'first row closes the link');
  assert.ok(rows[1].startsWith('\x1b]8;;https://x.y\x07'), 'second row reopens it');
  assert.equal(rows[2].includes('\x1b]8;;https'), false);
});
