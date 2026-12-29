import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';
import { createParser } from '../public/gcode.js';
import { parseGcode, parseOrigin, parseSliceInfo } from '../server/metadata.js';
import { groupBy, monthsOf, summarize } from '../public/stats.js';
import { cleanBase } from '../public/label.js';
import { embeddedThumb } from '../server/embedded-thumb.js';
import { cleanName } from '../server/library.js';
import { printerFields } from '../server/printers.js';
import { isSimilar, stemOf } from '../server/projects.js';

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
async function call(method, url, body) {
  const res = await fetch(base + url, {
    method, headers: { 'x-druckregal': '1' }, body: body && typeof body !== 'string' ? JSON.stringify(body) : body,
  });
  return { status: res.status, body: await res.json() };
}
const upload = async (name, text = name) => (await call('PUT', `/api/upload?name=${encodeURIComponent(name)}`, text)).body;

test('Druckdaten aus Cura, Orca/Prusa, Bambu und 3MF', () => {
  assert.deepEqual(parseGcode(';FLAVOR:Marlin\n;TIME:34744\n;Filament used: 25.9755m\n;Layer height: 0.2\n;TIME_ELAPSED:5.1\n'),
    { minutes: 579, grams: 77.5, approx: true, layer: 0.2, materials: [] });
  assert.deepEqual(parseGcode('; filament used [g] = 10.5, 2.5\n; estimated printing time (normal mode) = 1d 2h 3m 40s\n; layer_height = 0.16\n; filament_type = PLA;PETG\n'),
    { minutes: 1564, grams: 13, approx: false, layer: 0.16, materials: ['PLA', 'PETG'] });
  const bambu = parseGcode('; model printing time: 50m 1s; total estimated time: 1h 2m 0s\n; total filament weight [g] : 12.34\n');
  assert.equal(bambu.minutes, 62);
  assert.equal(bambu.grams, 12.3);
  const plate = (n, s, g) => `<plate><metadata key="index" value="${n}"/><metadata key="prediction" value="${s}"/><metadata key="weight" value="${g}"/><filament id="1" type="PLA" used_g="1"/></plate>`;
  const info = parseSliceInfo(plate(1, 600, 10) + plate(2, 1200, 20.5));
  assert.equal(info.minutes, 30);
  assert.equal(info.grams, 30.5);
  assert.equal(info.plates[1].minutes, 20);
});

test('Präparierte Dateien und Namen bremsen die Auswertung nicht aus', async () => {
  const many = (text, length = 400_000) => text.repeat(Math.ceil(length / text.length));
  const file = path.join(dir, 'praepariert.gcode');
  await writeFile(file, many('; thumbnail begin 1x1 1\n', 2_000_000));
  const hostOf = (host) => printerFields({ type: 'klipper', name: 'x', host }).host;
  const cases = {
    Druckzeit: () => parseGcode(`; estimated printing time (normal mode) = ${many('1')}x\n`),
    Attribute: () => parseSliceInfo(`<plate><filament ${many('a')}></plate>`),
    Platten: () => parseSliceInfo(many('<plate>')),
    Filamente: () => parseSliceInfo(`<plate>${many('<filament ')}</plate>`),
    Herkunft: () => parseOrigin(many('<metadata name="Designer"')),
    Vorschaubild: () => embeddedThumb(file, 'gcode'),
    Befehl: () => parse(`M83\nG1 X5 Y0 E1\nG${many('0')}.\n`, 65_536),
    Dateiname: () => cleanName(`a${many('.')}x`),
    Projektname: () => stemOf(`a${many(' ')}x.stl`),
    Druckeradresse: () => hostOf(`http://a/${many('/')}x`),
    Etikettadresse: () => cleanBase(`http://a/${many('/')}x`),
  };
  for (const [name, run] of Object.entries(cases)) {
    const start = performance.now();
    await run();
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < 1500, `${name}: ${ms} ms`);
  }

  assert.equal(cleanName('Teil...'), 'Teil');
  assert.equal(stemOf('Halter  (2).stl'), 'Halter');
  assert.equal(cleanBase('druckregal.local:8080//'), 'http://druckregal.local:8080');
  assert.equal(hostOf('http://a/b//'), 'http://a/b');
});

