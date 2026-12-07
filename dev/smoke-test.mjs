// End-to-end smoke test against the mock Immich.
//   node dev/mock-immich.js &   node src/server.js &   node dev/smoke-test.mjs
import fs from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { PRESETS, readableOn, sanitizeDraft } from '../src/themes.js';

const BASE = process.env.FOLIO_URL || 'http://localhost:2284';
const DATA = process.env.FOLIO_DATA ? `${process.env.FOLIO_DATA}/folio.json` : new URL('../data/folio.json', import.meta.url);
const AUTH = { cookie: 'immich_access_token=mock-session-token' };
let failures = 0;

const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${ok ? '' : `  ${detail}`}`);
  if (!ok) failures++;
};
const req = (path, { method = 'GET', headers = {}, body, json = true } = {}) =>
  fetch(BASE + path, {
    method,
    redirect: 'manual',
    headers: { ...(json && body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : json ? JSON.stringify(body) : body,
  });
const api = async (path, opts = {}) => {
  const res = await req(`/_folio/api${path}`, { ...opts, headers: { ...AUTH, 'x-folio': '1', ...(opts.headers || {}) } });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const status = async (path, headers) => (await req(path, { headers })).status;
const stored = async (id) => {
  await new Promise((r) => setTimeout(r, 400)); // the store flushes to disk on a short debounce
  return JSON.parse(await fs.readFile(DATA, 'utf8')).pages.find((p) => p.id === id);
};

// --- migration of version-1 pages (no server needed)
const migrated = sanitizeDraft({
  title: 'Old page',
  intro: 'Hello there',
  albums: [{ albumId: '11111111-2222-4333-a444-555555555555' }],
  layout: { albumStyle: 'tiles', columns: 4, width: 'wide' },
  hero: { style: 'banner', height: 'compact' },
});
check(
  'v1 pages migrate to blocks',
  migrated.blocks.length === 2 && migrated.blocks[0].type === 'text' && migrated.blocks[1].albumStyle === 'tiles' && migrated.hero.size === 42 && migrated.layout.width === 'wide',
  JSON.stringify(migrated.blocks),
);
check('migration is stable', JSON.stringify(sanitizeDraft(migrated)) === JSON.stringify(migrated));

// --- auth & CSRF
check('editor API requires sign-in', (await req('/_folio/api/pages')).status === 401);
check('mutations require X-Folio header', (await req('/_folio/api/pages', { method: 'POST', headers: AUTH, body: {} })).status === 403);
check('static files cannot escape public/', (await status('/_folio/static/..%2Fsrc%2Fserver.js')) === 404);

// --- create from a template & publish
const { data: albums } = await api('/albums');
const mine = albums.albums.filter((a) => a.owned);
const shared = albums.albums.find((a) => !a.owned);
const { data: meta } = await api('/meta');
const font = await req('/_folio/font/GoogleSans.ttf');
check("Immich's font is passed through", font.status === 200 && font.headers.get('content-type') === 'font/ttf', font.status);
const { data: shell } = await api('/shell');
check('the Immich profile picture is shown', Boolean(shell?.avatar) && (await status(shell.avatar, AUTH)) === 200, JSON.stringify(shell));
check('templates and presets are offered',meta.templates.length >= 6 && meta.presets.length >= 15 && Object.keys(meta.fonts).length >= 30);

const created = await api('/pages', { method: 'POST', body: { title: 'Smoke test', preset: 'midnight', template: 'event', albumIds: [mine[0].id] } });
check('create page from template', created.status === 201 && created.data.page.draft.blocks.some((b) => b.type === 'photos'), JSON.stringify(created.data).slice(0, 200));
const page = created.data.page;
check('a new page gets the full look of its preset', page.draft.theme.motion === 'lively' && page.draft.theme.photoHover === 'lift' && page.draft.theme.buttonShape === 'pill', JSON.stringify(page.draft.theme));
check('share link created for owned album', page.linked.includes(mine[0].id));

const draft = structuredClone(page.draft);
const albumsBlock = draft.blocks.find((b) => b.type === 'albums');
albumsBlock.albums.push({ albumId: shared.id });
draft.title = '<script>alert(1)</script>';
const saved = await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft } });
check('album you do not own reports a link error', saved.data.linkErrors?.length === 1, JSON.stringify(saved.data.linkErrors));

// --- photos block with hand-picked photos
const { data: lib } = await api('/library/buckets');
check('library timeline is listed', lib.buckets.length > 0);
const { data: bucket } = await api(`/library/bucket?timeBucket=${encodeURIComponent(lib.buckets[0].timeBucket)}`);
const picked = bucket.assets.slice(0, 3);
const photosBlock = draft.blocks.find((b) => b.type === 'photos');
photosBlock.photos = picked.map((a) => ({ ...a, caption: 'Hello' }));
const withPhotos = await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: saved.data.page.draft.blocks ? { ...saved.data.page.draft, blocks: saved.data.page.draft.blocks.map((b) => (b.id === photosBlock.id ? photosBlock : b)) } : draft } });
check('photos block gets an individual link', withPhotos.data.page.linked.includes(photosBlock.id), JSON.stringify(withPhotos.data.linkErrors));
const search = await api('/search', { method: 'POST', body: { query: 'beach' } });
check('smart search returns photos', search.status === 200 && search.data.assets.length > 0);

check('unpublished page is 404', (await status(`/p/${page.slug}`)) === 404);
await api(`/pages/${page.id}/publish`, { method: 'POST' });
const live = await req(`/p/${page.slug}`);
const html = await live.text();
check('title words are wrapped for the intro', /<h1 class="hero-title">(<span class="w" style="--i:\d+">[^<]+<\/span>\s*)+<\/h1>/.test(html));
check('published page is 200', live.status === 200);
check('user text is escaped', !html.includes('<script>alert(1)') && html.includes('&lt;script&gt;'));
check('photos block is embedded with captions', html.includes(`id="photos-${photosBlock.id}"`) && html.includes('"caption":"Hello"'));
const record = await stored(page.id);
const keys = Object.values(record.links).map((l) => l.key);
check('share keys never reach the page', keys.length >= 2 && keys.every((k) => !html.includes(k)) && !/key=/.test(html));

const assets = await (await req(`/p/${page.slug}/api/album/${mine[0].id}`)).json();
check('album assets listed', assets.assets.length === mine[0].count, `${assets.assets.length} vs ${mine[0].count}`);
const assetId = assets.assets[0].id;
check('album thumbnail streams', (await status(`/p/${page.slug}/m/${mine[0].id}/${assetId}/thumbnail`)) === 200);
const qr = await req(`/p/${page.slug}/qr/${mine[0].id}/${assetId}`);
check('send-to-phone QR is an SVG', qr.status === 200 && qr.headers.get('content-type') === 'image/svg+xml' && (await qr.text()).startsWith('<svg'));
check('QR for an album not on the page is refused', (await status(`/p/${page.slug}/qr/${mine[1].id}/${assetId}`)) === 404);
check('asset via an album not on the page is refused',(await status(`/p/${page.slug}/m/${mine[1].id}/${assetId}/thumbnail`)) === 404);
check('picked photo streams', (await status(`/p/${page.slug}/m/${photosBlock.id}/${picked[0].id}/preview`)) === 200);
const notPicked = bucket.assets.find((a) => !picked.some((p) => p.id === a.id)) || assets.assets.find((a) => !picked.some((p) => p.id === a.id));
check('unpicked photo via the block link is refused', (await status(`/p/${page.slug}/m/${photosBlock.id}/${notPicked.id}/preview`)) !== 200);
const zip = await req(`/p/${page.slug}/dl/${mine[0].id}/0`);
check('album zip download', zip.status === 200 && /attachment/.test(zip.headers.get('content-disposition')));
const blockZip = await (await req(`/p/${page.slug}/dl/${photosBlock.id}`)).json();
check('photos block zip lists only its photos', blockZip.parts?.[0]?.count === 3, JSON.stringify(blockZip));

// --- download sizes
const sizeTo = (downloadSize) => api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { downloadSize } } });
const original = `/p/${page.slug}/m/${photosBlock.id}/${picked[0].id}/original`;
check('originals download by default', (await status(original)) === 200);
await sizeTo('web');
check('web-only page refuses originals', (await status(original)) === 403);
check('web-only page refuses original zips', (await status(`/p/${page.slug}/dl/${mine[0].id}/0`)) === 403 && (await status(`/p/${page.slug}/dl/${mine[0].id}`)) === 403);
check('page script knows the download size', (await (await req(`/p/${page.slug}`)).text()).includes('"downloadSize":"web"'));
const readZip = async (path) => {
  const r = await req(path);
  const buf = Buffer.from(await r.arrayBuffer());
  const end = buf.length - 22;
  const count = buf.readUInt32LE(end) === 0x06054b50 ? buf.readUInt16LE(end + 10) : -1;
  const size = buf.readUInt32LE(18);
  const first = buf.subarray(30 + buf.readUInt16LE(26), 30 + buf.readUInt16LE(26) + size);
  const name = buf.subarray(30, 30 + buf.readUInt16LE(26)).toString();
  return { status: r.status, type: r.headers.get('content-type'), count, name, crcOk: buf.readUInt32LE(14) === crc32(first) && buf.readUInt32LE(0) === 0x04034b50 };
};
const webBlock = await readZip(`/p/${page.slug}/dl/${photosBlock.id}/web`);
const blockPhotos = picked.filter((p) => !p.video).length;
check('web-size zip of a photos block', webBlock.status === 200 && webBlock.type === 'application/zip' && webBlock.count === blockPhotos && webBlock.crcOk, JSON.stringify(webBlock));
const webAlbum = await readZip(`/p/${page.slug}/dl/${mine[0].id}/web`);
check('web-size zip of an album skips videos', webAlbum.count === assets.assets.filter((a) => !a.video).length && webAlbum.crcOk, JSON.stringify(webAlbum));
await sizeTo('nonsense');
check('unknown download size is ignored', (await stored(page.id)).sharing.downloadSize === 'web');
await sizeTo('choice');
check('visitor-picks allows both sizes', (await status(original)) === 200 && (await readZip(`/p/${page.slug}/dl/${photosBlock.id}/web`)).status === 200);
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { allowDownload: false } } });
check('downloads off refuses web zips too', (await status(`/p/${page.slug}/dl/${photosBlock.id}/web`)) === 403);
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { allowDownload: true, downloadSize: 'original' } } });
const pageZip = await readZip(`/p/${page.slug}/dl/page`);
check('whole page in one web-size zip, a folder per section', pageZip.status === 200 && pageZip.type === 'application/zip' && pageZip.count > webBlock.count && pageZip.name.includes('/') && pageZip.crcOk, JSON.stringify(pageZip));
check('page offers the whole-page zip', (await (await req(`/p/${page.slug}`)).text()).includes('/dl/page"'));

// --- latest photos block: newest N of an album, nothing older
const odd = sanitizeDraft({ blocks: [{ type: 'latest', albumId: '../x', count: 500 }] }).blocks[0];
check('latest block refuses bad album ids and huge counts', odd.albumId === '' && odd.count === 100, JSON.stringify(odd));
const withLatest = (await api(`/pages/${page.id}`)).data.page.draft;
withLatest.blocks.push({ id: 'abcdef0123456789', type: 'latest', heading: 'Latest', albumId: mine[1].id, count: 3 });
await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: withLatest } });
await api(`/pages/${page.id}/publish`, { method: 'POST' });
const latestList = await (await req(`/p/${page.slug}/api/album/abcdef0123456789`)).json();
const dates = latestList.assets?.map((a) => Date.parse(a.date)) || [];
check('latest block lists the newest 3, newest first', dates.length === 3 && dates.every((d, i) => !i || dates[i - 1] >= d), JSON.stringify(latestList).slice(0, 200));
check('latest block photo streams', (await status(`/p/${page.slug}/m/abcdef0123456789/${latestList.assets[0].id}/thumbnail`)) === 200);
const fullAlbum = await (await api(`/albums/${mine[1].id}/assets`).catch(() => ({}))).data;
const older = (fullAlbum?.assets || []).find((a) => !latestList.assets.some((l) => l.id === a.id));
if (older) check('older album photo is refused through the latest block', (await status(`/p/${page.slug}/m/abcdef0123456789/${older.id}/thumbnail`)) === 404);
check('latest block does not open the whole album', (await status(`/p/${page.slug}/api/album/${mine[1].id}`)) === 404);
check('latest block zip has only the newest', (await (await req(`/p/${page.slug}/dl/abcdef0123456789`)).json()).parts?.[0]?.count === 3);

// Removing a photo from the draft must not break the live page until publish.
const live2 = (await api(`/pages/${page.id}`)).data.page.draft;
live2.blocks.find((b) => b.id === photosBlock.id).photos.shift();
await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: live2 } });
check('removed photo still works on the live page', (await status(`/p/${page.slug}/m/${photosBlock.id}/${picked[0].id}/preview`)) === 200);
await api(`/pages/${page.id}/publish`, { method: 'POST' });
check('removed photo is unshared after publishing', (await status(`/p/${page.slug}/m/${photosBlock.id}/${picked[0].id}/preview`)) !== 200);
check('remaining photos still work', (await status(`/p/${page.slug}/m/${photosBlock.id}/${picked[1].id}/preview`)) === 200);

// --- your own fonts and colors
const own = sanitizeDraft({ theme: { heading: 'google:Bebas Neue', body: 'file:abc123.woff2', headingColor: '#FF0000', surface: '#112233' } }).theme;
check('custom fonts and colors pass validation', own.heading === 'google:Bebas Neue' && own.body === 'file:abc123.woff2' && own.headingColor === '#ff0000' && own.surface === '#112233', JSON.stringify(own));
const bad = sanitizeDraft({ theme: { heading: 'google:"><script>', body: 'file:../folio.json', headingColor: 'red' } }).theme;
check('unsafe font names and colors are refused', !bad.heading.includes('<') && !bad.body.includes('..') && bad.headingColor === '', JSON.stringify(bad));
const octet = { 'content-type': 'application/octet-stream' };
check('non-font upload is refused', (await api(`/pages/${page.id}/fonts`, { method: 'POST', body: Buffer.from('definitely not a font file'), json: false, headers: octet })).status === 415);
const fontUp = await api(`/pages/${page.id}/fonts`, { method: 'POST', body: Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(60)]), json: false, headers: octet });
check('font file upload', fontUp.status === 201 && /^file:[a-z0-9]+\.woff2$/.test(fontUp.data?.font), JSON.stringify(fontUp.data));
const plain = sanitizeDraft({}).theme;
check('style defaults keep the original look', plain.textSize === 17 && plain.lineHeight === 160 && plain.spacing === 100 && plain.photoRadius === -1 && plain.photoHover === 'zoom' && plain.buttonShape === 'auto' && plain.motion === 'subtle', JSON.stringify(plain));
check('unknown motion falls back to subtle', sanitizeDraft({ theme: { motion: 'wild' } }).theme.motion === 'subtle');

// --- presets: readable colors (WCAG AA) and a full look each
const lum = (h) => {
  const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
const unreadable = PRESETS.filter(({ theme: t }) => ratio(t.text, t.bg) < 4.5 || (t.linkStyle === 'accent' && ratio(t.accent, t.bg) < 4.5) || ratio(readableOn(t.accent), t.accent) < 4.5);
check('every preset has readable text, links and buttons', !unreadable.length, unreadable.map((p) => p.id).join());
const changedByCleanup = PRESETS.filter((p) => {
  const clean = sanitizeDraft({ theme: { ...p.theme, preset: p.id } }).theme;
  return Object.entries(p.theme).some(([k, v]) => clean[k] !== v);
});
check('presets survive sanitizing unchanged', !changedByCleanup.length, changedByCleanup.map((p) => p.id).join());
const styled = (await stored(page.id)).draft;
styled.theme = { ...styled.theme, heading: 'google:Bebas Neue', body: fontUp.data.font, headingColor: '#ff0000', surface: '#112233', textSize: 19, spacing: 150, photoRadius: 0, photoFrame: 'mat', photoHover: 'lift', buttonShape: 'pill', linkStyle: 'text' };
await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: styled } });
await api(`/pages/${page.id}/publish`, { method: 'POST' });
const styledHtml = await (await req(`/p/${page.slug}`)).text();
check('page loads the Google Font and the uploaded font', styledHtml.includes('family=Bebas+Neue') && styledHtml.includes(`url("/_folio/img/${fontUp.data.font.slice(5)}") format("woff2")`));
check('page uses the heading and card colors', styledHtml.includes('--h-color:#ff0000') && styledHtml.includes('--surface:#112233'));
check('page uses text size, spacing and photo/button styles', styledHtml.includes('--fs:19px') && styledHtml.includes('--space:1.5') && styledHtml.includes('--photo-radius:0px') && /<body class="view-index pf-mat ph-lift bs-pill lk-text/.test(styledHtml));
const fontRes = await req(`/_folio/img/${fontUp.data.font.slice(5)}`);
check('uploaded font is served (and kept after publishing)', fontRes.status === 200 && fontRes.headers.get('content-type') === 'font/woff2');

// --- your own themes
const savedTheme = await api('/themes', { method: 'POST', body: { name: 'My look', theme: { ...styled.theme, accent: 'nope' } } });
check('save your own theme', savedTheme.status === 201 && savedTheme.data.theme.name === 'My look' && savedTheme.data.theme.theme.body === fontUp.data.font && /^#[0-9a-f]{6}$/.test(savedTheme.data.theme.theme.accent));
check('your themes are listed', (await api('/themes')).data.themes.some((t) => t.id === savedTheme.data.theme.id));
const unstyled = (await stored(page.id)).draft;
unstyled.theme = { ...unstyled.theme, body: 'Inter' };
await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: unstyled } });
await api(`/pages/${page.id}/publish`, { method: 'POST' });
check('a font used by a saved theme is kept when the page stops using it', (await status(`/_folio/img/${fontUp.data.font.slice(5)}`)) === 200);
await api(`/themes/${savedTheme.data.theme.id}`, { method: 'DELETE' });
check('delete your theme', !(await api('/themes')).data.themes.some((t) => t.id === savedTheme.data.theme.id));
await api('/themes/hidden', { method: 'PUT', body: { hidden: [PRESETS[0].id, 'not-a-preset'] } });
check('hide a built-in theme (unknown ids dropped)', JSON.stringify((await api('/themes')).data.hidden) === JSON.stringify([PRESETS[0].id]));
const copied = await api('/themes', { method: 'POST', body: { name: 'Copy me', theme: PRESETS[1].theme } });
const patched = await api(`/themes/${copied.data.theme.id}`, { method: 'PATCH', body: { name: 'Renamed', theme: { ...PRESETS[1].theme, accent: '#123456' } } });
check('rename your theme and give it a new look', patched.data?.theme.name === 'Renamed' && patched.data.theme.theme.accent === '#123456', JSON.stringify(patched.data));
await api(`/themes/${copied.data.theme.id}`, { method: 'DELETE' });

// --- language, section menu, back to top, photo protection, link preview
check('unknown page language falls back to English', sanitizeDraft({ lang: 'xx' }).lang === 'en');
const oldCollage = sanitizeDraft({ version: 2, blocks: [{ type: 'photos', style: 'collage', photos: [{ id: '11111111-1111-4111-8111-111111111111', w: 3, h: 2 }] }] }).blocks[0];
check('old collage blocks fall back to the default layout', oldCollage.style !== 'collage' && !('w' in oldCollage.photos[0]), JSON.stringify(oldCollage));
const visitor = (await stored(page.id)).draft;
const headed = visitor.blocks.filter((b) => ['albums', 'photos'].includes(b.type) && (b.albums?.length || b.photos?.length));
headed.forEach((b, i) => (b.heading = `Section ${i + 1}`));
Object.assign(visitor, { lang: 'fi', nav: { menu: true, toTop: true }, protect: true, share: { text: 'Hei kaikki', image: null } });
const soon = new Date(Date.now() + 3 * 86400e3 + 3600e3).toISOString();
visitor.blocks.push(
  { type: 'countdown', id: 'c0c0c0c0c0c0c001', at: soon, tz: 'Europe/Helsinki', text: 'until the party', done: 'Party time' },
  { type: 'countdown', id: 'c0c0c0c0c0c0c002', at: '2020-06-14T12:00:00Z', tz: 'Europe/Helsinki', done: 'We did it' },
  { type: 'countdown', id: 'c0c0c0c0c0c0c003', at: '2020-06-14T12:00:00Z', tz: 'Europe/Helsinki' },
  { type: 'countdown', id: 'c0c0c0c0c0c0c004', at: '2020-06-14T12:00:00Z', tz: 'Europe/Helsinki', style: 'date' },
);
await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: visitor } });
await api(`/pages/${page.id}/publish`, { method: 'POST' });
const fiHtml = await (await req(`/p/${page.slug}`)).text();
check('page language sets lang and visitor text', fiHtml.includes('<html lang="fi">') && fiHtml.includes('Diaesitys') && fiHtml.includes('"locale":"fi"'));
check('section menu links each headed block', headed.length >= 2 && headed.every((b) => fiHtml.includes(`href="#s-${b.id}"`) && fiHtml.includes(`id="s-${b.id}"`)));
check('back-to-top button and photo protection', fiHtml.includes('class="to-top"') && /<body class="view-index[^"]* protect/.test(fiHtml));
check('countdown counts down in the page language', /data-unit="day">3<\/b><span>päivää/.test(fiHtml) && fiHtml.includes('until the party') && fiHtml.includes('<template class="cd-after"><p class="cd-done">Party time'));
check('a passed countdown shows its afterwards text, or nothing', fiHtml.includes('We did it') && !fiHtml.includes('id="s-c0c0c0c0c0c0c003"'));
check('date block shows the date in the event time zone and language', fiHtml.includes('sunnuntaina 14. kesäkuuta 2020 · 15.00'), (fiHtml.match(/dc-date">[^]{0,120}/) || [''])[0]);
check('link preview uses its own description', fiHtml.includes('<meta property="og:description" content="Hei kaikki">'));
Object.assign(visitor, { lang: 'en', nav: { menu: false, toTop: false }, protect: false });
await api(`/pages/${page.id}/draft`, { method: 'PUT', body: { draft: visitor } });
await api(`/pages/${page.id}/publish`, { method: 'POST' });
const enHtml = await (await req(`/p/${page.slug}`)).text();
const history = (await api(`/pages/${page.id}/history`)).data.versions;
check('version history keeps earlier published versions', history[0].live && history[0].config.lang === 'en' && history[1]?.config.lang === 'fi' && history.length >= 4, JSON.stringify(history.map((v) => v.config.lang)));
check('all of it turns off again', !enHtml.includes('class="sitenav"') && !enHtml.includes('class="to-top"') && !/ protect[ "]/.test(enHtml.match(/<body[^>]*>/)[0]));

// --- downloads off
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { allowDownload: false } } });
check('original blocked when downloads are off', (await status(`/p/${page.slug}/m/${mine[0].id}/${assetId}/original`)) === 403);
check('zip blocked when downloads are off', (await status(`/p/${page.slug}/dl/${mine[0].id}`)) === 403);

// --- password
await api(`/pages/${page.id}/password`, { method: 'POST', body: { password: 'hunter22' } });
check('locked page shows password form', (await status(`/p/${page.slug}`)) === 401);
check('locked media is refused', (await status(`/p/${page.slug}/m/${mine[0].id}/${assetId}/thumbnail`)) === 401);
const form = (pw) => ({ method: 'POST', json: false, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${pw}` });
check('wrong password rejected', (await req(`/p/${page.slug}/unlock`, form('nope'))).status === 401);
check('password page keeps a photo link through unlocking', (await (await req(`/p/${page.slug}`)).text()).includes('action += location.hash'));
const unlock = await req(`/p/${page.slug}/unlock`, form('hunter22'));
const cookie = unlock.headers.get('set-cookie')?.split(';')[0];
check('right password unlocks', unlock.status === 303 && Boolean(cookie));
check('unlocked visitor sees page', (await status(`/p/${page.slug}`, { cookie })) === 200);
await api(`/pages/${page.id}/password`, { method: 'POST', body: { password: 'changed1' } });
check('changing password signs visitors out', (await status(`/p/${page.slug}`, { cookie })) === 401);
await api(`/pages/${page.id}/password`, { method: 'POST', body: { password: null } });

