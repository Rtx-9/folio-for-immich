// Burns a text or logo watermark into photos before they leave the server.
// Only web-size images (Immich previews) are watermarked; with a watermark on,
// originals are never sent, so there is nothing unmarked to download.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './http.js';
import { uploadsDir } from './store.js';

export const POSITIONS = ['corner', 'center', 'tiled'];
const DEFAULTS = { on: false, text: '', logo: '', position: 'corner', opacity: 50, size: 20 };

// sharp is loaded on first use, so Folio still starts if it is missing.
let sharpLoad;
export const loadSharp = () =>
  (sharpLoad ??= import('sharp')
    .then(({ default: sharp }) => {
      sharp.cache(false);
      return sharp;
    })
    .catch(() => null));

const clamp = (v, min, max, d) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : d);

export function cleanWatermark(input = {}, current = {}) {
  const w = { ...DEFAULTS, ...current, ...input };
  return {
    on: Boolean(w.on),
    text: typeof w.text === 'string' ? w.text.trim().slice(0, 80) : '',
    logo: typeof w.logo === 'string' && /^[a-f0-9]{20}\.(png|webp|jpg|gif|avif)$/.test(w.logo) ? w.logo : '',
    position: POSITIONS.includes(w.position) ? w.position : DEFAULTS.position,
    opacity: clamp(w.opacity, 10, 100, DEFAULTS.opacity),
    size: clamp(w.size, 5, 60, DEFAULTS.size),
  };
}

const settingsOf = (page) => page.sharing.watermark || DEFAULTS;
export const isOn = (page) => Boolean(settingsOf(page).on && (settingsOf(page).text || settingsOf(page).logo));
// Changes whenever the look changes; goes into image URLs so browsers don't show week-old copies.
export const version = (page) => (isOn(page) ? crypto.createHash('sha1').update(JSON.stringify(settingsOf(page))).digest('hex').slice(0, 8) : '');
export const downloadSize = (page) => (isOn(page) ? 'web' : page.sharing.downloadSize || 'original');

// shortcut: finished images live in memory (about 80 MB); move to a disk cache if pages get much busier.
const done = new Map();
let doneBytes = 0;
const MAX_BYTES = 80e6;
// Two images at a time keeps memory flat on small servers.
let running = 0;
const waiting = [];
const slot = () => new Promise((resolve) => (running < 2 ? (running++, resolve()) : waiting.push(resolve)));
const release = () => (waiting.length ? waiting.shift()() : running--);

export async function watermarked(page, assetId, fetchImage) {
  const id = `${assetId}:${version(page)}`;
  if (done.has(id)) return done.get(id);
  const sharp = await loadSharp();
  if (!sharp) throw new HttpError(503, 'Watermarking isn’t available on this server.');
  await slot();
  try {
    const out = await apply(sharp, await fetchImage(), settingsOf(page));
    done.set(id, out);
    doneBytes += out.length;
    for (const [k, v] of done) {
      if (doneBytes <= MAX_BYTES) break;
      done.delete(k);
      doneBytes -= v.length;
    }
    return out;
  } finally {
    release();
  }
}

const xml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const logos = new Map();

async function apply(sharp, input, w) {
  const meta = await sharp(input).metadata();
  const { width, height } = meta.autoOrient || meta;
  const opacity = w.opacity / 100;
  const markW = Math.round((width * w.size) / 100);
  const margin = Math.round(Math.min(width, height) * 0.04);

  let markH;
  let draw;
  if (w.logo) {
    if (!logos.has(w.logo)) logos.set(w.logo, await sharp(await fs.readFile(path.join(uploadsDir, w.logo))).png().toBuffer());
    const png = logos.get(w.logo);
    const lm = await sharp(png).metadata();
    markH = Math.round((markW * lm.height) / lm.width);
    const href = `data:image/png;base64,${png.toString('base64')}`;
    draw = (x, y) => `<image x="${x - markW / 2}" y="${y - markH / 2}" width="${markW}" height="${markH}" href="${href}" opacity="${opacity}"/>`;
  } else {
    // Roughly fits the text to the chosen width; DejaVu Sans averages ~0.6 em per character.
    const fontSize = Math.max(10, Math.round(markW / (0.6 * Math.max(4, [...w.text].length))));
    markH = fontSize;
    draw = (x, y) =>
      `<text x="${x}" y="${y}" font-size="${fontSize}" text-anchor="middle" dominant-baseline="central" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-weight="bold" fill="#fff" fill-opacity="${opacity}" stroke="#000" stroke-opacity="${opacity * 0.4}" stroke-width="${Math.max(1, fontSize * 0.04)}" paint-order="stroke">${xml(w.text)}</text>`;
  }

  let marks;
  if (w.position === 'center') marks = draw(width / 2, height / 2);
  else if (w.position === 'tiled') {
    const stepX = markW * 1.6;
    const stepY = Math.max(markH * 3, markW * 0.5);
    const out = [];
    for (let row = 0, y = -height; y < height * 2; row++, y += stepY) {
      for (let x = -width + (row % 2) * (stepX / 2); x < width * 2; x += stepX) out.push(draw(Math.round(x), Math.round(y)));
    }
    marks = `<g transform="rotate(-30 ${width / 2} ${height / 2})">${out.join('')}</g>`;
  } else marks = draw(width - margin - markW / 2, height - margin - markH / 2);

  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${marks}</svg>`);
  return sharp(input).rotate().composite([{ input: svg, top: 0, left: 0 }]).jpeg({ quality: 86 }).toBuffer();
}
