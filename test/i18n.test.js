import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { messages, texts } from '../public/en.js';
import { toEnglish } from '../public/i18n.js';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const unescape = (text) => text.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c));

// Liest eine Vorlage ab dem Zeichen nach dem ersten ` und ersetzt ${…} durch {0}, {1} …
function template(src, i) {
  let key = '';
  for (let n = 0; src[i] !== '`'; i++) {
    if (src[i] === '\\') key += src[i] + src[++i];
    else if (src.startsWith('${', i)) {
      key += `{${n++}}`;
      let depth = 1;
      for (i += 2; depth; i++) {
        if (src[i] === '`') i = template(src, i + 1).end;
        else if (src[i] === '{') depth++;
        else if (src[i] === '}') depth--;
      }
      i--;
    } else key += src[i];
  }
  return { key: unescape(key), end: i };
}

function findAll(src, call) {
  return [
    ...[...src.matchAll(new RegExp(`${call}'((?:[^'\\\\]|\\\\.)*)'`, 'g'))].map((m) => unescape(m[1])),
    ...[...src.matchAll(new RegExp(`${call}\``, 'g'))].map((m) => template(src, m.index + m[0].length).key),
  ];
}

test('Jeder Text der Oberfläche ist übersetzt', () => {
  const used = new Set();
  for (const file of ['app.js', 'viewer.js', 'label.js', 'i18n.js']) {
    const src = read(`public/${file}`).replace(/^\s*\/\/.*$/gm, '');
    for (const key of [...findAll(src, '\\bt\\('), ...findAll(src, '\\bt')]) used.add(key);
  }
  const html = read('public/index.html').replace(/<head>[^]*<\/head>|<script[^]*?<\/script>/g, '');
  const same = ['Druckregal', 'Filament', 'Backup', 'Status', 'Name', 'Deutsch', 'English'];
  for (const m of html.matchAll(/(?:data-key="([^"]+)")?>([^<]+)|(?:title|placeholder)="([^"]+)"/g)) {
    const key = (m[1] ?? m[2] ?? m[3]).trim();
    if (key && !same.includes(key)) used.add(key);
  }
  assert.ok(used.size > 300);
  assert.deepEqual([...used].filter((key) => !Object.hasOwn(texts, key)), [], 'fehlt in en.js');
  assert.deepEqual(Object.keys(texts).filter((key) => !used.has(key)), [], 'wird nicht mehr benutzt');
});

test('Platzhalter stimmen in beiden Sprachen überein', () => {
  const marks = (text) => (text.match(/\{\d+\}/g) ?? []).sort().join();
  for (const [de, en] of [...Object.entries(texts), ...Object.entries(messages)]) assert.equal(marks(en), marks(de), de);
});

test('Jede Fehlermeldung ist übersetzt', () => {
  const hint = /DEV_MODE_HINT = '([^']+)'/.exec(read('server/printers.js'))[1];
  const found = [];
  for (const dir of ['server', 'public']) {
    for (const file of readdirSync(new URL(`../${dir}`, import.meta.url)).filter((f) => f.endsWith('.js'))) {
      const src = read(`${dir}/${file}`);
      for (const call of ['HttpError\\(\\d+, ', '\\bfail\\(', '\\bmessage: ', 'new Error\\(', '\\berror: ', 'conn\\.error = ']) found.push(...findAll(src, call));
    }
  }
  assert.ok(found.length > 90);
  const intern = ['', 'error', 'beschädigt', 'Fehler {0}'];
  const missing = found.filter((m) => !intern.includes(m)).map((m) => m.replace('{0}. {1}', `. ${hint}`).replace(/\{0\}(?=\s*$)/, (x) => (m.includes('nachsehen') ? hint : x)))
    .filter((m) => toEnglish(m) === m);
  assert.deepEqual(missing, []);
});

test('Meldungen mit Werten und Dateinamen', () => {
  assert.equal(toEnglish('teil: neu.stl: Dateityp nicht unterstützt: neu.exe'), 'teil: neu.stl: File type not supported: neu.exe');
  assert.equal(toEnglish('Preis ist ungültig'), 'Price is invalid');
  assert.equal(toEnglish('D: Festplatte'), 'D: Hard drive');
  assert.equal(toEnglish('D: Meine Daten'), 'D: Meine Daten');
});
