import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { isNewer } from '../server/updates.js';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [file, content] of files) {
    const name = Buffer.from(`wer-was-abc/${file}`);
    const data = deflateRawSync(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(content.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, name, data);
    central.push(entry, name);
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

let dir, app, github, child, port, release, files;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = async (method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'x-druckregal': '1' }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
async function until(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error('Zeit abgelaufen');
}

// Eine Veröffentlichung aus dem jetzigen Stand, `change` ändert einzelne Dateien.
async function publish(version, change = {}) {
  const all = new Map();
  for (const top of ['server', 'public']) {
    for (const name of await readdir(path.join(project, top))) all.set(`${top}/${name}`, await readFile(path.join(project, top, name)));
  }
  for (const name of ['package.json', 'package-lock.json']) {
    all.set(name, Buffer.from((await readFile(path.join(project, name), 'utf8')).replace(/"version": "[^"]+"/, `"version": "${version}"`)));
  }
  all.set('data/druckregal.db', Buffer.from('darf nie ankommen'));
  if (change.repository !== null) all.set('package.json', Buffer.from(JSON.stringify({ ...JSON.parse(all.get('package.json')), repository: 'github:wer/was' })));
  delete change.repository;
  for (const [name, text] of Object.entries(change)) { if (text === null) all.delete(name); else all.set(name, Buffer.from(text)); }
  files = zip([...all]);
  release = { tag_name: `v${version}`, body: `Neu in ${version}` };
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'druckregal-'));
  app = path.join(dir, 'app');
  await mkdir(app);
  for (const name of ['server', 'public']) await cp(path.join(project, name), path.join(app, name), { recursive: true });
  await cp(path.join(project, 'package-lock.json'), path.join(app, 'package-lock.json'));
  const pkg = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ ...pkg, version: '1.0.0', repository: 'github:wer/was' }));
  await symlink(path.join(project, 'node_modules'), path.join(app, 'node_modules'), 'junction');

  github = http.createServer((req, res) => {
    if (req.url === '/repos/wer/was/releases/latest' && release) return res.end(JSON.stringify(release));
    if (req.url === `/repos/wer/was/zipball/refs/tags/${release?.tag_name}`) return res.end(files);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));
  const free = http.createServer();
  await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve));
  port = free.address().port;
  await new Promise((resolve) => free.close(resolve));

  child = spawn(process.execPath, ['server/server.js'], {
    cwd: app, stdio: 'ignore',
    env: { ...process.env, PORT: port, HOST: '127.0.0.1', APP_PASSWORD: '', DRUCKREGAL_DOCKER: '',
      LIBRARY_DIR: path.join(dir, 'library'), DATA_DIR: path.join(dir, 'data'),
      UPDATE_READY_MS: '8000', UPDATE_API: `http://127.0.0.1:${github.address().port}` },
  });
  await until(() => call('GET', '/api/update'));
});

after(async () => {
  child.kill('SIGKILL');
  github.close();
  await until(async () => { try { await call('GET', '/api/update'); return false; } catch { return true; } }); // App endet mit server.js
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('Versionsvergleich', () => {
  assert.ok(isNewer('v1.10.0', '1.9.9') && isNewer('2.0.0', '1.9.9'));
  for (const [a, b] of [['1.0.0', '1.0.0'], ['1.9.9', '1.10.0'], ['v2.0.0-beta', '1.0.0'], ['../x', '1.0.0']]) assert.ok(!isNewer(a, b));
});

test('Prüfen, installieren, bei Fehlern zurückkehren', async () => {
  assert.equal((await call('POST', '/api/update/check')).status, 404);
  assert.match((await call('GET', '/api/update')).body.error, /noch keine Version/);
  await publish('1.0.0');
  assert.equal((await call('POST', '/api/update/check')).body.available, null);
  assert.equal((await call('POST', '/api/update/install')).status, 409);

  // unvollständig oder falsch beschriftet: nichts passiert
  await publish('1.1.0', { 'server/main.js': null });
  await call('POST', '/api/update/check');
  assert.equal((await call('POST', '/api/update/install')).status, 502);
  await publish('1.1.0', { 'server/..\\..\\boese.js': 'x' });
  assert.equal((await call('POST', '/api/update/install')).status, 502);
  await publish('1.0.5');
  release.tag_name = 'v1.1.0';
  assert.equal((await call('POST', '/api/update/install')).status, 502);

  await publish('1.1.0', { repository: null, 'package.json': JSON.stringify({ name: 'druckregal', version: '1.1.0' }) });
  assert.equal((await call('POST', '/api/update/install')).status, 502);

  // gutes Update
  await publish('1.1.0', { 'public/neu.txt': 'neu' });
  await call('POST', '/api/spools', { material: 'PLA', weight: 1000, name: 'bleibt' });
  const { available, mode } = (await call('POST', '/api/update/check')).body;
  assert.deepEqual([available.version, available.notes, mode], ['1.1.0', 'Neu in 1.1.0', 'auto']);
  assert.equal((await call('POST', '/api/update/install')).status, 200);
  const next = await until(async () => { const { body } = await call('GET', '/api/update'); return body.result && body; });
  assert.deepEqual([next.version, next.result.ok, next.available], ['1.1.0', true, null]);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/neu.txt`)).text(), 'neu');
  assert.equal((await call('GET', '/api/spools')).body[0].name, 'bleibt');
  assert.ok((await readdir(path.join(dir, 'data'))).includes('druckregal.db.vor-update-1.1.0'));
  await until(async () => !(await readdir(app)).includes('.update'));

  // startet nicht und hat die Datenbank schon angefasst: alte Version und alter Stand kommen zurück
  await publish('1.2.0', { 'server/main.js': `import { DatabaseSync } from 'node:sqlite';
    new DatabaseSync(process.env.DATA_DIR + '/druckregal.db').exec("UPDATE spools SET name = 'kaputt'"); throw new Error('Test');` });
  await call('POST', '/api/update/check');
  assert.equal((await call('POST', '/api/update/install')).status, 200);
  const back = await until(async () => { const { body } = await call('GET', '/api/update'); return body.result?.ok === false && body; });
  assert.deepEqual([back.version, back.result.version, back.available.version], ['1.1.0', '1.2.0', '1.2.0']);
  assert.equal((await call('GET', '/api/spools')).body[0].name, 'bleibt');

  // hängt beim Start
  await publish('1.3.0', { 'server/main.js': 'setInterval(() => {}, 1000);' });
  await call('POST', '/api/update/check');
  await call('POST', '/api/update/install');
  const again = await until(async () => { const { body } = await call('GET', '/api/update'); return body.result?.version === '1.3.0' && body; });
  assert.deepEqual([again.version, again.result.ok], ['1.1.0', false]);
  assert.equal((await call('PATCH', '/api/update', { enabled: false })).body.enabled, false);
});
