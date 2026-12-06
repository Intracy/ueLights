import crypto from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '@uelights/shared';
import { AmaranClient, amaranKeyBytes, amaranToken } from '../src/connectors/amaran.js';

const KEY_HEX = crypto.randomBytes(32).toString('hex');

function decrypt(token: string, key: Buffer): string {
  const b = Buffer.from(token, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

describe('amaran-Token', () => {
  it('verschlüsselt den Unix-Zeitstempel mit dem Key (AES-256-GCM, IV|Tag|Chiffrat)', () => {
    const now = 1_790_000_000_000;
    const t = amaranToken(KEY_HEX, now);
    expect(decrypt(t, Buffer.from(KEY_HEX, 'hex'))).toBe('1790000000');
  });

  it('akzeptiert Hex, Base64 und sonstigen Text als Key', () => {
    const raw = crypto.randomBytes(32);
    expect(amaranKeyBytes(raw.toString('hex')).equals(raw)).toBe(true);
    expect(amaranKeyBytes(raw.toString('base64')).equals(raw)).toBe(true);
    expect(amaranKeyBytes('mein-key').length).toBe(32);
  });
});

/** Nachgebaute amaran-Desktop-App */
let wss: WebSocketServer | null = null;
afterEach(() => {
  wss?.close();
  wss = null;
});

function fakeDesktop(protocol: 1 | 2, seen: Array<Record<string, unknown>>): Promise<number> {
  return new Promise((resolve) => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }, () => resolve((wss!.address() as { port: number }).port));
    wss.on('connection', (ws: WebSocket) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        seen.push(m);
        if (protocol === 1) {
          ws.send(JSON.stringify({ version: 1, code: 0, request: { type: m.type }, data: m.type === 'get_device_list' ? [{ node_id: 'N1', name: 'Pano' }] : {} }));
          return;
        }
        // v2 prüft das Token
        let valid = false;
        try {
          valid = /^\d+$/.test(decrypt(m.token, Buffer.from(KEY_HEX, 'hex')));
        } catch {
          valid = false;
        }
        const base = { version: 2, type: 'response', client_id: m.client_id, request_id: m.request_id, action: m.action };
        if (!valid) return ws.send(JSON.stringify({ ...base, code: 401, message: 'invalid token' }));
        const data = m.action === 'get_protocol_versions' ? { versions: [2] } : m.action === 'get_device_list' ? [{ node_id: 'N1', name: 'Pano' }] : {};
        ws.send(JSON.stringify({ ...base, code: 0, data }));
      });
    });
  });
}

const settings = (port: number, apiKey: string): Settings['amaran'] => ({ ...DEFAULT_SETTINGS.amaran, enabled: true, url: `ws://127.0.0.1:${port}/ws`, apiKey });
const until = async (fn: () => boolean) => {
  for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
};

describe('amaran Desktop', () => {
  it('spricht Protokoll v2 mit gültigem Token', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const port = await fakeDesktop(2, seen);
    const c = new AmaranClient(() => settings(port, KEY_HEX), () => undefined);
    c.restart();
    await until(() => c.status.state === 'ok' && seen.length > 0);
    expect(await c.devices()).toEqual([{ nodeId: 'N1', name: 'Pano' }]);
    const last = seen.at(-1)!;
    expect(last).toMatchObject({ version: 2, type: 'request', action: 'get_device_list' });
    expect(typeof last.request_id).toBe('string');
    expect(c.status.detail).toContain('mit API-Key');
    c.stop();
  });

  it('meldet einen abgelehnten Key', async () => {
    const port = await fakeDesktop(2, []);
    const c = new AmaranClient(() => settings(port, 'falscher-key'), () => undefined);
    c.restart();
    await until(() => c.status.state === 'error');
    expect(c.status.detail).toMatch(/API-Key abgelehnt/);
    c.stop();
  });

  it('fällt bei alter Desktop-App auf das alte Format zurück', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const port = await fakeDesktop(1, seen);
    const c = new AmaranClient(() => settings(port, ''), () => undefined);
    c.restart();
    await until(() => c.protocol === 1);
    expect(await c.devices()).toEqual([{ nodeId: 'N1', name: 'Pano' }]);
    expect(seen.at(-1)).toMatchObject({ version: 1, type: 'get_device_list' });
    c.stop();
  });
});

import { normalizeWsUrl } from '../src/connectors/types.js';

