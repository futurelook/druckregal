import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';
import { createDrivers } from '../server/printers.js';
import { fakeBambu, fakeMoonraker, fakeOctoprint } from './fake-printers.js';

const SERIAL = '01S00C123456789';
let dir, app, base, moonraker, octoprint, bambu, gcode, sliced, unsliced;

// Minimales ZIP ohne Kompression; Prüfsummen wertet die App nicht aus.
function zip(names) {
  const locals = [], central = [];
  let offset = 0;
  for (const name of names) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(offset, 42);
    locals.push(local, n); central.push(entry, n);
    offset += 30 + n.length;
  }
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method, headers: { 'x-druckregal': '1' }, body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
  });
  return { status: res.status, body: await res.json() };
}
const upload = async (name, data) => (await call('PUT', `/api/upload?name=${encodeURIComponent(name)}`, data)).body.id;
const add = async (printer) => (await call('POST', '/api/printers', printer)).body.id;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'druckregal-'));
  [moonraker, octoprint, bambu] = await Promise.all([
    fakeMoonraker(), fakeOctoprint('octo-key'), fakeBambu({ serial: SERIAL, code: '12345678' })]);
  app = await createApp({
    libraryDir: path.join(dir, 'library'), dataDir: path.join(dir, 'data'),
    drivers: createDrivers({ mqttPort: bambu.mqttPort, ftpPort: bambu.ftpPort, timeout: 3000 }),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  gcode = await upload('haken.gcode', Buffer.from('G28\n'));
  sliced = await upload('Größe 1.gcode.3mf', zip(['3D/3dmodel.model', 'Metadata/plate_2.gcode']));
  unsliced = await upload('roh.3mf', zip(['3D/3dmodel.model']));
});

after(async () => {
  app.server.closeAllConnections();
  await new Promise((resolve) => app.server.close(resolve));
  app.db.close();
  for (const fake of [moonraker, octoprint, bambu]) fake.close();
  await rm(dir, { recursive: true, force: true });
});

test('Klipper: Status, Drucken, belegter Drucker', async () => {
  const id = await add({ type: 'klipper', name: 'Voron', host: moonraker.host });
  const status = (await call('GET', `/api/printers/${id}/status`)).body;
  assert.equal(status.state, 'idle');
  assert.equal(status.nozzle, 210);

  const sent = await call('POST', `/api/files/${gcode}/send`, { printer: id, start: true });
  assert.equal(sent.status, 200);
  assert.deepEqual(moonraker.uploads.at(-1), { url: '/server/files/upload', name: 'haken.gcode', text: 'G28\n', print: 'true', root: 'gcodes' });
  assert.equal(sent.body.prints[0].result, 'offen');
  assert.equal(sent.body.prints[0].printer, 'Voron');

  moonraker.state.value = 'printing';
  const busy = (await call('GET', `/api/printers/${id}/status`)).body;
  assert.equal(busy.progress, 25);
  assert.equal(busy.minutesLeft, 30);
  assert.equal((await call('POST', `/api/files/${gcode}/send`, { printer: id, start: true })).status, 409);
  assert.equal(moonraker.uploads.length, 1);
  assert.equal((await call('POST', `/api/files/${sliced}/send`, { printer: id })).status, 400);
});

test('OctoPrint: nur hochladen, falscher Schlüssel, Schlüssel bleibt geheim', async () => {
  const id = await add({ type: 'octoprint', name: 'Ender', host: octoprint.host, secret: 'octo-key' });
  assert.equal((await call('GET', `/api/printers/${id}/status`)).body.state, 'idle');
  const before = (await call('GET', `/api/files/${gcode}`)).body.prints.length;
  const sent = await call('POST', `/api/files/${gcode}/send`, { printer: id, start: false });
  assert.equal(octoprint.uploads[0].print, 'false');
  assert.equal(sent.body.prints.length, before);

  assert.ok(!JSON.stringify((await call('GET', '/api/printers')).body).includes('octo-key'));
  assert.equal((await call('PATCH', `/api/printers/${id}`, { host: 'http://fremd.example' })).status, 400);
  assert.equal((await call('PATCH', `/api/printers/${id}`, { name: 'Ender 3' })).body.name, 'Ender 3');
  await call('PATCH', `/api/printers/${id}`, { secret: 'falsch' });
  assert.match((await call('GET', `/api/printers/${id}/status`)).body.message, /API-Schlüssel/);
});

test('Bambu: geslicte 3MF hochladen und starten', async () => {
  const id = await add({ type: 'bambu', name: 'P1S', host: '127.0.0.1', serial: SERIAL, secret: '12345678' });
  assert.equal((await call('GET', `/api/printers/${id}/status`)).body.state, 'idle');
  assert.deepEqual((await call('GET', `/api/files/${sliced}/plates`)).body, [2]);
  assert.equal((await call('POST', `/api/files/${unsliced}/send`, { printer: id, start: true })).status, 400);

  const sent = await call('POST', `/api/files/${sliced}/send`, { printer: id, start: true, plate: 2, ams: ['0', '3'] });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const [file] = bambu.uploads;
  assert.match(file.name, /^[\w.-]+\.gcode\.3mf$/);
  assert.ok(file.size > 100);
  const [command] = bambu.commands;
  assert.equal(command.param, 'Metadata/plate_2.gcode');
  assert.equal(command.url, `ftp:///${file.name}`);
  assert.equal(command.use_ams, true);
  assert.deepEqual(command.ams_mapping, [-1, 2]);

  const status = (await call('GET', `/api/printers/${id}/status`)).body;
  assert.equal(status.state, 'printing');
  assert.equal(status.minutesLeft, 95);
  assert.equal((await call('POST', `/api/files/${sliced}/send`, { printer: id, start: true, plate: 2 })).status, 409);
});

test('Bambu: falscher Code und abgelehnter Start werden gemeldet', async () => {
  const id = await add({ type: 'bambu', name: 'Falsch', host: '127.0.0.1', serial: SERIAL, secret: 'falsch' });
  const status = (await call('GET', `/api/printers/${id}/status`)).body;
  assert.equal(status.state, 'offline');
  assert.match(status.message, /Zugangscode/);

  const strict = await fakeBambu({ serial: SERIAL, code: 'x', accept: false });
  const { bambu: driver } = createDrivers({ mqttPort: strict.mqttPort, ftpPort: strict.ftpPort, timeout: 3000 });
  const file = path.join(dir, 'library', 'Größe 1.gcode.3mf');
  await assert.rejects(
    driver.send({ id: 1, host: '127.0.0.1', serial: SERIAL, secret: 'x' }, { file, name: 'a.3mf', start: true, plate: 2, ams: [] }),
    /abgelehnt \(verify failed\).*Entwicklermodus/);
  driver.closeAll();
  strict.close();
});
