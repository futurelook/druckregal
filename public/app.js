import { cleanBase, isLocal, qrSvg, spoolLink } from './label.js';
import { lang, locale, t, tr } from './i18n.js';
import { groupBy, monthsOf, periods, summarize } from './stats.js';
import { VIEWABLE, loadModel, offline, renderThumbnail, showViewer } from './viewer.js';

const $ = (sel) => document.querySelector(sel);
const RESULTS = { offen: t('Läuft / offen'), ok: t('Gelungen'), teilweise: t('Teilweise'), fehler: t('Fehldruck') };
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
  if (!res.ok) throw new Error(tr(data.error) ?? t`Fehler ${res.status}`);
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
  : `${(bytes / 1024 / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} MB`);
const day = (iso) => new Date(`${iso}T00:00`).toLocaleDateString(locale);
const num = (v, digits = 1) => v.toLocaleString(locale, { maximumFractionDigits: digits });
const euro = (v) => v.toLocaleString(locale, { style: 'currency', currency: 'EUR' });
const weight = (m) => (m?.grams == null ? '' : `${m.approx ? t('ca. ') : ''}${num(m.grams)} g`);
const nFiles = (n) => (n === 1 ? t`${n} Datei` : t`${n} Dateien`);
const nPrints = (n) => (n === 1 ? t`${n} Druck` : t`${n} Drucke`);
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
  fill($('#f-folder'), t('Alle Ordner'), meta.folders);
  updateFolderButtons();
  $('#open-trash').textContent = meta.trash ? t`Papierkorb (${meta.trash})` : t('Papierkorb');
  fill($('#f-type'), t('Alle Typen'), meta.types);
  if (!meta.tags.some(({ tag }) => tag === activeTag)) activeTag = '';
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
    ? nFiles(files.length) + (!projects ? '' : projects === 1 ? t`, davon ${projects} Projekt gebündelt` : t`, davon ${projects} Projekte gebündelt`)
    : $('#f-folder').value && !$('#search').value && !$('#f-status').value && !$('#f-type').value && !activeTag
      ? t('Dieser Ordner ist leer. Dateien ins Fenster ziehen, sie landen dann hier.')
      : t('Keine Dateien gefunden. Dateien ins Fenster ziehen oder in den Bibliotheksordner legen und „Neu einlesen“.');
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
  $('#select').textContent = selecting ? t('Auswahl beenden') : t('Auswählen');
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
  $('#bulk-count').textContent = n ? t`${nFiles(n)} ausgewählt` : t('Karten anklicken, um sie auszuwählen');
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
      const text = { move: t('verschoben'), tag: t('mit Tag versehen'), untag: t('Tag entfernt'), delete: t('gelöscht'), queue: t('eingereiht') }[json.action];
      toast([`${nFiles(done)} ${text}`, ...errors.slice(0, 3), errors.length > 3 && t`und ${errors.length - 3} weitere Fehler`]
        .filter(Boolean).join(' | '));
    } catch (err) { report(err); }
  };
  const ask = (label, input, buttons) => {
    formBox.replaceChildren(el('form', { onsubmit: (e) => { e.preventDefault(); buttons[0][1](); } },
      field(label, input),
      el('div', { className: 'actions' },
        buttons.map(([text, act], i) => el('button', i ? { type: 'button', onclick: act } : { className: 'primary' }, text)),
        el('button', { type: 'button', onclick: () => formBox.replaceChildren() }, t('Abbrechen')))));
    input.focus();
  };
  const move = () => {
    const folder = el('select', {}, el('option', { value: '' }, t('Hauptordner')), meta.folders.map((f) => el('option', { value: f }, f)));
    ask(t('Verschieben nach'), folder, [[t('Verschieben'), () => run({ action: 'move', folder: folder.value })]]);
  };
  const tag = () => {
    const tags = el('input', { placeholder: t('mit Komma trennen'), required: true });
    const act = (action) => () => run({ action, tags: tags.value.split(',') });
    ask('Tags', tags, [[t('Hinzufügen'), act('tag')], [t('Entfernen'), act('untag')]]);
  };
  // Von einem Projekt nur die druckfertigen Dateien einreihen, nicht auch noch das STL dazu.
  const enqueue = () => run({ action: 'queue' }, [...selected].flatMap((key) => {
    const { members } = cards.get(key);
    const sliced = members.filter((f) => f.meta?.minutes != null);
    return (sliced.length ? sliced : members.slice(0, 1)).map((f) => f.id);
  }));
  const remove = () => {
    const files = selectedFiles();
    const names = files.slice(0, 8).map((f) => `• ${f.name}`).join('\n') + (files.length > 8 ? `\n${t`… und ${files.length - 8} weitere`}` : '');
    if (confirm(`${t`${nFiles(files.length)} löschen?`}\n\n${names}\n\n${files.some((f) => f.missing) ? t('Einträge ohne vorhandene Datei werden samt Druck-Historie endgültig entfernt.') : t('Du kannst sie aus dem Papierkorb zurückholen.')}`)) run({ action: 'delete' });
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
      } }, t('Alle / keine')),
      button(t('Verschieben'), move), button('Tags', tag), button(t('In Warteschlange'), enqueue), button(t('Löschen'), remove, 'danger')),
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
      file.project_id && el('small', {}, t`Projekt · ${[...new Set(file.project_exts)].join(', ').toUpperCase()}`),
      (file.meta?.minutes || file.meta?.grams) && el('small', {}, [duration(file.meta.minutes), weight(file.meta)].filter(Boolean).join(' · ')),
      el('small', {}, [file.folder, size(file.size), file.prints ? t`${file.prints}× gedruckt` : ''].filter(Boolean).join(' · ')),
      el('div', { className: 'chips' }, file.tags.map((tag) => el('span', { className: 'chip' }, tag))),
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
          target.replaceChildren(el('span', { className: 'muted' }, t('Keine Verbindung')));
          report(err);
          return;
        }
        thumbFailed.add(file.id);
        console.warn(t`Keine Vorschau für ${file.name}: ${err.message}`);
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
      toast(t('Zurückgeholt'));
    } catch (err) { report(err); }
  };
  const dialog = $('#detail');
  dialog.replaceChildren(
    el('div', { className: 'dialog-head' },
      el('div', {}, el('h2', {}, file.name),
        el('div', { className: 'muted' }, `${file.folder || t('Hauptordner')} · ${size(file.size)}${file.trashed ? t(' · im Papierkorb') : file.missing ? t(' · Datei fehlt!') : ''}`),
        originLine(file.origin),
        file.meta && el('div', { className: 'meta' }, metaText(file.meta))),
      el('button', { onclick: () => dialog.close() }, t('Schließen'))),
    el('div', { className: 'dialog-body' },
      el('div', {}, file.trashed && el('div', { className: 'notice' },
        el('p', {}, t('Diese Datei liegt im Papierkorb.')), el('button', { onclick: restoreFile }, t('Zurückholen'))),
      viewer, !file.trashed && [projectSection(file), fileForm(file)]),
      el('div', {}, sendBox, printSection(file))),
  );
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  showPreview(viewer, file);
  fillSendBox(sendBox, file, queued).catch(report);
}

function originLine(o) {
  const parts = [o.creator && t`von ${o.creator}`, o.license && t`Lizenz: ${o.license}`].filter(Boolean).join(' · ');
  return (parts || o.url) && el('div', { className: 'muted' }, parts, parts && o.url ? ' · ' : '',
    o.url && el('a', { href: o.url, target: '_blank', rel: 'noopener noreferrer' }, t`Quelle: ${new URL(o.url).hostname}`));
}

async function showPreview(viewer, file) {
  const fallback = (text) => viewer.replaceChildren(file.thumb ? thumbImg(file) : el('span', { className: 'muted' }, text));
  if (file.missing || !VIEWABLE.has(file.ext)) return fallback(t('Für diesen Dateityp gibt es keine 3D-Ansicht.'));
  viewer.replaceChildren(el('span', { className: 'muted' }, t('Lade Modell …')));
  try {
    const object = await loadModel(file);
    if (!file.thumb) await saveThumb(file, object).catch((err) => console.warn(err.message));
    if (!viewer.isConnected) return;
    disposeViewer = showViewer(viewer, object);
  } catch (err) {
    fallback(t`Keine 3D-Ansicht: ${tr(err.message)}`);
  }
}

