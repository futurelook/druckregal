// Austausch der Programmdateien. Arbeitsordner ist .update/: new = neue, old = bisherige Dateien.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const workDir = (root) => path.join(root, '.update');
const planFile = (root) => path.join(workDir(root), 'plan.json');

// Virenscanner und OneDrive halten Dateien unter Windows manchmal kurz fest.
async function move(from, to) {
  for (let attempt = 1; ; attempt++) {
    try { return await rename(from, to); } catch (err) {
      if (attempt >= 15 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

// plan: { version, items: ['public', …], db, dbCopy }
export async function swap(root, plan) {
  const old = path.join(workDir(root), 'old');
  await rm(old, { recursive: true, force: true });
  await mkdir(old, { recursive: true });
  await writeFile(planFile(root), JSON.stringify(plan));
  for (const item of plan.items) {
    if (existsSync(path.join(root, item))) await move(path.join(root, item), path.join(old, item));
    await move(path.join(workDir(root), 'new', item), path.join(root, item));
  }
}

export async function rollback(root, plan) {
  const old = path.join(workDir(root), 'old');
  for (const item of plan.items) {
    if (!existsSync(path.join(old, item))) continue;
    await rm(path.join(root, item), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    await move(path.join(old, item), path.join(root, item));
  }
  // Die neue Version kann die Datenbank schon umgestellt haben.
  if (existsSync(plan.dbCopy)) {
    for (const end of ['-wal', '-shm']) await rm(plan.db + end, { force: true });
    await copyFile(plan.dbCopy, plan.db);
  }
  await cleanUp(root);
}

export async function pendingPlan(root) {
  try { return JSON.parse(await readFile(planFile(root), 'utf8')); } catch { return null; }
}

export async function cleanUp(root) {
  await rm(planFile(root), { force: true }); // zuerst: ohne Plan gilt das Update als abgeschlossen
  await rm(workDir(root), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
