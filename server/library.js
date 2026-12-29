// Dateiablage: Ordner einlesen, Dateien hinzufügen, verschieben, löschen.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, readdir, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { embeddedThumb } from './embedded-thumb.js';
import { META_VERSION, readMetadata } from './metadata.js';

export const EXTENSIONS = new Set(['stl', '3mf', 'obj', 'step', 'stp', 'gcode', 'bgcode', 'scad', 'f3d']);

// Legen Betriebssysteme ungefragt an; darf mit dem Ordner verschwinden.
const JUNK = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const extOf = (name) => path.extname(name).slice(1).toLowerCase();

// Ein einzelner Datei- oder Ordnername, der auf Windows und Linux funktioniert.
export function cleanName(name) {
  let clean = String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  while (clean.endsWith('.')) clean = clean.slice(0, -1);
  if (!clean || clean.startsWith('.')) throw new HttpError(400, 'Ungültiger Name');
  return clean;
}

export function cleanFolder(folder) {
  const parts = String(folder ?? '').split(/[/\\]/).filter((p) => p.trim()).map(cleanName);
  // Solche Ordner überspringt der Scan (Systemordner von NAS-Geräten).
  if (parts.some((p) => /^[@#]/.test(p))) throw new HttpError(400, 'Ordnernamen dürfen nicht mit @ oder # beginnen');
  return parts.join('/');
}

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

async function hashFile(file) {
  const hash = createHash('sha1');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// rename() geht nicht über Laufwerks-/Volume-Grenzen.
async function move(from, to) {
  try {
    await rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await copyFile(from, to);
    await unlink(from);
  }
}

export function createLibrary({ db, libraryDir, dataDir }) {
  const thumbDir = path.join(dataDir, 'thumbs');
  const trashDir = path.join(dataDir, 'trash');
  const abs = (rel) => path.join(libraryDir, ...rel.split('/'));
  const trashPath = (row) => path.join(trashDir, path.basename(row.trash_file ?? '-'));
  const thumbPath = (id) => path.join(thumbDir, `${id}.png`);

  // Alle Änderungen an der Ablage nacheinander, damit Scan und Upload sich nicht überholen.
  let queue = Promise.resolve();
  const locked = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  // Alle Ordner auf der Festplatte, auch leere. Wird bei jedem Scan neu aufgebaut.
  let folders = new Set();

  async function ensureFolder(folder) {
    await mkdir(abs(folder), { recursive: true });
    const parts = folder.split('/').filter(Boolean);
    parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join('/')));
  }

  async function walk(dir, rel, out, dirs) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      // versteckte Ordner und Systemordner von NAS-Geräten überspringen
      if (entry.name.startsWith('.') || entry.name.startsWith('@') || entry.name.startsWith('#')) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirs.add(childRel);
        await walk(path.join(dir, entry.name), childRel, out, dirs);
      }
      if (entry.isFile() && EXTENSIONS.has(extOf(entry.name))) out.push(childRel);
    }
    return out;
  }

  async function saveThumb(id, png) {
    await writeFile(thumbPath(id), png);
    db.prepare('UPDATE files SET thumb = 1 WHERE id = ?').run(id);
  }

  async function saveMetadata(id, rel) {
    const meta = await readMetadata(abs(rel), extOf(rel));
    db.prepare('UPDATE files SET meta = ?, meta_version = ? WHERE id = ?').run(meta && JSON.stringify(meta), META_VERSION, id);
  }

  async function index(rel) {
    const info = await stat(abs(rel));
    const mtime = Math.round(info.mtimeMs);
    let row = db.prepare('SELECT * FROM files WHERE path = ?').get(rel);
    if (row && row.size === info.size && row.mtime === mtime) {
      if (row.meta_version < META_VERSION) await saveMetadata(row.id, rel);
      if (row.missing) db.prepare('UPDATE files SET missing = 0 WHERE id = ?').run(row.id);
      return { id: row.id, change: row.missing ? 'updated' : null };
    }

    const hash = await hashFile(abs(rel));
    const name = path.posix.basename(rel);
    const folder = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
    let change = 'updated';
    let id;

    if (!row) {
      // Verschoben/umbenannt? Dann Eintrag samt Tags und Historie übernehmen.
      for (const old of db.prepare('SELECT * FROM files WHERE hash = ? AND trashed IS NULL').all(hash)) {
        if (!(await exists(abs(old.path)))) { row = old; break; }
      }
      change = row ? 'moved' : 'added';
    }

    if (row) {
      id = row.id;
      db.prepare('UPDATE files SET path=?, name=?, folder=?, ext=?, size=?, mtime=?, hash=?, missing=0 WHERE id=?')
        .run(rel, name, folder, extOf(rel), info.size, mtime, hash, id);
      if (row.hash !== hash) {
        await rm(thumbPath(id), { force: true });
        db.prepare('UPDATE files SET thumb = 0 WHERE id = ?').run(id);
      }
    } else {
      id = Number(db.prepare('INSERT INTO files (path, name, folder, ext, size, mtime, hash, added) VALUES (?,?,?,?,?,?,?,?)')
        .run(rel, name, folder, extOf(rel), info.size, mtime, hash, Date.now()).lastInsertRowid);
    }

    if (!row || row.hash !== hash) {
      const png = await embeddedThumb(abs(rel), extOf(rel));
      if (png) await saveThumb(id, png);
    }
    if (!row || row.hash !== hash || row.meta_version < META_VERSION) await saveMetadata(id, rel);
    return { id, change };
  }

  async function freeName(folder, name) {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let candidate = name;
    for (let i = 2; await exists(abs(folder ? `${folder}/${candidate}` : candidate)); i++) {
      candidate = `${stem} (${i})${ext}`;
    }
    return folder ? `${folder}/${candidate}` : candidate;
  }

  return {
    abs,
    thumbPath,
    saveThumb,
    folders: () => [...folders],

    // Nach einer Wiederherstellung passt das Bild zur Nummer evtl. nicht mehr zur Datei.
    async renewThumb(id, rel) {
      await rm(thumbPath(id), { force: true });
      db.prepare('UPDATE files SET thumb = 0 WHERE id = ?').run(id);
      const png = await embeddedThumb(abs(rel), extOf(rel)).catch(() => null);
      if (png) await saveThumb(id, png);
    },

    createFolder: (name) => locked(async () => {
      const folder = cleanFolder(name);
      if (!folder) throw new HttpError(400, 'Name fehlt');
      if (await exists(abs(folder))) throw new HttpError(409, 'Diesen Ordner gibt es schon');
      await ensureFolder(folder);
      return folder;
    }),

    // Umbenennen oder an eine andere Stelle verschieben, samt Inhalt.
    renameFolder: (from, to) => locked(async () => {
      const source = cleanFolder(from);
      const target = cleanFolder(to);
      if (!source || !target) throw new HttpError(400, 'Name fehlt');
      if (source === target) return target;
      if (!(await exists(abs(source)))) throw new HttpError(404, 'Ordner nicht gefunden');
      if (target.startsWith(`${source}/`)) throw new HttpError(400, 'Ein Ordner kann nicht in sich selbst liegen');
      const sameFolder = target.toLowerCase() === source.toLowerCase(); // nur Groß-/Kleinschreibung geändert
      if (!sameFolder && await exists(abs(target))) throw new HttpError(409, 'Diesen Ordner gibt es schon');

      const rows = db.prepare('SELECT id, path, folder FROM files WHERE substr(path, 1, ?) = ?').all(source.length + 1, `${source}/`);
      const moved = new Set(rows.map((r) => r.id));
      const byPath = db.prepare('SELECT id FROM files WHERE path = ?');
      const newPath = (p) => target + p.slice(source.length);
      if (rows.some((r) => { const hit = byPath.get(newPath(r.path)); return hit && !moved.has(hit.id); })) {
        throw new HttpError(409, 'Zu diesem Ordnernamen gibt es noch Einträge fehlender Dateien');
      }

      const parent = target.split('/').slice(0, -1).join('/');
      if (parent) await ensureFolder(parent);
      try {
        await rename(abs(source), abs(target));
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY', 'EXDEV', 'ENOTEMPTY'].includes(err.code)) throw err;
        throw new HttpError(409, 'Der Ordner lässt sich nicht verschieben. Ist noch eine Datei daraus geöffnet?');
      }
      const update = db.prepare('UPDATE files SET path = ?, folder = ? WHERE id = ?');
      db.exec('BEGIN');
      try {
        for (const r of rows) update.run(newPath(r.path), newPath(r.folder), r.id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      folders = new Set([...folders].map((f) => (f === source || f.startsWith(`${source}/`) ? newPath(f) : f)));
      await ensureFolder(target);
      return target;
    }),

    // Alles auf der Festplatte, was die App nicht kennt und deshalb nicht löschen darf.
    unknownIn: (name) => locked(async () => {
      const folder = cleanFolder(name);
      if (!folder) throw new HttpError(400, 'Name fehlt');
      if (!(await exists(abs(folder)))) throw new HttpError(404, 'Ordner nicht gefunden');
      const known = db.prepare('SELECT 1 FROM files WHERE path = ?');
      const unknown = [];
      const look = async (rel) => {
        for (const entry of await readdir(abs(rel), { withFileTypes: true })) {
          const child = `${rel}/${entry.name}`;
          if (entry.isDirectory()) await look(child);
          else if (!JUNK.has(entry.name.toLowerCase()) && !known.get(child)) unknown.push(child);
        }
      };
      await look(folder);
      return unknown;
    }),

    // Entfernt nur leere Ordner: rmdir scheitert, sobald noch eine Datei darin liegt.
    removeEmptyFolder: (name) => locked(async () => {
      const folder = cleanFolder(name);
      const clear = async (rel) => {
        for (const entry of await readdir(abs(rel), { withFileTypes: true })) {
          if (entry.isDirectory()) await clear(`${rel}/${entry.name}`);
          else if (JUNK.has(entry.name.toLowerCase())) await unlink(abs(`${rel}/${entry.name}`));
        }
        await rmdir(abs(rel));
      };
      try {
        await clear(folder);
      } catch (err) {
        if (!['ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err.code)) throw err;
        throw new HttpError(409, 'Der Ordner ist nicht leer oder wird gerade benutzt');
      } finally {
        for (const f of [...folders]) {
          if ((f === folder || f.startsWith(`${folder}/`)) && !(await exists(abs(f)))) folders.delete(f);
        }
      }
    }),

    async init() {
      await mkdir(libraryDir, { recursive: true });
      await mkdir(thumbDir, { recursive: true });
      await mkdir(trashDir, { recursive: true });
    },

    scan: () => locked(async () => {
      const dirs = new Set();
      const found = await walk(libraryDir, '', [], dirs);
      folders = dirs;
      const result = { total: found.length, added: 0, updated: 0, moved: 0, missing: 0, failed: 0 };
      for (const rel of found) {
        try {
          const { change } = await index(rel);
          if (change) result[change]++;
        } catch (err) {
          console.error(`Scan: ${rel}: ${err.message}`);
          result.failed++;
        }
      }
      const seen = new Set(found);
      for (const row of db.prepare('SELECT id, path FROM files WHERE missing = 0').all()) {
        if (!seen.has(row.path) && !(await exists(abs(row.path)))) {
          db.prepare('UPDATE files SET missing = 1 WHERE id = ?').run(row.id);
          result.missing++;
        }
      }
      return result;
    }),

    // Erst in eine Temp-Datei streamen, dann an den Platz verschieben.
    async upload(stream, folder, name) {
      const cleanedFolder = cleanFolder(folder);
      const cleanedName = cleanName(name);
      if (!EXTENSIONS.has(extOf(cleanedName))) throw new HttpError(415, `Dateityp nicht unterstützt: ${cleanedName}`);
      const tmp = path.join(dataDir, `upload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      try {
        await pipeline(stream, createWriteStream(tmp));
        return await locked(async () => {
          await ensureFolder(cleanedFolder);
          const rel = await freeName(cleanedFolder, cleanedName);
          await move(tmp, abs(rel));
          return (await index(rel)).id;
        });
      } finally {
        await rm(tmp, { force: true });
      }
    },

    relocate: (row, folder, name) => locked(async () => {
      const cleanedFolder = cleanFolder(folder);
      const cleanedName = cleanName(name);
      if (extOf(cleanedName) !== row.ext) throw new HttpError(400, 'Die Dateiendung darf nicht geändert werden');
      const target = cleanedFolder ? `${cleanedFolder}/${cleanedName}` : cleanedName;
      if (target === row.path) return;
      if (target.toLowerCase() !== row.path.toLowerCase() && await exists(abs(target))) {
        throw new HttpError(409, 'Dort liegt schon eine Datei mit diesem Namen');
      }
      await ensureFolder(cleanedFolder);
      await move(abs(row.path), abs(target));
      db.prepare('DELETE FROM files WHERE path = ? AND id <> ?').run(target, row.id);
      db.prepare('UPDATE files SET path=?, name=?, folder=? WHERE id=?').run(target, cleanedName, cleanedFolder, row.id);
    }),

    // In data/trash verschieben. Der Eintrag bleibt mit Tags und Historie erhalten, gibt aber seinen Pfad frei.
    trash: (row) => locked(async () => {
      if (!(await exists(abs(row.path)))) {
        db.prepare('UPDATE files SET missing = 1 WHERE id = ?').run(row.id);
        throw new HttpError(409, 'Die Datei fehlt auf der Festplatte');
      }
      const file = `${Date.now()}-${row.id}-${row.name}`;
      await move(abs(row.path), path.join(trashDir, file));
      // * kommt in echten Pfaden nicht vor
      db.prepare(`UPDATE files SET path = ?, missing = 1, trashed = ?, trash_path = ?, trash_file = ?, project_id = NULL WHERE id = ?`)
        .run(`*trash/${row.id}`, Date.now(), row.path, file, row.id);
    }),

    inTrash: (row) => exists(trashPath(row)),
    trashPath,

    restoreTrash: (row) => locked(async () => {
      if (!(await exists(trashPath(row)))) throw new HttpError(409, 'Die Datei liegt nicht mehr im Papierkorb');
      const ext = path.extname(row.name);
      const stem = row.name.slice(0, row.name.length - ext.length);
      const taken = db.prepare('SELECT 1 FROM files WHERE path = ?');
      let name = row.name;
      const rel = () => (row.folder ? `${row.folder}/${name}` : name);
      for (let i = 2; taken.get(rel()) || await exists(abs(rel())); i++) name = `${stem} (${i})${ext}`;
      await ensureFolder(row.folder);
      await move(trashPath(row), abs(rel()));
      db.prepare(`UPDATE files SET path = ?, name = ?, missing = 0, trashed = NULL, trash_path = NULL, trash_file = NULL WHERE id = ?`)
        .run(rel(), name, row.id);
    }),

    // Endgültig: nur für Dateien im Papierkorb und Einträge, deren Datei schon fehlt.
    purge: (row) => locked(async () => {
      if (row.trash_file) await rm(trashPath(row), { force: true });
      db.prepare('DELETE FROM files WHERE id = ?').run(row.id);
      await rm(thumbPath(row.id), { force: true });
    }),
  };
}
