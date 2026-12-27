import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createBackup, suggestTargets } from './backup.js';
import { openDb } from './db.js';
import { slicedPlates } from './embedded-thumb.js';
import { cleanFolder, createLibrary, HttpError } from './library.js';
import { amsSlots, createDrivers, printerFields } from './printers.js';
import { createProjects } from './projects.js';
import { createQueue, plateMeta } from './queue.js';
import { createSpools } from './spools.js';
import { createUpdates } from './updates.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publicDir = path.join(root, 'public');
const vendorDir = path.join(root, 'node_modules', 'three');
const qrModule = path.join(root, 'node_modules', 'qrcode-generator', 'dist', 'qrcode.mjs');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
};
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const RESULTS = new Set(['offen', 'ok', 'teilweise', 'fehler']);

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body ?? {}));
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Zu groß');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    return JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8') || '{}');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Ungültiges JSON');
  }
}

async function sendFile(res, file, headers = {}) {
  let info;
  try { info = await stat(file); } catch { throw new HttpError(404, 'Nicht gefunden'); }
  if (!info.isFile()) throw new HttpError(404, 'Nicht gefunden');
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': info.size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  await pipeline(createReadStream(file), res);
}

function inside(base, rel) {
  const file = path.resolve(base, rel);
  if (file !== base && !file.startsWith(base + path.sep)) throw new HttpError(404, 'Nicht gefunden');
  return file;
}

function checkPassword(req, password) {
  const [scheme, value] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Basic' || !value) return false;
  const given = Buffer.from(value, 'base64').toString('utf8');
  const digest = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(given.slice(given.indexOf(':') + 1)), digest(password));
}

function printFields(body, old = {}) {
  const v = { ...old, ...body };
  const text = (x) => String(x ?? '').slice(0, 5000);
  const num = (x) => (x === '' || x == null || !Number.isFinite(Number(x)) || Number(x) < 0 ? null : Number(x));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date ?? '')) throw new HttpError(400, 'Datum fehlt');
  if (!RESULTS.has(v.result ?? 'ok')) throw new HttpError(400, 'Unbekanntes Ergebnis');
  const minutes = num(v.minutes);
  return [v.date, text(v.printer), text(v.material), text(v.color), num(v.grams),
    minutes == null ? null : Math.round(minutes), v.result ?? 'ok', text(v.settings), text(v.notes),
    v.spool_id ? Number(v.spool_id) : null];
}

// Drucke samt Datei, Spule und Filamentkosten
const PRINTS = `SELECT p.*, f.name AS file_name, f.trashed AS file_trashed, s.name AS spool_name, ROUND(p.grams * s.price / s.weight, 2) AS cost
  FROM prints p JOIN files f ON f.id = p.file_id LEFT JOIN spools s ON s.id = p.spool_id`;
// Alle Drucke der Datei f oder ihres Projekts
const PRINT_OF_FILE = `(p.file_id = f.id OR p.file_id IN (SELECT g.id FROM files g WHERE g.project_id = f.project_id))`;

