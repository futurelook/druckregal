import { cleanBase, isLocal, qrSvg, spoolLink } from './label.js';
import { groupBy, monthsOf, periods, summarize } from './stats.js';
import { VIEWABLE, loadModel, offline, renderThumbnail, showViewer } from './viewer.js';

const $ = (sel) => document.querySelector(sel);
const RESULTS = { offen: 'Läuft / offen', ok: 'Gelungen', teilweise: 'Teilweise', fehler: 'Fehldruck' };
const MAX_AUTO_THUMB = 60 * 1024 * 1024;

// Kleiner DOM-Helfer. Texte landen immer als Text, nie als HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat(2).filter((c) => c != null && c !== false));
  return node;
}

async function api(url, { method = 'GET', json, body, type } = {}) {
  const headers = { 'x-druckregal': '1' };
  if (json !== undefined) { body = JSON.stringify(json); type = 'application/json'; }
  if (type) headers['content-type'] = type;
  const res = await fetch(url, { method, headers, body }).catch(() => { throw offline(); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Fehler ${res.status}`);
  return data;
}

// Wie replaceChildren, lässt aber leere Teile (`bedingung && …`) weg
const render = (node, ...parts) => node.replaceChildren(...parts.filter((p) => p != null && p !== false));

const box = $('#toast'); // feste Referenz: der Dialog wirft seinen Inhalt beim Neuzeichnen weg
let toastTimer;
function toast(message) {
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 4000);
  // Meldungen auch über einem offenen Dialog zeigen
  ($('#detail').open ? $('#detail') : document.body).append(box);
}
const report = (err) => toast(err.message);

const size = (bytes) => (bytes < 1024 * 1024
  ? `${Math.max(1, Math.round(bytes / 1024))} KB`
  : `${(bytes / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`);
const day = (iso) => new Date(`${iso}T00:00`).toLocaleDateString('de-DE');
const num = (v, digits = 1) => v.toLocaleString('de-DE', { maximumFractionDigits: digits });
const euro = (v) => v.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const weight = (m) => (m?.grams == null ? '' : `${m.approx ? 'ca. ' : ''}${num(m.grams)} g`);
const duration = (min) => (min == null ? '' : `${Math.floor(min / 60)} h ${min % 60} min`);

/* ---------- Übersicht ---------- */

let activeTag = '';
let meta = { licenses: [], trash: 0, folders: [], tags: [], types: [], printers: [], materials: [] };
let loadNo = 0;

function fill(select, first, values) {
  const current = select.value;
  select.replaceChildren(el('option', { value: '' }, first), ...values.map((v) => el('option', { value: v }, v)));
  select.value = values.includes(current) ? current : '';
}

async function loadMeta() {
  meta = await api('/api/meta');
  fill($('#f-folder'), 'Alle Ordner', meta.folders);
  updateFolderButtons();
  $('#open-trash').textContent = meta.trash ? `Papierkorb (${meta.trash})` : 'Papierkorb';
  fill($('#f-type'), 'Alle Typen', meta.types);
  if (!meta.tags.some((t) => t.tag === activeTag)) activeTag = '';
  $('#tags').replaceChildren(...meta.tags.map(({ tag, count }) => el('button', {
    className: tag === activeTag ? 'chip active' : 'chip',
    onclick: () => { activeTag = activeTag === tag ? '' : tag; refresh(); },
  }, `${tag} (${count})`)));
}

async function loadFiles() {
  const params = new URLSearchParams({
    q: $('#search').value, folder: $('#f-folder').value, status: $('#f-status').value,
    type: $('#f-type').value, sort: $('#f-sort').value, tag: activeTag,
  });
  const no = ++loadNo;
  const files = await api(`/api/files?${params}`);
  if (no !== loadNo) return; // eine neuere Suche läuft schon
  // Von einem Projekt nur eine Karte zeigen, möglichst die mit Vorschaubild.
  const shown = new Map();
  for (const file of files) {
    const key = file.project_id ? `p${file.project_id}` : `f${file.id}`;
    const first = shown.get(key);
    if (!first) shown.set(key, { ...file, key, members: [file] });
    else {
      first.members.push(file);
      first.meta ??= file.meta;
      first.tags = [...new Set([...first.tags, ...file.tags])];
      if (!first.thumb && !VIEWABLE.has(first.ext) && (file.thumb || VIEWABLE.has(file.ext))) {
        shown.set(key, { ...file, key, members: first.members, meta: file.meta ?? first.meta, tags: first.tags });
      }
    }
  }
  const projects = [...shown.values()].filter((f) => f.project_id).length;
  $('#count').textContent = files.length
    ? `${files.length} ${files.length === 1 ? 'Datei' : 'Dateien'}${projects ? `, davon ${projects} ${projects === 1 ? 'Projekt' : 'Projekte'} gebündelt` : ''}`
    : $('#f-folder').value && !$('#search').value && !$('#f-status').value && !$('#f-type').value && !activeTag
      ? 'Dieser Ordner ist leer. Dateien ins Fenster ziehen, sie landen dann hier.'
      : 'Keine Dateien gefunden. Dateien ins Fenster ziehen oder in den Bibliotheksordner legen und „Neu einlesen“.';
  // Nur Sichtbares bleibt ausgewählt, damit keine Aktion versteckte Dateien trifft.
  cards = shown;
  for (const key of selected) if (!shown.has(key)) selected.delete(key);
  $('#grid').replaceChildren(...[...shown.values()].map(card));
  updateSelection();
}

/* ---------- Mehrfachauswahl ---------- */

let cards = new Map();
let selecting = false;
const selected = new Set();
const selectedFiles = () => [...selected].flatMap((key) => cards.get(key).members);

function setSelecting(on) {
  selecting = on;
  selected.clear();
  $('#bulk').replaceChildren();
  updateSelection();
}

function updateSelection() {
  $('#select').textContent = selecting ? 'Auswahl beenden' : 'Auswählen';
  $('#bulk').hidden = !selecting;
  for (const node of $('#grid').children) {
    const on = selected.has(node.dataset.key);
    node.classList.toggle('selected', on);
    if (selecting) node.setAttribute('aria-pressed', on);
    else node.removeAttribute('aria-pressed');
  }
  if (!selecting) return;
  if (!$('#bulk').children.length) buildBulk();
  const n = selectedFiles().length;
  $('#bulk-count').textContent = n ? `${n} ${n === 1 ? 'Datei' : 'Dateien'} ausgewählt` : 'Karten anklicken, um sie auszuwählen';
  $('#bulk').querySelectorAll('[data-bulk]').forEach((b) => { b.disabled = !n; });
}

function buildBulk() {
  const formBox = el('div');
  const run = async (json, ids = selectedFiles().map((f) => f.id)) => {
    if (!ids.length) return;
    try {
      const { done, errors } = await api('/api/files/bulk', { method: 'POST', json: { ids, ...json } });
      if (json.action !== 'tag' && json.action !== 'untag' && !errors.length) setSelecting(false);
      await loadMeta();
      await loadFiles();
      const text = { move: 'verschoben', tag: 'mit Tag versehen', untag: 'Tag entfernt', delete: 'gelöscht', queue: 'eingereiht' }[json.action];
      toast([`${done} ${done === 1 ? 'Datei' : 'Dateien'} ${text}`, ...errors.slice(0, 3), errors.length > 3 && `und ${errors.length - 3} weitere Fehler`]
        .filter(Boolean).join(' | '));
    } catch (err) { report(err); }
  };
  const ask = (label, input, buttons) => {
    formBox.replaceChildren(el('form', { onsubmit: (e) => { e.preventDefault(); buttons[0][1](); } },
      field(label, input),
      el('div', { className: 'actions' },
        buttons.map(([text, act], i) => el('button', i ? { type: 'button', onclick: act } : { className: 'primary' }, text)),
        el('button', { type: 'button', onclick: () => formBox.replaceChildren() }, 'Abbrechen'))));
    input.focus();
  };
  const move = () => {
    const folder = el('select', {}, el('option', { value: '' }, 'Hauptordner'), meta.folders.map((f) => el('option', { value: f }, f)));
    ask('Verschieben nach', folder, [['Verschieben', () => run({ action: 'move', folder: folder.value })]]);
  };
  const tag = () => {
    const tags = el('input', { placeholder: 'mit Komma trennen', required: true });
    const act = (action) => () => run({ action, tags: tags.value.split(',') });
    ask('Tags', tags, [['Hinzufügen', act('tag')], ['Entfernen', act('untag')]]);
  };
  // Von einem Projekt nur die druckfertigen Dateien einreihen, nicht auch noch das STL dazu.
  const enqueue = () => run({ action: 'queue' }, [...selected].flatMap((key) => {
    const { members } = cards.get(key);
    const sliced = members.filter((f) => f.meta?.minutes != null);
    return (sliced.length ? sliced : members.slice(0, 1)).map((f) => f.id);
  }));
  const remove = () => {
    const files = selectedFiles();
    const names = files.slice(0, 8).map((f) => `• ${f.name}`).join('\n') + (files.length > 8 ? `\n… und ${files.length - 8} weitere` : '');
    if (confirm(`${files.length} ${files.length === 1 ? 'Datei' : 'Dateien'} löschen?\n\n${names}\n\n${files.some((f) => f.missing) ? 'Einträge ohne vorhandene Datei werden samt Druck-Historie endgültig entfernt.' : 'Du kannst sie aus dem Papierkorb zurückholen.'}`)) run({ action: 'delete' });
  };
  const button = (text, onclick, className = '') => el('button', { onclick, className, 'data-bulk': '' }, text);
  $('#bulk').replaceChildren(
    el('div', { className: 'actions' },
      el('strong', { id: 'bulk-count' }),
      el('button', { onclick: () => {
        const all = selected.size === cards.size;
        selected.clear();
        if (!all) for (const key of cards.keys()) selected.add(key);
        updateSelection();
      } }, 'Alle / keine'),
      button('Verschieben', move), button('Tags', tag), button('In Warteschlange', enqueue), button('Löschen', remove, 'danger')),
    formBox);
}

$('#select').addEventListener('click', () => setSelecting(!selecting));

function card(file) {
  const preview = el('div', { className: 'preview' });
  const click = () => {
    if (!selecting) return openDetail(file.id).catch(report);
    if (!selected.delete(file.key)) selected.add(file.key);
    updateSelection();
  };
  const node = el('button', { className: 'card', 'data-key': file.key, onclick: click },
    preview,
    el('div', { className: 'info' },
      el('strong', { title: file.project_name ?? file.name }, file.project_name ?? file.name),
      file.project_id && el('small', {}, `Projekt · ${[...new Set(file.project_exts)].join(', ').toUpperCase()}`),
      (file.meta?.minutes || file.meta?.grams) && el('small', {}, [duration(file.meta.minutes), weight(file.meta)].filter(Boolean).join(' · ')),
      el('small', {}, [file.folder, size(file.size), file.prints ? `${file.prints}× gedruckt` : ''].filter(Boolean).join(' · ')),
      el('div', { className: 'chips' }, file.tags.map((t) => el('span', { className: 'chip' }, t))),
    ));
  if (file.thumb) preview.append(thumbImg(file));
  else {
    preview.append(el('span', { className: 'ext' }, file.ext));
    if (VIEWABLE.has(file.ext) && !file.missing && file.size <= MAX_AUTO_THUMB) {
      preview.fileData = file;
      thumbObserver.observe(preview);
    }
  }
  return node;
}

const thumbImg = (file) => el('img', { src: `/api/files/${file.id}/thumb?v=${file.mtime}`, alt: '', loading: 'lazy' });

// Fehlende Vorschaubilder nacheinander im Browser rendern, sobald die Karte sichtbar wird.
let thumbQueue = Promise.resolve();
const thumbFailed = new Set();
const thumbObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbObserver.unobserve(target);
    const file = target.fileData;
    thumbQueue = thumbQueue.then(async () => {
      if (!target.isConnected || thumbFailed.has(file.id)) return;
      try {
        await saveThumb(file, await loadModel(file));
        target.replaceChildren(thumbImg(file));
      } catch (err) {
        if (err.offline) {
          // nicht als defekt merken: nach dem Neuladen klappt es wieder
          target.replaceChildren(el('span', { className: 'muted' }, 'Keine Verbindung'));
          report(err);
          return;
        }
        thumbFailed.add(file.id);
        console.warn(`Keine Vorschau für ${file.name}: ${err.message}`);
      }
    });
  }
});

async function saveThumb(file, object) {
  const blob = await renderThumbnail(object);
  await api(`/api/files/${file.id}/thumb`, { method: 'PUT', body: blob, type: 'image/png' });
}

/* ---------- Detailansicht ---------- */

let disposeViewer = null;

function closeViewer() {
  disposeViewer?.();
  disposeViewer = null;
}

$('#detail').addEventListener('close', () => {
  closeViewer();
  document.body.append(box);
  $('#detail').replaceChildren();
  refresh();
});

// `queued`: Eintrag der Warteschlange, der von hier aus gedruckt werden soll
async function openDetail(id, queued = null) {
  const file = await api(`/api/files/${id}`);
  closeViewer();
  const viewer = el('div', { className: 'viewer' });
  const sendBox = el('div');
  const restoreFile = async () => {
    try {
      await api(`/api/trash/${file.id}/restore`, { method: 'POST' });
      await openDetail(file.id);
      toast('Zurückgeholt');
    } catch (err) { report(err); }
  };
  const dialog = $('#detail');
  dialog.replaceChildren(
    el('div', { className: 'dialog-head' },
      el('div', {}, el('h2', {}, file.name),
        el('div', { className: 'muted' }, `${file.folder || 'Hauptordner'} · ${size(file.size)}${file.trashed ? ' · im Papierkorb' : file.missing ? ' · Datei fehlt!' : ''}`),
        originLine(file.origin),
        file.meta && el('div', { className: 'meta' }, metaText(file.meta))),
      el('button', { onclick: () => dialog.close() }, 'Schließen')),
    el('div', { className: 'dialog-body' },
      el('div', {}, file.trashed && el('div', { className: 'notice' },
        el('p', {}, 'Diese Datei liegt im Papierkorb.'), el('button', { onclick: restoreFile }, 'Zurückholen')),
      viewer, !file.trashed && [projectSection(file), fileForm(file)]),
      el('div', {}, sendBox, printSection(file))),
  );
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  showPreview(viewer, file);
  fillSendBox(sendBox, file, queued).catch(report);
}

function originLine(o) {
  const parts = [o.creator && `von ${o.creator}`, o.license && `Lizenz: ${o.license}`].filter(Boolean).join(' · ');
  return (parts || o.url) && el('div', { className: 'muted' }, parts, parts && o.url ? ' · ' : '',
    o.url && el('a', { href: o.url, target: '_blank', rel: 'noopener noreferrer' }, `Quelle: ${new URL(o.url).hostname}`));
}

async function showPreview(viewer, file) {
  const fallback = (text) => viewer.replaceChildren(file.thumb ? thumbImg(file) : el('span', { className: 'muted' }, text));
  if (file.missing || !VIEWABLE.has(file.ext)) return fallback('Für diesen Dateityp gibt es keine 3D-Ansicht.');
  viewer.replaceChildren(el('span', { className: 'muted' }, 'Lade Modell …'));
  try {
    const object = await loadModel(file);
    if (!file.thumb) await saveThumb(file, object).catch((err) => console.warn(err.message));
    if (!viewer.isConnected) return;
    disposeViewer = showViewer(viewer, object);
  } catch (err) {
    fallback(`Keine 3D-Ansicht: ${err.message}`);
  }
}

const metaText = (m) => [
  m.minutes != null && `Druckzeit ${duration(m.minutes)}`, m.grams != null && `Filament ${weight(m)}`,
  m.layer && `Schicht ${num(m.layer, 2)} mm`, m.materials.join(', '),
].filter(Boolean).join(' · ');

function projectSection(file) {
  const act = (url, options, then) => async () => {
    try { await api(url, options); await openDetail(then ?? file.id); } catch (err) { report(err); }
  };
  const join = (id) => act(`/api/files/${file.id}/project`, { method: 'POST', json: { file: Number(id) } })();
  const picker = el('div');
  const choose = async () => {
    const members = new Set(file.project?.files.map((f) => f.id) ?? [file.id]);
    const others = (await api('/api/files?sort=name')).filter((f) => !members.has(f.id));
    if (!others.length) return toast('Keine weiteren Dateien vorhanden');
    const select = el('select', {}, others.map((f) => el('option', { value: f.id }, f.folder ? `${f.name} (${f.folder})` : f.name)));
    picker.replaceChildren(el('form', { onsubmit: (e) => { e.preventDefault(); join(select.value); } },
      field('Datei dazunehmen', select),
      el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Bündeln'),
        el('button', { type: 'button', onclick: () => picker.replaceChildren() }, 'Abbrechen'))));
  };
  const rename = () => {
    const name = el('input', { value: file.project.name, required: true });
    picker.replaceChildren(el('form', {
      onsubmit: (e) => { e.preventDefault(); act(`/api/projects/${file.project.id}`, { method: 'PATCH', json: { name: name.value } })(); },
    }, field('Projektname', name), el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Speichern'),
      el('button', { type: 'button', onclick: () => picker.replaceChildren() }, 'Abbrechen'))));
  };
  return el('div', {},
    el('h3', {}, file.project ? `Projekt: ${file.project.name}` : 'Projekt'),
    file.project
      ? el('div', { className: 'files' }, file.project.files.map((f) => el('button', {
        className: f.id === file.id ? 'active' : '', onclick: () => openDetail(f.id).catch(report),
      }, f.name)))
      : el('p', { className: 'muted' }, 'Bündle STL, 3MF und G-Code desselben Modells zu einem Eintrag mit gemeinsamer Druck-Historie.'),
    file.suggestions.length > 0 && el('div', { className: 'files' }, el('span', { className: 'muted' }, 'Passt vielleicht dazu:'),
      file.suggestions.map((f) => el('button', { title: f.folder, onclick: () => join(f.id) }, `+ ${f.name}`))),
    el('div', { className: 'actions' },
      el('button', { onclick: () => choose().catch(report) }, 'Datei dazunehmen'),
      file.project && el('button', { onclick: rename }, 'Projekt umbenennen'),
      file.project && el('button', { onclick: act(`/api/files/${file.id}/project`, { method: 'DELETE' }) }, 'Diese Datei herausnehmen')),
    picker);
}

const spoolLabel = (s) => `${s.name} #${s.id} (${[s.location, `noch ${num(s.remaining, 0)} g`].filter(Boolean).join(', ')})`;
function spoolSelect(spools, current) {
  const usable = spools.filter((s) => !s.archived || s.id === current);
  const select = el('select', {}, el('option', { value: '' }, 'keine Angabe'),
    usable.map((s) => el('option', { value: s.id }, spoolLabel(s))));
  select.value = current ?? '';
  return select;
}

const field = (label, input) => el('label', {}, label, input);

function fileForm(file) {
  const name = el('input', { value: file.name, required: true });
  const folder = el('input', { value: file.folder, placeholder: 'z. B. Haushalt/Küche', list: 'dl-folders' });
  const tags = el('input', { value: file.tags.join(', '), placeholder: 'mit Komma trennen' });
  const notes = el('textarea', { value: file.notes, rows: 3 });
  // Was die App selbst gefunden hat, steht nur als Vorschlag im Feld.
  const found = (key) => (file[key] ? '' : file.origin[key]);
  const origin = {
    url: el('input', { value: file.url, placeholder: found('url') || 'https://…' }),
    creator: el('input', { value: file.creator, placeholder: found('creator') }),
    license: el('input', { value: file.license, placeholder: found('license') || 'z. B. CC BY-NC', list: 'dl-licenses' }),
  };
  const save = async (event) => {
    event.preventDefault();
    const json = { tags: tags.value.split(','), notes: notes.value };
    if (Object.keys(origin).some((k) => origin[k].value !== file[k])) {
      json.origin = Object.fromEntries(Object.entries(origin).map(([k, input]) => [k, input.value]));
    }
    if (!file.missing && (name.value !== file.name || folder.value !== file.folder)) {
      Object.assign(json, { name: name.value, folder: folder.value });
    }
    try {
      await api(`/api/files/${file.id}`, { method: 'PATCH', json });
      await loadMeta();
      await openDetail(file.id);
      toast('Gespeichert');
    } catch (err) { report(err); }
  };
  const remove = async () => {
    if (!confirm(file.missing
      ? `Den Eintrag „${file.name}“ samt Druck-Historie endgültig entfernen? Die Datei selbst fehlt bereits.`
      : `„${file.name}“ in den Papierkorb legen? Du kannst die Datei dort zurückholen.`)) return;
    try {
      await api(`/api/files/${file.id}`, { method: 'DELETE' });
      $('#detail').close();
    } catch (err) { report(err); }
  };
  return el('form', { onsubmit: save },
    el('h3', {}, 'Datei'),
    el('div', { className: 'row' }, field('Name', name), field('Ordner', folder)),
    field('Tags', tags),
    field('Notizen', notes),
    field('Link zum Modell', origin.url),
    el('div', { className: 'row' }, field('Ersteller', origin.creator), field('Lizenz', origin.license)),
    datalist('dl-licenses', [...new Set([...meta.licenses, 'CC0', 'CC BY', 'CC BY-SA', 'CC BY-NC', 'CC BY-NC-SA', 'CC BY-ND', 'CC BY-NC-ND', 'Eigenes Modell'])]),
    datalist('dl-folders', meta.folders),
    el('div', { className: 'actions' },
      el('button', { className: 'primary' }, 'Speichern'),
      !file.missing && el('a', { className: 'button', href: `/api/files/${file.id}/raw` }, 'Herunterladen'),
      el('button', { type: 'button', className: 'danger', onclick: remove }, 'Löschen')));
}

const datalist = (id, values) => el('datalist', { id }, values.map((v) => el('option', { value: v })));

function printSection(file) {
  const formBox = el('div');
  const edit = async (print) => {
    try {
      const spools = await api('/api/spools');
      formBox.replaceChildren(printForm(file, print, spools, () => formBox.replaceChildren()));
      formBox.scrollIntoView({ block: 'nearest' });
    } catch (err) { report(err); }
  };
  const changed = () => openDetail(file.id).catch(report);
  const enqueue = async () => {
    try {
      const { errors } = await api('/api/files/bulk', { method: 'POST', json: { action: 'queue', ids: [file.id] } });
      toast(errors[0] ?? 'In die Warteschlange aufgenommen');
    } catch (err) { report(err); }
  };
  return [
    el('h3', {}, `Drucke (${file.prints.length})`),
    el('div', { className: 'actions' },
      el('button', { onclick: () => edit(null) }, 'Druck eintragen'),
      !file.trashed && el('button', { onclick: enqueue }, 'In die Warteschlange')),
    formBox,
    el('div', { className: 'prints' }, file.prints.map((p) => printCard(p, {
      edit, changed, title: file.project && el('div', { className: 'muted' }, p.file_name),
    }))),
  ];
}

function printForm(file, print, spools, cancel) {
  const last = print ?? file.prints[0] ?? {};
  // Neuer Eintrag: Werte aus dem Slicer vorschlagen
  const sliced = file.meta ?? {};
  const layer = sliced.layer ? `${num(sliced.layer, 2)} mm` : '';
  const spool = spoolSelect(spools, print?.spool_id);
  spool.addEventListener('change', () => {
    const s = spools.find((x) => x.id === Number(spool.value));
    if (!s) return;
    if (s.material) inputs.material.value = s.material;
    if (s.color) inputs.color.value = s.color;
  });
  const today = new Date().toLocaleDateString('sv-SE');
  const inputs = {
    date: el('input', { type: 'date', value: print?.date ?? today, required: true }),
    result: el('select', {}, Object.entries(RESULTS).map(([value, label]) => el('option', { value }, label))),
    printer: el('input', { value: last.printer ?? '', list: 'dl-printers' }),
    material: el('input', { value: print?.material ?? ((sliced.materials ?? []).join(', ') || last.material || ''), list: 'dl-materials', placeholder: 'PLA, PETG …' }),
    color: el('input', { value: last.color ?? '' }),
    grams: el('input', { type: 'number', min: 0, step: 'any', value: print?.grams ?? (print ? '' : sliced.grams ?? '') }),
    minutes: el('input', { type: 'number', min: 0, value: print?.minutes ?? (print ? '' : sliced.minutes ?? '') }),
    settings: el('textarea', { rows: 2, value: print?.settings ?? (last.settings || layer), placeholder: '0,2 mm, 15 % Infill, Stützen …' }),
    notes: el('textarea', { rows: 2, value: print?.notes ?? '' }),
    spool_id: spool,
  };
  inputs.result.value = print?.result ?? 'ok';
  const submit = async (event) => {
    event.preventDefault();
    const json = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]));
    try {
      await api(print ? `/api/prints/${print.id}` : `/api/files/${file.id}/prints`,
        { method: print ? 'PATCH' : 'POST', json });
      await loadMeta();
      await openDetail(file.id);
    } catch (err) { report(err); }
  };
  return el('form', { onsubmit: submit, className: 'print' },
    el('div', { className: 'row' }, field('Datum', inputs.date), field('Ergebnis', inputs.result), field('Drucker', inputs.printer)),
    field('Spule', spool),
    el('div', { className: 'row' }, field('Material', inputs.material), field('Farbe', inputs.color),
      field('Verbrauch (g)', inputs.grams), field('Dauer (min)', inputs.minutes)),
    field('Einstellungen', inputs.settings),
    field('Notizen', inputs.notes),
    datalist('dl-printers', meta.printers),
    datalist('dl-materials', meta.materials),
    el('div', { className: 'actions' },
      el('button', { className: 'primary' }, 'Speichern'),
      el('button', { type: 'button', onclick: cancel }, 'Abbrechen')));
}

function printCard(p, { edit, changed, title }) {
  const addPhotos = async (event) => {
    try {
      for (const photo of event.target.files) {
        await api(`/api/prints/${p.id}/photos`, { method: 'PUT', body: photo, type: photo.type });
      }
    } catch (err) { report(err); }
    changed();
  };
  const removePhoto = (id) => async () => {
    if (!confirm('Foto endgültig löschen?')) return;
    await api(`/api/photos/${id}`, { method: 'DELETE' }).catch(report);
    changed();
  };
  const removePrint = async () => {
    if (!confirm(`Druck vom ${day(p.date)} samt Fotos endgültig löschen?`)) return;
    await api(`/api/prints/${p.id}`, { method: 'DELETE' }).catch(report);
    changed();
  };
  return el('div', { className: 'print' },
    title,
    el('div', {},
      el('strong', {}, day(p.date)), ' · ',
      el('span', { className: `result-${p.result}` }, RESULTS[p.result])),
    el('div', { className: 'muted' },
      [p.printer, p.material, p.color, p.grams != null ? `${num(p.grams)} g` : '', duration(p.minutes),
        p.spool_name && `Spule: ${p.spool_name}`, p.cost != null && euro(p.cost)].filter(Boolean).join(' · ')),
    p.settings && el('p', {}, p.settings),
    p.notes && el('p', {}, p.notes),
    el('div', { className: 'photos' }, p.photos.map((id) => el('figure', {},
      el('a', { href: `/api/photos/${id}`, target: '_blank' }, el('img', { src: `/api/photos/${id}`, alt: 'Druckfoto' })),
      edit && el('button', { title: 'Foto löschen', onclick: removePhoto(id) }, '×')))),
    edit && el('div', { className: 'actions' },
      el('label', { className: 'button' }, 'Foto hinzufügen',
        el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple: true, hidden: true, onchange: addPhotos })),
      el('button', { onclick: () => edit(p) }, 'Bearbeiten'),
      el('button', { className: 'danger', onclick: removePrint }, 'Löschen')));
}