const metaText = (m) => [
  m.minutes != null && t`Druckzeit ${duration(m.minutes)}`, m.grams != null && `Filament ${weight(m)}`,
  m.layer && t`Schicht ${num(m.layer, 2)} mm`, m.materials.join(', '),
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
    if (!others.length) return toast(t('Keine weiteren Dateien vorhanden'));
    const select = el('select', {}, others.map((f) => el('option', { value: f.id }, f.folder ? `${f.name} (${f.folder})` : f.name)));
    picker.replaceChildren(el('form', { onsubmit: (e) => { e.preventDefault(); join(select.value); } },
      field(t('Datei dazunehmen'), select),
      el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Bündeln')),
        el('button', { type: 'button', onclick: () => picker.replaceChildren() }, t('Abbrechen')))));
  };
  const rename = () => {
    const name = el('input', { value: file.project.name, required: true });
    picker.replaceChildren(el('form', {
      onsubmit: (e) => { e.preventDefault(); act(`/api/projects/${file.project.id}`, { method: 'PATCH', json: { name: name.value } })(); },
    }, field(t('Projektname'), name), el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Speichern')),
      el('button', { type: 'button', onclick: () => picker.replaceChildren() }, t('Abbrechen')))));
  };
  return el('div', {},
    el('h3', {}, file.project ? t`Projekt: ${file.project.name}` : t('Projekt')),
    file.project
      ? el('div', { className: 'files' }, file.project.files.map((f) => el('button', {
        className: f.id === file.id ? 'active' : '', onclick: () => openDetail(f.id).catch(report),
      }, f.name)))
      : el('p', { className: 'muted' }, t('Bündle STL, 3MF und G-Code desselben Modells zu einem Eintrag mit gemeinsamer Druck-Historie.')),
    file.suggestions.length > 0 && el('div', { className: 'files' }, el('span', { className: 'muted' }, t('Passt vielleicht dazu:')),
      file.suggestions.map((f) => el('button', { title: f.folder, onclick: () => join(f.id) }, `+ ${f.name}`))),
    el('div', { className: 'actions' },
      el('button', { onclick: () => choose().catch(report) }, t('Datei dazunehmen')),
      file.project && el('button', { onclick: rename }, t('Projekt umbenennen')),
      file.project && el('button', { onclick: act(`/api/files/${file.id}/project`, { method: 'DELETE' }) }, t('Diese Datei herausnehmen'))),
    picker);
}

const spoolLabel = (s) => `${s.name} #${s.id} (${[s.location, t`noch ${num(s.remaining, 0)} g`].filter(Boolean).join(', ')})`;
function spoolSelect(spools, current) {
  const usable = spools.filter((s) => !s.archived || s.id === current);
  const select = el('select', {}, el('option', { value: '' }, t('keine Angabe')),
    usable.map((s) => el('option', { value: s.id }, spoolLabel(s))));
  select.value = current ?? '';
  return select;
}

const field = (label, input) => el('label', {}, label, input);

function fileForm(file) {
  const name = el('input', { value: file.name, required: true });
  const folder = el('input', { value: file.folder, placeholder: t('z. B. Haushalt/Küche'), list: 'dl-folders' });
  const tags = el('input', { value: file.tags.join(', '), placeholder: t('mit Komma trennen') });
  const notes = el('textarea', { value: file.notes, rows: 3 });
  // Was die App selbst gefunden hat, steht nur als Vorschlag im Feld.
  const found = (key) => (file[key] ? '' : file.origin[key]);
  const origin = {
    url: el('input', { value: file.url, placeholder: found('url') || 'https://…' }),
    creator: el('input', { value: file.creator, placeholder: found('creator') }),
    license: el('input', { value: file.license, placeholder: found('license') || t('z. B. CC BY-NC'), list: 'dl-licenses' }),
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
      toast(t('Gespeichert'));
    } catch (err) { report(err); }
  };
  const remove = async () => {
    if (!confirm(file.missing
      ? t`Den Eintrag „${file.name}“ samt Druck-Historie endgültig entfernen? Die Datei selbst fehlt bereits.`
      : t`„${file.name}“ in den Papierkorb legen? Du kannst die Datei dort zurückholen.`)) return;
    try {
      await api(`/api/files/${file.id}`, { method: 'DELETE' });
      $('#detail').close();
    } catch (err) { report(err); }
  };
  return el('form', { onsubmit: save },
    el('h3', {}, t('Datei')),
    el('div', { className: 'row' }, field('Name', name), field(t('Ordner'), folder)),
    field('Tags', tags),
    field(t('Notizen'), notes),
    field(t('Link zum Modell'), origin.url),
    el('div', { className: 'row' }, field(t('Ersteller'), origin.creator), field(t('Lizenz'), origin.license)),
    datalist('dl-licenses', [...new Set([...meta.licenses, 'CC0', 'CC BY', 'CC BY-SA', 'CC BY-NC', 'CC BY-NC-SA', 'CC BY-ND', 'CC BY-NC-ND', t('Eigenes Modell')])]),
    datalist('dl-folders', meta.folders),
    el('div', { className: 'actions' },
      el('button', { className: 'primary' }, t('Speichern')),
      !file.missing && el('a', { className: 'button', href: `/api/files/${file.id}/raw` }, t('Herunterladen')),
      el('button', { type: 'button', className: 'danger', onclick: remove }, t('Löschen'))));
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
      toast(errors[0] ?? t('In die Warteschlange aufgenommen'));
    } catch (err) { report(err); }
  };
  return [
    el('h3', {}, t`Drucke (${file.prints.length})`),
    el('div', { className: 'actions' },
      el('button', { onclick: () => edit(null) }, t('Druck eintragen')),
      !file.trashed && el('button', { onclick: enqueue }, t('In die Warteschlange'))),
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
    settings: el('textarea', { rows: 2, value: print?.settings ?? (last.settings || layer), placeholder: t('0,2 mm, 15 % Infill, Stützen …') }),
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
    el('div', { className: 'row' }, field(t('Datum'), inputs.date), field(t('Ergebnis'), inputs.result), field(t('Drucker'), inputs.printer)),
    field(t('Spule'), spool),
    el('div', { className: 'row' }, field('Material', inputs.material), field(t('Farbe'), inputs.color),
      field(t('Verbrauch (g)'), inputs.grams), field(t('Dauer (min)'), inputs.minutes)),
    field(t('Einstellungen'), inputs.settings),
    field(t('Notizen'), inputs.notes),
    datalist('dl-printers', meta.printers),
    datalist('dl-materials', meta.materials),
    el('div', { className: 'actions' },
      el('button', { className: 'primary' }, t('Speichern')),
      el('button', { type: 'button', onclick: cancel }, t('Abbrechen'))));
}

// Großansicht über der App. `photos` enthält Adressen oder neu gewählte Dateien.
function openLightbox(photos, start, alt) {
  const dialog = $('#lightbox');
  const files = [];
  const sources = photos.map((photo) => {
    if (!(photo instanceof File)) return photo;
    files.push(URL.createObjectURL(photo));
    return files.at(-1);
  });
  let index = start;
  const image = el('img', { alt });
  const count = el('span', { className: 'count' });
  const move = (step) => {
    index = (index + step + sources.length) % sources.length;
    image.src = sources[index];
    count.textContent = t`${index + 1} von ${sources.length}`;
  };
  const many = sources.length > 1;
  const arrow = (className, label, step, sign) => many
    && el('button', { type: 'button', className, title: label, 'aria-label': label, onclick: () => move(step) }, sign);
  render(dialog, image,
    arrow('prev', t('Vorheriges Foto'), -1, '‹'),
    arrow('next', t('Nächstes Foto'), 1, '›'),
    many && count,
    el('button', { type: 'button', className: 'close', title: t('Schließen'), 'aria-label': t('Schließen'), onclick: () => dialog.close() }, '×'));
  let touchX = null;
  const closed = new AbortController();
  // nicht als dialog.ontouch…: das kennen Browser ohne Touchscreen beim Laden nicht
  const onTouch = (type, handler) => dialog.addEventListener(type, handler, { signal: closed.signal, passive: true });
  dialog.onclick = (event) => { if (event.target === dialog) dialog.close(); };
  dialog.onkeydown = (event) => {
    if (many && event.key === 'ArrowLeft') move(-1);
    if (many && event.key === 'ArrowRight') move(1);
  };
  onTouch('touchstart', (event) => { touchX = event.touches.length === 1 ? event.touches[0].clientX : null; });
  onTouch('touchend', (event) => {
    const way = touchX == null ? 0 : event.changedTouches[0].clientX - touchX;
    touchX = null;
    if (many && Math.abs(way) > 50) move(way > 0 ? -1 : 1);
  });
  dialog.onclose = () => {
    closed.abort();
    dialog.replaceChildren();
    files.forEach((url) => URL.revokeObjectURL(url));
  };
  move(0);
  dialog.showModal();
}

const zoomButton = (image, open) => el('button', { type: 'button', className: 'zoom', title: t('Foto vergrößern'), 'aria-label': t('Foto vergrößern'), onclick: open }, image);

const forward = (list, i) => list.with(i - 1, list[i]).with(i, list[i - 1]);

// Erstes Foto: Hinweis „Titelbild“, alle anderen: ein Knopf zum Vorrücken
const orderMark = (i, count, move) => count > 1 && (i === 0
  ? el('span', { className: 'cover' }, t('Titelbild'))
  : el('button', { type: 'button', className: 'forward', title: t('Weiter nach vorn'), 'aria-label': t('Weiter nach vorn'), onclick: move }, '‹'));

