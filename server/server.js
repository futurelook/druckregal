// Startet die App (main.js) und tauscht nach einem Update die Programmdateien aus, während sie steht.
// Meldet sich die neue Version nicht, kommt die alte zurück. Die Nachrichten zwischen main.js und dieser
// Datei müssen über Versionen hinweg gleich bleiben: Nach einem Update läuft hier noch die alte Fassung.
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanUp, pendingPlan, rollback, swap } from './swap.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const READY_MS = Number(process.env.UPDATE_READY_MS ?? 120_000);
let child;

function run(result, trial) {
  let ready = false;
  let next = null;
  child = fork(path.join(root, 'server', 'main.js'), { env: { ...process.env, UPDATE_RESULT: result ? JSON.stringify(result) : '' } });
  const timer = trial && setTimeout(() => child.kill('SIGKILL'), READY_MS);
  child.on('message', (message) => {
    if (message.ready) {
      ready = true;
      clearTimeout(timer);
      if (trial) cleanUp(root).catch((err) => console.error(`Aufräumen nach dem Update: ${err.message}`));
    }
    if (message.install) next = message.install;
  });
  child.on('exit', (code) => {
    clearTimeout(timer);
    finished({ code, ready, next, trial }).catch((err) => { console.error(err); process.exit(1); });
  });
}

async function finished({ code, ready, next, trial }) {
  if (trial && !ready) {
    console.error(`Version ${trial.version} startet nicht, die vorherige kommt zurück`);
    await rollback(root, trial);
    return run({ ok: false, version: trial.version, error: 'Die neue Version ist nicht gestartet. Die vorherige läuft wieder.' });
  }
  if (!next) process.exit(code ?? 0);
  try {
    await swap(root, next);
  } catch (err) {
    console.error(`Update fehlgeschlagen: ${err.message}`);
    await rollback(root, next);
    return run({ ok: false, version: next.version, error: `Die Programmdateien ließen sich nicht austauschen (${err.code ?? err.message}). Die vorherige Version läuft weiter.` });
  }
  run({ ok: true, version: next.version }, next);
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child?.kill(signal));

const interrupted = await pendingPlan(root); // Strom weg mitten im Update
if (interrupted) await rollback(root, interrupted);
run(interrupted && { ok: false, version: interrupted.version, error: 'Das Update wurde unterbrochen. Die vorherige Version läuft wieder.' });