/* ---------- Drucker ---------- */

const PRINTER_TYPES = { bambu: 'Bambu Lab', klipper: 'Klipper (Moonraker)', octoprint: 'OctoPrint' };
const STATES = { idle: 'Bereit', printing: 'Druckt', paused: 'Pausiert', error: 'Störung', offline: 'Nicht erreichbar' };

async function fillSendBox(target, file, queued) {
  if (file.missing || !['gcode', '3mf'].includes(file.ext)) return;
  const wanted = (p) => (file.ext === '3mf' ? p.type === 'bambu' : p.type !== 'bambu');
  const printers = (await api('/api/printers')).filter(wanted);
  if (!printers.length) return;
  const heading = el('h3', {}, 'An Drucker senden');
  const spools = await api('/api/spools');
  const plates = file.ext === '3mf' ? await api(`/api/files/${file.id}/plates`) : [];
  if (file.ext === '3mf' && !plates.length) {
    target.replaceChildren(heading, el('p', { className: 'muted' },
      'Diese 3MF ist noch nicht gesliced. In Bambu Studio oder OrcaSlicer die Platte slicen und als „geslicte Datei“ exportieren.'));
    return;
  }

  const printer = el('select', {}, printers.map((p) => el('option', { value: p.id }, p.name)));
  const plate = el('select', {}, plates.map((n) => el('option', { value: n }, `Platte ${n}`)));
  const ams = el('input', { placeholder: 'leer = externe Spule, sonst z. B. 1 oder 1, 3' });
  const spool = spoolSelect(spools);
  const warning = el('p', { className: 'warn', hidden: true });
  const check = () => {
    const s = spools.find((x) => x.id === Number(spool.value));
    const need = (file.meta?.plates?.find((p) => p.plate === Number(plate.value)) ?? file.meta)?.grams;
    const short = s && need != null && need > s.remaining;
    warning.hidden = !short;
    warning.textContent = short ? `Achtung: Der Druck braucht etwa ${num(need)} g, auf der Spule sind noch ${num(s.remaining, 0)} g.` : '';
  };
  spool.addEventListener('change', check);
  plate.addEventListener('change', check);
  if (queued) {
    spool.value = queued.spool_id ?? '';
    if (plates.includes(queued.plate)) plate.value = queued.plate;
    check();
  }
  const run = async (start) => {
    const name = printer.selectedOptions[0].textContent;
    const plateNo = Number(plate.value) || 1;
    if (start && !confirm(`„${file.name}“ jetzt auf ${name} drucken? Ist das Druckbett frei?${warning.textContent ? `\n\n${warning.textContent}` : ''}`)) return;
    const buttons = target.querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    toast(`Sende an ${name} …`);
    try {
      await api(`/api/files/${file.id}/send`, { method: 'POST', json: {
        printer: Number(printer.value), start, spool: Number(spool.value) || null, plate: plateNo,
        queue: start && queued?.plate === plateNo ? queued.id : null,
        ams: ams.value.split(',').map((s) => s.trim()).filter(Boolean),
      } });
      if (start && target.isConnected) await openDetail(file.id);
      toast(start ? `Druck auf ${name} gestartet` : `Auf ${name} hochgeladen`);
    } catch (err) { report(err); }
    buttons.forEach((b) => { b.disabled = false; });
  };
  target.replaceChildren(heading, el('form', { onsubmit: (e) => { e.preventDefault(); run(false); } },
    el('div', { className: 'row' }, field('Drucker', printer), plates.length > 0 && field('Platte', plate)),
    spools.length > 0 && field('Spule (für Historie und Restmenge)', spool),
    warning,
    file.ext === '3mf' && field('AMS-Fach je Filament des Projekts (0 = unbenutzt)', ams),
    el('div', { className: 'actions' },
      el('button', { type: 'button', className: 'primary', onclick: () => run(true) }, 'Senden und drucken'),
      el('button', {}, 'Nur hochladen'))));
}