// `changed` fehlt, wenn die Fotos nur gezeigt werden
// `sort` bekommt die neue Reihenfolge, das erste Foto ist dann das Titelbild
function photoStrip(ids, url, alt, changed, sort) {
  const remove = async (id) => {
    if (!confirm(t('Foto endgültig löschen?'))) return;
    const failed = await api(`${url}/${id}`, { method: 'DELETE' }).then(() => null, (err) => err);
    await changed(); // zeichnet den Dialog neu, eine Meldung käme sonst abhanden
    if (failed) report(failed);
  };
  return el('div', { className: 'photos' }, ids.map((id, i) => el('figure', {},
    zoomButton(el('img', { src: `${url}/${id}`, alt }), () => openLightbox(ids.map((x) => `${url}/${x}`), i, alt)),
    changed && el('button', { className: 'remove', title: t('Foto löschen'), 'aria-label': t('Foto löschen'), onclick: () => remove(id) }, '×'),
    sort && orderMark(i, ids.length, () => sort(forward(ids, i))))));
}

// Handyfotos sind oft mehrere MB groß. Lässt sich ein Bild nicht verkleinern, geht das Original hoch.
async function shrink(photo) {
  try {
    const image = await createImageBitmap(photo);
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    if (scale === 1 && photo.size < 1024 * 1024) return photo;
    const canvas = new OffscreenCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
    const pen = canvas.getContext('2d');
    pen.fillStyle = '#fff'; // JPEG kennt keine Transparenz
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  } catch { return photo; }
}

// Auf Handy und Tablet zusätzlich ein Knopf, der gleich die Kamera öffnet
const photoInput = (onchange) => {
  const input = (label, props) => el('label', { className: 'button' }, label,
    el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', hidden: true, onchange, ...props }));
  return el('div', { className: 'photo-add' },
    matchMedia('(pointer: coarse)').matches && input(t('Foto aufnehmen'), { accept: 'image/*', capture: 'environment' }),
    input(t('Foto hinzufügen'), { multiple: true }));
};

// Fotos im Formular einer Spule: Änderungen werden nur vorgemerkt und gelten erst mit dem Speichern.
// `photos` enthält Nummern vorhandener Fotos und neu gewählte Dateien.
function photoPicker(max, saved = []) {
  const photos = [...saved];
  const box = el('div', {});
  const draw = () => box.replaceChildren(...[
    el('h3', {}, t`Fotos (${photos.length} von ${max})`),
    el('div', { className: 'photos' }, photos.map((photo, i) => {
      const isNew = photo instanceof File;
      const src = isNew ? URL.createObjectURL(photo) : `/api/spool-photos/${photo}`;
      const done = () => isNew && URL.revokeObjectURL(src);
      return el('figure', {},
        zoomButton(el('img', { src, alt: t('Foto der Spule'), onload: done, onerror: done }),
          () => openLightbox(photos.map((x) => (x instanceof File ? x : `/api/spool-photos/${x}`)), i, t('Foto der Spule'))),
        el('button', { type: 'button', className: 'remove', title: t('Foto löschen'), 'aria-label': t('Foto löschen'), onclick: () => { photos.splice(photos.indexOf(photo), 1); draw(); } }, '×'),
        orderMark(i, photos.length, () => { photos.splice(i - 1, 2, photo, photos[i - 1]); draw(); }));
    })),
    photos.length < max && photoInput((event) => {
      const chosen = [...event.target.files];
      if (photos.length + chosen.length > max) toast(tr('Je Spule sind höchstens 4 Fotos möglich'));
      photos.push(...chosen.slice(0, max - photos.length));
      draw();
    }),
  ].filter(Boolean));
  draw();
  const store = async (spoolId) => {
    for (const id of saved.filter((x) => !photos.includes(x))) await api(`/api/spool-photos/${id}`, { method: 'DELETE' });
    const ids = new Map();
    for (const photo of photos.filter((x) => x instanceof File)) {
      const body = await shrink(photo);
      ids.set(photo, (await api(`/api/spools/${spoolId}/photos`, { method: 'PUT', body, type: body.type })).id);
    }
    const unsorted = [...saved.filter((x) => photos.includes(x)), ...ids.keys()];
    if (photos.some((x, i) => x !== unsorted[i])) {
      await api(`/api/spools/${spoolId}`, { method: 'PATCH', json: { photos: photos.map((x) => ids.get(x) ?? x) } });
    }
  };
  return { box, store };
}

function photoButton(url, changed, prepare = (photo) => photo) {
  const add = async (event) => {
    const input = event.target;
    input.disabled = true;
    let failed = null;
    try {
      for (const photo of input.files) {
        const body = await prepare(photo);
        await api(url, { method: 'PUT', body, type: body.type });
      }
    } catch (err) { failed = err; }
    await changed();
    if (failed) report(failed);
  };
  return photoInput(add);
}

function printCard(p, { edit, changed, title }) {
  const removePrint = async () => {
    if (!confirm(t`Druck vom ${day(p.date)} samt Fotos endgültig löschen?`)) return;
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
        p.spool_name && t`Spule: ${p.spool_name}`, p.cost != null && euro(p.cost)].filter(Boolean).join(' · ')),
    p.settings && el('p', {}, p.settings),
    p.notes && el('p', {}, p.notes),
    photoStrip(p.photos, '/api/photos', t('Druckfoto'), edit && changed),
    edit && el('div', { className: 'actions' },
      photoButton(`/api/prints/${p.id}/photos`, changed),
      el('button', { onclick: () => edit(p) }, t('Bearbeiten')),
      el('button', { className: 'danger', onclick: removePrint }, t('Löschen'))));
}

/* ---------- Drucker ---------- */

const PRINTER_TYPES = { bambu: 'Bambu Lab', klipper: 'Klipper (Moonraker)', octoprint: 'OctoPrint' };
const STATES = { idle: t('Bereit'), printing: t('Druckt'), paused: t('Pausiert'), error: t('Störung'), offline: t('Nicht erreichbar') };

async function fillSendBox(target, file, queued) {
  if (file.missing || !['gcode', '3mf'].includes(file.ext)) return;
  const wanted = (p) => (file.ext === '3mf' ? p.type === 'bambu' : p.type !== 'bambu');
  const printers = (await api('/api/printers')).filter(wanted);
  if (!printers.length) return;
  const heading = el('h3', {}, t('An Drucker senden'));
  const spools = await api('/api/spools');
  const plates = file.ext === '3mf' ? await api(`/api/files/${file.id}/plates`) : [];
  if (file.ext === '3mf' && !plates.length) {
    target.replaceChildren(heading, el('p', { className: 'muted' },
      t('Diese 3MF ist noch nicht gesliced. In Bambu Studio oder OrcaSlicer die Platte slicen und als „geslicte Datei“ exportieren.')));
    return;
  }

  const printer = el('select', {}, printers.map((p) => el('option', { value: p.id }, p.name)));
  const plate = el('select', {}, plates.map((n) => el('option', { value: n }, t`Platte ${n}`)));
  const ams = el('input', { placeholder: t('leer = externe Spule, sonst z. B. 1 oder 1, 3') });
  const spool = spoolSelect(spools);
  const warning = el('p', { className: 'warn', hidden: true });
  const check = () => {
    const s = spools.find((x) => x.id === Number(spool.value));
    const need = (file.meta?.plates?.find((p) => p.plate === Number(plate.value)) ?? file.meta)?.grams;
    const short = s && need != null && need > s.remaining;
    warning.hidden = !short;
    warning.textContent = short ? t`Achtung: Der Druck braucht etwa ${num(need)} g, auf der Spule sind noch ${num(s.remaining, 0)} g.` : '';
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
    if (start && !confirm(t`„${file.name}“ jetzt auf ${name} drucken? Ist das Druckbett frei?${warning.textContent ? `\n\n${warning.textContent}` : ''}`)) return;
    const buttons = target.querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    toast(t`Sende an ${name} …`);
    try {
      await api(`/api/files/${file.id}/send`, { method: 'POST', json: {
        printer: Number(printer.value), start, spool: Number(spool.value) || null, plate: plateNo,
        queue: start && queued?.plate === plateNo ? queued.id : null,
        ams: ams.value.split(',').map((s) => s.trim()).filter(Boolean),
      } });
      if (start && target.isConnected) await openDetail(file.id);
      toast(start ? t`Druck auf ${name} gestartet` : t`Auf ${name} hochgeladen`);
    } catch (err) { report(err); }
    buttons.forEach((b) => { b.disabled = false; });
  };
  target.replaceChildren(heading, el('form', { onsubmit: (e) => { e.preventDefault(); run(false); } },
    el('div', { className: 'row' }, field(t('Drucker'), printer), plates.length > 0 && field(t('Platte'), plate)),
    spools.length > 0 && field(t('Spule (für Historie und Restmenge)'), spool),
    warning,
    file.ext === '3mf' && field(t('AMS-Fach je Filament des Projekts (0 = unbenutzt)'), ams),
    el('div', { className: 'actions' },
      el('button', { type: 'button', className: 'primary', onclick: () => run(true) }, t('Senden und drucken')),
      el('button', {}, t('Nur hochladen')))));
}

