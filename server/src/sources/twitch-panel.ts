import crypto from 'node:crypto';
import { panelOffers, panelSku, type Alert, type ConnectionStatus, type PanelItem, type Settings } from '@uelights/shared';
import type { NormalizeResult } from '../events/normalize.js';

/**
 * Eigene Twitch-Erweiterung (Panel unter dem Stream).
 *
 * Alles läuft über ausgehende Verbindungen – keine Portfreigabe, kein eigener Server im Internet:
 * – Katalog (Effekte, Preise, Aussehen) → Konfigurations-Segment „broadcaster“ + Extension-PubSub
 * – Bits-Produkte je Effekt → Helix /bits/extensions (App-Token der Erweiterung)
 * – Bits-Käufe → Helix /extensions/transactions, regelmäßig abgefragt
 * – Status („Lichter online“, „läuft gerade“) → Extension-PubSub an alle Panel-Zuschauer
 * Kanalpunkte lassen sich bei Twitch nur im Chat-Menü einlösen; das Panel zeigt sie an,
 * ausgelöst werden sie über die bestehende Kanalpunkte-Anbindung (EventSub / StreamElements).
 */

type Obj = Record<string, unknown>;
type Logger = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };

export interface PanelUrls {
  id: string;
  helix: string;
}
const DEFAULT_URLS: PanelUrls = { id: 'https://id.twitch.tv/oauth2', helix: 'https://api.twitch.tv/helix' };

/** Käufe, die älter sind, lösen nicht mehr aus (z. B. nach einem Neustart) – sie werden nur protokolliert */
export const PANEL_MAX_AGE_MS = 10 * 60_000;
const POLL_MS = 3000;
const HEARTBEAT_MS = 15_000;
const SEGMENT_MAX = 5000;

const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** fetch mit verständlicher Meldung, wenn Twitch nicht erreichbar ist */
async function net(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new Error(`Twitch nicht erreichbar (${(err as Error).name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Verbindung'}) – Internet prüfen`);
  }
}

/** JWT (HS256) für Extension-Backend-Aufrufe, signiert mit dem Erweiterungsgeheimnis */
export function signExtensionJwt(secretB64: string, claims: Obj, now = Date.now()): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ exp: Math.floor(now / 1000) + 120, ...claims }));
  const sig = crypto.createHmac('sha256', Buffer.from(secretB64, 'base64')).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

/** Katalog, wie ihn das Panel liest (kurze Schlüssel, weil das Segment höchstens 5 KB groß sein darf) */
export interface PanelCatalog {
  v: 1;
  /** Überschrift */
  h: string;
  /** Testmodus */
  t: boolean;
  items: Array<{
    i: string;
    n: string;
    d?: string;
    k: string;
    c: string[];
    /** SKU und Bits */
    s?: string;
    b?: number;
    /** Kanalpunkte: Belohnung und Kosten */
    r?: string;
    p?: number;
  }>;
}

export function buildCatalog(s: Settings['twitchPanel'], items: PanelItem[], rewardCosts: Map<string, number>): PanelCatalog {
  return {
    v: 1,
    h: s.title.slice(0, 60),
    t: s.testMode,
    items: items
      .filter((x) => x.enabled && (validBits(x) || x.reward))
      .map((x) => ({
        i: x.id,
        n: x.name.slice(0, 40),
        ...(x.description ? { d: x.description.slice(0, 80) } : {}),
        k: x.look,
        c: x.colors.slice(0, 3),
        ...(validBits(x) ? { s: panelSku(x), b: Math.round(x.bits!) } : {}),
        ...(x.reward ? { r: x.reward, ...(rewardCosts.has(x.reward.trim().toLowerCase()) ? { p: rewardCosts.get(x.reward.trim().toLowerCase()) } : {}) } : {}),
      })),
  };
}

export const validBits = (x: Pick<PanelItem, 'bits'>) => typeof x.bits === 'number' && x.bits >= 1 && x.bits <= 10_000;

