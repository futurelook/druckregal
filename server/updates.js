// Sucht einmal am Tag auf GitHub nach einer neuen Version und bereitet die Installation vor.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zipEntries, zipRead } from './embedded-thumb.js';
import { HttpError } from './library.js';
import { workDir } from './swap.js';

const DAY = 24 * 60 * 60_000;
const MAX_ZIP = 50 * 1024 * 1024;
const DB_COPIES = 3;
// server zuletzt: Bis dahin lässt sich nach einem Stromausfall alles zurückdrehen
const ITEMS = ['public', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'server'];

export const parseVersion = (tag) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(tag ?? ''))?.slice(1).map(Number) ?? null;
export function isNewer(tag, current) {
  const a = parseVersion(tag);
  const b = parseVersion(current);
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

const sourceOf = (pkg) => /^github:([\w.-]+\/[\w.-]+)$/.exec(pkg.repository ?? '')?.[1] ?? null;

// Die eigene Versionsnummer steht auch in der Lock-Datei und zählt hier nicht.
const packagesOf = (lock) => {
  const { '': own, ...packages } = JSON.parse(lock).packages;
  return JSON.stringify([own.dependencies, packages]);
};

function npmInstall(dir) {
  return new Promise((resolve, reject) => {
    const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
    const windows = process.platform === 'win32';
    const child = windows ? spawn(`npm ${args.join(' ')}`, { cwd: dir, shell: true, stdio: 'ignore', windowsHide: true })
      : spawn('npm', args, { cwd: dir, stdio: 'ignore' });
    const fail = () => reject(new HttpError(502, 'Die Zusatzpakete der neuen Version ließen sich nicht laden'));
    child.on('error', fail);
    child.on('exit', (code) => (code === 0 ? resolve() : fail()));
  });
}

export function createUpdates({ db, dataDir, root, api = 'https://api.github.com', canRestart = false, result = null }) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const repo = sourceOf(pkg);
  const mode = process.env.DRUCKREGAL_DOCKER ? 'docker' : existsSync(path.join(root, '.git')) ? 'git' : canRestart ? 'auto' : 'manual';

  const load = () => ({
    enabled: true, checked: null, latest: null, error: null,
    ...JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'updates'").get()?.value ?? '{}'),
  });
  const store = (values) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('updates', ?)").run(JSON.stringify({ ...load(), ...values }));

  const get = async (url, timeout) => {
    const res = await fetch(url, { headers: { 'user-agent': 'update-check' }, signal: AbortSignal.timeout(timeout) })
      .catch(() => { throw new HttpError(502, 'GitHub ist gerade nicht erreichbar'); });
    if (res.status === 404) throw new HttpError(404, 'Es ist noch keine Version veröffentlicht');
    if (!res.ok) throw new HttpError(502, `GitHub antwortet mit Fehler ${res.status}`);
    return res;
  };

  function status() {
    const { enabled, checked, latest, error } = load();
    return {
      version: pkg.version, configured: repo !== null, mode, enabled, checked, error, result, installing,
      available: latest && isNewer(latest.version, pkg.version) ? latest : null,
    };
  }

  async function check() {
    if (!repo) throw new HttpError(409, 'Für diese Installation ist keine Update-Quelle eingetragen');
    try {
      const release = await (await get(`${api}/repos/${repo}/releases/latest`, 15_000)).json();
      if (!parseVersion(release.tag_name)) throw new HttpError(502, 'Die Versionsnummer auf GitHub ist unlesbar');
      store({
        checked: Date.now(), error: null,
        latest: {
          tag: release.tag_name, version: release.tag_name.replace(/^v/, ''), notes: String(release.body ?? '').slice(0, 10_000),
          url: `https://github.com/${repo}/releases/tag/${release.tag_name}`,
        },
      });
    } catch (err) {
      store({ error: err.status ? err.message : 'Die Antwort von GitHub ist unlesbar' });
      throw err.status ? err : new HttpError(502, 'Die Antwort von GitHub ist unlesbar');
    }
    return status();
  }

  async function unpack({ tag, version }) {
    const buf = Buffer.from(await (await get(`${api}/repos/${repo}/zipball/refs/tags/${tag}`, 5 * 60_000)).arrayBuffer());
    if (buf.length > MAX_ZIP) throw new HttpError(502, 'Das Update ist unerwartet groß');
    const target = path.join(workDir(root), 'new');
    await rm(workDir(root), { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    for (const entry of zipEntries(buf)) {
      const parts = entry.name.split('/').slice(1); // GitHub packt alles in einen Ordner
      if (!ITEMS.includes(parts[0]) || entry.name.endsWith('/')) continue;
      if (parts.some((p) => !p || p === '.' || p === '..' || /[\\:]/.test(p))) throw new HttpError(502, 'Das Update enthält ungültige Dateinamen');
      const file = path.join(target, ...parts);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, zipRead(buf, entry));
    }
    const read = (name) => readFile(path.join(target, name), 'utf8');
    let next;
    try {
      next = JSON.parse(await read('package.json'));
      for (const name of ['server/server.js', 'server/main.js', 'public/index.html', 'package-lock.json']) await read(name);
    } catch { throw new HttpError(502, 'Das Update ist unvollständig'); }
    if (next.name !== pkg.name || next.version !== version) throw new HttpError(502, 'Das Update passt nicht zur angekündigten Version');
    if (!sourceOf(next)) throw new HttpError(502, 'Dem Update fehlt die Quelle für spätere Updates');
    const node = Number(/^>=(\d+)/.exec(next.engines?.node ?? '')?.[1] ?? 0);
    if (Number(process.versions.node.split('.')[0]) < node) throw new HttpError(409, `Diese Version braucht Node.js ${node} oder neuer`);

    const items = ITEMS.filter((name) => existsSync(path.join(target, name)));
    const current = await readFile(path.join(root, 'package-lock.json'), 'utf8').catch(() => null);
    if (!current || packagesOf(current) !== packagesOf(await read('package-lock.json'))) {
      await npmInstall(target);
      items.unshift('node_modules');
    }
    return items;
  }

  // Unmittelbar vor dem Neustart, damit nichts Eingetragenes verloren geht
  async function copyDb(version) {
    const file = path.join(dataDir, 'druckregal.db');
    const copy = `${file}.vor-update-${version}`;
    await rm(copy, { force: true });
    db.prepare('VACUUM INTO ?').run(copy);
    const copies = (await readdir(dataDir)).filter((n) => n.startsWith('druckregal.db.vor-update-'))
      .sort((a, b) => (isNewer(a.split('-').at(-1), b.split('-').at(-1)) ? -1 : 1));
    for (const name of copies.slice(DB_COPIES)) await rm(path.join(dataDir, name), { force: true });
    return { db: file, dbCopy: copy };
  }

  let installing = false;
  return {
    status, check,
    setEnabled: (on) => store({ enabled: on === true }),

    // Regelmäßig aufrufen. Ohne Internet folgt beim nächsten Aufruf ein neuer Versuch.
    async daily() {
      const { enabled, checked, error } = load();
      if (repo && enabled && (error || !checked || Date.now() - checked >= DAY)) await check();
    },

    // `idle` wartet, bis keine Uploads mehr laufen; `restart` übergibt an server.js.
    async install({ idle, restart }) {
      const { available } = status();
      if (!available) throw new HttpError(409, 'Es gibt keine neuere Version');
      if (mode !== 'auto') throw new HttpError(409, 'Diese Installation aktualisierst du von Hand');
      if (installing) throw new HttpError(409, 'Das Update läuft schon');
      installing = true;
      try {
        const items = await unpack(available);
        await idle();
        const copies = await copyDb(available.version);
        restart({ version: available.version, items, ...copies });
      } catch (err) {
        installing = false;
        await rm(workDir(root), { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    },
  };
}
