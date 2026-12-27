import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { createModelParser, parse3mf } from '../public/threemf.js';

function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(text.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, ...central, end]));
}

const mesh = '<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex y="2e0" x="0" z=\'-1.5\' /></vertices>'
  + '<triangles><triangle v1="0" v2="1" v3="2" paint_color="4"/></triangles></mesh>';

test('3MF: Teile aus anderer Datei, verschachtelte Lage, Einheit', async () => {
  const { meshes } = await parse3mf(zip({
    '3D/3dmodel.model': `<model unit="centimeter"><!-- <object id="9"> --><resources><object id="5" name="a>b" type="model"><components>
      <component p:path="/3D/Objects/teil.model" objectid="1" transform="2 0 0 0 2 0 0 0 2 1 0 0"/></components></object></resources>
      <build><item objectid="5" transform="0 1 0 -1 0 0 0 0 1 10 0 0"/><item objectid="5"/></build></model>`,
    '3D/Objects/teil.model': `<model><resources><object id="1">${mesh}</object></resources></model>`,
  }));
  assert.equal(meshes.length, 1);
  assert.deepEqual([...meshes[0].points], [0, 0, 0, 1, 0, 0, 0, 2, -1.5]);
  assert.deepEqual([...meshes[0].index], [0, 1, 2]);
  // erst verdoppelt und um 1 verschoben, dann gedreht und um 10 verschoben, dann cm in mm
  assert.deepEqual(meshes[0].transforms.map((t) => t.map((v) => v + 0)), [
    [0, 20, 0, -20, 0, 0, 0, 0, 20, 100, 10, 0], [20, 0, 0, 0, 20, 0, 0, 0, 20, 10, 0, 0]]);
});

test('3MF: beliebig zerteilter Text, Farben, kaputte Datei', async () => {
  const text = `<?xml version="1.0"?><!-- a > b --><model><resources><object name="x>y" id="1">${mesh}</object></resources><build><item objectid="1"/></build></model>`;
  const parser = createModelParser();
  for (const c of text) parser.push(c);
  const model = parser.finish();
  assert.deepEqual([model.objects.get('1').points.length, model.objects.get('1').index.length, model.items.length], [9, 3, 1]);
  const colored = await parse3mf(zip({ '3D/3dmodel.model': '<model><resources><m:colorgroup id="1"/></resources></model>' }));
  assert.deepEqual(colored, { colored: true });
  await assert.rejects(parse3mf(new Uint8Array(100)), /beschädigt/);
});
