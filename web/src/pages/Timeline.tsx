import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  CONNECTOR_LABELS,
  defaultEffect,
  effectiveDuration,
  newId,
  renderEffect,
  solidEffect,
  type ConnectorType,
  type Effect,
  type Light,
  type Track,
} from '@uelights/shared';
import { api } from '../api';
import { useData } from '../data';
import { EffectFields, useClock } from '../effectFields';
import { EffectPreview, Field, Icon, NumberInput, Segmented } from '../ui';

const SNAP = 100;
const MIN_BLOCK = 100;
const DEFAULT_BLOCK = 2000;

type Source = 'library' | 'custom' | 'native' | 'chat' | 'shortcut';

const laneKey = (t: Track['target']) => (t.kind === 'light' ? `l:${t.lightId}` : `g:${t.groupId}`);
const fmt = (ms: number) => (ms / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 });

interface Drag {
  id: string;
  mode: 'move' | 'left' | 'right';
  x0: number;
  width: number;
  offset0: number;
  dur0: number;
  min: number;
  max: number;
  moved: boolean;
}

/**
 * Zeitleiste eines Alerts: je Licht/Gruppe eine Spur, darauf verkettete Effekt-Blöcke.
 * Blöcke lassen sich verschieben, an beiden Kanten ziehen, teilen und duplizieren.
 */