async function loadPrinters() {
  const printers = await api('/api/printers');
  const formBox = el('div');
  const edit = (p) => formBox.replaceChildren(printerForm(p, () => formBox.replaceChildren()));
  $('#printers').replaceChildren(
    el('button', { onclick: () => edit(null) }, 'Drucker hinzufügen'),
    formBox,
    el('div', { className: 'prints' }, printers.length
      ? printers.map((p) => printerCard(p, edit))
      : el('p', { className: 'muted' }, 'Noch kein Drucker eingerichtet.')));
}

function printerCard(p, edit) {
  const status = el('div', { className: 'muted' }, 'Frage Status ab …');
  const remove = async () => {
    if (!confirm(`Drucker „${p.name}“ entfernen? Die Druck-Historie bleibt erhalten.`)) return;
    await api(`/api/printers/${p.id}`, { method: 'DELETE' }).catch(report);
    refresh();
  };
  const update = async () => {
    try {
      const s = await api(`/api/printers/${p.id}/status`);
      const temps = [s.nozzle != null && `Düse ${s.nozzle} °C`, s.bed != null && `Bett ${s.bed} °C`,
        s.minutesLeft != null && `noch ${duration(s.minutesLeft)}`].filter(Boolean).join(' · ');
      status.replaceChildren(
        el('span', { className: `state-${s.state}` }, STATES[s.state] ?? s.state),
        s.message ? ` · ${s.message}` : '', temps ? ` · ${temps}` : '',
        ...(s.file ? [el('div', {}, `${s.file}${s.progress != null ? ` (${s.progress} %)` : ''}`)] : []),
        ...(s.progress != null ? [el('progress', { max: 100, value: s.progress })] : []));
    } catch (err) { status.textContent = err.message; }
    setTimeout(() => { if (status.isConnected && view === 'printers') update(); }, 10_000);
  };
  update();
  return el('div', { className: 'print' },
    el('div', {}, el('strong', {}, p.name), el('span', { className: 'muted' }, ` · ${PRINTER_TYPES[p.type]} · ${p.host}`)),
    status,
    el('div', { className: 'actions' },
      el('button', { onclick: () => edit(p) }, 'Bearbeiten'),
      el('button', { className: 'danger', onclick: remove }, 'Entfernen')));
}