test('Druckdaten werden nach einem Update nachgelesen, auch bei neuem Zeitstempel', async () => {
  const { id } = await upload('nachlesen.gcode', ';TIME:600\n');
  app.db.prepare('UPDATE files SET meta = NULL, meta_version = 0, mtime = 1 WHERE id = ?').run(id);
  await call('POST', '/api/scan');
  assert.equal((await call('GET', `/api/files/${id}`)).body.meta.minutes, 10);
});

test('ähnliche Namen', () => {
  assert.ok(isSimilar('Halter.stl', 'CE6_Halter.gcode'));
  assert.ok(isSimilar('Halter.stl', 'Halter_0.2mm.gcode.3mf'));
  assert.ok(!isSimilar('Halter.stl', 'Halterung.stl'));
  assert.ok(!isSimilar('CE6_obj_1_Haus1.gcode', 'CE6_obj_3_Haus3.gcode'));
});

test('Projekte: bündeln, gemeinsame Historie, auflösen', async () => {
  const stl = await upload('Halter.stl');
  const gcode = await upload('CE6_Halter.gcode', ';TIME:3600\n;Filament used: 10m\n');
  assert.equal(gcode.meta.minutes, 60);
  assert.deepEqual(gcode.suggestions.map((s) => s.id), [stl.id]);

  const joined = (await call('POST', `/api/files/${stl.id}/project`, { file: gcode.id })).body;
  assert.equal(joined.project.name, 'Halter');
  assert.equal(joined.project.files.length, 2);
  await call('PATCH', `/api/projects/${joined.project.id}`, { name: 'Wandhalter' });
  await call('POST', `/api/files/${gcode.id}/prints`, { date: '2026-12-27', result: 'ok' });

  const seen = (await call('GET', `/api/files/${stl.id}`)).body;
  assert.equal(seen.prints[0].file_name, 'CE6_Halter.gcode');
  const hits = (await call('GET', '/api/files?q=wandhalter&status=printed')).body;
  assert.deepEqual(hits.map((f) => f.id).sort(), [stl.id, gcode.id].sort());
  assert.deepEqual(hits[0].project_exts.sort(), ['gcode', 'stl']);

  // zweites Projekt vereinen, dann bis auf eine Datei leeren
  const [a, b] = [await upload('Deckel.stl'), await upload('Boden.stl')];
  await call('POST', `/api/files/${a.id}/project`, { file: b.id });
  assert.equal((await call('POST', `/api/files/${stl.id}/project`, { file: a.id })).body.project.files.length, 4);
  for (const f of [a, b, gcode]) await call('DELETE', `/api/files/${f.id}/project`);
  assert.equal((await call('GET', `/api/files/${stl.id}`)).body.project, null);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 0);
});

test('Filament: Rest, Kosten, Abgleich, Löschen', async () => {
  const spool = (await call('POST', '/api/spools', { material: 'PLA', color: 'Schwarz', weight: 1000, price: 20 })).body;
  assert.equal(spool.name, 'PLA Schwarz');
  const file = await upload('spule.gcode', 'G28\n');
  const print = (grams) => call('POST', `/api/files/${file.id}/prints`, { date: '2026-12-27', grams, spool_id: spool.id });
  await print(100);
  const rest = async () => (await call('GET', '/api/spools')).body.find((s) => s.id === spool.id).remaining;
  assert.equal(await rest(), 900);
  assert.equal((await call('GET', `/api/files/${file.id}`)).body.prints[0].cost, 2);

  assert.equal((await call('PATCH', `/api/spools/${spool.id}`, { remaining: 500 })).body.remaining, 500);
  await print(50);
  assert.equal(await rest(), 450);
  assert.equal((await call('PATCH', `/api/spools/${spool.id}`, { notes: 'x' })).body.remaining, 450);

  await call('DELETE', `/api/files/${file.id}`);
  assert.equal(await rest(), 450, 'verbraucht bleibt verbraucht');
  assert.equal((await call('POST', '/api/spools', { material: 'PLA', weight: '' })).status, 400);
  const other = await upload('b.gcode', 'G29\n');
  assert.equal((await call('POST', `/api/files/${other.id}/prints`, { date: '2026-12-27', spool_id: 999 })).status, 404);
});

