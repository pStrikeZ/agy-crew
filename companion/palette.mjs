// Colours for the full-screen views, by how many colours the terminal can show.
//
// Terminals report this badly (Windows Terminal inside tmux supports truecolor
// but sets no COLORTERM), so AGY_CREW_COLOR_DEPTH=16|256|truecolor overrides
// the guess. The guess: COLORTERM says truecolor, else a TERM with "256color"
// (tmux's default is one), else the 16 theme colours, which always work.
//
// Each role is an SGR parameter string. Foregrounds are reset with 39 and
// backgrounds with 49 by the caller, so a bar's background survives them.

export function colorDepth(env = process.env) {
  const forced = String(env.AGY_CREW_COLOR_DEPTH || '').toLowerCase();
  if (forced === '16' || forced === '256') return Number(forced);
  if (forced === 'truecolor' || forced === '24bit') return 24;
  if (/truecolor|24bit/i.test(env.COLORTERM || '')) return 24;
  return /256color/i.test(env.TERM || '') ? 256 : 16;
}

const ROLES = {
  //             16 colours   256 colours        truecolor
  bar:      ['100',        '48;5;237',        '48;2;44;46;56'],    // status bar, active tab
  select:   ['100',        '48;5;239',        '48;2;62;66;82'],    // selected overview row
  muted:    ['37',         '38;5;249',        '38;2;168;172;186'], // secondary text on the bar or the plain background
};

/** SGR parameters for `role` at the terminal's colour depth. */
export function palette(role, env = process.env) {
  const depth = colorDepth(env);
  return ROLES[role][depth === 24 ? 2 : depth === 256 ? 1 : 0];
}