export function Timeline({
  tracks,
  onChange,
  totalMs,
  onTotal,
}: {
  tracks: Track[];
  onChange: (t: Track[]) => void;
  totalMs?: number;
  onTotal: (ms: number | undefined) => void;
}) {
  const { lights, groups, effects, settings, save, run, notify } = useData();
  const [selected, setSelected] = useState<string | null>(tracks[0]?.id ?? null);
  const [playing, setPlaying] = useState(false);
  const drag = useRef<Drag | null>(null);

  const blockDur = (t: Track): number => {
    if (t.durationMs) return t.durationMs;
    if (t.effect.type === 'own') {
      const id = t.effect.effectId;
      const e = effects.find((x) => x.id === id);
      return e ? effectiveDuration(e, undefined) : 5000;
    }
    if (t.effect.type === 'inline') return t.effect.effect.durationMs || 4000;
    if (t.effect.type === 'amaranShortcut') return 2000;
    return t.effect.type === 'eventColor' ? 8000 : 5000;
  };
  const end = (t: Track) => t.offsetMs + blockDur(t);

  // Spuren in der Reihenfolge ihres ersten Auftretens
  const lanes = useMemo(() => {
    const m = new Map<string, Track[]>();
    for (const t of tracks) m.set(laneKey(t.target), [...(m.get(laneKey(t.target)) ?? []), t]);
    for (const list of m.values()) list.sort((a, b) => a.offsetMs - b.offsetMs);
    return [...m.entries()];
  }, [tracks]);

  const maxEnd = Math.max(0, ...tracks.map(end));
  const span = Math.max(totalMs ?? 0, Math.ceil((maxEnd + 1000) / 1000) * 1000, 3000);
  const limit = totalMs ?? Number.POSITIVE_INFINITY;
  const t = useClock(playing, totalMs ?? maxEnd, () => setPlaying(false));

  const tickStep = span <= 6000 ? 500 : span <= 15000 ? 1000 : span <= 40000 ? 2000 : 5000;
  const ticks = Array.from({ length: Math.floor(span / tickStep) + 1 }, (_, i) => i * tickStep);

  const byConnector = useMemo(() => {
    const m = new Map<ConnectorType, Light[]>();
    for (const l of lights) m.set(l.connector, [...(m.get(l.connector) ?? []), l]);
    return m;
  }, [lights]);

  const update = (id: string, patch: Partial<Track>) => onChange(tracks.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const remove = (id: string) => {
    onChange(tracks.filter((x) => x.id !== id));
    if (selected === id) setSelected(null);
  };

  /** Freier Bereich um einen Zeitpunkt auf einer Spur */
  const gapAt = (lane: Track[], at: number, ignore?: string) => {
    const others = lane.filter((x) => x.id !== ignore);
    const prevEnd = Math.max(0, ...others.filter((x) => end(x) <= at + 1).map(end));
    const nextStart = Math.min(limit, ...others.filter((x) => x.offsetMs >= at).map((x) => x.offsetMs));
    return { prevEnd, nextStart };
  };

  const firstEffectRef = (): Track['effect'] =>
    effects[0] ? { type: 'own', effectId: effects[0].id } : { type: 'inline', effect: { ...defaultEffect(newId('fx'), 'Eigener Effekt'), durationMs: DEFAULT_BLOCK } };

  const addBlock = (target: Track['target'], at?: number) => {
    const lane = tracks.filter((x) => laneKey(x.target) === laneKey(target));
    const start = at ?? Math.max(0, ...lane.map(end));
    const { prevEnd, nextStart } = gapAt(lane, start);
    const offset = Math.max(prevEnd, Math.round(start / SNAP) * SNAP);
    const room = nextStart - offset;
    if (room < MIN_BLOCK) return notify(totalMs ? 'Kein Platz mehr – Gesamtdauer erhöhen oder Blöcke kürzen' : 'Kein Platz an dieser Stelle', 'error');
    const tr: Track = { id: newId('tr'), target, effect: firstEffectRef(), offsetMs: offset, durationMs: Math.min(DEFAULT_BLOCK, room) };
    onChange([...tracks, tr]);
    setSelected(tr.id);
  };

  const addLane = () => {
    const used = new Set(lanes.map(([k]) => k));
    const light = lights.find((l) => l.enabled && l.role === 'deco' && !used.has(`l:${l.id}`)) ?? lights.find((l) => !used.has(`l:${l.id}`));
    const group = groups.find((g) => !used.has(`g:${g.id}`));
    const target: Track['target'] | null = light ? { kind: 'light', lightId: light.id } : group ? { kind: 'group', groupId: group.id } : null;
    if (!target) return notify(lights.length ? 'Alle Lichter und Gruppen haben schon eine Spur' : 'Lege zuerst unter „Lichter“ ein Licht an', 'error');
    addBlock(target, 0);
  };

  const setLaneTarget = (key: string, target: Track['target']) => {
    if (lanes.some(([k]) => k === laneKey(target))) return notify('Dieses Licht hat schon eine Spur', 'error');
    onChange(
      tracks.map((x) => {
        if (laneKey(x.target) !== key) return x;
        // Hersteller-Effekte gehören zu einem bestimmten Licht
        const effect = x.effect.type === 'native' ? firstEffectRef() : x.effect;
        return { ...x, target, effect };
      }),
    );
  };

  // ------------------------------------------------------------ Ziehen
  const startDrag = (ev: ReactPointerEvent, tr: Track, mode: Drag['mode']) => {
    ev.stopPropagation();
    if (ev.button !== 0) return;
    const area = (ev.currentTarget as HTMLElement).closest('.tl-lane') as HTMLElement;
    const lane = tracks.filter((x) => laneKey(x.target) === laneKey(tr.target));
    const { prevEnd, nextStart } = gapAt(lane, tr.offsetMs, tr.id);
    (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
    drag.current = { id: tr.id, mode, x0: ev.clientX, width: area.getBoundingClientRect().width, offset0: tr.offsetMs, dur0: blockDur(tr), min: prevEnd, max: nextStart, moved: false };
    setSelected(tr.id);
  };
  const onDrag = (ev: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const raw = ((ev.clientX - d.x0) / d.width) * span;
    if (Math.abs(ev.clientX - d.x0) > 3) d.moved = true;
    const snap = (v: number) => (ev.shiftKey ? Math.round(v / 10) * 10 : Math.round(v / SNAP) * SNAP);
    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    if (d.mode === 'move') {
      const offsetMs = clamp(snap(d.offset0 + raw), d.min, d.max - d.dur0);
      update(d.id, { offsetMs: Math.max(0, offsetMs) });
    } else if (d.mode === 'right') {
      const durationMs = clamp(snap(d.dur0 + raw), MIN_BLOCK, d.max - d.offset0);
      update(d.id, { durationMs });
    } else {
      const offsetMs = clamp(snap(d.offset0 + raw), d.min, d.offset0 + d.dur0 - MIN_BLOCK);
      update(d.id, { offsetMs, durationMs: d.offset0 + d.dur0 - offsetMs });
    }
  };
  const endDrag = () => {
    drag.current = null;
  };

  const onBlockKey = (ev: React.KeyboardEvent, tr: Track) => {
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      remove(tr.id);
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      ev.preventDefault();
      const lane = tracks.filter((x) => laneKey(x.target) === laneKey(tr.target));
      const { prevEnd, nextStart } = gapAt(lane, tr.offsetMs, tr.id);
      const step = ev.shiftKey ? 1000 : SNAP;
      const off = Math.min(nextStart - blockDur(tr), Math.max(prevEnd, tr.offsetMs + (ev.key === 'ArrowLeft' ? -step : step)));
      update(tr.id, { offsetMs: Math.max(0, off) });
    }
  };

  // ------------------------------------------------------------ Darstellung
  const effectOf = (tr: Track): Effect | null => {
    if (tr.effect.type === 'amaranShortcut' || tr.effect.type === 'native') return null;
    if (tr.effect.type === 'own') {
      const id = tr.effect.effectId;
      return effects.find((e) => e.id === id) ?? null;
    }
    if (tr.effect.type === 'inline') return tr.effect.effect;
    if (tr.effect.type === 'eventColor') return solidEffect(tr.effect.fallback, tr.effect.brightness, blockDur(tr));
    return null;
  };
  const nameOf = (tr: Track): string => {
    if (tr.effect.type === 'own') return effectOf(tr)?.name ?? 'Effekt fehlt';
    if (tr.effect.type === 'inline') return tr.effect.effect.name || 'Eigener Effekt';
    if (tr.effect.type === 'eventColor') return 'Farbe aus Chat';
    if (tr.effect.type === 'amaranShortcut') return `Shortcut: ${tr.effect.name}`;
    const nid = tr.effect.nativeId;
    for (const l of lights) {
      const n = l.nativeEffects.find((x) => x.id === nid);
      if (n) return n.name;
    }
    return 'Hersteller-Effekt';
  };
  const blockBg = (tr: Track): string => {
    if (tr.effect.type === 'amaranShortcut') return 'linear-gradient(90deg, #f5a623cc, #f7c96bcc)';
    const e = effectOf(tr);
    if (!e) return 'repeating-linear-gradient(135deg, var(--surface-high) 0 8px, var(--surface-highest, #2a2440) 8px 16px)';
    const cols = e.kind === 'sequence' ? (e.steps ?? []).map((s) => (s.brightness > 0 ? s.color : '#000000')) : e.kind === 'rainbow' ? ['#ff3b3b', '#ffd23b', '#3bff6a', '#3bb4ff', '#b03bff'] : e.colors;
    const list = cols.length ? cols : ['#b794ff'];
    return list.length === 1 ? `linear-gradient(90deg, ${list[0]}cc, ${list[0]}88)` : `linear-gradient(90deg, ${list.map((c) => `${c}cc`).join(', ')})`;
  };
  /** Farbe einer Spur zum Zeitpunkt der Vorschau */
  const laneColorAt = (lane: Track[], at: number): string | null => {
    const tr = lane.find((x) => at >= x.offsetMs && at < Math.min(end(x), limit));
    if (!tr) return null;
    const e = effectOf(tr);
    if (!e) return 'native';
    const f = renderEffect(e, at - tr.offsetMs, { ledCount: 1, maxFlashHz: settings.safety.maxFlashHz, durationMs: blockDur(tr) });
    const c = f.solid;
    return `rgb(${c.r},${c.g},${c.b})`;
  };

  const sel = tracks.find((x) => x.id === selected) ?? null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap', gap: 12 }}>
        <Field label="Gesamtdauer (s)" compact hint={totalMs ? `Blöcke enden spätestens nach ${fmt(totalMs)} s` : `automatisch: ${fmt(maxEnd)} s`}>
          <div className="row" style={{ gap: 4 }}>
            <NumberInput
              value={totalMs ? totalMs / 1000 : undefined}
              placeholder="auto"
              min={0.5}
              max={600}
              step={0.5}
              onChange={(v) => onTotal(v > 0 ? Math.round(v * 1000) : undefined)}
              style={{ width: 100 }}
            />
            {totalMs !== undefined && (
              <button className="icon-btn" aria-label="Gesamtdauer automatisch" onClick={() => onTotal(undefined)}>
                <Icon name="close" />
              </button>
            )}
          </div>
        </Field>
        <span className="grow" />
        <button className="btn tonal" onClick={() => setPlaying((p) => !p)} disabled={tracks.length === 0}>
          <Icon name={playing ? 'stop' : 'play_arrow'} />
          {playing ? 'Stopp' : 'Vorschau'}
        </button>
      </div>

      {lanes.length > 0 && (
        <div className="tl" onPointerMove={onDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
          <div className="tl-row">
            <div className="tl-head" />
            <div className="tl-ruler">
              {ticks.map((ms) => (
                <span key={ms} style={{ left: `${(ms / span) * 100}%` }}>
                  {fmt(ms)}
                </span>
              ))}
            </div>
          </div>
          {lanes.map(([key, lane]) => {
            const target = lane[0].target;
            const color = playing ? laneColorAt(lane, t) : null;
            return (
              <div key={key} className="tl-row">
                <div className="tl-head">
                  <span
                    className="swatch"
                    title="Vorschau"
                    style={{
                      width: 18,
                      height: 18,
                      flexBasis: 18,
                      background: color && color !== 'native' ? color : color === 'native' ? 'repeating-linear-gradient(135deg,#888 0 3px,#444 3px 6px)' : '#000',
                      boxShadow: color && color !== 'native' ? `0 0 10px ${color}` : undefined,
                    }}
                  />
                  <select aria-label="Licht der Spur" value={key} onChange={(e) => setLaneTarget(key, e.target.value.startsWith('l:') ? { kind: 'light', lightId: e.target.value.slice(2) } : { kind: 'group', groupId: e.target.value.slice(2) })}>
                    {[...byConnector.entries()].map(([c, ls]) => (
                      <optgroup key={c} label={CONNECTOR_LABELS[c]}>
                        {ls.map((l) => (
                          <option key={l.id} value={`l:${l.id}`} disabled={l.role === 'scene' && settings.safety.lockSceneLights}>
                            {l.name}
                            {l.role === 'scene' ? ' · Bildlicht' : ''}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    {groups.length > 0 && (
                      <optgroup label="Gruppen">
                        {groups.map((g) => (
                          <option key={g.id} value={`g:${g.id}`}>
                            {g.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {target.kind === 'light' && !lights.some((l) => l.id === target.lightId) && <option value={key}>Licht fehlt</option>}
                  </select>
                  <button className="icon-btn" aria-label="Block anhängen" title="Block anhängen" onClick={() => addBlock(target)}>
                    <Icon name="add" />
                  </button>
                  <button className="icon-btn" aria-label="Spur entfernen" title="Spur entfernen" onClick={() => onChange(tracks.filter((x) => laneKey(x.target) !== key))}>
                    <Icon name="delete" />
                  </button>
                </div>
                <div
                  className="tl-lane"
                  onDoubleClick={(ev) => {
                    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                    addBlock(target, ((ev.clientX - r.left) / r.width) * span);
                  }}
                  title="Doppelklick: Block an dieser Stelle einfügen"
                >
                  {totalMs !== undefined && totalMs < span && <div className="tl-over" style={{ left: `${(totalMs / span) * 100}%` }} />}
                  {lane.map((tr) => {
                    const d = blockDur(tr);
                    const clipped = totalMs !== undefined && tr.offsetMs + d > totalMs;
                    return (
                      <div
                        key={tr.id}
                        className={`tl-block ${tr.id === selected ? 'selected' : ''} ${clipped ? 'clipped' : ''}`}
                        style={{ left: `${(tr.offsetMs / span) * 100}%`, width: `${(d / span) * 100}%`, background: blockBg(tr) }}
                        tabIndex={0}
                        role="button"
                        aria-label={`${nameOf(tr)}, ab ${fmt(tr.offsetMs)} s, ${fmt(d)} s`}
                        onPointerDown={(ev) => startDrag(ev, tr, 'move')}
                        onClick={() => setSelected(tr.id)}
                        onKeyDown={(ev) => onBlockKey(ev, tr)}
                        onDoubleClick={(ev) => ev.stopPropagation()}
                      >
                        <span className="tl-handle left" onPointerDown={(ev) => startDrag(ev, tr, 'left')} />
                        <span className="tl-label">
                          {tr.effect.type === 'native' && <Icon name="auto_awesome" style={{ fontSize: 14 }} />}
                          {tr.effect.type === 'amaranShortcut' && <Icon name="bolt" style={{ fontSize: 14 }} />}
                          {nameOf(tr)}
                          <span className="tl-dur">{fmt(d)} s</span>
                        </span>
                        <span className="tl-handle right" onPointerDown={(ev) => startDrag(ev, tr, 'right')} />
                      </div>
                    );
                  })}
                  {playing && <div className="tl-playhead" style={{ left: `${(t / span) * 100}%` }} />}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {lanes.length === 0 && <div className="empty">Noch keine Spuren. Füge ein Licht hinzu und baue darauf Effekt-Blöcke.</div>}

      <div className="row" style={{ gap: 8 }}>
        <button className="btn tonal" onClick={addLane}>
          <Icon name="add" />
          Licht hinzufügen
        </button>
        {lanes.length > 0 && (
          <span className="small muted">
            Blöcke ziehen zum Verschieben, an den Kanten für die Länge. Doppelklick auf eine Spur fügt einen Block ein. Raster {SNAP} ms (Shift: fein).
          </span>
        )}
      </div>

      {sel && (
        <BlockInspector
          key={sel.id}
          track={sel}
          duration={blockDur(sel)}
          gap={gapAt(tracks.filter((x) => laneKey(x.target) === laneKey(sel.target)), sel.offsetMs, sel.id)}
          onChange={(patch) => update(sel.id, patch)}
          onDelete={() => remove(sel.id)}
          onSplit={() => {
            const d = blockDur(sel);
            const first = Math.max(MIN_BLOCK, Math.round(d / 2 / SNAP) * SNAP);
            if (d - first < MIN_BLOCK) return notify('Block zu kurz zum Teilen', 'error');
            const copyEffect = sel.effect.type === 'inline' ? { type: 'inline' as const, effect: { ...structuredClone(sel.effect.effect), id: newId('fx') } } : sel.effect;
            const second: Track = { ...sel, id: newId('tr'), effect: copyEffect, offsetMs: sel.offsetMs + first, durationMs: d - first };
            onChange([...tracks.map((x) => (x.id === sel.id ? { ...x, durationMs: first } : x)), second]);
            setSelected(second.id);
          }}
          onDuplicate={() => {
            const d = blockDur(sel);
            const lane = tracks.filter((x) => laneKey(x.target) === laneKey(sel.target));
            const at = Math.max(...lane.map(end));
            if (at + MIN_BLOCK > limit) return notify('Kein Platz mehr am Ende der Spur', 'error');
            const copyEffect = sel.effect.type === 'inline' ? { type: 'inline' as const, effect: { ...structuredClone(sel.effect.effect), id: newId('fx') } } : sel.effect;
            const copy: Track = { ...sel, id: newId('tr'), effect: copyEffect, offsetMs: at, durationMs: Math.min(d, limit - at) };
            onChange([...tracks, copy]);
            setSelected(copy.id);
          }}
          onSaveToLibrary={async (effect) => {
            const saved = await run(() => save('effects', { ...effect, id: newId('fx') }), 'In der Bibliothek gespeichert');
            if (saved) update(sel.id, { effect: { type: 'own', effectId: (saved as Effect).id } });
          }}
        />
      )}
    </div>
  );
}

function BlockInspector({
  track,
  duration,
  gap,
  onChange,
  onDelete,
  onSplit,
  onDuplicate,
  onSaveToLibrary,
}: {
  track: Track;
  duration: number;
  gap: { prevEnd: number; nextStart: number };
  onChange: (p: Partial<Track>) => void;
  onDelete: () => void;
  onSplit: () => void;
  onDuplicate: () => void;
  onSaveToLibrary: (e: Effect) => void;
}) {
  const { lights, effects, settings } = useData();
  const light = track.target.kind === 'light' ? lights.find((l) => l.id === (track.target as { lightId: string }).lightId) : undefined;
  const natives = light?.nativeEffects ?? [];
  const source: Source =
    track.effect.type === 'own'
      ? 'library'
      : track.effect.type === 'inline'
        ? 'custom'
        : track.effect.type === 'native'
          ? 'native'
          : track.effect.type === 'amaranShortcut'
            ? 'shortcut'
            : 'chat';
  const { groups } = useData();
  // amaran-Shortcuts nur auf Spuren mit amaran-Leuchten
  const isAmaran =
    track.target.kind === 'light'
      ? light?.connector === 'amaran'
      : (groups.find((g) => g.id === (track.target as { groupId: string }).groupId)?.lightIds ?? []).some((id) => lights.find((l) => l.id === id)?.connector === 'amaran');
  const [shortcuts, setShortcuts] = useState<Array<{ id: string; name: string }> | null>(null);
  const [scErr, setScErr] = useState('');
  useEffect(() => {
    if (!isAmaran) return;
    api
      .get<Array<{ id: string; name: string }>>('/api/amaran/shortcuts')
      .then(setShortcuts)
      .catch((e) => setScErr((e as Error).message));
  }, [isAmaran]);

  const { prevEnd, nextStart } = gap;

  const setSource = (s: Source) => {
    if (s === source) return;
    if (s === 'library') onChange({ effect: effects[0] ? { type: 'own', effectId: effects[0].id } : { type: 'eventColor', fallback: '#b794ff', brightness: 100 } });
    if (s === 'custom') {
      const base = track.effect.type === 'own' ? effects.find((e) => e.id === (track.effect as { effectId: string }).effectId) : undefined;
      const effect: Effect = base ? { ...structuredClone(base), id: newId('fx'), name: `${base.name} (angepasst)` } : { ...defaultEffect(newId('fx'), 'Eigener Effekt') };
      onChange({ effect: { type: 'inline', effect: { ...effect, durationMs: duration } } });
    }
    if (s === 'native' && natives[0]) onChange({ effect: { type: 'native', nativeId: natives[0].id } });
    if (s === 'chat') onChange({ effect: { type: 'eventColor', fallback: '#b794ff', brightness: 100 } });
    if (s === 'shortcut') {
      const first = shortcuts?.[0];
      onChange({ effect: { type: 'amaranShortcut', quickshotId: first?.id ?? '', name: first?.name ?? 'Shortcut' }, durationMs: duration });
    }
  };

  const inline = track.effect.type === 'inline' ? track.effect.effect : null;
  const libEffect = track.effect.type === 'own' ? effects.find((e) => e.id === (track.effect as { effectId: string }).effectId) : undefined;
  const previewEffect = inline ? { ...inline, durationMs: duration } : libEffect ? { ...libEffect, durationMs: duration } : null;

  return (
    <div className="card" style={{ background: 'var(--surface)', gap: 12, borderColor: 'var(--primary)' }}>
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end', gap: 8 }}>
        <h3 className="grow" style={{ margin: 0 }}>
          Block · {light?.name ?? 'Gruppe'}
        </h3>
        <Field label="Start (s)" compact>
          <NumberInput
            value={track.offsetMs / 1000}
            min={0}
            step={0.1}
            onChange={(v) => onChange({ offsetMs: Math.max(prevEnd, Math.min(nextStart - duration, Math.round(v * 10) * 100)) })}
            style={{ width: 90 }}
          />
        </Field>
        <Field label="Dauer (s)" compact>
          <NumberInput
            value={duration / 1000}
            min={0.1}
            step={0.1}
            onChange={(v) => {
              const durationMs = Math.max(MIN_BLOCK, Math.min(nextStart - track.offsetMs, Math.round(v * 10) * 100));
              onChange(inline ? { durationMs, effect: { type: 'inline', effect: { ...inline, durationMs } } } : { durationMs });
            }}
            style={{ width: 90 }}
          />
        </Field>
        <button className="btn text" onClick={onSplit} title="In der Mitte teilen">
          <Icon name="content_cut" />
          Teilen
        </button>
        <button className="btn text" onClick={onDuplicate} title="Kopie ans Ende der Spur">
          <Icon name="content_copy" />
          Duplizieren
        </button>
        <button className="icon-btn" aria-label="Block löschen" onClick={onDelete}>
          <Icon name="delete" />
        </button>
      </div>

      <Segmented<Source>
        label="Was passiert in diesem Block?"
        value={source}
        onChange={setSource}
        options={[
          { value: 'library', label: 'Effekt aus Bibliothek' },
          { value: 'custom', label: 'Eigener Effekt' },
          ...(natives.length ? [{ value: 'native' as const, label: 'Hersteller-Effekt' }] : []),
          ...(isAmaran ? [{ value: 'shortcut' as const, label: 'amaran-Shortcut' }] : []),
          { value: 'chat', label: 'Farbe aus Chat' },
        ]}
      />

      {source === 'library' && (
        <div className="row" style={{ alignItems: 'flex-end', gap: 8 }}>
          <Field label="Effekt" compact>
            <select value={libEffect?.id ?? ''} onChange={(e) => onChange({ effect: { type: 'own', effectId: e.target.value } })}>
              {!libEffect && <option value="">Effekt fehlt</option>}
              {effects.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </Field>
          <button className="btn text" onClick={() => setSource('custom')}>
            <Icon name="tune" />
            Für diesen Block anpassen
          </button>
        </div>
      )}

      {source === 'custom' && inline && (
        <>
          <div className="row" style={{ alignItems: 'flex-end', gap: 8 }}>
            <Field label="Name" compact>
              <input value={inline.name} onChange={(e) => onChange({ effect: { type: 'inline', effect: { ...inline, name: e.target.value } } })} />
            </Field>
            <button className="btn text" onClick={() => onSaveToLibrary({ ...inline, durationMs: duration })}>
              <Icon name="bookmark_add" />
              In Bibliothek speichern
            </button>
          </div>
          <EffectFields
            effect={{ ...inline, durationMs: duration }}
            showDuration={false}
            maxFlashHz={settings.safety.maxFlashHz}
            onChange={(e) => onChange({ effect: { type: 'inline', effect: { ...e, durationMs: duration } } })}
          />
        </>
      )}

      {source === 'native' && (
        <Field label={`Hersteller-Effekt · ${light ? CONNECTOR_LABELS[light.connector] : ''}`} compact hint="Läuft für die Blockdauer, danach geht es mit dem nächsten Block weiter.">
          <select value={track.effect.type === 'native' ? track.effect.nativeId : ''} onChange={(e) => onChange({ effect: { type: 'native', nativeId: e.target.value } })}>
            {natives.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
        </Field>
      )}

      {source === 'shortcut' && track.effect.type === 'amaranShortcut' && (
        <Field
          label="Shortcut der amaran-App"
          compact
          hint={scErr || 'Wird zu Beginn des Blocks ausgelöst und gilt für alle Leuchten, die im Shortcut gespeichert sind. Die Blocklänge ist die Wartezeit bis zum nächsten Block.'}
        >
          <select
            value={track.effect.quickshotId}
            onChange={(e) => onChange({ effect: { type: 'amaranShortcut', quickshotId: e.target.value, name: shortcuts?.find((q) => q.id === e.target.value)?.name ?? e.target.value } })}
          >
            {!shortcuts?.some((q) => q.id === (track.effect as { quickshotId: string }).quickshotId) && (
              <option value={track.effect.quickshotId}>{track.effect.name || '– Shortcut wählen –'}</option>
            )}
            {shortcuts?.map((q) => (
              <option key={q.id} value={q.id}>
                {q.name}
              </option>
            ))}
          </select>
        </Field>
      )}

      {source === 'chat' && track.effect.type === 'eventColor' && (
        <div className="row" style={{ gap: 8 }}>
          <Field label="Ersatzfarbe" compact hint="Wenn die Nachricht keine Farbe enthält">
            <input
              type="color"
              value={track.effect.fallback}
              onChange={(e) => onChange({ effect: { ...(track.effect as { type: 'eventColor'; fallback: string; brightness: number }), fallback: e.target.value } })}
            />
          </Field>
          <Field label="Helligkeit %" compact>
            <NumberInput
              value={track.effect.brightness}
              min={1}
              max={100}
              onChange={(v) => onChange({ effect: { ...(track.effect as { type: 'eventColor'; fallback: string; brightness: number }), brightness: v } })}
              style={{ width: 80 }}
            />
          </Field>
        </div>
      )}

      {previewEffect && <EffectPreview effect={previewEffect} leds={light?.connector === 'twinkly' || light?.connector === 'virtual' ? 60 : 24} maxFlashHz={settings.safety.maxFlashHz} />}
    </div>
  );
}
