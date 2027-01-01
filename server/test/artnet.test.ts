import dgram from 'node:dgram';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dmxValues, parseDmxChannels, type Light, type LightConfig } from '@uelights/shared';
import { ArtNetDriver, ArtNetHub, decodePollReply, encodeDmx } from '../src/connectors/artnet.js';

const values = (text: string, hex: [number, number, number], brightness = 100) =>
  dmxValues(parseDmxChannels(text).channels, { r: hex[0], g: hex[1], b: hex[2] }, brightness);

describe('DMX-Kanalbelegung', () => {
  it('mischt Weiß und Amber aus den passenden Farbanteilen', () => {
    const t = 'Rot, Grün, Blau, Amber, Weiß';
    expect(values(t, [255, 0, 0])).toEqual([255, 0, 0, 0, 0]);
    expect(values(t, [255, 255, 255])).toEqual([0, 0, 0, 0, 255]);
    expect(values(t, [255, 153, 0])).toEqual([0, 0, 0, 255, 0]);
    expect(values(t, [0, 0, 255], 50)).toEqual([0, 0, 128, 0, 0]);
  });
  it('legt die Helligkeit auf den Dimmer, wenn es einen gibt', () => {
    expect(values('Dimmer, Rot, Grün, Blau', [255, 128, 0], 50)).toEqual([128, 255, 128, 0]);
    expect(values('Dimmer, Rot, Grün, Blau', [255, 128, 0], 0)).toEqual([0, 0, 0, 0]);
    expect(values('Dimmer', [0, 0, 255], 40)).toEqual([102]);
  });
  it('kann Farbton/Sättigung, 16 Bit und feste Werte', () => {
    expect(values('Farbton, Sättigung, Dimmer', [0, 255, 0], 100)).toEqual([85, 255, 255]);
    expect(values('Dimmer, Dimmer fein, 128', [255, 255, 255], 50)).toEqual([128, 0, 128]);
    expect(values('Dimmer, Dimmer fein', [255, 255, 255], 100)).toEqual([255, 255]);
  });
  it('meldet unbekannte Einträge', () => {
    expect(parseDmxChannels('Rot, Quatsch').error).toContain('Quatsch');
    expect(parseDmxChannels('Rot, 300').error).toContain('300');
    expect(parseDmxChannels('0, 0').error).toBeTruthy();
    expect(parseDmxChannels('').channels).toHaveLength(5);
  });
});

/** Nachgebautes Art-Net-Gerät: antwortet auf ArtPoll und merkt sich die DMX-Pakete */
function pollReply(name: string, universe: number): Buffer {
  const b = Buffer.alloc(239);
  b.write('Art-Net\0', 0, 'latin1');
  b.writeUInt16LE(0x2100, 8);
  b[18] = (universe >> 8) & 0x7f;
  b[19] = (universe >> 4) & 0x0f;
  b.write('Kurz', 26);
  b.write(name, 44);
  b.writeUInt16BE(1, 172);
  b[174] = 0x80;
  b[190] = universe & 0x0f;
  return b;
}