function printerForm(p, cancel) {
  const type = el('select', { disabled: Boolean(p) }, Object.entries(PRINTER_TYPES).map(([v, label]) => el('option', { value: v }, label)));
  if (p) type.value = p.type;
  const name = el('input', { value: p?.name ?? '', required: true });
  const host = el('input', { value: p?.host ?? '', required: true });
  const serial = el('input', { value: p?.serial ?? '' });
  const secret = el('input', { type: 'password', autocomplete: 'new-password', placeholder: p?.hasSecret ? 'unverändert' : '' });
  const serialField = field('Seriennummer', serial);
  const secretLabel = el('span');
  const hint = el('p', { className: 'muted' });
  const adapt = () => {
    const t = type.value;
    serialField.hidden = t !== 'bambu';
    host.placeholder = { bambu: '192.168.1.50', klipper: 'http://192.168.1.50:7125', octoprint: 'http://192.168.1.50' }[t];
    secretLabel.textContent = { bambu: 'Zugangscode', klipper: 'API-Schlüssel (meist nicht nötig)', octoprint: 'API-Schlüssel' }[t];
    hint.textContent = {
      bambu: 'IP-Adresse und Zugangscode stehen am Drucker in den Netzwerk-/WLAN-Einstellungen. Zum Starten von Drucken verlangt neue Firmware den LAN-Modus mit Entwicklermodus; der LAN-Modus trennt den Drucker von Cloud und Handy-App.',
      klipper: 'Der Server muss in Moonraker unter „trusted_clients“ erlaubt sein, sonst API-Schlüssel eintragen.',
      octoprint: 'Den Schlüssel erzeugst du in OctoPrint unter Einstellungen → Anwendungsschlüssel.',
    }[t];
  };
  type.addEventListener('change', adapt);
  adapt();
  const submit = async (event) => {
    event.preventDefault();
    try {
      await api(p ? `/api/printers/${p.id}` : '/api/printers', { method: p ? 'PATCH' : 'POST', json: {
        type: type.value, name: name.value, host: host.value, serial: serial.value, secret: secret.value,
      } });
      await loadPrinters();
    } catch (err) { report(err); }
  };
  return el('form', { className: 'print', onsubmit: submit },
    el('div', { className: 'row' }, field('Typ', type), field('Name', name), field('Adresse', host)),
    el('div', { className: 'row' }, serialField, el('label', {}, secretLabel, secret)),
    hint,
    el('div', { className: 'actions' },
      el('button', { className: 'primary' }, 'Speichern'),
      el('button', { type: 'button', onclick: cancel }, 'Abbrechen')));
}

/* ---------- Filament ---------- */

let shopOpen = false;
let spoolFilter = { q: '', material: '', location: '', archived: false };

function swatch(s, className = 'swatch') {
  const node = el('span', { className });
  node.style.background = s.hex;
  return node;
}
const when = (iso) => {
  const days = Math.round((new Date(new Date().toDateString()) - new Date(`${iso}T00:00`)) / 86_400_000);
  return days <= 0 ? 'heute' : days === 1 ? 'gestern' : days < 30 ? `vor ${days} Tagen` : `am ${day(iso)}`;
};
const isLow = (s) => s.low;

