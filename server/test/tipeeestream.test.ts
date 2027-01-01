import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { DEFAULT_SETTINGS, pickAlerts, type Alert, type DonationSource, type NormalizedEvent, type Settings } from '@uelights/shared';
import { normalizeTipeee, type NormalizeResult } from '../src/events/normalize';
import { TipeeeApi, TipeeeStreamSource, readList } from '../src/sources/tipeeestream';

const KEY = 'geheimer-schluessel';
const gift = (id: number | undefined, amount: number, extra: Record<string, unknown> = {}) => ({
  ...(id ? { id, ref: `ref${id}` } : {}),
  type: 'donation',
  created_at: new Date().toISOString().replace(/\.\d+Z$/, '+0000'),
  parameters: { amount, currency: 'EUR', username: 'Mia', message: 'Hallo' },
  ...extra,
});

describe('TipeeeStream-Normalisierung', () => {
  const s = DEFAULT_SETTINGS.events;
  it('liest Spende, Name, Nachricht und Zeit', () => {
    const e = normalizeTipeee(gift(7, 12.5, { created_at: '2027-01-02T14:00:00+0100' }), s)!.event;
    expect(e).toMatchObject({ id: 'tipeee_7', source: 'tipeeestream', type: 'tip', amount: 12.5, user: 'Mia', message: 'Hallo', ts: '2027-01-02T13:00:00.000Z' });
  });
  it('rechnet Fremdwährung um und verträgt Beträge als Text', () => {
    const r = normalizeTipeee(gift(1, 0, { parameters: { amount: '10', currency: 'USD' } }), s)!;
    expect(r.event).toMatchObject({ amount: 9.2, originalAmount: 10, currency: 'USD', user: 'Anonym' });
    expect(normalizeTipeee(gift(1, 0, { parameters: { amount: 5, currency: 'USD' } }), { ...s, foreignCurrency: 'ignore' })!.skipReason).toMatch(/USD/);
  });
  it('ignoriert alles außer Spenden und Unsinn', () => {
    for (const x of [null, 'x', { type: 'follow' }, gift(1, 0), gift(1, -5), gift(1, NaN)]) expect(normalizeTipeee(x, s)).toBeNull();
  });
  it('findet die Liste in allen bekannten Antwortformen', () => {
    expect(readList({ datas: { events: [1] } })).toEqual([1]);
    expect(readList({ datas: { events: { 0: 1, 2: 3 } } })).toEqual([1, 3]);
    expect(readList({ datas: { total_count: 0 } })).toEqual([]);
    expect(readList({ message: 'kaputt' })).toBeNull();
  });
});

describe('Alerts nur für eine Spendenquelle', () => {
  const alert = (id: string, source?: DonationSource, over: Partial<Alert> = {}): Alert => ({
    id, name: id, enabled: true, trigger: 'tip', conditions: { amount: { mode: 'any' }, allowTest: true, source }, mode: 'single', tracks: [], tiers: [], after: 'restore', cooldownMs: 0, overlap: 'exclusive', ...over,
  });
  const tip = (source: NormalizedEvent['source'], amount = 5): NormalizedEvent => ({ id: 'x', source, type: 'tip', rawType: 'tip', amount, isTest: source === 'test', ts: '' });
  const all = [alert('alle', undefined, { conditions: { amount: { mode: 'exact', value: 13.37 }, allowTest: true } }), alert('se', 'streamelements'), alert('charity', 'tipeeestream')];
  const pick = (ev: NormalizedEvent, list = all) => pickAlerts(list, ev).map((m) => m.alert.id);
  it('reagiert nur auf die gewählte Quelle', () => {
    expect(pick(tip('streamelements'))).toEqual(['se']);
    expect(pick(tip('tipeeestream'))).toEqual(['charity']);
  });
  it('geht allgemeinen Alerts vor, die sonst einspringen', () => {
    expect(pick(tip('tipeeestream', 13.37))).toEqual(['charity']);
    expect(pick(tip('tipeeestream', 13.37), all.slice(0, 2))).toEqual(['alle']);
  });
  it('Testevents ohne Quelle passen weiterhin', () => {
    expect(pick(tip('test'), [alert('charity', 'tipeeestream')])).toEqual(['charity']);
  });
});

