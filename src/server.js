import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkPassword,
  getAuth,
  hashPassword,
  isUnlocked,
  KEY_COOKIE,
  requireAuth,
  resolveUser,
  unlockCookieName,
  unlockToken,
} from './auth.js';
import fs from 'node:fs';
import qrcode from 'qrcode-generator';
import { config, version } from './config.js';
import {
  cookie,
  HttpError,
  origin,
  readBody,
  readForm,
  readJson,
  redirect,
  sendHtml,
  sendJson,
  serveFile,
} from './http.js';
import * as immich from './immich.js';
import {
  createPage,
  deletePage,
  duplicatePage,
  ensureLinks,
  isExpired,
  isScheduled,
  ownedPage,
  pruneImages,
  pruneLinks,
  repairLink,
  storeFont,
  storeImage,
  summary,
  syncLinkSettings,
  validateSlug,
} from './pages.js';
import * as proxy from './proxy.js';
import { writeZip } from './zip.js';
import { cleanWatermark, downloadSize, isOn, loadSharp, version as wmVersion, watermarked } from './watermark.js';
import { cleanSettings, notify, publicSettings, send as sendNotification, sendBell } from './notify.js';
import { dateLabel, renderAlbum, renderIndex, renderLocked, renderMessage, renderSoon } from './render.js';
import { LANGS, strings } from './i18n.js';
import { hiddenPresets, load, pages, randomId, save, settings, themes, uploadsDir } from './store.js';
import { albumEntries, FONTS, latestBlocks, OPTIONS, photoBlocks, PRESETS, sanitizeDraft, STYLE_DEFAULTS, TEMPLATES } from './themes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'public');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- small caches -----------------------------------------------------------------

const memo = new Map();
async function cached(key, ttl, fn) {
  const hit = memo.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await fn();
  memo.set(key, { value, expires: Date.now() + ttl });
  if (memo.size > 2000) memo.delete(memo.keys().next().value);
  return value;
}

// ---- public site (shared by live pages and the editor preview) ------------------------

// Album metadata for every album on the page, keyed by album id.
async function resolveAlbums(page, cfg, base) {
  const entries = new Map(albumEntries(cfg).map((e) => [e.albumId, e]));
  const out = new Map();
  await Promise.all(
    [...entries.values()].map(async (entry) => {
      const link = page.links[entry.albumId];
      const fallback = { ...entry, title: entry.title || 'Album unavailable', missing: true, href: '#' };
      if (!link) return out.set(entry.albumId, fallback);
      try {
        const album = await cached(`album:${link.key}`, 60_000, () => immich.getAlbum(entry.albumId, { key: link.key }));
        const coverId = entry.coverAssetId || album.albumThumbnailAssetId;
        out.set(entry.albumId, {
          albumId: entry.albumId,
          title: album.albumName || 'Untitled album',
          description: album.description || '',
          count: album.assetCount ?? null,
          start: album.startDate || null,
          end: album.endDate || null,
          order: album.order || 'desc',
          dateText: dateLabel(album.startDate, album.endDate, cfg.lang),
          coverUrl: coverId ? `${base}/m/${entry.albumId}/${coverId}/preview${wmVersion(page) ? `?v=${wmVersion(page)}` : ''}` : null,
          href: `${base}/a/${entry.albumId}`,
        });
      } catch (err) {
        out.set(entry.albumId, { ...fallback, error: err.message });
      }
    }),
  );
  return out;
}

const unlockAttempts = new Map();
function rateLimited(req) {
  const ip = req.socket.remoteAddress;
  const now = Date.now();
  const entry = unlockAttempts.get(ip) || { count: 0, reset: now + 60_000 };
  if (entry.reset < now) Object.assign(entry, { count: 0, reset: now + 60_000 });
  entry.count++;
  unlockAttempts.set(ip, entry);
  return entry.count > 10;
}

const zipName = (name, part, parts) => {
  const base = `${name || 'photos'}${parts > 1 ? ` (part ${part + 1} of ${parts})` : ''}.zip`;
  return `attachment; filename="${base.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(base)}`;
};

// Immich "preview" renders (about 1440 px JPEGs), fetched 4 at a time, in order. Videos have no web size and are left out.
async function* webPhotos(ids, key, page) {
  const fetchPreview = (id) => immich.fetchBuffer(`/assets/${id}/thumbnail`, { key, query: { size: 'preview' } });
  const get = (id) =>
    (isOn(page) ? watermarked(page, id, async () => (await fetchPreview(id)).buffer).then((buffer) => ({ buffer, type: 'image/jpeg' })) : fetchPreview(id)).catch(() => null);
  const digits = String(ids.length).length;
  const inFlight = ids.slice(0, 4).map(get);
  for (let i = 0; i < ids.length; i++) {
    if (i + 4 < ids.length) inFlight.push(get(ids[i + 4]));
    const r = await inFlight[i];
    inFlight[i] = null;
    if (r) yield { name: `${String(i + 1).padStart(digits, '0')}.${r.type.includes('webp') ? 'webp' : 'jpg'}`, data: r.buffer };
  }
}

