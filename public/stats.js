// Auswertung der Druck-Historie. Ohne DOM, damit die Tests sie prüfen können.

export function periods(prints) {
  const years = [...new Set(prints.map((p) => p.date.slice(0, 4)))].sort().reverse();
  return [{ value: 'last', label: 'Letzte 12 Monate' }, ...years.map((y) => ({ value: y, label: y }))];
}

// Die zwölf Monate des Zeitraums als "2026-12"
export function monthsOf(period, today = new Date()) {
  const start = period === 'last' ? new Date(today.getFullYear(), today.getMonth() - 11, 1) : new Date(Number(period), 0, 1);
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
}

export function summarize(prints) {
  const sum = (key) => prints.reduce((total, p) => total + (p[key] ?? 0), 0);
  const finished = prints.filter((p) => p.result !== 'offen').length; // laufende Drucke zählen nicht zur Fehlerquote
  const failed = prints.filter((p) => p.result === 'fehler').length;
  return {
    count: prints.length, grams: sum('grams'), minutes: sum('minutes'), cost: sum('cost'), finished, failed,
    rate: finished ? failed / finished : null,
    unpriced: prints.filter((p) => p.cost == null).length,
  };
}

export function groupBy(prints, key) {
  const groups = new Map();
  for (const p of prints) {
    const name = p[key].trim() || 'ohne Angabe';
    groups.set(name, [...(groups.get(name) ?? []), p]);
  }
  return [...groups].map(([name, list]) => ({ name, ...summarize(list) })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'de'));
}