// --- expiry & slugs
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { expiresAt: '2020-01-01T00:00:00Z' } } });
check('expired page is 410', (await status(`/p/${page.slug}`)) === 410);
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { expiresAt: null } } });

// --- scheduled start
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { startsAt: new Date(Date.now() + 864e5).toISOString() } } });
const waiting = await req(`/p/${page.slug}`);
const soonHtml = await waiting.text();
check('scheduled page says when it opens', waiting.status === 200 && soonHtml.includes('<time datetime=') && !soonHtml.includes('page.js'), waiting.status);
check('scheduled page serves no photos or zips', (await status(`/p/${page.slug}/m/${mine[0].id}/${assetId}/thumbnail`)) === 404 && (await status(`/p/${page.slug}/dl/page`)) === 404);
check('the editor knows it is scheduled', (await api(`/pages/${page.id}`)).data.page.scheduled === true);
const badExpiry = await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { expiresAt: new Date(Date.now() + 3600e3).toISOString() } } });
check('expiry before the start is refused', badExpiry.status === 400 && (await api(`/pages/${page.id}`)).data.page.sharing.expiresAt === null);
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { startsAt: new Date(Date.now() - 1000).toISOString() } } });
check('page opens once the start time passes', (await status(`/p/${page.slug}`)) === 200);
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { startsAt: null } } });

