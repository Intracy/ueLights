import { useEffect, useState } from 'react';
import {
  DONATION_SOURCE_LABELS,
  EVENT_AMOUNT_UNIT,
  EVENT_TYPE_LABELS,
  describeAmount,
  newId,
  validateTiers,
  type Alert,
  type AmountCondition,
  type DonationSource,
  type EventType,
  type Tier,
  type Track,
} from '@uelights/shared';
import { api } from '../api';
import { useData } from '../data';
import { Field, Icon, NumberInput, Segmented, Switch, TopBar } from '../ui';
import { Timeline } from './Timeline';

function blankAlert(): Alert {
  return {
    id: '',
    name: 'Neuer Alert',
    enabled: true,
    trigger: 'tip',
    conditions: { amount: { mode: 'any' }, allowTest: true },
    mode: 'single',
    tracks: [],
    tiers: [],
    after: 'restore',
    cooldownMs: 0,
    overlap: 'exclusive',
    triggerMode: 'inherit',
  };
}

const AMOUNT_TYPES: EventType[] = ['tip', 'cheer', 'giftSub', 'raid', 'subscriber', 'superchat', 'channelPoints'];

/** Kanalpunkte-Belohnung wählen: Liste von Twitch (wenn angemeldet) oder Name frei eingeben */
function RewardPicker({ value, onChange }: { value?: string; onChange: (reward: string | undefined, cost?: number) => void }) {
  const { settings } = useData();
  const [rewards, setRewards] = useState<Array<{ id: string; title: string; cost: number; enabled: boolean }> | null>(null);
  const [err, setErr] = useState('');
  const connected = !!settings.twitch?.accessToken;
  useEffect(() => {
    if (!connected) return;
    api
      .get<Array<{ id: string; title: string; cost: number; enabled: boolean }>>('/api/twitch/rewards')
      .then(setRewards)
      .catch((e) => setErr((e as Error).message));
  }, [connected]);

  return (
    <Field
      label="Belohnung"
      hint={
        rewards
          ? 'Leer = jede Belohnung. Für „ab X Punkte“ oben Stufen nach Betrag verwenden.'
          : err || 'Genau wie in Twitch, Groß-/Kleinschreibung egal. Leer = jede Belohnung. Mit Twitch-Anmeldung gibt es hier eine Auswahlliste.'
      }
    >
      {rewards ? (
        <select
          value={value ?? ''}
          onChange={(e) => {
            const r = rewards.find((x) => x.title === e.target.value);
            onChange(e.target.value || undefined, r?.cost);
          }}
        >
          <option value="">jede Belohnung</option>
          {value && !rewards.some((r) => r.title === value) && <option value={value}>{value} (nicht mehr auf Twitch)</option>}
          {rewards.map((r) => (
            <option key={r.id} value={r.title}>
              {r.title} · {r.cost.toLocaleString('de-DE')} Punkte{r.enabled ? '' : ' (deaktiviert)'}
            </option>
          ))}
        </select>
      ) : (
        <input value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)} />
      )}
    </Field>
  );
}

export function AmountEditor({ value, onChange, unit }: { value: AmountCondition; onChange: (v: AmountCondition) => void; unit: string }) {
  return (
    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <Field label="Betrag" compact>
        <select
          value={value.mode}
          onChange={(e) => {
            const m = e.target.value as AmountCondition['mode'];
            if (m === 'any') onChange({ mode: 'any' });
            if (m === 'exact') onChange({ mode: 'exact', value: 'min' in value ? value.min : 5 });
            if (m === 'range') onChange({ mode: 'range', min: 'min' in value ? value.min : value.mode === 'exact' ? value.value : 1, max: 9.99 });
            if (m === 'min') onChange({ mode: 'min', min: 'min' in value ? value.min : value.mode === 'exact' ? value.value : 10 });
          }}
        >
          <option value="any">jeder Betrag</option>
          <option value="exact">genau</option>
          <option value="range">von – bis</option>
          <option value="min">ab</option>
        </select>
      </Field>
      {value.mode === 'exact' && (
        <Field label={`Wert ${unit}`} compact>
          <NumberInput value={value.value} onChange={(v) => onChange({ ...value, value: v })} style={{ width: 110 }} />
        </Field>
      )}
      {(value.mode === 'range' || value.mode === 'min') && (
        <Field label={`von ${unit}`} compact>
          <NumberInput value={value.min} onChange={(v) => onChange({ ...value, min: v })} style={{ width: 110 }} />
        </Field>
      )}
      {value.mode === 'range' && (
        <Field label={`bis ${unit}`} compact>
          <NumberInput value={value.max} onChange={(v) => onChange({ ...value, max: v })} style={{ width: 110 }} />
        </Field>
      )}
    </div>
  );
}