test('Spule: Details, Meter, Waage, Historie', async () => {
  const made = (await call('POST', '/api/spools', {
    brand: 'Deeplee', material: 'PLA', color: 'Beige', hex: '#cfbc9b', weight: 1000, price: 15.99, remaining: 620.7, location: 'AMS 2-1', nozzle_temp: 210,
  })).body;
  assert.equal(made.name, 'Deeplee PLA Beige');
  assert.equal(made.meters, 208);
  assert.equal(made.used, 379.3);
  const { id } = await upload('detail.gcode', 'G30\n');
  await call('POST', `/api/files/${id}/prints`, { date: '2026-12-20', grams: 20.7, spool_id: made.id });
  const seen = (await call('GET', `/api/spools/${made.id}`)).body;
  assert.equal(seen.remaining, 600);
  assert.equal(seen.last_used, '2026-12-20');
  assert.equal(seen.history[0].file_name, 'detail.gcode');
  const weighed = (await call('PATCH', `/api/spools/${made.id}`, { remaining: 550, tare: '200' })).body;
  assert.deepEqual([weighed.remaining, weighed.tare, weighed.location], [550, 200, 'AMS 2-1']);
  assert.equal((await call('PATCH', `/api/spools/${made.id}`, { bed_temp: 'heiß' })).status, 400);
  const temp = async (value) => (await call('PATCH', `/api/spools/${made.id}`, { bed_temp: value })).body.bed_temp;
  for (const text of ['65-75', '65 – 75 °C', '75 bis 65']) assert.equal(await temp(text), '65–75', text);
  assert.equal((await call('PATCH', `/api/spools/${made.id}`, { notes: 'x' })).body.bed_temp, '65–75', 'bleibt beim Bearbeiten');
  assert.deepEqual([await temp('70'), await temp('62,5'), await temp('70-70'), await temp('')], [70, 62.5, 70, null]);
  for (const bad of ['-5', '60-', '60-70-80']) assert.equal((await call('PATCH', `/api/spools/${made.id}`, { bed_temp: bad })).status, 400, bad);
});

const parse = (text, size = 7) => {
  const parser = createParser();
  for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size));
  return parser.finish();
};

test('G-Code: Schichten, Extrusion absolut und relativ, Startcode, Bögen', () => {
  const absolute = parse(`G28
G1 X0 Y200 E15 ; Reinigungslinie
G92 E0
M82
;LAYER:0
G0 X10 Y10 Z0.2
G1 X20 Y10 E1
G1 E-1
G0 X30 Y10
G1 E1
G1 X30 Y20 E2
;LAYER:1
G0 Z0.4
G1 X10 Y20 E3`);
  assert.equal(absolute.points.length / 6, 3);
  assert.deepEqual(absolute.layers.map((l) => l.start), [0, 2]);
  assert.deepEqual([...absolute.points.slice(0, 6)].map((v) => Math.round(v * 10) / 10), [10, 10, 0.2, 20, 10, 0.2]);

  assert.equal(parse('M83\nG01 X5 Y0 E1\nN12 g001 X9 E1\nG1.1 X20 E1\n').points.length / 6, 2, 'führende Nullen');

  const relative = parse('M83\nG1 Z0.2\nG1X10Y0E.5\nG1 X20 E-.5\nG91\nG1 X5 E.2\nG90\nG1 Z0.4\nG1 X0 E1\n');
  assert.deepEqual([relative.points.length / 6, relative.layers.length, relative.points[9]], [3, 2, 25]);

  // Halbkreis gegen den Uhrzeigersinn von (10,0) nach (-10,0): höchster Punkt oben
  for (const form of ['I-10 J0', 'R10']) {
    const { points } = parse(`M83\nG1 X10 Y0 Z0.2\nG3 X-10 Y0 ${form} E1\n`);
    const ys = [...points].filter((_, i) => i % 3 === 1);
    assert.ok(Math.max(...ys) > 9.8 && Math.min(...ys) > -0.01, form);
  }
  assert.throws(() => parse('G28\nG1 X10\n'), /Keine Druckbewegungen/);
});

