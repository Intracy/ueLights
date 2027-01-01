import {
  amountRatio,
  effectiveDuration,
  parseColorFromText,
  renderEffect,
  solidEffect,
  splitBrightness,
  type Alert,
  type Effect,
  type Group,
  type Light,
  type NormalizedEvent,
  type Rgb,
  type Settings,
  type Tier,
  type Track,
} from '@uelights/shared';
import type { DriverRegistry } from '../connectors/registry.js';
import type { LightDriver } from '../connectors/types.js';

export interface PlayerDeps {
  registry: DriverRegistry;
  getLights: () => Light[];
  getGroups: () => Group[];
  getEffects: () => Effect[];
  getSettings: () => Settings;
  warn: (msg: string) => void;
}

/** Ein geplanter Track auf genau einem Licht */
interface PlannedTrack {
  light: Light;
  driver: LightDriver;
  track: Track;
  /** Abspieldauer (ggf. an der Gesamtdauer abgeschnitten) */
  durationMs: number;
  /** Länge, über die der Effekt berechnet wird (ungeschnitten) */
  effectMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

function sameColor(a: Rgb | null, b: Rgb): boolean {
  if (!a) return false;
  return Math.abs(a.r - b.r) < 2 && Math.abs(a.g - b.g) < 2 && Math.abs(a.b - b.b) < 2;
}

export interface PlayRequest {
  alerts: Array<{ alert: Alert; tier?: Tier }>;
  event?: NormalizedEvent;
}

/**
 * Spielt Alerts auf den Lichtern ab:
 * – Echtzeit-Lichter (Twinkly, virtuell) bekommen Einzel-LED-Bilder
 * – andere Lichter bekommen gedrosselte Farbbefehle
 * – Hersteller-Effekte werden einmal gestartet und nach Ablauf beendet
 * Danach wird jedes beteiligte Licht in seinen Ruhezustand versetzt.
 */
export class Player {
  /** Zustand vor dem ersten Alert einer Kette; gilt weiter, wenn gleich der nächste folgt */
  private before = new Map<string, { state: unknown; restoredAt: number }>();
  /** Zählt Abspielvorgänge, damit Nachzügler keinen neuen Effekt stören */
  private runs = 0;
  private busy = 0;

  constructor(private deps: PlayerDeps, private timings = { settleMs: [1500, 4000], chainMs: 6000 }) {}

  /**
   * Zustand vor einem Alert. Direkt nach dem letzten Alert melden viele Lampen noch die Effektfarbe,
   * deshalb gilt dann der Zustand von vor diesem Alert weiter.
   */
  private async readBefore(light: Light, driver: LightDriver): Promise<unknown> {
    const b = this.before.get(light.id);
    if (b && Date.now() - b.restoredAt < this.timings.chainMs) return b.state;
    const state = await driver.snapshot();
    this.before.set(light.id, { state, restoredAt: Infinity });
    return state;
  }

  /** Ruhezustand herstellen und bei Funk-/UDP-Lampen kurz danach noch einmal senden. */
  private async finish(items: Array<{ light: Light; driver: LightDriver; snapshot?: unknown }>): Promise<void> {
    await Promise.all(items.map(({ light, driver, snapshot }) => this.applyRest(light, driver, snapshot)));
    const now = Date.now();
    for (const { light } of items) {
      const b = this.before.get(light.id);
      if (b) b.restoredAt = now;
    }
    const again = items.filter(({ driver }) => driver.capabilities.lossy);
    const run = this.runs;
    if (!again.length) return;
    for (const ms of this.timings.settleMs) {
      setTimeout(() => {
        if (this.busy > 0 || run !== this.runs) return;
        for (const { light, driver, snapshot } of again) void this.applyRest(light, driver, snapshot, true);
      }, ms).unref?.();
    }
  }

  /** Lichter eines Tracks auflösen (Gruppe → Lichter), gesperrte und deaktivierte überspringen. */
  resolveLights(track: Track): Light[] {
    const lights = this.deps.getLights();
    const settings = this.deps.getSettings();
    let ids: string[] = [];
    if (track.target.kind === 'light') ids = [track.target.lightId];
    else {
      const targetGroupId = track.target.groupId;
      ids = this.deps.getGroups().find((g) => g.id === targetGroupId)?.lightIds ?? [];
    }
    return ids
      .map((id) => lights.find((l) => l.id === id))
      .filter((l): l is Light => !!l && l.enabled)
      .filter((l) => !(settings.safety.lockSceneLights && l.role === 'scene'));
  }

  private effectFor(track: Track, ev?: NormalizedEvent, extra?: Effect): Effect | null {
    if (track.effect.type === 'own') {
      const id = track.effect.effectId;
      if (extra && extra.id === id) return extra;
      return this.deps.getEffects().find((e) => e.id === id) ?? null;
    }
    if (track.effect.type === 'inline') return { ...track.effect.effect, id: `inline:${track.id}` };
    if (track.effect.type === 'eventColor') {
      const color = parseColorFromText(ev?.message) ?? parseColorFromText(ev?.reward) ?? track.effect.fallback;
      return solidEffect(color, track.effect.brightness, track.durationMs ?? 8000);
    }
    return null;
  }

