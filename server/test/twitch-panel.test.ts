import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alertMatches, DEFAULT_SETTINGS, panelOffers, panelSku, type Alert, type PanelItem, type Settings } from '@uelights/shared';
import type { NormalizeResult } from '../src/events/normalize.js';
import { buildCatalog, normalizeTransaction, signExtensionJwt, TwitchPanel } from '../src/sources/twitch-panel.js';

const quiet = { info: () => undefined, warn: () => undefined };
const SECRET = Buffer.from('geheimnis-der-erweiterung').toString('base64');

const item = (p: Partial<PanelItem>): PanelItem => ({ id: 'a1', name: 'Regenbogen', description: '', look: 'rainbow', colors: ['#b794ff'], enabled: true, ...p });

function verifyJwt(token: string): Record<string, unknown> {
  const [h, p, sig] = token.split('.');
  const want = crypto.createHmac('sha256', Buffer.from(SECRET, 'base64')).update(`${h}.${p}`).digest('base64url');
  if (want !== sig) throw new Error('Signatur falsch');
  return JSON.parse(Buffer.from(p, 'base64url').toString());
}

describe('Twitch-Panel: Grundlagen', () => {
  it('signiert JWTs mit dem Base64-Erweiterungsgeheimnis', () => {
    const claims = verifyJwt(signExtensionJwt(SECRET, { role: 'external', channel_id: '1' }, 1_000_000));
    expect(claims).toMatchObject({ role: 'external', channel_id: '1', exp: 1000 + 120 });
  });

  it('baut einen kompakten Katalog nur aus aktiven, bezahlbaren Effekten', () => {
    const s: Settings['twitchPanel'] = {
      ...DEFAULT_SETTINGS.twitchPanel,
      items: [
        item({ id: 'a1', bits: 100, reward: 'Disco' }),
        item({ id: 'a2', name: 'Aus', enabled: false, bits: 50 }),
        item({ id: 'a3', name: 'Ohne Preis' }),
        item({ id: 'a4', name: 'Zu teuer', bits: 20_000 }),
      ],
    };
    const c = buildCatalog(s, s.items, new Map([['disco', 5000]]));
    expect(c.items).toEqual([{ i: 'a1', n: 'Regenbogen', k: 'rainbow', c: ['#b794ff'], s: 'uel_a1', b: 100, r: 'Disco', p: 5000 }]);
  });

  it('übersetzt Bits-Käufe und verwirft alte oder unbekannte', () => {
    const items = [item({ bits: 100 })];
    const tx = { id: 't1', timestamp: new Date(10_000).toISOString(), user_name: 'Huebi', broadcaster_id: '42', product_data: { sku: 'uel_a1', cost: { amount: 100, type: 'bits' }, inDevelopment: true } };
    const r = normalizeTransaction(tx, items, 12_000)!;
    expect(r.event).toMatchObject({ type: 'panel', user: 'Huebi', amount: 100, panelItem: 'Regenbogen', panelPayment: 'bits', message: expect.stringMatching(/Testkauf/) });
    expect(r.skipReason).toBeUndefined();
    expect(normalizeTransaction(tx, items, 10_000 + 11 * 60_000)!.skipReason).toMatch(/alt/);
    expect(normalizeTransaction({ ...tx, product_data: { sku: 'fremd' } }, items, 12_000)!.skipReason).toMatch(/Unbekannt/);
  });

  it('Alerts mit Haken „Im Twitch-Panel anbieten“ erscheinen im Panel und lösen genau sich selbst aus', () => {
    const mk = (p: Partial<Alert>): Alert => ({
      id: 'x', name: 'Alert', enabled: true, trigger: 'cheer', conditions: { amount: { mode: 'min', min: 1000 }, allowTest: false },
      mode: 'single', tracks: [], tiers: [], after: 'restore', cooldownMs: 0, overlap: 'exclusive', ...p,
    });
    const offer = { enabled: true, name: '', description: 'Blau!', look: 'pulse' as const, colors: ['#0000ff'], bits: 300 };
    const bits = mk({ id: 'al_bits', name: 'Bits-Glühen', panel: offer });
    const points = mk({ id: 'al_pts', name: 'Disco', trigger: 'channelPoints', conditions: { amount: { mode: 'any' }, reward: 'Disco', allowTest: false }, panel: { ...offer, bits: 999 } });
    const off = mk({ id: 'al_off', panel: { ...offer, enabled: false } });
    const follow = mk({ id: 'al_follow', trigger: 'follow', panel: offer });
    const items = panelOffers([item({ id: 'eigen', bits: 10 })], [bits, points, off, follow]);
    expect(items.map((x) => [x.id, x.name, x.bits, x.reward, x.alertId])).toEqual([
      ['eigen', 'Regenbogen', 10, undefined, undefined],
      ['al_bits', 'Bits-Glühen', 300, undefined, 'al_bits'],
      ['al_pts', 'Disco', undefined, 'Disco', 'al_pts'],
    ]);
    // Kauf für 300 Bits löst den Alert aus, obwohl er sonst erst ab 1000 Bits greift
    const tx = { id: 't9', timestamp: new Date(10_000).toISOString(), user_name: 'Lea', broadcaster_id: '42', product_data: { sku: 'uel_al_bits', cost: { amount: 300 } } };
    const ev = normalizeTransaction(tx, items, 12_000)!.event;
    expect(ev.panelAlertId).toBe('al_bits');
    expect(alertMatches(bits, ev)).not.toBeNull();
    expect(alertMatches(points, ev)).toBeNull();
    // Stufen: Preis wählt die Stufe, sonst die letzte
    const tiered = mk({ id: 'al_bits', mode: 'tiers', tiers: [
      { id: 'a', label: 'klein', amount: { mode: 'range', min: 1, max: 499 }, tracks: [] },
      { id: 'b', label: 'groß', amount: { mode: 'min', min: 500 }, tracks: [] },
    ] });
    expect(alertMatches(tiered, ev)!.tier!.label).toBe('klein');
  });

  it('Panel-Alerts greifen bei Bits und bei verknüpften Kanalpunkten', () => {
    const alert: Alert = {
      id: 'x',
      name: 'Regenbogen',
      enabled: true,
      trigger: 'panel',
      conditions: { amount: { mode: 'any' }, reward: 'regenbogen', allowTest: true },
      mode: 'single',
      tracks: [],
      tiers: [],
      after: 'restore',
      cooldownMs: 0,
      overlap: 'exclusive',
    };
    const base = { id: '1', source: 'twitch' as const, rawType: '', isTest: false, ts: new Date().toISOString() };
    expect(alertMatches(alert, { ...base, type: 'panel', panelItem: 'Regenbogen' })).not.toBeNull();
    expect(alertMatches(alert, { ...base, type: 'channelPoints', reward: 'Disco', panelItem: 'Regenbogen' })).not.toBeNull();
    expect(alertMatches(alert, { ...base, type: 'channelPoints', reward: 'Regenbogen' })).toBeNull();
    expect(alertMatches(alert, { ...base, type: 'panel', panelItem: 'Strobe' })).toBeNull();
  });
});

