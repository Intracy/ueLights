import os from 'node:os';

/** Broadcast-Adressen aller IPv4-Netze dieses Rechners (plus 255.255.255.255). */
export function broadcastAddresses(): string[] {
  const out = new Set<string>(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      // Docker-/Container-Brücken überspringen
      if (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) continue;
      out.add(ip.map((b, i) => (b | (~mask[i] & 255)) & 255).join('.'));
    }
  }
  return [...out];
}
