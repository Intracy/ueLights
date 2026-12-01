import { BLACK, clamp, hexToRgb, hsvToRgb, mix, rgbToHsv, scale } from './color';
import type { AmountMapping, Effect, Rgb, SequenceStep, SpeedCurve } from './types';

export interface RenderContext {
  /** Anzahl LEDs (1 = Gerät ohne Einzel-LED-Steuerung) */
  ledCount: number;
  /** Position des Betrags zwischen min und max der Betragszuordnung (0–1) */
  amountRatio?: number;
  /** Flacker-Schutz: maximale Blitze pro Sekunde */
  maxFlashHz: number;
  /** Abweichende Gesamtdauer (z. B. aus Track oder Betrag) */
  durationMs?: number;
}

export interface RenderedFrame {
  /** Farbe je LED (Länge = ledCount) */
  leds: Rgb[];
  /** Eine repräsentative Farbe für Geräte ohne Einzel-LED-Steuerung */
  solid: Rgb;
}

export function amountRatio(mapping: AmountMapping | undefined, amount: number | undefined): number | undefined {
  if (!mapping || amount === undefined || Number.isNaN(amount)) return undefined;
  if (mapping.max <= mapping.min) return amount >= mapping.max ? 1 : 0;
  return clamp((amount - mapping.min) / (mapping.max - mapping.min));
}

/** Effektive Dauer eines Effekts unter Berücksichtigung von Betrag und Track. */
export function effectiveDuration(effect: Effect, ratio: number | undefined, override?: number): number {
  const base = override && override > 0 ? override : effect.durationMs;
  if (effect.amountMapping?.target === 'duration' && ratio !== undefined) {
    return Math.round(base * (0.5 + ratio));
  }
  return base;
}

const FLASHING = new Set(['strobe', 'pulse', 'colorCycle']);

/** Tempo mit Flacker-Schutz begrenzen. */
export function safeSpeed(effect: Effect, maxFlashHz: number, speed = effect.speed): number {
  const s = Math.max(0.05, speed || 1);
  if (FLASHING.has(effect.kind)) return Math.min(s, Math.max(0.1, maxFlashHz));
  return s;
}

/** Stammfunktion des Verlaufs (0..1 → Fläche), damit die Phase beim Beschleunigen stetig bleibt */
function curveIntegral(curve: SpeedCurve | undefined, u: number): number {
  switch (curve) {
    case 'easeIn': // Tempo steigt erst langsam, dann schnell
      return (u * u * u) / 3;
    case 'easeOut': // Tempo ändert sich erst schnell, dann langsam
      return u - (1 - (1 - u) ** 3) / 3;
    default:
      return (u * u) / 2;
  }
}

/** Tempo zu einem Zeitpunkt (für Anzeige und Tests) */
export function speedAt(effect: Effect, t: number, durationMs: number, maxFlashHz: number): number {
  const s0 = safeSpeed(effect, maxFlashHz);
  if (effect.speedEnd === undefined) return s0;
  const s1 = safeSpeed(effect, maxFlashHz, effect.speedEnd);
  const u = clamp(t / Math.max(1, durationMs));
  const f = effect.speedCurve === 'easeIn' ? u * u : effect.speedCurve === 'easeOut' ? 1 - (1 - u) ** 2 : u;
  return s0 + (s1 - s0) * f;
}

/** Phase (Anzahl Wiederholungen seit Beginn) unter Berücksichtigung eines Tempo-Verlaufs */
export function phaseAt(effect: Effect, t: number, durationMs: number, maxFlashHz: number): number {
  const s0 = safeSpeed(effect, maxFlashHz);
  const sec = t / 1000;
  if (effect.speedEnd === undefined) return s0 * sec;
  const s1 = safeSpeed(effect, maxFlashHz, effect.speedEnd);
  const D = Math.max(0.001, durationMs / 1000);
  const u = clamp(sec / D);
  const extra = sec > D ? (sec - D) * s1 : 0;
  return s0 * Math.min(sec, D) + (s1 - s0) * D * curveIntegral(effect.speedCurve, u) + extra;
}