async function loadSpools() {
  const spools = await api('/api/spools');
  const values = (key) => [...new Set(spools.map((s) => s[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
  const cards = el('div');
  const summary = el('p', { className: 'muted' });

  const search = el('input', { type: 'search', placeholder: 'Hersteller, Farbe, Nummer …', value: spoolFilter.q });
  const material = el('select');
  const location = el('select');
  fill(material, 'Alle Materialien', values('material'));
  fill(location, 'Alle Orte', values('location'));
  const pick = (select, value) => { if ([...select.options].some((o) => o.value === value)) select.value = value; };
  pick(material, spoolFilter.material);
  pick(location, spoolFilter.location);
  const archived = el('input', { type: 'checkbox', checked: spoolFilter.archived });

  const draw = () => {
    spoolFilter = { q: search.value, material: material.value, location: location.value, archived: archived.checked };
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = spools.filter((s) => {
      const text = `#${s.id} ${s.name} ${s.brand} ${s.material} ${s.color} ${s.location} ${s.article} ${s.batch}`.toLowerCase();
      return (archived.checked || !s.archived) && (!material.value || s.material === material.value)
        && (!location.value || s.location === location.value) && words.every((w) => text.includes(w));
    });
    const active = shown.filter((s) => !s.archived);
    const total = active.reduce((sum, s) => sum + Math.max(0, s.remaining), 0);
    const worth = active.reduce((sum, s) => sum + (s.price ? (Math.max(0, s.remaining) / s.weight) * s.price : 0), 0);
    const low = active.filter(isLow).length;
    summary.textContent = !spools.length ? 'Noch keine Spulen eingetragen.'
      : [`${active.length} ${active.length === 1 ? 'Spule' : 'Spulen'}`, `noch ${num(total / 1000, 2)} kg`,
        worth && `Wert ${euro(worth)}`, low && `${low} fast leer`].filter(Boolean).join(' · ');
    cards.replaceChildren(...shown.map(spoolCard));
  };
  for (const input of [search, material, location, archived]) input.addEventListener('input', draw);
  draw();
  const listed = shoppingGroups(spools);
  const shop = el('div', { hidden: !shopOpen }, shoppingList(listed));
  const shopButton = el('button', { 'aria-expanded': shopOpen, onclick: () => {
    shopOpen = !shopOpen;
    shop.hidden = !shopOpen;
    shopButton.setAttribute('aria-expanded', shopOpen);
  } }, `Einkaufsliste (${listed.length})`);
  $('#spools').replaceChildren(
    el('div', { className: 'spool-filter' }, el('button', { className: 'primary', onclick: () => editSpool(null) }, 'Spule hinzufügen'), shopButton,
      search, material, location, el('label', {}, archived, ' Archiv zeigen')),
    shop, summary, cards);
}

const kindOf = (s) => (s.brand || s.color || s.article ? [s.brand, s.material, s.color, s.article].join('|') : s.name).toLowerCase();

// Mehrere leere Spulen derselben Sorte ergeben einen Eintrag.
function shoppingGroups(spools) {
  const groups = new Map();
  for (const s of spools.filter((x) => x.on_list)) groups.set(kindOf(s), [...(groups.get(kindOf(s)) ?? []), s]);
  return [...groups].map(([kind, list]) => {
    const same = spools.filter((s) => kindOf(s) === kind).sort((a, b) => b.id - a.id);
    return {
      list, newest: same[0], price: same.find((s) => s.price != null)?.price ?? null,
      stock: same.filter((s) => !s.archived).reduce((sum, s) => sum + Math.max(0, s.remaining), 0),
    };
  });
}

function shoppingList(groups) {
  const off = async (list) => {
    try {
      for (const s of list) await api(`/api/spools/${s.id}`, { method: 'PATCH', json: { shop: 0 } });
      await loadSpools();
    } catch (err) { report(err); }
  };
  const line = (g) => [g.newest.name, g.newest.article && `Art.-Nr. ${g.newest.article}`, `${num(g.newest.weight, 0)} g`,
    g.price != null && `zuletzt ${euro(g.price)}`].filter(Boolean).join(', ');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(groups.map((g) => `- ${line(g)}`).join('\n'));
      toast('Liste kopiert');
    } catch { toast('Kopieren hat der Browser nicht erlaubt'); }
  };
  const cost = groups.reduce((sum, g) => sum + (g.price ?? 0), 0);
  return el('div', { className: 'chart' },
    el('h3', {}, 'Einkaufsliste'),
    el('p', { className: 'muted' }, groups.length
      ? `Je Sorte eine Spule${cost ? `: etwa ${euro(cost)} nach deinen letzten Preisen` : ''}.`
      : 'Nichts zu kaufen. Spulen mit weniger als 10 % Rest erscheinen hier von selbst. Andere setzt du in der Spulenansicht auf die Liste.'),
    groups.map((g) => el('div', { className: 'print spool-card' }, swatch(g.newest, 'swatch big'),
      el('div', {}, el('strong', {}, g.newest.name),
        el('div', { className: 'muted' }, [g.newest.brand, g.newest.article && `Art.-Nr. ${g.newest.article}`, g.price != null && `zuletzt ${euro(g.price)}`,
          `noch ${num(g.stock, 0)} g da`].filter(Boolean).join(' · ')),
        el('div', { className: 'actions' },
          el('button', { className: 'primary', onclick: () => editSpool(null, sameKind(g.newest), g.list) }, 'Gekauft, neue Spule anlegen'),
          el('button', { onclick: () => off(g.list) }, 'Von der Liste nehmen'))))),
    groups.length > 0 && el('button', { onclick: copy }, 'Liste kopieren'));
}

// Alles übernehmen, was zur Sorte gehört und nicht zur einzelnen Spule.
const sameKind = ({ id, location, batch, notes, archived, ...rest }) => rest;

function spoolCard(s) {
  return el('button', { className: `print spool-card${s.archived ? ' archived' : ''}`, onclick: () => openSpool(s.id).catch(report) },
    swatch(s, 'swatch big'),
    el('div', {},
      el('div', {}, el('strong', {}, s.name), el('span', { className: 'muted' }, ` #${s.id}`)),
      el('div', { className: 'muted' }, [s.material, s.location && `Ort: ${s.location}`,
        s.last_used && `${when(s.last_used)} benutzt`, s.archived && 'im Archiv'].filter(Boolean).join(' · ')),
      el('div', { className: isLow(s) ? 'warn' : '' }, `${num(s.remaining)} g von ${num(s.weight, 0)} g · ${num(s.meters, 0)} m`),
      el('progress', { max: s.weight, value: Math.max(0, s.remaining) })));
}

const dialogHead = (left) => el('div', { className: 'dialog-head' }, left,
  el('button', { onclick: () => $('#detail').close() }, 'Schließen'));

function showDialog(...content) {
  const dialog = $('#detail');
  closeViewer();
  dialog.replaceChildren(...content);
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

async function openSpool(id) {
  const s = await api(`/api/spools/${id}`);
  const box = el('div');
  const change = async (json) => {
    try {
      await api(`/api/spools/${s.id}`, { method: 'PATCH', json });
      await openSpool(s.id);
    } catch (err) { report(err); }
  };
  const remove = async () => {
    if (!confirm(`Spule „${s.name}“ endgültig löschen?${s.prints ? ` ${s.prints} Drucke verlieren dann Spule und Kosten. Für leere Spulen besser das Archiv nutzen.` : ''}`)) return;
    try {
      await api(`/api/spools/${s.id}`, { method: 'DELETE' });
      $('#detail').close();
    } catch (err) { report(err); }
  };
  const copy = () => editSpool(null, sameKind(s));
  const row = (label, value) => [el('dt', {}, label), el('dd', {}, value === '' || value == null ? '–' : value)];
  const unit = (value, text) => (value == null ? null : `${num(value, 2)} ${text}`);

  showDialog(
    dialogHead(el('div', { className: 'spool-title' }, swatch(s, 'swatch big'),
      el('div', {}, el('h2', {}, s.name, el('span', { className: 'muted' }, ` #${s.id}`)),
        el('div', { className: 'muted' }, [s.material, unit(s.diameter ?? 1.75, 'mm'), s.last_used && `${when(s.last_used)} benutzt`,
          s.archived && 'im Archiv'].filter(Boolean).join(' · '))))),
    el('div', { className: 'spool-body' },
      el('div', { className: 'actions' },
        el('button', { onclick: () => box.replaceChildren(weighForm(s, change, () => box.replaceChildren())) }, 'Gewicht anpassen'),
        el('button', { onclick: () => editSpool(s) }, 'Bearbeiten'),
        el('button', { onclick: copy }, 'Gleiche Spule nochmal'),
        el('button', { onclick: () => box.replaceChildren(labelForm(s, () => box.replaceChildren())) }, 'Etikett drucken'),
        el('button', { onclick: () => change({ shop: s.on_list ? 0 : 1 }) }, s.on_list ? 'Von der Einkaufsliste' : 'Auf die Einkaufsliste'),
        el('button', { onclick: () => change({ archived: !s.archived }) }, s.archived ? 'Aus Archiv holen' : 'Ins Archiv'),
        el('button', { className: 'danger', onclick: remove }, 'Löschen')),
      box,
      el('div', { className: 'spool-rest' },
        el('span', {}, el('b', { className: isLow(s) ? 'warn' : '' }, `${num(s.remaining)} g`),
          el('span', { className: 'muted' }, ` von ${num(s.weight, 0)} g übrig · ${num(s.meters, 0)} m`)),
        el('span', { className: 'muted' }, `verbraucht ${num(s.used)} g`)),
      el('progress', { max: s.weight, value: Math.max(0, s.remaining) }),
      el('div', { className: 'spool-columns' },
        el('div', {}, el('h3', {}, 'Spule'), el('dl', {},
          row('Ort', s.location), row('Chargennummer', s.batch), row('Leergewicht', unit(s.tare, 'g')),
          row('Preis', s.price == null ? null : `${euro(s.price)} (${euro((s.price / s.weight) * 1000)}/kg)`),
          row('Angelegt', s.created && day(s.created)), row('Erste Verwendung', s.first_used && day(s.first_used)),
          row('Letzte Verwendung', s.last_used && day(s.last_used)), row('Notizen', s.notes))),
        el('div', {}, el('h3', {}, 'Filament'), el('dl', {},
          row('Hersteller', s.brand), row('Material', s.material), row('Farbe', el('span', {}, swatch(s), [s.color, s.hex].filter(Boolean).join(' · '))),
          row('Durchmesser', unit(s.diameter ?? 1.75, 'mm')),
          row('Dichte', `${num(s.density ?? s.default_density, 2)} g/cm³${s.density == null ? ' (üblicher Wert)' : ''}`),
          row('Düse', unit(s.nozzle_temp, '°C')), row('Bett', unit(s.bed_temp, '°C')), row('Artikelnummer', s.article)))),
      el('h3', {}, `Drucke mit dieser Spule (${s.history.length})`),
      s.history.length ? s.history.map((p) => printCard(p, {
        title: el('button', { onclick: () => openDetail(p.file_id).catch(report) }, p.file_name),
      })) : el('p', { className: 'muted' }, 'Noch keine. Wähle die Spule aus, wenn du einen Druck einträgst oder startest.')),
  );
}

function weighForm(s, change, cancel) {
  const mode = el('select', {}, el('option', { value: 'rest' }, 'Rest direkt eingeben'), el('option', { value: 'scale' }, 'Spule auf die Waage gelegt'));
  if (s.tare != null) mode.value = 'scale';
  const value = el('input', { type: 'number', min: 0, step: 'any', required: true });
  const tare = el('input', { type: 'number', min: 0, step: 'any', value: s.tare ?? '' });
  const valueLabel = el('span');
  const tareField = field('Leergewicht der Spule (g)', tare);
  const result = el('p', { className: 'muted' });
  const rest = () => (mode.value === 'scale' ? Number(value.value) - Number(tare.value) : Number(value.value));
  const adapt = () => {
    const scale = mode.value === 'scale';
    tareField.hidden = !scale;
    tare.required = scale;
    valueLabel.textContent = scale ? 'Gewicht laut Waage (g)' : 'Rest (g)';
    result.textContent = value.value && (!scale || tare.value) ? `Neuer Rest: ${num(rest())} g (bisher ${num(s.remaining)} g)` : '';
  };
  for (const input of [mode, value, tare]) input.addEventListener('input', adapt);
  adapt();
  return el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    if (rest() < 0) return toast('Das Leergewicht ist größer als das gewogene Gewicht');
    change({ remaining: rest(), ...(mode.value === 'scale' ? { tare: tare.value } : {}) });
  } },
  el('div', { className: 'row' }, field('Methode', mode), el('label', {}, valueLabel, value), tareField),
  result,
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Übernehmen'),
    el('button', { type: 'button', onclick: cancel }, 'Abbrechen')));
}

function labelContent(s, base) {
  return [
    base && qrSvg(spoolLink(base, s.id)),
    el('div', { className: 'label-text' },
      el('b', {}, s.name),
      el('div', {}, swatch(s), [s.material, s.color].filter(Boolean).join(' · ')),
      el('div', {}, [s.nozzle_temp != null && `Düse ${num(s.nozzle_temp)} °C`, s.bed_temp != null && `Bett ${num(s.bed_temp)} °C`].filter(Boolean).join(' · ')),
      s.tare != null && el('div', {}, `Leergewicht ${num(s.tare)} g`),
      el('b', { className: 'number' }, `#${s.id}`)),
  ].filter(Boolean);
}

// Vorschau des Etiketts. Die Adresse steckt im QR-Code und wird im Browser gemerkt.
function labelForm(s, cancel) {
  const base = el('input', { value: localStorage.getItem('label-base') ?? location.origin, placeholder: 'leer = ohne QR-Code' });
  const preview = el('div', { className: 'label' });
  const hint = el('p', { className: 'muted' });
  const draw = () => {
    const url = cleanBase(base.value);
    preview.replaceChildren(...labelContent(s, url));
    hint.className = url && isLocal(url) ? 'warn' : 'muted';
    hint.textContent = !base.value.trim() ? 'Das Etikett wird ohne QR-Code gedruckt.'
      : !url ? 'Diese Adresse ist ungültig, das Etikett hat so keinen QR-Code.'
        : isLocal(url) ? 'Diese Adresse funktioniert nur auf diesem PC. Fürs Handy die Adresse eintragen, unter der Druckregal im Heimnetz erreichbar ist, z. B. http://192.168.1.20:8080.'
          : `Der QR-Code öffnet ${spoolLink(url, s.id)}. Ändert sich die Adresse später, musst du die Etiketten neu drucken.`;
  };
  base.addEventListener('input', draw);
  draw();
  return el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    localStorage.setItem('label-base', base.value.trim());
    $('#label').replaceChildren(...labelContent(s, cleanBase(base.value)));
    window.print();
  } },
  field('Adresse von Druckregal für den QR-Code', base), hint, preview,
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Drucken'),
    el('button', { type: 'button', onclick: cancel }, 'Abbrechen')));
}