test('mehrere Dateien auf einmal', async () => {
  const a = await upload('viele-a.gcode', 'G40\n');
  const b = await upload('viele-b.gcode', 'G41\n');
  const bulk = (json) => call('POST', '/api/files/bulk', { ids: [a.id, b.id], ...json });
  assert.deepEqual((await bulk({ action: 'move', folder: 'Viele/Neu' })).body, { done: 2, errors: [] });
  await bulk({ action: 'tag', tags: ['Rot', 'deko'] });
  await bulk({ action: 'untag', tags: ['rot'] });
  const file = (await call('GET', `/api/files/${a.id}`)).body;
  assert.deepEqual([file.folder, file.tags], ['Viele/Neu', ['deko']]);
  assert.equal((await bulk({ action: 'constructor' })).status, 400);
  assert.equal((await bulk({ action: 'move' })).status, 400);
  const mixed = (await bulk({ action: 'delete', ids: [a.id, 9999] })).body;
  assert.deepEqual([mixed.done, mixed.errors.length], [1, 1]);
});

test('Ordner umbenennen und löschen', async () => {
  const put = async (folder, name, text) => (await call('PUT', `/api/upload?${new URLSearchParams({ folder, name })}`, text)).body;
  const a = await put('Alt/Tief', 'ordner-a.gcode', 'G50\n');
  const near = await put('Altbau', 'ordner-b.gcode', 'G51\n');
  const rename = (folder, name) => call('PATCH', '/api/folders', { folder, name });
  assert.equal((await rename('Alt', 'Alt/Innen')).status, 400);
  assert.equal((await rename('Alt', 'Altbau')).status, 409);
  assert.equal((await rename('Alt', 'Neu/Platz')).body.folder, 'Neu/Platz');
  assert.equal((await call('GET', `/api/files/${a.id}`)).body.path, 'Neu/Platz/Tief/ordner-a.gcode');
  assert.equal((await call('GET', `/api/files/${near.id}`)).body.folder, 'Altbau');
  await access(path.join(dir, 'library', 'Neu', 'Platz', 'Tief', 'ordner-a.gcode'));
  assert.equal((await call('POST', '/api/scan')).body.moved, 0);
  assert.ok((await call('GET', '/api/meta')).body.folders.includes('Neu/Platz/Tief'));

  const remove = (folder) => call('DELETE', `/api/folders?${new URLSearchParams({ folder })}`);
  assert.equal((await remove('')).status, 400);
  assert.equal((await remove('../data')).status, 400);
  const foreign = path.join(dir, 'library', 'Neu', 'Platz', 'rechnung.txt');
  await writeFile(foreign, 'wichtig');
  const refused = await remove('Neu');
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /rechnung\.txt/);
  assert.equal((await call('GET', `/api/files/${a.id}`)).status, 200, 'nichts gelöscht');
  await rm(foreign);
  assert.equal((await remove('Neu')).body.removed, 1);
  await assert.rejects(access(path.join(dir, 'library', 'Neu')));
  assert.ok(!(await call('GET', '/api/meta')).body.folders.some((f) => f.startsWith('Neu')));
  assert.ok((await readdir(path.join(dir, 'data', 'trash'))).some((f) => f.endsWith('ordner-a.gcode')));
});

test('Warteschlange: Bedarf, Reihenfolge, Spule, erledigt', async () => {
  const file = async (name, minutes, grams) => (await upload(name, `; estimated printing time (normal mode) = ${minutes}m 0s\n; filament used [g] = ${grams}\n`)).id;
  const a = await file('warte-a.gcode', 30, 60);
  const b = await file('warte-b.gcode', 20, 50);
  const spool = (await call('POST', '/api/spools', { material: 'PLA', weight: 1000, remaining: 150 })).body.id;
  await call('POST', '/api/files/bulk', { action: 'queue', ids: [a, b] });
  const list = async () => (await call('GET', '/api/queue')).body;
  const [qa, qb] = await list();
  const patch = (q, json) => call('PATCH', `/api/queue/${q.id}`, json);
  await patch(qa, { count: 2, spool });
  await patch(qb, { spool });
  let now = await list();
  assert.deepEqual(now.map((q) => [q.minutes, q.grams, q.short]), [[60, 120, 0], [20, 50, 20]]);
  await patch(qb, { move: 'top' });
  now = await list();
  assert.deepEqual(now.map((q) => [q.id, q.short]), [[qb.id, 0], [qa.id, 20]]);
  assert.equal((await patch(qa, { count: 0 })).status, 400);
  assert.equal((await patch(qa, { spool: 9999 })).status, 404);

  assert.equal((await call('POST', `/api/queue/${qa.id}/done`)).status, 201);
  assert.equal((await list()).find((q) => q.id === qa.id).count, 1);
  assert.equal((await call('GET', `/api/spools/${spool}`)).body.remaining, 90);
  assert.equal((await call('GET', `/api/files/${a}`)).body.prints[0].minutes, 30);
  await call('POST', `/api/queue/${qa.id}/done`);
  await call('DELETE', `/api/files/${b}`);
  assert.deepEqual(await list(), []);
});

