import fs from 'node:fs';
import { tokenPaths } from './state.mjs';

/** The email claim of an unverified JWT (we only label accounts with it). */
function jwtEmail(jwt) {
  try {
    const part = String(jwt).split('.')[1];
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof claims.email === 'string' ? claims.email : null;
  } catch { return null; }
}

/** A plain email field (agy also stores the account as `id_token_email`). */
const plainEmail = (value) => (typeof value === 'string' && /^[^@\s]+@[^@\s]+$/.test(value) ? value : null);

/** Parse a single file-backed agy token file, or null when absent/unreadable. */
export function parseTokenFile(file) {
  let json;
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const t = json.token && typeof json.token === 'object' ? json.token : {};
  const expiry = typeof t.expiry === 'number' ? (t.expiry < 1e12 ? t.expiry * 1000 : t.expiry) : Date.parse(t.expiry);
  return {
    access_token: t.access_token || null,
    expiry_ms: Number.isFinite(expiry) ? expiry : null,
    email: jwtEmail(t.id_token) || jwtEmail(json.id_token) || plainEmail(t.id_token_email) || plainEmail(json.id_token_email),
  };
}

/** Read a file-backed agy token: access token, expiry (ms) and account email.
 *  agy writes either `antigravity-oauth-token-unified` or `antigravity-oauth-token`,
 *  and records the account as an `id_token` JWT or a plain `id_token_email`.
 *  null when no readable token file is present. */
export function readToken(home) {
  for (const file of tokenPaths(home)) {
    const token = parseTokenFile(file);
    if (token) return token;
  }
  return null;
}
