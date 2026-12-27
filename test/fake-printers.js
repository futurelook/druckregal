// Simulierte Drucker für die Tests: Moonraker, OctoPrint und Bambu (MQTT + FTPS).
import { readFileSync } from 'node:fs';
import http from 'node:http';
import tls from 'node:tls';
import { Aedes } from 'aedes';

const pem = (name) => readFileSync(new URL(`./fixtures/${name}.pem`, import.meta.url));
const certs = { key: pem('test-key'), cert: pem('test-cert') };
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function fakeHttp(key, handler) {
  const uploads = [];
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const body = await new Response(req).arrayBuffer();
    if (key && req.headers['x-api-key'] !== key) return reply(403, {});
    if (req.method === 'POST') {
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      uploads.push({ url: req.url, name: form.get('file').name, text: await form.get('file').text(), print: form.get('print'), root: form.get('root') });
    }
    handler(req, reply);
  });
  const port = await listen(server);
  return { uploads, host: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

export async function fakeMoonraker() {
  const state = { value: 'standby' };
  const fake = await fakeHttp('', (req, reply) => {
    if (req.method === 'POST') return reply(201, { print_started: true });
    reply(200, { result: { status: {
      print_stats: { state: state.value, filename: 'alt.gcode', print_duration: 600 }, virtual_sdcard: { progress: 0.25 },
      extruder: { temperature: 210.4 }, heater_bed: { temperature: 60.2 },
    } } });
  });
  return Object.assign(fake, { state });
}

export const fakeOctoprint = (key) => fakeHttp(key, (req, reply) => {
  if (req.method === 'POST') return reply(201, { done: true, effectivePrint: true });
  if (req.url.startsWith('/api/job')) return reply(200, { job: { file: { name: null } }, progress: { completion: null } });
  reply(200, { state: { flags: { operational: true, ready: true } }, temperature: { tool0: { actual: 24.6 }, bed: { actual: 23 } } });
});

export async function fakeBambu({ serial, code, accept = true }) {
  const uploads = [];
  const commands = [];
  const broker = await Aedes.createBroker({
    authenticate: (client, user, password, done) => {
      if (user === 'bblp' && String(password) === code) return done(null, true);
      done(Object.assign(new Error('auth'), { returnCode: 5 }), false);
    },
  });
  const report = (print) => broker.publish({
    cmd: 'publish', qos: 0, dup: false, retain: false, topic: `device/${serial}/report`, payload: JSON.stringify({ print }),
  }, () => {});
  broker.on('publish', (packet, client) => {
    if (!client || packet.topic !== `device/${serial}/request`) return;
    const message = JSON.parse(packet.payload.toString());
    if (message.pushing) report({ command: 'push_status', gcode_state: 'IDLE', nozzle_temper: 25.3, bed_temper: 22 });
    if (message.print) {
      commands.push(message.print);
      report({ command: 'project_file', sequence_id: message.print.sequence_id, result: accept ? 'success' : 'failed', reason: accept ? '' : 'verify failed' });
      if (accept) report({ command: 'push_status', gcode_state: 'RUNNING', mc_percent: 3, mc_remaining_time: 95, subtask_name: message.print.subtask_name });
    }
  });
  const mqttServer = tls.createServer(certs, broker.handle);

  const ftpServer = tls.createServer(certs, (socket) => {
    let user, authed, dataServer, dataSocket;
    socket.on('error', () => {});
    socket.write('220 bereit\r\n');
    let rest = '';
    socket.on('data', async (chunk) => {
      const lines = (rest + chunk).split('\r\n');
      rest = lines.pop();
      for (const line of lines) {
        const [cmd, ...args] = line.split(' ');
        const arg = args.join(' ');
        const say = (text) => socket.write(`${text}\r\n`);
        if (cmd === 'USER') { user = arg; say('331 ok'); }
        else if (cmd === 'PASS') { authed = user === 'bblp' && arg === code; say(authed ? '230 ok' : '530 nein'); }
        else if (cmd === 'EPSV') {
          dataSocket = new Promise((resolve) => { dataServer = tls.createServer(certs, resolve); });
          say(`229 Passiv (|||${await listen(dataServer)}|)`);
        } else if (cmd === 'STOR' && authed) {
          say('150 los');
          const data = await dataSocket;
          const chunks = [];
          for await (const c of data) chunks.push(c);
          uploads.push({ name: arg, size: Buffer.concat(chunks).length });
          dataServer.close();
          say('226 fertig');
        } else if (['TYPE', 'PBSZ', 'PROT', 'OPTS', 'STRU'].includes(cmd)) say('200 ok');
        else say('502 unbekannt');
      }
    });
  });
  const [mqttPort, ftpPort] = [await listen(mqttServer), await listen(ftpServer)];
  return {
    uploads, commands, report, mqttPort, ftpPort,
    close: () => { broker.close(); mqttServer.close(); ftpServer.close(); },
  };
}