test('Papierkorb: Historie bleibt, zurückholen, endgültig löschen', async () => {
  const trash = async () => (await call('GET', '/api/trash')).body;
  await call('DELETE', '/api/trash');
  const put = async (text) => (await call('PUT', '/api/upload?folder=Kiste&name=wieder.gcode', text)).body;
  const { id } = await put('G60\n');
  const spool = (await call('POST', '/api/spools', { material: 'PLA', weight: 1000 })).body.id;
  const rest = async () => (await call('GET', `/api/spools/${spool}`)).body.remaining;
  await call('POST', `/api/files/${id}/prints`, { date: '2026-12-01', grams: 100, spool_id: spool });
  await call('PATCH', `/api/files/${id}`, { tags: ['nurhier'] });
  await call('POST', '/api/files/bulk', { action: 'queue', ids: [id] });
  assert.equal((await call('DELETE', `/api/files/${id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/files/${id}`)).status, 409);
  assert.deepEqual((await trash()).map((t) => [t.id, t.from, t.prints, t.available]), [[id, 'Kiste/wieder.gcode', 1, true]]);
  assert.ok(!(await call('GET', '/api/files')).body.some((f) => f.id === id));
  assert.ok(!(await call('GET', '/api/files?status=missing')).body.some((f) => f.id === id));
  assert.ok(!(await call('GET', '/api/meta')).body.tags.some((t) => t.tag === 'nurhier'));
  assert.ok(!(await call('GET', '/api/queue')).body.some((q) => q.file_id === id));
  assert.equal((await call('GET', '/api/prints')).body.filter((p) => p.file_id === id).length, 1);

  // gleicher Inhalt neu hochgeladen: eigener Eintrag, beim Zurückholen weicht der Name aus
  const again = await put('G60\n');
  assert.notEqual(again.id, id);
  await call('POST', '/api/scan');
  const back = (await call('POST', `/api/trash/${id}/restore`)).body;
  assert.deepEqual([back.path, back.tags, back.prints.length, back.missing], ['Kiste/wieder (2).gcode', ['nurhier'], 1, 0]);
  assert.equal((await call('POST', `/api/trash/${id}/restore`)).status, 404);
  assert.equal((await call('DELETE', `/api/trash/${id}`)).status, 404, 'nur aus dem Papierkorb');

  await call('DELETE', `/api/files/${id}`);
  assert.equal((await call('DELETE', '/api/trash')).body.removed, 1);
  assert.equal((await call('GET', `/api/files/${id}`)).status, 404);
  assert.equal(await rest(), 900, 'Filament bleibt verbraucht');
  assert.deepEqual((await readdir(path.join(dir, 'data', 'trash'))).filter((f) => f.endsWith('wieder.gcode')), []);
});

test('Herkunft: aus 3MF gelesen, gilt fürs Projekt, nur Weblinks', async () => {
  assert.deepEqual(parseOrigin('<model><metadata name="Designer">A &amp;amp; B</metadata><metadata name="License">CC BY</metadata><metadata name="CopyRight">[]</metadata>'),
    { designer: 'A & B', license: 'CC BY' });
  assert.deepEqual(parseOrigin('<metadata name="Designer">[]</metadata>'), {});
  const a = await upload('herkunft-a.gcode', 'G70\n');
  const b = await upload('herkunft-b.gcode', 'G71\n');
  await call('POST', `/api/files/${a.id}/project`, { file: b.id });
  const set = (origin) => call('PATCH', `/api/files/${a.id}`, { origin });
  assert.equal((await set({ url: 'javascript:alert(1)' })).status, 400);
  await set({ url: 'www.printables.com/model/1', creator: 'Mia', license: 'CC BY-NC' });
  assert.deepEqual((await call('GET', `/api/files/${b.id}`)).body.origin, { url: 'https://www.printables.com/model/1', creator: 'Mia', license: 'CC BY-NC' });
  assert.equal((await call('GET', '/api/files?q=mia')).body.length, 2);
});

