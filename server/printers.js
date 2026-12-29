// Anbindung an Klipper (Moonraker), OctoPrint und Bambu Lab (LAN).
// Jeder Treiber kennt status(printer) und send(printer, job).
import { openAsBlob } from 'node:fs';
import { Client as FtpClient } from 'basic-ftp';
import mqtt from 'mqtt';
import { HttpError } from './library.js';

const fail = (message, status = 502) => { throw new HttpError(status, message); };
const round = (v) => (Number.isFinite(v) ? Math.round(v) : null);

async function request(printer, path, options = {}, timeout = 5000) {
  let res;
  try {
    res = await fetch(new URL(path, `${printer.host}/`), {
      ...options,
      headers: printer.secret ? { 'x-api-key': printer.secret } : {},
      redirect: 'error', // sonst könnte der API-Schlüssel an einen fremden Server gehen
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    fail('Drucker nicht erreichbar');
  }
  if (res.status === 401 || res.status === 403) fail('Drucker lehnt den API-Schlüssel ab');
  return res;
}

async function uploadForm(printer, path, job, fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set('file', await openAsBlob(job.file), job.name);
  const res = await request(printer, path, { method: 'POST', body: form }, 30 * 60_000);
  if (!res.ok) fail(`Drucker hat die Datei abgelehnt (Fehler ${res.status})`);
  return res.json().catch(() => ({}));
}

/* ---------- Klipper über Moonraker ---------- */

const KLIPPER_STATES = {
  standby: 'idle', complete: 'idle', cancelled: 'idle', printing: 'printing', paused: 'paused', error: 'error',
};

const klipper = {
  async status(printer) {
    const res = await request(printer, 'printer/objects/query?print_stats&virtual_sdcard&extruder&heater_bed');
    if (res.status === 503) return { state: 'error', message: 'Klipper ist nicht bereit' };
    if (!res.ok) fail(`Moonraker meldet Fehler ${res.status}`);
    const s = (await res.json()).result?.status ?? {};
    const state = KLIPPER_STATES[s.print_stats?.state] ?? 'error';
    const active = state === 'printing' || state === 'paused';
    const progress = s.virtual_sdcard?.progress ?? 0;
    const elapsed = s.print_stats?.print_duration ?? 0;
    return {
      state,
      file: active ? s.print_stats.filename : '',
      progress: active ? round(progress * 100) : null,
      minutesLeft: active && progress > 0.01 ? round((elapsed / progress - elapsed) / 60) : null,
      nozzle: round(s.extruder?.temperature),
      bed: round(s.heater_bed?.temperature),
    };
  },
  async send(printer, job) {
    const result = await uploadForm(printer, 'server/files/upload', job, { root: 'gcodes', print: String(job.start) });
    if (job.start && result.print_started === false) fail('Datei ist auf dem Drucker, der Druck wurde aber nicht gestartet');
  },
};

/* ---------- OctoPrint ---------- */

const octoprint = {
  async status(printer) {
    const [res, jobRes] = await Promise.all([request(printer, 'api/printer'), request(printer, 'api/job')]);
    if (res.status === 409) return { state: 'error', message: 'OctoPrint ist nicht mit dem Drucker verbunden' };
    if (!res.ok || !jobRes.ok) fail(`OctoPrint meldet Fehler ${res.ok ? jobRes.status : res.status}`);
    const { state: { flags = {} } = {}, temperature = {} } = await res.json();
    const { job, progress } = await jobRes.json();
    let state = 'error';
    if (flags.paused || flags.pausing) state = 'paused';
    else if (flags.printing || flags.cancelling || flags.resuming) state = 'printing';
    else if (flags.ready) state = 'idle';
    const active = state === 'printing' || state === 'paused';
    return {
      state,
      file: active ? job?.file?.name ?? '' : '',
      progress: active ? round(progress?.completion ?? Number.NaN) : null,
      minutesLeft: active && progress?.printTimeLeft != null ? round(progress.printTimeLeft / 60) : null,
      nozzle: round(temperature.tool0?.actual),
      bed: round(temperature.bed?.actual),
    };
  },
  async send(printer, job) {
    const result = await uploadForm(printer, 'api/files/local', job, { print: String(job.start) });
    if (job.start && result.effectivePrint === false) fail('Datei ist auf dem Drucker, der Druck wurde aber nicht gestartet');
  },
};

/* ---------- Bambu Lab: Status/Start über MQTT, Datei über FTPS ---------- */

const BAMBU_STATES = {
  IDLE: 'idle', FINISH: 'idle', FAILED: 'idle', PREPARE: 'printing', SLICING: 'printing', RUNNING: 'printing', PAUSE: 'paused',
};
const DEV_MODE_HINT = 'Bei neuer Firmware muss am Drucker der LAN-Modus mit Entwicklermodus aktiv sein.';

export function createBambu({ mqttPort = 8883, ftpPort = 990, timeout = 15_000, idleClose = 5 * 60_000 } = {}) {
  // Die Verbindung bleibt offen: Vollabfragen belasten die Drucker, laufende Änderungen kommen von selbst.
  const connections = new Map();

  function connect(printer) {
    const key = JSON.stringify([printer.host, printer.serial, printer.secret]);
    let c = connections.get(printer.id);
    if (c && c.key !== key) { close(printer.id); c = null; }
    if (!c) {
      const client = mqtt.connect({
        protocol: 'mqtts', host: printer.host, port: mqttPort, username: 'bblp', password: printer.secret,
        rejectUnauthorized: false, // die Drucker nutzen selbst signierte Zertifikate
        connectTimeout: timeout, reconnectPeriod: 5000,
      });
      c = { key, client, state: {}, error: '', listeners: new Set() };
      const conn = c;
      client.on('connect', () => {
        conn.error = '';
        client.subscribe(`device/${printer.serial}/report`, (err) => {
          if (err) conn.error = 'Seriennummer wird vom Drucker nicht akzeptiert';
          else publish(conn, printer, { pushing: { sequence_id: '0', command: 'pushall', version: 1, push_target: 1 } });
        });
      });
      client.on('message', (topic, payload) => {
        let print;
        try { ({ print } = JSON.parse(payload.toString())); } catch { return; }
        if (!print) return;
        if (print.command === 'push_status') Object.assign(conn.state, print);
        for (const listener of conn.listeners) listener(print);
      });
      client.on('close', () => { conn.state = {}; });
      client.on('error', (err) => {
        conn.error = err.code === 4 || err.code === 5 ? 'Drucker lehnt den Zugangscode ab' : 'Drucker nicht erreichbar';
        for (const listener of conn.listeners) listener(null);
      });
      connections.set(printer.id, c);
    }
    clearTimeout(c.timer);
    c.timer = setTimeout(() => close(printer.id), idleClose);
    c.timer.unref();
    return c;
  }

  function publish(c, printer, message) {
    c.client.publish(`device/${printer.serial}/request`, JSON.stringify(message));
  }

  function close(id) {
    const c = connections.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    c.client.end(true);
    connections.delete(id);
  }

  // Wartet, bis check(meldung) etwas liefert. Bei Zeitüberschreitung undefined.
  function waitFor(c, check, ms) {
    return new Promise((resolve) => {
      const done = (value) => { clearTimeout(timer); c.listeners.delete(listener); resolve(value); };
      const listener = (print) => { const value = check(print); if (value !== undefined) done(value); };
      const timer = setTimeout(() => done(undefined), ms);
      c.listeners.add(listener);
    });
  }

  async function ready(printer) {
    const c = connect(printer);
    if (!c.state.gcode_state) {
      await waitFor(c, () => (c.state.gcode_state || c.error ? true : undefined), Math.min(timeout, 8000));
    }
    if (!c.state.gcode_state) fail(c.error || 'Drucker antwortet nicht. IP-Adresse und Seriennummer prüfen.');
    return c;
  }

  async function status(printer) {
    const s = (await ready(printer)).state;
    const state = BAMBU_STATES[s.gcode_state] ?? 'error';
    const active = state === 'printing' || state === 'paused';
    return {
      state,
      file: active ? s.subtask_name || s.gcode_file || '' : '',
      progress: active ? s.mc_percent ?? null : null,
      minutesLeft: active ? s.mc_remaining_time ?? null : null,
      nozzle: round(s.nozzle_temper),
      bed: round(s.bed_temper),
    };
  }

  async function upload(printer, job, name) {
    const ftp = new FtpClient(60_000);
    try {
      await ftp.access({
        host: printer.host, port: ftpPort, user: 'bblp', password: printer.secret,
        secure: 'implicit', secureOptions: { rejectUnauthorized: false },
      });
      await ftp.uploadFrom(job.file, name);
    } catch (err) {
      console.error(`Bambu-Upload: ${err.message}`);
      fail('Übertragung fehlgeschlagen. Steckt eine SD-Karte im Drucker, und stimmt der Zugangscode?');
    } finally {
      ftp.close();
    }
  }

  async function send(printer, job) {
    // Der Drucker nimmt nur gesliced 3MF an, am sichersten mit einfachem ASCII-Namen.
    const stem = job.name.replace(/(\.gcode)?\.3mf$/i, '').normalize('NFKD').replace(/[^\w.-]+/g, '_');
    const name = `${stem}.gcode.3mf`;
    await upload(printer, job, name);
    if (!job.start) return;

    const c = await ready(printer);
    const sequence = String(Date.now() % 1_000_000_000);
    const answer = waitFor(c, (print) => {
      if (!print) return undefined;
      if (print.command === 'project_file' && String(print.sequence_id) === sequence && print.result) {
        return String(print.result).toLowerCase() === 'success' ? { ok: true } : { ok: false, reason: print.reason };
      }
      if (['PREPARE', 'RUNNING'].includes(print.gcode_state)) return { ok: true };
      return undefined;
    }, timeout);
    publish(c, printer, {
      print: {
        sequence_id: sequence,
        command: 'project_file',
        param: `Metadata/plate_${job.plate}.gcode`,
        url: `ftp:///${name}`,
        file: name,
        md5: '',
        subtask_name: stem,
        project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
        bed_type: 'auto',
        timelapse: false,
        bed_leveling: true,
        bed_levelling: true, // je nach Firmware andere Schreibweise
        flow_cali: false,
        vibration_cali: true,
        layer_inspect: false,
        use_ams: job.ams.length > 0,
        ams_mapping: job.ams,
      },
    });
    const result = await answer;
    if (!result) fail(`Datei ist auf dem Drucker, der Start wurde aber nicht bestätigt. Bitte am Drucker nachsehen. ${DEV_MODE_HINT}`);
    if (!result.ok) fail(`Datei ist auf dem Drucker, der Start wurde aber abgelehnt${result.reason ? ` (${result.reason})` : ''}. ${DEV_MODE_HINT}`);
  }

  return { status, send, close, closeAll: () => [...connections.keys()].forEach(close) };
}

export const createDrivers = (bambuOptions) => ({ klipper, octoprint, bambu: createBambu(bambuOptions) });

/* ---------- Eingaben prüfen ---------- */

export function printerFields(body, old) {
  const text = (v) => String(v ?? '').trim();
  const type = old ? old.type : text(body.type);
  if (!['bambu', 'klipper', 'octoprint'].includes(type)) fail('Unbekannter Druckertyp', 400);
  const name = text(body.name ?? old?.name).slice(0, 100);
  if (!name) fail('Name fehlt', 400);

  let host = text(body.host ?? old?.host);
  if (type === 'bambu') {
    if (!/^[\w.-]+$/.test(host)) fail('IP-Adresse fehlt oder ist ungültig', 400);
  } else {
    let url;
    try { url = new URL(/^https?:\/\//i.test(host) ? host : `http://${host}`); } catch { fail('Adresse ist ungültig', 400); }
    if (url.username || url.password) fail('Bitte keine Zugangsdaten in die Adresse schreiben', 400);
    host = url.origin + url.pathname;
    while (host.endsWith('/')) host = host.slice(0, -1);
  }

  const serial = type === 'bambu' ? text(body.serial ?? old?.serial).toUpperCase() : '';
  if (type === 'bambu' && !/^[A-Z0-9]{8,30}$/.test(serial)) fail('Seriennummer fehlt oder ist ungültig', 400);

  let secret = text(body.secret);
  if (!secret && old?.secret) {
    // Sonst ließe sich der gespeicherte Schlüssel an eine fremde Adresse umleiten.
    if (host !== old.host) fail('Bei neuer Adresse bitte auch den Schlüssel neu eingeben', 400);
    secret = old.secret;
  }
  if (!secret && type !== 'klipper') fail(type === 'bambu' ? 'Zugangscode fehlt' : 'API-Schlüssel fehlt', 400);
  return { name, type, host, serial, secret };
}

export function amsSlots(value) {
  if (!Array.isArray(value)) return [];
  if (value.length > 16) fail('Zu viele AMS-Fächer', 400);
  return value.map((v) => {
    const slot = Number(v);
    if (!Number.isInteger(slot) || slot < 0 || slot > 16) fail('AMS-Fächer müssen Zahlen von 1 bis 16 sein (0 = unbenutzt)', 400);
    return slot - 1; // Anzeige ab 1, der Drucker zählt ab 0; -1 = unbenutzt
  });
}