// `bought`: Spulen, die mit dem Speichern von der Einkaufsliste verschwinden
async function editSpool(s, template = {}, bought = []) {
  let all;
  try { all = await api('/api/spools'); } catch (err) { return report(err); }
  const start = s ?? template;
  const known = (key, extra = []) => [...new Set([...extra, ...all.map((x) => x[key]).filter(Boolean)])];
  const text = (key, props = {}) => el('input', { value: start[key] ?? '', ...props });
  const number = (key, props = {}) => el('input', { type: 'number', min: 0, step: 'any', value: start[key] ?? '', ...props });
  const inputs = {
    brand: text('brand', { list: 'dl-brands' }),
    material: text('material', { list: 'dl-spool-materials', placeholder: 'PLA, PETG …', required: true }),
    color: text('color', { placeholder: 'Beige' }),
    hex: el('input', { type: 'color', value: start.hex ?? '#888888' }),
    name: text('name', { placeholder: 'leer = Hersteller, Material, Farbe' }),
    weight: number('weight', { value: start.weight ?? 1000, required: true }),
    price: number('price'),
    tare: number('tare'),
    location: text('location', { list: 'dl-locations', placeholder: 'AMS 2-1, Regal …' }),
    batch: text('batch'),
    article: text('article'),
    diameter: number('diameter', { value: start.diameter ?? 1.75 }),
    density: number('density', { placeholder: 'leer = üblicher Wert' }),
    nozzle_temp: number('nozzle_temp'),
    bed_temp: number('bed_temp'),
    notes: el('textarea', { rows: 2, value: start.notes ?? '' }),
  };
  if (!s) inputs.remaining = el('input', { type: 'number', min: 0, step: 'any', placeholder: 'leer = voll' });
  const submit = async (event) => {
    event.preventDefault();
    const json = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]));
    try {
      const saved = await api(s ? `/api/spools/${s.id}` : '/api/spools', { method: s ? 'PATCH' : 'POST', json });
      for (const b of bought) await api(`/api/spools/${b.id}`, { method: 'PATCH', json: { shop: 0 } });
      await openSpool(saved.id);
      toast('Gespeichert');
    } catch (err) { report(err); }
  };
  showDialog(
    dialogHead(el('h2', {}, s ? `${s.name} bearbeiten` : 'Neue Spule')),
    el('form', { className: 'spool-body', onsubmit: submit },
      el('h3', {}, 'Filament'),
      el('div', { className: 'row' }, field('Hersteller', inputs.brand), field('Material', inputs.material), field('Farbe', inputs.color), field('Farbton', inputs.hex)),
      field('Name', inputs.name),
      el('div', { className: 'row' }, field('Düse (°C)', inputs.nozzle_temp), field('Bett (°C)', inputs.bed_temp),
        field('Durchmesser (mm)', inputs.diameter), field('Dichte (g/cm³)', inputs.density)),
      el('h3', {}, 'Spule'),
      el('div', { className: 'row' }, field('Filament auf voller Spule (g)', inputs.weight),
        inputs.remaining && field('Jetziger Rest (g)', inputs.remaining), field('Preis (€)', inputs.price), field('Leergewicht der Spule (g)', inputs.tare)),
      el('div', { className: 'row' }, field('Ort', inputs.location), field('Chargennummer', inputs.batch), field('Artikelnummer', inputs.article)),
      field('Notizen', inputs.notes),
      datalist('dl-brands', known('brand')),
      datalist('dl-spool-materials', known('material', ['PLA', 'PETG', 'ABS', 'ASA', 'TPU'])),
      datalist('dl-locations', known('location')),
      el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Speichern'),
        el('button', { type: 'button', onclick: () => (s ? openSpool(s.id).catch(report) : $('#detail').close()) }, 'Abbrechen'))),
  );
}

/* ---------- Warteschlange ---------- */

async function loadQueue() {
  const [items, spools, printers] = await Promise.all([api('/api/queue'), api('/api/spools'), api('/api/printers')]);
  const change = async (url, options) => {
    try { await api(url, options); } catch (err) { report(err); }
    await loadQueue().catch(report);
  };
  const sum = (key) => items.reduce((total, q) => total + (q[key] ?? 0), 0);
  const count = items.reduce((total, q) => total + q.count, 0);
  const unknown = items.filter((q) => q.minutes == null).length;
  const short = items.filter((q) => q.short).length;
  const open = items.filter((q) => !q.spool_id).length;
  render($('#queue'),
    items.length
      ? el('p', {}, el('strong', {}, `${count} ${count === 1 ? 'Druck' : 'Drucke'} · ${duration(sum('minutes'))} · ${num(sum('grams'), 0)} g Filament`),
        unknown > 0 && el('span', { className: 'muted' }, ` · ${unknown} ohne Druckdaten, nicht mitgerechnet`))
      : el('p', { className: 'muted' }, 'Noch nichts geplant. Öffne eine Datei und klick auf „In die Warteschlange“, oder nimm bei den Dateien „Auswählen“ für mehrere auf einmal.'),
    items.length > 0 && el('p', { className: short ? 'warn' : 'muted' },
      short ? `Bei ${short} ${short === 1 ? 'Eintrag' : 'Einträgen'} reicht die gewählte Spule nicht.`
        : open ? `Bei ${open} ${open === 1 ? 'Eintrag' : 'Einträgen'} ist noch keine Spule gewählt.` : 'Das Filament auf den gewählten Spulen reicht.'),
    ...items.map((q, i) => queueCard(q, { first: i === 0, last: i === items.length - 1, spools, printers, change })));
}

function queueCard(q, { first, last, spools, printers, change }) {
  const url = `/api/queue/${q.id}`;
  const patch = (json) => change(url, { method: 'PATCH', json });
  const amount = el('input', { type: 'number', min: 1, max: 999, value: q.count, onchange: () => patch({ count: Number(amount.value) }) });
  const spool = spoolSelect(spools, q.spool_id);
  spool.addEventListener('change', () => patch({ spool: Number(spool.value) || null }));
  const usable = !q.missing && (q.ext === '3mf' ? q.plate_count > 0 && printers.some((p) => p.type === 'bambu')
    : q.ext === 'gcode' && printers.some((p) => p.type !== 'bambu'));
  const done = () => {
    if (confirm(`„${q.name}“ als gedruckt in die Historie eintragen?${q.spool_id ? ' Das Filament wird von der Spule abgezogen.' : ''}`)) change(`${url}/done`, { method: 'POST' });
  };
  return el('div', { className: 'print queue-item' },
    el('div', { className: 'preview' }, q.thumb ? thumbImg({ id: q.file_id, mtime: q.mtime }) : el('span', { className: 'muted' }, q.ext.toUpperCase())),
    el('div', {},
      el('strong', {}, q.name + (q.plate_count > 1 ? ` · Platte ${q.plate}` : '')),
      el('div', { className: q.missing ? 'warn' : 'muted' }, q.missing ? 'Datei fehlt'
        : [duration(q.minutes), q.grams != null && `${num(q.grams)} g`].filter(Boolean).join(' · ') || 'Keine Druckdaten, noch nicht gesliced'),
      q.short > 0 && el('div', { className: 'warn' }, `Auf der Spule fehlen etwa ${num(q.short)} g.`),
      el('div', { className: 'fields' }, el('label', {}, 'Anzahl', amount), spools.length > 0 && el('label', {}, 'Spule', spool)),
      el('div', { className: 'actions' },
        usable && el('button', { className: 'primary', onclick: () => openDetail(q.file_id, q).catch(report) }, 'An Drucker senden'),
        el('button', { onclick: done }, 'Gedruckt'),
        el('button', { disabled: first, title: 'Nach oben', 'aria-label': 'Nach oben', onclick: () => patch({ move: 'up' }) }, '↑'),
        el('button', { disabled: last, title: 'Nach unten', 'aria-label': 'Nach unten', onclick: () => patch({ move: 'down' }) }, '↓'),
        !first && el('button', { onclick: () => patch({ move: 'top' }) }, 'Als Nächstes'),
        el('button', { onclick: () => openDetail(q.file_id).catch(report) }, 'Datei öffnen'),
        el('button', { className: 'danger', onclick: () => change(url, { method: 'DELETE' }) }, 'Entfernen'))));
}

/* ---------- Backup ---------- */

const KINDS = { cloud: 'Cloud', nas: 'NAS / Netzwerk', disk: 'Festplatte / USB', same: 'Notlösung' };
const moment = (value) => new Date(value).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
const backupTime = (name) => {
  const [, date, hour, minute] = /^druckregal-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})/.exec(name);
  return moment(`${date}T${hour}:${minute}`);
};

async function loadBackup(state) {
  state ??= await api('/api/backup');
  const formBox = el('div');
  const change = async (url, options, text) => {
    try {
      await loadBackup(await api(url, options));
      if (text) toast(text);
    } catch (err) { report(err); }
  };
  const run = async (event) => {
    event.target.disabled = true;
    toast('Sichere …');
    try {
      const next = await api('/api/backup/run', { method: 'POST' });
      await loadBackup(next);
      const failed = next.targets.filter((t) => t.error).length;
      toast(failed ? `${failed} von ${next.targets.length} Zielen fehlgeschlagen` : 'Backup fertig');
    } catch (err) { report(err); event.target.disabled = false; }
  };
  const files = el('input', { type: 'checkbox', checked: state.files,
    onchange: () => change('/api/backup', { method: 'PATCH', json: { files: files.checked } }) });
  $('#backup').replaceChildren(
    el('p', { className: 'muted' }, `Druckregal sichert einmal am Tag Spulen, Historie, Tags, Notizen, Projekte, Warteschlange und Druckfotos. Es bleiben die letzten ${state.keepDays} Tage erhalten. Die Zugangscodes deiner Drucker sind nicht enthalten.`),
    el('div', { className: 'actions' },
      state.targets.length > 0 && el('button', { className: 'primary', onclick: run }, 'Jetzt sichern'),
      el('button', { onclick: () => targetForm(formBox, change).catch(report) }, 'Ziel hinzufügen')),
    el('label', { className: 'check' }, files, 'Auch die Druckdateien sichern (STL, 3MF, G-Code), braucht deutlich mehr Platz'),
    formBox,
    ...(state.targets.length ? state.targets.map((t) => targetCard(t, change))
      : [el('p', { className: 'warn' }, 'Noch kein Ziel eingerichtet, es wird nichts gesichert.')]));
}