async function loadPrinters() {
  const printers = await api('/api/printers');
  const formBox = el('div');
  const edit = (p) => formBox.replaceChildren(printerForm(p, () => formBox.replaceChildren()));
  $('#printers').replaceChildren(
    el('button', { onclick: () => edit(null) }, t('Drucker hinzufügen')),
    formBox,
    el('div', { className: 'prints' }, printers.length
      ? printers.map((p) => printerCard(p, edit))
      : el('p', { className: 'muted' }, t('Noch kein Drucker eingerichtet.'))));
}

function printerCard(p, edit) {
  const status = el('div', { className: 'muted' }, t('Frage Status ab …'));
  const remove = async () => {
    if (!confirm(t`Drucker „${p.name}“ entfernen? Die Druck-Historie bleibt erhalten.`)) return;
    await api(`/api/printers/${p.id}`, { method: 'DELETE' }).catch(report);
    refresh();
  };
  const update = async () => {
    try {
      const s = await api(`/api/printers/${p.id}/status`);
      const temps = [s.nozzle != null && t`Düse ${s.nozzle} °C`, s.bed != null && t`Bett ${s.bed} °C`,
        s.minutesLeft != null && t`noch ${duration(s.minutesLeft)}`].filter(Boolean).join(' · ');
      status.replaceChildren(
        el('span', { className: `state-${s.state}` }, STATES[s.state] ?? s.state),
        s.message ? ` · ${tr(s.message)}` : '', temps ? ` · ${temps}` : '',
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
      el('button', { onclick: () => edit(p) }, t('Bearbeiten')),
      el('button', { className: 'danger', onclick: remove }, t('Entfernen'))));
}

function printerForm(p, cancel) {
  const type = el('select', { disabled: Boolean(p) }, Object.entries(PRINTER_TYPES).map(([v, label]) => el('option', { value: v }, label)));
  if (p) type.value = p.type;
  const name = el('input', { value: p?.name ?? '', required: true });
  const host = el('input', { value: p?.host ?? '', required: true });
  const serial = el('input', { value: p?.serial ?? '' });
  const secret = el('input', { type: 'password', autocomplete: 'new-password', placeholder: p?.hasSecret ? t('unverändert') : '' });
  const serialField = field(t('Seriennummer'), serial);
  const secretLabel = el('span');
  const hint = el('p', { className: 'muted' });
  const adapt = () => {
    const kind = type.value;
    serialField.hidden = kind !== 'bambu';
    host.placeholder = { bambu: '192.168.1.50', klipper: 'http://192.168.1.50:7125', octoprint: 'http://192.168.1.50' }[kind];
    secretLabel.textContent = { bambu: t('Zugangscode'), klipper: t('API-Schlüssel (meist nicht nötig)'), octoprint: t('API-Schlüssel') }[kind];
    hint.textContent = {
      bambu: t('IP-Adresse und Zugangscode stehen am Drucker in den Netzwerk-/WLAN-Einstellungen. Zum Starten von Drucken verlangt neue Firmware den LAN-Modus mit Entwicklermodus; der LAN-Modus trennt den Drucker von Cloud und Handy-App.'),
      klipper: t('Der Server muss in Moonraker unter „trusted_clients“ erlaubt sein, sonst API-Schlüssel eintragen.'),
      octoprint: t('Den Schlüssel erzeugst du in OctoPrint unter Einstellungen → Anwendungsschlüssel.'),
    }[kind];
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
    el('div', { className: 'row' }, field(t('Typ'), type), field('Name', name), field(t('Adresse'), host)),
    el('div', { className: 'row' }, serialField, el('label', {}, secretLabel, secret)),
    hint,
    el('div', { className: 'actions' },
      el('button', { className: 'primary' }, t('Speichern')),
      el('button', { type: 'button', onclick: cancel }, t('Abbrechen'))));
}

/* ---------- Filament ---------- */

let shopOpen = false;
let spoolFilter = { q: '', material: '', location: '', archived: false, dry: false };

function swatch(s, className = 'swatch') {
  const node = el('span', { className });
  node.style.background = s.hex;
  return node;
}
const when = (iso) => {
  const days = Math.round((new Date(new Date().toDateString()) - new Date(`${iso}T00:00`)) / 86_400_000);
  return days <= 0 ? t('heute') : days === 1 ? t('gestern') : days < 30 ? t`vor ${days} Tagen` : t`am ${day(iso)}`;
};
const isLow = (s) => s.low;

async function loadSpools() {
  const spools = await api('/api/spools');
  const values = (key) => [...new Set(spools.map((s) => s[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b, lang));
  const cards = el('div');
  const summary = el('p', { className: 'muted' });

  const search = el('input', { type: 'search', placeholder: t('Hersteller, Farbe, Nummer …'), value: spoolFilter.q });
  const material = el('select');
  const location = el('select');
  fill(material, t('Alle Materialien'), values('material'));
  fill(location, t('Alle Orte'), values('location'));
  const pick = (select, value) => { if ([...select.options].some((o) => o.value === value)) select.value = value; };
  pick(material, spoolFilter.material);
  pick(location, spoolFilter.location);
  const archived = el('input', { type: 'checkbox', checked: spoolFilter.archived });
  const toDry = spools.filter((s) => s.dry_due).length;
  const dry = el('input', { type: 'checkbox', checked: spoolFilter.dry && toDry > 0 });

  const draw = () => {
    spoolFilter = { q: search.value, material: material.value, location: location.value, archived: archived.checked, dry: dry.checked };
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = spools.filter((s) => {
      const text = `#${s.id} ${s.name} ${s.brand} ${s.material} ${s.color} ${s.location} ${s.article} ${s.batch}`.toLowerCase();
      return (archived.checked || !s.archived) && (!dry.checked || s.dry_due) && (!material.value || s.material === material.value)
        && (!location.value || s.location === location.value) && words.every((w) => text.includes(w));
    });
    const active = shown.filter((s) => !s.archived);
    const total = active.reduce((sum, s) => sum + Math.max(0, s.remaining), 0);
    const worth = active.reduce((sum, s) => sum + (s.price ? (Math.max(0, s.remaining) / s.weight) * s.price : 0), 0);
    const low = active.filter(isLow).length;
    summary.textContent = !spools.length ? t('Noch keine Spulen eingetragen.')
      : [active.length === 1 ? t`${active.length} Spule` : t`${active.length} Spulen`, t`noch ${num(total / 1000, 2)} kg`,
        worth && t`Wert ${euro(worth)}`, low && t`${low} fast leer`, toDry > 0 && t`${toDry} trocknen`].filter(Boolean).join(' · ');
    cards.replaceChildren(...shown.map(spoolCard));
  };
  for (const input of [search, material, location, archived, dry]) input.addEventListener('input', draw);
  draw();
  const listed = shoppingGroups(spools);
  const shop = el('div', { hidden: !shopOpen }, shoppingList(listed));
  const shopButton = el('button', { 'aria-expanded': shopOpen, onclick: () => {
    shopOpen = !shopOpen;
    shop.hidden = !shopOpen;
    shopButton.setAttribute('aria-expanded', shopOpen);
  } }, t`Einkaufsliste (${listed.length})`);
  $('#spools').replaceChildren(
    el('div', { className: 'spool-filter' }, el('button', { className: 'primary', onclick: () => editSpool(null) }, t('Spule hinzufügen')), shopButton,
      search, material, location, el('label', {}, archived, t(' Archiv zeigen')),
      toDry > 0 && el('label', { className: 'warn' }, dry, t` Trocknen fällig (${toDry})`)),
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
  const line = (g) => [g.newest.name, g.newest.article && t`Art.-Nr. ${g.newest.article}`, `${num(g.newest.weight, 0)} g`,
    g.price != null && t`zuletzt ${euro(g.price)}`].filter(Boolean).join(', ');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(groups.map((g) => `- ${line(g)}`).join('\n'));
      toast(t('Liste kopiert'));
    } catch { toast(t('Kopieren hat der Browser nicht erlaubt')); }
  };
  const cost = groups.reduce((sum, g) => sum + (g.price ?? 0), 0);
  return el('div', { className: 'chart' },
    el('h3', {}, t('Einkaufsliste')),
    el('p', { className: 'muted' }, groups.length
      ? t`Je Sorte eine Spule${cost ? t`: etwa ${euro(cost)} nach deinen letzten Preisen` : ''}.`
      : t('Nichts zu kaufen. Spulen mit weniger als 10 % Rest erscheinen hier von selbst. Andere setzt du in der Spulenansicht auf die Liste.')),
    groups.map((g) => el('div', { className: 'print spool-card' }, swatch(g.newest, 'swatch big'),
      el('div', {}, el('strong', {}, g.newest.name),
        el('div', { className: 'muted' }, [g.newest.brand, g.newest.article && t`Art.-Nr. ${g.newest.article}`, g.price != null && t`zuletzt ${euro(g.price)}`,
          t`noch ${num(g.stock, 0)} g da`].filter(Boolean).join(' · ')),
        el('div', { className: 'actions' },
          el('button', { className: 'primary', onclick: () => editSpool(null, sameKind(g.newest), g.list) }, t('Gekauft, neue Spule anlegen')),
          el('button', { onclick: () => off(g.list) }, t('Von der Liste nehmen')))))),
    groups.length > 0 && el('button', { onclick: copy }, t('Liste kopieren')));
}

// Alles übernehmen, was zur Sorte gehört und nicht zur einzelnen Spule.
const sameKind = ({ id, location, batch, notes, archived, dried, ...rest }) => rest;

// Zahl oder Bereich wie „240–270“
const degrees = (v) => String(v).split('–').map((n) => num(Number(n))).join('–');

function spoolCard(s) {
  return el('button', { className: `print spool-card${s.archived ? ' archived' : ''}`, onclick: () => openSpool(s.id).catch(report) },
    swatch(s, 'swatch big'),
    el('div', {},
      el('div', {}, el('strong', {}, s.name), el('span', { className: 'muted' }, ` #${s.id}`)),
      el('div', { className: 'muted' }, [s.material, s.location && t`Ort: ${s.location}`,
        s.last_used && t`${when(s.last_used)} benutzt`, s.archived && t('im Archiv')].filter(Boolean).join(' · ')),
      s.dry_due && el('div', { className: 'warn' }, t('Trocknen fällig')),
      el('div', { className: isLow(s) ? 'warn' : '' }, t`${num(s.remaining)} g von ${num(s.weight, 0)} g · ${num(s.meters, 0)} m`),
      el('progress', { max: s.weight, value: Math.max(0, s.remaining) })),
    s.photos.length > 0 && el('img', { className: 'spool-photo', src: `/api/spool-photos/${s.photos[0]}`, alt: t('Foto der Spule'), loading: 'lazy' }));
}

const dialogHead = (left) => el('div', { className: 'dialog-head' }, left,
  el('button', { onclick: () => $('#detail').close() }, t('Schließen')));

function showDialog(...content) {
  const dialog = $('#detail');
  closeViewer();
  dialog.replaceChildren(...content);
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}

const MAX_SPOOL_PHOTOS = 4;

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
    if (!confirm(t`Spule „${s.name}“ endgültig löschen?${s.prints ? t` ${s.prints} Drucke verlieren dann Spule und Kosten. Für leere Spulen besser das Archiv nutzen.` : ''}${s.photos.length ? t(' Auch ihre Fotos werden gelöscht.') : ''}`)) return;
    try {
      await api(`/api/spools/${s.id}`, { method: 'DELETE' });
      $('#detail').close();
    } catch (err) { report(err); }
  };
  const copy = () => editSpool(null, sameKind(s));
  const changed = () => openSpool(s.id).catch(report);
  const row = (label, value) => [el('dt', {}, label), el('dd', {}, value === '' || value == null ? '–' : value)];
  const unit = (value, text) => (value == null ? null : `${num(value, 2)} ${text}`);

  showDialog(
    dialogHead(el('div', { className: 'spool-title' }, swatch(s, 'swatch big'),
      el('div', {}, el('h2', {}, s.name, el('span', { className: 'muted' }, ` #${s.id}`)),
        el('div', { className: 'muted' }, [s.material, unit(s.diameter ?? 1.75, 'mm'), s.last_used && t`${when(s.last_used)} benutzt`,
          s.archived && t('im Archiv')].filter(Boolean).join(' · '))))),
    el('div', { className: 'spool-body' },
      el('div', { className: 'actions' },
        el('button', { onclick: () => box.replaceChildren(weighForm(s, change, () => box.replaceChildren())) }, t('Gewicht anpassen')),
        el('button', { onclick: () => box.replaceChildren(dryForm(s, change, () => box.replaceChildren())) }, t('Getrocknet')),
        el('button', { onclick: () => editSpool(s) }, t('Bearbeiten')),
        el('button', { onclick: copy }, t('Gleiche Spule nochmal')),
        el('button', { onclick: () => box.replaceChildren(labelForm(s, () => box.replaceChildren())) }, t('Etikett drucken')),
        el('button', { onclick: () => change({ shop: s.on_list ? 0 : 1 }) }, s.on_list ? t('Von der Einkaufsliste') : t('Auf die Einkaufsliste')),
        el('button', { onclick: () => change({ archived: !s.archived }) }, s.archived ? t('Aus Archiv holen') : t('Ins Archiv')),
        el('button', { className: 'danger', onclick: remove }, t('Löschen'))),
      box,
      el('div', { className: 'spool-rest' },
        el('span', {}, el('b', { className: isLow(s) ? 'warn' : '' }, `${num(s.remaining)} g`),
          el('span', { className: 'muted' }, t` von ${num(s.weight, 0)} g übrig · ${num(s.meters, 0)} m`)),
        el('span', { className: 'muted' }, t`verbraucht ${num(s.used)} g`)),
      el('progress', { max: s.weight, value: Math.max(0, s.remaining) }),
      el('h3', {}, t`Fotos (${s.photos.length} von ${MAX_SPOOL_PHOTOS})`),
      photoStrip(s.photos, '/api/spool-photos', t('Foto der Spule'), changed, (photos) => change({ photos })),
      s.photos.length < MAX_SPOOL_PHOTOS && photoButton(`/api/spools/${s.id}/photos`, changed, shrink),
      el('div', { className: 'spool-columns' },
        el('div', {}, el('h3', {}, t('Spule')), el('dl', {},
          row(t('Ort'), s.location), row(t('Chargennummer'), s.batch), row(t('Leergewicht'), unit(s.tare, 'g')),
          row(t('Preis'), s.price == null ? null : `${euro(s.price)} (${euro((s.price / s.weight) * 1000)}/kg)`),
          row(t('Angelegt'), s.created && day(s.created)), row(t('Erste Verwendung'), s.first_used && day(s.first_used)),
          row(t('Letzte Verwendung'), s.last_used && day(s.last_used)),
          row(t('Zuletzt getrocknet'), s.dried && day(s.dried)),
          s.dry_next && row(t('Wieder trocknen'), el('span', { className: s.dry_due ? 'warn' : '' }, s.dry_due ? t`fällig seit ${day(s.dry_next)}` : t`ab ${day(s.dry_next)}`)),
          row(t('Notizen'), s.notes))),
        el('div', {}, el('h3', {}, 'Filament'), el('dl', {},
          row(t('Hersteller'), s.brand), row('Material', s.material), row(t('Farbe'), el('span', {}, swatch(s), [s.color, s.hex].filter(Boolean).join(' · '))),
          row(t('Durchmesser'), unit(s.diameter ?? 1.75, 'mm')),
          row(t('Dichte'), `${num(s.density ?? s.default_density, 2)} g/cm³${s.density == null ? t(' (üblicher Wert)') : ''}`),
          row(t('Düse'), s.nozzle_temp == null ? null : `${degrees(s.nozzle_temp)} °C`), row(t('Bett'), s.bed_temp == null ? null : `${degrees(s.bed_temp)} °C`), row(t('Artikelnummer'), s.article)))),
      el('h3', {}, t`Drucke mit dieser Spule (${s.history.length})`),
      s.history.length ? s.history.map((p) => printCard(p, {
        title: el('button', { onclick: () => openDetail(p.file_id).catch(report) }, p.file_name),
      })) : el('p', { className: 'muted' }, t('Noch keine. Wähle die Spule aus, wenn du einen Druck einträgst oder startest.'))),
  );
}

