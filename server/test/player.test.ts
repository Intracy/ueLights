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

import { AmaranDriver } from '../src/connectors/amaran';

describe('amaran-Shortcuts', () => {
  function amaranSetup(afterAlert: 'restore' | 'shortcut') {
    const sent: Array<{ action: string; node?: string; args?: Record<string, unknown>; t: number }> = [];
    const t0 = Date.now();
    let lastShortcut = '';
    const client = {
      protocol: 2,
      stateOf: () => ({ sleep: false, intensity: 600, cct: 4000, mode: 'cct' }),
      noteState: () => undefined,
      request: async (action: string, node?: string, args?: Record<string, unknown>) => {
        sent.push({ action, node, args, t: Date.now() - t0 });
        if (action === 'get_sleep') return false;
        if (action === 'get_intensity') return 600;
        return {};
      },
      applyShortcut: async (id: string) => {
        if (id === lastShortcut) return;
        lastShortcut = id;
        sent.push({ action: 'set_quickshot', args: { quickshot_id: id }, t: Date.now() - t0 });
      },
    };
    const settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      colorCommandRate: 10,
      amaran: { ...DEFAULT_SETTINGS.amaran, afterAlert, afterShortcutId: 'QS7', afterShortcutName: 'Normale Cam' },
    };
    const lamp = (id: string): Light => ({ id, name: id, connector: 'amaran', config: { nodeId: id }, role: 'deco', enabled: true, restState: { mode: 'snapshot' }, nativeEffects: [] }) as unknown as Light;
    const lights = [lamp('PANO'), lamp('VERGE'), lamp('HALO')];
    const drivers = new Map(lights.map((l) => {
      const d = new AmaranDriver(l, client as never, () => settings.amaran);
      d.timing = { settleMs: 5, verifyMs: 10, attempts: 1 };
      return [l.id, d] as const;
    }));
    const player = new Player({
      registry: { get: (l: Light) => drivers.get(l.id)! } as never,
      getLights: () => lights,
      getGroups: () => [],
      getEffects: () => [],
      getSettings: () => settings,
      warn: (m) => sent.push({ action: `WARN ${m}`, t: 0 }),
    });
    return { player, sent };
  }
  const blk = (id: string, node: string, offsetMs: number, durationMs: number, effect: Track['effect']): Track => ({ id, target: { kind: 'light', lightId: node }, effect, offsetMs, durationMs });

  it('löst nach dem Alert einmal den Shortcut aus statt die Leuchten einzeln zurückzusetzen', async () => {
    const { player, sent } = amaranSetup('shortcut');
    const tracks = ['PANO', 'VERGE', 'HALO'].map((n, i) => blk(`b${i}`, n, 0, 300, { type: 'inline', effect: fx('#ff0000') }));
    await player.play({ alerts: [{ alert: alertWith(tracks) }] }, new AbortController().signal, 'restore');
    const qs = sent.filter((x) => x.action === 'set_quickshot');
    expect(qs).toHaveLength(1);
    expect(qs[0].args).toEqual({ quickshot_id: 'QS7' });
    // kein einzelnes Wiederherstellen und keine Zustandsabfrage vorher
    expect(sent.filter((x) => x.action === 'get_sleep' || x.action === 'get_cct')).toHaveLength(0);
    // Shortcut kommt nach dem letzten Farbbefehl
    const lastColor = Math.max(...sent.filter((x) => x.action === 'set_hsi' || x.action === 'set_cct').map((x) => x.t));
    expect(qs[0].t).toBeGreaterThanOrEqual(lastColor);
    expect(sent.some((x) => x.action.startsWith('WARN'))).toBe(false);
  });

  it('ohne Shortcut-Einstellung wird wie bisher je Leuchte wiederhergestellt', async () => {
    const { player, sent } = amaranSetup('restore');
    await player.play({ alerts: [{ alert: alertWith([blk('a', 'VERGE', 0, 300, { type: 'inline', effect: fx('#ff0000') })]) }] }, new AbortController().signal, 'restore');
    expect(sent.filter((x) => x.action === 'set_quickshot')).toHaveLength(0);
    expect(sent.filter((x) => x.node === 'VERGE' && x.action === 'set_sleep' && x.args?.sleep === false).length).toBeGreaterThan(0);
  });

  it('Shortcut als Block in der Zeitleiste', async () => {
    const { player, sent } = amaranSetup('restore');
    const tracks = [
      blk('a', 'PANO', 0, 300, { type: 'inline', effect: fx('#0000ff') }),
      blk('b', 'PANO', 300, 300, { type: 'amaranShortcut', quickshotId: 'QS2', name: 'Blaulicht' }),
    ];
    await player.play({ alerts: [{ alert: alertWith(tracks) }] }, new AbortController().signal, 'hold');
    const qs = sent.filter((x) => x.action === 'set_quickshot');
    expect(qs.map((x) => x.args)).toEqual([{ quickshot_id: 'QS2' }]);
    expect(qs[0].t).toBeGreaterThanOrEqual(280);
  });
});
