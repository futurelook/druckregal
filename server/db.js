import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const VERSION = 7;

export function openDb(file) {
  const isNew = !existsSync(file);
  const db = new DatabaseSync(file);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (!isNew && version < VERSION) {
    // Vor jeder Umstellung eine vollständige Kopie der Datenbank ablegen.
    const backup = `${file}.vor-version-${VERSION}`;
    if (!existsSync(backup)) db.prepare('VACUUM INTO ?').run(backup);
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS files (
      id      INTEGER PRIMARY KEY,
      path    TEXT NOT NULL UNIQUE,      -- relativ zur Bibliothek, mit /
      name    TEXT NOT NULL,
      folder  TEXT NOT NULL,
      ext     TEXT NOT NULL,
      size    INTEGER NOT NULL,
      mtime   INTEGER NOT NULL,
      hash    TEXT NOT NULL,             -- erkennt verschobene Dateien wieder
      added   INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0,
      thumb   INTEGER NOT NULL DEFAULT 0,
      notes   TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS tags (
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      tag     TEXT NOT NULL,
      PRIMARY KEY (file_id, tag)
    );

    CREATE TABLE IF NOT EXISTS prints (
      id       INTEGER PRIMARY KEY,
      file_id  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      date     TEXT NOT NULL,
      printer  TEXT NOT NULL DEFAULT '',
      material TEXT NOT NULL DEFAULT '',
      color    TEXT NOT NULL DEFAULT '',
      grams    REAL,
      minutes  INTEGER,
      result   TEXT NOT NULL DEFAULT 'ok',
      settings TEXT NOT NULL DEFAULT '',
      notes    TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS photos (
      id       INTEGER PRIMARY KEY,
      print_id INTEGER NOT NULL REFERENCES prints(id) ON DELETE CASCADE,
      file     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS printers (
      id     INTEGER PRIMARY KEY,
      name   TEXT NOT NULL,
      type   TEXT NOT NULL,              -- bambu, klipper, octoprint
      host   TEXT NOT NULL,
      serial TEXT NOT NULL DEFAULT '',
      secret TEXT NOT NULL DEFAULT ''    -- Zugangscode bzw. API-Schlüssel
    );

    CREATE TABLE IF NOT EXISTS projects (
      id   INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS spools (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      material   TEXT NOT NULL DEFAULT '',
      color      TEXT NOT NULL DEFAULT '',
      hex        TEXT NOT NULL DEFAULT '#888888',
      weight     REAL NOT NULL,             -- Filament auf der vollen Spule in g
      correction REAL NOT NULL DEFAULT 0,   -- Abgleich, wenn der Rest von Hand gesetzt wird
      price      REAL,
      notes      TEXT NOT NULL DEFAULT '',
      archived   INTEGER NOT NULL DEFAULT 0
    );
  `);

  if (version < 1) {
    db.exec(`
      BEGIN;
      ALTER TABLE files ADD COLUMN meta TEXT;                          -- Druckdaten aus dem Slicer (JSON)
      ALTER TABLE files ADD COLUMN meta_version INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE files ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
      ALTER TABLE prints ADD COLUMN spool_id INTEGER REFERENCES spools(id) ON DELETE SET NULL;
      PRAGMA user_version = 1;
      COMMIT;
    `);
  }
  if (version < 2) {
    db.exec(`
      BEGIN;
      ALTER TABLE spools ADD COLUMN brand       TEXT NOT NULL DEFAULT '';
      ALTER TABLE spools ADD COLUMN location    TEXT NOT NULL DEFAULT '';
      ALTER TABLE spools ADD COLUMN batch       TEXT NOT NULL DEFAULT '';
      ALTER TABLE spools ADD COLUMN article     TEXT NOT NULL DEFAULT '';
      ALTER TABLE spools ADD COLUMN tare        REAL;                      -- leere Spule in g
      ALTER TABLE spools ADD COLUMN diameter    REAL;
      ALTER TABLE spools ADD COLUMN density     REAL;                      -- leer = üblicher Wert des Materials
      ALTER TABLE spools ADD COLUMN nozzle_temp REAL;
      ALTER TABLE spools ADD COLUMN bed_temp    REAL;
      ALTER TABLE spools ADD COLUMN created     TEXT;
      PRAGMA user_version = 2;
      COMMIT;
    `);
  }
  if (version < 3) {
    db.exec(`
      BEGIN;
      CREATE TABLE queue (
        id       INTEGER PRIMARY KEY,
        file_id  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        plate    INTEGER NOT NULL DEFAULT 1,
        count    INTEGER NOT NULL DEFAULT 1,
        spool_id INTEGER REFERENCES spools(id) ON DELETE SET NULL,
        position INTEGER NOT NULL
      );
      PRAGMA user_version = 3;
      COMMIT;
    `);
  }
  if (version < 4) {
    db.exec(`
      BEGIN;
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 4;
      COMMIT;
    `);
  }
  if (version < 5) {
    db.exec(`
      BEGIN;
      ALTER TABLE files ADD COLUMN trashed    INTEGER;                   -- Zeitpunkt; solange gilt missing = 1
      ALTER TABLE files ADD COLUMN trash_path TEXT;                      -- wo die Datei vorher lag
      ALTER TABLE files ADD COLUMN trash_file TEXT;                      -- Name in data/trash
      ALTER TABLE files ADD COLUMN url        TEXT NOT NULL DEFAULT '';
      ALTER TABLE files ADD COLUMN creator    TEXT NOT NULL DEFAULT '';
      ALTER TABLE files ADD COLUMN license    TEXT NOT NULL DEFAULT '';
      ALTER TABLE spools ADD COLUMN shop      INTEGER;                   -- Einkaufsliste: 1 ja, 0 nein, leer = wenn fast leer
      PRAGMA user_version = 5;
      COMMIT;
    `);
  }
  if (version < 6) {
    db.exec(`
      BEGIN;
      CREATE TABLE spool_photos (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        spool_id INTEGER NOT NULL REFERENCES spools(id) ON DELETE CASCADE,
        file     TEXT NOT NULL                                           -- Name in data/photos
      );
      PRAGMA user_version = 6;
      COMMIT;
    `);
  }
  if (version < 7) {
    db.exec(`
      BEGIN;
      ALTER TABLE spool_photos ADD COLUMN position INTEGER NOT NULL DEFAULT 0;  -- das vorderste ist das Titelbild
      ALTER TABLE spools ADD COLUMN dried    TEXT;                       -- zuletzt getrocknet am
      ALTER TABLE spools ADD COLUMN dry_days INTEGER;                    -- nach so vielen Tagen erinnern, leer = nie
      PRAGMA user_version = 7;
      COMMIT;
    `);
  }
  return db;
}
