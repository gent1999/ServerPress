// TLS settings for the PostgreSQL pools (config/db.js).
//
// Default (DATABASE_SSL unset or "require"): exactly the previous behaviour --
// TLS on, certificate not verified -- which is what Neon needs.
// DATABASE_SSL=disable: plain TCP, for the Dell's PostgreSQL container, which is
// only reachable on a private Docker network and does not speak TLS. To avoid
// ever sending a remote database's credentials unencrypted, "disable" is only
// accepted when DATABASE_URL points at a local / private host.

const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[a-z0-9][a-z0-9_-]*)$/i;

export function isLocalDatabaseHost(host) {
  // Single-label names (Docker service names such as "server808-postgres"),
  // loopback and RFC 1918 addresses. Anything with a dot that isn't a private
  // IP -- e.g. *.neon.tech -- is treated as remote.
  return typeof host === 'string' && LOCAL_HOST.test(host);
}

function hostOf(connectionString) {
  try {
    return new URL(connectionString).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export function pgSslOption(connectionString = process.env.DATABASE_URL, env = process.env) {
  const mode = String(env.DATABASE_SSL ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'require') return { rejectUnauthorized: false };
  if (mode !== 'disable') {
    throw new Error('DATABASE_SSL must be "require" (default) or "disable"');
  }
  const host = hostOf(connectionString);
  if (!isLocalDatabaseHost(host)) {
    throw new Error('DATABASE_SSL=disable is only allowed for a local/private database host');
  }
  return false;
}