  /** Gesamtdauer eines Alerts (für Fortschrittsanzeige) */
  plan(req: PlayRequest): { tracks: PlannedTrack[]; totalMs: number } {
    const tracks: PlannedTrack[] = [];
    let totalMs = 0;
    for (const { alert, tier } of req.alerts) {
      const list = alert.mode === 'tiers' ? tier?.tracks ?? [] : alert.tracks;
      // Gesamtdauer: Blöcke darüber hinaus werden abgeschnitten
      const limit = (alert.mode === 'tiers' ? tier?.durationMs : alert.durationMs) || undefined;
      for (const track of list) {
        const effect = this.effectFor(track, req.event);
        const ratio = effect ? amountRatio(effect.amountMapping, req.event?.amount) : undefined;
        const effectMs = effect ? effectiveDuration(effect, ratio, track.durationMs) : track.durationMs ?? 5000;
        const durationMs = limit !== undefined ? Math.min(effectMs, limit - track.offsetMs) : effectMs;
        if (durationMs <= 0) continue;
        for (const light of this.resolveLights(track)) {
          tracks.push({ light, driver: this.deps.registry.get(light), track, durationMs, effectMs });
          totalMs = Math.max(totalMs, track.offsetMs + durationMs);
        }
      }
    }
    return { tracks, totalMs };
  }

  async play(req: PlayRequest, signal: AbortSignal, after: 'restore' | 'hold'): Promise<void> {
    this.runs++;
    this.busy++;
    try {
      await this.playTracks(req, signal, after);
    } finally {
      this.busy--;
    }
  }

  private async playTracks(req: PlayRequest, signal: AbortSignal, after: 'restore' | 'hold'): Promise<void> {
    const { tracks } = this.plan(req);
    const lights = new Map<string, { light: Light; driver: LightDriver }>();
    for (const t of tracks) lights.set(t.light.id, { light: t.light, driver: t.driver });

    // Zustand vor dem Alert sichern (nur für Ruhezustand "wie vorher")
    const snapshots = new Map<string, unknown>();
    if (after === 'restore') {
      await Promise.all(
        [...lights.values()]
          .filter(({ light }) => light.restState.mode === 'snapshot')
          .map(async ({ light, driver }) => {
            try {
              snapshots.set(light.id, await this.readBefore(light, driver));
            } catch (err) {
              this.deps.warn(`${light.name}: Zustand nicht lesbar – ${(err as Error).message}`);
            }
          }),
      );
    }

    // Spuren auf demselben Licht laufen nacheinander nach Startzeit; verschiedene Lichter parallel
    const byLight = new Map<string, PlannedTrack[]>();
    for (const t of tracks) {
      const list = byLight.get(t.light.id) ?? [];
      list.push(t);
      byLight.set(t.light.id, list);
    }
    const started = Date.now();
    await Promise.all(
      [...byLight.values()].map(async (list) => {
        list.sort((a, b) => a.track.offsetMs - b.track.offsetMs);
        for (const pt of list) {
          await sleep(started + pt.track.offsetMs - Date.now(), signal);
          if (signal.aborted) return;
          try {
            await this.runTrack(pt, req, signal);
          } catch (err) {
            this.deps.warn(`${pt.light.name}: ${(err as Error).message}`);
          }
        }
      }),
    );

    if (after === 'restore' || signal.aborted) {
      await this.finish([...lights.values()].map(({ light, driver }) => ({ light, driver, snapshot: snapshots.get(light.id) })));
    }
  }

  private async runTrack(pt: PlannedTrack, req: PlayRequest, signal: AbortSignal, extra?: Effect): Promise<void> {
    const { track, driver, light } = pt;
    const alertName = req.alerts.map((a) => a.alert.name).join(' + ');

    if (track.effect.type === 'native') {
      const nativeId = track.effect.nativeId;
      const native = light.nativeEffects.find((n) => n.id === nativeId);
      if (!native) throw new Error(`Hersteller-Effekt nicht gefunden (neu einlesen?)`);
      await driver.playNative(native, { event: req.event, alertName });
      await sleep(pt.durationMs, signal);
      return;
    }

    const effect = this.effectFor(track, req.event, extra);
    if (!effect) throw new Error('Effekt nicht gefunden');
    const settings = this.deps.getSettings();
    const ratio = amountRatio(effect.amountMapping, req.event?.amount);
    const realtime = driver.capabilities.realtime && !!driver.sendFrame;
    const fast = !!driver.capabilities.fast;
    const fps = realtime || fast ? Math.max(5, Math.min(40, settings.realtimeFps)) : Math.max(1, Math.min(10, driver.capabilities.maxRate ?? 10, settings.colorCommandRate));
    const interval = 1000 / fps;
    // Erst den Echtzeitmodus vorbereiten: dabei lernt der Treiber die echte LED-Anzahl
    if (realtime) await driver.beginRealtime?.();
    const ledCount = realtime ? driver.ledCount() : 1;
    const ctx = { ledCount, amountRatio: ratio, maxFlashHz: settings.safety.maxFlashHz, durationMs: pt.effectMs ?? pt.durationMs };
    const t0 = Date.now();
    let last: Rgb | null = null;
    let lastB = -1;
    while (!signal.aborted) {
      const t = Date.now() - t0;
      if (t > pt.durationMs) break;
      const frame = renderEffect(effect, t, ctx);
      if (realtime) {
        await driver.sendFrame!(frame.leds);
      } else {
        const { color, brightness } = splitBrightness(frame.solid);
        if (!sameColor(last, color) || Math.abs(brightness - lastB) >= (fast ? 1 : 2)) {
          await driver.setColor(color, brightness);
          last = color;
          lastB = brightness;
        }
      }
      const spent = Date.now() - t0 - t;
      await sleep(Math.max(5, interval - spent), signal);
    }
  }

