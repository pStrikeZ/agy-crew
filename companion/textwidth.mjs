// Terminal cell widths and ANSI-aware wrapping, shared by the inspect views.
const SGR = /\x1b\[[0-9;]*m/y;
// OSC 8 hyperlink open/close: ESC ] 8 ; params ; URI (BEL | ESC \). It takes no cells.
const OSC8 = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/y;
const OSC8_CLOSE = '\x1b]8;;\x07';
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\]8;[^;\x07\x1b]*;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

/** Terminal cell width of a code point: 2 for East Asian wide and emoji. */
export function charWidth(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0;
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd) ? 2 : 1;
}

export const visibleWidth = (text) => {
  let w = 0;
  for (const ch of stripAnsi(text)) w += charWidth(ch.codePointAt(0));
  return w;
};

/** Hard-wrap one line to `width` cells. Colour set before a break is
 *  re-applied on the next row, so wrapped rows keep their styling; a hyperlink
 *  that spans a break is closed on the row and opened again on the next. */
export function wrapAnsi(line, width) {
  const rows = [];
  let row = '', w = 0, active = '', link = '';
  for (let i = 0; i < line.length;) {
    OSC8.lastIndex = i;
    const o = OSC8.exec(line);
    if (o) {
      row += o[0];
      link = o[1] ? o[0] : '';
      i += o[0].length;
      continue;
    }
    SGR.lastIndex = i;
    const m = SGR.exec(line);
    if (m) {
      row += m[0];
      active = m[0] === '\x1b[0m' ? '' : active + m[0];
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(line.codePointAt(i));
    i += ch.length;
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > width && w > 0) {
      rows.push(row + (active ? '\x1b[0m' : '') + (link ? OSC8_CLOSE : ''));
      row = active + link; w = 0;
    }
    row += ch; w += cw;
  }
  rows.push(row);
  return rows;
}


/** Cut styled `text` to `width` cells, ending in an ellipsis when something was cut. */
export function truncateAnsi(text, width) {
  if (visibleWidth(text) <= width) return text;
  const head = wrapAnsi(text, Math.max(1, width - 1))[0].replace(/(\x1b\[0m)?$/, '');
  return /\x1b/.test(head) ? `${head}\x1b[0m…` : `${head}…`;
}