async function site(req, res, { page, cfg, base, rest, preview, edit }) {
  const blocks = new Map(photoBlocks(cfg).map((b) => [b.id, b]));
  const latest = new Map(latestBlocks(cfg).map((b) => [b.id, b]));
  const albumIds = new Set(albumEntries(cfg).map((a) => a.albumId));
  const linkOf = (ref) => page.links[latest.get(ref)?.albumId || ref];
  const allowed = (ref) => (albumIds.has(ref) || blocks.has(ref) || latest.has(ref)) && linkOf(ref);
  // Album photos, newest first. Short cache in the editor preview so new uploads show quickly.
  const newestFirst = (albumId, key) => cached(`assets:${key}:desc`, preview ? 10_000 : 60_000, () => immich.albumAssets(albumId, { key }, 'desc'));
  const newest = async (ref) => {
    const b = latest.get(ref);
    return (await newestFirst(b.albumId, linkOf(ref).key)).slice(0, b.count);
  };
  const host = origin(req, config.publicUrl);
  let m;

  if (rest === '' || rest === '/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const albums = await resolveAlbums(page, cfg, base);
    if (!preview) {
      page.views = (page.views || 0) + 1;
      save();
      notify(page, req, 'open', `Someone opened “${cfg.title}”.`);
    }
    return sendHtml(res, 200, renderIndex({ cfg, page, base, albums, origin: host, preview, edit }));
  }

  if ((m = rest.match(/^\/a\/([0-9a-f-]+)\/?$/i))) {
    if (!albumIds.has(m[1]) || !page.links[m[1]]) throw new HttpError(404, 'Album not found');
    const albums = await resolveAlbums(page, cfg, base);
    const album = albums.get(m[1]);
    if (!album || album.missing) throw new HttpError(404, 'Album not found');
    return sendHtml(res, 200, renderAlbum({ cfg, page, base, album, albums, origin: host, preview, edit }));
  }

  if ((m = rest.match(/^\/api\/album\/([0-9a-f-]+)$/i))) {
    if (latest.has(m[1]) && allowed(m[1])) return sendJson(res, 200, { assets: await newest(m[1]) });
    if (!albumIds.has(m[1]) || !page.links[m[1]]) throw new HttpError(404, 'Album not found');
    const { key } = page.links[m[1]];
    const album = await cached(`album:${key}`, 60_000, () => immich.getAlbum(m[1], { key }));
    const assets = await cached(`assets:${key}:${album.order}`, preview ? 10_000 : 60_000, () => immich.albumAssets(m[1], { key }, album.order));
    return sendJson(res, 200, { assets });
  }

  if ((m = rest.match(/^\/m\/([0-9a-f-]+)\/([0-9a-f-]+)\/(thumbnail|preview|original|video)$/i))) {
    const [, ref, assetId, size] = m;
    if (!allowed(ref) || !UUID.test(assetId)) throw new HttpError(404, 'Not found');
    // The album link reaches every photo in the album; this block may only show its newest few.
    if (latest.has(ref) && !(await newest(ref)).some((a) => a.id === assetId)) throw new HttpError(404, 'Not found');
    const { key } = linkOf(ref);
    const cache = 'private, max-age=604800';
    if (size === 'original') {
      if (!page.sharing.allowDownload) throw new HttpError(403, 'Downloads are turned off for this page.');
      if (downloadSize(page) === 'web') throw new HttpError(403, 'Only web-size downloads are allowed on this page.');
      if (!preview) notify(page, req, 'download', `Someone is downloading photos from “${cfg.title}”.`, 'photo');
      return immich.pipe(req, res, `/assets/${assetId}/original`, { key, cache });
    }
    // Web-size downloads are the preview image with ?dl=1, so viewing photos doesn't notify.
    if (size === 'preview' && !preview && req.url.includes('dl=1') && page.sharing.allowDownload) {
      notify(page, req, 'download', `Someone is downloading photos from “${cfg.title}”.`, 'photo');
    }
    if (size === 'preview' && isOn(page)) {
      const image = await watermarked(page, assetId, async () => (await immich.fetchBuffer(`/assets/${assetId}/thumbnail`, { key, query: { size: 'preview' } })).buffer);
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': image.length, 'cache-control': cache, 'x-content-type-options': 'nosniff' });
      return res.end(image);
    }
    if (size === 'video') return immich.pipe(req, res, `/assets/${assetId}/video/playback`, { key, cache });
    return immich.pipe(req, res, `/assets/${assetId}/thumbnail`, { key, query: { size }, cache });
  }

  // "Send to my phone": a QR code of the public link that opens this photo in the lightbox.
  if ((m = rest.match(/^\/qr\/([0-9a-f-]+)\/([0-9a-f-]+)$/i))) {
    const [, ref, assetId] = m;
    if (preview || !allowed(ref) || !UUID.test(assetId)) throw new HttpError(404, 'Not found');
    const qr = qrcode(0, 'M');
    qr.addData(`${host}/p/${page.slug}#p=${ref}.${assetId}`);
    qr.make();
    const svg = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
    return res.end(svg);
  }

  // The whole page as one ZIP, a folder per album or block. Web size only.
  // shortcut: no ZIP64, so no originals and at most 5000 photos (keeps web size under 4 GB); each album and block has its own ZIPs.
  if (rest === '/dl/page') {
    if (!page.sharing.allowDownload) throw new HttpError(403, 'Downloads are turned off for this page.');
    if (isOn(page) && !(await loadSharp())) throw new HttpError(503, 'Watermarking isn’t available on this server.');
    const albums = await resolveAlbums(page, cfg, base);
    const sections = cfg.blocks.flatMap((b) =>
      b.type === 'albums' ? b.albums.map((a) => ({ ref: a.albumId, title: albums.get(a.albumId)?.title })) : blocks.has(b.id) || latest.has(b.id) ? [{ ref: b.id, title: b.heading }] : [],
    );
    const photoIds = async (ref) => {
      if (latest.has(ref)) return (await newest(ref)).filter((a) => !a.video).map((a) => a.id);
      if (blocks.has(ref)) return blocks.get(ref).photos.filter((p) => !p.video).map((p) => p.id);
      const { key } = linkOf(ref);
      const album = await cached(`album:${key}`, 60_000, () => immich.getAlbum(ref, { key }));
      const assets = await cached(`assets:${key}:${album.order}`, 60_000, () => immich.albumAssets(ref, { key }, album.order));
      return assets.filter((a) => !a.video).map((a) => a.id);
    };
    const used = new Set();
    const folders = [];
    for (const s of sections) {
      if (!allowed(s.ref) || albums.get(s.ref)?.missing) continue;
      let folder = String(s.title || cfg.title || 'Photos').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 80) || 'Photos';
      for (let i = 2, first = folder; used.has(folder.toLowerCase()); i++) folder = `${first} (${i})`;
      used.add(folder.toLowerCase());
      folders.push({ folder, key: linkOf(s.ref).key, ids: await photoIds(s.ref).catch(() => []) });
    }
    if (folders.reduce((n, f) => n + f.ids.length, 0) > 5000) throw new HttpError(413, 'Too many photos for one download. Download the albums one by one.');
    async function* files() {
      for (const { folder, key, ids } of folders) {
        for await (const f of webPhotos(ids, key, page)) yield { ...f, name: `${folder}/${f.name}` };
      }
    }
    if (!preview) notify(page, req, 'download', `Someone downloaded all of “${cfg.title}” (web size).`, 'page');
    res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': zipName(`${cfg.title} (web size)`, 0, 1), 'cache-control': 'no-store' });
    await writeZip(res, files());
    return;
  }

  if ((m = rest.match(/^\/dl\/([0-9a-f-]+)(?:\/(\d+|web))?$/i))) {
    const [, ref, part] = m;
    if (!allowed(ref)) throw new HttpError(404, 'Not found');
    if (!page.sharing.allowDownload) throw new HttpError(403, 'Downloads are turned off for this page.');
    const { key } = linkOf(ref);
    const block = blocks.get(ref) || latest.get(ref);
    const picked = latest.has(ref) ? await newest(ref) : block?.photos;
    const zipTitle = async () => (block ? block.heading || cfg.title : (await resolveAlbums(page, cfg, base)).get(ref)?.title);
    if (!preview && (part === '0' || part === 'web')) {
      notify(page, req, 'download', `Someone downloaded “${(await zipTitle()) || cfg.title}”${part === 'web' ? ' (web size)' : ''}.`, `${ref}:${part}`);
    }
    if (part === 'web') {
      let ids;
      if (block) ids = picked.filter((p) => !p.video).map((p) => p.id);
      else {
        const album = await cached(`album:${key}`, 60_000, () => immich.getAlbum(ref, { key }));
        const assets = await cached(`assets:${key}:${album.order}`, 60_000, () => immich.albumAssets(ref, { key }, album.order));
        ids = assets.filter((a) => !a.video).map((a) => a.id);
      }
      if (isOn(page) && !(await loadSharp())) throw new HttpError(503, 'Watermarking isn’t available on this server.');
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': zipName(`${(await zipTitle()) || 'photos'} (web size)`, 0, 1), 'cache-control': 'no-store' });
      await writeZip(res, webPhotos(ids, key, page));
      return;
    }
    if (downloadSize(page) === 'web') throw new HttpError(403, 'Only web-size downloads are allowed on this page.');
    const body = block ? { assetIds: picked.map((p) => p.id) } : { albumId: ref };
    const info = await cached(`dl:${key}:${block ? body.assetIds.join() : ''}`, 10 * 60_000, () => immich.api('POST', '/download/info', { key, body }));
    const archives = info?.archives || [];
    if (part === undefined) {
      return sendJson(res, 200, { parts: archives.map((a, i) => ({ index: i, size: a.size, count: a.assetIds.length })) });
    }
    const archive = archives[Number(part)];
    if (!archive) throw new HttpError(404, 'Not found');
    const name = await zipTitle();
    return immich.pipe(req, res, '/download/archive', {
      key,
      method: 'POST',
      body: { assetIds: archive.assetIds },
      disposition: zipName(name, Number(part), archives.length),
      cache: 'no-store',
    });
  }

  throw new HttpError(404, 'Not found');
}

