import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';

let dir;
const apps = [];
before(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'druckregal-')); });
after(async () => {
  for (const { app } of apps) { app.server.closeAllConnections(); app.server.close(); app.db.close(); }
  await rm(dir, { recursive: true, force: true });
});

async function start(name) {
  const app = await createApp({ libraryDir: path.join(dir, name, 'library'), dataDir: path.join(dir, name, 'data') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const call = async (method, url, body, headers) => {
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}${url}`, {
      method, headers: { 'x-druckregal': '1', ...headers }, body: body && body.constructor === Object ? JSON.stringify(body) : body,
    });
    return { status: res.status, body: await res.json() };
  };
  const result = { app, call, lib: path.join(dir, name, 'library'), data: path.join(dir, name, 'data') };
  apps.push(result);
  return result;
}

test('Backup sichern, aufräumen und auf neuem Rechner wiederherstellen', async () => {
  const a = await start('a');
  const target = path.join(dir, 'nas');
  await mkdir(target);
  const root = path.join(target, 'Druckregal-Backup');
  const add = (app, value) => app.call('POST', '/api/backup/targets', { dir: value });
  for (const bad of ['nas', path.join(dir, 'gibtsnicht'), a.lib, a.data, '']) assert.equal((await add(a, bad)).status, 400, bad);
  assert.equal((await a.call('POST', '/api/backup/run')).status, 400);
  assert.equal((await add(a, target)).status, 201);
  assert.equal((await add(a, target)).status, 409);

  const file = (await a.call('PUT', '/api/upload?folder=Ordner&name=teil.gcode', ';TIME:600\n')).body;
  await a.call('PATCH', `/api/files/${file.id}`, { tags: ['wichtig'] });
  const spool = (await a.call('POST', '/api/spools', { material: 'PLA', weight: 1000 })).body;
  const print = (await a.call('POST', `/api/files/${file.id}/prints`, { date: '2026-12-01', grams: 50, spool_id: spool.id })).body;
  await a.call('PUT', `/api/prints/${print.id}/photos`, Buffer.from('foto'), { 'content-type': 'image/jpeg' });
  await a.call('PUT', `/api/spools/${spool.id}/photos`, Buffer.from('spulenfoto'), { 'content-type': 'image/jpeg' });
  await a.call('POST', '/api/printers', { name: 'Voron', type: 'klipper', host: 'http://10.0.0.5', secret: 'GEHEIM-4711' });
  await a.call('PATCH', '/api/backup', { files: true });

  // alte Sicherungen: 20 Tage, einer davon doppelt; fremde Dateien bleiben
  await mkdir(root);
  for (let i = 1; i <= 20; i++) await writeFile(path.join(root, `druckregal-2026-01-${String(i).padStart(2, '0')}_10-00-00.db`), 'x');
  await writeFile(path.join(root, 'druckregal-2026-01-20_08-00-00.db'), 'x');
  await writeFile(path.join(root, 'notiz.txt'), 'bleibt');

  const [state] = (await a.call('POST', '/api/backup/run')).body.targets;
  assert.equal(state.error, null);
  assert.ok(state.last);
  const old = state.backups.filter((n) => n.includes('2026-01'));
  assert.ok(old.length <= 14 && old.length >= 13);
  assert.ok(!state.backups.includes('druckregal-2026-01-20_08-00-00.db'));
  assert.ok((await readdir(root)).includes('notiz.txt'));
  const name = state.backups[0];
  assert.ok(!(await readFile(path.join(root, name))).includes('GEHEIM-4711'), 'kein Zugangscode im Backup');
  await a.app.backup.daily();
  assert.equal((await a.call('GET', '/api/backup')).body.targets[0].backups[0], name, 'heute schon gesichert');

  // nach der Sicherung verändern, dann zurückholen
  await a.call('DELETE', `/api/files/${file.id}`);
  const restore = (app, json) => app.call('POST', '/api/backup/restore', { dir: target, name, ...json });
  assert.equal((await restore(a, { name: '../../x.db' })).status, 400);
  assert.equal((await restore(a, { dir })).status, 404);
  assert.equal((await restore(a, { name: 'druckregal-2026-01-15_10-00-00.db' })).status, 422);
  assert.deepEqual((await restore(a)).body, { files: 1, prints: 1, spools: 1 });
  const back = (await a.call('GET', `/api/files/${file.id}`)).body;
  assert.deepEqual([back.tags, back.missing, back.prints[0].photos.length], [['wichtig'], 0, 1]);
  assert.equal((await a.call('GET', `/api/spools/${spool.id}`)).body.remaining, 950);
  assert.equal(a.app.db.prepare('SELECT secret FROM printers').get().secret, 'GEHEIM-4711');
  assert.equal(a.app.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal((await a.call('GET', '/api/backup')).body.targets.length, 1, 'Ziele bleiben eingetragen');

  // leerer neuer Rechner
  const b = await start('b');
  await add(b, target);
  assert.deepEqual((await restore(b)).body, { files: 1, prints: 1, spools: 1 });
  assert.equal(await readFile(path.join(b.lib, 'Ordner', 'teil.gcode'), 'utf8'), ';TIME:600\n');
  assert.equal((await readdir(path.join(b.data, 'photos'))).length, 2);
  assert.equal((await b.call('GET', `/api/spools/${spool.id}`)).body.photos.length, 1);
  assert.equal((await b.call('GET', '/api/files')).body.length, 1);
  assert.deepEqual((await readdir(b.data)).filter((n) => n.startsWith('backup-')), []);

  // Laufwerk nicht da: Fehler melden, nichts anlegen
  await rename(target, `${target}-weg`);
  const [gone] = (await a.call('POST', '/api/backup/run')).body.targets;
  assert.match(gone.error, /nicht erreichbar/);
  assert.ok(!(await readdir(dir)).includes('nas'));
  await rename(`${target}-weg`, target);
  assert.equal((await a.call('DELETE', `/api/backup/targets?${new URLSearchParams({ dir: target })}`)).body.targets.length, 0);
  assert.ok((await readdir(root)).includes(name));
});
