// A small line-by-line Markdown renderer for the model's text in `inspect`.
// The reply streams in as whole lines, so each line is rendered as it arrives;
// the only state carried between lines is whether a code fence is open.
// Styles reset only what they set (22 bold, 23 italic, 24 underline, 29 strike,
// 39 colour), so they nest and a bar's background is never cut.
//
// Not a full CommonMark: headings, emphasis, inline code, links, lists, quotes,
// rules, fenced code and table rows. Emphasis does not span lines.
import { palette } from './palette.mjs';

const sgr = (on, off) => (text) => `\x1b[${on}m${text}\x1b[${off}m`;
const S = {
  bold: sgr('1', '22'), italic: sgr('3', '23'), underline: sgr('4', '24'), strike: sgr('9', '29'),
  code: sgr('36', '39'), link: sgr('4;34', '24;39'),
  muted: (text) => `\x1b[${palette('muted')}m${text}\x1b[39m`,
};

const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** A link. Web and mail addresses show only their label and the terminal makes it clickable (OSC 8),
 *  or, with AGY_CREW_LINKS=text, the address follows the label. Every other target (file: paths,
 *  relative paths, anything else) shows just the label: reports are full of file links, and a long
 *  path after each would bury the text; a file: link would not open from a terminal on another host
 *  anyway. The address comes from model text, so control characters are dropped: none can end the
 *  sequence early. */
function link(label, url, mode) {
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return label;
  const safe = url.replace(CONTROL, '');
  if (mode === 'text') return `${S.link(label)} ${S.muted(`(${safe})`)}`;
  return `\x1b]8;;${safe}\x07${S.link(label)}\x1b]8;;\x07`;
}

/** Inline spans of one line. Code and links are lifted out first so their contents are left alone. */
export function inline(text, { links = process.env.AGY_CREW_LINKS } = {}) {
  const slots = [];
  const keep = (styled) => { slots.push(styled); return `\u0000${slots.length - 1}\u0000`; };
  let t = text
    .replace(/(`+)(.+?)\1/g, (_m, _ticks, code) => keep(S.code(code)))
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => keep(link(label, url, links)));
  t = t
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g, (_m, a, b) => S.bold(a ?? b))
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, (_m, a) => S.strike(a))
    .replace(/(?<![*\w])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![*\w])/g, (_m, a) => S.italic(a))
    .replace(/(?<![\w])_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/g, (_m, a) => S.italic(a));
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i) => slots[Number(i)]);
}

const FENCE = /^\s*(```+|~~~+)\s*([\w+#.-]*)/;

/** A renderer with its own fence state. line(raw) → the styled line, or null for a line to leave out
 *  (a fence marker). reset() forgets an unclosed fence, e.g. at the end of a reply. */
export function createMarkdown(options) {
  let fence = null;
  return {
    reset() { fence = null; },
    line(raw) {
      const open = FENCE.exec(raw);
      if (fence) {
        if (open && open[1][0] === fence[0] && open[1].length >= fence.length && !open[2]) { fence = null; return null; }
        return `${S.muted('▏')} ${raw}`;
      }
      if (open) { fence = open[1]; return open[2] ? S.muted(`▏ ${open[2]}`) : null; }
      let m;
      if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw))) {
        const title = inline(m[2], options);
        return m[1].length === 1 ? S.underline(S.bold(title)) : S.bold(title);
      }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) return S.muted('─'.repeat(24));
      if ((m = /^\s{0,3}>\s?(.*)$/.exec(raw))) return `${S.muted('▎')} ${inline(m[1], options)}`;
      if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(raw))) return `${m[1]}• ${inline(m[2], options)}`;
      if ((m = /^(\s*)(\d+[.)])\s+(.*)$/.exec(raw))) return `${m[1]}${S.muted(m[2])} ${inline(m[3], options)}`;
      if (/^\s*\|.*\|\s*$/.test(raw)) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(raw)) return S.muted('─'.repeat(24));
        return raw.trim().slice(1, -1).split('|').map((c) => inline(c.trim(), options)).join(S.muted(' │ '));
      }
      return inline(raw, options);
    },
  };
}