export async function createApp({ libraryDir, dataDir, password = '', maxUploadMb = 1024, drivers = createDrivers(), update = {} }) {
  libraryDir = path.resolve(libraryDir);
  dataDir = path.resolve(dataDir);
  const photoDir = path.join(dataDir, 'photos');
  await mkdir(photoDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'druckregal.db'));
  const library = createLibrary({ db, libraryDir, dataDir });
  await library.init();
  const projects = createProjects(db);
  const spools = createSpools(db);
  const queue = createQueue(db, spools);
  const backup = createBackup({ db, dataDir, libraryDir, library });
  const updates = createUpdates({ db, dataDir, root, ...update });

  let writing = 0; // laufende Schreibzugriffe, etwa Uploads
  async function idle() {
    for (let i = 0; i < 120; i++) {
      if (writing <= 1 && !(await backup.status()).busy) return; // 1 = die Installation selbst
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new HttpError(409, 'Es läuft noch ein Upload oder eine Sicherung. Bitte versuch es danach noch einmal');
  }

  const tagsOf = (id) => db.prepare('SELECT tag FROM tags WHERE file_id = ? ORDER BY tag').all(id).map((r) => r.tag);
  const getFile = (id) => {
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Datei nicht gefunden');
    return row;
  };
  const getPrint = (id) => {
    const row = db.prepare('SELECT * FROM prints WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Druck nicht gefunden');
    return row;
  };
  const getPrinter = (id) => {
    const row = db.prepare('SELECT * FROM printers WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Drucker nicht gefunden');
    return row;
  };
  // Zugangscodes verlassen den Server nie wieder.
  const publicPrinter = ({ secret, ...rest }) => ({ ...rest, hasSecret: secret !== '' });
  const platesOf = async (row) => {
    if (row.ext !== '3mf' || row.missing) return [];
    try { return await slicedPlates(library.abs(row.path)); } catch { return []; }
  };
  const sending = new Set();

  const photosOf = (printId) => db.prepare('SELECT id FROM photos WHERE print_id = ? ORDER BY id').all(printId).map((p) => p.id);
  const detail = (id) => {
    const file = getFile(id);
    return {
      ...file,
      meta: JSON.parse(file.meta ?? 'null'),
      tags: tagsOf(file.id),
      origin: originOf(file),
      project: projects.of(file),
      suggestions: projects.suggestions(file),
      prints: db.prepare(`${PRINTS} WHERE p.file_id = ? OR f.project_id = ? ORDER BY p.date DESC, p.id DESC`)
        .all(file.id, file.project_id).map((p) => ({ ...p, photos: photosOf(p.id) })),
    };
  };
  const checkedPrint = (body, old) => {
    const fields = printFields(body, old);
    if (fields.at(-1)) spools.get(fields.at(-1));
    return fields;
  };

  async function savePhoto(req, name) {
    const ext = PHOTO_TYPES[req.headers['content-type']];
    if (!ext) throw new HttpError(415, 'Nur JPG, PNG oder WebP');
    const data = await readBody(req, 25 * 1024 * 1024);
    const file = `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    await writeFile(path.join(photoDir, file), data);
    return file;
  }

  async function removePhotos(rows) {
    for (const r of rows) await rm(path.join(photoDir, r.file), { force: true });
  }

  function bookPrint(row, { plate, spool, printer, result }) {
    const meta = JSON.parse(row.meta ?? 'null') ?? {};
    const { minutes, grams } = plateMeta(meta, plate);
    db.prepare(`INSERT INTO prints (file_id, date, printer, material, color, grams, minutes, result, settings, spool_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, new Date().toLocaleDateString('sv-SE'), printer, spool?.material || (meta.materials ?? []).join(', '),
        spool?.color ?? '', grams ?? null, minutes ?? null, result,
        meta.layer ? `${String(meta.layer).replace('.', ',')} mm` : '', spool?.id ?? null);
  }

  async function purgeFile(row) {
    const photos = db.prepare('SELECT ph.file FROM photos ph JOIN prints p ON p.id = ph.print_id WHERE p.file_id = ?').all(row.id);
    const bookUsage = spools.keepUsage(row.id);
    await library.purge(row);
    bookUsage();
    projects.tidy();
    await removePhotos(photos);
  }

  async function removeFile(row) {
    if (row.trashed) throw new HttpError(409, 'Die Datei liegt schon im Papierkorb');
    if (row.missing) return purgeFile(row); // nur noch ein Eintrag ohne Datei
    await library.trash(row);
    db.prepare('DELETE FROM queue WHERE file_id = ?').run(row.id);
    projects.tidy();
  }

  const getTrashed = (id) => {
    const row = getFile(id);
    if (!row.trashed) throw new HttpError(404, 'Diese Datei liegt nicht im Papierkorb');
    return row;
  };
  const trashList = () => db.prepare('SELECT * FROM files WHERE trashed IS NOT NULL ORDER BY trashed DESC').all();

  // Eigene Angabe, sonst die eines Projektmitglieds, sonst das, was in der 3MF steht.
  function originOf(file) {
    const members = file.project_id
      ? [file, ...db.prepare('SELECT * FROM files WHERE project_id = ? AND id <> ?').all(file.project_id, file.id)] : [file];
    const metas = members.map((m) => JSON.parse(m.meta ?? 'null') ?? {});
    const first = (key, metaKey) => members.map((m) => m[key]).find(Boolean) ?? metas.map((m) => m[metaKey]).find(Boolean) ?? '';
    return { url: first('url'), creator: first('creator', 'designer'), license: first('license', 'license') };
  }

  function cleanUrl(value) {
    const text = String(value ?? '').trim();
    if (!text) return '';
    try {
      const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`);
      if (['http:', 'https:'].includes(url.protocol) && url.href.length <= 2000) return url.href;
    } catch { /* unten */ }
    throw new HttpError(400, 'Der Link ist ungültig. Er sollte mit https:// beginnen');
  }

  async function moveFile(row, folder, name) {
    if (row.missing) throw new HttpError(409, 'Die Datei fehlt auf der Festplatte');
    await library.relocate(row, folder, name);
  }

  const cleanTags = (tags) => (Array.isArray(tags) ? tags : [])
    .map((t) => String(t).trim().toLowerCase().slice(0, 50)).filter(Boolean);
  const addTags = (id, tags) => {
    const insert = db.prepare('INSERT OR IGNORE INTO tags (file_id, tag) VALUES (?, ?)');
    for (const tag of tags) insert.run(id, tag);
  };

  const filesIn = (folder) => db.prepare('SELECT * FROM files WHERE missing = 0 AND substr(path, 1, ?) = ?')
    .all(folder.length + 1, `${folder}/`);

  const routes = [
    ['GET', /^\/api\/files$/, async (req, res, m, url) => {
      const q = url.searchParams;
      const where = [];
      const args = [];
      for (const word of (q.get('q') ?? '').trim().split(/\s+/).filter(Boolean)) {
        const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
        where.push(`(f.path LIKE ? ESCAPE '\\' OR f.notes LIKE ? ESCAPE '\\' OR f.creator LIKE ? ESCAPE '\\'
          OR json_extract(f.meta, '$.designer') LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM tags t WHERE t.file_id = f.id AND t.tag LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM projects j WHERE j.id = f.project_id AND j.name LIKE ? ESCAPE '\\'))`);
        args.push(like, like, like, like, like, like);
      }
      if (q.get('folder')) {
        const folder = q.get('folder');
        where.push('(f.folder = ? OR substr(f.folder, 1, ?) = ?)');
        args.push(folder, folder.length + 1, `${folder}/`);
      }
      if (q.get('tag')) {
        where.push('EXISTS (SELECT 1 FROM tags t WHERE t.file_id = f.id AND t.tag = ?)');
        args.push(q.get('tag'));
      }
      if (q.get('type')) { where.push('f.ext = ?'); args.push(q.get('type')); }
      if (q.get('status') === 'printed') where.push(`EXISTS (SELECT 1 FROM prints p WHERE ${PRINT_OF_FILE})`);
      if (q.get('status') === 'unprinted') where.push(`NOT EXISTS (SELECT 1 FROM prints p WHERE ${PRINT_OF_FILE})`);
      where.push('f.trashed IS NULL');
      where.push(q.get('status') === 'missing' ? 'f.missing = 1' : 'f.missing = 0');
      const order = { name: 'f.name COLLATE NOCASE', size: 'f.size DESC' }[q.get('sort')] ?? 'f.mtime DESC';
      const rows = db.prepare(`
        SELECT f.id, f.name, f.folder, f.ext, f.size, f.mtime, f.missing, f.thumb, f.meta, f.project_id,
          (SELECT name FROM projects j WHERE j.id = f.project_id) AS project_name,
          (SELECT json_group_array(g.ext) FROM files g WHERE g.project_id = f.project_id) AS project_exts,
          (SELECT COUNT(*) FROM prints p WHERE ${PRINT_OF_FILE}) AS prints,
          (SELECT json_group_array(tag) FROM tags t WHERE t.file_id = f.id) AS tags
        FROM files f WHERE ${where.join(' AND ')} ORDER BY ${order}`).all(...args);
      send(res, 200, rows.map((r) => ({
        ...r, tags: JSON.parse(r.tags), meta: JSON.parse(r.meta ?? 'null'), project_exts: JSON.parse(r.project_exts),
      })));
    }],

    ['GET', /^\/api\/meta$/, (req, res) => {
      const column = (name) => db.prepare(
        `SELECT DISTINCT ${name} AS v FROM prints WHERE ${name} <> '' ORDER BY v`).all().map((r) => r.v);
      send(res, 200, {
        folders: [...new Set([...library.folders(),
          ...db.prepare("SELECT DISTINCT folder FROM files WHERE folder <> '' AND missing = 0").all().map((r) => r.folder),
        ])].sort((a, b) => a.localeCompare(b, 'de')),
        tags: db.prepare('SELECT tag, COUNT(*) AS count FROM tags WHERE file_id IN (SELECT id FROM files WHERE trashed IS NULL) GROUP BY tag ORDER BY tag').all(),
        types: db.prepare('SELECT DISTINCT ext FROM files WHERE trashed IS NULL ORDER BY ext').all().map((r) => r.ext),
        trash: db.prepare('SELECT COUNT(*) AS n FROM files WHERE trashed IS NOT NULL').get().n,
        licenses: db.prepare("SELECT DISTINCT license AS v FROM files WHERE license <> '' ORDER BY v").all().map((r) => r.v),
        printers: [...new Set([...db.prepare('SELECT name FROM printers').all().map((r) => r.name), ...column('printer')])],
        materials: [...new Set([...spools.list().map((s) => s.material).filter(Boolean), ...column('material')])],
      });
    }],

    ['POST', /^\/api\/scan$/, async (req, res) => send(res, 200, await library.scan())],

    ['POST', /^\/api\/folders$/, async (req, res) => {
      send(res, 201, { folder: await library.createFolder((await readJson(req)).name) });
    }],

    ['PATCH', /^\/api\/folders$/, async (req, res) => {
      const { folder, name } = await readJson(req);
      send(res, 200, { folder: await library.renameFolder(folder, name) });
    }],

    ['GET', /^\/api\/trash$/, async (req, res) => {
      const count = db.prepare('SELECT COUNT(*) AS n FROM prints WHERE file_id = ?');
      send(res, 200, await Promise.all(trashList().map(async (row) => ({
        id: row.id, name: row.name, ext: row.ext, size: row.size, mtime: row.mtime, thumb: row.thumb, trashed: row.trashed,
        from: row.trash_path, prints: count.get(row.id).n, available: await library.inTrash(row),
      }))));
    }],
    ['POST', /^\/api\/trash\/(\d+)\/restore$/, async (req, res, [id]) => {
      await library.restoreTrash(getTrashed(id));
      send(res, 200, detail(id));
    }],
    ['DELETE', /^\/api\/trash\/(\d+)$/, async (req, res, [id]) => {
      await purgeFile(getTrashed(id));
      send(res, 200);
    }],
    ['DELETE', /^\/api\/trash$/, async (req, res) => {
      const rows = trashList();
      for (const row of rows) await purgeFile(row);
      send(res, 200, { removed: rows.length });
    }],

    // Der Inhalt kommt in den Papierkorb. Unbekannte Dateien verhindern das Löschen.
    ['DELETE', /^\/api\/folders$/, async (req, res, m, url) => {
      const folder = cleanFolder(url.searchParams.get('folder'));
      const unknown = await library.unknownIn(folder);
      if (unknown.length) {
        throw new HttpError(409, `Im Ordner liegen Dateien, die Druckregal nicht verwaltet: ${unknown.slice(0, 3).join(', ')}${unknown.length > 3 ? ' …' : ''}`);
      }
      const rows = filesIn(folder);
      for (const row of rows) await removeFile(row);
      await library.removeEmptyFolder(folder);
      send(res, 200, { removed: rows.length });
    }],

    // Eine Aktion für viele Dateien. Fehler bei einer Datei halten die übrigen nicht auf.
    ['POST', /^\/api\/files\/bulk$/, async (req, res) => {
      const body = await readJson(req);
      const tags = cleanTags(body.tags);
      const actions = {
        move: (row) => moveFile(row, body.folder, row.name),
        tag: (row) => addTags(row.id, tags),
        untag: (row) => tags.forEach((t) => db.prepare('DELETE FROM tags WHERE file_id = ? AND tag = ?').run(row.id, t)),
        queue: (row) => queue.add(row),
        delete: removeFile,
      };
      const action = Object.hasOwn(actions, body.action) && actions[body.action];
      if (!action || !Array.isArray(body.ids) || !body.ids.length) throw new HttpError(400, 'Ungültige Aktion');
      if (['tag', 'untag'].includes(body.action) && !tags.length) throw new HttpError(400, 'Tag fehlt');
      if (body.action === 'move' && typeof body.folder !== 'string') throw new HttpError(400, 'Ordner fehlt');
      const result = { done: 0, errors: [] };
      for (const id of new Set(body.ids)) {
        let name = `#${id}`;
        try {
          const row = getFile(id);
          name = row.name;
          await action(row);
          result.done++;
        } catch (err) {
          if (!err.status) console.error(err);
          result.errors.push(`${name}: ${err.status ? err.message : 'Interner Fehler'}`);
        }
      }
      send(res, 200, result);
    }],

    ['GET', /^\/api\/update$/, async (req, res) => send(res, 200, updates.status())],
    ['PATCH', /^\/api\/update$/, async (req, res) => {
      updates.setEnabled((await readJson(req)).enabled);
      send(res, 200, updates.status());
    }],
    ['POST', /^\/api\/update\/check$/, async (req, res) => send(res, 200, await updates.check())],
    ['POST', /^\/api\/update\/install$/, async (req, res) => {
      await updates.install({ idle, restart: (plan) => {
        res.once('close', () => update.restart(plan));
        res.setHeader('connection', 'close');
        send(res, 200, { version: plan.version });
      } });
    }],

    ['GET', /^\/api\/backup$/, async (req, res) => send(res, 200, await backup.status())],
    ['GET', /^\/api\/backup\/suggestions$/, async (req, res) => send(res, 200, await suggestTargets())],
    ['PATCH', /^\/api\/backup$/, async (req, res) => {
      backup.setFiles((await readJson(req)).files);
      send(res, 200, await backup.status());
    }],
    ['POST', /^\/api\/backup\/targets$/, async (req, res) => {
      await backup.addTarget((await readJson(req)).dir);
      send(res, 201, await backup.status());
    }],
    ['DELETE', /^\/api\/backup\/targets$/, async (req, res, m, url) => {
      backup.removeTarget(url.searchParams.get('dir'));
      send(res, 200, await backup.status());
    }],
    ['POST', /^\/api\/backup\/run$/, async (req, res) => {
      await backup.now();
      send(res, 200, await backup.status());
    }],
    ['POST', /^\/api\/backup\/restore$/, async (req, res) => send(res, 200, await backup.restore(await readJson(req)))],

    ['GET', /^\/api\/queue$/, (req, res) => send(res, 200, queue.list())],
    ['PATCH', /^\/api\/queue\/(\d+)$/, async (req, res, [id]) => {
      const body = await readJson(req);
      if (body.move) queue.move(id, body.move);
      else queue.update(id, body);
      send(res, 200);
    }],
    ['DELETE', /^\/api\/queue\/(\d+)$/, (req, res, [id]) => {
      queue.remove(id);
      send(res, 200);
    }],
    // Selbst gedruckt: ein Exemplar in die Historie eintragen
    ['POST', /^\/api\/queue\/(\d+)\/done$/, (req, res, [id]) => {
      const item = queue.get(id);
      bookPrint(getFile(item.file_id), {
        plate: item.plate, spool: item.spool_id ? spools.get(item.spool_id) : null, printer: '', result: 'ok',
      });
      queue.take(item.id);
      send(res, 201);
    }],

    ['PUT', /^\/api\/upload$/, async (req, res, m, url) => {
      if (Number(req.headers['content-length']) > maxUploadMb * 1024 * 1024) throw new HttpError(413, 'Datei zu groß');
      const id = await library.upload(req, url.searchParams.get('folder'), url.searchParams.get('name') ?? '');
      send(res, 201, detail(id));
    }],

    ['GET', /^\/api\/files\/(\d+)$/, (req, res, [id]) => send(res, 200, detail(id))],

    ['PATCH', /^\/api\/files\/(\d+)$/, async (req, res, [id]) => {
      const row = getFile(id);
      const body = await readJson(req);
      if (body.origin) {
        // Die Herkunft gilt fürs Modell, also für das ganze Projekt.
        const text = (v) => String(v ?? '').trim().slice(0, 200);
        db.prepare('UPDATE files SET url = ?, creator = ?, license = ? WHERE id = ? OR project_id = ?')
          .run(cleanUrl(body.origin.url), text(body.origin.creator), text(body.origin.license), row.id, row.project_id);
      }
      if (body.name !== undefined || body.folder !== undefined) {
        await moveFile(row, body.folder ?? row.folder, body.name ?? row.name);
      }
      if (body.notes !== undefined) {
        db.prepare('UPDATE files SET notes = ? WHERE id = ?').run(String(body.notes).slice(0, 20000), row.id);
      }
      if (Array.isArray(body.tags)) {
        db.prepare('DELETE FROM tags WHERE file_id = ?').run(row.id);
        addTags(row.id, cleanTags(body.tags));
      }
      send(res, 200, detail(row.id));
    }],

    ['DELETE', /^\/api\/files\/(\d+)$/, async (req, res, [id]) => {
      await removeFile(getFile(id));
      send(res, 200);
    }],

    ['GET', /^\/api\/files\/(\d+)\/raw$/, async (req, res, [id]) => {
      const row = getFile(id);
      await sendFile(res, library.abs(row.path), {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      });
    }],

    ['GET', /^\/api\/files\/(\d+)\/thumb$/, (req, res, [id]) => sendFile(res, library.thumbPath(Number(id)))],

    ['PUT', /^\/api\/files\/(\d+)\/thumb$/, async (req, res, [id]) => {
      const row = getFile(id);
      const png = await readBody(req, 5 * 1024 * 1024);
      if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) throw new HttpError(415, 'PNG erwartet');
      await library.saveThumb(row.id, png);
      send(res, 200);
    }],

    ['GET', /^\/api\/prints$/, (req, res) => {
      send(res, 200, db.prepare(`${PRINTS} ORDER BY p.date DESC, p.id DESC`).all().map((p) => ({ ...p, photos: photosOf(p.id) })));
    }],

    ['POST', /^\/api\/files\/(\d+)\/prints$/, async (req, res, [id]) => {
      const row = getFile(id);
      const fields = checkedPrint(await readJson(req));
      const { lastInsertRowid } = db.prepare(`INSERT INTO prints
        (file_id, date, printer, material, color, grams, minutes, result, settings, notes, spool_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, ...fields);
      send(res, 201, getPrint(lastInsertRowid));
    }],

    ['PATCH', /^\/api\/prints\/(\d+)$/, async (req, res, [id]) => {
      const old = getPrint(id);
      const fields = checkedPrint(await readJson(req), old);
      db.prepare(`UPDATE prints SET date=?, printer=?, material=?, color=?, grams=?, minutes=?, result=?,
        settings=?, notes=?, spool_id=? WHERE id=?`).run(...fields, old.id);
      send(res, 200, getPrint(old.id));
    }],

    ['DELETE', /^\/api\/prints\/(\d+)$/, async (req, res, [id]) => {
      const print = getPrint(id);
      const photos = db.prepare('SELECT file FROM photos WHERE print_id = ?').all(print.id);
      db.prepare('DELETE FROM prints WHERE id = ?').run(print.id);
      await removePhotos(photos);
      send(res, 200);
    }],

    ['PUT', /^\/api\/prints\/(\d+)\/photos$/, async (req, res, [id]) => {
      const print = getPrint(id);
      const file = await savePhoto(req, print.id);
      db.prepare('INSERT INTO photos (print_id, file) VALUES (?, ?)').run(print.id, file);
      send(res, 201);
    }],

    ['POST', /^\/api\/files\/(\d+)\/project$/, async (req, res, [id]) => {
      const row = getFile(id);
      const other = getFile((await readJson(req)).file);
      if (row.id === other.id) throw new HttpError(400, 'Bitte eine andere Datei wählen');
      projects.join(row, other);
      send(res, 200, detail(row.id));
    }],

    ['DELETE', /^\/api\/files\/(\d+)\/project$/, (req, res, [id]) => {
      projects.leave(getFile(id));
      send(res, 200, detail(id));
    }],

    ['PATCH', /^\/api\/projects\/(\d+)$/, async (req, res, [id]) => {
      const name = String((await readJson(req)).name ?? '').trim().slice(0, 200);
      if (!name) throw new HttpError(400, 'Name fehlt');
      const { changes } = db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, Number(id));
      if (!changes) throw new HttpError(404, 'Projekt nicht gefunden');
      send(res, 200);
    }],

    ['GET', /^\/api\/spools$/, (req, res) => send(res, 200, spools.list())],
    ['POST', /^\/api\/spools$/, async (req, res) => send(res, 201, spools.create(await readJson(req)))],
    ['GET', /^\/api\/spools\/(\d+)$/, (req, res, [id]) => {
      const spool = spools.get(id);
      const history = db.prepare(`${PRINTS} WHERE p.spool_id = ? ORDER BY p.date DESC, p.id DESC`).all(spool.id)
        .map((p) => ({ ...p, photos: photosOf(p.id) }));
      send(res, 200, { ...spool, history });
    }],
    ['PATCH', /^\/api\/spools\/(\d+)$/, async (req, res, [id]) => send(res, 200, spools.update(id, await readJson(req)))],
    ['PUT', /^\/api\/spools\/(\d+)\/photos$/, async (req, res, [id]) => {
      spools.get(id);
      const file = await savePhoto(req, `spule-${id}`);
      let photo;
      try { photo = spools.addPhoto(id, file); } catch (err) {
        await removePhotos([{ file }]);
        throw err;
      }
      send(res, 201, { id: photo });
    }],

    ['DELETE', /^\/api\/spools\/(\d+)$/, async (req, res, [id]) => {
      await removePhotos(spools.remove(id));
      send(res, 200);
    }],

    ['GET', /^\/api\/printers$/, (req, res) => {
      send(res, 200, db.prepare('SELECT * FROM printers ORDER BY name').all().map(publicPrinter));
    }],

    ['POST', /^\/api\/printers$/, async (req, res) => {
      const p = printerFields(await readJson(req));
      const { lastInsertRowid } = db.prepare('INSERT INTO printers (name, type, host, serial, secret) VALUES (?,?,?,?,?)')
        .run(p.name, p.type, p.host, p.serial, p.secret);
      send(res, 201, publicPrinter(getPrinter(lastInsertRowid)));
    }],

    ['PATCH', /^\/api\/printers\/(\d+)$/, async (req, res, [id]) => {
      const old = getPrinter(id);
      const p = printerFields(await readJson(req), old);
      db.prepare('UPDATE printers SET name=?, host=?, serial=?, secret=? WHERE id=?').run(p.name, p.host, p.serial, p.secret, old.id);
      send(res, 200, publicPrinter(getPrinter(old.id)));
    }],

    ['DELETE', /^\/api\/printers\/(\d+)$/, (req, res, [id]) => {
      const printer = getPrinter(id);
      drivers[printer.type].close?.(printer.id);
      db.prepare('DELETE FROM printers WHERE id = ?').run(printer.id);
      send(res, 200);
    }],

    ['GET', /^\/api\/printers\/(\d+)\/status$/, async (req, res, [id]) => {
      const printer = getPrinter(id);
      try {
        send(res, 200, await drivers[printer.type].status(printer));
      } catch (err) {
        if (!err.status) throw err;
        send(res, 200, { state: 'offline', message: err.message });
      }
    }],

    ['GET', /^\/api\/files\/(\d+)\/plates$/, async (req, res, [id]) => send(res, 200, await platesOf(getFile(id)))],

    ['POST', /^\/api\/files\/(\d+)\/send$/, async (req, res, [id]) => {
      const row = getFile(id);
      const body = await readJson(req);
      const printer = getPrinter(body.printer);
      const start = body.start === true;
      const plate = Number(body.plate ?? 1);
      const ams = amsSlots(body.ams);
      const spool = body.spool ? spools.get(body.spool) : null;
      const queued = body.queue ? queue.get(body.queue) : null;
      if (queued && (queued.file_id !== row.id || queued.plate !== plate)) {
        throw new HttpError(409, 'Der Eintrag in der Warteschlange gehört zu einer anderen Platte');
      }
      if (row.missing) throw new HttpError(409, 'Die Datei fehlt auf der Festplatte');
      if (printer.type === 'bambu') {
        if (!(await platesOf(row)).includes(plate)) throw new HttpError(400, 'Bambu-Drucker brauchen eine geslicte 3MF-Datei');
      } else if (row.ext !== 'gcode') throw new HttpError(400, 'Dieser Drucker braucht eine G-Code-Datei');

      if (sending.has(printer.id)) throw new HttpError(409, 'An diesen Drucker wird gerade schon gesendet');
      sending.add(printer.id);
      try {
        const driver = drivers[printer.type];
        // Nie in einen laufenden Druck hineinfunken (auch nicht dessen Datei überschreiben).
        const { state, message } = await driver.status(printer);
        if (state !== 'idle') throw new HttpError(409, message ?? 'Der Drucker ist gerade nicht frei');
        await driver.send(printer, { file: library.abs(row.path), name: row.name, start, plate, ams });
      } finally {
        sending.delete(printer.id);
      }
      if (start) {
        bookPrint(row, { plate, spool, printer: printer.name, result: 'offen' });
        if (queued) queue.take(queued.id);
      }
      send(res, 200, detail(row.id));
    }],

    ...[['photos', 'photos'], ['spool-photos', 'spool_photos']].flatMap(([url, table]) => {
      const pattern = new RegExp(`^/api/${url}/(\\d+)$`);
      const find = (id) => {
        const row = db.prepare(`SELECT file FROM ${table} WHERE id = ?`).get(Number(id));
        if (!row) throw new HttpError(404, 'Foto nicht gefunden');
        return row;
      };
      return [
        ['GET', pattern, (req, res, [id]) => sendFile(res, path.join(photoDir, find(id).file))],
        ['DELETE', pattern, async (req, res, [id]) => {
          const row = find(id);
          db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(Number(id));
          await removePhotos([row]);
          send(res, 200);
        }],
      ];
    }),
  ];

  async function handle(req, res) {
    if (password && !checkPassword(req, password)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="Druckregal", charset="UTF-8"' });
      return res.end();
    }
    const url = new URL(req.url, 'http://localhost');
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Ungültige URL'); }

    if (pathname.startsWith('/api/')) {
      // Schreibzugriffe nur mit eigenem Header, damit fremde Webseiten nichts auslösen können.
      if (req.method !== 'GET' && req.headers['x-druckregal'] !== '1') throw new HttpError(403, 'Header fehlt');
      for (const [method, pattern, fn] of routes) {
        const match = method === req.method && pattern.exec(pathname);
        if (match) return fn(req, res, match.slice(1), url);
      }
      throw new HttpError(404, 'Unbekannter Endpunkt');
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Nicht erlaubt');
    if (pathname === '/vendor/qrcode.mjs') return sendFile(res, qrModule);
    if (pathname.startsWith('/vendor/')) return sendFile(res, inside(vendorDir, pathname.slice('/vendor/'.length)));
    return sendFile(res, inside(publicDir, pathname === '/' ? 'index.html' : pathname.slice(1)));
  }

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      writing++;
      res.once('close', () => { writing--; });
    }
    handle(req, res).catch((err) => {
      if (!err.status) console.error(err);
      if (res.headersSent) return res.destroy();
      send(res, err.status ?? 500, { error: err.status ? err.message : 'Interner Fehler' });
    });
  });
  // große Uploads über langsames WLAN nicht nach 5 Minuten abbrechen
  server.requestTimeout = 0;

  server.on('close', () => drivers.bambu?.closeAll());

  return { server, library, db, backup, updates };
}
