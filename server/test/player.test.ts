import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Alert, type Effect, type Light, type Rgb, type Track } from '@uelights/shared';
import { Player } from '../src/engine/player';

const light: Light = { id: 'L', name: 'Panel', connector: 'virtual', config: {}, role: 'deco', enabled: true, restState: { mode: 'off' }, nativeEffects: [] } as unknown as Light;
const fx = (color: string): Effect => ({ id: 'i', name: color, kind: 'static', colors: [color], brightness: 100, brightnessMin: 0, durationMs: 1000, speed: 1, fadeInMs: 0, fadeOutMs: 0 });
const block = (id: string, offsetMs: number, durationMs: number, color: string): Track => ({
  id,
  target: { kind: 'light', lightId: 'L' },
  effect: { type: 'inline', effect: fx(color) },
  offsetMs,
  durationMs,
});

function setup() {
  const calls: Array<{ t: number; c: Rgb; b: number }> = [];
  let offs = 0;
  const t0 = Date.now();
  const driver = {
    capabilities: { realtime: false, color: true, native: false },
    ledCount: () => 1,
    setColor: async (c: Rgb, b: number) => void calls.push({ t: Date.now() - t0, c, b }),
    off: async () => void offs++,
    snapshot: async () => undefined,
    restore: async () => undefined,
  };
  const settings = { ...structuredClone(DEFAULT_SETTINGS), colorCommandRate: 10 };
  const player = new Player({
    registry: { get: () => driver } as never,
    getLights: () => [light],
    getGroups: () => [],
    getEffects: () => [],
    getSettings: () => settings,
    warn: () => undefined,
  });
  return { player, calls, offs: () => offs };
}

const alertWith = (tracks: Track[], durationMs?: number): Alert =>
  ({ id: 'a', name: 'A', enabled: true, trigger: 'tip', conditions: { amount: { mode: 'any' }, allowTest: true }, mode: 'single', tracks, tiers: [], after: 'restore', cooldownMs: 0, overlap: 'exclusive', durationMs }) as Alert;

describe('Verkettete Blöcke', () => {
  it('plant Blöcke und schneidet an der Gesamtdauer ab, ohne den Effekt zu stauchen', () => {
    const { player } = setup();
    const plan = player.plan({ alerts: [{ alert: alertWith([block('a', 0, 300, '#ff0000'), block('b', 300, 400, '#0000ff'), block('c', 800, 200, '#00ff00')], 500) }] });
    expect(plan.tracks.map((t) => [t.track.id, t.durationMs, t.effectMs])).toEqual([
      ['a', 300, 300],
      ['b', 200, 400],
    ]);
    expect(plan.totalMs).toBe(500);
  });

  it('spielt die Blöcke nacheinander auf derselben Lampe', async () => {
    const { player, calls, offs } = setup();
    await player.play({ alerts: [{ alert: alertWith([block('a', 0, 300, '#ff0000'), block('b', 300, 300, '#0000ff')]) }] }, new AbortController().signal, 'restore');
    const red = calls.filter((c) => c.c.r === 255 && c.c.b === 0);
    const blue = calls.filter((c) => c.c.b === 255 && c.c.r === 0);
    expect(red.length).toBeGreaterThan(0);
    expect(blue.length).toBeGreaterThan(0);
    expect(blue[0].t).toBeGreaterThanOrEqual(280);
    expect(Math.max(...red.map((c) => c.t))).toBeLessThan(blue[0].t);
    expect(offs()).toBe(1); // danach Ruhezustand „aus“
  });
});

/** Lampe, die wie echte Geräte direkt nach einem Befehl noch den alten Zustand meldet */
function lamp(rest: Light['restState'], lossy = true) {
  let shown = 'standard';
  let reported = 'standard';
  const log: string[] = [];
  const show = (v: string) => {
    shown = v;
    log.push(v);
    setTimeout(() => (reported = v), 60);
  };
  const driver = {
    capabilities: { realtime: false, color: true, native: false, lossy },
    ledCount: () => 1,
    setColor: async (c: Rgb) => show(`farbe ${Math.round(c.r)}`),
    off: async () => show('aus'),
    snapshot: async () => reported,
    restore: async (s: unknown) => show(String(s)),
  };
  const l = { ...light, connector: 'hue', restState: rest } as Light;
  const player = new Player(
    { registry: { get: () => driver } as never, getLights: () => [l], getGroups: () => [], getEffects: () => [], getSettings: () => ({ ...structuredClone(DEFAULT_SETTINGS), colorCommandRate: 10 }), warn: () => undefined },
    { settleMs: [120], chainMs: 1000 },
  );
  const play = (c = '#ff0000') => player.play({ alerts: [{ alert: alertWith([block('a', 0, 150, c)]) }] }, new AbortController().signal, 'restore');
  return { l, player, play, log, shown: () => shown, set: (v: string) => ((shown = v), (reported = v)) };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Zustand nach dem Alert', () => {
  it('kehrt auch bei Alerts direkt hintereinander zum Zustand vor dem ersten zurück', async () => {
    const x = lamp({ mode: 'snapshot' });
    await x.play();
    await x.play('#800000');
    await x.play();
    expect(x.shown()).toBe('standard');
  });

  it('liest den Zustand nach einer Pause neu, wenn das Licht von Hand umgestellt wurde', async () => {
    const x = lamp({ mode: 'snapshot' });
    await x.play();
    await wait(1050);
    x.set('abendlicht');
    await x.play();
    expect(x.shown()).toBe('abendlicht');
  });

  it('sendet den Ruhezustand bei Funklampen ein zweites Mal, aber nie in einen neuen Alert hinein', async () => {
    const x = lamp({ mode: 'saved', state: 'gemerkt', savedAt: '' });
    await x.play();
    expect(x.log.filter((v) => v === 'gemerkt')).toHaveLength(1);
    await wait(180);
    expect(x.log.filter((v) => v === 'gemerkt')).toHaveLength(2);
    x.log.length = 0;
    await x.play();
    await x.play();
    expect(x.log.filter((v) => v === 'gemerkt')).toHaveLength(2);
    const sicher = lamp({ mode: 'saved', state: 'gemerkt', savedAt: '' }, false);
    await sicher.play();
    await wait(180);
    expect(sicher.log.filter((v) => v === 'gemerkt')).toHaveLength(1);
  });

  it('geht immer zum gemerkten Standard, auch wenn das Licht vorher anders stand', async () => {
    const x = lamp({ mode: 'saved', state: 'gemerkt', savedAt: '' });
    x.set('verstellt');
    await x.play();
    expect(x.shown()).toBe('gemerkt');
  });

  it('merkt keinen Zustand, während ein Effekt läuft', async () => {
    const x = lamp({ mode: 'snapshot' });
    const p = x.play();
    await expect(x.player.readState(x.l)).rejects.toThrow('läuft ein Effekt');
    await p;
    await wait(80);
    expect(await x.player.readState(x.l)).toBe('standard');
  });
});
