// Filamentlager: Der Rest ergibt sich aus Spulengewicht, eingetragenen Drucken und Abgleich.
import { HttpError } from './library.js';
import { DENSITY } from './metadata.js';

const QUERY = `SELECT s.*, u.used, u.prints, u.first_used, u.last_used FROM spools s LEFT JOIN (
  SELECT spool_id, SUM(grams) AS used, COUNT(*) AS prints, MIN(date) AS first_used, MAX(date) AS last_used
  FROM prints WHERE spool_id IS NOT NULL GROUP BY spool_id) u ON u.spool_id = s.id`;

const TEXTS = { brand: 100, material: 100, color: 100, location: 100, batch: 100, article: 100, notes: 5000 };
const NUMBERS = {
  price: 'Preis', tare: 'Leergewicht der Spule', diameter: 'Durchmesser', density: 'Dichte',
};
const RANGES = ['nozzle_temp', 'bed_temp']; // Zahl oder Text wie „240–270“
const COLUMNS = ['name', ...Object.keys(TEXTS), 'hex', 'weight', 'correction', ...Object.keys(NUMBERS), ...RANGES, 'dried', 'dry_days', 'archived', 'shop'];

const round1 = (v) => Math.round(v * 10) / 10;
const densityOf = (s) => s.density || DENSITY[s.material.toUpperCase().split(/[\s-]/)[0]] || DENSITY.PLA;

const MAX_PHOTOS = 4;
// Nächste Trocknung. Nie getrocknete Spulen zählen ab dem Tag, an dem sie angelegt wurden.
function dryNext({ dried, created, dry_days: days }) {
  if (!days || !(dried ?? created)) return null;
  const date = new Date(`${dried ?? created}T12:00`);
  date.setDate(date.getDate() + days);
  return date.toLocaleDateString('sv-SE');
}

const LOW = 0.1; // unter 10 % gilt eine Spule als fast leer

function present({ correction, ...s }) {
  const remaining = round1(s.weight + correction - (s.used ?? 0));
  const gramsPerMeter = Math.PI * ((s.diameter || 1.75) / 2) ** 2 * densityOf(s);
  const low = remaining < s.weight * LOW;
  const next = dryNext(s);
  return {
    ...s, low: low && !s.archived, on_list: s.shop === 1 || (s.shop == null && low && !s.archived), prints: s.prints ?? 0, remaining, used: round1(s.weight - remaining),
    meters: Math.max(0, Math.round(remaining / gramsPerMeter)),
    default_density: densityOf({ ...s, density: null }),
    dry_next: next, dry_due: !s.archived && next != null && next <= new Date().toLocaleDateString('sv-SE'),
  };
}

function amount(value, label) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${label} ist ungültig`);
  return n;
}

function driedOn(value) {
  if (value === '' || value == null) return null;
  // Der 31.02. würde sonst still zum 3. März
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T12:00`).toLocaleDateString('sv-SE') === value;
  if (!valid) throw new HttpError(400, 'Datum der Trocknung ist ungültig');
  return value;
}

function dryDays(value) {
  const days = amount(value, 'Erinnerung');
  if (days != null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new HttpError(400, 'Erinnerung bitte in ganzen Tagen angeben, höchstens 3650');
  return days;
}

// Auf Spulen steht meist ein Bereich: 240-270, 240 – 270 °C, 240 bis 270
function range(value) {
  const text = String(value ?? '').replaceAll(',', '.').replace(/°\s*C?/gi, '').trim();
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?)(?:\s*(?:-|–|—|bis|to)\s*(\d+(?:\.\d+)?))?$/i.exec(text);
  if (!match) throw new HttpError(400, 'Temperatur bitte als Zahl oder Bereich angeben, z. B. 240-270');
  const [low, high] = [Number(match[1]), Number(match[2] ?? match[1])].sort((a, b) => a - b);
  return low === high ? low : `${low}–${high}`;
}

