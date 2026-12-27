// Liest die Geometrie einer 3MF-Datei stückweise. Der Lader von three.js baut das ganze XML im Speicher auf
// und blockiert bei Millionen Dreiecken die Seite. Ohne DOM, läuft im Worker und in den Tests.

const UNITS = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const COLORS = new Set(['basematerials', 'colorgroup', 'texture2dgroup']);

// Zahlenliste mit fester Bauart, die beim Füllen wächst
function numbers(Type) {
  let data = new Type(3072);
  let length = 0;
  return {
    push3(a, b, c) {
      if (length + 3 > data.length) {
        const bigger = new Type(data.length * 2);
        bigger.set(data);
        data = bigger;
      }
      data[length++] = a; data[length++] = b; data[length++] = c;
    },
    done: () => data.slice(0, length),
  };
}

const patterns = new Map();
function attr(tag, name) {
  if (!patterns.has(name)) patterns.set(name, new RegExp(`\\s(?:[\\w-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  const m = patterns.get(name).exec(tag);
  return m ? m[1] ?? m[2] : null;
}

function transformOf(tag) {
  const values = attr(tag, 'transform')?.trim().split(/\s+/).map(Number);
  return values?.length === 12 && values.every(Number.isFinite) ? values : IDENTITY;
}

const openQuote = (tag) => ((tag.match(/"/g)?.length ?? 0) % 2) === 1;

// Eine .model-Datei: push(text) beliebig oft, dann finish()
export function createModelParser() {
  const model = { unit: 1, objects: new Map(), items: [], colored: false };
  let rest = '';
  let object = null;

  function handle(tag) {
    if (tag.startsWith('<vertex ')) {
      const m = /^<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/.exec(tag);
      if (m) object?.points.push3(+m[1], +m[2], +m[3]);
      else object?.points.push3(+attr(tag, 'x'), +attr(tag, 'y'), +attr(tag, 'z'));
      return;
    }
    if (tag.startsWith('<triangle ')) {
      const m = /^<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"/.exec(tag);
      if (m) object?.index.push3(+m[1], +m[2], +m[3]);
      else object?.index.push3(+attr(tag, 'v1'), +attr(tag, 'v2'), +attr(tag, 'v3'));
      return;
    }
    const name = /^<\/?(?:[\w-]+:)?([\w-]+)/.exec(tag)?.[1];
    if (tag[1] === '/') {
      if (name === 'object' && object) {
        model.objects.set(object.id, { points: object.points.done(), index: object.index.done(), components: object.components });
        object = null;
      }
    } else if (name === 'vertex' || name === 'triangle') { // mit Präfix oder Zeilenumbruch geschrieben
      handle(tag.replace(/^<(?:[\w-]+:)?([\w-]+)\s+/, '<$1 '));
    } else if (name === 'model') model.unit = UNITS[attr(tag, 'unit')] ?? 1;
    else if (name === 'object') object = { id: attr(tag, 'id'), points: numbers(Float32Array), index: numbers(Uint32Array), components: [] };
    else if (name === 'component') object?.components.push({ id: attr(tag, 'objectid'), path: attr(tag, 'path'), transform: transformOf(tag) });
    else if (name === 'item') model.items.push({ id: attr(tag, 'objectid'), path: attr(tag, 'path'), transform: transformOf(tag) });
    else if (COLORS.has(name)) model.colored = true;
  }

  return {
    push(text) {
      const buf = rest + text;
      let pos = 0;
      for (;;) {
        const start = buf.indexOf('<', pos);
        if (start < 0) { pos = buf.length; break; }
        pos = start;
        if (buf.startsWith('<!', start) || buf.length - start < 4) {
          const comment = buf.startsWith('<!--', start);
          const end = buf.length - start < 4 ? -1 : buf.indexOf(comment ? '-->' : '>', start + (comment ? 4 : 2));
          if (end < 0) break;
          pos = end + (comment ? 3 : 1);
          continue;
        }
        let end = buf.indexOf('>', start);
        // ">" darf in Attributen vorkommen, etwa im Namen eines Objekts
        while (end >= 0 && openQuote(buf.slice(start, end))) end = buf.indexOf('>', end + 1);
        if (end < 0) break;
        handle(buf.slice(start, end + 1));
        pos = end + 1;
      }
      rest = buf.slice(pos);
    },
    finish: () => model,
  };
}

function modelEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Die 3MF-Datei ist beschädigt');
  const entries = new Map();
  let p = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i--) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) throw new Error('Die 3MF-Datei ist beschädigt');
    const nameLength = view.getUint16(p + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLength));
    if (/\.model$/i.test(name)) {
      const offset = view.getUint32(p + 42, true);
      const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
      entries.set(`/${name}`.replace(/^\/+/, '/').toLowerCase(), {
        method: view.getUint16(p + 10, true), size: view.getUint32(p + 24, true),
        data: bytes.subarray(start, start + view.getUint32(p + 20, true)),
      });
    }
    p += 46 + nameLength + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return entries;
}

async function parseEntry({ method, data }) {
  if (method !== 0 && method !== 8) throw new Error('Unbekannte Komprimierung in der 3MF-Datei');
  const parser = createModelParser();
  let stream = new Blob([data]).stream();
  if (method === 8) stream = stream.pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) parser.push(part.value);
  return parser.finish();
}

// erst a, dann b; 3MF schreibt die Matrix zeilenweise, die Verschiebung steht hinten
function combine(a, b) {
  const out = [];
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      out.push(a[row * 3] * b[col] + a[row * 3 + 1] * b[3 + col] + a[row * 3 + 2] * b[6 + col] + (row === 3 ? b[9 + col] : 0));
    }
  }
  return out;
}

const SMALL = 20 * 1024 * 1024; // entpackt; bis hierhin ist der Lader von three.js schnell genug

// Ergebnis: { meshes: [{ points, index, transforms }] } oder { colored: true }, wenn der farbige Lader ran soll
export async function parse3mf(bytes) {
  const entries = modelEntries(bytes);
  const rootPath = entries.has('/3d/3dmodel.model') ? '/3d/3dmodel.model' : [...entries.keys()][0];
  if (!rootPath) throw new Error('In der 3MF-Datei steckt kein Modell');
  const small = [...entries.values()].reduce((sum, e) => sum + e.size, 0) <= SMALL;

  const models = new Map();
  for (const [path, entry] of entries) {
    const model = await parseEntry(entry);
    if (model.colored && small) return { colored: true };
    models.set(path, model);
  }

  const meshes = new Map();
  const place = (path, id, transform, depth) => {
    const object = models.get(path)?.objects.get(id);
    if (!object || depth > 20) return;
    if (object.index.length) {
      if (!meshes.has(object)) meshes.set(object, { points: object.points, index: object.index, transforms: [] });
      meshes.get(object).transforms.push(transform);
    }
    for (const c of object.components) place(c.path?.toLowerCase() ?? path, c.id, combine(c.transform, transform), depth + 1);
  };
  const root = models.get(rootPath);
  const scale = [root.unit, 0, 0, 0, root.unit, 0, 0, 0, root.unit, 0, 0, 0];
  for (const item of root.items) place(item.path?.toLowerCase() ?? rootPath, item.id, combine(item.transform, scale), 0);
  return { meshes: [...meshes.values()] };
}