/** Bits-Transaktion aus Helix in ein ueLights-Event übersetzen */
export function normalizeTransaction(tx: Obj, items: PanelItem[], now = Date.now()): NormalizeResult | null {
  const data = obj(tx.product_data);
  const sku = str(data.sku);
  if (!sku) return null;
  const item = items.find((x) => panelSku(x) === sku);
  const bits = Number(obj(data.cost).amount ?? 0);
  const name = item?.name ?? str(data.displayName) ?? sku;
  const ts = str(tx.timestamp) ?? new Date(now).toISOString();
  const age = now - Date.parse(ts);
  const dev = data.inDevelopment === true;
  return {
    event: {
      id: `twx-${String(tx.id)}`,
      source: 'twitch',
      type: 'panel',
      rawType: 'extension.bits_transaction',
      provider: 'twitch',
      user: str(tx.user_name) ?? str(tx.user_login),
      amount: bits,
      reward: name,
      panelItem: name,
      panelPayment: 'bits',
      panelAlertId: item?.alertId,
      message: dev ? 'Testkauf (keine echten Bits)' : undefined,
      isTest: false,
      ts,
      raw: tx,
    },
    skipReason: !item
      ? `Unbekannter Panel-Effekt (${sku})`
      : Number.isFinite(age) && age > PANEL_MAX_AGE_MS
        ? `Kauf ist ${Math.round(age / 60_000)} min alt – nur protokolliert`
        : undefined,
  };
}

export interface PanelLiveInfo {
  paused: boolean;
  quiet: boolean;
  busy: boolean;
  queue: number;
}

export class TwitchPanel {
  status: ConnectionStatus = { id: 'twitchPanel', label: 'Twitch-Panel', state: 'disabled' };
  private stopped = true;
  private pollTimer: NodeJS.Timeout | null = null;
  private beatTimer: NodeJS.Timeout | null = null;
  private appToken: { token: string; exp: number } | null = null;
  private seen: Set<string>;
  private order: 'asc' | 'desc' | null = null;
  private tailCursor: string | undefined;
  private lastBeat = 0;
  private beatPending: NodeJS.Timeout | null = null;
  private syncing: Promise<void> | null = null;
  /** Erste Abfrage überhaupt: alte Käufe still übernehmen statt das Protokoll zu fluten */
  private firstPoll: boolean;
  lastSync = '';

  constructor(
    private getSettings: () => Settings,
    private getAlerts: () => Alert[],
    private getRewards: () => Promise<Array<{ title: string; cost: number }>>,
    private live: () => PanelLiveInfo,
    private onEvent: (res: NormalizeResult) => void,
    private onStatus: () => void,
    private log: Logger,
    seen: string[] = [],
    private saveSeen: (ids: string[]) => void = () => undefined,
    readonly urls: PanelUrls = DEFAULT_URLS,
  ) {
    this.seen = new Set(seen);
    this.firstPoll = seen.length === 0;
  }

  private get cfg() {
    return this.getSettings().twitchPanel;
  }

  /** Eigene Panel-Effekte + Alerts mit Haken „Im Twitch-Panel anbieten“ */
  items(): PanelItem[] {
    return panelOffers(this.cfg.items, this.getAlerts());
  }

  private lastKey = '';
  private keyTimer: NodeJS.Timeout | null = null;
  /** Nach Änderungen an Alerts: nur übertragen, wenn sich am Panel etwas ändert */
  maybeSync(): void {
    if (this.stopped) return;
    if (this.keyTimer) clearTimeout(this.keyTimer);
    this.keyTimer = setTimeout(() => {
      this.keyTimer = null;
      if (this.catalogKey() === this.lastKey) return;
      this.sync()
        .then(() => this.setStatus('ok', this.detail()))
        .catch((err) => this.setStatus('error', (err as Error).message));
    }, 1500);
  }

  private catalogKey(): string {
    const c = this.cfg;
    return JSON.stringify([c.title, c.testMode, this.items()]);
  }

