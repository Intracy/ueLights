import { useEffect, useMemo, useRef, useState } from 'react';
import {
  EFFECT_KIND_LABELS,
  EFFECT_TEMPLATES,
  PIXEL_ONLY_KINDS,
  phaseAt,
  sequenceSteps,
  speedAt,
  type Effect,
  type EffectKind,
  type SequenceStep,
  type SpeedCurve,
} from '@uelights/shared';
import { Field, Icon, NumberInput, Segmented, Switch } from './ui';

const TEMPO_KINDS: EffectKind[] = ['pulse', 'strobe', 'colorCycle', 'rainbow', 'chase'];

const colorInput = { width: 44, height: 36, border: '1px solid var(--outline)', borderRadius: 8, background: 'none', padding: 2 } as const;

/**
 * Alle Einstellungen eines Effekts. Wird im Effekt-Editor der Bibliothek und im Block-Inspektor der Zeitleiste verwendet.
 * @param showDuration Dauer anzeigen (im Block bestimmt die Blocklänge die Dauer)
 */
export function EffectFields({
  effect: e,
  onChange,
  showDuration = true,
  maxFlashHz,
}: {
  effect: Effect;
  onChange: (e: Effect) => void;
  showDuration?: boolean;
  maxFlashHz: number;
}) {
  const set = (p: Partial<Effect>) => onChange({ ...e, ...p });
  const multiColor = !['static', 'rainbow', 'sequence'].includes(e.kind);
  const ramp = e.speedEnd !== undefined;

  const applyTemplate = (key: string) => {
    const t = EFFECT_TEMPLATES.find((x) => x.key === key);
    if (!t) return;
    // Felder, die eine Vorlage nicht setzt, zurücksetzen
    onChange({
      ...e,
      speedEnd: undefined,
      speedCurve: undefined,
      duty: undefined,
      steps: undefined,
      repeat: undefined,
      brightnessMin: 0,
      ...t.effect,
      colors: t.effect.colors ?? e.colors,
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
        <Field
          label="Art"
          hint={PIXEL_ONLY_KINDS.includes(e.kind) ? 'Läuft auf Twinkly pro LED, auf anderen Lichtern vereinfacht als Puls/Helligkeit.' : undefined}
        >
          <select value={e.kind} onChange={(ev) => set({ kind: ev.target.value as EffectKind, ...(ev.target.value === 'sequence' && !e.steps?.length ? { steps: sequenceSteps(e) } : {}) })}>
            {Object.entries(EFFECT_KIND_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Vorlage laden" hint="Ersetzt die Einstellungen dieses Effekts.">
          <select value="" onChange={(ev) => applyTemplate(ev.target.value)}>
            <option value="">– Vorlage wählen –</option>
            {EFFECT_TEMPLATES.map((t) => (
              <option key={t.key} value={t.key}>
                {t.name}
              </option>
            ))}
          </select>
        </Field>
      </div>

      {e.kind === 'sequence' ? (
        <StepsEditor effect={e} onChange={onChange} maxFlashHz={maxFlashHz} />
      ) : (
        e.kind !== 'rainbow' && (
          <div className="field">
            <span>Farben</span>
            <div className="row" style={{ gap: 8 }}>
              {e.colors.map((c, i) => (
                <div key={i} className="row" style={{ gap: 2 }}>
                  <input
                    type="color"
                    aria-label={`Farbe ${i + 1}`}
                    value={c}
                    onChange={(ev) => set({ colors: e.colors.map((x, j) => (j === i ? ev.target.value : x)) })}
                    style={colorInput}
                  />
                  {e.colors.length > 1 && (
                    <button className="icon-btn" style={{ width: 28, flexBasis: 28 }} aria-label="Farbe entfernen" onClick={() => set({ colors: e.colors.filter((_, j) => j !== i) })}>
                      <Icon name="close" style={{ fontSize: 18 }} />
                    </button>
                  )}
                </div>
              ))}
              {multiColor && e.colors.length < 6 && (
                <button className="chip" onClick={() => set({ colors: [...e.colors, '#3de0e8'] })}>
                  <Icon name="add" />
                  Farbe
                </button>
              )}
            </div>
            {(e.kind === 'chase' || e.kind === 'fill') && <span className="hint">Farbe 2 = Hintergrund</span>}
            {(e.kind === 'strobe' || e.kind === 'pulse') && e.colors.length > 1 && <span className="hint">Bei mehreren Farben wechselt jeder Blitz/Puls zur nächsten Farbe.</span>}
          </div>
        )
      )}

      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))' }}>
        <Field label="Helligkeit %" compact>
          <NumberInput value={e.brightness} min={1} max={100} onChange={(v) => set({ brightness: v })} />
        </Field>
        {['pulse', 'strobe', 'chase', 'fill'].includes(e.kind) && (
          <Field label="Mindesthelligkeit %" compact>
            <NumberInput value={e.brightnessMin} min={0} max={100} onChange={(v) => set({ brightnessMin: v })} />
          </Field>
        )}
        {showDuration && (
          <Field label="Dauer (s)" compact>
            <NumberInput value={e.durationMs / 1000} min={0.2} max={120} step={0.1} onChange={(v) => set({ durationMs: Math.round(v * 1000) })} />
          </Field>
        )}
        {e.kind === 'strobe' && (
          <Field label="Blitzlänge %" compact hint="Anteil „an“ je Blitz">
            <NumberInput value={Math.round((e.duty ?? 0.5) * 100)} min={5} max={95} onChange={(v) => set({ duty: Math.min(95, Math.max(5, v)) / 100 })} />
          </Field>
        )}
        {e.kind === 'sequence' && (
          <Field label="Durchläufe" compact hint="So oft läuft die Abfolge in der Dauer">
            <NumberInput value={e.repeat ?? 1} min={1} max={100} onChange={(v) => set({ repeat: Math.max(1, Math.round(v)) })} />
          </Field>
        )}
        <Field label="Einblenden (s)" compact>
          <NumberInput value={e.fadeInMs / 1000} min={0} step={0.1} onChange={(v) => set({ fadeInMs: Math.round(v * 1000) })} />
        </Field>
        <Field label="Ausblenden (s)" compact>
          <NumberInput value={e.fadeOutMs / 1000} min={0} step={0.1} onChange={(v) => set({ fadeOutMs: Math.round(v * 1000) })} />
        </Field>
      </div>

      {TEMPO_KINDS.includes(e.kind) && (
        <div className="card" style={{ background: 'var(--surface)', gap: 10 }}>
          <div className="row">
            <span className="label grow" style={{ margin: 0 }}>
              Tempo {e.kind === 'strobe' ? '(Blitze pro Sekunde)' : '(pro Sekunde)'}
            </span>
            <Switch
              checked={ramp}
              onChange={(v) => set(v ? { speedEnd: Math.max(0.1, e.speed * 4), speedCurve: 'easeIn' } : { speedEnd: undefined, speedCurve: undefined })}
              label="Tempo ändert sich"
            />
          </div>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <Field label={ramp ? 'Am Anfang' : 'Tempo'} compact>
              <NumberInput value={e.speed} min={0.05} max={20} step={0.1} onChange={(v) => set({ speed: v })} style={{ width: 100 }} />
            </Field>
            {ramp && (
              <>
                <Field label="Am Ende" compact>
                  <NumberInput value={e.speedEnd} min={0.05} max={20} step={0.1} onChange={(v) => set({ speedEnd: v })} style={{ width: 100 }} />
                </Field>
                <Segmented<SpeedCurve>
                  label="Verlauf"
                  value={e.speedCurve ?? 'linear'}
                  onChange={(v) => set({ speedCurve: v })}
                  options={[
                    { value: 'linear', label: 'Gleichmäßig' },
                    { value: 'easeIn', label: 'Erst langsam' },
                    { value: 'easeOut', label: 'Erst schnell' },
                  ]}
                />
              </>
            )}
          </div>
          <TempoGraph effect={e} maxFlashHz={maxFlashHz} />
          {['strobe', 'pulse', 'colorCycle'].includes(e.kind) && Math.max(e.speed, e.speedEnd ?? 0) > maxFlashHz && (
            <span className="hint">Flacker-Schutz: höchstens {maxFlashHz}/s, darüber wird begrenzt (Einstellungen → Sicherheit).</span>
          )}
        </div>
      )}
    </div>
  );
}

/** Kurve des Tempos über die Dauer, mit den tatsächlichen Blitzen als Striche */
function TempoGraph({ effect, maxFlashHz }: { effect: Effect; maxFlashHz: number }) {
  const W = 300;
  const H = 54;
  const D = effect.durationMs || 4000;
  const { path, ticks, peak } = useMemo(() => {
    const samples = 60;
    const speeds = Array.from({ length: samples + 1 }, (_, i) => speedAt(effect, (i / samples) * D, D, maxFlashHz));
    const top = Math.max(0.5, ...speeds) * 1.15;
    const path = speeds.map((s, i) => `${i === 0 ? 'M' : 'L'}${((i / samples) * W).toFixed(1)},${(H - (s / top) * H).toFixed(1)}`).join(' ');
    // Beginn jedes Blitzes/Pulses: ganze Phasen
    const ticks: number[] = [];
    const total = phaseAt(effect, D, D, maxFlashHz);
    for (let k = 1; k < Math.min(200, total); k++) {
      let lo = 0;
      let hi = D;
      for (let it = 0; it < 30; it++) {
        const mid = (lo + hi) / 2;
        if (phaseAt(effect, mid, D, maxFlashHz) < k) lo = mid;
        else hi = mid;
      }
      ticks.push((lo / D) * W);
    }
    return { path, ticks, peak: Math.max(...speeds) };
  }, [effect, D, maxFlashHz]);
  return (
    <div>
      <span className="mono small muted">
        max. {peak.toLocaleString('de-DE', { maximumFractionDigits: 1 })}/s · {ticks.length + 1} Wiederholungen im Block
      </span>
    <svg viewBox={`0 0 ${W} ${H + 12}`} preserveAspectRatio="none" style={{ width: '100%', height: 80 }} aria-label="Tempo-Verlauf">
      {ticks.map((x, i) => (
        <line key={i} x1={x} x2={x} y1={H + 3} y2={H + 11} stroke="var(--secondary)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      ))}
      <path d={path} fill="none" stroke="var(--primary)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
    </svg>
    </div>
  );
}

/** Schritte einer eigenen Abfolge: Farbe, Helligkeit, Länge und Übergang je Schritt */
function StepsEditor({ effect, onChange, maxFlashHz }: { effect: Effect; onChange: (e: Effect) => void; maxFlashHz: number }) {
  const steps = sequenceSteps(effect);
  const total = steps.reduce((a, s) => a + Math.max(0.01, s.weight), 0);
  const passMs = (effect.durationMs || 4000) / Math.max(1, effect.repeat ?? 1);
  const minStepMs = 500 / Math.max(0.1, maxFlashHz);
  const tooShort = steps.some((s) => s.transition === 'cut' && (Math.max(0.01, s.weight) / total) * passMs < minStepMs);
  const setSteps = (next: SequenceStep[]) => onChange({ ...effect, steps: next });
  const upd = (i: number, p: Partial<SequenceStep>) => setSteps(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= steps.length) return;
    const next = [...steps];
    [next[i], next[j]] = [next[j], next[i]];
    setSteps(next);
  };

  return (
    <div className="field">
      <span>Schritte</span>
      <div className="step-bar" aria-hidden="true">
        {steps.map((s, i) => {
          const next = steps[(i + 1) % steps.length];
          const bg =
            s.transition === 'fade'
              ? `linear-gradient(90deg, ${dim(s.color, s.brightness)}, ${dim(next.color, next.brightness)})`
              : dim(s.color, s.brightness);
          return <span key={i} style={{ flex: Math.max(0.01, s.weight), background: bg }} />;
        })}
      </div>
      <div className="steps-table" role="table" aria-label="Schritte">
        <div className="steps-row head" role="row">
          <span>#</span>
          <span>Farbe</span>
          <span>Hell. %</span>
          <span>Länge</span>
          <span>Übergang</span>
          <span />
        </div>
        {steps.map((s, i) => {
          const ms = (Math.max(0.01, s.weight) / total) * passMs;
          return (
            <div key={i} className="steps-row" role="row">
              <span className="mono small muted">{i + 1}</span>
              <input type="color" aria-label={`Farbe Schritt ${i + 1}`} value={s.color} onChange={(ev) => upd(i, { color: ev.target.value })} style={colorInput} />
              <NumberInput aria-label={`Helligkeit Schritt ${i + 1}`} value={s.brightness} min={0} max={100} onChange={(v) => upd(i, { brightness: v })} />
              <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                <NumberInput aria-label={`Länge Schritt ${i + 1}`} value={s.weight} min={0.1} max={100} step={0.5} onChange={(v) => upd(i, { weight: Math.max(0.1, v) })} style={{ width: 70 }} />
                <span className={`mono small ${ms < minStepMs && s.transition === 'cut' ? '' : 'muted'}`} style={ms < minStepMs && s.transition === 'cut' ? { color: 'var(--error)' } : undefined}>
                  {ms >= 1000 ? `${(ms / 1000).toLocaleString('de-DE', { maximumFractionDigits: 2 })} s` : `${Math.round(ms)} ms`}
                </span>
              </div>
              <select aria-label={`Übergang Schritt ${i + 1}`} value={s.transition} onChange={(ev) => upd(i, { transition: ev.target.value as SequenceStep['transition'] })}>
                <option value="cut">hart</option>
                <option value="fade">überblenden</option>
              </select>
              <div className="row" style={{ gap: 0, flexWrap: 'nowrap' }}>
                <button className="icon-btn" aria-label="Nach oben" onClick={() => move(i, -1)} disabled={i === 0}>
                  <Icon name="arrow_upward" />
                </button>
                <button className="icon-btn" aria-label="Nach unten" onClick={() => move(i, 1)} disabled={i === steps.length - 1}>
                  <Icon name="arrow_downward" />
                </button>
                <button className="icon-btn" aria-label="Schritt löschen" onClick={() => setSteps(steps.filter((_, j) => j !== i))} disabled={steps.length <= 1}>
                  <Icon name="delete" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {tooShort && (
        <span className="hint" style={{ color: 'var(--error)' }}>
          Rot markierte Schritte sind kürzer als {Math.round(minStepMs)} ms. Der Flacker-Schutz ({maxFlashHz}/s) fasst so schnelle harte Wechsel zusammen – weniger Durchläufe oder längere Dauer wählen.
        </span>
      )}
      <div className="row" style={{ gap: 6 }}>
        <button className="chip" onClick={() => setSteps([...steps, { color: '#3de0e8', brightness: 100, weight: 1, transition: 'cut' }])}>
          <Icon name="add" />
          Schritt
        </button>
        <button className="chip" onClick={() => setSteps([...steps, { color: '#000000', brightness: 0, weight: 1, transition: 'cut' }])}>
          <Icon name="dark_mode" />
          Pause (aus)
        </button>
      </div>
      <span className="hint">„Länge“ ist relativ: Schritte mit 2 dauern doppelt so lang wie mit 1. „Überblenden“ geht über die Schrittlänge in den nächsten Schritt über.</span>
    </div>
  );
}

function dim(hex: string, brightness: number): string {
  const h = hex.replace('#', '');
  const k = Math.max(0, Math.min(100, brightness)) / 100;
  const c = [0, 2, 4].map((o) => Math.round((parseInt(h.slice(o, o + 2), 16) || 0) * k));
  return `rgb(${c.join(',')})`;
}

/** Hilfs-Hook: Animationsuhr für Vorschauen */
export function useClock(running: boolean, lengthMs: number, onEnd?: () => void): number {
  const [t, setT] = useState(0);
  const start = useRef(0);
  useEffect(() => {
    if (!running) {
      setT(0);
      return;
    }
    start.current = performance.now();
    let raf = 0;
    const loop = () => {
      const now = performance.now() - start.current;
      if (now >= lengthMs) {
        setT(lengthMs);
        onEnd?.();
        return;
      }
      setT(now);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, lengthMs]);
  return t;
}
