import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { dmxValues, parseDmxChannels, type DmxChannel, type Light, type NativeEffect, type Rgb } from '@uelights/shared';
import { broadcastAddresses } from './net.js';
import { DriverError, type DriverCapabilities, type LightDriver } from './types.js';

// ---------------------------------------------------------------------------
// Art-Net 4: DMX über das lokale Netz (UDP 6454). Gedacht für den Atomos Sun Dragon,
// funktioniert mit jedem Art-Net-Gerät und mit DMX-Lichtern hinter einem Art-Net-Knoten.
// ---------------------------------------------------------------------------

export const ARTNET_PORT = 6454;
const ID = Buffer.from('Art-Net\0', 'latin1');
const OP_POLL = 0x2000;
const OP_POLL_REPLY = 0x2100;
const OP_DMX = 0x5000;
const PROTOCOL = 14;

function header(op: number, size: number): Buffer {
  const b = Buffer.alloc(size);
  ID.copy(b);
  b.writeUInt16LE(op, 8);
  b.writeUInt16BE(PROTOCOL, 10);
  return b;
}

export function encodePoll(): Buffer {
  return header(OP_POLL, 14);
}

export function encodeDmx(universe: number, sequence: number, data: Uint8Array): Buffer {
  const b = header(OP_DMX, 18 + data.length);
  b[12] = sequence;
  b[14] = universe & 0xff;
  b[15] = (universe >> 8) & 0x7f;
  b.writeUInt16BE(data.length, 16);
  b.set(data, 18);
  return b;
}

export interface ArtNetNode {
  ip: string;
  name: string;
  /** Universen, auf die das Gerät hört */
  universes: number[];
}

export function decodePollReply(b: Buffer, ip: string): ArtNetNode | null {
  if (b.length < 194 || !b.subarray(0, 8).equals(ID) || b.readUInt16LE(8) !== OP_POLL_REPLY) return null;
  const text = (from: number, len: number) => b.subarray(from, from + len).toString('utf8').replace(/\0[\s\S]*$/, '').trim();
  const universes: number[] = [];
  for (let i = 0; i < Math.min(4, b.readUInt16BE(172)); i++) {
    // Bit 7: Anschluss gibt DMX aus dem Netz aus
    if (b[174 + i] & 0x80) universes.push(((b[18] & 0x7f) << 8) | ((b[19] & 0x0f) << 4) | (b[190 + i] & 0x0f));
  }
  return { ip, name: text(44, 64) || text(26, 18) || 'Art-Net-Gerät', universes };
}

/** Ein Universum auf einem Gerät: alle Lichter darauf teilen sich dasselbe Paket mit 512 Kanälen. */
interface Universe {
  host: string;
  universe: number;
  data: Uint8Array;
  /** Kanaltest: überschreibt einzelne Kanäle für kurze Zeit */
  overlay: Map<number, number>;
  overlayTimer?: NodeJS.Timeout;
  sequence: number;
  lastSent: number;
  flushTimer?: NodeJS.Timeout;
  keepAlive?: NodeJS.Timeout;
  darkRepeats: number;
}