test('Einkaufsliste: automatisch, von Hand, erledigt', async () => {
  const { id } = (await call('POST', '/api/spools', { material: 'PETG', weight: 1000, remaining: 500, shop: 1 })).body;
  const patch = async (json) => (await call('PATCH', `/api/spools/${id}`, json)).body.on_list;
  assert.equal(await patch({}), false);
  assert.equal(await patch({ shop: 1 }), true);
  assert.equal(await patch({ shop: 0 }), false);
  assert.equal(await patch({ remaining: 50 }), true, 'fast leer');
  assert.equal(await patch({ archived: true }), true, 'bleibt nach dem Archivieren');
  assert.equal(await patch({ shop: 0 }), false);
  assert.equal(await patch({ notes: 'x' }), false, 'bleibt erledigt');
});

test('Fotos je Spule: höchstens vier, löschen einzeln und mit der Spule', async () => {
  const photoDir = path.join(dir, 'data', 'photos');
  const before = (await readdir(photoDir)).length;
  const spool = (await call('POST', '/api/spools', { material: 'PLA', weight: 1000 })).body;
  assert.deepEqual(spool.photos, []);
  const add = (type, id = spool.id) => fetch(`${base}/api/spools/${id}/photos`, {
    method: 'PUT', headers: { 'x-druckregal': '1', 'content-type': type }, body: 'bild',
  }).then((r) => r.status);
  assert.equal(await add('image/svg+xml'), 415);
  assert.equal(await add('image/jpeg', 9999), 404);
  assert.deepEqual((await Promise.all([1, 2, 3, 4, 5, 6].map(() => add('image/jpeg')))).sort(), [201, 201, 201, 201, 409, 409]);
  assert.equal((await readdir(photoDir)).length, before + 4, 'abgelehnte Fotos bleiben nicht liegen');

  const { photos } = (await call('GET', '/api/spools')).body.find((s) => s.id === spool.id);
  assert.equal(photos.length, 4);
  const image = await fetch(`${base}/api/spool-photos/${photos[0]}`);
  assert.deepEqual([image.headers.get('content-type'), await image.text()], ['image/jpeg', 'bild']);
  assert.equal((await call('DELETE', `/api/spool-photos/${photos[3]}`)).status, 200);
  assert.equal((await call('GET', `/api/spool-photos/${photos[3]}`)).status, 404);
  assert.equal(await add('image/png'), 201);
  assert.ok(!photos.includes((await call('GET', `/api/spools/${spool.id}`)).body.photos[3]), 'Nummern werden nicht wiederverwendet');
  assert.equal((await call('PATCH', `/api/spools/${spool.id}`, { notes: 'x' })).body.photos.length, 4);
  await call('DELETE', `/api/spools/${spool.id}`);
  assert.equal((await readdir(photoDir)).length, before);
});

test('Fotos je Spule: Reihenfolge und Titelbild', async () => {
  const spool = (await call('POST', '/api/spools', { material: 'PLA', weight: 1000, price: 20, remaining: 700 })).body;
  const add = () => fetch(`${base}/api/spools/${spool.id}/photos`, {
    method: 'PUT', headers: { 'x-druckregal': '1', 'content-type': 'image/png' }, body: 'bild',
  }).then((r) => r.json()).then((r) => r.id);
  const [a, b, c] = [await add(), await add(), await add()];
  const sort = async (photos) => (await call('PATCH', `/api/spools/${spool.id}`, { photos })).body;
  const sorted = await sort([c, a, b]);
  assert.deepEqual([sorted.photos, sorted.remaining, sorted.price], [[c, a, b], 700, 20]);
  assert.deepEqual((await sort([b, 9999, 'x'])).photos, [b, c, a], 'Unbekanntes zählt nicht, der Rest behält seine Reihenfolge');
  const d = await add();
  assert.deepEqual((await call('GET', `/api/spools/${spool.id}`)).body.photos, [b, c, a, d], 'neue kommen nach hinten');
  await call('DELETE', `/api/spool-photos/${b}`);
  assert.equal((await call('GET', '/api/spools')).body.find((s) => s.id === spool.id).photos[0], c);
});