// ------------------------------------------------------------ Nachgebautes Twitch
const tw = {
  products: [] as Array<Record<string, unknown>>,
  config: null as null | Record<string, unknown>,
  pubsub: [] as Array<Record<string, unknown>>,
  transactions: [] as Array<Record<string, unknown>>,
  tokenCalls: 0,
};
let srv: http.Server;
let base = '';

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (code: number, o?: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(o === undefined ? '' : JSON.stringify(o));
      };
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/oauth2/token') {
        const f = new URLSearchParams(body);
        if (f.get('client_secret') !== 'CSECRET') return send(403, { message: 'invalid client secret' });
        tw.tokenCalls++;
        return send(200, { access_token: 'APP', expires_in: 3600 });
      }
      if (req.headers['client-id'] !== 'EXT') return send(401, { message: 'client id' });
      const auth = String(req.headers.authorization ?? '').replace('Bearer ', '');
      if (url.pathname === '/helix/extensions/configurations' || url.pathname === '/helix/extensions/pubsub') {
        try {
          const claims = verifyJwt(auth);
          if (claims.role !== 'external' || claims.channel_id !== '42') return send(403, { message: 'claims' });
        } catch {
          return send(401, { message: 'jwt' });
        }
        if (url.pathname.endsWith('configurations')) tw.config = JSON.parse(body);
        else tw.pubsub.push(JSON.parse(JSON.parse(body).message));
        return send(204);
      }
      if (auth !== 'APP') return send(401, { message: 'app token' });
      if (url.pathname === '/helix/bits/extensions' && req.method === 'GET') return send(200, { data: tw.products });
      if (url.pathname === '/helix/bits/extensions' && req.method === 'PUT') {
        const p = JSON.parse(body);
        tw.products = [...tw.products.filter((x) => x.sku !== p.sku), p];
        return send(200, { data: [p] });
      }
      if (url.pathname === '/helix/extensions/transactions') {
        // neueste zuerst, 2 pro Seite
        const sorted = [...tw.transactions].sort((a, b) => Date.parse(String(b.timestamp)) - Date.parse(String(a.timestamp)));
        const start = Number(url.searchParams.get('after') ?? 0);
        const page = sorted.slice(start, start + 2);
        return send(200, { data: page, pagination: start + 2 < sorted.length ? { cursor: String(start + 2) } : {} });
      }
      send(404, { message: 'nope' });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