async function publicRoutes(req, res, url) {
  const m = url.pathname.match(/^\/p\/([a-z0-9-]+)(\/.*)?$/);
  const page = m && pages.bySlug(m[1]);
  if (!page || !page.published) {
    return sendHtml(res, 404, renderMessage('Page not found', 'This page does not exist or is no longer shared.'));
  }
  if (isExpired(page)) {
    return sendHtml(res, 410, renderMessage('This page has expired', 'Ask the person who shared it for a new link.', 410));
  }
  // Scheduled: published already, but nothing is shown (photos included) until the start time.
  if (isScheduled(page)) {
    if (m[2] && m[2] !== '/') throw new HttpError(404, 'Not found');
    return sendHtml(res, 200, renderSoon({ cfg: page.published, page }));
  }
  const base = `/p/${page.slug}`;
  const rest = m[2] || '';
  const cfg = page.published;

  if (rest === '/unlock' && req.method === 'POST') {
    if (rateLimited(req)) return sendHtml(res, 429, renderLocked({ cfg, page, base, error: strings(cfg.lang).tooMany }));
    const form = await readForm(req);
    if (!page.password || checkPassword(page.password, form.password)) {
      const headers = page.password
        ? { 'set-cookie': cookie(req, unlockCookieName(page.id), unlockToken(page.id, page.password), { path: base, maxAge: 60 * 60 * 24 * 30 }) }
        : {};
      return redirect(res, base, 303, headers);
    }
    return sendHtml(res, 401, renderLocked({ cfg, page, base, error: strings(cfg.lang).wrongPassword }));
  }

  if (!isUnlocked(req, page)) {
    if (rest === '' || rest === '/' || rest.startsWith('/a/')) return sendHtml(res, 401, renderLocked({ cfg, page, base }));
    throw new HttpError(401, 'Locked');
  }
  return site(req, res, { page, cfg, base, rest, preview: false });
}