function weighForm(s, change, cancel) {
  const mode = el('select', {}, el('option', { value: 'rest' }, t('Rest direkt eingeben')), el('option', { value: 'scale' }, t('Spule auf die Waage gelegt')));
  if (s.tare != null) mode.value = 'scale';
  const value = el('input', { type: 'number', min: 0, step: 'any', required: true });
  const tare = el('input', { type: 'number', min: 0, step: 'any', value: s.tare ?? '' });
  const valueLabel = el('span');
  const tareField = field(t('Leergewicht der Spule (g)'), tare);
  const result = el('p', { className: 'muted' });
  const rest = () => (mode.value === 'scale' ? Number(value.value) - Number(tare.value) : Number(value.value));
  const adapt = () => {
    const scale = mode.value === 'scale';
    tareField.hidden = !scale;
    tare.required = scale;
    valueLabel.textContent = scale ? t('Gewicht laut Waage (g)') : t('Rest (g)');
    result.textContent = value.value && (!scale || tare.value) ? t`Neuer Rest: ${num(rest())} g (bisher ${num(s.remaining)} g)` : '';
  };
  for (const input of [mode, value, tare]) input.addEventListener('input', adapt);
  adapt();
  return el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    if (rest() < 0) return toast(t('Das Leergewicht ist größer als das gewogene Gewicht'));
    change({ remaining: rest(), ...(mode.value === 'scale' ? { tare: tare.value } : {}) });
  } },
  el('div', { className: 'row' }, field(t('Methode'), mode), el('label', {}, valueLabel, value), tareField),
  result,
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Übernehmen')),
    el('button', { type: 'button', onclick: cancel }, t('Abbrechen'))));
}

function dryForm(s, change, cancel) {
  const dried = el('input', { type: 'date', value: new Date().toLocaleDateString('sv-SE'), required: true });
  const days = dryDaysInput(s.dry_days);
  return el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    change({ dried: dried.value, dry_days: days.value });
  } },
  el('div', { className: 'row' }, field(t('Getrocknet am'), dried), field(t('Erinnern nach (Tage)'), days)),
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Übernehmen')),
    el('button', { type: 'button', onclick: cancel }, t('Abbrechen'))));
}
const dryDaysInput = (value) => el('input', { type: 'number', min: 1, max: 3650, step: 1, value: value ?? '', placeholder: t('leer = nie erinnern') });

