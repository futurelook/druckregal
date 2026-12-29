// Spulenetikett mit QR-Code. Der Code öffnet die Spule in Druckregal.
import qrcode from 'qrcode-generator';

const SVG = 'http://www.w3.org/2000/svg';

export const spoolLink = (base, id) => `${base}/#spule-${id}`;
export const isLocal = (base) => /^https?:\/\/(localhost|127\.|\[::1\])/i.test(base);

export function cleanBase(text) {
  const value = text.trim();
  if (!value) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    let base = url.origin + url.pathname;
    while (base.endsWith('/')) base = base.slice(0, -1);
    return base;
  } catch {
    return '';
  }
}

// Zeilen des Codes als SVG-Pfad; ringsum 4 Felder Rand, sonst erkennen ihn Scanner schlecht.
export function qrPath(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  let path = '';
  for (let y = 0; y < count; y++) {
    for (let x = 0; x < count; x++) if (qr.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  }
  return { path, size: count + 8 };
}

export function qrSvg(text) {
  const { path, size } = qrPath(text);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('class', 'qr');
  const back = document.createElementNS(SVG, 'rect');
  back.setAttribute('width', size);
  back.setAttribute('height', size);
  back.setAttribute('fill', '#fff');
  const dark = document.createElementNS(SVG, 'path');
  dark.setAttribute('d', path);
  dark.setAttribute('fill', '#000');
  svg.append(back, dark);
  return svg;
}
