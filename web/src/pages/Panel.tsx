import { useMemo, useState } from 'react';
import { EFFECT_KIND_LABELS, alertMatches, newId, panelOffers, type Alert, type Effect, type EffectKind, type PanelItem, type PanelOffer, type Settings } from '@uelights/shared';
import { api } from '../api';
import { useData } from '../data';
import { Dialog, EffectPreview, Field, Icon, NumberInput, Switch, TopBar, confirmDelete } from '../ui';
import { RewardPicker, blankAlert } from './AlertBuilder';

/** Vorschau-Effekt für eine Panel-Kachel */
function lookEffect(item: Pick<PanelItem, 'look' | 'colors' | 'name'>): Effect {
  return {
    id: 'preview',
    name: item.name,
    kind: item.look,
    colors: item.colors.length ? item.colors : ['#b794ff'],
    brightness: 100,
    brightnessMin: 10,
    durationMs: 4000,
    speed: item.look === 'strobe' ? 2 : 1,
    fadeInMs: 0,
    fadeOutMs: 0,
  };
}

function blankItem(): PanelItem {
  return { id: '', name: '', description: '', look: 'rainbow', colors: ['#b794ff', '#3de0e8'], bits: 100, enabled: true };
}

/** Passt ein Alert zu einem Panel-Effekt? (Bits-Kauf als Probe-Event) */
function alertsFor(item: PanelItem, alerts: Alert[]): Alert[] {
  const ev = { id: 'probe', source: 'test' as const, type: 'panel' as const, rawType: 'panel', isTest: false, ts: '', panelItem: item.name, reward: item.name };
  return alerts.filter((a) => a.trigger === 'panel' && alertMatches(a, ev));
}

