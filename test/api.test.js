import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';

let dir, app, base;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'druckregal-'));
  app = await createApp({ libraryDir: path.join(dir, 'library'), dataDir: path.join(dir, 'data') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  app.server.closeAllConnections();
  app.server.close();
  app.db.close();
  await rm(dir, { recursive: true, force: true });
});

async function call(method, url, body, headers = { 'x-druckregal': '1' }) {
  const res = await fetch(base + url, {
    method, headers,
    body: body && !(body instanceof Uint8Array) && typeof body !== 'string' ? JSON.stringify(body) : body,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('Upload, Tags, Suche, Druck, Verschieben, Löschen', async () => {
  const up = await call('PUT', '/api/upload?folder=Haushalt&name=haken.stl', 'solid a\nendsolid a\n');
  assert.equal(up.status, 201);
  const { id } = up.body;

  const again = await call('PUT', '/api/upload?folder=Haushalt&name=haken.stl', 'solid b\nendsolid b\n');
  assert.equal(again.body.name, 'haken (2).stl');

  await call('PATCH', `/api/files/${id}`, { tags: ['Küche', 'küche ', 'PLA'] });
  const found = await call('GET', `/api/files?q=${encodeURIComponent('küche')}`);
  assert.deepEqual(found.body.map((f) => f.id), [id]);
  assert.deepEqual(found.body[0].tags.sort(), ['küche', 'pla']);

  const print = await call('POST', `/api/files/${id}/prints`, { date: '2026-12-27', result: 'ok', grams: '12.5' });
  assert.equal(print.body.grams, 12.5);
  assert.equal((await call('GET', '/api/files?status=printed')).body.length, 1);

  // außerhalb der App verschieben: Eintrag samt Historie muss mitwandern
  const lib = path.join(dir, 'library');
  await mkdir(path.join(lib, 'neu'));
  await rename(path.join(lib, 'Haushalt', 'haken.stl'), path.join(lib, 'neu', 'wandhaken.stl'));
  const scan = await call('POST', '/api/scan');
  assert.equal(scan.body.moved, 1);
  const moved = (await call('GET', `/api/files/${id}`)).body;
  assert.equal(moved.path, 'neu/wandhaken.stl');
  assert.equal(moved.prints.length, 1);

  assert.equal((await call('DELETE', `/api/files/${id}`)).status, 200);
  assert.equal((await readdir(path.join(dir, 'data', 'trash'))).length, 1);
});

test('fehlende Dateien werden markiert', async () => {
  const file = path.join(dir, 'library', 'weg.obj');
  await writeFile(file, 'v 0 0 0\n');
  await call('POST', '/api/scan');
  await rm(file);
  assert.equal((await call('POST', '/api/scan')).body.missing, 1);
  assert.equal((await call('GET', '/api/files?status=missing')).body[0].name, 'weg.obj');
});

test('Ordner anlegen, auch leere anzeigen', async () => {
  const made = await call('POST', '/api/folders', { name: ' Werkstatt / Halter ' });
  assert.equal(made.body.folder, 'Werkstatt/Halter');
  const folders = async () => (await call('GET', '/api/meta')).body.folders;
  assert.ok((await folders()).includes('Werkstatt'));
  await call('POST', '/api/scan');
  assert.ok((await folders()).includes('Werkstatt/Halter'));
  assert.equal((await call('POST', '/api/folders', { name: 'Werkstatt/Halter' })).status, 409);
  for (const name of ['', '../raus', '#system']) {
    assert.equal((await call('POST', '/api/folders', { name })).status, 400, name);
  }
  await rm(path.join(dir, 'library', 'Werkstatt'), { recursive: true });
  await call('POST', '/api/scan');
  assert.ok(!(await folders()).includes('Werkstatt'));
});

test('G-Code-Vorschaubild wird übernommen', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
  const up = await call('PUT', '/api/upload?name=teil.gcode', `; thumbnail begin 32x32 ${png.length}\n; ${png}\n; thumbnail end\nG28\n`);
  assert.equal(up.body.thumb, 1);
});

test('Schutz: Pfade, Dateitypen, fehlender Header, Passwort', async () => {
  const escape = await call('PUT', `/api/upload?folder=${encodeURIComponent('../..')}&name=x.stl`, 'x');
  assert.equal(escape.status, 400);
  assert.equal((await call('PUT', '/api/upload?name=boese.exe', 'x')).status, 415);
  assert.equal((await call('POST', '/api/scan', undefined, {})).status, 403);
  assert.equal((await fetch(`${base}/..%2Fpackage.json`)).status, 404);
  assert.equal((await fetch(`${base}/vendor/..%2F..%2Fpackage.json`)).status, 404);

  const locked = await createApp({ libraryDir: path.join(dir, 'l2'), dataDir: path.join(dir, 'd2'), password: 'geheim' });
  await new Promise((resolve) => locked.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${locked.server.address().port}/`;
  assert.equal((await fetch(url)).status, 401);
  const ok = await fetch(url, { headers: { authorization: `Basic ${Buffer.from('x:geheim').toString('base64')}` } });
  assert.equal(ok.status, 200);
  locked.server.closeAllConnections();
  locked.server.close();
  locked.db.close();
});
