// Liest Vorschaubilder, die Slicer bereits in 3MF- und G-Code-Dateien ablegen.
import { open, readFile, stat } from 'node:fs/promises';
import { constants, inflateRawSync } from 'node:zlib';

export const MAX_3MF = 300 * 1024 * 1024;

export function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return [];
  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(pos + 28);
    entries.push({
      name: buf.toString('utf8', pos + 46, pos + 46 + nameLen),
      method: buf.readUInt16LE(pos + 10),
      size: buf.readUInt32LE(pos + 20),
      offset: buf.readUInt32LE(pos + 42),
    });
    pos += 46 + nameLen + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
  }
  return entries;
}

export function zipRead(buf, e) {
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  const data = buf.subarray(start, start + e.size);
  if (e.method === 0) return data;
  return inflateRawSync(data, { maxOutputLength: 10 * 1024 * 1024 });
}

// Nur den Anfang entpacken: Modelldateien können sehr groß sein, die Angaben stehen vorn.
export function zipHead(buf, e) {
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  const data = buf.subarray(start, start + Math.min(e.size, 64 * 1024));
  if (e.method === 0) return data;
  return inflateRawSync(data, { finishFlush: constants.Z_SYNC_FLUSH });
}

async function from3mf(file) {
  if ((await stat(file)).size > MAX_3MF) return null;
  const buf = await readFile(file);
  const entries = zipEntries(buf);
  const wanted = [/^Metadata\/plate_1\.png$/i, /^Metadata\/thumbnail\.png$/i, /thumbnail.*\.png$/i];
  for (const re of wanted) {
    const hit = entries.find((e) => re.test(e.name));
    if (hit) return zipRead(buf, hit);
  }
  return null;
}

async function fromGcode(file) {
  const handle = await open(file);
  try {
    const head = Buffer.alloc(2 * 1024 * 1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const text = head.toString('utf8', 0, bytesRead);
    let best = null;
    for (const part of text.split('; thumbnail begin ').slice(1)) {
      const size = /^(\d+)x(\d+) \d+\r?\n/.exec(part);
      const end = part.indexOf('; thumbnail end');
      if (!size || end < 0) continue;
      const area = Number(size[1]) * Number(size[2]);
      if (!best || area > best.area) best = { area, data: part.slice(size[0].length, end) };
    }
    return best ? Buffer.from(best.data.replace(/[;\s]/g, ''), 'base64') : null;
  } finally {
    await handle.close();
  }
}

// Nummern der fertig geslicten Druckplatten in einer 3MF (leer = nicht gesliced).
export async function slicedPlates(file) {
  if ((await stat(file)).size > MAX_3MF) return [];
  return zipEntries(await readFile(file))
    .map((e) => /^Metadata\/plate_(\d+)\.gcode$/i.exec(e.name)?.[1])
    .filter(Boolean).map(Number).sort((a, b) => a - b);
}

export async function embeddedThumb(file, ext) {
  try {
    if (ext === '3mf') return await from3mf(file);
    if (ext === 'gcode') return await fromGcode(file);
  } catch {
    // defekte Datei: dann eben ohne Vorschaubild
  }
  return null;
}
