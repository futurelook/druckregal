// Sprache der Oberfläche. Der deutsche Text im Code ist zugleich der Schlüssel, en.js enthält die Übersetzung.
import { messages, texts } from './en.js';

const page = typeof document !== 'undefined';

function choose() {
  let saved = null;
  try { saved = localStorage.getItem('lang'); } catch { /* Speicher gesperrt */ }
  return saved ?? (navigator.language.toLowerCase().startsWith('de') ? 'de' : 'en');
}

export const lang = page ? choose() : 'de';
// Wer die App auf Englisch nutzt, behält das Datumsformat seines Browsers (3/14 oder 14/03).
export const locale = lang === 'de' ? 'de-DE' : page && navigator.language.startsWith('en') ? navigator.language : 'en-GB';

const insert = (text, values) => text.replace(/\{(\d+)\}/g, (_, i) => values[i]);

// t('Text') oder t`Text mit ${wert}`
export function t(text, ...values) {
  const key = Array.isArray(text) ? text.reduce((all, part, i) => `${all}{${i - 1}}${part}`) : text;
  return insert(lang === 'en' ? texts[key] ?? key : key, values);
}

const patterns = Object.entries(messages).filter(([key]) => key.includes('{0}')).map(([key, text]) => [
  new RegExp(`^${key.split(/\{\d+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([^]+?)')}$`), text]);

// Übersetzt fertige Meldungen vom Server und aus den Workern, auch mit vorangestelltem Dateinamen ("teil.stl: Meldung").
export function toEnglish(message) {
  if (Object.hasOwn(messages, message)) return messages[message];
  for (const [pattern, text] of patterns) {
    const found = pattern.exec(message);
    if (found) return insert(text, found.slice(1).map((v) => (Object.hasOwn(messages, v) ? messages[v] : v)));
  }
  for (let i = message.indexOf(': '); i >= 0; i = message.indexOf(': ', i + 1)) {
    const rest = message.slice(i + 2);
    const translated = toEnglish(rest);
    if (translated !== rest) return message.slice(0, i + 2) + translated;
  }
  return message;
}
export const tr = (message) => (lang === 'en' && message ? toEnglish(String(message)) : message);

function translatePage() {
  document.documentElement.lang = lang;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.data.trim();
    if (!text || lang === 'de') continue;
    walker.currentNode.data = walker.currentNode.data.replace(text, () => t(walker.currentNode.parentElement.dataset.key ?? text));
  }
  for (const node of document.querySelectorAll('[title], [placeholder]')) {
    for (const key of ['title', 'placeholder']) if (node[key]) node[key] = t(node[key]);
  }
  const select = document.querySelector('#lang');
  select.value = lang;
  select.addEventListener('change', () => {
    localStorage.setItem('lang', select.value);
    location.reload();
  });
}
if (page) translatePage();