// --- QR code & duplicate
const pageQr = await req(`/_folio/api/pages/${page.id}/qr`, { headers: AUTH });
check('page QR code is an SVG', pageQr.status === 200 && pageQr.headers.get('content-type') === 'image/svg+xml' && (await pageQr.text()).startsWith('<svg'));
const dup = await api(`/pages/${page.id}/duplicate`, { method: 'POST' });
const orig = await stored(page.id);
const dupStored = dup.data?.page && (await stored(dup.data.page.id));
check(
  'duplicate is a new draft with the same blocks',
  dup.status === 201 && dupStored.slug !== orig.slug && !dupStored.published && dupStored.draft.blocks.length === orig.draft.blocks.length && dupStored.draft.title.endsWith('(copy)'),
  JSON.stringify(dup.data?.page?.slug),
);
check('duplicate has its own uploads and no password or views', dupStored.password === null && dupStored.views === 0 && !dupStored.images.some((i) => orig.images.includes(i)));
await api(`/pages/${dup.data.page.id}`, { method: 'DELETE' });
const other = await api('/pages', { method: 'POST', body: { title: 'Smoke test', template: 'blank' } });
check('blank template has no blocks', other.data.page.draft.blocks.length === 0);
check('duplicate titles get unique slugs', other.data.page.slug !== page.slug, other.data.page.slug);
check('slug collisions are refused', (await api(`/pages/${other.data.page.id}`, { method: 'PATCH', body: { slug: page.slug } })).status === 409);

