// Tiny JSON-file database. Folio stores a handful of page records, so a single
// file written atomically is simpler and sturdier than running a database.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const file = path.join(config.dataDir, 'folio.json');
export const uploadsDir = path.join(config.dataDir, 'uploads');

let db;
let timer;

export function load() {
  try {
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.accessSync(config.dataDir, fs.constants.W_OK);
  } catch (err) {
    if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
    const uid = typeof process.getuid === 'function' ? process.getuid() : '?';
    console.error(
      `Folio can't write to its data folder (${config.dataDir}).\n` +
        `Give it to user ${uid}, e.g. on the host: sudo chown -R ${uid}:${uid} ./folio-data`,
    );
    process.exit(1);
  }
  try {
    db = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    db = { version: 1, secret: crypto.randomBytes(32).toString('hex'), pages: [] };
    flush();
  }
  db.themes ??= {};
  db.hiddenPresets ??= {};
  db.settings ??= {};
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      flush();
      process.exit(0);
    });
  }
}

export function flush() {
  clearTimeout(timer);
  timer = undefined;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, file);
}

export function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 150);
}

export const secret = () => db.secret;
export const randomId = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');

// Per-person settings (notifications), by Immich user id.
export const settings = {
  get: (userId) => db.settings[userId] || {},
  set(userId, value) {
    db.settings[userId] = value;
    save();
    return value;
  },
};

// Themes people saved for themselves, by Immich user id.
export const themes = {
  list: (userId) => db.themes[userId] || [],
  add(userId, theme) {
    (db.themes[userId] ??= []).push(theme);
    save();
    return theme;
  },
  remove(userId, id) {
    db.themes[userId] = themes.list(userId).filter((t) => t.id !== id);
    save();
  },
  update(userId, id, patch) {
    const theme = themes.list(userId).find((t) => t.id === id);
    if (theme) Object.assign(theme, patch);
    save();
    return theme;
  },
  // Uploaded font files that a saved theme still uses (they must not be cleaned up).
  files: () =>
    new Set(
      Object.values(db.themes)
        .flat()
        .flatMap((t) => [t.theme.heading, t.theme.body])
        .filter((f) => f?.startsWith('file:'))
        .map((f) => f.slice(5)),
    ),
};

// Built-in themes someone hid from their theme lists, by Immich user id.
export const hiddenPresets = {
  get: (userId) => db.hiddenPresets[userId] || [],
  set(userId, ids) {
    db.hiddenPresets[userId] = ids;
    save();
    return ids;
  },
};

export const pages = {
  all: () => db.pages,
  byOwner: (ownerId) => db.pages.filter((p) => p.ownerId === ownerId),
  byId: (id) => db.pages.find((p) => p.id === id),
  bySlug: (slug) => db.pages.find((p) => p.slug === slug),
  insert(page) {
    db.pages.push(page);
    save();
    return page;
  },
  remove(id) {
    db.pages = db.pages.filter((p) => p.id !== id);
    save();
  },
};
