import crypto from 'node:crypto';
import WebSocket from 'ws';
import { rgbToHsv, type ConnectionStatus, type Light, type NativeEffect, type Rgb, type Settings } from '@uelights/shared';
import { DriverError, normalizeWsUrl, parseObject, type DriverCapabilities, type LightDriver } from './types.js';

interface Waiter {
  action: string;
  /** Leuchte, für die die Anfrage gilt: die App ordnet Antworten nach Befehl und Leuchte zu */
  node?: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Schlüssel aus dem amaran-OpenAPI-Key: 64 Hex-Zeichen oder Base64 mit 32 Byte direkt,
 * sonst SHA-256 des Textes. Ohne Key ein Zufallsschlüssel (ältere Desktop-Versionen prüfen nicht).
 */
/** Zuletzt bekannter Zustand einer Leuchte (aus Antworten und Ereignissen der App) */
export interface AmaranState {
  sleep?: boolean;
  /** Rohwert der App (0–1000) */
  intensity?: number;
  cct?: number;
  hue?: number;
  sat?: number;
  color?: string;
  /** zuletzt aktiver Modus */
  mode?: 'cct' | 'hsi' | 'rgb' | 'effect';
}

/** Schlafzustand aus den verschiedenen Antwortformen lesen (true = aus) */
export function parseSleep(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return /^(true|1|sleep|off)$/i.test(v.trim());
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('sleep' in o) return parseSleep(o.sleep);
    if ('power' in o) return !parseSleep(o.power);
  }
  return undefined;
}

const numOf = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};