function labelContent(s, base) {
  return [
    base && qrSvg(spoolLink(base, s.id)),
    el('div', { className: 'label-text' },
      el('b', {}, s.name),
      el('div', {}, swatch(s), [s.material, s.color].filter(Boolean).join(' · ')),
      el('div', {}, [s.nozzle_temp != null && t`Düse ${degrees(s.nozzle_temp)} °C`, s.bed_temp != null && t`Bett ${degrees(s.bed_temp)} °C`].filter(Boolean).join(' · ')),
      s.tare != null && el('div', {}, t`Leergewicht ${num(s.tare)} g`),
      el('b', { className: 'number' }, `#${s.id}`)),
  ].filter(Boolean);
}

// Vorschau des Etiketts. Die Adresse steckt im QR-Code und wird im Browser gemerkt.
function labelForm(s, cancel) {
  const base = el('input', { value: localStorage.getItem('label-base') ?? location.origin, placeholder: t('leer = ohne QR-Code') });
  const preview = el('div', { className: 'label' });
  const hint = el('p', { className: 'muted' });
  const draw = () => {
    const url = cleanBase(base.value);
    preview.replaceChildren(...labelContent(s, url));
    hint.className = url && isLocal(url) ? 'warn' : 'muted';
    hint.textContent = !base.value.trim() ? t('Das Etikett wird ohne QR-Code gedruckt.')
      : !url ? t('Diese Adresse ist ungültig, das Etikett hat so keinen QR-Code.')
        : isLocal(url) ? t('Diese Adresse funktioniert nur auf diesem PC. Fürs Handy die Adresse eintragen, unter der Druckregal im Heimnetz erreichbar ist, z. B. http://192.168.1.20:8080.')
          : t`Der QR-Code öffnet ${spoolLink(url, s.id)}. Ändert sich die Adresse später, musst du die Etiketten neu drucken.`;
  };
  base.addEventListener('input', draw);
  draw();
  return el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    localStorage.setItem('label-base', base.value.trim());
    $('#label').replaceChildren(...labelContent(s, cleanBase(base.value)));
    window.print();
  } },
  field(t('Adresse von Druckregal für den QR-Code'), base), hint, preview,
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Drucken')),
    el('button', { type: 'button', onclick: cancel }, t('Abbrechen'))));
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
    name: text('name', { placeholder: t('leer = Hersteller, Material, Farbe') }),
    weight: number('weight', { value: start.weight ?? 1000, required: true }),
    price: number('price'),
    tare: number('tare'),
    location: text('location', { list: 'dl-locations', placeholder: t('AMS 2-1, Regal …') }),
    batch: text('batch'),
    article: text('article'),
    diameter: number('diameter', { value: start.diameter ?? 1.75 }),
    density: number('density', { placeholder: t('leer = üblicher Wert') }),
    nozzle_temp: text('nozzle_temp', { placeholder: t('z. B. 240-270') }),
    bed_temp: text('bed_temp', { placeholder: t('z. B. 65-75') }),
    dried: el('input', { type: 'date', value: start.dried ?? '' }),
    dry_days: dryDaysInput(start.dry_days),
    notes: el('textarea', { rows: 2, value: start.notes ?? '' }),
  };
  if (!s) inputs.remaining = el('input', { type: 'number', min: 0, step: 'any', placeholder: t('leer = voll') });
  const photos = photoPicker(MAX_SPOOL_PHOTOS, s?.photos);
  const submit = async (event) => {
    event.preventDefault();
    const button = event.submitter ?? event.target.querySelector('button.primary');
    if (button.disabled) return;
    button.disabled = true; // sonst legt ein zweiter Klick während des Hochladens noch eine Spule an
    const json = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]));
    try {
      const saved = await api(s ? `/api/spools/${s.id}` : '/api/spools', { method: s ? 'PATCH' : 'POST', json });
      for (const b of bought) await api(`/api/spools/${b.id}`, { method: 'PATCH', json: { shop: 0 } });
      let failed = null; // die Spule ist schon gespeichert, fehlende Fotos lassen sich in ihrer Ansicht nachholen
      try { await photos.store(saved.id); } catch (err) { failed = err; }
      await openSpool(saved.id);
      if (failed) report(failed); else toast(t('Gespeichert'));
    } catch (err) { report(err); } finally { button.disabled = false; }
  };
  showDialog(
    dialogHead(el('h2', {}, s ? t`${s.name} bearbeiten` : t('Neue Spule'))),
    el('form', { className: 'spool-body', onsubmit: submit },
      el('h3', {}, 'Filament'),
      el('div', { className: 'row' }, field(t('Hersteller'), inputs.brand), field('Material', inputs.material), field(t('Farbe'), inputs.color), field(t('Farbton'), inputs.hex)),
      field('Name', inputs.name),
      el('div', { className: 'row' }, field(t('Düse (°C)'), inputs.nozzle_temp), field(t('Bett (°C)'), inputs.bed_temp),
        field(t('Durchmesser (mm)'), inputs.diameter), field(t('Dichte (g/cm³)'), inputs.density)),
      el('h3', {}, t('Spule')),
      el('div', { className: 'row' }, field(t('Filament auf voller Spule (g)'), inputs.weight),
        inputs.remaining && field(t('Jetziger Rest (g)'), inputs.remaining), field(t('Preis (€)'), inputs.price), field(t('Leergewicht der Spule (g)'), inputs.tare)),
      el('div', { className: 'row' }, field(t('Ort'), inputs.location), field(t('Chargennummer'), inputs.batch), field(t('Artikelnummer'), inputs.article)),
      el('div', { className: 'row' }, field(t('Zuletzt getrocknet'), inputs.dried), field(t('Erinnern nach (Tage)'), inputs.dry_days)),
      field(t('Notizen'), inputs.notes),
      photos.box,
      datalist('dl-brands', known('brand')),
      datalist('dl-spool-materials', known('material', ['PLA', 'PETG', 'ABS', 'ASA', 'TPU'])),
      datalist('dl-locations', known('location')),
      el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Speichern')),
        el('button', { type: 'button', onclick: () => (s ? openSpool(s.id).catch(report) : $('#detail').close()) }, t('Abbrechen')))),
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
      ? el('p', {}, el('strong', {}, `${nPrints(count)} · ${duration(sum('minutes'))} · ${num(sum('grams'), 0)} g`),
        unknown > 0 && el('span', { className: 'muted' }, t` · ${unknown} ohne Druckdaten, nicht mitgerechnet`))
      : el('p', { className: 'muted' }, t('Noch nichts geplant. Öffne eine Datei und klick auf „In die Warteschlange“, oder nimm bei den Dateien „Auswählen“ für mehrere auf einmal.')),
    items.length > 0 && el('p', { className: short ? 'warn' : 'muted' },
      short ? (short === 1 ? t`Bei ${short} Eintrag reicht die gewählte Spule nicht.` : t`Bei ${short} Einträgen reicht die gewählte Spule nicht.`)
        : open ? (open === 1 ? t`Bei ${open} Eintrag ist noch keine Spule gewählt.` : t`Bei ${open} Einträgen ist noch keine Spule gewählt.`) : t('Das Filament auf den gewählten Spulen reicht.')),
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
    if (confirm(t`„${q.name}“ als gedruckt in die Historie eintragen?${q.spool_id ? t(' Das Filament wird von der Spule abgezogen.') : ''}`)) change(`${url}/done`, { method: 'POST' });
  };
  return el('div', { className: 'print queue-item' },
    el('div', { className: 'preview' }, q.thumb ? thumbImg({ id: q.file_id, mtime: q.mtime }) : el('span', { className: 'muted' }, q.ext.toUpperCase())),
    el('div', {},
      el('strong', {}, q.name + (q.plate_count > 1 ? t` · Platte ${q.plate}` : '')),
      el('div', { className: q.missing ? 'warn' : 'muted' }, q.missing ? t('Datei fehlt')
        : [duration(q.minutes), q.grams != null && `${num(q.grams)} g`].filter(Boolean).join(' · ') || t('Keine Druckdaten, noch nicht gesliced')),
      q.short > 0 && el('div', { className: 'warn' }, t`Auf der Spule fehlen etwa ${num(q.short)} g.`),
      el('div', { className: 'fields' }, el('label', {}, t('Anzahl'), amount), spools.length > 0 && el('label', {}, t('Spule'), spool)),
      el('div', { className: 'actions' },
        usable && el('button', { className: 'primary', onclick: () => openDetail(q.file_id, q).catch(report) }, t('An Drucker senden')),
        el('button', { onclick: done }, t('Gedruckt')),
        el('button', { disabled: first, title: t('Nach oben'), 'aria-label': t('Nach oben'), onclick: () => patch({ move: 'up' }) }, '↑'),
        el('button', { disabled: last, title: t('Nach unten'), 'aria-label': t('Nach unten'), onclick: () => patch({ move: 'down' }) }, '↓'),
        !first && el('button', { onclick: () => patch({ move: 'top' }) }, t('Als Nächstes')),
        el('button', { onclick: () => openDetail(q.file_id).catch(report) }, t('Datei öffnen')),
        el('button', { className: 'danger', onclick: () => change(url, { method: 'DELETE' }) }, t('Entfernen')))));
}