test('Trocknung: Erinnerung, Datum, Archiv', async () => {
  const ago = (days) => { const d = new Date(); d.setDate(d.getDate() - days); return d.toLocaleDateString('sv-SE'); };
  const made = (await call('POST', '/api/spools', { material: 'PETG', weight: 1000 })).body;
  assert.deepEqual([made.dried, made.dry_days, made.dry_next, made.dry_due], [null, null, null, false]);
  const patch = async (json) => call('PATCH', `/api/spools/${made.id}`, json);
  assert.equal((await patch({ dried: ago(40) })).body.dry_due, false, 'ohne Frist keine Erinnerung');
  assert.deepEqual([(await patch({ dry_days: 41 })).body.dry_due, (await patch({ dry_days: '40' })).body.dry_due], [false, true]);
  assert.equal((await patch({ archived: true })).body.dry_due, false);
  const done = (await patch({ archived: false, dried: ago(0) })).body;
  assert.deepEqual([done.dry_due, done.dry_days, done.dry_next], [false, 40, ago(-40)]);
  assert.equal((await patch({ dried: '', dry_days: 1 })).body.dry_next, ago(-1), 'nie getrocknet: ab dem Anlegen');
  assert.equal((await patch({ dry_days: '' })).body.dry_next, null);
  for (const bad of [{ dried: '2026-02-31' }, { dried: 'gestern' }, { dry_days: 0 }, { dry_days: 1.5 }, { dry_days: -3 }, { dry_days: 9999 }]) {
    assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
  }
});

test('Statistik', () => {
  assert.deepEqual([monthsOf('last', new Date(2026, 1, 28))[0], monthsOf('last', new Date(2026, 1, 28))[11]], ['2025-03', '2026-02']);
  assert.deepEqual([monthsOf('2025')[0], monthsOf('2025')[11]], ['2025-01', '2025-12']);
  const p = (result, material, cost) => ({ result, material, cost, grams: 10, minutes: null });
  const list = [p('ok', 'PLA', 1), p('fehler', 'PLA ', null), p('offen', '', 2)];
  const s = summarize(list);
  assert.deepEqual([s.count, s.grams, s.minutes, s.cost, s.rate, s.unpriced], [3, 30, 0, 3, 0.5, 1]);
  assert.equal(summarize([]).rate, null);
  assert.deepEqual(groupBy(list, 'material', 'ohne Angabe').map((g) => [g.name, g.count]), [['PLA', 2], ['ohne Angabe', 1]]);
});

test('alte Datenbank wird gesichert und umgestellt', async () => {
  const dataDir = path.join(dir, 'alt');
  await mkdir(dataDir);
  const old = new DatabaseSync(path.join(dataDir, 'druckregal.db'));
  old.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, folder TEXT NOT NULL,
      ext TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL, added INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0, thumb INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '');
    CREATE TABLE prints (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE, date TEXT NOT NULL,
      printer TEXT NOT NULL DEFAULT '', material TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '', grams REAL, minutes INTEGER,
      result TEXT NOT NULL DEFAULT 'ok', settings TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
    INSERT INTO files (path,name,folder,ext,size,mtime,hash,added,notes) VALUES ('a.stl','a.stl','','stl',1,1,'x',1,'wichtig');
    INSERT INTO prints (file_id, date) VALUES (1, '2026-01-01');`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const migrated = await createApp({ libraryDir: path.join(dir, 'altlib'), dataDir });
    assert.equal(migrated.db.prepare('SELECT notes FROM files').get().notes, 'wichtig');
    assert.equal(migrated.db.prepare('SELECT spool_id FROM prints').get().spool_id, null);
    migrated.db.close();
  }
  assert.ok((await readdir(dataDir)).includes('druckregal.db.vor-version-7'));
});
