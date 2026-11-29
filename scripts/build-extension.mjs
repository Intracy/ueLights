// Packt das Twitch-Panel als Zip zum Hochladen (dev.twitch.tv → Erweiterung → Dateien → „Version-Assets hochladen“).
// Die Dateien liegen im Zip direkt oben (ohne Ordner), so wie Twitch es verlangt. Ohne Abhängigkeiten.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'extension');
const outDir = path.join(root, 'release');
const out = path.join(outDir, 'ueLights-Twitch-Panel.zip');
const FILES = ['panel.html', 'config.html', 'panel.css', 'config.css', 'panel.js', 'config.js'];

// Twitch-Regeln grob prüfen: keine Inline-Skripte, keine fremden Skriptquellen außer dem Helper
for (const f of FILES.filter((x) => x.endsWith('.html'))) {
  const html = fs.readFileSync(path.join(src, f), 'utf8');
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (m[2].trim()) throw new Error(`${f}: Inline-Skript gefunden – Twitch erlaubt nur Skriptdateien`);
    const s = /src="([^"]+)"/.exec(m[1])?.[1] ?? '';
    if (/^https?:/.test(s) && s !== 'https://extension-files.twitch.tv/helper/v1/twitch-ext.min.js') throw new Error(`${f}: fremde Skriptquelle ${s}`);
  }
  if (/\son[a-z]+="/i.test(html)) throw new Error(`${f}: Inline-Event-Handler (onclick=…) gefunden`);
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const now = new Date();
const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

const locals = [];
const centrals = [];
let offset = 0;
for (const f of FILES) {
  const data = fs.readFileSync(path.join(src, f));
  const comp = zlib.deflateRawSync(data, { level: 9 });
  const name = Buffer.from(f, 'utf8');
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8-Namen
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  locals.push(local, name, comp);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(dosTime, 12);
  central.writeUInt16LE(dosDate, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(comp.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(offset, 42);
  centrals.push(central, name);
  offset += local.length + name.length + comp.length;
}
const centralSize = centrals.reduce((n, b) => n + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(FILES.length, 8);
end.writeUInt16LE(FILES.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(out, Buffer.concat([...locals, ...centrals, end]));
console.log(`Twitch-Panel gepackt: ${path.relative(root, out)} (${FILES.length} Dateien)`);
console.log('Pfade in der Twitch-Konsole: Panel-Pfad „panel.html“, Konfigurationspfad „config.html“');