/** Schritte einer Abfolge (ohne eigene Schritte: je Farbe ein Schritt) */
export function sequenceSteps(effect: Effect): SequenceStep[] {
  if (effect.steps?.length) return effect.steps;
  const cols = effect.colors.length ? effect.colors : ['#ffffff'];
  return cols.map((color) => ({ color, brightness: 100, weight: 1, transition: 'cut' as const }));
}

function renderSequence(effect: Effect, t: number, duration: number, maxFlashHz: number, gain: number): Rgb {
  const steps = sequenceSteps(effect);
  const repeat = Math.max(1, Math.round(effect.repeat ?? 1));
  const pass = Math.max(1, duration / repeat);
  const W = steps.reduce((a, x) => a + Math.max(0.01, x.weight), 0);
  // Flacker-Schutz: harte Wechsel höchstens 2 × maxFlashHz pro Sekunde
  const slot = 500 / Math.max(0.1, maxFlashHz);
  const tq = Math.floor(t / slot) * slot;
  const posOf = (time: number) => {
    const inPass = Math.min(time, duration - 0.001) % pass;
    return (inPass / pass) * W;
  };
  const pq = posOf(tq);
  let i = 0;
  let start = 0;
  for (; i < steps.length - 1; i++) {
    const w = Math.max(0.01, steps[i].weight);
    if (pq < start + w) break;
    start += w;
  }
  const step = steps[i];
  const w = Math.max(0.01, step.weight);
  let color = hexToRgb(step.color);
  let b = clamp(step.brightness / 100);
  if (step.transition === 'fade') {
    const isLast = i === steps.length - 1;
    const next = isLast ? (repeat > 1 ? steps[0] : step) : steps[i + 1];
    const frac = clamp((posOf(t) - start) / w);
    color = mix(color, hexToRgb(next.color), frac);
    b = b + (clamp(next.brightness / 100) - b) * frac;
  }
  return scale(color, b * gain);
}

/** Vorlagen für den Effekt-Editor */
export const EFFECT_TEMPLATES: Array<{ key: string; name: string; effect: Partial<Effect> }> = [
  {
    key: 'strobeRamp',
    name: 'Strobo, wird immer schneller',
    effect: { kind: 'strobe', colors: ['#ffffff'], brightness: 100, brightnessMin: 0, speed: 0.5, speedEnd: 3, speedCurve: 'easeIn', duty: 0.3, fadeInMs: 0, fadeOutMs: 0 },
  },
  {
    key: 'pulseCalm',
    name: 'Puls, wird ruhiger',
    effect: { kind: 'pulse', colors: ['#b794ff', '#3de0e8'], brightness: 100, brightnessMin: 10, speed: 2.5, speedEnd: 0.4, speedCurve: 'easeOut', fadeInMs: 0, fadeOutMs: 600 },
  },
  {
    key: 'police',
    name: 'Blaulicht (Abfolge)',
    effect: {
      kind: 'sequence',
      repeat: 3,
      steps: [
        { color: '#1f5cff', brightness: 100, weight: 1, transition: 'cut' },
        { color: '#000000', brightness: 0, weight: 1, transition: 'cut' },
        { color: '#ff1f3d', brightness: 100, weight: 1, transition: 'cut' },
        { color: '#000000', brightness: 0, weight: 1, transition: 'cut' },
      ],
      brightness: 100,
      fadeInMs: 0,
      fadeOutMs: 0,
    },
  },
  {
    key: 'flashFade',
    name: 'Blitz, dann sanft ausklingen',
    effect: {
      kind: 'sequence',
      repeat: 1,
      steps: [
        { color: '#ffffff', brightness: 100, weight: 1, transition: 'cut' },
        { color: '#b794ff', brightness: 100, weight: 6, transition: 'fade' },
        { color: '#b794ff', brightness: 0, weight: 1, transition: 'cut' },
      ],
      brightness: 100,
      fadeInMs: 0,
      fadeOutMs: 0,
    },
  },
  {
    key: 'sunrise',
    name: 'Sonnenaufgang (Abfolge)',
    effect: {
      kind: 'sequence',
      repeat: 1,
      steps: [
        { color: '#3a0018', brightness: 10, weight: 1, transition: 'fade' },
        { color: '#ff4a00', brightness: 60, weight: 1, transition: 'fade' },
        { color: '#ffd38a', brightness: 100, weight: 1, transition: 'cut' },
      ],
      brightness: 100,
      fadeInMs: 0,
      fadeOutMs: 0,
    },
  },
  {
    key: 'colorRush',
    name: 'Farbwechsel, wird schneller',
    effect: { kind: 'colorCycle', colors: ['#b794ff', '#3de0e8', '#ff5ca8'], brightness: 100, speed: 0.3, speedEnd: 2.5, speedCurve: 'linear', fadeInMs: 200, fadeOutMs: 400 },
  },
];