function nextTier(tiers: Tier[], isMoney: boolean): Tier {
  const step = isMoney ? 0.01 : 1;
  const last = tiers[tiers.length - 1];
  let min = isMoney ? 1 : 100;
  if (last) {
    if (last.amount.mode === 'range') min = Math.round((last.amount.max + step) * 100) / 100;
    else if (last.amount.mode === 'min') min = last.amount.min * 2;
    else if (last.amount.mode === 'exact') min = last.amount.value + step;
  }
  return { id: newId('tier'), label: `Stufe ${tiers.length + 1}`, amount: { mode: 'min', min }, tracks: [] };
}

export function AlertBuilder({ id }: { id: string }) {
  const { alerts, settings, save, run, notify } = useData();
  const existing = alerts.find((a) => a.id === id);
  const [draft, setDraft] = useState<Alert>(() => (existing ? structuredClone(existing) : blankAlert()));
  const [tierId, setTierId] = useState<string | undefined>(draft.tiers[0]?.id);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (existing && !dirty) setDraft(structuredClone(existing));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing?.id]);

  const update = (patch: Partial<Alert>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };
  const unit = EVENT_AMOUNT_UNIT[draft.trigger] ?? '';
  const isMoney = draft.trigger === 'tip' || draft.trigger === 'superchat';
  const tier = draft.mode === 'tiers' ? draft.tiers.find((t) => t.id === tierId) ?? draft.tiers[0] : undefined;
  const tracks = draft.mode === 'tiers' ? tier?.tracks ?? [] : draft.tracks;
  const problems = draft.mode === 'tiers' ? validateTiers(draft.tiers) : [];

  const setTracks = (next: Track[]) => {
    if (draft.mode === 'tiers') {
      if (!tier) return;
      update({ tiers: draft.tiers.map((t) => (t.id === tier.id ? { ...t, tracks: next } : t)) });
    } else update({ tracks: next });
  };
  const setTier = (t: Tier) => update({ tiers: draft.tiers.map((x) => (x.id === t.id ? t : x)) });

  const doSave = async () => {
    if (!draft.name.trim()) return notify('Bitte einen Namen vergeben', 'error');
    const saved = await run(() => save('alerts', draft), 'Alert gespeichert');
    if (saved) {
      setDirty(false);
      setDraft(saved);
      if (id === 'new') location.replace(`#/alerts/${saved.id}`);
    }
  };

  const testNow = async () => {
    let target = draft;
    if (dirty || !draft.id) {
      const saved = await run(() => save('alerts', draft));
      if (!saved) return;
      setDraft(saved);
      setDirty(false);
      target = saved;
      if (id === 'new') location.replace(`#/alerts/${saved.id}`);
    }
    run(() => api.post(`/api/alerts/${target.id}/fire`, { tierId: tier?.id }), 'Alert eingereiht');
  };

  return (
    <>
      <TopBar title={draft.name || 'Alert'} back="#/alerts">
        <button className="btn outlined" onClick={testNow}>
          <Icon name="play_arrow" />
          {tier ? `Testen (${tier.label})` : 'Testen'}
        </button>
        <button className="btn" onClick={doSave} disabled={!dirty && !!draft.id}>
          <Icon name="save" />
          Speichern
        </button>
      </TopBar>
      <div className="page">
        <div className="grid-2" style={{ alignItems: 'start', gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))' }}>
          <div className="list" style={{ gap: 16 }}>
            <section className="card">
              <h2>1 · Trigger</h2>
              <Field label="Name">
                <input value={draft.name} onChange={(e) => update({ name: e.target.value })} />
              </Field>
              <Field label="Event">
                <select
                  value={draft.trigger}
                  onChange={(e) => {
                    const trigger = e.target.value as EventType;
                    update({
                      trigger,
                      mode: AMOUNT_TYPES.includes(trigger) ? draft.mode : 'single',
                      // Die Quelle gibt es nur bei Spenden
                      conditions: trigger === 'tip' ? draft.conditions : { ...draft.conditions, source: undefined },
                    });
                  }}
                >
                  {Object.entries(EVENT_TYPE_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </Field>
              {draft.trigger === 'tip' && (
                <Field
                  label="Spende kommt über"
                  hint={
                    draft.conditions.source
                      ? `Reagiert nur auf Spenden über ${DONATION_SOURCE_LABELS[draft.conditions.source]} und geht dort Alerts vor, die für alle Quellen gelten.`
                      : 'Reagiert auf Spenden aus allen verbundenen Quellen.'
                  }
                >
                  <select
                    value={draft.conditions.source ?? ''}
                    onChange={(e) => update({ conditions: { ...draft.conditions, source: (e.target.value || undefined) as DonationSource | undefined } })}
                  >
                    <option value="">StreamElements und TipeeeStream</option>
                    {Object.entries(DONATION_SOURCE_LABELS).map(([k, v]) => (
                      <option key={k} value={k}>
                        nur {v}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              {AMOUNT_TYPES.includes(draft.trigger) && (
                <Segmented
                  label="Betrag"
                  value={draft.mode}
                  onChange={(mode) => {
                    if (mode === 'tiers' && draft.tiers.length === 0) {
                      const t1 = { ...nextTier([], isMoney), tracks: draft.tracks };
                      update({ mode, tiers: [t1], conditions: { ...draft.conditions, amount: { mode: 'any' } } });
                      setTierId(t1.id);
                    } else update({ mode });
                  }}
                  options={[
                    { value: 'single', label: 'Ein Alert' },
                    { value: 'tiers', label: 'Stufen nach Betrag' },
                  ]}
                />
              )}
              {draft.mode === 'single' && AMOUNT_TYPES.includes(draft.trigger) && (
                <AmountEditor value={draft.conditions.amount} unit={unit} onChange={(amount) => update({ conditions: { ...draft.conditions, amount } })} />
              )}
              {draft.trigger === 'channelPoints' && (
                <RewardPicker
                  value={draft.conditions.reward}
                  onChange={(reward, cost) =>
                    update({
                      conditions: {
                        ...draft.conditions,
                        reward,
                        // Bei Auswahl einer Belohnung ohne Betragsbedingung nichts erzwingen
                        amount: cost !== undefined && draft.conditions.amount.mode !== 'any' ? { mode: 'exact', value: cost } : draft.conditions.amount,
                      },
                    })
                  }
                />
              )}
              <Field label="Nachricht enthält (optional)" hint={draft.trigger === 'chatMessage' ? 'z. B. „!farbe“ für einen Chat-Befehl' : undefined}>
                <input value={draft.conditions.textContains ?? ''} onChange={(e) => update({ conditions: { ...draft.conditions, textContains: e.target.value || undefined } })} />
              </Field>
              <div className="row">
                <Field label="Plattform" compact>
                  <select value={draft.conditions.provider ?? ''} onChange={(e) => update({ conditions: { ...draft.conditions, provider: e.target.value || undefined } })}>
                    <option value="">alle</option>
                    <option value="twitch">Twitch</option>
                    <option value="youtube">YouTube</option>
                    <option value="kick">Kick</option>
                  </select>
                </Field>
                {draft.trigger === 'subscriber' && (
                  <Field label="Sub-Stufe" compact>
                    <select value={draft.conditions.subTier ?? ''} onChange={(e) => update({ conditions: { ...draft.conditions, subTier: e.target.value || undefined } })}>
                      <option value="">alle</option>
                      <option value="1000">Tier 1</option>
                      <option value="2000">Tier 2</option>
                      <option value="3000">Tier 3</option>
                      <option value="prime">Prime</option>
                    </select>
                  </Field>
                )}
              </div>
              <Switch checked={draft.conditions.allowTest} onChange={(v) => update({ conditions: { ...draft.conditions, allowTest: v } })} label="Testevents zulassen" />
            </section>

            {draft.mode === 'tiers' && (
              <section className="card">
                <div className="row">
                  <h2 className="grow">2 · Stufen</h2>
                  {problems.length === 0 ? (
                    <span className="small" style={{ color: 'var(--on-success-container)', display: 'flex', gap: 4, alignItems: 'center' }}>
                      <Icon name="check_circle" style={{ fontSize: 16 }} />
                      Keine Lücken
                    </span>
                  ) : (
                    <span className="small" style={{ color: 'var(--error)' }}>
                      {problems.length} Hinweis{problems.length > 1 ? 'e' : ''}
                    </span>
                  )}
                </div>
                {problems.map((p) => (
                  <span key={p} className="small" style={{ color: 'var(--error)' }}>
                    {p}
                  </span>
                ))}
                <div className="list" style={{ gap: 8 }}>
                  {draft.tiers.map((t) => (
                    <div
                      key={t.id}
                      className="list-item"
                      style={{ padding: 12, background: t.id === tier?.id ? 'var(--surface-high)' : undefined, borderColor: t.id === tier?.id ? 'var(--primary)' : undefined }}
                    >
                      <div className="grow" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div className="row">
                          <input
                            aria-label="Name der Stufe"
                            value={t.label}
                            onChange={(e) => setTier({ ...t, label: e.target.value })}
                            style={{ background: 'none', border: 0, borderBottom: '1px solid var(--outline-variant)', fontWeight: 600, padding: '4px 0', minWidth: 0, flex: 1 }}
                          />
                          <span className="tag">{describeAmount(t.amount, unit)}</span>
                          <span className="tag">{t.tracks.length} Spuren</span>
                        </div>
                        <AmountEditor value={t.amount} unit={unit} onChange={(amount) => setTier({ ...t, amount })} />
                      </div>
                      <div className="row" style={{ gap: 4 }}>
                        <button className={`chip ${t.id === tier?.id ? 'selected' : ''}`} onClick={() => setTierId(t.id)}>
                          <Icon name="tune" />
                          Spuren
                        </button>
                        <button className="icon-btn" aria-label="Stufe löschen" onClick={() => update({ tiers: draft.tiers.filter((x) => x.id !== t.id) })}>
                          <Icon name="delete" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  className="btn text"
                  style={{ alignSelf: 'flex-start' }}
                  onClick={() => {
                    const t = nextTier(draft.tiers, isMoney);
                    update({ tiers: [...draft.tiers, t] });
                    setTierId(t.id);
                  }}
                >
                  <Icon name="add" />
                  Stufe hinzufügen
                </button>
                <p className="small muted" style={{ margin: 0 }}>
                  Ein exakter Betrag (z. B. 4,20 €) gewinnt immer gegen einen Bereich. Die letzte Stufe am besten als „ab“ anlegen.
                </p>
              </section>
            )}

          </div>
          <div className="list" style={{ gap: 16 }}>
            <section className="card">
              <h2>4 · Optionen</h2>
              <Field label="Danach">
                <select value={draft.after} onChange={(e) => update({ after: e.target.value as Alert['after'] })}>
                  <option value="restore">Zurück in den Ruhezustand des Lichts</option>
                  <option value="hold">Letzten Zustand halten</option>
                </select>
              </Field>
              <div className="row">
                <Field label="Cooldown (Sekunden)" compact>
                  <NumberInput value={draft.cooldownMs / 1000} onChange={(v) => update({ cooldownMs: Math.max(0, v) * 1000 })} style={{ width: 120 }} />
                </Field>
                <Field label="Wenn mehrere Alerts passen" compact>
                  <select value={draft.overlap} onChange={(e) => update({ overlap: e.target.value as Alert['overlap'] })}>
                    <option value="exclusive">Spezifischster gewinnt</option>
                    <option value="additive">Immer zusätzlich ausführen</option>
                  </select>
                </Field>
              </div>
              <Field label="Auslösung" hint={`Global eingestellt: ${settings.triggerMode === 'auto' ? 'automatisch' : 'manuell'} (umschaltbar oben rechts).`}>
                <select value={draft.triggerMode ?? 'inherit'} onChange={(e) => update({ triggerMode: e.target.value as Alert['triggerMode'] })}>
                  <option value="inherit">Wie global eingestellt</option>
                  <option value="auto">Immer automatisch</option>
                  <option value="manual">Immer nach manueller Freigabe</option>
                </select>
              </Field>
              <Switch checked={draft.enabled} onChange={(v) => update({ enabled: v })} label="Alert aktiv" />
            </section>
          </div>
        </div>
        <section className="card" style={{ minWidth: 0 }}>
          <div className="row">
            <h2 className="grow">3 · Licht-Spuren{tier ? ` · ${tier.label}` : ''}</h2>
          </div>
          {draft.mode === 'tiers' && !tier && <div className="empty">Lege zuerst eine Stufe an.</div>}
          {(draft.mode === 'single' || tier) && (
            <>
              <Timeline
                key={tier?.id ?? 'single'}
                tracks={tracks}
                onChange={setTracks}
                totalMs={draft.mode === 'tiers' ? tier?.durationMs : draft.durationMs}
                onTotal={(ms) => (draft.mode === 'tiers' ? tier && setTier({ ...tier, durationMs: ms }) : update({ durationMs: ms }))}
              />
              <p className="small muted" style={{ margin: 0 }}>
                Bildlichter (Rolle „Bildlicht“) sind gesperrt, solange die Sperre in den Einstellungen aktiv ist ({settings.safety.lockSceneLights ? 'aktiv' : 'aus'}).
              </p>
            </>
          )}
        </section>
      </div>
    </>
  );
}