// --- preview edit mode
const preview = await (await req(`/_folio/preview/${page.id}?edit=1`, { headers: AUTH })).text();
check('preview edit mode is flagged', preview.includes('is-editing') && preview.includes('"edit":true'));

// --- watermark
const original1 = `/p/${page.slug}/m/${photosBlock.id}/${picked[1].id}/original`;
check('server can watermark', (await api('/meta')).data.watermarks === true);
const plainPreview = Buffer.from(await (await req(`/p/${page.slug}/m/${photosBlock.id}/${picked[1].id}/preview`)).arrayBuffer());
const wm = await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { allowDownload: true, downloadSize: 'original', watermark: { on: true, text: '© Smoke', position: 'sideways', logo: 'aaaaaaaaaaaaaaaaaaaa.png', opacity: 500 } } } });
const wmSet = wm.data?.page?.sharing?.watermark;
check('watermark settings are cleaned', wmSet?.position === 'corner' && wmSet?.logo === '' && wmSet?.opacity === 100, JSON.stringify(wmSet));
const marked = await req(`/p/${page.slug}/m/${photosBlock.id}/${picked[1].id}/preview`);
const markedBuf = Buffer.from(await marked.arrayBuffer());
check('preview is watermarked', marked.status === 200 && marked.headers.get('content-type') === 'image/jpeg' && !markedBuf.equals(plainPreview), `${marked.status} ${marked.headers.get('content-type')}`);
check('watermark forces web-size downloads', (await status(original1)) === 403 && (await status(`/p/${page.slug}/dl/${mine[0].id}/0`)) === 403);
const wmHtml = await (await req(`/p/${page.slug}`)).text();
check('page knows the watermark version', /"downloadSize":"web","wm":"[0-9a-f]{8}"/.test(wmHtml));
check('watermarked web zip', (await readZip(`/p/${page.slug}/dl/${photosBlock.id}/web`)).crcOk);
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { watermark: { on: false } } } });
check('watermark off restores originals', (await status(original1)) === 200 && (await (await req(`/p/${page.slug}`)).text()).includes('"wm":""'));