export function PanelPage() {
  const { settings, saveSettings, alerts, effects, live, run, save } = useData();
  const panel = settings.twitchPanel;
  const status = live.connections.find((c) => c.id === 'twitchPanel');
  const [edit, setEdit] = useState<PanelItem | null>(null);
  const [title, setTitle] = useState<string | null>(null);

  const strip = (): Settings => {
    const { meta: _m, ...rest } = settings;
    return rest;
  };
  const savePanel = (patch: Partial<Settings['twitchPanel']>, msg?: string) =>
    run(() => saveSettings({ ...strip(), twitchPanel: { ...panel, ...patch } }), msg);

  const saveItem = async (item: PanelItem) => {
    const it: PanelItem = { ...item, id: item.id || newId('pi'), name: item.name.trim(), description: item.description.trim(), reward: item.reward?.trim() || undefined };
    const old = panel.items.find((x) => x.id === it.id);
    const items = old ? panel.items.map((x) => (x.id === it.id ? it : x)) : [...panel.items, it];
    await savePanel({ items }, old ? 'Effekt gespeichert' : 'Effekt angelegt');
    // Umbenannt: Alerts mitziehen
    if (old && old.name !== it.name) {
      for (const a of alerts.filter((x) => x.trigger === 'panel' && x.conditions.reward?.trim().toLowerCase() === old.name.trim().toLowerCase())) {
        await save('alerts', { ...a, conditions: { ...a.conditions, reward: it.name } });
      }
    }
    setEdit(null);
  };

  const createAlert = async (item: PanelItem) => {
    const a: Alert = { ...blankAlert(), name: `Panel: ${item.name}`, trigger: 'panel', conditions: { amount: { mode: 'any' }, reward: item.name, allowTest: true } };
    const saved = await run(() => save('alerts', a));
    if (saved) location.hash = `#/alerts/${saved.id}`;
  };

  const test = (item: PanelItem) =>
    run(
      () => api.post('/api/test-event', { type: 'panel', panelItem: item.name, reward: item.name, panelPayment: 'bits', amount: item.bits, user: 'testzuschauer' }),
      `„${item.name}“ getestet`,
    );

  const ready = panel.enabled && status && status.state !== 'disabled';
  const offerAlerts = alerts.filter((a) => a.panel && (a.trigger === 'cheer' || a.trigger === 'channelPoints'));
  const offerById = new Map(panelOffers([], alerts).map((x) => [x.id, x]));

  return (
    <>
      <TopBar title="Twitch-Panel">
        <button className="btn" disabled={!ready} onClick={() => run(() => api.post('/api/panel/sync'), 'An Twitch gesendet')}>
          <Icon name="cloud_upload" />
          <span className="hide-compact">An Twitch senden</span>
        </button>
      </TopBar>
      <div className="page">
        <section className="card">
          <div className="row">
            <span className="avatar">
              <Icon name="storefront" />
            </span>
            <div className="grow" style={{ display: 'flex', flexDirection: 'column' }}>
              <h2>Effekte unter deinem Stream</h2>
              <span className="small muted">
                Zuschauer wählen im Panel einen Effekt und bezahlen mit Bits oder Kanalpunkten. ueLights holt die Käufe ab und spielt den passenden Alert.
              </span>
            </div>
            {status && status.state !== 'disabled' ? (
              <span className={`chip ${status.state === 'ok' ? 'ok' : status.state === 'error' ? 'err' : 'wait'}`} title={status.detail}>
                <span className="dot" />
                {status.state === 'ok' ? 'verbunden' : status.state === 'error' ? 'Fehler' : 'verbindet …'}
              </span>
            ) : (
              <a className="btn tonal" href="#/settings">
                <Icon name="settings" />
                Einrichten
              </a>
            )}
          </div>
          {status?.detail && status.state !== 'disabled' && (
            <span className="small mono" style={{ color: status.state === 'error' ? 'var(--error)' : 'var(--on-surface-variant)' }}>
              {status.detail}
              {settings.meta.panelLastSync ? ` · zuletzt gesendet ${new Date(settings.meta.panelLastSync).toLocaleTimeString('de-DE')}` : ''}
            </span>
          )}
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <Field label="Überschrift im Panel" compact>
              <input value={title ?? panel.title} maxLength={60} onChange={(e) => setTitle(e.target.value)} onBlur={() => title !== null && title !== panel.title && savePanel({ title }).then(() => setTitle(null))} />
            </Field>
            <Switch checked={panel.testMode} onChange={(v) => savePanel({ testMode: v }, v ? 'Testmodus an: Bits werden nicht echt abgebucht' : 'Testmodus aus: echte Bits')} label="Testmodus (keine echten Bits)" />
          </div>
        </section>

        <h2 style={{ margin: '8px 0 0' }}>Eigene Panel-Effekte</h2>
        {panel.items.length === 0 ? (
          <div className="empty">
            <Icon name="storefront" style={{ fontSize: 40 }} />
            Noch keine Effekte im Panel. Lege den ersten an, z. B. „Regenbogen für 100 Bits“.
            <button className="btn" onClick={() => setEdit(blankItem())}>
              <Icon name="add" />
              Effekt anlegen
            </button>
          </div>
        ) : (
          <div className="list">
            {panel.items.map((item, idx) => {
              const matched = alertsFor(item, alerts);
              return (
                <div key={item.id} className={`list-item ${item.enabled ? '' : 'off'}`}>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <button className="icon-btn" style={{ height: 24 }} aria-label="Nach oben" disabled={idx === 0} onClick={() => savePanel({ items: move(panel.items, idx, -1) })}>
                      <Icon name="keyboard_arrow_up" />
                    </button>
                    <button className="icon-btn" style={{ height: 24 }} aria-label="Nach unten" disabled={idx === panel.items.length - 1} onClick={() => savePanel({ items: move(panel.items, idx, 1) })}>
                      <Icon name="keyboard_arrow_down" />
                    </button>
                  </div>
                  <div style={{ width: 140 }}>
                    <EffectPreview effect={lookEffect(item)} leds={14} maxFlashHz={2} />
                  </div>
                  <div className="grow" style={{ display: 'flex', flexDirection: 'column', gap: 6, flexBasis: 240 }}>
                    <span style={{ fontSize: 16, fontWeight: 500 }}>{item.name}</span>
                    {item.description && <span className="small muted">{item.description}</span>}
                    <span className="row" style={{ gap: 6 }}>
                      {item.bits ? (
                        <span className="tag" style={{ color: 'var(--primary)' }}>
                          <Icon name="diamond" style={{ fontSize: 14 }} />
                          {item.bits.toLocaleString('de-DE')} Bits
                        </span>
                      ) : null}
                      {item.reward && (
                        <span className="tag" style={{ color: 'var(--secondary)' }}>
                          <Icon name="palette" style={{ fontSize: 14 }} />„{item.reward}“
                        </span>
                      )}
                      {!item.bits && !item.reward && <span className="tag" style={{ color: 'var(--error)' }}>kein Preis – nicht im Panel</span>}
                      {matched.length === 0 ? (
                        <span className="tag" style={{ color: 'var(--error)' }}>kein Alert</span>
                      ) : (
                        matched.map((a) => (
                          <a key={a.id} className="tag" href={`#/alerts/${a.id}`} style={{ color: 'var(--on-success-container)', textDecoration: 'none' }}>
                            <Icon name="notifications_active" style={{ fontSize: 14 }} />
                            {a.name}
                          </a>
                        ))
                      )}
                    </span>
                  </div>
                  {matched.length === 0 ? (
                    <button className="chip selected" onClick={() => createAlert(item)}>
                      <Icon name="add" />
                      Alert anlegen
                    </button>
                  ) : (
                    <button className="chip" onClick={() => test(item)}>
                      <Icon name="play_arrow" />
                      Testen
                    </button>
                  )}
                  <label className="switch">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={item.enabled}
                      onChange={(e) => savePanel({ items: panel.items.map((x) => (x.id === item.id ? { ...x, enabled: e.target.checked } : x)) })}
                    />
                    <span className="sr-only">Im Panel anzeigen</span>
                  </label>
                  <button className="icon-btn" aria-label="Bearbeiten" title="Bearbeiten" onClick={() => setEdit(structuredClone(item))}>
                    <Icon name="edit" />
                  </button>
                  <button
                    className="icon-btn"
                    aria-label="Löschen"
                    title="Löschen"
                    onClick={() => confirmDelete(item.name) && savePanel({ items: panel.items.filter((x) => x.id !== item.id) }, 'Effekt entfernt')}
                  >
                    <Icon name="delete" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <section className="card">
          <div className="row">
            <h2 className="grow">Aus deinen Alerts</h2>
            <a className="btn text" href="#/alerts">
              <Icon name="notifications_active" />
              Alerts
            </a>
          </div>
          <span className="small muted">
            Bits- und Kanalpunkte-Alerts mit Haken „Im Twitch-Panel anbieten“ (im Alert unter „Twitch-Panel“). Ein Bits-Kauf löst genau diesen Alert aus.
          </span>
          {offerAlerts.length === 0 ? (
            <span className="small muted">Noch kein Alert angeboten.</span>
          ) : (
            <div className="list">
              {offerAlerts.map((a) => {
                const it = offerById.get(a.id);
                const o = a.panel!;
                const name = o.name || a.name;
                return (
                  <div key={a.id} className={`list-item ${it ? '' : 'off'}`}>
                    <div style={{ width: 140 }}>
                      <EffectPreview effect={lookEffect({ look: o.look, colors: o.colors, name })} leds={14} maxFlashHz={2} />
                    </div>
                    <div className="grow" style={{ display: 'flex', flexDirection: 'column', gap: 6, flexBasis: 240 }}>
                      <span style={{ fontSize: 16, fontWeight: 500 }}>{name}</span>
                      {o.description && <span className="small muted">{o.description}</span>}
                      <span className="row" style={{ gap: 6 }}>
                        {a.trigger === 'cheer' ? (
                          <span className="tag" style={{ color: 'var(--primary)' }}>
                            <Icon name="diamond" style={{ fontSize: 14 }} />
                            {(o.bits ?? 0).toLocaleString('de-DE')} Bits
                          </span>
                        ) : a.conditions.reward ? (
                          <span className="tag" style={{ color: 'var(--secondary)' }}>
                            <Icon name="palette" style={{ fontSize: 14 }} />„{a.conditions.reward}“
                          </span>
                        ) : (
                          <span className="tag" style={{ color: 'var(--error)' }}>keine Belohnung gewählt</span>
                        )}
                        <a className="tag" href={`#/alerts/${a.id}`} style={{ color: 'var(--on-success-container)', textDecoration: 'none' }}>
                          <Icon name="notifications_active" style={{ fontSize: 14 }} />
                          {a.name}
                        </a>
                        {!a.enabled && <span className="tag">Alert aus</span>}
                      </span>
                    </div>
                    {a.trigger === 'cheer' && it && (
                      <button
                        className="chip"
                        onClick={() =>
                          run(
                            () => api.post('/api/test-event', { type: 'panel', panelItem: name, reward: name, panelPayment: 'bits', panelAlertId: a.id, amount: o.bits, user: 'testzuschauer' }),
                            `„${name}“ getestet`,
                          )
                        }
                      >
                        <Icon name="play_arrow" />
                        Testen
                      </button>
                    )}
                    <label className="switch">
                      <input type="checkbox" role="switch" checked={o.enabled} onChange={(e) => run(() => save('alerts', { ...a, panel: { ...o, enabled: e.target.checked } }))} />
                      <span className="sr-only">Im Panel anzeigen</span>
                    </label>
                    <a className="icon-btn" aria-label="Im Alert bearbeiten" title="Im Alert bearbeiten" href={`#/alerts/${a.id}`}>
                      <Icon name="edit" />
                    </a>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <p className="small muted" style={{ margin: 0 }}>
          Kanalpunkte lassen sich bei Twitch nur im Chat-Menü einlösen. Das Panel zeigt verknüpfte Belohnungen mit Kosten und erklärt den Weg; ausgelöst wird über die Twitch- oder StreamElements-Anbindung.
          Bits-Käufe, die ueLights erst nach mehr als 10 Minuten sieht (z. B. weil es aus war), werden nur protokolliert.
        </p>
      </div>
      {panel.items.length > 0 && (
        <button className="fab" onClick={() => setEdit(blankItem())}>
          <Icon name="add" />
          Neuer Effekt
        </button>
      )}
      {edit && <ItemDialog item={edit} effects={effects} taken={panel.items.filter((x) => x.id !== edit.id).map((x) => x.name.toLowerCase())} onClose={() => setEdit(null)} onSave={saveItem} />}
    </>
  );
}

function move<T>(list: T[], i: number, dir: -1 | 1): T[] {
  const next = list.slice();
  [next[i], next[i + dir]] = [next[i + dir], next[i]];
  return next;
}

const LOOKS = Object.keys(EFFECT_KIND_LABELS) as EffectKind[];

function ItemDialog({ item, effects, taken, onClose, onSave }: { item: PanelItem; effects: Effect[]; taken: string[]; onClose: () => void; onSave: (i: PanelItem) => Promise<void> }) {
  const [d, setD] = useState<PanelItem>(item);
  const up = (p: Partial<PanelItem>) => setD((x) => ({ ...x, ...p }));
  const preview = useMemo(() => lookEffect(d), [d]);
  const nameTaken = taken.includes(d.name.trim().toLowerCase());
  const problem = !d.name.trim() ? 'Name fehlt' : nameTaken ? 'Name schon vergeben' : !d.bits && !d.reward ? 'Bits-Preis oder Kanalpunkte-Belohnung festlegen' : d.reward === '' ? 'Kanalpunkte-Belohnung wählen oder ausschalten' : '';

  return (
    <Dialog
      title={item.id ? 'Panel-Effekt bearbeiten' : 'Neuer Panel-Effekt'}
      onClose={onClose}
      actions={
        <>
          {problem && <span className="small grow" style={{ color: 'var(--error)', alignSelf: 'center' }}>{problem}</span>}
          <button className="btn text" onClick={onClose}>
            Abbrechen
          </button>
          <button className="btn" disabled={!!problem} onClick={() => onSave(d)}>
            <Icon name="save" />
            Speichern
          </button>
        </>
      }
    >
      <EffectPreview effect={preview} leds={24} maxFlashHz={2} />
      <Field label="Name im Panel" hint="Kurz und eindeutig, max. 40 Zeichen. Der Alert erkennt den Effekt am Namen.">
        <input value={d.name} maxLength={40} onChange={(e) => up({ name: e.target.value })} placeholder="Regenbogen" />
      </Field>
      <Field label="Beschreibung (optional)" hint={`${d.description.length}/80`}>
        <input value={d.description} maxLength={80} onChange={(e) => up({ description: e.target.value })} placeholder="Alle LEDs laufen 10 Sekunden im Regenbogen." />
      </Field>
      <LookEditor look={d.look} colors={d.colors} effects={effects} onChange={(p) => up({ ...p, ...(p.name && !d.name ? { name: p.name } : {}), name: p.name && !d.name ? p.name : d.name })} />

      <span className="label">Bezahlen</span>
      <Switch checked={!!d.bits} onChange={(v) => up({ bits: v ? item.bits || 100 : undefined })} label="Mit Bits im Panel kaufbar" />
      {!!d.bits && (
        <Field label="Preis in Bits" hint="1 bis 10 000 Bits. Twitch zieht die Bits direkt im Panel ab.">
          <NumberInput value={d.bits} min={1} max={10000} onChange={(v) => up({ bits: Math.round(v) })} />
        </Field>
      )}
      <Switch checked={d.reward !== undefined} onChange={(v) => up({ reward: v ? item.reward ?? '' : undefined })} label="Auch mit Kanalpunkten (verknüpfte Belohnung)" />
      {d.reward !== undefined && <RewardPicker required value={d.reward || undefined} onChange={(reward) => up({ reward: reward ?? '' })} />}
    </Dialog>
  );
}

/** Aussehen der Panel-Kachel: Animation + bis zu 3 Farben, optional aus einem eigenen Effekt */
export function LookEditor({
  look,
  colors,
  effects,
  onChange,
}: {
  look: EffectKind;
  colors: string[];
  effects: Effect[];
  onChange: (p: { look?: EffectKind; colors?: string[]; name?: string }) => void;
}) {
  return (
    <div className="row" style={{ alignItems: 'flex-end' }}>
      <Field label="Aussehen der Kachel" compact>
        <select value={look} onChange={(e) => onChange({ look: e.target.value as EffectKind })}>
          {LOOKS.map((k) => (
            <option key={k} value={k}>
              {EFFECT_KIND_LABELS[k]}
            </option>
          ))}
        </select>
      </Field>
      {colors.map((col, i) => (
        <Field key={i} label={`Farbe ${i + 1}`} compact>
          <input
            type="color"
            value={col}
            onChange={(e) => {
              const c = colors.slice();
              c[i] = e.target.value;
              onChange({ colors: c });
            }}
          />
        </Field>
      ))}
      {colors.length < 3 && (
        <button className="icon-btn" aria-label="Farbe hinzufügen" title="Farbe hinzufügen" onClick={() => onChange({ colors: [...colors, '#3de0e8'] })}>
          <Icon name="add" />
        </button>
      )}
      {colors.length > 1 && (
        <button className="icon-btn" aria-label="Letzte Farbe entfernen" title="Letzte Farbe entfernen" onClick={() => onChange({ colors: colors.slice(0, -1) })}>
          <Icon name="remove" />
        </button>
      )}
      {effects.length > 0 && (
        <Field label="Aus eigenem Effekt übernehmen" compact>
          <select
            value=""
            onChange={(e) => {
              const fx = effects.find((x) => x.id === e.target.value);
              if (fx) onChange({ look: fx.kind, colors: fx.colors.slice(0, 3), name: fx.name });
            }}
          >
            <option value="">wählen …</option>
            {effects.map((fx) => (
              <option key={fx.id} value={fx.id}>
                {fx.name}
              </option>
            ))}
          </select>
        </Field>
      )}
    </div>
  );
}

/** Haken im Alert-Builder: Alert im Twitch-Panel zum Kauf anbieten */
export function PanelOfferCard({ alert, onChange }: { alert: Alert; onChange: (panel: PanelOffer) => void }) {
  const { settings, effects } = useData();
  const isBits = alert.trigger === 'cheer';
  const firstTracks = alert.mode === 'tiers' ? alert.tiers[0]?.tracks ?? [] : alert.tracks;
  const fx = firstTracks.map((t) => (t.effect.type === 'own' ? effects.find((e) => e.id === (t.effect as { effectId: string }).effectId) : undefined)).find(Boolean);
  const a = alert.conditions.amount;
  const defaultBits = a.mode === 'exact' ? a.value : a.mode === 'min' || a.mode === 'range' ? a.min : 100;
  const offer: PanelOffer = alert.panel ?? {
    enabled: false,
    name: '',
    description: '',
    look: fx?.kind ?? 'rainbow',
    colors: fx?.colors.slice(0, 3) ?? ['#b794ff', '#3de0e8'],
    bits: isBits ? Math.min(10000, Math.max(1, Math.round(defaultBits))) : undefined,
  };
  const up = (p: Partial<PanelOffer>) => onChange({ ...offer, ...p });
  const name = offer.name || alert.name;
  const taken = settings.twitchPanel.items.some((x) => x.name.trim().toLowerCase() === name.trim().toLowerCase());
  const panelReady = settings.twitchPanel.enabled;

  return (
    <section className="card">
      <div className="row">
        <h2 className="grow">Twitch-Panel</h2>
        <a className="small" href="#/panel">
          Panel ansehen
        </a>
      </div>
      <Switch
        checked={offer.enabled}
        onChange={(v) => up({ enabled: v, ...(v && isBits && !offer.bits ? { bits: 100 } : {}) })}
        label={isBits ? 'Im Twitch-Panel zum Kauf mit Bits anbieten' : 'Im Twitch-Panel bei den Kanalpunkten anzeigen'}
      />
      {offer.enabled && (
        <>
          {!panelReady && (
            <span className="small" style={{ color: 'var(--warn, #ffd37a)' }}>
              Das Twitch-Panel ist noch nicht verbunden – <a href="#/settings">Einstellungen → Twitch-Panel</a>. Das Angebot erscheint, sobald die Verbindung steht.
            </span>
          )}
          <EffectPreview effect={lookEffect({ look: offer.look, colors: offer.colors, name })} leds={24} maxFlashHz={2} />
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <Field label="Name im Panel" hint={taken ? 'Gleicher Name wie ein eigener Panel-Effekt – bitte ändern.' : undefined} compact>
              <input value={offer.name} maxLength={40} placeholder={alert.name} onChange={(e) => up({ name: e.target.value })} />
            </Field>
            {isBits && (
              <Field label="Preis in Bits" compact>
                <NumberInput value={offer.bits ?? 100} min={1} max={10000} onChange={(v) => up({ bits: Math.min(10000, Math.max(1, Math.round(v))) })} style={{ width: 120 }} />
              </Field>
            )}
          </div>
          <Field label="Beschreibung (optional)" hint={`${offer.description.length}/80`}>
            <input value={offer.description} maxLength={80} onChange={(e) => up({ description: e.target.value })} placeholder="Was passiert mit den Lichtern?" />
          </Field>
          <LookEditor look={offer.look} colors={offer.colors} effects={effects} onChange={({ name: _n, ...p }) => up(p)} />
          <span className="small muted">
            {isBits
              ? alert.mode === 'tiers'
                ? 'Ein Kauf im Panel löst diesen Alert aus; der Preis entscheidet, welche Stufe läuft. Normale Cheers wirken weiter wie eingestellt.'
                : 'Ein Kauf im Panel löst genau diesen Alert aus – unabhängig von der Betragsbedingung oben. Normale Cheers wirken weiter wie eingestellt.'
              : alert.conditions.reward
                ? `Das Panel zeigt die Belohnung „${alert.conditions.reward}“ mit ihren Kosten. Eingelöst wird im Kanalpunkte-Menü unter dem Chat.`
                : 'Wähle oben eine Belohnung – ohne Belohnung kann das Panel nicht sagen, was einzulösen ist.'}
          </span>
        </>
      )}
    </section>
  );
}