afterAll(() => srv.close());

describe('Twitch-Panel: Anbindung', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.twitchPanel = {
    ...settings.twitchPanel,
    enabled: true,
    extensionId: 'EXT',
    extensionSecret: SECRET,
    clientSecret: 'CSECRET',
    broadcasterId: '42',
    items: [item({ id: 'a1', bits: 100 }), item({ id: 'a2', name: 'Puls', look: 'pulse', reward: 'Disco' })],
  };
  const events: NormalizeResult[] = [];
  let saved: string[] = [];
  const make = (seen: string[] = []) =>
    new TwitchPanel(
      () => settings,
      () => [],
      async () => [{ title: 'Disco', cost: 5000 }],
      () => ({ paused: false, quiet: false, busy: false, queue: 0 }),
      (r) => events.push(r),
      () => undefined,
      quiet,
      seen,
      (ids) => (saved = ids),
      { id: `${base}/oauth2`, helix: `${base}/helix` },
    );
  const tx = (id: string, agoMs: number, sku = 'uel_a1') => ({
    id,
    timestamp: new Date(Date.now() - agoMs).toISOString(),
    broadcaster_id: '42',
    user_name: `user-${id}`,
    product_data: { sku, cost: { amount: 100, type: 'bits' }, inDevelopment: true },
  });

  it('überträgt Katalog, Bits-Produkte und Status', async () => {
    tw.products = [{ sku: 'uel_alt', cost: { amount: 5, type: 'bits' }, display_name: 'Alt', in_development: true }];
    const p = make();
    await p.sync();
    expect(tw.config).toMatchObject({ extension_id: 'EXT', segment: 'broadcaster', broadcaster_id: '42' });
    const cat = JSON.parse(String(tw.config!.content));
    expect(cat.items.map((x: { n: string }) => x.n)).toEqual(['Regenbogen', 'Puls']);
    expect(cat.items[1]).toMatchObject({ r: 'Disco', p: 5000 });
    expect(tw.products.find((x) => x.sku === panelSku({ id: 'a1' }))).toMatchObject({ cost: { amount: 100, type: 'bits' }, in_development: true });
    expect(tw.products.find((x) => x.sku === 'uel_alt')!.expiration).toBeTruthy();
    expect(tw.pubsub.some((m) => m.t === 'c')).toBe(true);
  });

  it('übernimmt beim ersten Mal alte Käufe still und löst neue genau einmal aus', async () => {
    tw.transactions = [tx('old1', 3 * 3600_000), tx('old2', 2 * 3600_000), tx('new1', 1000)];
    const p = make();
    events.length = 0;
    await p.poll();
    expect(events.map((e) => e.event.id)).toEqual(['twx-new1']);
    expect(saved).toEqual(expect.arrayContaining(['old1', 'old2', 'new1']));
    tw.pubsub.length = 0;
    tw.transactions.push(tx('new2', 500), tx('new3', 100));
    await p.poll();
    expect(events.map((e) => e.event.id)).toEqual(['twx-new1', 'twx-new3', 'twx-new2']);
    await new Promise((r) => setTimeout(r, 100));
    expect(tw.pubsub.filter((m) => m.t === 'p').map((m) => m.u)).toEqual(['user-new3', 'user-new2']);
    await p.poll();
    expect(events).toHaveLength(3);
  });

  it('meldet nach einem Neustart verpasste Käufe (protokolliert alte)', async () => {
    events.length = 0;
    // ueLights war 20 min aus: zuletzt gesehen vor 20 min, danach zwei Käufe
    tw.transactions = [tx('bekannt', 20 * 60_000), tx('offline-alt', 15 * 60_000), tx('offline-neu', 2000)];
    const p = make(['bekannt']);
    await p.poll();
    const byId = Object.fromEntries(events.map((e) => [e.event.id, e.skipReason ?? 'ok']));
    expect(byId).toEqual({ 'twx-offline-neu': 'ok', 'twx-offline-alt': expect.stringMatching(/alt/) });
  });

  it('meldet ein falsches Client-Secret verständlich', async () => {
    settings.twitchPanel.clientSecret = 'falsch';
    await expect(make().poll()).rejects.toThrow(/Client-Secret/);
    settings.twitchPanel.clientSecret = 'CSECRET';
  });
});