async function previewRoutes(req, res, url) {
  const m = url.pathname.match(/^\/_folio\/preview\/([a-z0-9]+)(\/.*)?$/);
  if (!m) throw new HttpError(404, 'Not found');
  const auth = await requireAuth(req);
  const page = ownedPage(m[1], auth.user);
  const edit = url.searchParams.get('edit') === '1';
  return site(req, res, { page, cfg: page.draft, base: `/_folio/preview/${page.id}`, rest: m[2] || '', preview: true, edit });
}

// ---- editor API ---------------------------------------------------------------------

// Published versions kept per page.
const HISTORY = 20;

const editorView = (page) => ({
  ...summary(page),
  draft: page.draft,
  linked: Object.keys(page.links),
});

const templateInfo = () =>
  TEMPLATES.map((t) => ({ id: t.id, name: t.name, blurb: t.blurb, preset: t.preset, hero: t.hero, blocks: t.blocks().map((b) => b.type) }));

// App pages (the Folio editor), with asset URLs pinned to this version so
// browsers never mix old and new files.
const htmlCache = new Map();
function appHtml(name) {
  if (!htmlCache.has(name)) {
    htmlCache.set(name, fs.readFileSync(path.join(STATIC, name), 'utf8').replaceAll('__VERSION__', encodeURIComponent(version)));
  }
  return htmlCache.get(name);
}