export function amaranKeyBytes(apiKey: string): Buffer {
  const k = apiKey.trim();
  if (!k) return crypto.randomBytes(32);
  if (/^[0-9a-fA-F]{64}$/.test(k)) return Buffer.from(k, 'hex');
  if (/^[A-Za-z0-9+/_-]+=*$/.test(k)) {
    const b = Buffer.from(k.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return b;
  }
  return crypto.createHash('sha256').update(k, 'utf8').digest();
}

/** Anfrage-Token nach amaran OpenAPI: AES-256-GCM über den Unix-Zeitstempel, Base64 von IV(12) | Tag(16) | Chiffrat */
export function amaranToken(apiKey: string, now = Date.now()): string {
  const key = amaranKeyBytes(apiKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(Math.floor(now / 1000)), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/**
 * Verbindung zur amaran-Desktop-App (lokaler WebSocket, Standard-Port 33782).
 * Die App hält die Bluetooth-Verbindung zu den Leuchten. Protokoll v2 mit signiertem Token je Anfrage;
 * ältere Desktop-Versionen (v0/v1) werden erkannt und im alten Format angesprochen.
 */
export class AmaranClient {
  private ws: WebSocket | null = null;
  private waiters = new Map<string, Waiter>();
  private states = new Map<string, AmaranState>();
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private seq = 0;
  /** ausgehandelte Protokollversion */
  protocol = 2;
  status: ConnectionStatus = { id: 'amaran', label: 'amaran Desktop', state: 'disabled' };

  constructor(
    private getSettings: () => Settings['amaran'],
    private onStatus: () => void,
    private envKey = '',
  ) {}

  private get apiKey(): string {
    return this.envKey || this.getSettings().apiKey || '';
  }

  private setStatus(state: ConnectionStatus['state'], detail?: string) {
    this.status = { ...this.status, state, detail };
    this.onStatus();
  }

  private okDetail(): string {
    return `${normalizeWsUrl(this.getSettings().url)} · Protokoll v${this.protocol}${this.apiKey ? ' · mit API-Key' : ''}`;
  }

  restart(): void {
    this.stop();
    const s = this.getSettings();
    if (!s.enabled) return this.setStatus('disabled');
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.removeAllListeners();
    this.ws?.close();
    this.ws = null;
    this.rejectAll('amaran getrennt');
    this.setStatus('disabled');
  }

  private rejectAll(msg: string) {
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer);
      w.reject(new DriverError(msg));
    }
    this.waiters.clear();
  }

  private connect(): void {
    const s = this.getSettings();
    this.setStatus('connecting', s.url);
    this.protocol = 2;
    let ws: WebSocket;
    try {
      ws = new WebSocket(normalizeWsUrl(s.url), { handshakeTimeout: 5000 });
    } catch (err) {
      return this.setStatus('error', `Ungültige Adresse: ${(err as Error).message}`);
    }
    this.ws = ws;
    ws.on('open', async () => {
      this.setStatus('ok', this.okDetail());
      try {
        const v = (await this.request('get_protocol_versions', undefined, {}, 2000)) as Record<string, unknown> | unknown[];
        const list = (Array.isArray(v) ? v : ((v as Record<string, unknown>)?.versions as unknown[])) ?? [];
        const nums = list.map(Number).filter(Number.isFinite);
        if (nums.length && !nums.includes(2)) this.protocol = Math.max(...nums);
      } catch (err) {
        if (/token|auth|key|forbidden|unauthori/i.test((err as Error).message)) {
          return this.setStatus('error', `API-Key abgelehnt: ${(err as Error).message}`);
        }
        /* ältere Versionen kennen den Befehl nicht – Version kommt dann aus den Antworten */
      }
      this.setStatus('ok', this.okDetail());
    });
    ws.on('message', (buf) => {
      try {
        this.onMessage(buf.toString());
      } catch {
        /* unerwartete Nachricht der Desktop-App ignorieren */
      }
    });
    ws.on('close', () => {
      this.rejectAll('amaran getrennt');
      if (this.stopped) return;
      this.setStatus('connecting', 'Desktop-App nicht erreichbar – neuer Versuch in 10 s');
      this.retryTimer = setTimeout(() => this.connect(), 10_000);
    });
    ws.on('error', () => undefined);
  }

  private lastShortcut = { id: '', at: 0 };

  /** Shortcuts (Quickshots) der App */
  async shortcuts(): Promise<Array<{ id: string; name: string }>> {
    const data = await this.request('get_quickshot_list');
    const list = Array.isArray(data) ? data : ((data as Record<string, unknown>)?.list as unknown[]) ?? ((data as Record<string, unknown>)?.quickshots as unknown[]) ?? [];
    return (list as Array<Record<string, unknown> | string>)
      .map((q) =>
        typeof q === 'object'
          ? { id: String(q.id ?? q.quickshot_id ?? ''), name: String(q.name ?? q.title ?? q.id ?? q.quickshot_id ?? 'Shortcut') }
          : { id: String(q), name: String(q) },
      )
      .filter((q) => q.id);
  }

  /**
   * Shortcut auslösen. Gleiche Shortcuts innerhalb von 1 s nur einmal (mehrere Leuchten eines Blocks),
   * bei Fehlern ein zweiter Versuch.
   */
  async applyShortcut(id: string): Promise<void> {
    if (!id) throw new DriverError('Kein amaran-Shortcut gewählt');
    const now = Date.now();
    if (this.lastShortcut.id === id && now - this.lastShortcut.at < 1000) return;
    this.lastShortcut = { id, at: now };
    try {
      await this.request('set_quickshot', undefined, { quickshot_id: id });
    } catch {
      await new Promise((r) => setTimeout(r, 400));
      await this.request('set_quickshot', undefined, { quickshot_id: id });
    }
  }

  /** Bekannten Zustand einer Leuchte (Kopie) */
  stateOf(node: string): AmaranState {
    return { ...(this.states.get(node) ?? {}) };
  }

  /** Zustand aus einer Antwort oder einem Ereignis übernehmen */
  noteState(node: string | undefined, kind: string, data: unknown): void {
    if (!node) return;
    const st = this.states.get(node) ?? {};
    const o = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
    switch (kind) {
      case 'get_sleep':
      case 'sleep_changed': {
        const v = parseSleep(data);
        if (v !== undefined) st.sleep = v;
        break;
      }
      case 'get_intensity':
      case 'intensity_changed': {
        const v = numOf(o ? o.intensity : data);
        if (v !== undefined) st.intensity = v;
        break;
      }
      case 'get_cct':
      case 'cct_changed':
        if (o) {
          if (numOf(o.cct) !== undefined) st.cct = numOf(o.cct);
          if (numOf(o.intensity) !== undefined) st.intensity = numOf(o.intensity);
          if (kind === 'cct_changed') st.mode = 'cct';
        }
        break;
      case 'hsi_changed':
        if (o) {
          st.hue = numOf(o.hue) ?? st.hue;
          st.sat = numOf(o.sat) ?? st.sat;
          if (numOf(o.intensity) !== undefined) st.intensity = numOf(o.intensity);
          st.mode = 'hsi';
        }
        break;
      case 'rgb_changed':
        if (o) {
          if (typeof o.color === 'string') st.color = o.color;
          if (numOf(o.intensity) !== undefined) st.intensity = numOf(o.intensity);
          st.mode = 'rgb';
        }
        break;
      case 'effect_changed':
        st.mode = 'effect';
        break;
      default:
        return;
    }
    this.states.set(node, st);
  }

  private onMessage(raw: string): void {
    const msg = parseObject(raw);
    if (!msg) return;
    if (typeof msg.version === 'number' && msg.version < 2 && this.protocol >= 2) {
      this.protocol = msg.version;
      this.setStatus('ok', this.okDetail());
    }
    if (msg.type === 'event') {
      this.noteState(typeof msg.node_id === 'string' ? msg.node_id : undefined, String(msg.event ?? msg.action ?? ''), msg.data);
      return;
    }
    const req = msg.request as Record<string, unknown> | undefined;
    const action = String(msg.action ?? req?.action ?? req?.type ?? (msg.type !== 'response' ? msg.type : '') ?? '');
    const node = typeof msg.node_id === 'string' ? msg.node_id : typeof req?.node_id === 'string' ? req.node_id : undefined;
    let key = typeof msg.request_id === 'string' && this.waiters.has(msg.request_id) ? msg.request_id : undefined;
    // Sonst nach Befehl und Leuchte zuordnen (älteste offene Anfrage zuerst)
    if (!key) for (const [k, w] of this.waiters) if (w.action === action && (!node || !w.node || w.node === node)) { key = k; break; }
    const ok = Number(msg.code ?? 0) === 0;
    if (ok) this.noteState(node ?? (key ? this.waiters.get(key)?.node : undefined), action, msg.data);
    if (!key) return;
    const w = this.waiters.get(key)!;
    this.waiters.delete(key);
    clearTimeout(w.timer);
    if (!ok) w.reject(new DriverError(`amaran ${w.action}: ${msg.message ?? msg.msg ?? `Fehler ${msg.code}`}`));
    else w.resolve(msg.data);
  }

  request(action: string, nodeId?: string, args?: Record<string, unknown>, timeoutMs = 3000): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new DriverError('amaran Desktop nicht verbunden'));
    const s = this.getSettings();
    const requestId = `uel-${++this.seq}`;
    const token = amaranToken(this.apiKey);
    const msg =
      this.protocol >= 2
        ? { version: 2, type: 'request', client_id: s.clientId, request_id: requestId, action, ...(nodeId ? { node_id: nodeId } : {}), args: args ?? {}, token }
        : { version: this.protocol, client_id: s.clientId, type: action, node_id: nodeId, args: args ?? {}, token };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new DriverError(`amaran ${action}: keine Antwort`));
      }, timeoutMs);
      this.waiters.set(requestId, { action, node: nodeId, resolve, reject, timer });
      ws.send(JSON.stringify(msg));
    });
  }

  /** Geräte für den Einrichtungsdialog */
  async devices(): Promise<Array<{ nodeId: string; name: string }>> {
    const data = await this.request('get_device_list');
    const list = Array.isArray(data) ? data : ((data as Record<string, unknown>)?.list as unknown[]) ?? ((data as Record<string, unknown>)?.devices as unknown[]) ?? [];
    return (list as Array<Record<string, unknown>>)
      .map((d) => ({
        nodeId: String(d.node_id ?? d.nodeId ?? d.id ?? ''),
        name: String(d.name ?? d.device_name ?? d.node_name ?? d.node_id ?? 'amaran'),
      }))
      .filter((d) => d.nodeId);
  }
}