// ------------------------------ Verbindung ---------------------------------
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});
const until = async (ok: () => unknown, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('Zeit abgelaufen');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Nachgebautes TipeeeStream: Spendenliste und Socket.io-Server */
async function world(o: { eio?: number; live?: boolean; reject?: boolean } = {}) {
  const w = {
    list: [] as unknown[],
    rooms: [] as string[],
    socks: [] as WebSocket[],
    urls: [] as string[],
    listDown: false,
    send: (ev: unknown) => w.socks.forEach((s) => s.send(`42${JSON.stringify(['new-event', { event: ev }])}`)),
  };
  const wss = new WebSocketServer({ port: 0 });
  closers.push(() => wss.close());
  await new Promise((r) => wss.once('listening', r));
  const port = (wss.address() as AddressInfo).port;
  wss.on('connection', (ws, req) => {
    const eio = Number(new URL(req.url!, 'http://x').searchParams.get('EIO'));
    if (o.live === false || (o.eio && eio !== o.eio)) return ws.close();
    const welcome = () => ws.send('40');
    ws.on('message', (m) => {
      const t = String(m);
      if (t === '40') welcome();
      if (t.startsWith('42')) {
        w.rooms.push(t);
        w.socks.push(ws);
      }
    });
    ws.send('0{"sid":"a","pingInterval":25000,"pingTimeout":5000}');
    if (eio === 3) welcome();
  });
  const fetchImpl = (async (url: string) => {
    w.urls.push(url);
    if (o.reject) return new Response('{}', { status: 403 });
    if (url.includes('/me.json')) return Response.json({ username: 'huebi' });
    if (url.includes('/site/socket')) return Response.json({ datas: { host: 'https://sso.tipeeestream.com', port: 4242 } });
    if (w.listDown) return new Response('', { status: 500 });
    return Response.json({ datas: { events: [...w.list].reverse() } });
  }) as unknown as typeof fetch;

  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), tipeeestream: { enabled: true, apiKey: KEY } };
  const got: NormalizeResult[] = [];
  const logged: string[] = [];
  const log = { info: (a: unknown, b?: string) => logged.push(JSON.stringify(a) + b), warn: (a: unknown, b?: string) => logged.push(JSON.stringify(a) + b) };
  const src = new TipeeeStreamSource(() => settings, '', (r) => got.push(r), () => undefined, log, new TipeeeApi(fetchImpl), { pollMs: 40, readyMs: 500, retryMs: 20 }, (url) => {
    expect(url.startsWith('wss://sso.tipeeestream.com:4242/socket.io/?')).toBe(true);
    return new WebSocket(`ws://127.0.0.1:${port}/${url.slice(url.indexOf('?'))}`);
  });
  closers.push(() => src.stop());
  return { w, src, got, settings, logged, polls: () => w.urls.filter((u) => u.includes('events.json')).length };
}

describe('TipeeeStream-Verbindung', () => {
  it.each([3, 4])('empfängt Spenden live (Socket.io-Fassung %i)', async (eio) => {
    const { w, src, got } = await world({ eio });
    src.restart();
    await until(() => src.status.state === 'ok' && w.socks.length);
    expect(w.rooms[0]).toContain('"username":"huebi"');
    w.send(gift(1, 20, { created_at: '2020-01-01T00:00:00+0100' }));
    w.send({ type: 'follow', id: 2 });
    await until(() => got.length);
    expect(got).toHaveLength(1);
    // Live zählt der Eingang, sonst gälte eine langsam bezahlte Spende als zu alt
    expect(Date.now() - Date.parse(got[0].event.ts)).toBeLessThan(2000);
  });

  it('löst jede Spende nur einmal aus, auch wenn sie live und in der Liste steht', async () => {
    const { w, src, got, polls } = await world();
    src.restart();
    await until(() => w.socks.length && polls() > 1);
    const a = gift(1, 20);
    const ohneId = gift(undefined, 7);
    w.send(a);
    w.send(ohneId);
    await until(() => got.length === 2);
    w.list.push(a, { ...ohneId, id: 9, ref: 'r9' }, gift(2, 20), gift(3, 20));
    const n = polls();
    await until(() => polls() > n + 2);
    expect(got.map((g) => g.event.amount)).toEqual([20, 7, 20, 20]);
  });

  it('spielt alte Spenden beim Start nicht ab, holt neue ohne Live-Verbindung aber über die Liste', async () => {
    const { w, src, got, polls } = await world({ live: false });
    w.list.push(gift(1, 5));
    src.restart();
    await until(() => polls() > 2);
    expect(got).toHaveLength(0);
    expect(src.status).toMatchObject({ state: 'connecting' });
    w.list.push(gift(2, 50, { created_at: new Date(Date.now() - 120_000).toISOString() }));
    await until(() => got.length);
    expect(got[0].event.amount).toBe(50);
    expect(Date.now() - Date.parse(got[0].event.ts)).toBeLessThan(2000);
  });

  it('verbindet sich nach einem Abbruch neu und vergisst beim Neustart nichts', async () => {
    const { w, src, got, polls } = await world();
    src.restart();
    await until(() => w.socks.length === 1);
    w.socks[0].terminate();
    await until(() => w.socks.length === 2 && src.status.state === 'ok');
    const a = gift(1, 5);
    w.socks[1].send(`42${JSON.stringify(['new-event', { event: a }])}`);
    await until(() => got.length === 1);
    w.list.push(a);
    src.restart();
    const n = polls();
    await until(() => polls() > n + 1);
    expect(got).toHaveLength(1);
  });

  it('meldet einen falschen Schlüssel und versucht es dann nicht weiter', async () => {
    const { w, src } = await world({ reject: true });
    src.restart();
    await until(() => src.status.state === 'error');
    const n = w.urls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(w.urls).toHaveLength(n);
    expect(src.status.detail).toMatch(/abgelehnt/);
  });

  it('bleibt live, wenn nur die Liste ausfällt, und verrät den Schlüssel nirgends', async () => {
    const { w, src, got, logged } = await world();
    w.listDown = true;
    src.restart();
    await until(() => w.socks.length && /Abgleich/.test(src.status.detail ?? ''));
    w.send(gift(1, 5));
    await until(() => got.length);
    expect(src.status.state).toBe('ok');
    expect(JSON.stringify([logged, src.status, got])).not.toContain(KEY);
  });

  it('ist ohne Schlüssel oder ausgeschaltet still', async () => {
    const { w, src, settings } = await world();
    settings.tipeeestream.apiKey = '';
    src.restart();
    expect(src.status).toMatchObject({ state: 'error', detail: 'Kein API-Key hinterlegt' });
    settings.tipeeestream.enabled = false;
    src.restart();
    expect(src.status.state).toBe('disabled');
    expect(w.urls).toHaveLength(0);
  });
});