  async applyRest(light: Light, driver: LightDriver, snapshot?: unknown, again = false): Promise<void> {
    try {
      const rest = light.restState;
      if (rest.mode === 'snapshot') {
        if (snapshot !== undefined) await driver.restore(snapshot, again);
      } else if (rest.mode === 'saved') {
        await driver.restore(rest.state, again);
      } else if (rest.mode === 'off') {
        await driver.off();
      } else if (rest.mode === 'color') {
        const { color } = splitBrightness(hexRgb(rest.color));
        await driver.setColor(color, rest.brightness);
      } else if (rest.mode === 'native') {
        const nativeId = rest.nativeId;
        const n = light.nativeEffects.find((x) => x.id === nativeId);
        if (n) await driver.playNative(n, {});
      }
    } catch (err) {
      this.deps.warn(`${light.name}: Ruhezustand nicht gesetzt – ${(err as Error).message}`);
    }
  }

  /** Aktuellen Zustand vom Gerät lesen, um ihn als Standard zu merken (null = nicht auslesbar). */
  async readState(light: Light): Promise<unknown> {
    if (this.busy > 0) throw new Error('Gerade läuft ein Effekt, bitte gleich noch einmal versuchen');
    if (light.connector === 'artnet' || light.connector === 'webhook') return null;
    return (await this.deps.registry.get(light).snapshot()) ?? null;
  }

  /** Licht kurz blinken lassen, damit man es im Raum findet. */
  async identify(light: Light): Promise<void> {
    const blink: Effect = { ...solidEffect('#ffffff', 100, 3000), id: '__identify', kind: 'strobe', speed: 1.5, brightnessMin: 0 };
    await this.preview(light.restState.mode === 'saved' ? light : { ...light, restState: { mode: 'snapshot' } }, blink);
  }

  /** Einen Effekt direkt auf einem Licht testen und danach den Ruhezustand herstellen. */
  async preview(light: Light, effect: Effect, amount?: number): Promise<void> {
    const driver = this.deps.registry.get(light);
    let snap: unknown;
    if (light.restState.mode === 'snapshot') snap = await this.readBefore(light, driver).catch(() => undefined);
    const ratio = amountRatio(effect.amountMapping, amount);
    this.runs++;
    this.busy++;
    try {
      await this.runTrack(
        {
          light,
          driver,
          track: { id: 'preview', target: { kind: 'light', lightId: light.id }, effect: { type: 'own', effectId: effect.id }, offsetMs: 0 },
          durationMs: effectiveDuration(effect, ratio),
        },
        { alerts: [], event: amount !== undefined ? ({ amount } as NormalizedEvent) : undefined },
        new AbortController().signal,
        effect,
      );
    } finally {
      this.busy--;
      await this.finish([{ light, driver, snapshot: snap }]);
    }
  }

  /** Einen Hersteller-Effekt kurz anspielen. */
  async previewNative(light: Light, nativeId: string, durationMs = 5000): Promise<void> {
    const driver = this.deps.registry.get(light);
    const native = light.nativeEffects.find((n) => n.id === nativeId);
    if (!native) throw new Error('Hersteller-Effekt nicht gefunden');
    let snap: unknown;
    if (light.restState.mode === 'snapshot') snap = await this.readBefore(light, driver).catch(() => undefined);
    this.runs++;
    this.busy++;
    try {
      await driver.playNative(native, {});
      await new Promise((r) => setTimeout(r, durationMs));
    } finally {
      this.busy--;
      await this.finish([{ light, driver, snapshot: snap }]);
    }
  }
}

function hexRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  return { r: parseInt(h.slice(0, 2), 16) || 0, g: parseInt(h.slice(2, 4), 16) || 0, b: parseInt(h.slice(4, 6), 16) || 0 };
}
