import { HOME_ENV, globalHome } from '../identity.mjs';

/** Set env keys without leaving case-variant duplicates on Windows (where
 *  spreading process.env into a plain object preserves original key casing). */
function setEnv(env, overrides, platform) {
  if (platform === 'win32') {
    const lower = new Set(Object.keys(overrides).map((k) => k.toLowerCase()));
    for (const key of Object.keys(env)) {
      if (lower.has(key.toLowerCase())) delete env[key];
    }
  }
  return Object.assign(env, overrides);
}

/** Environment for one agy process. A pool account is a private HOME holding
 *  its own file-backed token; the SSH markers make agy store credentials in
 *  files instead of the OS keyring (which would be shared across HOMEs).
 *  `live` (home == null) is the user's own login and inherits the environment
 *  unchanged. */
export function accountEnv(home, base = process.env, platform = process.platform) {
  if (!home) return base;
  // Pinned before HOME moves: an agy-crew that this agy runs (a skill inside
  // a `start` session or a job) would otherwise look for the pool under the
  // account's or the shared HOME and find none.
  const overrides = {
    [HOME_ENV]: globalHome(),
    HOME: home,
    SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 1',
    SSH_CLIENT: '127.0.0.1 1 1',
    SSH_TTY: 'agy-crew-account',
  };
  if (platform === 'win32') overrides.USERPROFILE = home;
  return setEnv({ ...base }, overrides, platform);
}
