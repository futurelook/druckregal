// Tägliches Backup in frei wählbare Ordner (Festplatte, NAS, Cloud-Ordner) und Wiederherstellung.
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { openDb, VERSION } from './db.js';
import { HttpError } from './library.js';

const SUBFOLDER = 'Druckregal-Backup';
const KEEP_DAYS = 14;
const NAME = /^druckregal-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})(?:-\d{2})?\.db$/;
// Reihenfolge: erst die Tabellen, auf die andere verweisen
const TABLES = ['projects', 'spools', 'printers', 'files', 'tags', 'prints', 'photos', 'spool_photos', 'queue'];

const today = () => new Date().toLocaleDateString('sv-SE');
const isDir = (dir) => stat(dir).then((s) => s.isDirectory(), () => false);
const within = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};

// Kopiert nur, was fehlt oder sich geändert hat (Zeitstempel auf USB-Sticks sind ungenau).
async function copyIfNew(from, to) {
  const source = await stat(from);
  const target = await stat(to).catch(() => null);
  if (target && target.size === source.size && Math.abs(target.mtimeMs - source.mtimeMs) < 2100) return false;
  await mkdir(path.dirname(to), { recursive: true });
  const part = `${to}.teil`;
  try {
    await copyFile(from, part);
    if ((await stat(part)).size !== source.size) throw new Error('Kopie ist unvollständig');
    await utimes(part, source.atime, source.mtime).catch(() => {}); // manche Freigaben erlauben das nicht
    await rename(part, to);
  } catch (err) {
    await rm(part, { force: true }).catch(() => {});
    throw err;
  }
  return true;
}

function explain(err) {
  if (err.status) return err.message;
  return {
    ENOSPC: 'Der Speicherplatz am Ziel reicht nicht',
    EACCES: 'Keine Schreibrechte am Ziel', EPERM: 'Keine Schreibrechte am Ziel', EROFS: 'Das Ziel ist schreibgeschützt',
    ENOENT: 'Das Ziel ist nicht erreichbar', ETIMEDOUT: 'Das Ziel ist nicht erreichbar', EIO: 'Das Ziel ist nicht erreichbar',
  }[err.code] ?? `Unerwarteter Fehler: ${err.message}`;
}

// Mögliche Ziele auf diesem Rechner. Reine Vorschläge, eingetragen wird nur, was man auswählt.
export async function suggestTargets() {
  const found = [];
  const add = (kind, label, dir) => { if (!found.some((f) => f.dir === dir)) found.push({ kind, label, dir }); };
  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const dir = process.env[key];
    if (dir && await isDir(dir)) add('cloud', key === 'OneDriveCommercial' ? 'OneDrive (Arbeit)' : 'OneDrive', dir);
  }
  // Nur die Ordner des heutigen Programms. „Google Drive“ stammt vom eingestellten Vorgänger und wird nicht mehr abgeglichen.
  for (const name of ['Meine Ablage', 'My Drive']) {
    const dir = path.join(os.homedir(), name);
    if (await isDir(dir)) add('cloud', 'Google Drive', dir);
  }
  if (process.platform !== 'win32') return found;

  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json -Compress @(Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,VolumeName,ProviderName)'],
    { timeout: 15_000, windowsHide: true });
    for (const d of JSON.parse(stdout)) {
      const dir = `${d.DeviceID}\\`;
      if (d.DriveType === 4) add('nas', `${d.DeviceID} ${d.ProviderName ?? d.VolumeName ?? ''}`.trim(), dir);
      else if (d.DriveType === 2 || d.DriveType === 3) {
        // „Google Drive für Desktop“ erscheint als eigenes Laufwerk.
        const mine = (await Promise.all(['Meine Ablage', 'My Drive'].map(async (n) => await isDir(dir + n) && dir + n))).find(Boolean);
        if (mine) add('cloud', 'Google Drive', mine);
        else if (d.DeviceID !== (process.env.SystemDrive ?? 'C:')) {
          add('disk', `${d.DeviceID} ${d.VolumeName || (d.DriveType === 2 ? 'Wechseldatenträger' : 'Festplatte')}`, dir);
        }
      }
    }
  } catch (err) { console.warn(`Laufwerke nicht lesbar: ${err.message}`); }
  add('same', 'Dieser PC (gleiche Festplatte)', os.homedir());
  return found;
}

