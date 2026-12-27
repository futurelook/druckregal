// Liest eine 3MF-Datei im Hintergrund, damit die Oberfläche bedienbar bleibt.
import { parse3mf } from './threemf.js';

self.onmessage = async ({ data: url }) => {
  try {
    const res = await fetch(url).catch(() => null);
    if (!res) return self.postMessage({ offline: true });
    if (!res.ok) throw new Error('Datei nicht lesbar');
    const result = await parse3mf(new Uint8Array(await res.arrayBuffer()));
    self.postMessage(result, (result.meshes ?? []).flatMap((m) => [m.points.buffer, m.index.buffer]));
  } catch (err) {
    self.postMessage({ error: err.message });
  }
};
