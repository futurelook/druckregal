import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 8080);
const scanMinutes = Number(process.env.SCAN_MINUTES ?? 10);

// Startet server.js die App, kann sie sich nach einem Update neu starten lassen.
const managed = process.connected === true;
const { server, db, library, backup, updates } = await createApp({
  libraryDir: process.env.LIBRARY_DIR ?? './library',
  dataDir: process.env.DATA_DIR ?? './data',
  password: process.env.APP_PASSWORD ?? '',
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 1024),
  update: {
    api: process.env.UPDATE_API || undefined,
    canRestart: managed,
    result: process.env.UPDATE_RESULT ? JSON.parse(process.env.UPDATE_RESULT) : null,
    restart: (plan) => process.send({ install: plan }, () => {
      server.closeAllConnections();
      db.close();
      process.exit(0);
    }),
  },
});

const scan = () => library.scan()
  .then((r) => console.log(`Scan: ${r.total} Dateien, ${r.added} neu, ${r.missing} fehlen`))
  .catch((err) => console.error(`Scan fehlgeschlagen: ${err.message}`));

server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
  console.log(`Druckregal läuft auf http://localhost:${port}`);
  if (managed) process.send({ ready: true });
  scan();
  // Einmal täglich; war das Ziel nicht erreichbar, alle 30 Minuten ein neuer Versuch.
  const daily = () => backup.daily().catch((err) => console.error(`Backup fehlgeschlagen: ${err.message}`));
  setTimeout(daily, 60_000);
  setInterval(daily, 30 * 60_000);
  const lookForUpdate = () => updates.daily().catch((err) => console.error(`Update-Prüfung: ${err.message}`));
  setTimeout(lookForUpdate, 10_000);
  setInterval(lookForUpdate, 30 * 60_000);
  if (scanMinutes > 0) setInterval(scan, scanMinutes * 60_000);
});

process.on('SIGTERM', () => process.exit(0));
process.on('disconnect', () => process.exit(0)); // server.js wurde beendet
