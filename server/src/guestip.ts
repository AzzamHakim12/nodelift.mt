import os from 'node:os';

/**
 * Why an address can never reach a guest from the worker, or undefined when it can be tried.
 * 0.0.0.0 reaches the worker itself (seen in the lab: VME listed it for a migrated VM).
 */
export function guestIpProblem(ip: string, own: Set<string> = workerAddresses()): string | undefined {
  const a = ip.trim().toLowerCase();
  if (a === 'localhost') return 'is the worker itself';
  const v4 = a.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [b0, b1] = v4.slice(1, 3).map(Number);
    if (v4.slice(1).some((x) => Number(x) > 255)) return 'is not a valid IPv4 address';
    if (b0 === 0) return 'is not a real address (0.x.x.x)';
    if (b0 === 127) return 'is a loopback address';
    if (b0 === 169 && b1 === 254) return 'is a link-local address (169.254.x.x): the guest got no address from DHCP';
    if (b0 >= 224) return 'is a multicast or broadcast address';
  } else if (a.includes(':')) {
    if (!/^[0-9a-f:.]+$/.test(a)) return 'is not a valid IPv6 address';
    if (a === '::' || a === '::1') return 'is not a real address';
    if (/^fe[89ab]/.test(a)) return 'is a link-local address';
    if (/^ff/.test(a)) return 'is a multicast address';
  }
  if (own.has(a)) return 'belongs to the worker itself';
  return undefined;
}

/** Every address of the worker's own interfaces, lower case. */
export function workerAddresses(): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) out.add(i.address.toLowerCase());
  return out;
}

/** The addresses that can be tried, in order, without duplicates. */
export function usableGuestIps(ips: Array<string | undefined | null>): string[] {
  const own = workerAddresses();
  return [...new Set(ips.filter((x): x is string => !!x && /^[0-9a-fA-F.:]+$/.test(x)).map((x) => x.trim()))]
    .filter((x) => !guestIpProblem(x, own));
}
