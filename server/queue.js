// Warteschlange: geplante Drucke in Reihenfolge, mit Zeit- und Filamentbedarf.
import { HttpError } from './library.js';

// Druckdaten einer Platte bzw. der ganzen Datei
export function plateMeta(meta, plate) {
  return meta?.plates?.find((p) => p.plate === plate) ?? meta ?? {};
}

export function createQueue(db, spools) {
  const SELECT = `SELECT q.*, f.name, f.folder, f.ext, f.missing, f.thumb, f.mtime, f.meta
    FROM queue q JOIN files f ON f.id = q.file_id`;

  function get(id) {
    const row = db.prepare('SELECT * FROM queue WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Eintrag nicht gefunden');
    return row;
  }

  // Ein Exemplar ist gedruckt oder gestartet.
  function take(id) {
    const row = get(id);
    if (row.count > 1) db.prepare('UPDATE queue SET count = count - 1 WHERE id = ?').run(row.id);
    else db.prepare('DELETE FROM queue WHERE id = ?').run(row.id);
  }

  return {
    get,
    take,

    list() {
      const left = new Map(spools.list().map((s) => [s.id, s.remaining]));
      return db.prepare(`${SELECT} ORDER BY q.position, q.id`).all().map(({ meta, ...q }) => {
        const { minutes = null, grams = null } = plateMeta(JSON.parse(meta ?? 'null'), q.plate);
        const item = {
          ...q, plate_count: JSON.parse(meta ?? 'null')?.plates?.length ?? 0,
          minutes: minutes == null ? null : minutes * q.count,
          grams: grams == null ? null : Math.round(grams * q.count * 10) / 10,
          short: 0,
        };
        if (q.spool_id && item.grams != null) {
          // Reihenfolge zählt: Frühere Einträge verbrauchen zuerst.
          const rest = left.get(q.spool_id) - item.grams;
          left.set(q.spool_id, rest);
          if (rest < 0) item.short = Math.round(Math.min(-rest, item.grams) * 10) / 10;
        }
        return item;
      });
    },

    // Dateien mit mehreren Platten werden je Platte eingereiht.
    add(file) {
      const plates = JSON.parse(file.meta ?? 'null')?.plates ?? [];
      const insert = db.prepare(`INSERT INTO queue (file_id, plate, position)
        VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM queue))`);
      for (const plate of plates.length ? plates.map((p) => p.plate) : [1]) insert.run(file.id, plate);
    },

    update(id, body) {
      const row = get(id);
      const count = body.count === undefined ? row.count : Number(body.count);
      if (!Number.isInteger(count) || count < 1 || count > 999) throw new HttpError(400, 'Anzahl ist ungültig');
      const spool = body.spool === undefined ? row.spool_id : body.spool ? spools.get(body.spool).id : null;
      db.prepare('UPDATE queue SET count = ?, spool_id = ? WHERE id = ?').run(count, spool, row.id);
    },

    move(id, direction) {
      const ids = db.prepare('SELECT id FROM queue ORDER BY position, id').all().map((r) => r.id);
      const from = ids.indexOf(get(id).id);
      const to = { up: from - 1, down: from + 1, top: 0 }[direction];
      if (to === undefined) throw new HttpError(400, 'Unbekannte Richtung');
      if (to < 0 || to >= ids.length) return;
      ids.splice(to, 0, ...ids.splice(from, 1));
      const set = db.prepare('UPDATE queue SET position = ? WHERE id = ?');
      ids.forEach((itemId, i) => set.run(i + 1, itemId));
    },

    remove: (id) => db.prepare('DELETE FROM queue WHERE id = ?').run(get(id).id),
  };
}