async function editorApi(req, res, url) {
  res.setHeader('x-folio-version', version);
  const p = url.pathname.slice('/_folio/api'.length);
  const method = req.method;
  let m;

  if (p === '/meta') {
    return sendJson(res, 200, { version, watermarks: Boolean(await loadSharp()), styleDefaults: STYLE_DEFAULTS, presets: PRESETS, fonts: FONTS, options: OPTIONS, langs: LANGS, templates: templateInfo(), immichUrl: config.proxy ? '/' : null });
  }

  // Custom header requirement blocks cross-site form posts (CSRF).
  if (method !== 'GET' && method !== 'HEAD' && req.headers['x-folio'] !== '1') throw new HttpError(403, 'Missing X-Folio header');

  if (p === '/login' && method === 'POST') {
    const { apiKey } = await readJson(req);
    if (typeof apiKey !== 'string' || apiKey.length < 10) throw new HttpError(400, 'Paste an Immich API key.');
    const auth = await resolveUser({ 'x-api-key': apiKey.trim() });
    if (!auth) throw new HttpError(401, 'Immich did not accept that API key.');
    return sendJson(res, 200, { user: auth.user }, { 'set-cookie': cookie(req, KEY_COOKIE, apiKey.trim(), { maxAge: 60 * 60 * 24 * 30 }) });
  }
  if (p === '/logout' && method === 'POST') {
    return sendJson(res, 200, { ok: true }, { 'set-cookie': cookie(req, KEY_COOKIE, '', { maxAge: 0 }) });
  }

  if (p === '/me') {
    const auth = await getAuth(req);
    if (!auth) throw new HttpError(401, 'Not signed in');
    return sendJson(res, 200, { user: auth.user });
  }

  const auth = await requireAuth(req);
  const { user } = auth;

  // The profile picture Immich shows in its top bar.
  if (p === '/shell') {
    const me = await immich.getMe(auth).catch(() => null);
    return sendJson(res, 200, { avatar: me?.profileImagePath ? `/_folio/api/avatar?v=${encodeURIComponent(me.profileChangedAt || '')}` : null });
  }
  if (p === '/avatar') return immich.pipe(req, res, `/users/${encodeURIComponent(user.id)}/profile-image`, { auth, cache: 'private, max-age=86400' });


  // Notifications (one setting per person, for all their pages).
  if (p === '/settings' && method === 'GET') return sendJson(res, 200, { notify: publicSettings(settings.get(user.id)) });
  if (p === '/settings' && method === 'PUT') {
    const clean = cleanSettings((await readJson(req)).notify);
    if (clean.error) throw new HttpError(400, clean.error);
    const { bell } = settings.get(user.id);
    return sendJson(res, 200, { notify: publicSettings(settings.set(user.id, bell ? { ...clean, bell } : clean)) });
  }
  if (p === '/settings/test' && method === 'POST') {
    const { url, bell } = settings.get(user.id);
    if (!url && !bell) throw new HttpError(400, 'Turn on a notification first.');
    const text = 'Notifications work. You’ll hear from Folio when someone opens or downloads from your pages.';
    try {
      if (url) await sendNotification(url, 'Folio', text);
      if (bell) await sendBell(bell, user.id, 'Folio', text);
    } catch (err) {
      throw new HttpError(502, err.name === 'TimeoutError' ? 'The notification service didn’t answer.' : err.message);
    }
    return sendJson(res, 200, { ok: true });
  }
  // Immich's bell: Folio makes itself an API key that can only create notifications.
  if (p === '/settings/bell' && method === 'POST') {
    if (!user.isAdmin) throw new HttpError(403, 'Only Immich admins can post to the notification bell. Use ntfy, Discord or Telegram instead.');
    let created;
    try {
      created = await immich.api('POST', '/api-keys', { auth, body: { name: 'Folio notifications', permissions: ['notification.create'] } });
    } catch (err) {
      throw new HttpError(502, `Immich didn’t make the key: ${err.message}`);
    }
    const bell = { id: created.id || created.apiKey?.id, key: created.secret };
    try {
      await sendBell(bell, user.id, 'Folio', 'Folio will post here when someone opens or downloads from your pages.');
    } catch (err) {
      await immich.api('DELETE', `/api-keys/${bell.id}`, { auth }).catch(() => {});
      throw new HttpError(502, `This Immich can’t take notifications yet (${err.message}). Updating Immich should fix it.`);
    }
    return sendJson(res, 200, { notify: publicSettings(settings.set(user.id, { ...settings.get(user.id), bell })) });
  }
  if (p === '/settings/bell' && method === 'DELETE') {
    const { bell, ...rest } = settings.get(user.id);
    if (bell?.id) await immich.api('DELETE', `/api-keys/${bell.id}`, { auth }).catch(() => {});
    return sendJson(res, 200, { notify: publicSettings(settings.set(user.id, rest)) });
  }

  // Your own saved themes.
  if (p === '/themes' && method === 'GET') return sendJson(res, 200, { themes: themes.list(user.id), hidden: hiddenPresets.get(user.id) });
  if (p === '/themes/hidden' && method === 'PUT') {
    const { hidden } = await readJson(req);
    const ids = new Set(PRESETS.map((x) => x.id));
    return sendJson(res, 200, { hidden: hiddenPresets.set(user.id, [...new Set(Array.isArray(hidden) ? hidden : [])].filter((id) => ids.has(id))) });
  }
  if ((m = p.match(/^\/themes\/([a-f0-9]{12})$/)) && method === 'PATCH') {
    const { name, theme } = await readJson(req);
    const patch = {};
    if (typeof name === 'string' && name.trim()) patch.name = name.trim().slice(0, 40);
    if (theme && typeof theme === 'object') patch.theme = sanitizeDraft({ theme }).theme;
    const saved = themes.update(user.id, m[1], patch);
    if (!saved) throw new HttpError(404, 'Theme not found');
    return sendJson(res, 200, { theme: saved });
  }
  if (p === '/themes' && method === 'POST') {
    const { name, theme } = await readJson(req);
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'Give the theme a name.');
    if (themes.list(user.id).length >= 50) throw new HttpError(400, 'You can save up to 50 themes. Delete one first.');
    const saved = themes.add(user.id, { id: randomId(6), name: name.trim().slice(0, 40), theme: sanitizeDraft({ theme }).theme });
    return sendJson(res, 201, { theme: saved });
  }
  if ((m = p.match(/^\/themes\/([a-f0-9]{12})$/)) && method === 'DELETE') {
    themes.remove(user.id, m[1]);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/albums' && method === 'GET') {
    const albums = await immich.listAlbums(auth);
    return sendJson(res, 200, {
      albums: albums
        .map((a) => ({
          id: a.id,
          name: a.albumName,
          count: a.assetCount,
          thumb: a.albumThumbnailAssetId,
          start: a.startDate || null,
          end: a.endDate || null,
          dateText: dateLabel(a.startDate, a.endDate),
          // albumUsers[0] is always the owner in Immich v3.
          owned: a.albumUsers?.[0]?.user?.id ? a.albumUsers[0].user.id === user.id : true,
          ownerName: a.albumUsers?.[0]?.user?.name || '',
          updatedAt: a.lastModifiedAssetTimestamp || a.updatedAt,
        }))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
    });
  }
  if ((m = p.match(/^\/albums\/([0-9a-f-]+)\/assets$/i)) && method === 'GET') {
    const album = await immich.getAlbum(m[1], { auth });
    const assets = await immich.albumAssets(m[1], { auth }, album.order);
    return sendJson(res, 200, { assets });
  }
  // The signed-in user's whole timeline, one month at a time (for the photo picker).
  if (p === '/library/buckets' && method === 'GET') {
    const buckets = await immich.timelineBuckets({ visibility: 'timeline', order: 'desc' }, { auth });
    return sendJson(res, 200, { buckets: buckets || [] });
  }
  if (p === '/library/bucket' && method === 'GET') {
    const timeBucket = url.searchParams.get('timeBucket');
    if (!timeBucket || timeBucket.length > 40) throw new HttpError(400, 'Missing timeBucket');
    const assets = await immich.timelineBucket({ visibility: 'timeline', order: 'desc' }, timeBucket, { auth });
    return sendJson(res, 200, { assets });
  }
  if (p === '/search' && method === 'POST') {
    const { query } = await readJson(req);
    if (typeof query !== 'string' || !query.trim()) throw new HttpError(400, 'Type something to search for.');
    try {
      return sendJson(res, 200, { assets: await immich.smartSearch(auth, query.trim().slice(0, 200)) });
    } catch (err) {
      if (err instanceof immich.ImmichError && err.status < 500) throw err;
      throw new HttpError(502, 'Smart search is not available. Is Immich’s machine learning running?');
    }
  }
  if ((m = p.match(/^\/thumb\/([0-9a-f-]+)$/i)) && method === 'GET') {
    if (!UUID.test(m[1])) throw new HttpError(404, 'Not found');
    const size = url.searchParams.get('size') === 'preview' ? 'preview' : 'thumbnail';
    return immich.pipe(req, res, `/assets/${m[1]}/thumbnail`, { auth, query: { size }, cache: 'private, max-age=86400' });
  }

  if (p === '/pages' && method === 'GET') {
    const list = pages
      .byOwner(user.id)
      .map(summary)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return sendJson(res, 200, { pages: list });
  }
  if (p === '/pages' && method === 'POST') {
    const body = await readJson(req);
    const albumIds = (Array.isArray(body.albumIds) ? body.albumIds : []).filter((id) => typeof id === 'string' && UUID.test(id));
    const page = createPage(user, { title: body.title, preset: body.preset, template: body.template, albumIds });
    const linkErrors = await ensureLinks(page, auth);
    return sendJson(res, 201, { page: editorView(page), linkErrors });
  }

  if (!(m = p.match(/^\/pages\/([a-z0-9]+)(\/.*)?$/))) throw new HttpError(404, 'Not found');
  const page = ownedPage(m[1], user);
  const sub = m[2] || '';
  const touch = () => {
    page.updatedAt = new Date().toISOString();
    save();
  };

  if (sub === '' && method === 'GET') return sendJson(res, 200, { page: editorView(page) });

  if (sub === '' && method === 'DELETE') {
    await deletePage(page, auth);
    return sendJson(res, 200, { ok: true });
  }

  if (sub === '/draft' && method === 'PUT') {
    const body = await readJson(req, 2 * 1024 * 1024);
    page.draft = sanitizeDraft({ ...body.draft, version: 2 });
    touch();
    const linkErrors = await ensureLinks(page, auth);
    return sendJson(res, 200, { page: editorView(page), linkErrors });
  }

  if (sub === '' && method === 'PATCH') {
    const body = await readJson(req);
    if (body.slug !== undefined) page.slug = validateSlug(String(body.slug).trim().toLowerCase(), page.id);
    if (body.sharing) {
      const s = body.sharing;
      if (typeof s.allowDownload === 'boolean') page.sharing.allowDownload = s.allowDownload;
      if (['original', 'web', 'choice'].includes(s.downloadSize)) page.sharing.downloadSize = s.downloadSize;
      if (s.watermark && typeof s.watermark === 'object') {
        const w = cleanWatermark(s.watermark, page.sharing.watermark);
        if (w.logo && !page.images.includes(w.logo)) w.logo = ''; // only this page's own uploads
        page.sharing.watermark = w;
      }
      if (typeof s.noindex === 'boolean') page.sharing.noindex = s.noindex;
      const dates = { startsAt: page.sharing.startsAt ?? null, expiresAt: page.sharing.expiresAt };
      if (s.startsAt !== undefined) {
        if (s.startsAt === null || s.startsAt === '') page.sharing.startsAt = null;
        else {
          const date = new Date(s.startsAt);
          if (Number.isNaN(date.getTime())) throw new HttpError(400, 'Invalid start date');
          page.sharing.startsAt = date.toISOString();
        }
      }
      if (s.expiresAt !== undefined) {
        if (s.expiresAt === null || s.expiresAt === '') page.sharing.expiresAt = null;
        else {
          const date = new Date(s.expiresAt);
          if (Number.isNaN(date.getTime())) throw new HttpError(400, 'Invalid expiry date');
          page.sharing.expiresAt = date.toISOString();
        }
      }
      if (page.sharing.startsAt && page.sharing.expiresAt && page.sharing.startsAt >= page.sharing.expiresAt) {
        Object.assign(page.sharing, dates);
        throw new HttpError(400, 'The page has to go live before it expires.');
      }
      await syncLinkSettings(page, auth);
    }
    touch();
    return sendJson(res, 200, { page: editorView(page) });
  }

  if (sub === '/password' && method === 'POST') {
    const { password } = await readJson(req);
    if (password === null || password === '') page.password = null;
    else if (typeof password === 'string' && password.length >= 4 && password.length <= 200) page.password = hashPassword(password);
    else throw new HttpError(400, 'Use at least 4 characters.');
    touch();
    return sendJson(res, 200, { page: editorView(page) });
  }

  if (sub === '/duplicate' && method === 'POST') {
    const copy = duplicatePage(page, user);
    const linkErrors = await ensureLinks(copy, auth);
    return sendJson(res, 201, { page: editorView(copy), linkErrors });
  }
  // QR code of the public link, for invitations and table cards.
  if (sub === '/qr' && method === 'GET') {
    const qr = qrcode(0, 'M');
    qr.addData(`${origin(req, config.publicUrl)}/p/${page.slug}`);
    qr.make();
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(qr.createSvgTag({ cellSize: 8, margin: 4 }));
  }

  if (sub === '/publish' && method === 'POST') {
    let linkErrors = await ensureLinks(page, auth);
    // Keep what was live before, newest first, so it can be brought back.
    if (page.published && JSON.stringify(page.published) !== JSON.stringify(page.draft)) {
      page.history = [{ at: page.publishedAt, config: page.published }, ...(page.history || [])].slice(0, HISTORY);
    }
    page.published = structuredClone(page.draft);
    page.publishedAt = new Date().toISOString();
    touch();
    linkErrors = linkErrors.concat(await pruneLinks(page, auth));
    pruneImages(page);
    await syncLinkSettings(page, auth);
    memo.clear();
    return sendJson(res, 200, { page: editorView(page), linkErrors });
  }
  if (sub === '/history' && method === 'GET') {
    const live = page.published ? [{ at: page.publishedAt, live: true, config: page.published }] : [];
    return sendJson(res, 200, { versions: [...live, ...(page.history || [])] });
  }
  if (sub === '/unpublish' && method === 'POST') {
    page.published = null;
    page.publishedAt = null;
    touch();
    await pruneLinks(page, auth);
    return sendJson(res, 200, { page: editorView(page) });
  }
  if (sub === '/discard' && method === 'POST') {
    if (page.published) page.draft = structuredClone(page.published);
    touch();
    await pruneLinks(page, auth);
    return sendJson(res, 200, { page: editorView(page) });
  }

  if ((m = sub.match(/^\/repair\/([0-9a-f-]+)$/i)) && method === 'POST') {
    const linkErrors = await repairLink(page, auth, m[1]);
    memo.clear();
    return sendJson(res, 200, { page: editorView(page), linkErrors });
  }

  if (sub === '/images' && method === 'POST') {
    const buffer = await readBody(req, config.maxUploadBytes);
    const image = storeImage(page, buffer);
    return sendJson(res, 201, { image });
  }
  if (sub === '/fonts' && method === 'POST') {
    const font = storeFont(page, await readBody(req, config.maxUploadBytes));
    return sendJson(res, 201, { font });
  }
  if (sub === '/images/from-asset' && method === 'POST') {
    const { assetId } = await readJson(req);
    if (typeof assetId !== 'string' || !UUID.test(assetId)) throw new HttpError(400, 'Invalid asset');
    const { buffer } = await immich.fetchBuffer(`/assets/${assetId}/thumbnail`, { auth, query: { size: 'preview' } });
    const image = storeImage(page, buffer);
    return sendJson(res, 201, { image });
  }

  throw new HttpError(404, 'Not found');
}