async function targetForm(formBox, change) {
  const choice = el('select', {}, el('option', { value: '' }, 'Suche Laufwerke …'));
  const dir = el('input', { required: true, placeholder: 'z. B. D:\\ oder \\\\NAS\\Freigabe\\Ordner' });
  const hint = el('p', { className: 'muted' });
  let found = [];
  const adapt = () => {
    const kind = found.find((f) => f.dir === dir.value)?.kind;
    hint.className = kind === 'same' ? 'warn' : 'muted';
    hint.textContent = `Dort legt die App den Ordner „Druckregal-Backup“ an. ${{
      cloud: 'Hochgeladen wird er vom Cloud-Programm auf diesem PC. Es muss laufen und angemeldet sein.',
      same: 'Schützt nicht, wenn die Festplatte ausfällt.',
    }[kind] ?? ''}`;
  };
  choice.addEventListener('change', () => { dir.value = choice.value; adapt(); });
  dir.addEventListener('input', adapt);
  adapt();
  formBox.replaceChildren(el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    change('/api/backup/targets', { method: 'POST', json: { dir: dir.value } }, 'Ziel eingetragen. Mit „Jetzt sichern“ kannst du es gleich testen.');
  } },
  field('Gefundene Speicherorte', choice), field('Ordner (du kannst den Pfad ergänzen)', dir), hint,
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Hinzufügen'),
    el('button', { type: 'button', onclick: () => formBox.replaceChildren() }, 'Abbrechen'))));
  found = await api('/api/backup/suggestions');
  choice.replaceChildren(el('option', { value: '' }, found.length ? 'Bitte wählen' : 'Nichts gefunden, bitte den Pfad eintragen'),
    ...Object.entries(KINDS).filter(([kind]) => found.some((f) => f.kind === kind)).map(([kind, label]) => el('optgroup', { label },
      found.filter((f) => f.kind === kind).map((f) => el('option', { value: f.dir }, f.label)))));
}

function targetCard(t, change) {
  const select = el('select', { 'aria-label': 'Sicherung' }, t.backups.map((name) => el('option', { value: name }, backupTime(name))));
  const remove = () => {
    if (confirm(`Nicht mehr nach „${t.folder}“ sichern? Vorhandene Sicherungen bleiben dort liegen.`)) {
      change(`/api/backup/targets?${new URLSearchParams({ dir: t.dir })}`, { method: 'DELETE' });
    }
  };
  const restore = async () => {
    if (!confirm(`Stand vom ${backupTime(select.value)} wiederherstellen?\n\nAlles, was du seitdem in Druckregal eingetragen hast, wird ersetzt. Der jetzige Stand wird vorher in data/druckregal.db.vor-wiederherstellung abgelegt. Druckdateien werden nicht gelöscht oder überschrieben.`)) return;
    toast('Stelle wieder her …');
    try {
      const r = await api('/api/backup/restore', { method: 'POST', json: { dir: t.dir, name: select.value } });
      await loadBackup();
      toast(`Wiederhergestellt: ${r.prints} Drucke, ${r.spools} Spulen${r.files ? `, ${r.files} Druckdateien` : ''}`);
    } catch (err) { report(err); }
  };
  return el('div', { className: 'print' },
    el('strong', { className: 'path' }, t.folder),
    el('div', { className: 'muted' }, t.last ? `Zuletzt gesichert: ${moment(t.last)}` : 'Noch nicht gesichert'),
    t.error && el('div', { className: 'warn' }, `Letzter Versuch fehlgeschlagen: ${t.error}`),
    el('div', { className: 'actions' },
      t.backups.length > 0 && [select, el('button', { onclick: restore }, 'Wiederherstellen')],
      el('button', { className: 'danger', onclick: remove }, 'Ziel entfernen')));
}

/* ---------- Historie ---------- */

const MEASURES = {
  count: ['Drucke', (v) => num(v, 0)], grams: ['Filament', (v) => `${num(v, 0)} g`],
  minutes: ['Druckzeit', (v) => `${num(v / 60, 1)} h`], cost: ['Kosten', euro],
};
let statPeriod = 'last';
let statMeasure = 'count';
const percent = (v) => (v == null ? '–' : `${num(v * 100, 0)} %`);

async function loadHistory() {
  const all = await api('/api/prints');
  if (!all.length) {
    $('#history').replaceChildren(el('p', { className: 'muted' }, 'Noch keine Drucke eingetragen. Sobald du Drucke einträgst, siehst du hier auch die Statistik.'));
    return;
  }
  const options = periods(all);
  if (!options.some((o) => o.value === statPeriod)) statPeriod = 'last';
  const months = monthsOf(statPeriod);
  const prints = all.filter((p) => p.date.slice(0, 7) >= months[0] && p.date.slice(0, 7) <= months[11]);
  const total = summarize(prints);
  const redraw = () => loadHistory().catch(report);
  const period = el('select', { 'aria-label': 'Zeitraum' }, options.map((o) => el('option', { value: o.value }, o.label)));
  period.value = statPeriod;
  period.addEventListener('change', () => { statPeriod = period.value; redraw(); });
  const tile = (label, value, note) => el('div', { className: 'tile' }, el('small', {}, label), el('b', {}, value), note && el('small', {}, note));

  render($('#history'),
    el('div', { className: 'stat-filter' }, period, Object.entries(MEASURES).map(([key, [label]]) => el('button', {
      className: key === statMeasure ? 'active' : '', 'aria-pressed': key === statMeasure, onclick: () => { statMeasure = key; redraw(); },
    }, label))),
    el('div', { className: 'tiles' },
      tile('Drucke', num(total.count, 0)),
      tile('Druckzeit', `${num(total.minutes / 60, 1)} h`),
      tile('Filament', total.grams >= 1000 ? `${num(total.grams / 1000, 2)} kg` : `${num(total.grams, 0)} g`),
      tile('Filamentkosten', euro(total.cost), total.unpriced > 0 && `${total.unpriced} ohne Preis`),
      tile('Fehldrucke', percent(total.rate), total.finished > 0 && `${total.failed} von ${total.finished}`)),
    monthChart(months, prints),
    prints.length > 0 && statTable('Nach Material', groupBy(prints, 'material')),
    prints.length > 0 && statTable('Nach Drucker', groupBy(prints, 'printer')),
    el('h3', {}, 'Alle Drucke im Zeitraum'),
    ...(prints.length ? prints.map((p) => printCard(p, {
      title: el('button', { onclick: () => openDetail(p.file_id).catch(report) }, p.file_name + (p.file_trashed ? ' (im Papierkorb)' : '')),
    })) : [el('p', { className: 'muted' }, 'Keine Drucke in diesem Zeitraum.')]));
}

function monthChart(months, prints) {
  const [label, format] = MEASURES[statMeasure];
  const rows = months.map((month) => {
    const date = new Date(`${month}-01T00:00`);
    return {
      short: date.toLocaleDateString('de-DE', { month: 'short' }), name: date.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }),
      ...summarize(prints.filter((p) => p.date.startsWith(month))),
    };
  });
  const max = Math.max(...rows.map((r) => r[statMeasure]));
  return el('div', { className: 'chart' },
    el('h3', {}, `${label} pro Monat`),
    el('div', { className: 'columns' }, rows.map((r) => {
      const value = r[statMeasure];
      const bar = el('div', { className: 'bar' });
      bar.style.height = `${max ? (value / max) * 85 : 0}%`;
      return el('div', { className: 'column', tabIndex: 0, role: 'img', 'aria-label': `${r.name}: ${format(value)}` },
        el('div', { className: 'plot' }, value > 0 && el('span', { className: 'value' }, format(value)), bar),
        el('span', {}, r.short),
        el('div', { className: 'tip' }, el('b', {}, format(value)), r.name,
          Object.entries(MEASURES).filter(([key]) => key !== statMeasure).map(([key, [name, show]]) => el('div', {}, `${show(r[key])} ${name}`))));
    })),
    el('details', {}, el('summary', {}, 'Als Tabelle'), statTable('Monat', rows, false)));
}

function statTable(title, rows, heading = true) {
  return el('div', {}, heading && el('h3', {}, title), el('div', { className: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ['', 'Drucke', 'Druckzeit', 'Filament', 'Kosten', 'Fehlerquote'].map((h) => el('th', {}, h)))),
    el('tbody', {}, rows.map((r) => el('tr', {}, el('td', {}, r.name), ['count', 'minutes', 'grams', 'cost'].map((key) => el('td', {}, MEASURES[key][1](r[key]))),
      el('td', {}, percent(r.rate))))))));
}

/* ---------- Papierkorb ---------- */

async function loadTrash() {
  const files = await api('/api/trash');
  const act = async (url, method, text) => {
    try {
      await api(url, { method });
      toast(text);
    } catch (err) { report(err); }
    await loadTrash().catch(report);
  };
  const lost = files.reduce((n, f) => n + f.prints, 0);
  const history = (n) => (n ? ` ${n} ${n === 1 ? 'Druck' : 'Drucke'} samt Fotos ${n === 1 ? 'verschwindet' : 'verschwinden'} dann auch aus der Historie.` : '');
  $('#trash').replaceChildren(
    el('div', { className: 'count-row' },
      el('div', {}, el('h2', {}, 'Papierkorb'), el('span', { className: 'muted' }, files.length
        ? `${files.length} ${files.length === 1 ? 'Datei' : 'Dateien'} · ${size(files.reduce((n, f) => n + f.size, 0))}` : 'Der Papierkorb ist leer.')),
      el('div', { className: 'actions' },
        el('button', { onclick: () => show('files') }, 'Zurück zu den Dateien'),
        files.length > 0 && el('button', { className: 'danger', onclick: () => {
          if (confirm(`${files.length} ${files.length === 1 ? 'Datei' : 'Dateien'} endgültig löschen? Das lässt sich nicht rückgängig machen.${history(lost)}`)) act('/api/trash', 'DELETE', 'Papierkorb geleert');
        } }, 'Papierkorb leeren'))),
    ...files.map((f) => el('div', { className: 'print queue-item' },
      el('div', { className: 'preview' }, f.thumb ? thumbImg(f) : el('span', { className: 'muted' }, f.ext.toUpperCase())),
      el('div', {},
        el('strong', {}, f.name),
        el('div', { className: 'muted' }, [`gelöscht am ${moment(f.trashed)}`, `aus ${f.from.split('/').slice(0, -1).join('/') || 'Hauptordner'}`,
          size(f.size), f.prints && `${f.prints}× gedruckt`].filter(Boolean).join(' · ')),
        !f.available && el('div', { className: 'warn' }, 'Die Datei selbst ist nicht mehr vorhanden.'),
        el('div', { className: 'actions' },
          f.available && el('button', { onclick: () => act(`/api/trash/${f.id}/restore`, 'POST', `„${f.name}“ zurückgeholt`) }, 'Zurückholen'),
          el('button', { className: 'danger', onclick: () => {
            if (confirm(`„${f.name}“ endgültig löschen? Das lässt sich nicht rückgängig machen.${history(f.prints)}`)) act(`/api/trash/${f.id}`, 'DELETE', 'Endgültig gelöscht');
          } }, 'Endgültig löschen'))))));
}
$('#open-trash').addEventListener('click', () => show('trash'));