function listFrom(data: unknown): Array<Record<string, unknown> | string | number> {
  if (Array.isArray(data)) return data;
  const o = data as Record<string, unknown>;
  for (const k of ['list', 'effects', 'presets', 'quickshots', 'scenes', 'items']) if (Array.isArray(o?.[k])) return o[k] as never;
  return [];
}

function itemId(it: Record<string, unknown> | string | number): string {
  if (typeof it !== 'object') return String(it);
  return String(it.effect_type ?? it.type ?? it.id ?? it.preset_id ?? it.quickshot_id ?? it.scene_id ?? it.name ?? '');
}

function itemName(it: Record<string, unknown> | string | number): string {
  if (typeof it !== 'object') return String(it);
  return String(it.name ?? it.title ?? it.effect_name ?? it.effect_type ?? it.id ?? 'Effekt');
}


/**
 * Bi-Color-Leuchten erkennen. amaran-Modellnamen: „…c“ = Vollfarbe (Pano 60C, 150c),
 * „…x“ = Bi-Color (Halo 60x, COB 60x S), „…d“ = Tageslicht; Verge-Panels sind Bi-Color.
 */
export function guessAmaranColor(name: string): 'rgb' | 'cct' | 'unknown' {
  const n = name.toLowerCase();
  if (/\bverge\b/.test(n)) return 'cct';
  if (/\b\d+\s*c\b|\bray\b|\bpixel\b|\bt[24]c\b|\bstar\s*c\b/.test(n)) return 'rgb';
  if (/\b\d+\s*[xd]\b|\b\d+[xd]\s*s\b|\bhalo\b/.test(n)) return 'cct';
  return 'unknown';
}