export interface ArtNetTimings {
  minGapMs: number;
  keepAliveMs: number;
  port: number;
  /** Lokaler Port; Geräte antworten laut Norm an 6454 */
  localPort: number;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ArtNetHub {
  private ready: Promise<dgram.Socket> | null = null;
  private universes = new Map<string, Universe>();
  private nodes = new Map<string, ArtNetNode>();
  private stopped = false;
  private t: ArtNetTimings;
  error: string | null = null;

  constructor(timings: Partial<ArtNetTimings> = {}) {
    this.t = { minGapMs: 25, keepAliveMs: 1000, port: ARTNET_PORT, localPort: ARTNET_PORT, ...timings };
  }

  private open(localPort: number): Promise<dgram.Socket> {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', reject);
      sock.bind(localPort, () => {
        sock.removeListener('error', reject);
        sock.on('error', (err) => (this.error = `Art-Net: ${err.message}`));
        sock.on('message', (buf, rinfo) => this.onMessage(buf, rinfo.address));
        sock.setBroadcast(true);
        resolve(sock);
      });
    });
  }

  private socket(): Promise<dgram.Socket> {
    // Ist 6454 schon belegt (anderes Lichtprogramm auf demselben Rechner), klappt das Senden trotzdem
    this.ready ??= this.open(this.t.localPort).catch(() => this.open(0));
    return this.ready;
  }

  private onMessage(buf: Buffer, ip: string): void {
    const node = decodePollReply(buf, ip);
    if (!node) return;
    const known = this.nodes.get(ip);
    // Geräte mit mehr als vier Anschlüssen antworten mehrfach
    if (known) node.universes = [...new Set([...known.universes, ...node.universes])].sort((a, b) => a - b);
    this.nodes.set(ip, node);
  }

  private async send(packet: Buffer, host: string): Promise<void> {
    if (this.stopped) return;
    const sock = await this.socket();
    await new Promise<void>((resolve, reject) => {
      if (this.stopped) return resolve();
      sock.send(packet, this.t.port, host, (err) => (err ? reject(err) : resolve()));
    });
  }

  private get(host: string, universe: number): Universe {
    const key = `${host}|${universe}`;
    let u = this.universes.get(key);
    if (!u) {
      u = { host, universe, data: new Uint8Array(512), overlay: new Map(), sequence: 0, lastSent: 0, darkRepeats: 0 };
      this.universes.set(key, u);
    }
    return u;
  }

  /** Kanäle setzen (address 1–512). Mehrere Lichter im selben Universum landen in einem Paket. */
  set(host: string, universe: number, address: number, values: number[]): void {
    const u = this.get(host, universe);
    values.forEach((v, i) => {
      if (address - 1 + i < 512) u.data[address - 1 + i] = v;
    });
    this.schedule(u);
  }

  /** Einzelne Kanäle kurz auf einen Wert setzen, um die Kanalbelegung eines Lichts herauszufinden. */
  testChannels(host: string, universe: number, channels: number[], ms = 2000): void {
    const u = this.get(host, universe);
    clearTimeout(u.overlayTimer);
    u.overlay = new Map(channels.map((c) => [c - 1, 255]));
    this.schedule(u);
    u.overlayTimer = setTimeout(() => {
      u.overlay.clear();
      this.schedule(u);
    }, ms);
  }

  private schedule(u: Universe): void {
    if (this.stopped || u.flushTimer) return;
    u.darkRepeats = 0;
    u.flushTimer = setTimeout(() => {
      u.flushTimer = undefined;
      this.flush(u);
    }, Math.max(2, u.lastSent + this.t.minGapMs - Date.now()));
  }

  private flush(u: Universe): void {
    const frame = u.data.slice();
    for (const [i, v] of u.overlay) frame[i] = v;
    u.sequence = (u.sequence % 255) + 1;
    u.lastSent = Date.now();
    this.send(encodeDmx(u.universe, u.sequence, frame), u.host).then(
      () => (this.error = null),
      (err: Error) => (this.error = `${u.host}: ${err.message}`),
    );
    // Art-Net-Geräte erwarten ein fortlaufendes Signal. Ist alles dunkel, nach ein paar
    // Wiederholungen aufhören, damit andere Steuerungen wieder frei sind.
    clearTimeout(u.keepAlive);
    u.darkRepeats = frame.some((v) => v > 0) ? 0 : u.darkRepeats + 1;
    if (u.darkRepeats <= 4) u.keepAlive = setTimeout(() => this.flush(u), this.t.keepAliveMs);
  }

  /** Ein Gerät gezielt fragen, ob es Art-Net spricht. */
  async poll(host: string, timeoutMs = 1500): Promise<ArtNetNode | null> {
    const ip = (await dns.lookup(host, 4)).address;
    this.nodes.delete(ip);
    await this.send(encodePoll(), ip);
    for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
      await wait(50);
      if (this.nodes.has(ip)) {
        await wait(100);
        return this.nodes.get(ip) ?? null;
      }
    }
    return null;
  }

  /** Alle Art-Net-Geräte im Netz finden. */
  async scan(timeoutMs = 2500): Promise<ArtNetNode[]> {
    this.nodes.clear();
    const ask = () => Promise.all(broadcastAddresses().map((a) => this.send(encodePoll(), a).catch(() => undefined)));
    await ask();
    await wait(timeoutMs / 2);
    await ask();
    await wait(timeoutMs / 2);
    return [...this.nodes.values()];
  }

  /** Beim Beenden bleibt der letzte Stand stehen, es wird nichts dunkel geschaltet. */
  stop(): void {
    this.stopped = true;
    for (const u of this.universes.values()) {
      clearTimeout(u.flushTimer);
      clearTimeout(u.keepAlive);
      clearTimeout(u.overlayTimer);
    }
    this.ready?.then((s) => s.close()).catch(() => undefined);
  }
}