export function createSpools(db) {
  const photosOf = db.prepare('SELECT id, file FROM spool_photos WHERE spool_id = ? ORDER BY position, id');
  const show = (row) => ({ ...present(row), photos: photosOf.all(row.id).map((p) => p.id) });

  function get(id) {
    const row = db.prepare(`${QUERY} WHERE s.id = ?`).get(Number(id));
    if (!row) throw new HttpError(404, 'Spule nicht gefunden');
    return row;
  }

  function save(body, old) {
    const v = { ...old, ...body };
    const row = { hex: /^#[0-9a-f]{6}$/i.test(v.hex ?? '') ? v.hex : '#888888', archived: v.archived ? 1 : 0 };
    for (const [key, max] of Object.entries(TEXTS)) row[key] = String(v[key] ?? '').trim().slice(0, max);
    for (const [key, label] of Object.entries(NUMBERS)) row[key] = amount(v[key], label);
    for (const key of RANGES) row[key] = range(v[key]);
    row.dried = driedOn(v.dried);
    row.dry_days = dryDays(v.dry_days);
    row.name = String(v.name ?? '').trim().slice(0, 200) || [row.brand, row.material, row.color].filter(Boolean).join(' ');
    if (!row.name) throw new HttpError(400, 'Name oder Material fehlt');
    row.weight = amount(v.weight, 'Gewicht');
    if (!row.weight) throw new HttpError(400, 'Gewicht fehlt');
    const remaining = amount(body.remaining, 'Rest');
    row.correction = remaining == null ? old?.correction ?? 0 : remaining - row.weight + (old?.used ?? 0);

    // Einkaufsliste: Eine verbrauchte Spule bleibt darauf, auch wenn sie ins Archiv kommt.
    const isLow = row.weight + row.correction - (old?.used ?? 0) < row.weight * LOW;
    row.shop = old ? old.shop : null;
    if (old && body.shop !== undefined) row.shop = body.shop ? 1 : 0;
    if (old && row.archived && !old.archived && isLow) row.shop ??= 1;
    if (row.shop === 0 && !isLow) row.shop = null; // beim nächsten Leerwerden wieder vorschlagen

    const values = COLUMNS.map((c) => row[c]);
    if (old) {
      db.prepare(`UPDATE spools SET ${COLUMNS.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...values, old.id);
      return show(get(old.id));
    }
    const { lastInsertRowid } = db.prepare(`INSERT INTO spools (${COLUMNS.join(', ')}, created)
      VALUES (${COLUMNS.map(() => '?').join(', ')}, ?)`).run(...values, new Date().toLocaleDateString('sv-SE'));
    return show(get(lastInsertRowid));
  }

  // Fotos, die in `wanted` fehlen (gerade erst hochgeladen), bleiben hinten.
  function sortPhotos(id, wanted) {
    const place = (photo) => (wanted.includes(photo.id) ? wanted.indexOf(photo.id) : wanted.length);
    const set = db.prepare('UPDATE spool_photos SET position = ? WHERE id = ?');
    photosOf.all(id).sort((a, b) => place(a) - place(b)).forEach((photo, i) => set.run(i, photo.id));
    return show(get(id));
  }

  return {
    get: (id) => show(get(id)),
    list: () => db.prepare(`${QUERY} ORDER BY s.archived, s.material, s.name, s.id`).all().map(show),
    create: (body) => save(body),
    update(id, body) {
      const old = get(id);
      const saved = save(body, old);
      return Array.isArray(body.photos) ? sortPhotos(old.id, body.photos) : saved;
    },
    // Liefert die Namen der Fotodateien, die danach gelöscht werden können
    remove(id) {
      const spool = get(id);
      const photos = photosOf.all(spool.id);
      db.prepare('DELETE FROM spools WHERE id = ?').run(spool.id);
      return photos;
    },
    addPhoto(id, file) {
      if (photosOf.all(get(id).id).length >= MAX_PHOTOS) throw new HttpError(409, 'Je Spule sind höchstens 4 Fotos möglich');
      return Number(db.prepare(`INSERT INTO spool_photos (spool_id, file, position)
        VALUES (?1, ?2, (SELECT COALESCE(MAX(position), -1) + 1 FROM spool_photos WHERE spool_id = ?1))`).run(Number(id), file).lastInsertRowid);
    },

    // Wird eine Datei samt Historie gelöscht, bleibt das Filament trotzdem verbraucht.
    // Vor dem Löschen aufrufen; das Ergebnis danach ausführen.
    keepUsage(fileId) {
      const used = db.prepare(`SELECT spool_id, SUM(grams) AS grams FROM prints
        WHERE file_id = ? AND spool_id IS NOT NULL AND grams IS NOT NULL GROUP BY spool_id`).all(fileId);
      const book = db.prepare('UPDATE spools SET correction = correction - ? WHERE id = ?');
      return () => used.forEach((u) => book.run(u.grams, u.spool_id));
    },
  };
}