/* ---------- Backup ---------- */

const KINDS = { cloud: 'Cloud', nas: t('NAS / Netzwerk'), disk: t('Festplatte / USB'), same: t('Notlösung') };
const moment = (value) => new Date(value).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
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
    toast(t('Sichere …'));
    try {
      const next = await api('/api/backup/run', { method: 'POST' });
      await loadBackup(next);
      const failed = next.targets.filter((x) => x.error).length;
      toast(failed ? t`${failed} von ${next.targets.length} Zielen fehlgeschlagen` : t('Backup fertig'));
    } catch (err) { report(err); event.target.disabled = false; }
  };
  const files = el('input', { type: 'checkbox', checked: state.files,
    onchange: () => change('/api/backup', { method: 'PATCH', json: { files: files.checked } }) });
  $('#backup').replaceChildren(
    el('p', { className: 'muted' }, t`Druckregal sichert einmal am Tag Spulen, Historie, Tags, Notizen, Projekte, Warteschlange und Fotos. Es bleiben die letzten ${state.keepDays} Tage erhalten. Die Zugangscodes deiner Drucker sind nicht enthalten.`),
    el('div', { className: 'actions' },
      state.targets.length > 0 && el('button', { className: 'primary', onclick: run }, t('Jetzt sichern')),
      el('button', { onclick: () => targetForm(formBox, change).catch(report) }, t('Ziel hinzufügen'))),
    el('label', { className: 'check' }, files, t('Auch die Druckdateien sichern (STL, 3MF, G-Code), braucht deutlich mehr Platz')),
    formBox,
    ...(state.targets.length ? state.targets.map((target) => targetCard(target, change))
      : [el('p', { className: 'warn' }, t('Noch kein Ziel eingerichtet, es wird nichts gesichert.'))]));
}

async function targetForm(formBox, change) {
  const choice = el('select', {}, el('option', { value: '' }, t('Suche Laufwerke …')));
  const dir = el('input', { required: true, placeholder: t('z. B. D:\\ oder \\\\NAS\\Freigabe\\Ordner') });
  const hint = el('p', { className: 'muted' });
  let found = [];
  const adapt = () => {
    const kind = found.find((f) => f.dir === dir.value)?.kind;
    hint.className = kind === 'same' ? 'warn' : 'muted';
    hint.textContent = t`Dort legt die App den Ordner „Druckregal-Backup“ an. ${{
      cloud: t('Hochgeladen wird er vom Cloud-Programm auf diesem PC. Es muss laufen und angemeldet sein.'),
      same: t('Schützt nicht, wenn die Festplatte ausfällt.'),
    }[kind] ?? ''}`;
  };
  choice.addEventListener('change', () => { dir.value = choice.value; adapt(); });
  dir.addEventListener('input', adapt);
  adapt();
  formBox.replaceChildren(el('form', { className: 'print', onsubmit: (event) => {
    event.preventDefault();
    change('/api/backup/targets', { method: 'POST', json: { dir: dir.value } }, t('Ziel eingetragen. Mit „Jetzt sichern“ kannst du es gleich testen.'));
  } },
  field(t('Gefundene Speicherorte'), choice), field(t('Ordner (du kannst den Pfad ergänzen)'), dir), hint,
  el('div', { className: 'actions' }, el('button', { className: 'primary' }, t('Hinzufügen')),
    el('button', { type: 'button', onclick: () => formBox.replaceChildren() }, t('Abbrechen')))));
  found = await api('/api/backup/suggestions');
  choice.replaceChildren(el('option', { value: '' }, found.length ? t('Bitte wählen') : t('Nichts gefunden, bitte den Pfad eintragen')),
    ...Object.entries(KINDS).filter(([kind]) => found.some((f) => f.kind === kind)).map(([kind, label]) => el('optgroup', { label },
      found.filter((f) => f.kind === kind).map((f) => el('option', { value: f.dir }, tr(f.label))))));
}

function targetCard(x, change) {
  const select = el('select', { 'aria-label': t('Sicherung') }, x.backups.map((name) => el('option', { value: name }, backupTime(name))));
  const remove = () => {
    if (confirm(t`Nicht mehr nach „${x.folder}“ sichern? Vorhandene Sicherungen bleiben dort liegen.`)) {
      change(`/api/backup/targets?${new URLSearchParams({ dir: x.dir })}`, { method: 'DELETE' });
    }
  };
  const restore = async () => {
    if (!confirm(t`Stand vom ${backupTime(select.value)} wiederherstellen?\n\nAlles, was du seitdem in Druckregal eingetragen hast, wird ersetzt. Der jetzige Stand wird vorher in data/druckregal.db.vor-wiederherstellung abgelegt. Druckdateien werden nicht gelöscht oder überschrieben.`)) return;
    toast(t('Stelle wieder her …'));
    try {
      const r = await api('/api/backup/restore', { method: 'POST', json: { dir: x.dir, name: select.value } });
      await loadBackup();
      toast(t`Wiederhergestellt: ${r.prints} Drucke, ${r.spools} Spulen${r.files ? t`, ${r.files} Druckdateien` : ''}`);
    } catch (err) { report(err); }
  };
  return el('div', { className: 'print' },
    el('strong', { className: 'path' }, x.folder),
    el('div', { className: 'muted' }, x.last ? t`Zuletzt gesichert: ${moment(x.last)}` : t('Noch nicht gesichert')),
    x.error && el('div', { className: 'warn' }, t`Letzter Versuch fehlgeschlagen: ${tr(x.error)}`),
    el('div', { className: 'actions' },
      x.backups.length > 0 && [select, el('button', { onclick: restore }, t('Wiederherstellen'))],
      el('button', { className: 'danger', onclick: remove }, t('Ziel entfernen'))));
}

/* ---------- Historie ---------- */

const MEASURES = {
  count: [t('Drucke'), (v) => num(v, 0)], grams: ['Filament', (v) => `${num(v, 0)} g`],
  minutes: [t('Druckzeit'), (v) => `${num(v / 60, 1)} h`], cost: [t('Kosten'), euro],
};
let statPeriod = 'last';
let statMeasure = 'count';
const percent = (v) => (v == null ? '–' : `${num(v * 100, 0)} %`);

async function loadHistory() {
  const all = await api('/api/prints');
  if (!all.length) {
    $('#history').replaceChildren(el('p', { className: 'muted' }, t('Noch keine Drucke eingetragen. Sobald du Drucke einträgst, siehst du hier auch die Statistik.')));
    return;
  }
  const options = periods(all, t('Letzte 12 Monate'));
  if (!options.some((o) => o.value === statPeriod)) statPeriod = 'last';
  const months = monthsOf(statPeriod);
  const prints = all.filter((p) => p.date.slice(0, 7) >= months[0] && p.date.slice(0, 7) <= months[11]);
  const total = summarize(prints);
  const redraw = () => loadHistory().catch(report);
  const period = el('select', { 'aria-label': t('Zeitraum') }, options.map((o) => el('option', { value: o.value }, o.label)));
  period.value = statPeriod;
  period.addEventListener('change', () => { statPeriod = period.value; redraw(); });
  const tile = (label, value, note) => el('div', { className: 'tile' }, el('small', {}, label), el('b', {}, value), note && el('small', {}, note));

  render($('#history'),
    el('div', { className: 'stat-filter' }, period, Object.entries(MEASURES).map(([key, [label]]) => el('button', {
      className: key === statMeasure ? 'active' : '', 'aria-pressed': key === statMeasure, onclick: () => { statMeasure = key; redraw(); },
    }, label))),
    el('div', { className: 'tiles' },
      tile(t('Drucke'), num(total.count, 0)),
      tile(t('Druckzeit'), `${num(total.minutes / 60, 1)} h`),
      tile('Filament', total.grams >= 1000 ? `${num(total.grams / 1000, 2)} kg` : `${num(total.grams, 0)} g`),
      tile(t('Filamentkosten'), euro(total.cost), total.unpriced > 0 && t`${total.unpriced} ohne Preis`),
      tile(t('Fehldrucke'), percent(total.rate), total.finished > 0 && t`${total.failed} von ${total.finished}`)),
    monthChart(months, prints),
    prints.length > 0 && statTable(t('Nach Material'), groupBy(prints, 'material', t('ohne Angabe'))),
    prints.length > 0 && statTable(t('Nach Drucker'), groupBy(prints, 'printer', t('ohne Angabe'))),
    el('h3', {}, t('Alle Drucke im Zeitraum')),
    ...(prints.length ? prints.map((p) => printCard(p, {
      title: el('button', { onclick: () => openDetail(p.file_id).catch(report) }, p.file_name + (p.file_trashed ? t(' (im Papierkorb)') : '')),
    })) : [el('p', { className: 'muted' }, t('Keine Drucke in diesem Zeitraum.'))]));
}