describe('robust gegen Fehleingaben', () => {
  it('vervollständigt die amaran-Adresse', () => {
    expect(normalizeWsUrl('192.168.0.25:33783')).toBe('ws://192.168.0.25:33783/ws');
    expect(normalizeWsUrl('192.168.0.25')).toBe('ws://192.168.0.25:33782/ws');
    expect(normalizeWsUrl(' ws://192.168.0.25:33783/ws ')).toBe('ws://192.168.0.25:33783/ws');
    expect(normalizeWsUrl('http://pc:33783')).toBe('ws://pc:33783/ws');
  });

  it('übersteht unerwartete Nachrichten der Desktop-App', async () => {
    const wsMod = await import('ws');
    const srv = new wsMod.WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => srv.once('listening', r));
    srv.on('connection', (ws) => {
      for (const m of ['null', '42', '"x"', '[1]', '{"type":"event","data":null}']) ws.send(m);
    });
    const port = (srv.address() as { port: number }).port;
    const c = new AmaranClient(() => ({ ...DEFAULT_SETTINGS.amaran, enabled: true, url: `127.0.0.1:${port}` }), () => undefined);
    c.restart();
    await new Promise((r) => setTimeout(r, 300));
    expect(['ok', 'connecting']).toContain(c.status.state);
    c.stop();
    srv.close();
  });
});

import { AmaranDriver, guessAmaranColor, parseSleep, rgbToCct } from '../src/connectors/amaran.js';
import type { Light } from '@uelights/shared';

describe('Bi-Color-Leuchten', () => {
  it('erkennt Vollfarbe und Bi-Color am Modellnamen', () => {
    expect(guessAmaranColor('Pano 60C')).toBe('rgb');
    expect(guessAmaranColor('amaran 150c')).toBe('rgb');
    expect(guessAmaranColor('Halo 60x')).toBe('cct');
    expect(guessAmaranColor('COB 60x S')).toBe('cct');
    expect(guessAmaranColor('Verge Max')).toBe('cct');
    expect(guessAmaranColor('Studio links')).toBe('unknown');
  });

  it('übersetzt Farben in Weißtöne', () => {
    expect(rgbToCct({ r: 255, g: 255, b: 255 })).toBe(5600);
    expect(rgbToCct({ r: 255, g: 80, b: 0 })).toBe(2700);
    expect(rgbToCct({ r: 0, g: 0, b: 255 })).toBe(6500);
    expect(rgbToCct({ r: 0, g: 255, b: 0 })).toBe(5600);
  });

  const fakeClient = (rejectHsi: boolean) => {
    const calls: Array<{ action: string; args?: Record<string, unknown> }> = [];
    const client = {
      protocol: 2,
      request: async (action: string, _node?: string, args?: Record<string, unknown>) => {
        calls.push({ action, args });
        if (action === 'set_hsi' && rejectHsi) throw new Error('amaran set_hsi: not supported');
        return {};
      },
    };
    return { client, calls };
  };
  const light = (name: string, amaranColor?: 'auto' | 'rgb' | 'cct') =>
    ({ id: 'a', name, connector: 'amaran', config: { nodeId: 'N1', amaranColor }, role: 'deco', enabled: true, restState: { mode: 'snapshot' }, nativeEffects: [] }) as unknown as Light;
  const settings = () => DEFAULT_SETTINGS.amaran;

  it('schickt an Bi-Color-Leuchten Weißtöne statt Farbe', async () => {
    const { client, calls } = fakeClient(false);
    const d = new AmaranDriver(light('Halo 60x'), client as never, settings);
    await d.setColor({ r: 255, g: 0, b: 0 }, 50);
    expect(calls.at(-1)).toEqual({ action: 'set_cct', args: { cct: 2700, intensity: 500 } });
  });

  it('schickt an Vollfarb-Leuchten Farbe', async () => {
    const { client, calls } = fakeClient(false);
    const d = new AmaranDriver(light('Pano 60C'), client as never, settings);
    await d.setColor({ r: 0, g: 0, b: 255 }, 100);
    expect(calls.at(-1)).toMatchObject({ action: 'set_hsi', args: { hue: 240, sat: 100, intensity: 1000 } });
  });

  it('lernt bei unbekanntem Modell aus der Ablehnung', async () => {
    const { client, calls } = fakeClient(true);
    const d = new AmaranDriver(light('Studio links'), client as never, settings);
    await d.setColor({ r: 0, g: 0, b: 255 }, 100);
    expect(calls.slice(-2).map((c) => c.action)).toEqual(['set_hsi', 'set_cct']);
    await d.setColor({ r: 0, g: 0, b: 255 }, 100);
    expect(calls.at(-1)!.action).toBe('set_cct');
    expect(d.colorMode()).toBe('cct');
  });
});

