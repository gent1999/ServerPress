// Express "trust proxy" setting, from TRUST_PROXY.
//
// Unset (Vercel today): Express's default is left untouched -- no behaviour change.
// On the Dell, the only way in is Caddy (Windows host) -> 127.0.0.1 port published by Docker ->
// ServerPress. Caddy appends the real visitor IP as the LAST X-Forwarded-For entry, and the
// request reaches the container from the Docker network gateway, so TRUST_PROXY=<gateway IP>
// (e.g. 172.30.141.1) or 1 makes req.ip -- and the contact/login rate limits -- the real
// visitor. A client-supplied X-Forwarded-For only adds entries to the left, which are not read.
//
// Accepted: a hop count 1-5, "false", or a comma list of loopback / linklocal / uniquelocal /
// IP / CIDR. "true" (trust every hop, so any client could spoof its IP) is refused.

const NAMED = new Set(['loopback', 'linklocal', 'uniquelocal']);
const IPV4_CIDR = /^(\d{1,3})(\.\d{1,3}){3}(\/([0-9]|[12]\d|3[0-2]))?$/;
const IPV6_CIDR = /^[0-9a-f:]+(\/(\d|[1-9]\d|1[01]\d|12[0-8]))?$/i;

export function trustProxySetting(raw = process.env.TRUST_PROXY) {
  const v = String(raw ?? '').trim();
  if (v === '') return null; // leave Express's default alone
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    if (n < 1 || n > 5) throw new Error('TRUST_PROXY hop count must be 1-5');
    return n;
  }
  if (v.toLowerCase() === 'false') return false;
  if (v.toLowerCase() === 'true') {
    throw new Error('TRUST_PROXY=true would let any client spoof its IP; use a hop count or a subnet list');
  }
  const parts = v.split(',').map((s) => s.trim()).filter(Boolean);
  for (const p of parts) {
    if (!NAMED.has(p.toLowerCase()) && !IPV4_CIDR.test(p) && !(p.includes(':') && IPV6_CIDR.test(p))) {
      throw new Error(`TRUST_PROXY: unsupported entry "${p}"`);
    }
  }
  return parts;
}
