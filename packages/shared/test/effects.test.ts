import { describe, expect, it } from 'vitest';
import { amountRatio, defaultEffect, parseColorFromText, renderEffect, safeSpeed, splitBrightness, type Effect } from '../src';

describe('Effekte', () => {
  it('Flacker-Schutz begrenzt Strobe auf maxFlashHz', () => {
    const e: Effect = { ...defaultEffect('x'), kind: 'strobe', speed: 12 };
    expect(safeSpeed(e, 3)).toBe(3);
    const rb: Effect = { ...defaultEffect('x'), kind: 'rainbow', speed: 12 };
    expect(safeSpeed(rb, 3)).toBe(12);
  });

  it('zählt Helligkeitswechsel pro Sekunde höchstens maxFlashHz', () => {
    const e: Effect = { ...defaultEffect('x'), kind: 'strobe', speed: 20, durationMs: 5000, fadeInMs: 0, fadeOutMs: 0, brightnessMin: 0 };
    let flashes = 0;
    let prevOn = false;
    for (let t = 0; t < 1000; t += 5) {
      const on = renderEffect(e, t, { ledCount: 1, maxFlashHz: 3 }).solid.r > 10;
      if (on && !prevOn) flashes++;
      prevOn = on;
    }
    expect(flashes).toBeLessThanOrEqual(3);
  });

  it('liefert pro LED ein Bild und außerhalb der Dauer Schwarz', () => {
    const e: Effect = { ...defaultEffect('x'), kind: 'chase', durationMs: 2000 };
    const f = renderEffect(e, 500, { ledCount: 100, maxFlashHz: 3 });
    expect(f.leds).toHaveLength(100);
    const after = renderEffect(e, 3000, { ledCount: 10, maxFlashHz: 3 });
    expect(after.solid).toEqual({ r: 0, g: 0, b: 0 });
  });

  it('Betrag steuert den Füllstand', () => {
    const e: Effect = { ...defaultEffect('x'), kind: 'fill', colors: ['#ffffff'], fadeInMs: 0, fadeOutMs: 0, durationMs: 1000, amountMapping: { target: 'fill', min: 0, max: 100 } };
    const ratio = amountRatio(e.amountMapping, 50);
    expect(ratio).toBe(0.5);
    const f = renderEffect(e, 900, { ledCount: 10, maxFlashHz: 3, amountRatio: ratio });
    const lit = f.leds.filter((c) => c.r > 128).length;
    expect(lit).toBe(5);
  });

  it('liest Farben aus Chat-Text', () => {
    expect(parseColorFromText('bitte blau!')).toBe('#2a5aff');
    expect(parseColorFromText('Farbe #FF00ff')).toBe('#ff00ff');
    expect(parseColorFromText('egal')).toBeNull();
  });

  it('trennt Farbe und Helligkeit', () => {
    const { color, brightness } = splitBrightness({ r: 128, g: 0, b: 0 });
    expect(brightness).toBe(50);
    expect(Math.round(color.r)).toBe(255);
  });
});

import { EFFECT_TEMPLATES, phaseAt, speedAt } from '../src/effects';

describe('Tempo-Verlauf, Blitzlänge und Abfolgen', () => {
  const base = { id: 'x', name: 'x', colors: ['#ffffff'], brightness: 100, brightnessMin: 0, durationMs: 6000, fadeInMs: 0, fadeOutMs: 0 };
  const strobe = { ...base, kind: 'strobe' as const, speed: 0.5, speedEnd: 3, speedCurve: 'easeIn' as const, duty: 0.3 };

  it('Strobo wird schneller: Abstand der Blitze nimmt ab, Phase bleibt stetig', () => {
    const starts: number[] = [];
    let prev = renderEffect(strobe, 0, { ledCount: 1, maxFlashHz: 3 }).solid.r > 0;
    let lastPhase = -1;
    for (let t = 1; t <= 6000; t += 1) {
      const p = phaseAt(strobe, t, 6000, 3);
      expect(p).toBeGreaterThanOrEqual(lastPhase);
      lastPhase = p;
      const on = renderEffect(strobe, t, { ledCount: 1, maxFlashHz: 3 }).solid.r > 0;
      if (on && !prev) starts.push(t);
      prev = on;
    }
    const gaps = starts.slice(1).map((s, i) => s - starts[i]);
    expect(gaps.length).toBeGreaterThan(4);
    expect(gaps.at(-1)!).toBeLessThan(gaps[0] / 2);
    // nie schneller als der Flacker-Schutz erlaubt (3/s → mind. ~333 ms)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(325);
  });

  it('begrenzt das Endtempo auf den Flacker-Schutz', () => {
    expect(speedAt({ ...strobe, speedEnd: 20 }, 6000, 6000, 3)).toBe(3);
    expect(speedAt(strobe, 0, 6000, 3)).toBeCloseTo(0.5);
  });

  it('Blitzlänge bestimmt den Anteil „an“', () => {
    const e = { ...base, kind: 'strobe' as const, speed: 1, duty: 0.2 };
    let on = 0;
    for (let t = 0; t < 1000; t++) if (renderEffect(e, t, { ledCount: 1, maxFlashHz: 3 }).solid.r > 0) on++;
    expect(on).toBeGreaterThan(180);
    expect(on).toBeLessThan(220);
  });

  it('Abfolge: Schritte mit Länge, Pause und Überblenden', () => {
    const seq = {
      ...base,
      kind: 'sequence' as const,
      speed: 1,
      durationMs: 4000,
      steps: [
        { color: '#ff0000', brightness: 100, weight: 1, transition: 'cut' as const },
        { color: '#000000', brightness: 0, weight: 1, transition: 'cut' as const },
        { color: '#0000ff', brightness: 100, weight: 2, transition: 'fade' as const },
      ],
    };
    const at = (t: number) => renderEffect(seq, t, { ledCount: 1, maxFlashHz: 3 }).solid;
    expect(at(500)).toMatchObject({ r: 255, b: 0 });
    expect(at(1500)).toMatchObject({ r: 0, g: 0, b: 0 });
    const mid = at(3000); // Blau blendet in sich selbst (letzter Schritt, ein Durchlauf)
    expect(mid.b).toBeGreaterThan(200);
  });

  it('Abfolge: Flacker-Schutz begrenzt harte Wechsel', () => {
    const fast = {
      ...base,
      kind: 'sequence' as const,
      speed: 1,
      durationMs: 2000,
      repeat: 40,
      steps: [
        { color: '#ffffff', brightness: 100, weight: 1, transition: 'cut' as const },
        { color: '#000000', brightness: 0, weight: 1, transition: 'cut' as const },
      ],
    };
    let changes = 0;
    let prev = -1;
    for (let t = 0; t < 2000; t += 2) {
      const v = renderEffect(fast, t, { ledCount: 1, maxFlashHz: 3 }).solid.r;
      if (prev >= 0 && v !== prev) changes++;
      prev = v;
    }
    expect(changes).toBeLessThanOrEqual(13); // höchstens 2 × 3 Wechsel pro Sekunde
  });

  it('alle Vorlagen lassen sich berechnen', () => {
    for (const tpl of EFFECT_TEMPLATES) {
      const e = { ...base, speed: 1, ...tpl.effect } as never;
      for (let t = 0; t <= 6000; t += 250) {
        const f = renderEffect(e, t, { ledCount: 10, maxFlashHz: 3 });
        expect(f.leds).toHaveLength(10);
        expect(Number.isFinite(f.solid.r)).toBe(true);
      }
    }
  });
});