function monthChart(months, prints) {
  const [label, format] = MEASURES[statMeasure];
  const rows = months.map((month) => {
    const date = new Date(`${month}-01T00:00`);
    return {
      short: date.toLocaleDateString(locale, { month: 'short' }), name: date.toLocaleDateString(locale, { month: 'long', year: 'numeric' }),
      ...summarize(prints.filter((p) => p.date.startsWith(month))),
    };
  });
  const max = Math.max(...rows.map((r) => r[statMeasure]));
  return el('div', { className: 'chart' },
    el('h3', {}, t`${label} pro Monat`),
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
    el('details', {}, el('summary', {}, t('Als Tabelle')), statTable(t('Monat'), rows, false)));
}

function statTable(title, rows, heading = true) {
  return el('div', {}, heading && el('h3', {}, title), el('div', { className: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ['', t('Drucke'), t('Druckzeit'), 'Filament', t('Kosten'), t('Fehlerquote')].map((h) => el('th', {}, h)))),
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
  const history = (n) => (!n ? '' : ` ${n === 1 ? t`${n} Druck samt Fotos verschwindet dann auch aus der Historie.` : t`${n} Drucke samt Fotos verschwinden dann auch aus der Historie.`}`);
  $('#trash').replaceChildren(
    el('div', { className: 'count-row' },
      el('div', {}, el('h2', {}, t('Papierkorb')), el('span', { className: 'muted' }, files.length
        ? `${nFiles(files.length)} · ${size(files.reduce((n, f) => n + f.size, 0))}` : t('Der Papierkorb ist leer.'))),
      el('div', { className: 'actions' },
        el('button', { onclick: () => show('files') }, t('Zurück zu den Dateien')),
        files.length > 0 && el('button', { className: 'danger', onclick: () => {
          if (confirm(t`${nFiles(files.length)} endgültig löschen? Das lässt sich nicht rückgängig machen.${history(lost)}`)) act('/api/trash', 'DELETE', t('Papierkorb geleert'));
        } }, t('Papierkorb leeren')))),
    ...files.map((f) => el('div', { className: 'print queue-item' },
      el('div', { className: 'preview' }, f.thumb ? thumbImg(f) : el('span', { className: 'muted' }, f.ext.toUpperCase())),
      el('div', {},
        el('strong', {}, f.name),
        el('div', { className: 'muted' }, [t`gelöscht am ${moment(f.trashed)}`, t`aus ${f.from.split('/').slice(0, -1).join('/') || t('Hauptordner')}`,
          size(f.size), f.prints && t`${f.prints}× gedruckt`].filter(Boolean).join(' · ')),
        !f.available && el('div', { className: 'warn' }, t('Die Datei selbst ist nicht mehr vorhanden.')),
        el('div', { className: 'actions' },
          f.available && el('button', { onclick: () => act(`/api/trash/${f.id}/restore`, 'POST', t`„${f.name}“ zurückgeholt`) }, t('Zurückholen')),
          el('button', { className: 'danger', onclick: () => {
            if (confirm(t`„${f.name}“ endgültig löschen? Das lässt sich nicht rückgängig machen.${history(f.prints)}`)) act(`/api/trash/${f.id}`, 'DELETE', t('Endgültig gelöscht'));
          } }, t('Endgültig löschen')))))));
}
$('#open-trash').addEventListener('click', () => show('trash'));

/* ---------- Updates ---------- */

const BY_HAND = {
  docker: t('In Docker aktualisierst du auf dem Server: im Ordner mit der docker-compose.yml „docker compose pull“ und danach „docker compose up -d“ ausführen.'),
  git: t('Dieser Ordner wird mit Git verwaltet. Führe dort „git pull“ und „npm install“ aus und starte Druckregal neu.'),
  manual: t('Lade die neue Version von GitHub, ersetze die Programmdateien und starte Druckregal neu. Die Ordner data und library bleiben, wie sie sind.'),
};

function updateBar(s) {
  const bar = $('#update-bar');
  bar.hidden = !s.available || s.installing;
  render(bar, s.available && el('span', {}, t`Version ${s.available.version} ist da.`), el('button', { onclick: () => show('update') }, t('Ansehen')));
}

async function loadUpdate(state) {
  const s = state ?? await api('/api/update');
  updateBar(s);
  const run = (url, options) => async (event) => {
    event.target.disabled = true;
    try { await loadUpdate(await api(url, options)); } catch (err) { report(err); await loadUpdate().catch(report); }
  };
  const install = async (event) => {
    if (!confirm(t`Version ${s.available.version} installieren? Druckregal startet dabei neu. Deine Datenbank wird vorher gesichert.`)) return;
    event.target.disabled = true;
    event.target.textContent = t('Lade Update …');
    try {
      await api('/api/update/install', { method: 'POST' });
      $('#update').replaceChildren(el('p', {}, t('Druckregal startet neu. Die Seite lädt gleich von selbst …')));
      await waitForRestart();
    } catch (err) { report(err); await loadUpdate().catch(report); }
  };
  const auto = el('input', { type: 'checkbox', checked: s.enabled, onchange: () => api('/api/update', { method: 'PATCH', json: { enabled: auto.checked } }).then(loadUpdate).catch(report) });
  render($('#update'),
    el('h2', {}, `Druckregal ${s.version}`),
    s.result && el('p', { className: s.result.ok ? 'muted' : 'warn' }, s.result.ok ? t`Version ${s.result.version} wurde installiert.` : t`Update auf ${s.result.version}: ${tr(s.result.error)}`),
    s.available && el('div', { className: 'notice' },
      el('h3', {}, t`Version ${s.available.version} ist da`),
      s.available.notes && el('div', { className: 'release-notes' }, s.available.notes),
      s.mode !== 'auto' && el('p', {}, BY_HAND[s.mode]),
      el('div', { className: 'actions' },
        s.mode === 'auto' && el('button', { className: 'primary', disabled: s.installing, onclick: install }, s.installing ? t('Update läuft …') : t('Jetzt aktualisieren')),
        el('a', { href: s.available.url, target: '_blank', rel: 'noopener noreferrer' }, t('Auf GitHub ansehen')))),
    ...(s.configured ? [
      el('p', { className: 'muted' }, s.error ? t`Letzte Prüfung fehlgeschlagen: ${tr(s.error)}`
        : s.checked ? t`Zuletzt geprüft am ${moment(s.checked)}.${s.available ? '' : t(' Du hast die neueste Version.')}` : t('Noch nicht geprüft.')),
      el('div', { className: 'actions' }, el('button', { onclick: run('/api/update/check', { method: 'POST' }) }, t('Jetzt prüfen'))),
      el('label', { className: 'check' }, auto, t('Einmal am Tag auf GitHub nach einer neuen Version suchen')),
    ] : [el('p', { className: 'muted' }, t('Es ist noch keine Update-Quelle eingetragen, deshalb wird nicht nach neuen Versionen gesucht.'))]));
}

async function waitForRestart() {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  for (let i = 0; i < 200; i++) {
    const s = await api('/api/update').catch(() => null);
    if (s?.result && !s.installing) return location.reload();
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(t('Druckregal meldet sich nicht. Bitte schau auf dem Rechner nach, auf dem es läuft'));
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
    toast(t`Lade hoch (${done + errors.length + 1}/${files.length}): ${file.name}`);
    try {
      await api(`/api/upload?${new URLSearchParams({ folder, name: file.name })}`, { method: 'PUT', body: file });
      done++;
    } catch (err) { errors.push(`${file.name}: ${err.message}`); }
  }
  await refresh();
  toast(errors.length ? errors.join(' | ') : t`${done} hochgeladen${folder ? t` nach ${folder}` : ''}`);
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
  toast(t('Lese Bibliothek ein …'));
  try {
    const r = await api('/api/scan', { method: 'POST' });
    await refresh();
    toast(t`${r.total} Dateien: ${r.added} neu, ${r.updated} geändert, ${r.moved} verschoben, ${r.missing} fehlen`);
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
  $('#folder-submit').textContent = t('Umbenennen');
  toggleFolderForm(true);
  $('#folder-name').focus();
});

$('#delete-folder').addEventListener('click', async () => {
  const folder = $('#f-folder').value;
  try {
    const { length } = await api(`/api/files?${new URLSearchParams({ folder })}`);
    if (!confirm(length
      ? t`Ordner „${folder}“ mit ${nFiles(length)} löschen, auch in Unterordnern? Die Dateien kommen in den Papierkorb.`
      : t`Leeren Ordner „${folder}“ löschen?`)) return;
    await api(`/api/folders?${new URLSearchParams({ folder })}`, { method: 'DELETE' });
    toast(t`Ordner „${folder}“ gelöscht`);
  } catch (err) { report(err); }
  refresh();
});

$('#new-folder').addEventListener('click', () => {
  renaming = '';
  $('#folder-submit').textContent = t('Anlegen');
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
    toast(renaming ? t`Ordner heißt jetzt „${folder}“` : t`Ordner „${folder}“ angelegt`);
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