function palette(effect: Effect): Rgb[] {
  const cols = effect.colors.length ? effect.colors : ['#ffffff'];
  return cols.map(hexToRgb);
}

function envelope(effect: Effect, t: number, duration: number): number {
  let k = 1;
  if (effect.fadeInMs > 0 && t < effect.fadeInMs) k = Math.min(k, t / effect.fadeInMs);
  if (effect.fadeOutMs > 0 && t > duration - effect.fadeOutMs) {
    k = Math.min(k, Math.max(0, (duration - t) / effect.fadeOutMs));
  }
  return clamp(k);
}

function baseBrightness(effect: Effect, ratio: number | undefined): number {
  const b = clamp(effect.brightness / 100);
  if (effect.amountMapping?.target === 'brightness' && ratio !== undefined) {
    return b * (0.15 + 0.85 * ratio);
  }
  return b;
}

function colorAt(cols: Rgb[], pos: number): Rgb {
  // pos in Farbschritten, weich überblendet
  const n = cols.length;
  if (n === 1) return cols[0];
  const i = Math.floor(pos) % n;
  const f = pos - Math.floor(pos);
  const next = (i + 1) % n;
  // 70 % halten, 30 % überblenden
  return f < 0.7 ? cols[i] : mix(cols[i], cols[next], (f - 0.7) / 0.3);
}

/**
 * Berechnet ein Bild eines Effekts zum Zeitpunkt t (ms seit Effektbeginn).
 * Läuft identisch im Server (echte Lichter) und im Browser (Vorschau, virtuelle Lichter).
 */
