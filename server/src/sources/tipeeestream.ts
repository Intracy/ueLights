import WebSocket from 'ws';
import type { ConnectionStatus, Settings } from '@uelights/shared';
import { normalizeTipeee, type NormalizeResult } from '../events/normalize.js';

const API = 'https://api.tipeeestream.com';
const PAGE = 100;
const MAX_PAGES = 20;
/** So weit schaut der Abgleich jeweils zurück */
const WINDOW_MS = 10 * 60_000;

type Obj = Record<string, unknown>;
type Logger = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export class TipeeeError extends Error {
  constructor(
    message: string,
    /** Der Schlüssel wird abgelehnt: erneut versuchen hilft nicht */
    readonly rejected = false,
  ) {
    super(message);
  }
}

/** Findet die Spendenliste in der Antwort. Ohne Treffer kommt mal eine leere Liste, mal gar keine. */
export function readList(j: unknown): unknown[] | null {
  const core = isObj(j) && isObj(j.datas) ? j.datas : isObj(j) && Array.isArray(j.datas) ? j.datas : j;
  const l = Array.isArray(core) ? core : isObj(core) ? core.events : undefined;
  if (Array.isArray(l)) return l;
  if (isObj(l)) return Object.values(l); // PHP macht aus lückenhaften Listen Objekte
  return isObj(core) && core.total_count !== null && core.total_count !== undefined && Number(core.total_count) === 0 ? [] : null;
}

/**
 * Schnittstelle von TipeeeStream. Der Schlüssel steht dort in den Adressen,
 * deshalb landen Adressen nie in Meldungen oder im Protokoll.
 */
export class TipeeeApi {
  constructor(
    private fetchImpl: typeof fetch = fetch,
    private timeoutMs = 20_000,
  ) {}

  private async get(path: string, key: string, params: [string, string][] = []): Promise<unknown> {
    const q = new URLSearchParams(key ? [['apiKey', key] as [string, string], ...params] : params);
    let res: Response;
    try {
      res = await this.fetchImpl(`${API}${path}?${q}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new TipeeeError('TipeeeStream ist nicht erreichbar');
    }
    if (res.status === 401 || res.status === 403) throw new TipeeeError('API-Key wird abgelehnt, bitte neu kopieren', true);
    if (!res.ok) throw new TipeeeError(`TipeeeStream meldet Fehler ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new TipeeeError('TipeeeStream hat unlesbar geantwortet');
    }
  }

  async username(key: string): Promise<string> {
    const j = await this.get('/v1.0/me.json', key);
    const inner = isObj(j) && isObj(j.datas) ? j.datas : {};
    return String((isObj(j) && j.username) || inner.username || '');
  }

  async socketUrl(): Promise<string> {
    const j = await this.get('/v2.0/site/socket', '');
    const d = isObj(j) && isObj(j.datas) ? j.datas : {};
    let u: URL;
    try {
      u = new URL(String(d.host));
    } catch {
      throw new TipeeeError('Keine Live-Adresse erhalten');
    }
    if (u.protocol !== 'https:' || !/(^|\.)tipeeestream\.com$/.test(u.hostname)) throw new TipeeeError('Unerwartete Live-Adresse');
    return `wss://${u.hostname}:${Number(d.port) || 443}`;
  }

  /** Alle Spenden seit einem Zeitpunkt, älteste zuerst */
  async donations(key: string, since: number, until = Date.now() + 60_000): Promise<unknown[]> {
    const iso = (t: number) => new Date(t).toISOString().replace(/\.\d+Z$/, '+00:00');
    const out: unknown[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const j = await this.get('/v1.0/events.json', key, [
        ['type[]', 'donation'],
        ['start', iso(since)],
        ['end', iso(until)],
        ['limit', String(PAGE)],
        ['offset', String(page * PAGE)],
        ['sort', 'createdAt'],
        ['order', 'desc'],
      ]);
      const list = readList(j);
      if (!list) throw new TipeeeError('TipeeeStream hat unerwartet geantwortet');
      out.push(...list);
      if (list.length < PAGE) break;
    }
    return out.reverse();
  }
}

interface Seen {
  id: string;
  ref: string;
  /** Name und Betrag, falls eine Seite keine Kennung mitschickt */
  print: string;
  from: 'live' | 'list';
  created: number;
  at: number;
}

export interface TipeeeTimings {
  /** Abstand des Abgleichs über die Liste */
  pollMs: number;
  /** So lange darf der Aufbau der Live-Verbindung dauern */
  readyMs: number;
  retryMs: number;
}

/**
 * Spenden von TipeeeStream auf zwei Wegen: live über Socket.io und regelmäßig über die Liste.
 * Fällt die Live-Verbindung aus, kommen Spenden über die Liste ein paar Sekunden später. Jede löst nur einmal aus.
 */
export class TipeeeStreamSource {
  private ws: WebSocket | null = null;
  private run = 0;
  /** Protokollfassung von Socket.io: Klappt eine nicht, kommt die andere dran */
  private eio: 3 | 4 = 4;
  private retry: number;
  private timers = new Set<NodeJS.Timeout>();
  private pulse: NodeJS.Timeout | null = null;
  private live = false;
  private listError = '';
  private seen: Seen[] = [];
  private seenKey = '';
  private lastPoll = 0;
  private timings: TipeeeTimings;
  status: ConnectionStatus = { id: 'tipeeestream', label: 'TipeeeStream', state: 'disabled' };