/** Ist unter der Adresse überhaupt ein Gerät? Auch eine abgelehnte Verbindung ist eine Antwort. */
function reachable(host: string, port = 80, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', (err: NodeJS.ErrnoException) => done(err.code === 'ECONNREFUSED'));
  });
}

interface ArtNetSnapshot {
  color: Rgb;
  brightness: number;
}

const int = (v: unknown, fallback: number, min: number, max: number) => {
  const n = Math.round(Number(v ?? fallback));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Ein DMX-Licht an einer Startadresse in einem Art-Net-Universum. */
export class ArtNetDriver implements LightDriver {
  readonly capabilities: DriverCapabilities = { realtime: false, color: true, native: false, fast: true };
  private readonly channels: DmxChannel[];
  private readonly configError?: string;
  /** DMX lässt sich nicht auslesen, deshalb merkt sich der Treiber den letzten Stand */
  private last: ArtNetSnapshot | null = null;
  private used = false;

  constructor(readonly light: Light, private hub: ArtNetHub) {
    const { channels, error } = parseDmxChannels(light.config.dmxChannels);
    this.channels = channels;
    this.configError = error;
  }

  private get host(): string {
    const host = this.light.config.host;
    if (!host) throw new DriverError('Keine IP-Adresse für das Art-Net-Gerät hinterlegt');
    return host;
  }
  private get universe(): number {
    return int(this.light.config.dmxUniverse, 0, 0, 32767);
  }
  private get address(): number {
    return int(this.light.config.dmxAddress, 1, 1, 512);
  }

  private write(color: Rgb, brightness: number): void {
    if (this.configError) throw new DriverError(`Kanalbelegung: ${this.configError}`);
    this.hub.set(this.host, this.universe, this.address, dmxValues(this.channels, color, brightness));
    this.used = true;
  }

  ledCount(): number {
    return 1;
  }

  async probe() {
    if (this.configError) return { ok: false, detail: `Kanalbelegung: ${this.configError}` };
    const end = this.address + this.channels.length - 1;
    if (end > 512) return { ok: false, detail: `Startadresse zu hoch: Das Licht bräuchte Kanäle bis ${end}, möglich sind 512` };
    try {
      const node = await this.hub.poll(this.host);
      if (!node) {
        return {
          ok: false,
          detail: (await reachable(this.host))
            ? 'Gerät ist im Netz, antwortet aber nicht auf Art-Net. Im Menü des Controllers Art-Net als Steuerung einschalten. Befehle werden trotzdem gesendet.'
            : 'Unter dieser Adresse antwortet kein Gerät',
        };
      }
      const where = `Universum ${this.universe}, Kanal ${this.address}–${end}`;
      if (node.universes.length && !node.universes.includes(this.universe)) {
        return { ok: false, detail: `${node.name} hört auf Universum ${node.universes.join(', ')}, eingestellt ist ${this.universe}` };
      }
      return { ok: true, detail: `${node.name} · ${where}` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }

  async snapshot(): Promise<ArtNetSnapshot | null> {
    return this.last;
  }

  async restore(raw: unknown): Promise<void> {
    const s = raw as ArtNetSnapshot | null;
    return s ? this.setColor(s.color, s.brightness) : this.off();
  }

  async setColor(color: Rgb, brightness: number): Promise<void> {
    this.write(color, brightness);
    this.last = { color, brightness };
  }

  async listNative(): Promise<NativeEffect[]> {
    return [];
  }

  async playNative(): Promise<void> {
    throw new DriverError('DMX-Lichter haben keine Hersteller-Effekte');
  }

  async off(): Promise<void> {
    if (this.configError) return;
    // Alle Kanäle auf 0, auch feste Werte
    this.hub.set(this.host, this.universe, this.address, this.channels.map(() => 0));
    this.used = true;
    this.last = null;
  }

  /** Licht entfernt oder umgestellt: seine bisherigen Kanäle freigeben */
  dispose(): void {
    if (this.used && this.light.config.host) void this.off();
  }
}
