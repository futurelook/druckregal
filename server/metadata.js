// Liest Druckzeit, Filament und Schichthöhe, die der Slicer in G-Code und 3MF ablegt.
import { open, readFile, stat } from 'node:fs/promises';
import { MAX_3MF, zipEntries, zipHead, zipRead } from './embedded-thumb.js';

// Erhöhen, wenn sich die Auswertung ändert: der nächste Scan liest dann alle Dateien neu aus.
export const META_VERSION = 2;

const CHUNK = 512 * 1024;
export const DENSITY = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PC: 1.2, PA: 1.14 }; // g/cm³

const number = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const sum = (text) => {
  const values = String(text).split(/[,;]/).map((v) => Number.parseFloat(v)).filter(Number.isFinite);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
};
const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

// Die Suchmuster hier müssen auch bei präparierten Dateien schnell bleiben: kein Neuansatz mitten in einer langen Zeichenfolge.
function minutesFrom(text) {
  const units = { d: 1440, h: 60, m: 1, s: 1 / 60 };
  let total = 0;
  for (const [, value, unit] of text.matchAll(/(?<!\d)(\d+(?:\.\d+)?)\s*([dhms])/g)) total += Number(value) * units[unit];
  return total ? Math.round(total) : null;
}

export function parseGcode(text) {
  const find = (re) => re.exec(text)?.[1]?.trim();
  const cura = find(/^;TIME:(\d+)/m);
  const spelled = find(/^; estimated printing time \(normal mode\) = (.+)$/m) ?? find(/total estimated time: ([^;\r\n]+)/);
  const minutes = cura ? Math.round(Number(cura) / 60) : spelled ? minutesFrom(spelled) : null;

  const types = [...new Set((find(/^; filament_type = (.+)$/m) ?? '').split(/[;,]/).map((t) => t.trim()).filter(Boolean))];
  let grams = sum(find(/^; total filament used \[g\] = (.+)$/m) ?? find(/^; filament used \[g\] = (.+)$/m)
    ?? find(/^; total filament weight \[g\] : (.+)$/m) ?? '');
  let approx = false;
  if (!grams) {
    // Cura nennt nur die Länge (in Metern): mit 1,75 mm Durchmesser und Materialdichte umrechnen.
    const mm = sum(find(/^; filament used \[mm\] = (.+)$/m) ?? '') ?? (sum(find(/^;Filament used: (.+)$/m) ?? '') ?? 0) * 1000;
    grams = mm ? (Math.PI * 0.875 ** 2 * mm * (DENSITY[types[0]] ?? DENSITY.PLA)) / 1000 : null;
    approx = grams != null;
  }
  const layer = number(find(/^;Layer height: ([\d.]+)/m) ?? find(/^; layer_height = ([\d.]+)/m) ?? find(/^; LAYER_HEIGHT: ([\d.]+)/m));
  return { minutes, grams: round1(grams), approx, layer, materials: types };
}

const attributes = (tag) => Object.fromEntries([...tag.matchAll(/(?<![\w-])([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));

export function parseSliceInfo(xml) {
  const plates = [];
  const materials = new Set();
  for (const part of xml.split('</plate>').slice(0, -1)) {
    const start = part.indexOf('<plate>');
    if (start < 0) continue;
    const body = part.slice(start);
    const values = Object.fromEntries([...body.matchAll(/<metadata [^<>]*>/g)].map(([t]) => attributes(t)).map((a) => [a.key, a.value]));
    const filaments = [...body.matchAll(/<filament [^<>]*>/g)].map(([t]) => attributes(t));
    filaments.forEach((f) => f.type && materials.add(f.type));
    const seconds = number(values.prediction);
    plates.push({
      plate: number(values.index) ?? plates.length + 1,
      minutes: seconds ? Math.round(seconds / 60) : null,
      grams: round1(number(values.weight) || null),
    });
  }
  const total = (key) => (plates.some((p) => p[key] != null) ? plates.reduce((a, p) => a + (p[key] ?? 0), 0) : null);
  return { minutes: total('minutes'), grams: round1(total('grams')), approx: false, layer: null, materials: [...materials], plates };
}

// Ersteller und Lizenz, wie sie z. B. MakerWorld in die 3MF schreibt
export function parseOrigin(xml) {
  const entities = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&', '#34': '"', '#39': "'" };
  const decode = (t) => t.replace(/&(quot|apos|lt|gt|amp|#34|#39);/g, (_, name) => entities[name]);
  const find = (name) => {
    const value = new RegExp(`<metadata\\s+name="${name}"[^<>]*>([^<]*)`, 'i').exec(xml)?.[1] ?? '';
    const text = decode(decode(value)).trim(); // steht dort oft doppelt kodiert
    return text === '[]' ? '' : text.slice(0, 200);
  };
  const result = {};
  if (find('Designer')) result.designer = find('Designer');
  if (find('License')) result.license = find('License');
  return result;
}

async function gcodeText(file) {
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    const read = async (position, length) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, position);
      return buf.toString('utf8', 0, bytesRead);
    };
    // Je nach Slicer stehen die Angaben am Anfang oder am Ende.
    if (size <= CHUNK * 2) return await read(0, size);
    return `${await read(0, CHUNK)}\n${await read(size - CHUNK, CHUNK)}`;
  } finally {
    await handle.close();
  }
}

async function from3mf(file) {
  if ((await stat(file)).size > MAX_3MF) return null;
  const buf = await readFile(file);
  const entries = zipEntries(buf);
  const text = (name) => {
    const entry = entries.find((e) => e.name === name);
    return entry ? zipRead(buf, entry).toString('utf8') : '';
  };
  const info = parseSliceInfo(text('Metadata/slice_info.config'));
  try { info.layer = number(JSON.parse(text('Metadata/project_settings.config')).layer_height); } catch { /* kein Projekt */ }
  const model = entries.find((e) => /^3D\/3dmodel\.model$/i.test(e.name));
  return { ...info, ...(model ? parseOrigin(zipHead(buf, model).toString('utf8')) : {}) };
}

// null, wenn die Datei keine Druckdaten enthält.
export async function readMetadata(file, ext) {
  try {
    const info = ext === 'gcode' ? parseGcode(await gcodeText(file)) : ext === '3mf' ? await from3mf(file) : null;
    return info && (info.minutes || info.grams || info.layer || info.designer || info.license) ? info : null;
  } catch (err) {
    console.error(`Druckdaten nicht lesbar: ${file}: ${err.message}`);
    return null;
  }
}
