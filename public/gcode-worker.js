// Liest eine G-Code-Datei im Hintergrund, damit die Oberfläche bedienbar bleibt.
import { createParser } from './gcode.js';

self.onmessage = async ({ data: url }) => {
  try {
    const res = await fetch(url).catch(() => null);
    if (!res) return self.postMessage({ offline: true });
    if (!res.ok) throw new Error('Datei nicht lesbar');
    const parser = createParser();
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) parser.push(part.value);
    const result = parser.finish();
    self.postMessage(result, [result.points.buffer, result.colors.buffer]);
  } catch (err) {
    self.postMessage({ error: err.message });
  }
};