// ---- Immich's font ----------------------------------------------------------------------

// Immich's own font (Google Sans), streamed from the user's Immich so Folio's screens match it.
// Its file name carries a hash that changes with each Immich release; Immich's index page preloads it.
let immichFont = null;
async function findImmichFont() {
  const html = await (await fetch(config.immichUrl + '/', { headers: { accept: 'text/html' } })).text();
  return (immichFont = html.match(/\/_app\/immutable\/assets\/GoogleSans\.[\w-]+\.ttf/)?.[0] || null);
}
async function serveImmichFont(req, res) {
  let file = immichFont || (await findImmichFont());
  let up = file && (await immich.request('GET', file));
  if (up?.statusCode === 404) {
    up.resume();
    file = await findImmichFont(); // Immich was updated: new hash.
    up = file && (await immich.request('GET', file));
  }
  if (!up || up.statusCode !== 200) {
    up?.resume();
    throw new HttpError(404, 'Immich has no font to share');
  }
  const out = { 'content-type': 'font/ttf', 'cache-control': 'public, max-age=604800' };
  if (up.headers['content-length']) out['content-length'] = up.headers['content-length'];
  res.writeHead(200, out);
  up.pipe(res);
  res.on('close', () => up.destroy());
}

// ---- router -------------------------------------------------------------------------

