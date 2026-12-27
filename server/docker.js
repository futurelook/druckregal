// Start im Docker-Container: richtet als root die Rechte der eingebundenen Ordner ein, gibt die root-Rechte ab
// und startet dann die App. Ist in der Compose-Datei "user:" gesetzt, wird nur geprüft.
import { constants } from 'node:fs';
import { access, lchown, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const id = (name) => {
  const value = process.env[name] || '1000';
  if (/^\d{1,9}$/.test(value)) return Number(value);
  console.error(`${name} muss eine Zahl sein / must be a number: ${value}`);
  process.exit(1);
};

// Verweise werden nicht verfolgt, damit nichts außerhalb des Ordners geändert wird.
async function own(file, uid, gid) {
  const info = await lstat(file);
  if (info.uid !== uid || info.gid !== gid) await lchown(file, uid, gid);
  if (info.isDirectory()) for (const name of await readdir(file)) await own(path.join(file, name), uid, gid);
}

// Bibliothek: vorhandene Dateien gehören dem Nutzer. Nur ein Ordner von root (so legt Docker ihn an) wird übernommen.
async function ownLibrary(dir, uid, gid) {
  const info = await lstat(dir);
  const writable = (info.mode & 0o002) || (info.gid === gid && info.mode & 0o020);
  if (info.uid === 0 && !writable) await lchown(dir, uid, gid);
}

async function canWrite(dir, entries = []) {
  const probe = path.join(dir, `.druckregal-${process.pid}-${Date.now()}`);
  try {
    await writeFile(probe, '');
    await rm(probe);
    for (const name of entries) {
      await access(path.join(dir, name), constants.R_OK | constants.W_OK).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    }
    return true;
  } catch { return false; }
}

const dataDir = process.env.DATA_DIR ?? '/data';
const libraryDir = process.env.LIBRARY_DIR ?? '/library';

if (process.getuid() === 0) {
  const uid = id('PUID');
  const gid = id('PGID');
  if (uid !== 0) {
    // Klappt das nicht (z. B. auf einer NAS-Freigabe), entscheidet die Prüfung unten.
    const failed = (err) => console.error(`Rechte / permissions: ${err.message}`);
    await mkdir(dataDir, { recursive: true }).then(() => own(dataDir, uid, gid)).catch(failed);
    await mkdir(libraryDir, { recursive: true }).then(() => ownLibrary(libraryDir, uid, gid)).catch(failed);
    try {
      process.setgroups([gid]);
      process.setgid(gid);
      process.setuid(uid);
    } catch (err) {
      console.error(`Die root-Rechte lassen sich nicht abgeben. In der Compose-Datei user: "${uid}:${gid}" eintragen.
Cannot drop root privileges. Set user: "${uid}:${gid}" in the compose file. (${err.code})`);
      process.exit(1);
    }
  }
}

const user = `${process.getuid()}:${process.getgid()}`;
const help = (dir, de, en) => console.error(`
============================================================
${de}
Auf dem Server ausführen und den Container neu starten. <Ordner> ist der Pfad,
der in der Compose-Datei links von ":${dir}" steht:

    sudo chown -R ${user} <Ordner>

${en}
Run this on the server and restart the container. <folder> is the path
to the left of ":${dir}" in the compose file:

    sudo chown -R ${user} <folder>

Liegt der Ordner auf einem NAS, dort dem Benutzer Schreibrechte geben.
If the folder is on a NAS, grant the user write access there.
============================================================
`);

if (!await canWrite(dataDir, ['druckregal.db', 'druckregal.db-wal', 'druckregal.db-shm', 'photos', 'thumbs', 'trash'])) {
  help(dataDir, `FEHLER: Druckregal darf nicht in den Datenordner ${dataDir} schreiben (Benutzer ${user}).`,
    `ERROR: Druckregal cannot write to the data folder ${dataDir} (user ${user}).`);
  process.exit(1);
}
// Nur ein Hinweis: Ansehen und Suchen geht auch mit einer schreibgeschützten Bibliothek.
if (!await canWrite(libraryDir)) {
  help(libraryDir, `HINWEIS: Druckregal darf nicht in die Bibliothek ${libraryDir} schreiben (Benutzer ${user}). Hochladen und Verschieben gehen nicht.`,
    `WARNING: Druckregal cannot write to the library ${libraryDir} (user ${user}). Uploading and moving files will not work.`);
}

await import('./server.js');
