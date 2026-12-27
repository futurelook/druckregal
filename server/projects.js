// Zusammengehörige Dateien (STL, 3MF, G-Code …) unter einem Projekt bündeln.

// Name ohne Endung, Cura-Druckerkürzel ("CE6_") und Kopiezähler ("(2)").
export function stemOf(name) {
  return name
    .replace(/(\.gcode)?\.[^.]+$/i, '')
    .replace(/^[A-Z][A-Z0-9]{1,5}_(?=.)/, '')
    .replace(/\s*\(\d+\)$/, '')
    .trim();
}

export function isSimilar(a, b) {
  const [short, long] = [stemOf(a).toLowerCase(), stemOf(b).toLowerCase()].sort((x, y) => x.length - y.length);
  if (short === long) return short !== '';
  // "Halter" passt zu "Halter_0.2mm", aber nicht zu "Halterung"
  return short.length >= 4 && long.startsWith(short) && /[\s_.-]/.test(long[short.length]);
}

export function createProjects(db) {
  // Ein Projekt mit nur einer Datei ist keins mehr.
  const tidy = () => db.exec(`DELETE FROM projects WHERE
    (SELECT COUNT(*) FROM files f WHERE f.project_id = projects.id) < 2`);

  return {
    tidy,

    of(file) {
      if (!file.project_id) return null;
      return {
        ...db.prepare('SELECT id, name FROM projects WHERE id = ?').get(file.project_id),
        files: db.prepare('SELECT id, name, ext, missing FROM files WHERE project_id = ? ORDER BY ext DESC, name').all(file.project_id),
      };
    },

    suggestions(file) {
      return db.prepare('SELECT id, name, folder, project_id FROM files WHERE missing = 0 AND id <> ? ORDER BY name').all(file.id)
        .filter((f) => (!f.project_id || f.project_id !== file.project_id) && isSimilar(file.name, f.name))
        .slice(0, 8)
        .map(({ id, name, folder }) => ({ id, name, folder }));
    },

    // Hat die andere Datei schon ein Projekt, werden beide vereint.
    join(file, other) {
      let target = file.project_id ?? other.project_id;
      if (!target) {
        target = Number(db.prepare('INSERT INTO projects (name) VALUES (?)').run(stemOf(file.name) || file.name).lastInsertRowid);
      }
      const move = db.prepare('UPDATE files SET project_id = ? WHERE id = ? OR project_id = ?');
      for (const f of [file, other]) move.run(target, f.id, f.project_id);
      tidy();
    },

    leave(file) {
      db.prepare('UPDATE files SET project_id = NULL WHERE id = ?').run(file.id);
      tidy();
    },
  };
}