async function handle(req, res) {
  const url = new URL(req.url, 'http://folio.local');
  const p = url.pathname;

  if (p === '/folio' || p.startsWith('/folio/')) return sendHtml(res, 200, appHtml('editor.html'));
  if (p === '/_folio/inject.js') return serveFile(req, res, path.join(STATIC, 'inject.js'));
  if (p === '/_folio/font/GoogleSans.ttf') return serveImmichFont(req, res);
  if (p.startsWith('/_folio/static/')) {
    const file = path.join(STATIC, path.normalize(p.slice('/_folio/static/'.length)).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(STATIC + path.sep)) throw new HttpError(404, 'Not found');
    return serveFile(req, res, file);
  }
  if (p.startsWith('/_folio/img/')) {
    const name = p.slice('/_folio/img/'.length);
    if (!/^[a-z0-9]+\.(jpg|png|webp|gif|avif|woff2|woff|ttf|otf)$/.test(name)) throw new HttpError(404, 'Not found');
    return serveFile(req, res, path.join(uploadsDir, name), { cache: 'public, max-age=31536000, immutable' });
  }
  if (p.startsWith('/_folio/api/')) return editorApi(req, res, url);
  if (p.startsWith('/_folio/preview/')) return previewRoutes(req, res, url);
  if (p === '/p' || p.startsWith('/p/')) return publicRoutes(req, res, url);
  if (config.proxy) return proxy.web(req, res);
  if (p === '/') return redirect(res, '/folio', 302);
  throw new HttpError(404, 'Not found');
}

function onError(req, res, err) {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500 && !(err instanceof immich.ImmichError)) console.error(err);
  if (res.headersSent) return res.destroy();
  const message = status >= 500 && !(err instanceof immich.ImmichError) && !(err instanceof HttpError) ? 'Something went wrong' : err.message;
  const wantsJson = req.url.startsWith('/_folio/api/') || !(req.headers.accept || '').includes('text/html');
  if (wantsJson) return sendJson(res, status, { error: message });
  return sendHtml(res, status, renderMessage(status === 404 ? 'Not found' : 'Something went wrong', message, status));
}

load();
// Bring pages saved by older versions up to the current format.
for (const page of pages.all()) {
  page.draft = sanitizeDraft(page.draft);
  if (page.published) page.published = sanitizeDraft(page.published);
  for (const v of page.history || []) v.config = sanitizeDraft(v.config);
}
save();

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => onError(req, res, err));
});
server.on('upgrade', proxy.upgrade);
server.listen(config.port, config.host, () => {
  console.log(`Folio listening on http://localhost:${config.port}  →  Immich at ${config.immichUrl}`);
  console.log(`Editor: http://localhost:${config.port}/folio`);
});