describe('Zustand vor und nach dem Alert', () => {
  /** Nachgebaute Desktop-App: Antworten ohne request_id, nur action + node_id, wie die echte App */
  const lamps: Record<string, { sleep: boolean; intensity: number; cct: number }> = {
    PANO: { sleep: false, intensity: 800, cct: 5600 },
    VERGE: { sleep: false, intensity: 300, cct: 3200 },
    HALO: { sleep: true, intensity: 500, cct: 4300 },
  };
  async function desktop(sent: Array<Record<string, unknown>>) {
    const wsMod = await import('ws');
    const srv = new wsMod.WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => srv.once('listening', r));
    srv.on('connection', (ws) => {
      // Farbe der Pano war per App gesetzt: kommt nur als Ereignis
      setTimeout(() => ws.send(JSON.stringify({ type: 'event', event: 'hsi_changed', node_id: 'PANO', data: { hue: 280, sat: 90, intensity: 800 } })), 20);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        sent.push(m);
        const lamp = lamps[m.node_id];
        const reply = (data: unknown, code = 0) =>
          // absichtlich verzögert und in umgekehrter Reihenfolge je Leuchte
          setTimeout(() => ws.send(JSON.stringify({ version: 2, type: 'response', client_id: m.client_id, action: m.action, node_id: m.node_id, code, data })), m.node_id === 'PANO' ? 60 : 10);
        if (m.action === 'get_protocol_versions') return ws.send(JSON.stringify({ version: 2, type: 'response', action: m.action, code: 0, data: { versions: [2] } }));
        if (m.action === 'get_sleep') return reply(lamp.sleep);
        if (m.action === 'get_intensity') return reply(lamp.intensity);
        if (m.action === 'get_cct') return reply({ cct: lamp.cct, intensity: lamp.intensity });
        return reply({});
      });
    });
    return { srv, port: (srv.address() as { port: number }).port };
  }
  const lightOf = (node: string, name: string) =>
    ({ id: node, name, connector: 'amaran', config: { nodeId: node }, role: 'deco', enabled: true, restState: { mode: 'snapshot' }, nativeEffects: [] }) as unknown as Light;

  it('liest drei Leuchten gleichzeitig richtig ab und schaltet sie danach wieder in ihren Zustand', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const { srv, port } = await desktop(sent);
    const c = new AmaranClient(() => ({ ...DEFAULT_SETTINGS.amaran, enabled: true, url: `127.0.0.1:${port}` }), () => undefined);
    c.restart();
    for (let i = 0; i < 50 && c.status.state !== 'ok'; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 80));
    const pano = new AmaranDriver(lightOf('PANO', 'Pano 60C'), c, () => DEFAULT_SETTINGS.amaran);
    const verge = new AmaranDriver(lightOf('VERGE', 'Verge Max'), c, () => DEFAULT_SETTINGS.amaran);
    const halo = new AmaranDriver(lightOf('HALO', 'Halo 60x'), c, () => DEFAULT_SETTINGS.amaran);

    const [sp, sv, sh] = await Promise.all([pano.snapshot(), verge.snapshot(), halo.snapshot()]);
    expect(sp).toMatchObject({ sleep: false, intensity: 800, mode: 'hsi', hue: 280, sat: 90 });
    expect(sv).toMatchObject({ sleep: false, intensity: 300, cct: 3200, mode: 'cct' });
    expect(sh).toMatchObject({ sleep: true });

    // Effekt läuft: Leuchten werden dunkel gefahren
    await Promise.all([pano.setColor({ r: 0, g: 0, b: 0 }, 0), verge.setColor({ r: 0, g: 0, b: 0 }, 0)]);
    sent.length = 0;
    await Promise.all([pano.restore(sp), verge.restore(sv), halo.restore(sh)]);
    const byNode = (n: string) => sent.filter((m) => m.node_id === n).map((m) => [m.action, m.args]);
    expect(byNode('PANO')).toEqual([
      ['set_sleep', { sleep: false }],
      ['set_hsi', { hue: 280, sat: 90, intensity: 800 }],
    ]);
    expect(byNode('VERGE')).toEqual([
      ['set_sleep', { sleep: false }],
      ['set_cct', { cct: 3200, intensity: 300 }],
    ]);
    expect(byNode('HALO')).toEqual([['set_sleep', { sleep: true }]]); // war aus, bleibt aus
    c.stop();
    srv.close();
  });

  it('liest den Schlafzustand in allen Antwortformen', () => {
    expect(parseSleep(true)).toBe(true);
    expect(parseSleep(0)).toBe(false);
    expect(parseSleep({ sleep: 1 })).toBe(true);
    expect(parseSleep({ power: true })).toBe(false);
    expect(parseSleep('false')).toBe(false);
    expect(parseSleep(undefined)).toBeUndefined();
  });
});