export function createBackup({ db, dataDir, libraryDir, library }) {
  const photoDir = path.join(dataDir, 'photos');
  const rootOf = (target) => path.join(target.dir, SUBFOLDER);

  const load = () => ({
    files: false, targets: [], ...JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'backup'").get()?.value ?? '{}'),
  });
  const store = (config) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('backup', ?)").run(JSON.stringify(config));
  const updateTarget = (dir, values) => {
    const config = load();
    const target = config.targets.find((t) => t.dir === dir);
    if (!target) return; // inzwischen entfernt
    Object.assign(target, values);
    store(config);
  };
  const findTarget = (dir) => {
    const target = load().targets.find((t) => t.dir === dir);
    if (!target) throw new HttpError(404, 'Dieses Ziel ist nicht eingetragen');
    return target;
  };

  // Sicherung und Wiederherstellung laufen nie gleichzeitig.
  let busy = false;
  async function exclusive(fn) {
    if (busy) throw new HttpError(409, 'Es läuft gerade schon eine Sicherung oder Wiederherstellung');
    busy = true;
    const work = await mkdtemp(path.join(dataDir, 'backup-')).catch((err) => { busy = false; throw err; });
    try {
      return await fn(work);
    } finally {
      busy = false;
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Geprüfte Kopie der Datenbank, ohne Zugangscodes der Drucker.
  function snapshot(file) {
    db.prepare('VACUUM INTO ?').run(file);
    const copy = new DatabaseSync(file);
    try {
      copy.exec("UPDATE printers SET secret = ''; DELETE FROM settings; VACUUM;");
      if (copy.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Die Datenbank ist beschädigt');
    } finally { copy.close(); }
  }

  async function backupsIn(target) {
    const names = await readdir(rootOf(target)).catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
    return names.filter((n) => NAME.test(n)).sort().reverse();
  }

  // Von heute bleibt alles, von früheren Tagen die jeweils letzte Sicherung.
  async function prune(target) {
    const days = new Set();
    for (const name of await backupsIn(target)) {
      const date = NAME.exec(name)[1];
      const keep = date === today() || (!days.has(date) && days.size < KEEP_DAYS);
      days.add(date);
      if (!keep) await rm(path.join(rootOf(target), name), { force: true });
    }
  }

  async function writeTo(target, file, name, withFiles) {
    // Nicht anlegen, wenn das Laufwerk fehlt: sonst landet das Backup unbemerkt woanders.
    if (!(await isDir(target.dir))) throw new HttpError(409, 'Das Ziel ist nicht erreichbar');
    const root = rootOf(target);
    await mkdir(root, { recursive: true });
    for (const photo of await readdir(photoDir)) await copyIfNew(path.join(photoDir, photo), path.join(root, 'photos', photo));
    if (withFiles) {
      for (const { path: rel } of db.prepare('SELECT path FROM files WHERE missing = 0').all()) {
        await copyIfNew(library.abs(rel), path.join(root, 'dateien', ...rel.split('/'))).catch((err) => {
          // Datei wurde gerade verschoben oder gelöscht: beim nächsten Mal
          if (err.code !== 'ENOENT') throw err;
        });
      }
    }
    await copyIfNew(file, path.join(root, name));
    await prune(target);
  }

  const run = (targets) => exclusive(async (work) => {
    const file = path.join(work, 'copy.db');
    snapshot(file);
    const name = `druckregal-${new Date().toLocaleString('sv-SE').replace(' ', '_').replaceAll(':', '-')}.db`;
    const { files } = load();
    for (const target of targets) {
      try {
        await writeTo(target, file, name, files);
        updateTarget(target.dir, { last: Date.now(), error: null });
      } catch (err) {
        console.error(`Backup nach ${target.dir}: ${err.message}`);
        updateTarget(target.dir, { error: explain(err) });
      }
    }
  });

  return {
    async status() {
      const { files, targets } = load();
      return {
        files, busy, keepDays: KEEP_DAYS,
        targets: await Promise.all(targets.map(async (t) => ({
          ...t, folder: rootOf(t), backups: await backupsIn(t).catch(() => []),
        }))),
      };
    },

    async addTarget(value) {
      const text = String(value ?? '').trim();
      if (!text || !path.isAbsolute(text)) throw new HttpError(400, 'Bitte den vollständigen Pfad angeben, z. B. D:\\ oder \\\\NAS\\Freigabe');
      const dir = path.resolve(text);
      if (!(await isDir(dir))) throw new HttpError(400, 'Diesen Ordner gibt es nicht oder er ist nicht erreichbar');
      const root = path.join(dir, SUBFOLDER);
      if (within(libraryDir, root) || within(dataDir, root)) throw new HttpError(400, 'Das Ziel darf nicht im Datei- oder Datenordner von Druckregal liegen');
      const config = load();
      if (config.targets.some((t) => t.dir.toLowerCase() === dir.toLowerCase())) throw new HttpError(409, 'Dieses Ziel ist schon eingetragen');
      config.targets.push({ dir, last: null, error: null });
      store(config);
    },

    // Vorhandene Sicherungen bleiben am Ziel liegen.
    removeTarget(dir) {
      findTarget(dir);
      const config = load();
      store({ ...config, targets: config.targets.filter((t) => t.dir !== dir) });
    },

    setFiles: (on) => store({ ...load(), files: on === true }),

    async now() {
      const { targets } = load();
      if (!targets.length) throw new HttpError(400, 'Noch kein Ziel eingetragen');
      await run(targets);
    },

    // Regelmäßig aufrufen: sichert, was heute noch fehlt, und wiederholt Fehlgeschlagenes.
    async daily() {
      const due = load().targets.filter((t) => !t.last || new Date(t.last).toLocaleDateString('sv-SE') !== today());
      if (due.length && !busy) await run(due);
    },

    restore: ({ dir, name }) => exclusive(async (work) => {
      const root = rootOf(findTarget(dir));
      if (!NAME.test(name ?? '')) throw new HttpError(400, 'Unbekannte Sicherung');
      const file = path.join(work, 'restore.db');
      try { await copyFile(path.join(root, name), file); } catch { throw new HttpError(404, 'Die Sicherung ist nicht erreichbar'); }

      let source;
      try {
        source = new DatabaseSync(file);
        if (source.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('beschädigt');
        source.prepare('SELECT COUNT(*) FROM files').get();
      } catch {
        source?.close();
        throw new HttpError(422, 'Die Sicherung ist beschädigt');
      }
      const { user_version: version } = source.prepare('PRAGMA user_version').get();
      source.close();
      if (version > VERSION) throw new HttpError(409, 'Die Sicherung stammt aus einer neueren Version von Druckregal');
      openDb(file).close(); // ältere Sicherung auf den heutigen Aufbau bringen

      // Fotos zuerst: Fehlt danach etwas, ist die laufende Datenbank noch unverändert.
      for (const photo of await readdir(path.join(root, 'photos')).catch(() => [])) {
        await copyIfNew(path.join(root, 'photos', photo), path.join(photoDir, photo));
      }
      const safety = path.join(dataDir, 'druckregal.db.vor-wiederherstellung');
      await rm(safety, { force: true });
      db.prepare('VACUUM INTO ?').run(safety);

      const thumbs = new Map(db.prepare('SELECT id, hash FROM files WHERE thumb = 1').all().map((f) => [f.id, f.hash]));
      const trashed = new Map(db.prepare('SELECT hash, trash_file FROM files WHERE trashed IS NOT NULL').all().map((f) => [f.hash, f]));
      const secrets = db.prepare("SELECT type, host, serial, secret FROM printers WHERE secret <> ''").all();
      db.prepare('ATTACH ? AS sicherung').run(file);
      db.exec('PRAGMA foreign_keys = OFF');
      try {
        db.exec('BEGIN');
        try {
          for (const table of [...TABLES].reverse()) db.exec(`DELETE FROM main.${table}`);
          for (const table of TABLES) {
            const columns = db.prepare(`PRAGMA main.table_info(${table})`).all().map((c) => c.name).join(', ');
            db.exec(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM sicherung.${table}`);
          }
          // Zugangscodes sind nicht im Backup; bekannte Drucker behalten ihren.
          const setSecret = db.prepare('UPDATE printers SET secret = ? WHERE type = ? AND host = ? AND serial = ?');
          for (const p of secrets) setSecret.run(p.secret, p.type, p.host, p.serial);
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      } finally {
        db.exec('PRAGMA foreign_keys = ON; DETACH sicherung');
      }

      // Fehlende Druckdateien aus Backup oder Papierkorb zurückholen. Vorhandene bleiben unberührt.
      let files = 0;
      for (const f of db.prepare('SELECT id, path, hash FROM files WHERE trashed IS NULL').all()) {
        if (thumbs.get(f.id) !== f.hash) await library.renewThumb(f.id, f.path);
        const to = path.resolve(library.abs(f.path));
        if (!within(libraryDir, to) || await stat(to).catch(() => null)) continue;
        const saved = path.join(root, 'dateien', ...f.path.split('/'));
        const from = trashed.has(f.hash) ? library.trashPath(trashed.get(f.hash)) : saved;
        if (await stat(from).catch(() => null)) {
          await copyIfNew(from, to);
          await library.renewThumb(f.id, f.path);
          files++;
        }
      }
      await library.scan();
      const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      return { files, prints: count('prints'), spools: count('spools') };
    }),
  };
}