// --- notifications (the mock Immich captures what would go to ntfy)
const MOCK = process.env.IMMICH_URL || 'http://localhost:2283';
const inbox = async () => {
  await new Promise((r) => setTimeout(r, 300));
  return (await (await fetch(`${MOCK}/_capture`)).json()).map((c) => c.body);
};
const setNotify = (notify) => api('/settings', { method: 'PUT', body: { notify } });
check('notification address must be http(s)', (await setNotify({ url: 'ftp://example.com/x' })).status === 400);
check('notification address saved', (await setNotify({ url: `${MOCK}/_capture/folio-smoke` })).data?.notify?.opens === true);
check('hidden themes survive saving notifications', (await api('/themes')).data.hidden.includes(PRESETS[0].id));
await api('/themes/hidden', { method: 'PUT', body: { hidden: [] } });
const before = (await inbox()).length;
check('test notification sends', (await api('/settings/test', { method: 'POST' })).status === 200);
let got = (await inbox()).slice(before);
check('ntfy gets topic, title and message as JSON', got[0]?.topic === 'folio-smoke' && got[0]?.title === 'Folio' && /work/.test(got[0]?.message), JSON.stringify(got));
await api(`/pages/${page.id}`, { method: 'PATCH', body: { sharing: { allowDownload: true } } });
const mark = (await inbox()).length;
await req(`/p/${page.slug}`, { headers: { 'user-agent': 'WhatsApp/2.23.20 A' } });
check('link preview bots do not notify', (await inbox()).length === mark);
await req(`/p/${page.slug}`);
await req(`/p/${page.slug}`);
await req(`/_folio/preview/${page.id}`, { headers: AUTH });
got = (await inbox()).slice(mark);
check('opening the page notifies once, previews never', got.length === 1 && /opened/.test(got[0].message), JSON.stringify(got));
await req(`/p/${page.slug}/m/${photosBlock.id}/${picked[1].id}/preview`);
check('viewing photos does not notify', (await inbox()).length === mark + 1);
await req(`/p/${page.slug}/dl/${mine[0].id}/0`);
await req(`/p/${page.slug}/m/${photosBlock.id}/${picked[1].id}/preview?dl=1`);
got = (await inbox()).slice(mark + 1);
check('downloads notify', got.length === 2 && got.every((g) => /download/.test(g.message)), JSON.stringify(got));
await setNotify({ url: `${MOCK}/_capture/folio-smoke`, downloads: false });
await req(`/p/${page.slug}/dl/${mine[0].id}/web`);
check('download notifications can be turned off', (await inbox()).length === mark + 3);
await setNotify({ url: '' });

