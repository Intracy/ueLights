import type { Rgb } from './types';

// ---------------------------------------------------------------------------
// DMX-Kanalbelegung: aus Farbe und Helligkeit werden Kanalwerte (0–255).
// Die Belegung ist ein Text wie „Dimmer, Rot, Grün, Blau, Amber, Weiß“, ein Eintrag je Kanal.
// ---------------------------------------------------------------------------

export type DmxRole = 'dimmer' | 'red' | 'green' | 'blue' | 'amber' | 'white' | 'hue' | 'saturation';

/** Ein Kanal: Funktion (grob oder fein bei 16 Bit) oder fester Wert */
export type DmxChannel = { role: DmxRole; fine?: boolean } | { fixed: number };

const ROLE_WORDS: Record<string, DmxRole> = {
  dimmer: 'dimmer', helligkeit: 'dimmer', 'intensität': 'dimmer', intensitaet: 'dimmer', intensity: 'dimmer',
  rot: 'red', red: 'red', r: 'red',
  'grün': 'green', gruen: 'green', green: 'green', g: 'green',
  blau: 'blue', blue: 'blue', b: 'blue',
  amber: 'amber', bernstein: 'amber', a: 'amber',
  'weiß': 'white', weiss: 'white', white: 'white', w: 'white',
  farbton: 'hue', hue: 'hue', h: 'hue',
  'sättigung': 'saturation', saettigung: 'saturation', saturation: 'saturation', sat: 'saturation', s: 'saturation',
};

export const DMX_PRESETS: Array<{ id: string; label: string; channels: string }> = [
  { id: 'rgbaw', label: 'Rot, Grün, Blau, Amber, Weiß', channels: 'Rot, Grün, Blau, Amber, Weiß' },
  { id: 'd-rgbaw', label: 'Dimmer + Rot, Grün, Blau, Amber, Weiß', channels: 'Dimmer, Rot, Grün, Blau, Amber, Weiß' },
  { id: 'hsi', label: 'Farbton, Sättigung, Helligkeit (HSI)', channels: 'Farbton, Sättigung, Dimmer' },
  { id: 'rgb', label: 'Rot, Grün, Blau', channels: 'Rot, Grün, Blau' },
  { id: 'd-rgb', label: 'Dimmer + Rot, Grün, Blau', channels: 'Dimmer, Rot, Grün, Blau' },
  { id: 'rgbw', label: 'Rot, Grün, Blau, Weiß', channels: 'Rot, Grün, Blau, Weiß' },
  { id: 'd-rgbw', label: 'Dimmer + Rot, Grün, Blau, Weiß', channels: 'Dimmer, Rot, Grün, Blau, Weiß' },
  { id: 'dim', label: 'Nur Dimmer (ein Kanal)', channels: 'Dimmer' },
];

export const DEFAULT_DMX_CHANNELS = DMX_PRESETS[0].channels;

/** Kanalbelegung lesen. Unbekannte Einträge ergeben einen verständlichen Fehler. */
export function parseDmxChannels(text: string | undefined): { channels: DmxChannel[]; error?: string } {
  const parts = (text?.trim() ? text : DEFAULT_DMX_CHANNELS).split(/[,;\n]+/).map((p) => p.trim()).filter(Boolean);
  const channels: DmxChannel[] = [];
  for (const part of parts) {
    if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (n > 255) return { channels: [], error: `Fester Wert ${part} ist zu groß (erlaubt: 0 bis 255)` };
      channels.push({ fixed: n });
      continue;
    }
    const m = part.toLowerCase().match(/^(\S+?)(?:\s+(fein|fine))?$/);
    const role = m ? ROLE_WORDS[m[1]] : undefined;
    if (!role) return { channels: [], error: `„${part}“ kenne ich nicht` };
    channels.push(m![2] ? { role, fine: true } : { role });
  }
  if (!channels.length) return { channels, error: 'Mindestens ein Kanal ist nötig' };
  if (channels.length > 64) return { channels: [], error: 'Höchstens 64 Kanäle je Licht' };
  if (!channels.some((c) => 'role' in c)) return { channels: [], error: 'Mindestens ein Kanal muss Helligkeit oder Farbe steuern' };
  return { channels };
}

/** Farbe auf die vorhandenen LED-Farben verteilen: gemeinsamer Anteil auf Weiß, Gelb-/Orangeanteil auf Amber. */
function mixColor(c: Rgb, hasWhite: boolean, hasAmber: boolean) {
  let { r, g, b } = c;
  let white = 0;
  let amber = 0;
  if (hasWhite) {
    white = Math.min(r, g, b);
    r -= white; g -= white; b -= white;
  }
  if (hasAmber) {
    // Amber entspricht grob Rot mit 60 % Grün
    amber = Math.min(r, g / 0.6);
    r -= amber; g -= amber * 0.6;
  }
  return { r, g, b, white, amber };
}

/** Kanalwerte für eine Farbe (0–255) bei einer Helligkeit von 0–100 %. */
export function dmxValues(channels: DmxChannel[], color: Rgb, brightness: number): number[] {
  const level = Math.min(1, Math.max(0, brightness / 100));
  const roles = new Set(channels.flatMap((c) => ('role' in c ? [c.role] : [])));
  const hasDimmer = roles.has('dimmer');
  const onlyDimmer = [...roles].every((r) => r === 'dimmer');
  const max = Math.max(color.r, color.g, color.b) / 255;

  const m = mixColor(color, roles.has('white'), roles.has('amber'));
  const k = hasDimmer ? (level > 0 ? 1 : 0) : level;
  const d = Math.max(color.r, color.g, color.b);
  const delta = d - Math.min(color.r, color.g, color.b);
  let hue = 0;
  if (delta > 0) {
    if (d === color.r) hue = ((color.g - color.b) / delta + 6) % 6;
    else if (d === color.g) hue = (color.b - color.r) / delta + 2;
    else hue = (color.r - color.g) / delta + 4;
  }
  const hsi = roles.has('hue') || roles.has('saturation');
  const out: Record<DmxRole, number> = {
    // Ohne Farbkanäle steckt die Helligkeit der Farbe allein im Dimmer
    dimmer: 255 * level * (onlyDimmer || hsi ? max : 1),
    red: m.r * k, green: m.g * k, blue: m.b * k, amber: m.amber * k, white: m.white * k,
    hue: (hue / 6) * 255,
    saturation: d > 0 ? (delta / d) * 255 : 0,
  };
  const withFine = new Set(channels.flatMap((c) => ('role' in c && c.fine ? [c.role] : [])));
  return channels.map((c) => {
    if ('fixed' in c) return c.fixed;
    const v = Math.min(255, Math.max(0, out[c.role]));
    if (!withFine.has(c.role)) return Math.round(v);
    const v16 = Math.round((v / 255) * 65535);
    return c.fine ? v16 & 255 : v16 >> 8;
  });
}