describe('Art-Net', () => {
  let node: dgram.Socket;
  let hub: ArtNetHub;
  let answers: boolean;
  let dmx: Array<{ universe: number; seq: number; data: Buffer }>;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const light = (config: Partial<LightConfig> = {}): Light =>
    ({ id: 'a', name: 'Sun Dragon', connector: 'artnet', role: 'deco', enabled: true, restState: { mode: 'off' }, nativeEffects: [],
      config: { host: '127.0.0.1', dmxUniverse: 0, dmxAddress: 1, dmxChannels: 'Rot, Grün, Blau', ...config } }) as Light;

  beforeEach(async () => {
    answers = true;
    dmx = [];
    node = dgram.createSocket('udp4');
    node.on('message', (m, r) => {
      const op = m.readUInt16LE(8);
      if (op === 0x2000 && answers) node.send(pollReply('Atomos Sun Dragon', 18), r.port, r.address);
      if (op === 0x5000) dmx.push({ universe: m[14] | (m[15] << 8), seq: m[12], data: m.subarray(18, 18 + m.readUInt16BE(16)) });
    });
    await new Promise<void>((r) => node.bind(0, '127.0.0.1', () => r()));
    hub = new ArtNetHub({ port: node.address().port, localPort: 0, minGapMs: 20, keepAliveMs: 60 });
  });
  afterEach(async () => {
    hub.stop();
    await wait(5);
    node.close();
  });

  it('baut Pakete nach der Norm', () => {
    const p = encodeDmx(0x0123, 7, Uint8Array.from([1, 2]));
    expect([...p]).toEqual([...Buffer.from('Art-Net\0'), 0x00, 0x50, 0, 14, 7, 0, 0x23, 0x01, 0, 2, 1, 2]);
    expect(decodePollReply(pollReply('X', 0x0123), '1.2.3.4')).toEqual({ ip: '1.2.3.4', name: 'X', universes: [0x0123] });
    expect(decodePollReply(Buffer.from('quatsch'), '1.2.3.4')).toBeNull();
  });

  it('prüft das Gerät und bemerkt ein falsches Universum', async () => {
    expect(await new ArtNetDriver(light({ dmxUniverse: 18 }), hub).probe()).toEqual({ ok: true, detail: 'Atomos Sun Dragon · Universum 18, Kanal 1–3' });
    const wrong = await new ArtNetDriver(light(), hub).probe();
    expect(wrong.ok).toBe(false);
    expect(wrong.detail).toContain('hört auf Universum 18');
  });

  it('sagt, wenn das Gerät da ist, aber kein Art-Net spricht', async () => {
    answers = false;
    const res = await new ArtNetDriver(light(), hub).probe();
    expect(res.ok).toBe(false);
    expect(res.detail).toContain('antwortet aber nicht auf Art-Net');
  });

  it('fasst mehrere Lichter am selben Controller in einem Paket zusammen', async () => {
    await new ArtNetDriver(light(), hub).setColor({ r: 255, g: 0, b: 0 }, 100);
    await new ArtNetDriver(light({ dmxAddress: 11 }), hub).setColor({ r: 0, g: 0, b: 255 }, 100);
    await wait(40);
    expect(dmx).toHaveLength(1);
    expect(dmx[0].data).toHaveLength(512);
    expect([...dmx[0].data.subarray(0, 13)]).toEqual([255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255]);
  });

  it('drosselt schnelle Farbwechsel und endet beim neuesten Stand', async () => {
    const d = new ArtNetDriver(light(), hub);
    const start = Date.now();
    for (let i = 1; i <= 50; i++) {
      await d.setColor({ r: i, g: 0, b: 0 }, 100);
      await wait(1);
    }
    await wait(40);
    // An der vergangenen Zeit gemessen, weil Windows-Timer gröber laufen (höchstens ein Paket je 20 ms)
    expect(dmx.length).toBeLessThan(50);
    expect(dmx.length).toBeLessThanOrEqual((Date.now() - start) / 18 + 2);
    expect(dmx.at(-1)!.data[0]).toBe(50);
  });

  it('hält das Signal, solange etwas leuchtet, und gibt es danach frei', async () => {
    const d = new ArtNetDriver(light(), hub);
    await d.setColor({ r: 255, g: 0, b: 0 }, 100);
    await wait(400);
    expect(dmx.length).toBeGreaterThan(3);
    await d.off();
    await wait(500);
    const n = dmx.length;
    expect(dmx.at(-1)!.data.every((v) => v === 0)).toBe(true);
    await wait(200);
    expect(dmx.length).toBe(n);
  });

  it('stellt den Stand vor dem Alert wieder her, sonst dunkel', async () => {
    const d = new ArtNetDriver(light(), hub);
    const before = await d.snapshot();
    await d.setColor({ r: 255, g: 0, b: 0 }, 100);
    const red = await d.snapshot();
    await d.setColor({ r: 0, g: 255, b: 0 }, 100);
    await d.restore(red);
    await wait(40);
    expect([...dmx.at(-1)!.data.subarray(0, 3)]).toEqual([255, 0, 0]);
    await d.restore(before);
    await wait(40);
    expect([...dmx.at(-1)!.data.subarray(0, 3)]).toEqual([0, 0, 0]);
  });

  it('Kanaltest dreht einen Kanal auf und danach ist alles wie vorher', async () => {
    await new ArtNetDriver(light(), hub).setColor({ r: 10, g: 0, b: 0 }, 100);
    hub.testChannels('127.0.0.1', 0, [2], 80);
    await wait(50);
    expect([...dmx.at(-1)!.data.subarray(0, 3)]).toEqual([10, 255, 0]);
    await wait(90);
    expect([...dmx.at(-1)!.data.subarray(0, 3)]).toEqual([10, 0, 0]);
  });

  it('weist eine Startadresse zurück, die nicht ins Universum passt', async () => {
    const res = await new ArtNetDriver(light({ dmxAddress: 511 }), hub).probe();
    expect(res.detail).toContain('Startadresse zu hoch');
  });
});