// --- Immich's notification bell
const bellInbox = async () => {
  await new Promise((r) => setTimeout(r, 300));
  return (await fetch(`${MOCK}/api/notifications`, { headers: { cookie: 'immich_access_token=mock-session-token' } })).json();
};
const bellBefore = (await bellInbox()).length;
const bellOn = await api('/settings/bell', { method: 'POST' });
check('bell turns on and posts a first message', bellOn.status === 200 && bellOn.data.notify.bell === true && (await bellInbox()).length === bellBefore + 1);
check('the bell key never reaches the editor', !JSON.stringify((await api('/settings')).data).includes('mock-key'));
check('saving other settings keeps the bell', (await setNotify({ url: '' })).data.notify.bell === true);
// (A page visit can't be tested here: this visitor was already counted in the last 30 minutes.)
check('test message goes to the bell', (await api('/settings/test', { method: 'POST' })).status === 200);
const bellGot = (await bellInbox()).slice(-1)[0];
check('bell message is for the owner', /work/.test(bellGot?.description) && bellGot?.level === 'info' && /^[0-9a-f-]{36}$/.test(bellGot?.userId), JSON.stringify(bellGot));
check('bell turns off', (await api('/settings/bell', { method: 'DELETE' })).data.notify.bell === false);

// --- cleanup
check('delete page', (await api(`/pages/${page.id}`, { method: 'DELETE' })).status === 200);
await api(`/pages/${other.data.page.id}`, { method: 'DELETE' });
check('deleted page is gone', (await status(`/p/${page.slug}`)) === 404);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