  constructor(
    private getSettings: () => Settings,
    private keyOverride: string,
    private onEvent: (res: NormalizeResult) => void,
    private onStatus: () => void,
    private log: Logger,
    private api: TipeeeApi = new TipeeeApi(),
    timings: Partial<TipeeeTimings> = {},
    private makeSocket: (url: string) => WebSocket = (url) => new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 1024 * 1024 }),
  ) {
    this.timings = { pollMs: 15_000, readyMs: 12_000, retryMs: 2000, ...timings };
    this.retry = this.timings.retryMs;
  }

  private setStatus(state: ConnectionStatus['state'], detail?: string): void {
    if (this.status.state === state && this.status.detail === detail) return;
    this.status = { ...this.status, state, detail };
    this.onStatus();
  }

  private showStatus(): void {
    if (this.live) return this.setStatus('ok', this.listError ? 'Live verbunden, Abgleich klappt gerade nicht' : 'Live verbunden');
    if (this.lastPoll && !this.listError) return this.setStatus('connecting', `Live getrennt, Spenden kommen bis zu ${Math.round(this.timings.pollMs / 1000)} s später über die Liste`);
    this.setStatus('connecting', this.listError || undefined);
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  restart(): void {
    this.stop();
    const s = this.getSettings().tipeeestream;
    const key = this.keyOverride || s.apiKey;
    if (!s.enabled) return;
    if (!key) return this.setStatus('error', 'Kein API-Key hinterlegt');
    if (key !== this.seenKey) {
      this.seenKey = key;
      this.seen = [];
      this.lastPoll = 0;
    }
    this.retry = this.timings.retryMs;
    this.setStatus('connecting');
    void this.login(this.run, key);
  }

  stop(): void {
    this.run += 1;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.pulse) clearInterval(this.pulse);
    this.pulse = null;
    this.live = false;
    this.listError = '';
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
    }
    this.setStatus('disabled');
  }

  private async login(run: number, key: string): Promise<void> {
    let name: string;
    try {
      name = await this.api.username(key);
    } catch (err) {
      if (run !== this.run) return;
      const e = err as TipeeeError;
      if (e.rejected) return this.setStatus('error', e.message);
      this.setStatus('connecting', e.message);
      return this.later(() => void this.login(run, key), this.backoff());
    }
    if (run !== this.run) return;
    this.retry = this.timings.retryMs;
    void this.poll(run, key);
    void this.connect(run, key, name);
  }

  private backoff(): number {
    const ms = this.retry;
    this.retry = Math.min(this.retry * 1.5, 30_000);
    return ms;
  }

  // ------------------------------ Liste ------------------------------------
  private async poll(run: number, key: string): Promise<void> {
    const started = Date.now();
    try {
      const list = await this.api.donations(key, started - WINDOW_MS);
      if (run !== this.run) return;
      // Der allererste Abgleich merkt sich nur, was schon da war
      const first = this.lastPoll === 0;
      // Lief der letzte Abgleich gerade erst, ist alles Unbekannte eben erst eingegangen. Sonst zählt die Uhrzeit der Spende.
      const fresh = !first && started - this.lastPoll < this.timings.pollMs * 2 + 10_000;
      this.lastPoll = started;
      this.listError = '';
      for (const raw of list) this.take(raw, 'list', { silent: first, fresh });
    } catch (err) {
      if (run !== this.run) return;
      const e = err as TipeeeError;
      if (this.listError !== e.message) this.log.warn({ reason: e.message }, 'TipeeeStream-Abgleich fehlgeschlagen');
      this.listError = e.message;
    }
    this.showStatus();
    this.later(() => void this.poll(run, key), this.timings.pollMs);
  }

  private take(raw: unknown, from: 'live' | 'list', o: { silent?: boolean; fresh?: boolean } = {}): void {
    const res = normalizeTipeee(raw, this.getSettings().events);
    if (!res) return;
    const ev = res.event;
    const d = raw as Obj;
    const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    const me: Seen = {
      id: text(d.id),
      ref: text(d.ref),
      print: `${ev.user ?? ''}|${ev.originalAmount}|${ev.currency}`,
      from,
      created: Date.parse(ev.ts),
      at: Date.now(),
    };
    const known = this.seen.find(
      (s) =>
        (me.id && s.id === me.id) ||
        (me.ref && s.ref === me.ref) ||
        (!(me.id && s.id) && !(me.ref && s.ref) && s.from !== from && s.print === me.print && Math.abs(s.created - me.created) <= 5000),
    );
    if (known) {
      known.id ||= me.id;
      known.ref ||= me.ref;
      known.at = me.at; // steht noch in der Liste, also weiter merken
      return;
    }
    this.seen = [...this.seen.filter((s) => me.at - s.at < WINDOW_MS * 3), me];
    if (o.silent) return;
    // Live kommt nie nachträglich: Dann zählt der Eingang, nicht der Beginn der Zahlung
    this.onEvent(from === 'live' || o.fresh ? { ...res, event: { ...ev, ts: new Date().toISOString() } } : res);
  }

  // ------------------------------ Live -------------------------------------
  private async connect(run: number, key: string, name: string): Promise<void> {
    const again = () => {
      this.live = false;
      this.showStatus();
      this.later(() => void this.connect(run, key, name), this.backoff());
    };
    let base: string;
    try {
      base = await this.api.socketUrl();
    } catch {
      if (run === this.run) again();
      return;
    }
    if (run !== this.run) return;
    const eio = this.eio;
    const ws = this.makeSocket(`${base}/socket.io/?${new URLSearchParams({ access_token: key, EIO: String(eio), transport: 'websocket' })}`);
    this.ws = ws;
    let joined = false;
    let last = Date.now();
    this.later(() => {
      if (!joined && this.ws === ws) ws.terminate();
    }, this.timings.readyMs);

    ws.on('message', (buf) => {
      last = Date.now();
      const t = buf.toString();
      if (t[0] === '0') {
        let o: Obj = {};
        try {
          o = JSON.parse(t.slice(1)) as Obj;
        } catch {
          /* Vorgaben gelten */
        }
        const interval = Math.min(Math.max(Number(o.pingInterval) || 25_000, 1000), 60_000);
        const silence = interval + (Number(o.pingTimeout) || 20_000) + 5000;
        if (this.pulse) clearInterval(this.pulse);
        // Fassung 3: wir klopfen an. Fassung 4: der Server klopft an.
        this.pulse = setInterval(
          () => {
            if (Date.now() - last > silence) ws.terminate();
            else if (eio === 3) ws.send('2');
          },
          eio === 3 ? interval : 5000,
        );
        if (eio === 4) ws.send('40');
      } else if (t === '2') ws.send('3');
      else if (t.startsWith('40') && !joined) {
        joined = true;
        this.retry = this.timings.retryMs;
        ws.send(`42${JSON.stringify(['join-room', { room: key, username: name }])}`);
        this.live = true;
        this.showStatus();
        this.log.info({ eio }, 'TipeeeStream verbunden');
      } else if (t.startsWith('44')) ws.terminate();
      else if (t.startsWith('42')) {
        let a: unknown;
        try {
          a = JSON.parse(t.slice(t.indexOf('[')));
        } catch {
          return;
        }
        if (!Array.isArray(a) || a[0] !== 'new-event') return;
        this.take(isObj(a[1]) && a[1].event ? a[1].event : a[1], 'live');
      }
    });
    ws.on('error', () => undefined); // die Meldung könnte die Adresse mit dem Schlüssel enthalten
    ws.on('close', () => {
      if (run !== this.run) return;
      if (this.pulse) clearInterval(this.pulse);
      this.pulse = null;
      if (!joined) this.eio = eio === 4 ? 3 : 4;
      again();
    });
  }
}