  /** Kanal-ID: eingetragen oder aus der Twitch-Anmeldung */
  get broadcasterId(): string {
    return this.cfg.broadcasterId || this.getSettings().twitch.userId;
  }

  private setStatus(state: ConnectionStatus['state'], detail?: string) {
    this.status = { ...this.status, state, detail };
    this.onStatus();
  }

  restart(): void {
    this.stop(false);
    const c = this.cfg;
    if (!c.enabled) return this.setStatus('disabled');
    const missing = [!c.extensionId && 'Client-ID', !c.extensionSecret && 'Erweiterungsgeheimnis', !this.broadcasterId && 'Kanal-ID'].filter(Boolean);
    if (missing.length) return this.setStatus('error', `${missing.join(', ')} fehlt`);
    this.stopped = false;
    this.setStatus('connecting', 'Katalog wird übertragen');
    this.sync()
      .then(() => this.setStatus('ok', this.detail()))
      .catch((err) => this.setStatus('error', (err as Error).message));
    this.schedulePoll(500);
    this.beatTimer = setInterval(() => this.heartbeat(true), HEARTBEAT_MS);
  }

  private detail(): string {
    const n = this.items().filter((x) => x.enabled && (validBits(x) || x.reward)).length;
    const bits = this.cfg.clientSecret ? 'Bits aktiv' : 'ohne Bits (Client-Secret fehlt)';
    return `${n} Effekte · ${bits}${this.cfg.testMode ? ' · Testmodus' : ''}`;
  }