/* ---------- Updates ---------- */

const BY_HAND = {
  docker: 'In Docker aktualisierst du auf dem Server: im Ordner mit der docker-compose.yml „docker compose pull“ und danach „docker compose up -d“ ausführen.',
  git: 'Dieser Ordner wird mit Git verwaltet. Führe dort „git pull“ und „npm install“ aus und starte Druckregal neu.',
  manual: 'Lade die neue Version von GitHub, ersetze die Programmdateien und starte Druckregal neu. Die Ordner data und library bleiben, wie sie sind.',
};

function updateBar(s) {
  const bar = $('#update-bar');
  bar.hidden = !s.available || s.installing;
  render(bar, s.available && el('span', {}, `Version ${s.available.version} ist da.`), el('button', { onclick: () => show('update') }, 'Ansehen'));
}

async function loadUpdate(state) {
  const s = state ?? await api('/api/update');
  updateBar(s);
  const run = (url, options) => async (event) => {
    event.target.disabled = true;
    try { await loadUpdate(await api(url, options)); } catch (err) { report(err); await loadUpdate().catch(report); }
  };
  const install = async (event) => {
    if (!confirm(`Version ${s.available.version} installieren? Druckregal startet dabei neu. Deine Datenbank wird vorher gesichert.`)) return;
    event.target.disabled = true;
    event.target.textContent = 'Lade Update …';
    try {
      await api('/api/update/install', { method: 'POST' });
      $('#update').replaceChildren(el('p', {}, 'Druckregal startet neu. Die Seite lädt gleich von selbst …'));
      await waitForRestart();
    } catch (err) { report(err); await loadUpdate().catch(report); }
  };
  const auto = el('input', { type: 'checkbox', checked: s.enabled, onchange: () => api('/api/update', { method: 'PATCH', json: { enabled: auto.checked } }).then(loadUpdate).catch(report) });
  render($('#update'),
    el('h2', {}, `Druckregal ${s.version}`),
    s.result && el('p', { className: s.result.ok ? 'muted' : 'warn' }, s.result.ok ? `Version ${s.result.version} wurde installiert.` : `Update auf ${s.result.version}: ${s.result.error}`),
    s.available && el('div', { className: 'notice' },
      el('h3', {}, `Version ${s.available.version} ist da`),
      s.available.notes && el('div', { className: 'release-notes' }, s.available.notes),
      s.mode !== 'auto' && el('p', {}, BY_HAND[s.mode]),
      el('div', { className: 'actions' },
        s.mode === 'auto' && el('button', { className: 'primary', disabled: s.installing, onclick: install }, s.installing ? 'Update läuft …' : 'Jetzt aktualisieren'),
        el('a', { href: s.available.url, target: '_blank', rel: 'noopener noreferrer' }, 'Auf GitHub ansehen'))),
    ...(s.configured ? [
      el('p', { className: 'muted' }, s.error ? `Letzte Prüfung fehlgeschlagen: ${s.error}`
        : s.checked ? `Zuletzt geprüft am ${moment(s.checked)}.${s.available ? '' : ' Du hast die neueste Version.'}` : 'Noch nicht geprüft.'),
      el('div', { className: 'actions' }, el('button', { onclick: run('/api/update/check', { method: 'POST' }) }, 'Jetzt prüfen')),
      el('label', { className: 'check' }, auto, 'Einmal am Tag auf GitHub nach einer neuen Version suchen'),
    ] : [el('p', { className: 'muted' }, 'Es ist noch keine Update-Quelle eingetragen, deshalb wird nicht nach neuen Versionen gesucht.')]));
}

async function waitForRestart() {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  for (let i = 0; i < 200; i++) {
    const s = await api('/api/update').catch(() => null);
    if (s?.result && !s.installing) return location.reload();
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('Druckregal meldet sich nicht. Bitte schau auf dem Rechner nach, auf dem es läuft');
}

const lookForUpdate = () => api('/api/update').then(updateBar).catch(() => {});
lookForUpdate();
setInterval(lookForUpdate, 60 * 60_000);

/* ---------- Upload, Navigation ---------- */

let view = 'files';
function show(next) {
  view = next;
  for (const name of ['files', 'trash', 'queue', 'history', 'spools', 'printers', 'backup', 'update']) {
    $(`#view-${name}`).hidden = name !== next;
    $(`#tab-${name}`)?.classList.toggle('active', name === next);
  }
  refresh();
}

async function refresh() {
  try {
    if (view === 'trash') return await loadTrash();
    if (view === 'queue') return await loadQueue();
    if (view === 'history') return await loadHistory();
    if (view === 'spools') return await loadSpools();
    if (view === 'printers') return await loadPrinters();
    if (view === 'backup') return await loadBackup();
    if (view === 'update') return await loadUpdate();
    await loadMeta();
    await loadFiles();
  } catch (err) { report(err); }
}

async function upload(files) {
  if (!files.length) return;
  const folder = $('#f-folder').value;
  let done = 0;
  const errors = [];
  for (const file of files) {
    toast(`Lade hoch (${done + errors.length + 1}/${files.length}): ${file.name}`);
    try {
      await api(`/api/upload?${new URLSearchParams({ folder, name: file.name })}`, { method: 'PUT', body: file });
      done++;
    } catch (err) { errors.push(`${file.name}: ${err.message}`); }
  }
  await refresh();
  toast(errors.length ? errors.join(' | ') : `${done} hochgeladen${folder ? ` nach ${folder}` : ''}`);
}

$('#upload').addEventListener('change', async (e) => {
  await upload([...e.target.files]);
  e.target.value = '';
});

const hasFiles = (e) => e.dataTransfer?.types.includes('Files') && !$('#detail').open;
window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); $('#drop').hidden = false; } });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('#drop').hidden = true; });
window.addEventListener('drop', (e) => {
  $('#drop').hidden = true;
  if (!hasFiles(e)) return;
  e.preventDefault();
  upload([...e.dataTransfer.files]);
});

$('#scan').addEventListener('click', async () => {
  toast('Lese Bibliothek ein …');
  try {
    const r = await api('/api/scan', { method: 'POST' });
    await refresh();
    toast(`${r.total} Dateien: ${r.added} neu, ${r.updated} geändert, ${r.moved} verschoben, ${r.missing} fehlen`);
  } catch (err) { report(err); }
});

const toggleFolderForm = (open) => {
  $('#folder-form').hidden = !open;
  $('#new-folder').hidden = open;
  updateFolderButtons();
};
let renaming = ''; // Ordner, der gerade umbenannt wird; leer = neuer Ordner

function updateFolderButtons() {
  const hidden = !$('#f-folder').value || !$('#folder-form').hidden;
  $('#rename-folder').hidden = hidden;
  $('#delete-folder').hidden = hidden;
}
$('#f-folder').addEventListener('change', () => toggleFolderForm(false));

$('#rename-folder').addEventListener('click', () => {
  renaming = $('#f-folder').value;
  $('#folder-name').value = renaming;
  $('#folder-submit').textContent = 'Umbenennen';
  toggleFolderForm(true);
  $('#folder-name').focus();
});

$('#delete-folder').addEventListener('click', async () => {
  const folder = $('#f-folder').value;
  try {
    const { length } = await api(`/api/files?${new URLSearchParams({ folder })}`);
    if (!confirm(length
      ? `Ordner „${folder}“ mit ${length} ${length === 1 ? 'Datei' : 'Dateien'} löschen, auch in Unterordnern? Die Dateien kommen in den Papierkorb.`
      : `Leeren Ordner „${folder}“ löschen?`)) return;
    await api(`/api/folders?${new URLSearchParams({ folder })}`, { method: 'DELETE' });
    toast(`Ordner „${folder}“ gelöscht`);
  } catch (err) { report(err); }
  refresh();
});

$('#new-folder').addEventListener('click', () => {
  renaming = '';
  $('#folder-submit').textContent = 'Anlegen';
  // im gewählten Ordner anlegen; für die oberste Ebene den Anfang einfach löschen
  const parent = $('#f-folder').value;
  $('#folder-name').value = parent ? `${parent}/` : '';
  toggleFolderForm(true);
  $('#folder-name').focus();
});
$('#folder-cancel').addEventListener('click', () => toggleFolderForm(false));
$('#folder-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const name = $('#folder-name').value;
    const { folder } = await api('/api/folders', renaming
      ? { method: 'PATCH', json: { folder: renaming, name } } : { method: 'POST', json: { name } });
    toggleFolderForm(false);
    await loadMeta();
    $('#f-folder').value = folder;
    updateFolderButtons();
    await loadFiles();
    toast(renaming ? `Ordner heißt jetzt „${folder}“` : `Ordner „${folder}“ angelegt`);
  } catch (err) { report(err); }
});

let searchTimer;
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => (view === 'files' ? loadFiles().catch(report) : show('files')), 250);
});
for (const id of ['#f-folder', '#f-status', '#f-type', '#f-sort']) {
  $(id).addEventListener('change', () => loadFiles().catch(report));
}
$('#tab-files').addEventListener('click', () => show('files'));
$('#tab-queue').addEventListener('click', () => show('queue'));
$('#tab-history').addEventListener('click', () => show('history'));
$('#tab-spools').addEventListener('click', () => show('spools'));
$('#tab-printers').addEventListener('click', () => show('printers'));
$('#tab-backup').addEventListener('click', () => show('backup'));
$('#open-update').addEventListener('click', () => show('update'));

// Direktlink aus dem QR-Code: /#spule-12
function openLink() {
  const id = /^#spule-(\d+)$/.exec(location.hash)?.[1];
  if (!id) return false;
  history.replaceState(null, '', location.pathname); // sonst öffnet jedes Neuladen die Spule wieder
  show('spools');
  openSpool(id).catch(report);
  return true;
}
window.addEventListener('hashchange', openLink);

if (!openLink()) refresh();
