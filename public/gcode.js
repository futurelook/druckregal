// Liest G-Code stückweise ein und sammelt alle Bewegungen, bei denen Material austritt.
// Ohne Abhängigkeiten, damit es im Web Worker und in den Tests läuft.

const MAX_SEGMENTS = 8_000_000;
// Farben im linearen Farbraum, wie three.js sie für Eckpunkte erwartet
const COLOR = [207, 43, 1];
const HELPER = [49, 68, 98]; // Stützen, Skirt, Brim
const LIGHT = [0.35, -0.94];

const LAYER = /^;\s*(LAYER:|LAYER_CHANGE|CHANGE_LAYER|layer num)/i;
const TYPE = /^;\s*(?:TYPE|FEATURE):\s*(.*)/i;
const HELPERS = /support|skirt|brim|prime|wipe tower/i;

export function createParser() {
  let points = new Float32Array(6 * 65536);
  let colors = new Uint8Array(6 * 65536);
  let count = 0; // Strecken
  let layers = []; // { z, start }
  let rest = '';

  const pos = { x: 0, y: 0, z: 0, e: 0 };
  let relative = false;
  let relativeE = false;
  let helper = false;
  let custom = false; // Start-/Endcode, z. B. die Reinigungslinie
  let marked = false; // Datei enthält Schichtmarken
  let newLayer = true;

  function add(x1, y1, z1, x2, y2, z2) {
    if (count === MAX_SEGMENTS) throw new Error('Die Datei ist für die Vorschau zu groß');
    const at = count * 6;
    if (at === points.length) {
      const [p, c] = [points, colors];
      points = new Float32Array(at * 2);
      points.set(p);
      colors = new Uint8Array(at * 2);
      colors.set(c);
    }
    const last = layers.at(-1);
    if (!last || (marked ? newLayer : Math.abs(z2 - last.z) > 0.02)) layers.push({ z: z2, start: count });
    newLayer = false;

    points.set([x1, y1, z1, x2, y2, z2], at);
    // Linien haben keine Beleuchtung: Helligkeit nach Richtung lässt Wände räumlich wirken.
    const dx = x2 - x1;
    const dy = y2 - y1;
    const shade = 0.45 + 0.55 * Math.abs((dy * LIGHT[0] - dx * LIGHT[1]) / (Math.hypot(dx, dy) || 1));
    const base = helper ? HELPER : COLOR;
    for (let i = 0; i < 6; i++) colors[at + i] = base[i % 3] * shade;
    count++;
  }

  function arc(clockwise, end, { I, J, R }) {
    let cx;
    let cy;
    if (R !== undefined) {
      const dx = end.x - pos.x;
      const dy = end.y - pos.y;
      const d = Math.hypot(dx, dy);
      if (!d) return;
      const h = Math.sqrt(Math.max(0, R * R - (d * d) / 4)) * (clockwise === R > 0 ? -1 : 1);
      cx = (pos.x + end.x) / 2 - (dy / d) * h;
      cy = (pos.y + end.y) / 2 + (dx / d) * h;
    } else {
      cx = pos.x + (I ?? 0);
      cy = pos.y + (J ?? 0);
    }
    const radius = Math.hypot(pos.x - cx, pos.y - cy);
    const from = Math.atan2(pos.y - cy, pos.x - cx);
    let sweep = Math.atan2(end.y - cy, end.x - cx) - from;
    if (clockwise && sweep >= -1e-6) sweep -= 2 * Math.PI;
    if (!clockwise && sweep <= 1e-6) sweep += 2 * Math.PI;
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / 0.2));
    let [x, y, z] = [pos.x, pos.y, pos.z];
    for (let i = 1; i <= steps; i++) {
      const a = from + (sweep * i) / steps;
      const nx = i === steps ? end.x : cx + radius * Math.cos(a);
      const ny = i === steps ? end.y : cy + radius * Math.sin(a);
      const nz = pos.z + ((end.z - pos.z) * i) / steps;
      add(x, y, z, nx, ny, nz);
      [x, y, z] = [nx, ny, nz];
    }
  }

  function comment(line) {
    if (LAYER.test(line)) {
      if (!marked) {
        // Alles vor der ersten Marke war Startcode.
        marked = true;
        count = 0;
        layers = [];
      }
      newLayer = true;
      return;
    }
    const type = TYPE.exec(line)?.[1];
    if (type !== undefined) {
      helper = HELPERS.test(type);
      custom = /^custom/i.test(type);
    }
  }

  function line(text) {
    text = text.trim();
    if (!text) return;
    if (text[0] === ';') return comment(text);
    const command = /^(?:N\d+\s*)?([GM])(\d+)(?![\d.])/i.exec(text);
    if (!command) return;
    const code = command[1].toUpperCase() + Number(command[2]); // G01 = G1
    if (code === 'G90') relative = false;
    else if (code === 'G91') relative = true;
    else if (code === 'M82') relativeE = false;
    else if (code === 'M83') relativeE = true;
    if (!['G0', 'G1', 'G2', 'G3', 'G92'].includes(code)) return;

    const semicolon = text.indexOf(';');
    const words = {};
    for (const [, key, value] of text.slice(command[0].length, semicolon < 0 ? undefined : semicolon)
      .matchAll(/([XYZEIJR])\s*([-+]?(?:\d+\.?\d*|\.\d+))/gi)) words[key.toUpperCase()] = Number(value);

    if (code === 'G92') {
      for (const axis of ['x', 'y', 'z', 'e']) pos[axis] = words[axis.toUpperCase()] ?? pos[axis];
      return;
    }
    const target = (axis, value) => (value === undefined ? pos[axis] : relative ? pos[axis] + value : value);
    const end = { x: target('x', words.X), y: target('y', words.Y), z: target('z', words.Z) };
    const fed = words.E === undefined ? 0 : relativeE ? words.E : words.E - pos.e;
    const isArc = code === 'G2' || code === 'G3';
    if (fed > 0 && !custom && (isArc || end.x !== pos.x || end.y !== pos.y)) {
      if (isArc) arc(code === 'G2', end, words);
      else add(pos.x, pos.y, pos.z, end.x, end.y, end.z);
    }
    Object.assign(pos, end);
    if (words.E !== undefined) pos.e = relativeE ? pos.e + words.E : words.E;
  }

  return {
    push(text) {
      rest += text;
      let from = 0;
      for (let to = rest.indexOf('\n'); to >= 0; to = rest.indexOf('\n', from)) {
        line(rest.slice(from, to));
        from = to + 1;
      }
      rest = rest.slice(from);
    },
    finish() {
      line(rest);
      rest = '';
      if (!count) throw new Error('Keine Druckbewegungen gefunden');
      return { points: points.slice(0, count * 6), colors: colors.slice(0, count * 6), layers };
    },
  };
}
