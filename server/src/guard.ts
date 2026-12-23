import net from 'node:net';

/** The address the limit counts by: IPv6 by its /64, since one host can use any address in its prefix. */
export function limitKey(addr: string) {
  if (!net.isIPv6(addr)) return addr;
  const [head, tail = ''] = addr.split('%')[0].split('::');
  const h = head ? head.split(':') : [];
  const t = addr.includes('::') && tail ? tail.split(':') : [];
  const groups = addr.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

/**
 * Why a request that changes something must be refused as coming from another site, or null. Browsers send Origin on
 * such requests; another port on the same host is another origin, which SameSite=Strict alone does not stop.
 * Clients without Origin (curl, install.sh) are not browsers and pass.
 */
export function crossOrigin(h: { origin?: string; host?: string; 'sec-fetch-site'?: string }): string | null {
  if (h['sec-fetch-site'] && !['same-origin', 'none'].includes(h['sec-fetch-site'])) return `Sec-Fetch-Site is ${h['sec-fetch-site']}`;
  if (h.origin === undefined) return null;
  let host = '';
  try { host = new URL(h.origin).host; } catch { return `Origin ${h.origin} is not a URL`; }
  return host && host.toLowerCase() === (h.host ?? '').toLowerCase() ? null : `Origin ${h.origin} is not this server (${h.host ?? 'no Host'})`;
}