/** Farbe auf eine Farbtemperatur abbilden: Weiß → 5600 K, warme Farben bis 2700 K, kalte bis 6500 K */
export function rgbToCct(c: Rgb, min = 2700, max = 6500): number {
  const r = Math.max(0, Math.min(255, c.r)), b = Math.max(0, Math.min(255, c.b));
  const neutral = Math.min(max, Math.max(min, 5600));
  const k = r >= b ? neutral - ((r - b) / 255) * (neutral - min) : neutral + ((b - r) / 255) * (max - neutral);
  return Math.round(k / 50) * 50;
}

/** Eine amaran-/Aputure-Leuchte über die Desktop-App. */
const wait = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** Leuchten verarbeiten etwa einen Befehl je 200 ms */
const AMARAN_GAP_MS = 200;

export class AmaranDriver implements LightDriver {
  readonly capabilities: DriverCapabilities = { realtime: false, color: true, native: true };
  /** Nach jedem Effekt aktiv einschalten, auch wenn der Zustand vorher nicht lesbar war */
  readonly restoreWithoutSnapshot = true;
  private awake: boolean | null = null;
  /** Farbbefehle: höchstens einer unterwegs, neuere ersetzen ältere (kein Rückstau in der App) */
  private inflight: Promise<void> | null = null;
  private pendingColor: { c: Rgb; brightness: number } | null = null;
  private lastSent = 0;
  /** zuletzt gelesener Zustand vor einem Alert */
  private lastSnap: AmaranState | null = null;
  /** Für Tests verkürzbar */
  timing = { settleMs: 250, verifyMs: 700, attempts: 3 };

  /** im Betrieb gelernt: Leuchte lehnt Farbbefehle ab */
  private learnedCct = false;

  constructor(readonly light: Light, private client: AmaranClient, private getSettings: () => Settings['amaran']) {}

  /** Vollfarbe oder nur Weiß? Einstellung am Licht, sonst Modellname, sonst Vollfarbe mit Rückfall */
  colorMode(): 'rgb' | 'cct' {
    const set = this.light.config.amaranColor ?? 'auto';
    if (set !== 'auto') return set;
    if (this.learnedCct) return 'cct';
    const guess = guessAmaranColor(`${this.light.config.deviceName ?? ''} ${this.light.name}`);
    return guess === 'cct' ? 'cct' : 'rgb';
  }

  private get node(): string {
    const n = this.light.config.nodeId;
    if (!n) throw new DriverError('Keine Node-ID für amaran hinterlegt');
    return n;
  }

  ledCount(): number {
    return 1;
  }

  private scaleIntensity(percent: number): number {
    return Math.round((Math.max(0, Math.min(100, percent)) / 100) * this.getSettings().intensityScale);
  }