export function renderEffect(effect: Effect, t: number, ctx: RenderContext): RenderedFrame {
  const n = Math.max(1, Math.floor(ctx.ledCount));
  const duration = ctx.durationMs ?? effect.durationMs;
  const cols = palette(effect);
  const ratio = ctx.amountRatio;
  const env = envelope(effect, t, duration);
  const bMax = baseBrightness(effect, ratio) * env;
  const bMin = clamp(effect.brightnessMin / 100) * env;
  const phase = phaseAt(effect, t, duration, ctx.maxFlashHz);
  const leds: Rgb[] = new Array(n);

  const fillAll = (c: Rgb) => {
    for (let i = 0; i < n; i++) leds[i] = c;
    return { leds, solid: c };
  };

  if (t < 0 || t > duration) return fillAll(BLACK);

  switch (effect.kind) {
    case 'static':
      return fillAll(scale(cols[0], bMax));

    case 'fade': {
      const p = duration > 0 ? (t / duration) * Math.max(1, cols.length - 1) : 0;
      const i = Math.min(cols.length - 1, Math.floor(p));
      const c = cols.length > 1 ? mix(cols[i], cols[Math.min(cols.length - 1, i + 1)], p - i) : cols[0];
      return fillAll(scale(c, bMax));
    }

    case 'pulse': {
      const wave = (1 - Math.cos(phase * Math.PI * 2)) / 2; // 0..1
      const b = bMin + (bMax - bMin) * wave;
      const c = cols[Math.floor(phase) % cols.length];
      return fillAll(scale(c, b));
    }

    case 'strobe': {
      const duty = Math.min(0.95, Math.max(0.05, effect.duty ?? 0.5));
      const on = phase - Math.floor(phase) < duty;
      const c = cols[Math.floor(phase) % cols.length];
      return fillAll(scale(c, on ? bMax : bMin));
    }

    case 'colorCycle': {
      const c = colorAt(cols, phase);
      return fillAll(scale(c, bMax));
    }

    case 'rainbow': {
      const baseHue = (phase * 360) % 360;
      for (let i = 0; i < n; i++) {
        leds[i] = hsvToRgb(baseHue + (i / n) * 360, 1, bMax);
      }
      return { leds, solid: hsvToRgb(baseHue, 1, bMax) };
    }

    case 'chase': {
      const seg = Math.max(1, Math.round(n * 0.15));
      const head = (phase % 1) * (n + seg);
      const c = cols[0];
      const bg = cols[1] ? scale(cols[1], bMin) : scale(c, bMin);
      for (let i = 0; i < n; i++) {
        const d = head - i;
        leds[i] = d >= 0 && d < seg ? scale(c, bMax * (1 - d / seg) ** 0.5) : bg;
      }
      // Geräte ohne Pixel: sanfter Puls
      const wave = (1 - Math.cos(phase * Math.PI * 2)) / 2;
      return { leds, solid: scale(c, bMin + (bMax - bMin) * wave) };
    }

    case 'sequence':
      return fillAll(renderSequence(effect, t, duration, ctx.maxFlashHz, baseBrightness(effect, ratio) * env));

    case 'fill': {
      const level = effect.amountMapping?.target === 'fill' && ratio !== undefined ? ratio : 1;
      const grow = clamp(t / Math.max(1, duration * 0.4));
      const lit = level * grow * n;
      const c = cols[0];
      const bg = cols[1] ? scale(cols[1], bMin) : BLACK;
      for (let i = 0; i < n; i++) {
        if (i < Math.floor(lit)) leds[i] = scale(c, bMax);
        else if (i < lit) leds[i] = scale(c, bMax * (lit - i));
        else leds[i] = bg;
      }
      return { leds, solid: scale(c, bMax * Math.max(0.1, level * grow)) };
    }
  }
  return fillAll(BLACK);
}

/** Einfarbiger Effekt (z. B. Farbwahl aus dem Chat). */
export function solidEffect(color: string, brightness: number, durationMs: number): Effect {
  return {
    id: '__solid',
    name: 'Farbe',
    kind: 'static',
    colors: [color],
    brightness,
    brightnessMin: 0,
    durationMs,
    speed: 1,
    fadeInMs: 150,
    fadeOutMs: 300,
  };
}

/** Helligkeit (0–100) und reine Farbe (volle Helligkeit) aus einer gerenderten Farbe ableiten. */
export function splitBrightness(c: Rgb): { color: Rgb; brightness: number } {
  const { h, s, v } = rgbToHsv(c);
  if (v <= 0.001) return { color: BLACK, brightness: 0 };
  return { color: hsvToRgb(h, s, 1), brightness: Math.round(v * 100) };
}

export function defaultEffect(id: string, name = 'Neuer Effekt'): Effect {
  return {
    id,
    name,
    kind: 'pulse',
    colors: ['#b794ff', '#3de0e8'],
    brightness: 100,
    brightnessMin: 10,
    durationMs: 5000,
    speed: 1,
    fadeInMs: 200,
    fadeOutMs: 500,
  };
}
