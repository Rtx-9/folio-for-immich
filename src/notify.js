// Tells the page owner when someone opens their page or downloads from it.
// Works with ntfy (https://ntfy.sh/topic or self-hosted), Discord webhooks and Telegram bots,
// and Immich's own notification bell.
import * as immich from './immich.js';
import { settings } from './store.js';

// One "opened" per visitor per page in this window, so reloads and browsing albums stay quiet.
const QUIET_MS = 30 * 60_000;
const recent = new Map();
// Link previews (pasting the link into WhatsApp etc.) fetch the page too; they aren't visitors.
const BOTS = /bot|crawl|spider|facebookexternalhit|whatsapp|slack|telegram|discord|preview|curl|wget/i;

export function cleanSettings(input = {}) {
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return { error: 'That doesn’t look like a web address.' };
    }
    if (!/^https?:$/.test(u.protocol) || url.length > 500) return { error: 'Use an http:// or https:// address.' };
  }
  return { url, opens: input.opens !== false, downloads: input.downloads !== false };
}

// What the editor may see: never the bell's API key.
export const publicSettings = ({ bell, ...s }) => ({ opens: true, downloads: true, ...s, bell: Boolean(bell) });


// Fire and forget: never slows down or breaks the visitor's request.
// `what` groups repeats: the same visitor downloading many single photos sends one message.
export function notify(page, req, kind, message, what = '') {
  const s = settings.get(page.ownerId);
  if (!(s.url || s.bell) || (kind === 'open' ? s.opens : s.downloads) === false) return;
  if (req.method === 'HEAD' || BOTS.test(req.headers['user-agent'] || '')) return;
  // The visitor's address is only used as a key in memory here; it is never sent or stored.
  const key = `${page.id}:${kind}:${what}:${req.socket.remoteAddress}`;
  const now = Date.now();
  if (recent.get(key) > now - QUIET_MS) return;
  recent.set(key, now);
  if (recent.size > 5000) for (const [k, t] of recent) if (t < now - QUIET_MS) recent.delete(k);
  const title = page.draft.title || 'Folio';
  if (s.url) send(s.url, title, message).catch(() => {});
  if (s.bell) sendBell(s.bell, page.ownerId, title, message).catch(() => {});
}

// Immich's bell: needs an API key with notification.create from an admin (the endpoint is admin-only).
export const sendBell = (bell, userId, title, message) =>
  immich.api('POST', '/admin/notifications', {
    auth: { headers: { 'x-api-key': bell.key } },
    body: { userId, title, description: message, level: 'info', type: 'Custom' },
  });


export async function send(url, title, message) {
  const u = new URL(url);
  let target = url;
  let body;
  if (/(^|\.)discord(app)?\.com$/.test(u.hostname)) {
    body = { content: `**${title}**\n${message}` };
  } else if (u.hostname === 'api.telegram.org') {
    target = `${u.origin}${u.pathname.replace(/\/sendMessage$/, '')}/sendMessage`;
    body = { chat_id: u.searchParams.get('chat_id'), text: `${title}\n${message}` };
  } else {
    // ntfy: publish as JSON to the server root, so titles can use any language.
    const parts = u.pathname.split('/').filter(Boolean);
    const topic = parts.pop();
    target = `${u.origin}/${parts.join('/')}`;
    body = { topic, title, message, tags: ['camera'] };
  }
  const res = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`The notification service answered ${res.status}.`);
}