  /** @param announce beim Beenden „offline“ ans Panel senden */
  stop(announce = true): void {
    const wasRunning = !this.stopped;
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.beatPending) clearTimeout(this.beatPending);
    if (this.keyTimer) clearTimeout(this.keyTimer);
    this.pollTimer = this.beatTimer = this.beatPending = this.keyTimer = null;
    if (announce && wasRunning) this.pubsub({ t: 's', st: 'offline' }).catch(() => undefined);
    if (announce) this.setStatus('disabled');
  }

  // ------------------------------------------------------------ Twitch-Aufrufe

  private jwt(): string {
    const id = this.broadcasterId;
    return signExtensionJwt(this.cfg.extensionSecret, {
      user_id: id,
      role: 'external',
      channel_id: id,
      pubsub_perms: { send: ['broadcast'] },
    });
  }

  private async call(method: string, path: string, auth: string, body?: unknown): Promise<Obj> {
    const r = await net(`${this.urls.helix}${path}`, {
      method,
      headers: {
        'Client-Id': this.cfg.extensionId,
        Authorization: `Bearer ${auth}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json: Obj = {};
    try {
      json = obj(JSON.parse(text));
    } catch {
      /* 204 ohne Inhalt */
    }
    if (r.status === 401 && auth === this.appToken?.token) this.appToken = null;
    if (r.status >= 400) {
      const err = new Error(`Twitch ${path.split('?')[0]}: ${str(json.message) ?? `HTTP ${r.status}`}`) as Error & { status?: number };
      err.status = r.status;
      throw err;
    }
    return json;
  }

  /** App-Token aus Client-ID + Client-Secret der Erweiterung */
  private async app(): Promise<string> {
    if (this.appToken && Date.now() < this.appToken.exp - 60_000) return this.appToken.token;
    if (!this.cfg.clientSecret) throw new Error('Client-Secret der Erweiterung fehlt (für Bits nötig)');
    const r = await net(`${this.urls.id}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.cfg.extensionId, client_secret: this.cfg.clientSecret, grant_type: 'client_credentials' }),
    });
    const json = obj(await r.json().catch(() => ({})));
    if (r.status >= 400 || !json.access_token) throw new Error(`App-Token abgelehnt: ${str(json.message) ?? `HTTP ${r.status}`} – Client-ID und Client-Secret der Erweiterung prüfen`);
    this.appToken = { token: String(json.access_token), exp: Date.now() + Number(json.expires_in ?? 3600) * 1000 };
    return this.appToken.token;
  }

  private async pubsub(message: Obj): Promise<void> {
    const msg = JSON.stringify(message);
    if (msg.length > SEGMENT_MAX) throw new Error('Nachricht ans Panel zu groß');
    await this.call('POST', '/extensions/pubsub', this.jwt(), { target: ['broadcast'], broadcaster_id: this.broadcasterId, message: msg });
  }

  // ------------------------------------------------------------ Katalog

  /** Katalog und Bits-Produkte zu Twitch übertragen */
  sync(): Promise<void> {
    if (!this.syncing) {
      this.syncing = this.doSync().finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  private async doSync(): Promise<void> {
    const c = this.cfg;
    const key = this.catalogKey();
    const items = this.items();
    const costs = new Map<string, number>();
    if (items.some((x) => x.reward)) {
      try {
        for (const r of await this.getRewards()) costs.set(r.title.trim().toLowerCase(), r.cost);
      } catch {
        /* ohne Twitch-Anmeldung: Kosten fehlen im Panel */
      }
    }
    const catalog = buildCatalog(c, items, costs);
    const content = JSON.stringify(catalog);
    if (content.length > SEGMENT_MAX) throw new Error(`Katalog zu groß (${content.length} von ${SEGMENT_MAX} Zeichen) – weniger Effekte oder kürzere Texte`);

    const problems: string[] = [];
    if (c.clientSecret) {
      try {
        await this.syncProducts(items);
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    await this.call('PUT', '/extensions/configurations', this.jwt(), {
      extension_id: c.extensionId,
      segment: 'broadcaster',
      broadcaster_id: this.broadcasterId,
      version: '1',
      content,
    });
    await this.pubsub({ t: 'c', c: catalog }).catch((err) => problems.push((err as Error).message));
    this.lastSync = new Date().toISOString();
    this.lastKey = key;
    this.heartbeat(true);
    if (problems.length) throw new Error(problems[0]);
  }

  private async syncProducts(items: PanelItem[]): Promise<void> {
    const token = await this.app();
    const c = this.cfg;
    const existing = await this.call('GET', '/bits/extensions?should_include_all=true', token);
    const list = Array.isArray(existing.data) ? (existing.data as Obj[]) : [];
    const bySku = new Map(list.map((p) => [String(p.sku), p]));
    const wanted = items.filter((x) => x.enabled && validBits(x));
    const wantedSkus = new Set(wanted.map(panelSku));
    for (const item of wanted) {
      const sku = panelSku(item);
      const cur = bySku.get(sku);
      const next = { sku, cost: { amount: Math.round(item.bits!), type: 'bits' }, display_name: item.name.slice(0, 40), in_development: c.testMode, is_broadcast: false };
      const same =
        cur &&
        Number(obj(cur.cost).amount) === next.cost.amount &&
        cur.display_name === next.display_name &&
        cur.in_development === next.in_development &&
        !str(cur.expiration);
      if (!same) await this.call('PUT', '/bits/extensions', token, next);
    }
    // Entfernte oder deaktivierte Effekte: Produkt ablaufen lassen (SKUs lassen sich nicht löschen)
    for (const p of list) {
      const sku = String(p.sku);
      if (!sku.startsWith('uel_') || wantedSkus.has(sku)) continue;
      const exp = str(p.expiration);
      if (exp && Date.parse(exp) <= Date.now()) continue;
      await this.call('PUT', '/bits/extensions', token, {
        sku,
        cost: obj(p.cost),
        display_name: String(p.display_name ?? sku),
        in_development: p.in_development === true,
        expiration: new Date(Date.now() + 1000).toISOString(),
      });
    }
  }

  // ------------------------------------------------------------ Status ans Panel

  /** Status senden (gedrosselt; force = Takt alle 30 s) */
  heartbeat(force = false): void {
    if (this.stopped) return;
    const send = () => {
      this.beatPending = null;
      this.lastBeat = Date.now();
      const l = this.live();
      const st = l.paused ? 'paused' : l.quiet ? 'quiet' : 'live';
      this.pubsub({ t: 's', st, busy: l.busy, q: l.queue }).catch((err) => this.log.warn({ err: (err as Error).message }, 'Twitch-Panel: Status nicht gesendet'));
    };
    const wait = 3000 - (Date.now() - this.lastBeat);
    if (force || wait <= 0) {
      if (this.beatPending) clearTimeout(this.beatPending);
      send();
    } else if (!this.beatPending) this.beatPending = setTimeout(send, wait);
  }

  /** Allen Panel-Zuschauern zeigen, dass ein Effekt ausgelöst wurde */
  announce(user: string | undefined, item: string, payment: 'bits' | 'channelPoints'): void {
    const c = this.cfg;
    if (!c.enabled || !c.extensionId || !c.extensionSecret || !this.broadcasterId) return;
    this.pubsub({ t: 'p', u: (user ?? 'Jemand').slice(0, 25), n: item.slice(0, 40), m: payment === 'bits' ? 'b' : 'p' }).catch(() => undefined);
  }

  // ------------------------------------------------------------ Bits-Käufe abfragen

  private schedulePoll(ms = POLL_MS) {
    if (this.stopped) return;
    this.pollTimer = setTimeout(() => {
      this.poll()
        .catch((err) => {
          const e = err as Error & { status?: number };
          if (e.status === 400) this.tailCursor = undefined;
          if (this.status.state !== 'error' || this.status.detail !== e.message) this.setStatus('error', e.message);
        })
        .finally(() => this.schedulePoll(this.cfg.clientSecret ? POLL_MS : 30_000));
    }, ms);
  }

  /** Neue Transaktionen holen. Twitch nennt keine Sortierung – beide Richtungen werden erkannt. */
  async poll(): Promise<number> {
    if (!this.cfg.clientSecret) return 0;
    const token = await this.app();
    let after = this.order === 'asc' ? this.tailCursor : undefined;
    let fresh = 0;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ extension_id: this.cfg.extensionId, first: '100' });
      if (after) q.set('after', after);
      const r = await this.call('GET', `/extensions/transactions?${q}`, token);
      const data = Array.isArray(r.data) ? (r.data as Obj[]) : [];
      const cursor = str(obj(r.pagination).cursor);
      if (data.length >= 2 && !this.order) {
        const a = Date.parse(String(data[0].timestamp));
        const b = Date.parse(String(data[data.length - 1].timestamp));
        if (a !== b) this.order = a > b ? 'desc' : 'asc';
      }
      let known = 0;
      for (const tx of data) {
        const id = String(tx.id ?? '');
        if (!id) continue;
        if (this.seen.has(id)) {
          known++;
          continue;
        }
        this.seen.add(id);
        fresh++;
        if (String(tx.broadcaster_id ?? '') !== this.broadcasterId) continue;
        if (this.firstPoll && Date.now() - Date.parse(String(tx.timestamp)) > PANEL_MAX_AGE_MS) continue;
        const res = normalizeTransaction(tx, this.items());
        if (!res) continue;
        this.onEvent(res);
        if (!res.skipReason) this.announce(res.event.user, res.event.panelItem!, 'bits');
      }
      if (this.order === 'asc' && !cursor) this.tailCursor = after;
      if (!cursor || data.length === 0) break;
      // Neueste zuerst: eine Seite nur mit bekannten Käufen → fertig
      if (this.order !== 'asc' && known === data.length) break;
      after = cursor;
    }
    if (fresh || this.firstPoll) {
      this.firstPoll = false;
      if (this.seen.size > 3000) this.seen = new Set([...this.seen].slice(-2000));
      this.saveSeen([...this.seen].slice(-2000));
    }
    if (this.status.state === 'error') this.setStatus('ok', this.detail());
    return fresh;
  }
}