  async probe() {
    try {
      const sleep = await this.client.request('get_sleep', this.node);
      const asleep = sleep === true || (sleep as Record<string, unknown>)?.sleep === true;
      const mode = this.colorMode() === 'cct' ? 'Bi-Color (Farben → Weißtöne)' : 'Vollfarbe';
      return { ok: true, detail: `Node ${this.node} · ${mode} · ${asleep ? 'Standby' : 'an'}` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }

  /**
   * Zustand vor dem Alert: frisch abfragen (nacheinander, die Leuchten verarbeiten etwa 5 Befehle/s)
   * und mit dem aus Ereignissen bekannten Zustand ergänzen (Farbe lässt sich nicht abfragen).
   */
  async snapshot(): Promise<AmaranState> {
    this.awake = null;
    const node = this.node;
    const ask = async (action: string) => {
      try {
        const data = await this.client.request(action, node, undefined, 2500);
        this.client.noteState(node, action, data);
      } catch {
        /* nicht jede Version kennt jeden Befehl */
      }
    };
    await ask('get_sleep');
    await ask('get_intensity');
    await ask('get_cct');
    if (this.client.protocol < 2) {
      try {
        const cfg = (await this.client.request('get_node_config', node, undefined, 2500)) as Record<string, unknown>;
        const st = this.client.stateOf(node);
        if (cfg?.hue !== undefined && cfg?.sat !== undefined) {
          this.client.noteState(node, 'hsi_changed', { hue: cfg.hue, sat: cfg.sat, intensity: cfg.intensity ?? st.intensity });
        }
      } catch {
        /* optional */
      }
    }
    const st = this.client.stateOf(node);
    // Ohne bekannten Modus: Bi-Color-Leuchten und Leuchten mit Farbtemperatur im Weißmodus
    if (!st.mode && st.cct !== undefined) st.mode = 'cct';
    if (st.sleep !== undefined || st.intensity !== undefined) this.lastSnap = { ...st };
    return st;
  }

  /** Einzelner Befehl, Fehler werden gemeldet statt geworfen */
  private async cmd(action: string, args?: Record<string, unknown>): Promise<boolean> {
    try {
      await this.client.request(action, this.node, args, 2500);
      return true;
    } catch {
      return false;
    } finally {
      await wait(AMARAN_GAP_MS);
    }
  }

  /** Zustand setzen (Farbe, Farbtemperatur oder nur Helligkeit) */
  private async applyState(st: AmaranState, intensity: number): Promise<void> {
    if (st.mode === 'hsi' && st.hue !== undefined && st.sat !== undefined && this.colorMode() === 'rgb') {
      await this.cmd('set_hsi', { hue: st.hue, sat: st.sat, intensity });
    } else if (st.mode === 'rgb' && st.color && this.colorMode() === 'rgb') {
      await this.cmd('set_color', { color: st.color, intensity });
    } else if (st.cct !== undefined) {
      await this.cmd('set_cct', { cct: st.cct, intensity });
    } else {
      await this.cmd('set_intensity', { intensity });
    }
  }

  /** Leuchtet die Leuchte wieder? Unbekannt zählt als ja (nicht jede Version kann das abfragen) */
  private async isOn(intensity: number): Promise<boolean> {
    try {
      const sl = parseSleep(await this.client.request('get_sleep', this.node, undefined, 2000));
      if (sl === true) return false;
      const raw = await this.client.request('get_intensity', this.node, undefined, 2000);
      const now = numOf(raw && typeof raw === 'object' ? (raw as Record<string, unknown>).intensity : raw);
      if (now !== undefined && Math.abs(now - intensity) > Math.max(30, intensity * 0.1)) return false;
      return true;
    } catch {
      return true;
    }
  }

  /**
   * Nach dem Alert: Leuchte aktiv einschalten (wie ein Stream-Deck-Knopf), vorherigen Zustand setzen,
   * Ergebnis prüfen und notfalls wiederholen. War sie vorher aus, wird sie ausgeschaltet.
   */
  async restore(raw: unknown): Promise<void> {
    const st: AmaranState = (raw as AmaranState | undefined) ?? this.lastSnap ?? {};
    await this.settle();
    await wait(this.timing.settleMs);
    this.awake = null;
    if (st.sleep === true) {
      await this.cmd('set_sleep', { sleep: true });
      this.awake = false;
      return;
    }
    // Unbekannte Helligkeit: zuletzt bekannte, sonst die Hälfte (nie dunkel lassen)
    const intensity = st.intensity && st.intensity > 0 ? st.intensity : this.lastSnap?.intensity || Math.round(this.getSettings().intensityScale / 2);
    for (let attempt = 1; attempt <= this.timing.attempts; attempt++) {
      await this.cmd('set_sleep', { sleep: false });
      await this.applyState(st, intensity);
      await wait(this.timing.verifyMs);
      if (await this.isOn(intensity)) {
        this.awake = true;
        return;
      }
    }
    throw new DriverError('Leuchte ließ sich nach dem Effekt nicht wieder einschalten – läuft die amaran-App und ist die Leuchte verbunden?');
  }

  private async wake(): Promise<void> {
    if (this.awake) return;
    await this.client.request('set_sleep', this.node, { sleep: false });
    this.awake = true;
  }

  async setColor(c: Rgb, brightness: number): Promise<void> {
    this.pendingColor = { c, brightness };
    if (this.inflight) return this.inflight;
    const run = (async () => {
      while (this.pendingColor) {
        const p = this.pendingColor;
        this.pendingColor = null;
        await wait(AMARAN_GAP_MS - (Date.now() - this.lastSent));
        try {
          await this.sendColor(p.c, p.brightness);
        } finally {
          this.lastSent = Date.now();
        }
      }
    })();
    this.inflight = run.finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Shortcut der App auslösen, nachdem offene Farbbefehle abgearbeitet sind */
  async playShortcut(id: string): Promise<void> {
    await this.settle();
    this.awake = null;
    await this.client.applyShortcut(id);
  }

  /** Warten, bis alle Farbbefehle bei der App angekommen sind, und Reste verwerfen */
  async settle(): Promise<void> {
    this.pendingColor = null;
    await this.inflight?.catch(() => undefined);
    await wait(AMARAN_GAP_MS - (Date.now() - this.lastSent));
  }

  private async sendColor(c: Rgb, brightness: number): Promise<void> {
    await this.wake();
    const intensity = this.scaleIntensity(brightness);
    if (this.colorMode() === 'cct') {
      await this.client.request('set_cct', this.node, { cct: rgbToCct(c), intensity });
      return;
    }
    const { h, s } = rgbToHsv(c);
    try {
      await this.client.request('set_hsi', this.node, { hue: Math.round(h), sat: Math.round(s * 100), intensity });
    } catch (err) {
      // Bi-Color-Leuchte, die Farbe ablehnt: ab jetzt Weißtöne schicken
      if ((this.light.config.amaranColor ?? 'auto') !== 'auto' || /nicht verbunden|keine Antwort|getrennt/.test((err as Error).message)) throw err;
      this.learnedCct = true;
      await this.client.request('set_cct', this.node, { cct: rgbToCct(c), intensity });
    }
  }

  async listNative(): Promise<NativeEffect[]> {
    const out: NativeEffect[] = [];
    try {
      const fx = await this.client.request('get_system_effect_list', this.node);
      for (const it of listFrom(fx)) out.push({ id: `effect:${itemId(it)}`, name: itemName(it), kind: 'effect', data: { effectType: itemId(it) } });
    } catch {
      /* nicht jede Leuchte hat Effekte */
    }
    try {
      const pr = await this.client.request('get_preset_list', this.node);
      for (const it of listFrom(pr)) out.push({ id: `preset:${itemId(it)}`, name: itemName(it), kind: 'preset', data: { presetId: itemId(it), raw: it } });
    } catch {
      /* optional */
    }
    try {
      const qs = await this.client.request('get_quickshot_list');
      for (const it of listFrom(qs)) {
        const id = typeof it === 'object' ? String(it.quickshot_id ?? it.id ?? itemId(it)) : String(it);
        out.push({ id: `quickshot:${id}`, name: itemName(it), kind: 'quickshot', data: { quickshotId: id } });
      }
    } catch {
      /* optional */
    }
    try {
      const sc = await this.client.request('get_scene_list');
      for (const it of listFrom(sc)) out.push({ id: `scene:${itemId(it)}`, name: itemName(it), kind: 'scene', data: { sceneId: itemId(it), raw: it } });
    } catch {
      /* optional */
    }
    return out;
  }

  async playNative(n: NativeEffect): Promise<void> {
    await this.settle();
    await this.wake();
    const s = this.getSettings();
    if (n.kind === 'effect') {
      await this.client.request('set_system_effect', this.node, { effect_type: n.data?.effectType });
    } else if (n.kind === 'preset') {
      await this.client.request(s.presetCommand, this.node, { preset_id: n.data?.presetId });
    } else if (n.kind === 'quickshot') {
      await this.client.applyShortcut(String(n.data?.quickshotId ?? ''));
    } else if (n.kind === 'scene') {
      await this.client.request(s.sceneCommand, undefined, { scene_id: n.data?.sceneId });
    }
  }

  async off(): Promise<void> {
    await this.settle();
    await this.client.request('set_sleep', this.node, { sleep: true });
    this.awake = false;
  }
}
