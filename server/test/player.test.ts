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
