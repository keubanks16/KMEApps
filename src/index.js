// KME Apps: one private dashboard for every app Kollin builds.
//
//   /            the dashboard (login required for its data)
//   /kme.js      the tracker each app loads: counts visits and reports errors
//   /t           where the tracker sends them (public, write-only)
//   /api/*       dashboard data (login required)
//   /sw.js       receives notifications on a phone that has KME Apps on its Home Screen
//
// Secrets (Cloudflare → Worker → Settings → Variables and Secrets):
//   KME_USER, KME_PASSWORD         your login
//   FIREBASE_SERVICE_ACCOUNT       Sports Hub sign-ups (Firebase service account JSON)
//   (My Gun Collection sign-ups need no secret: wrangler.toml binds that app's database as MGC_DB, read only here.)
//   (The Rulebook AI sign-ups work the same way, through its database bound as RBA_DB.)
//   ASC_KEY_ID, ASC_ISSUER_ID,     App Store downloads (App Store Connect API key,
//   ASC_PRIVATE_KEY, ASC_VENDOR      Sales role or higher, and your vendor number)
//   CF_API_TOKEN                   Cloudflare costs per app (read-only API token; CF_ACCOUNT_ID optional)
import APP_HTML from './app.html';
import TRACKER from './kme.txt';
import { ICON_180, ICON_192, ICON_512 } from './icons.js';

const DAY_MS = 86400000;
const SESSION_DAYS = 30;
const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview|monitor|curl|wget|python|axios|node-fetch/i;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/kme.js') return tracker(req);
      if (url.pathname === '/t') return await collect(req, env, ctx);
      if (url.pathname.startsWith('/api/')) return await api(req, env, url, ctx);
      if (url.pathname === '/' || url.pathname === '/index.html') return page();
      if (url.pathname === '/sw.js') return new Response(SW_JS, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' } });
      if (url.pathname === '/manifest.webmanifest') return new Response(JSON.stringify(MANIFEST), { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
      if (ICONS[url.pathname]) return new Response(Uint8Array.from(atob(ICONS[url.pathname]), (c) => c.charCodeAt(0)), { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
      if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 });
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
  },
  async scheduled(ev, env, ctx) {
    ctx.waitUntil((async () => {
      await ensure(env);
      // Every 5 minutes: look for new accounts and notify. Once a day: everything below.
      if (ev && ev.cron === WATCH_CRON) return watchAccounts(env);
      if (ascReady(env)) await ascSync(env, 3).catch(() => {});
      // Keep this month's costs warm, and lock in last month's while Cloudflare still has all of its usage.
      if (cfReady(env)) { await cost(env, 'this', true).catch(() => {}); await cost(env, 'last', false).catch(() => {}); }
      await env.DB.prepare('DELETE FROM events WHERE ts < ?').bind(Date.now() - 400 * DAY_MS).run();
      await env.DB.prepare('DELETE FROM logins WHERE ts < ?').bind(Date.now() - 30 * DAY_MS).run();
    })());
  },
};

// ---------- helpers ----------
function json(o, status = 200, extra = {}) {
  return new Response(JSON.stringify(o), { status, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, extra) });
}
const dayOf = (ts, env) => new Intl.DateTimeFormat('en-CA', { timeZone: (env && env.TZ) || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
let ENSURED = false;
async function ensure(env) {
  if (ENSURED) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, day TEXT NOT NULL, app TEXT NOT NULL, kind TEXT NOT NULL, path TEXT, dev TEXT, country TEXT, ref TEXT, msg TEXT, src TEXT, plat TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ev_app_day ON events(app, day)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ev_kind_ts ON events(kind, ts)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS downloads (day TEXT NOT NULL, title TEXT, sku TEXT, parent TEXT, apple_id TEXT, ptype TEXT, units INTEGER, country TEXT, proceeds REAL, currency TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS dl_day ON downloads(day)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS logins (ts INTEGER NOT NULL, ok INTEGER NOT NULL, who TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, ts INTEGER)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, ts INTEGER NOT NULL)'),
  ]);
  ENSURED = true;
}
async function kvGet(env, k, maxAge) {
  const r = await env.DB.prepare('SELECT v, ts FROM kv WHERE k = ?').bind(k).first();
  if (!r || (maxAge && Date.now() - r.ts > maxAge)) return null;
  try { return JSON.parse(r.v); } catch { return null; }
}
const kvSet = (env, k, v) => env.DB.prepare('INSERT INTO kv (k, v, ts) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, ts = excluded.ts').bind(k, JSON.stringify(v), Date.now()).run();

function page() {
  return new Response(APP_HTML, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    },
  });
}

// ---------- tracker ----------
function tracker() {
  return new Response(TRACKER, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' } });
}
const RATE = new Map(); // device → [windowStart, count]  (per isolate; good enough to stop floods)
async function collect(req, env, ctx) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: cors });
  const ok = () => new Response(null, { status: 204, headers: cors });
  if (BOT.test(req.headers.get('user-agent') || '')) return ok();
  const raw = await req.text();
  if (raw.length > 4000) return ok();
  let d; try { d = JSON.parse(raw); } catch { return ok(); }
  const app = String(d.app || '').toLowerCase();
  const kind = ['view', 'error', 'event'].includes(d.kind) ? d.kind : '';
  if (!SLUG.test(app) || !kind) return ok();
  const dev = clip(d.dev, 40).replace(/[^a-z0-9]/gi, '');
  const key = dev || req.headers.get('cf-connecting-ip') || 'x', now = Date.now();
  const w = RATE.get(key);
  if (w && now - w[0] < 60000) { if (++w[1] > 30) return ok(); } else RATE.set(key, [now, 1]);
  if (RATE.size > 5000) RATE.clear();
  if (kind === 'error' && /^Script error\.?$/i.test(String(d.msg || ''))) return ok();
  await ensure(env);
  ctx.waitUntil(env.DB.prepare('INSERT INTO events (ts, day, app, kind, path, dev, country, ref, msg, src, plat) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(now, dayOf(now, env), app, kind, clip(d.path, 120), dev, clip((req.cf && req.cf.country) || '', 2), clip(d.ref, 80), kind === 'view' ? '' : clip(d.msg, 300), kind === 'error' ? clip(d.src, 200) : '', clip(d.plat, 16)).run());
  return ok();
}

// ---------- login ----------
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uStr = (s) => b64u(enc.encode(s));
const unb64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return atob(s); };
async function hmacKey(env) {
  return crypto.subtle.importKey('raw', enc.encode('kme-session|' + (env.KME_SECRET || '') + '|' + env.KME_USER + '|' + env.KME_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function sameText(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(String(a))), crypto.subtle.digest('SHA-256', enc.encode(String(b)))]);
  const p = new Uint8Array(x), q = new Uint8Array(y); let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}
async function makeSession(env) {
  const body = b64uStr(JSON.stringify({ u: env.KME_USER, exp: Date.now() + SESSION_DAYS * DAY_MS }));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body));
  return body + '.' + b64u(sig);
}
async function signedIn(req, env) {
  if (!env.KME_USER || !env.KME_PASSWORD) return false;
  const m = /(?:^|;\s*)kme=([^;]+)/.exec(req.headers.get('cookie') || '');
  if (!m) return false;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return false;
  const good = await crypto.subtle.verify('HMAC', await hmacKey(env), Uint8Array.from(unb64u(sig), (c) => c.charCodeAt(0)), enc.encode(body)).catch(() => false);
  if (!good) return false;
  try { const s = JSON.parse(unb64u(body)); return s.u === env.KME_USER && s.exp > Date.now(); } catch { return false; }
}
const cookie = (v, age) => `kme=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
async function login(req, env) {
  if (!env.KME_USER || !env.KME_PASSWORD) return json({ error: 'setup', message: 'Add KME_USER and KME_PASSWORD in Cloudflare first.' }, 400);
  await ensure(env);
  const since = Date.now() - 15 * 60000;
  const fails = await env.DB.prepare('SELECT COUNT(*) AS n FROM logins WHERE ok = 0 AND ts > ?').bind(since).first();
  if (fails && fails.n >= 8) return json({ error: 'locked', message: 'Too many wrong tries. Wait 15 minutes.' }, 429);
  let d = {}; try { d = await req.json(); } catch {}
  const okUser = await sameText(String(d.user || '').trim().toLowerCase(), String(env.KME_USER).trim().toLowerCase());
  const okPass = await sameText(String(d.pass || ''), String(env.KME_PASSWORD));
  const ok = okUser && okPass;
  const ip = req.headers.get('cf-connecting-ip') || '';
  const ipHash = b64u(await crypto.subtle.digest('SHA-256', enc.encode('kme|' + ip))).slice(0, 12);
  await env.DB.prepare('INSERT INTO logins (ts, ok, who) VALUES (?, ?, ?)').bind(Date.now(), ok ? 1 : 0, ipHash).run();
  if (!ok) return json({ error: 'bad', message: 'Wrong username or password.' }, 401);
  return json({ ok: true }, 200, { 'set-cookie': cookie(await makeSession(env), SESSION_DAYS * 86400) });
}

// ---------- API ----------
async function api(req, env, url, ctx) {
  const p = url.pathname;
  if (req.method === 'POST' && req.headers.get('x-kme') !== '1') return json({ error: 'bad request' }, 400);
  if (p === '/api/login' && req.method === 'POST') return login(req, env);
  if (p === '/api/logout' && req.method === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  if (p === '/api/me') return json({ signedIn: await signedIn(req, env), setup: !!(env.KME_USER && env.KME_PASSWORD) });
  if (!(await signedIn(req, env))) return json({ error: 'signin' }, 401);
  await ensure(env);
  const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get('days'), 10) || 30));
  if (p === '/api/overview') return json(await overview(env, days));
  if (p === '/api/app') return json(await appDetail(env, String(url.searchParams.get('app') || ''), days));
  if (p === '/api/errors') return json(await errors(env, days));
  if (p === '/api/sportshub') return json(await sportsHub(env, url.searchParams.get('fresh') === '1'));
  if (p === '/api/mgc') return json(await gunCollection(env));
  if (p === '/api/rba') return json(await rulebookAI(env));
  if (p === '/api/appstore') return json(await appStore(env, days));
  if (p === '/api/appstore/sync' && req.method === 'POST') {
    if (!ascReady(env)) return json({ error: 'App Store keys aren’t set up yet.' }, 400);
    const r = await ascSync(env, Math.min(days, 60));
    return json(r);
  }
  if (p === '/api/cost') return json(await cost(env, url.searchParams.get('period') === 'last' ? 'last' : 'this', url.searchParams.get('fresh') === '1'));
  if (p === '/api/cost/fee' && req.method === 'POST') { let d = {}; try { d = await req.json(); } catch {} const fee = Number(d.fee); if (!(fee >= 0 && fee <= 10000)) return json({ error: 'Enter the monthly fee as a number, like 5.' }, 400); return json(await costSetFee(env, fee)); }
  if (p === '/api/push/on' && req.method === 'POST') { let d = {}; try { d = await req.json(); } catch {} return json(await pushOn(env, url, d)); }
  if (p === '/api/push/off' && req.method === 'POST') { let d = {}; try { d = await req.json(); } catch {} await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(String(d.endpoint || '')).run(); return json({ ok: true }); }
  if (p === '/api/push/test' && req.method === 'POST') { const r = await pushAll(env, { title: 'KME Apps', body: 'Test notification. New accounts will show up like this.' }); if (!r.sent) return json({ error: r.devices ? 'The notification couldn’t be sent' + (r.error ? ' (' + r.error + ')' : '') + '. Turn notifications off and on again.' : 'No phone has notifications turned on yet.' }, 400); return json(r); }
  if (p === '/api/setup') return json({
    push: { key: (await vapid(env)).pub, devices: ((await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs').first()) || {}).n || 0, watch: await kvGet(env, 'watch') },
    origin: url.origin,
    login: true,
    sportsHub: !!env.FIREBASE_SERVICE_ACCOUNT,
    gunCollection: !!env.MGC_DB,
    rulebookAI: !!env.RBA_DB,
    appStore: ascReady(env),
    costs: cfReady(env),
    appStoreMissing: ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY', 'ASC_VENDOR'].filter((k) => !env[k]),
    tz: env.TZ || 'America/New_York',
  });
  return json({ error: 'not found' }, 404);
}

function dayList(env, days) {
  const out = []; const now = Date.now();
  for (let i = days - 1; i >= 0; i--) out.push(dayOf(now - i * DAY_MS, env));
  return [...new Set(out)];
}
async function overview(env, days) {
  const list = dayList(env, days), from = list[0], today = list[list.length - 1];
  const since = Date.now() - days * DAY_MS;
  const [daily, apps, errs] = await Promise.all([
    env.DB.prepare("SELECT app, day, COUNT(*) AS v, COUNT(DISTINCT dev) AS u FROM events WHERE kind = 'view' AND day >= ? GROUP BY app, day").bind(from).all(),
    env.DB.prepare("SELECT app, SUM(kind = 'view') AS v, COUNT(DISTINCT CASE WHEN kind = 'view' THEN dev END) AS u, MAX(ts) AS last, SUM(kind = 'error') AS e FROM events WHERE ts >= ? GROUP BY app").bind(since).all(),
    env.DB.prepare("SELECT app, COUNT(*) AS n FROM events WHERE kind = 'error' AND ts >= ? GROUP BY app").bind(Date.now() - DAY_MS).all(),
  ]);
  const totals = await env.DB.prepare("SELECT COUNT(*) AS v, COUNT(DISTINCT dev) AS u FROM events WHERE kind = 'view' AND day >= ?").bind(from).first();
  const todayRow = await env.DB.prepare("SELECT COUNT(*) AS v, COUNT(DISTINCT dev) AS u FROM events WHERE kind = 'view' AND day = ?").bind(today).first();
  const allApps = await env.DB.prepare('SELECT app, MAX(ts) AS last FROM events GROUP BY app').all();
  const series = {};
  for (const r of daily.results) (series[r.app] = series[r.app] || {})[r.day] = { v: r.v, u: r.u };
  const byApp = Object.fromEntries(apps.results.map((r) => [r.app, r]));
  const err24 = Object.fromEntries(errs.results.map((r) => [r.app, r.n]));
  const rows = allApps.results.map((a) => {
    const s = series[a.app] || {}, x = byApp[a.app] || {};
    return { app: a.app, last: a.last, views: x.v || 0, devices: x.u || 0, errors24: err24[a.app] || 0, days: list.map((d) => (s[d] ? s[d].v : 0)) };
  }).sort((a, b) => b.views - a.views || b.last - a.last);
  const teamDays = list.map((d) => rows.reduce((t, r) => t + r.days[list.indexOf(d)], 0));
  return { days: list, today: { views: (todayRow && todayRow.v) || 0, devices: (todayRow && todayRow.u) || 0 }, total: { views: (totals && totals.v) || 0, devices: (totals && totals.u) || 0 }, errors24: errs.results.reduce((t, r) => t + r.n, 0), allDays: teamDays, apps: rows };
}
async function appDetail(env, app, days) {
  if (!SLUG.test(app)) return { error: 'Unknown app' };
  const list = dayList(env, days), from = list[0];
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b).all().then((r) => r.results);
  const [daily, paths, countries, plats, refs, errs, newDev] = await Promise.all([
    q("SELECT day, COUNT(*) AS v, COUNT(DISTINCT dev) AS u FROM events WHERE app = ? AND kind = 'view' AND day >= ? GROUP BY day", app, from),
    q("SELECT path, COUNT(*) AS n FROM events WHERE app = ? AND kind = 'view' AND day >= ? GROUP BY path ORDER BY n DESC LIMIT 12", app, from),
    q("SELECT country, COUNT(DISTINCT dev) AS n FROM events WHERE app = ? AND kind = 'view' AND day >= ? GROUP BY country ORDER BY n DESC LIMIT 12", app, from),
    q("SELECT plat, COUNT(DISTINCT dev) AS n FROM events WHERE app = ? AND kind = 'view' AND day >= ? GROUP BY plat ORDER BY n DESC", app, from),
    q("SELECT ref, COUNT(*) AS n FROM events WHERE app = ? AND kind = 'view' AND day >= ? AND ref != '' GROUP BY ref ORDER BY n DESC LIMIT 10", app, from),
    q("SELECT msg, src, COUNT(*) AS n, COUNT(DISTINCT dev) AS devs, MAX(ts) AS last FROM events WHERE app = ? AND kind = 'error' AND day >= ? GROUP BY msg, src ORDER BY last DESC LIMIT 30", app, from),
    q("SELECT COUNT(*) AS n FROM (SELECT dev, MIN(day) AS first FROM events WHERE app = ? AND kind = 'view' AND dev != '' GROUP BY dev) WHERE first >= ?", app, from),
  ]);
  const m = Object.fromEntries(daily.map((r) => [r.day, r]));
  const tot = await env.DB.prepare("SELECT COUNT(*) AS v, COUNT(DISTINCT dev) AS u FROM events WHERE app = ? AND kind = 'view' AND day >= ?").bind(app, from).first();
  const events = await q("SELECT msg, COUNT(*) AS n FROM events WHERE app = ? AND kind = 'event' AND day >= ? GROUP BY msg ORDER BY n DESC LIMIT 12", app, from);
  return { app, days: list, views: list.map((d) => (m[d] ? m[d].v : 0)), devices: list.map((d) => (m[d] ? m[d].u : 0)), total: { views: (tot && tot.v) || 0, devices: (tot && tot.u) || 0, newDevices: (newDev[0] && newDev[0].n) || 0 }, paths, countries, plats, refs, errors: errs, events };
}
async function errors(env, days) {
  const since = Date.now() - days * DAY_MS;
  const r = await env.DB.prepare("SELECT app, msg, src, plat, COUNT(*) AS n, COUNT(DISTINCT dev) AS devs, MIN(ts) AS first, MAX(ts) AS last FROM events WHERE kind = 'error' AND ts >= ? GROUP BY app, msg, src ORDER BY last DESC LIMIT 100").bind(since).all();
  return { errors: r.results };
}

// ---------- notifications ----------
// Web push, straight from this Worker to the phone (Home Screen app). No outside service and no secret to add:
// the Worker makes its own signing keys the first time and keeps them in its database.
const WATCH_CRON = '*/5 * * * *';
const ICONS = { '/apple-touch-icon.png': ICON_180, '/icon-192.png': ICON_192, '/icon-512.png': ICON_512 };
const MANIFEST = {
  name: 'KME Apps', short_name: 'KME Apps', start_url: '/', scope: '/', display: 'standalone', background_color: '#0a1428', theme_color: '#0a1428',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
};
const SW_JS = `// KME Apps: shows notifications sent by the Worker.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (e) {
  var d = {}; try { d = e.data.json(); } catch (err) {}
  e.waitUntil(self.registration.showNotification(d.title || 'KME Apps', { body: d.body || '', icon: '/icon-192.png', data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) if ('focus' in list[i]) return list[i].focus();
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || '/');
  }));
});
`;
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const bytes = (s) => Uint8Array.from(unb64u(s), (c) => c.charCodeAt(0));
function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
async function vapid(env) {
  let v = await kvGet(env, 'vapid');
  if (v && v.jwk && v.pub) return v;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  v = { jwk: await crypto.subtle.exportKey('jwk', pair.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)) };
  await env.DB.prepare('INSERT OR IGNORE INTO kv (k, v, ts) VALUES (?, ?, ?)').bind('vapid', JSON.stringify(v), Date.now()).run();
  return (await kvGet(env, 'vapid')) || v;
}
// Encrypts a message for one phone (RFC 8291, aes128gcm).
async function pushEncrypt(sub, text) {
  const uaPub = bytes(sub.p256dh), auth = bytes(sub.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const hkdf = async (ikm, salt, info, len) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), len * 8));
  const ikm = await hkdf(shared, auth, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, asPub.length]), asPub, body);
}
async function pushOne(v, sub, msg) {
  const origin = new URL(sub.endpoint).origin;
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const unsigned = b64uStr(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64uStr(JSON.stringify({ aud: origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.sub || 'https://kmeapps.com' }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return fetch(sub.endpoint, { method: 'POST', headers: { Authorization: 'vapid t=' + unsigned + '.' + b64u(sig) + ', k=' + v.pub, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' }, body: await pushEncrypt(sub, JSON.stringify(msg)) });
}
// Sends to every phone that turned notifications on. A phone that turned them off (404/410) is forgotten.
async function pushAll(env, msg) {
  const subs = (await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs').all()).results;
  const out = { devices: subs.length, sent: 0, error: '' };
  if (!subs.length) return out;
  const v = await vapid(env);
  for (const sub of subs) {
    try {
      const r = await pushOne(v, sub, msg);
      if (r.ok) out.sent++;
      else { out.error = 'push service said ' + r.status; if (r.status === 404 || r.status === 410) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run(); }
    } catch (e) { out.error = clip((e && e.message) || e, 120); }
  }
  return out;
}
async function pushOn(env, url, d) {
  const sub = d.sub || {}, keys = sub.keys || {};
  let host = ''; try { const u = new URL(sub.endpoint); if (u.protocol === 'https:') host = u.hostname; } catch {}
  if (!PUSH_HOSTS.test(host) || !/^[\w-]{80,100}$/.test(keys.p256dh || '') || !/^[\w-]{16,32}$/.test(keys.auth || '')) throw new Error('That phone’s notification details didn’t come through. Try again.');
  const v = await vapid(env);
  if (v.sub !== url.origin) await kvSet(env, 'vapid', Object.assign(v, { sub: url.origin }));
  const had = await env.DB.prepare('SELECT 1 AS x FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).first();
  await env.DB.prepare('INSERT INTO push_subs (endpoint, p256dh, auth, ts) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth').bind(sub.endpoint, keys.p256dh, keys.auth, Date.now()).run();
  // A phone turning this on for the first time gets a hello, so you know it works.
  if (!had && !d.quiet) {
    const r = await pushOne(v, { endpoint: sub.endpoint, p256dh: keys.p256dh, auth: keys.auth }, { title: 'KME Apps', body: 'Notifications are on. You’ll hear about every new account.' }).catch(() => null);
    return { ok: true, sent: !!(r && r.ok) };
  }
  return { ok: true };
}

// New accounts, per app, made after `since`. Each returns { latest, who: [names] } and skips test and review accounts.
async function hubNew(env, since) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return null;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const tok = await googleToken(sa, 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform');
  let latest = 0, page = ''; const found = [];
  for (let n = 0; n < 20; n++) {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + sa.project_id + '/accounts:batchGet?maxResults=1000' + (page ? '&nextPageToken=' + encodeURIComponent(page) : ''), { headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) throw new Error('Couldn’t list Sports Hub accounts (' + r.status + ').');
    const d = await r.json();
    for (const u of d.users || []) {
      const created = Number(u.createdAt) || 0;
      if (created > latest) latest = created;
      // Accounts with no email and no sign-in method are guests, not sign-ups.
      if (created > since && (u.email || (u.providerUserInfo || []).length)) found.push({ created, who: u.email || u.displayName || 'New account' });
    }
    if (!d.nextPageToken) break;
    page = d.nextPageToken;
  }
  return { latest, who: found.sort((a, b) => a.created - b.created).map((x) => x.who) };
}
async function mgcNew(env, since) {
  if (!env.MGC_DB) return null;
  const rows = (await env.MGC_DB.prepare('SELECT username, created FROM users WHERE created > ? ORDER BY created LIMIT 200').bind(since).all()).results;
  const top = await env.MGC_DB.prepare('SELECT MAX(created) AS m FROM users').first();
  return { latest: (top && top.m) || 0, who: rows.filter((r) => !MGC_INTERNAL.test(r.username)).map((r) => r.username) };
}
async function rbaNew(env, since) {
  if (!env.RBA_DB) return null;
  const own = String(env.RBA_OWN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  let rows, top;
  try {
    rows = (await env.RBA_DB.prepare('SELECT email, created FROM users WHERE created > ? ORDER BY created LIMIT 200').bind(since).all()).results;
    top = await env.RBA_DB.prepare('SELECT MAX(created) AS m FROM users').first();
  } catch (e) { if (/no such (table|column)/i.test(String((e && e.message) || e))) return { latest: 0, who: [] }; throw e; }
  return { latest: (top && top.m) || 0, who: rows.filter((r) => !RBA_INTERNAL.test(r.email || '') && !own.includes(String(r.email || '').toLowerCase())).map((r) => r.email || 'New account') };
}
const WATCHED = [['sports-hub', 'The Sports Hub', hubNew], ['my-gun-collection', 'My Gun Collection', mgcNew], ['rulebook-ai', 'The Rulebook AI', rbaNew]];
// Runs every 5 minutes. Remembers the newest account it has seen in each app and notifies about anything newer.
async function watchAccounts(env) {
  const now = Date.now(), notes = [];
  const subs = ((await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs').first()) || {}).n || 0;
  let sent = 0;
  for (const [slug, name, find] of WATCHED) {
    try {
      const seen = await kvGet(env, 'seen:' + slug);
      // First look at an app, or nobody listening: just remember where things stand.
      const since = typeof seen === 'number' ? seen : now;
      const r = await find(env, since);
      if (!r) continue;
      const mark = Math.max(since, r.latest || 0);
      if (typeof seen === 'number' && subs && r.who.length) {
        const who = r.who.slice(-5).reverse();
        const p = await pushAll(env, { title: name + ': ' + (r.who.length === 1 ? 'new account' : r.who.length + ' new accounts'), body: who.join(', ') + (r.who.length > who.length ? ' and ' + (r.who.length - who.length) + ' more' : '') });
        // Nothing went out (phone unreachable right now): leave the mark so the next run tries again.
        if (!p.sent && p.devices) { notes.push(name + ': ' + (p.error || 'not sent')); continue; }
        sent += r.who.length;
      }
      if (mark !== seen) await kvSet(env, 'seen:' + slug, mark);
    } catch (e) { notes.push(name + ': ' + clip((e && e.message) || e, 120)); }
  }
  const last = (await kvGet(env, 'watch')) || {};
  await kvSet(env, 'watch', { at: now, notes, lastSent: sent ? now : last.lastSent || 0 });
}

// ---------- Google (Sports Hub) ----------
const GTOK = new Map();
async function googleToken(sa, scope) {
  const hit = GTOK.get(scope);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64uStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64uStr(JSON.stringify({ iss: sa.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(String(sa.private_key).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + b64u(sig) });
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) throw new Error('Google sign-in for the service account failed. Check FIREBASE_SERVICE_ACCOUNT.');
  GTOK.set(scope, { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 });
  return d.access_token;
}
function fsVal(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('mapValue' in v) { const o = {}; for (const k in v.mapValue.fields || {}) o[k] = fsVal(v.mapValue.fields[k]); return o; }
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsVal);
  return null;
}
const fsDoc = (d) => { const o = {}; for (const k in d.fields || {}) o[k] = fsVal(d.fields[k]); return o; };
async function sportsHub(env, fresh) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return { setup: false };
  if (!fresh) { const c = await kvGet(env, 'sportshub', 10 * 60000); if (c) return c; }
  let sa; try { sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); } catch { throw new Error('FIREBASE_SERVICE_ACCOUNT isn’t valid JSON. Paste the whole file.'); }
  const tok = await googleToken(sa, 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform');
  const H = { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' };
  const root = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents';
  const docBase = 'projects/' + sa.project_id + '/databases/(default)/documents/';

  // Accounts (Firebase Auth).
  const accounts = [];
  let page = '';
  for (let n = 0; n < 20; n++) {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + sa.project_id + '/accounts:batchGet?maxResults=1000' + (page ? '&nextPageToken=' + encodeURIComponent(page) : ''), { headers: H });
    if (!r.ok) throw new Error('Couldn’t list Sports Hub accounts (' + r.status + ').');
    const d = await r.json();
    for (const u of d.users || []) accounts.push({ uid: u.localId, email: u.email || '', name: u.displayName || '', created: Number(u.createdAt) || 0, lastLogin: Number(u.lastLoginAt) || 0, lastActive: u.lastRefreshAt ? Date.parse(u.lastRefreshAt) : Number(u.lastLoginAt) || 0, via: ((u.providerUserInfo || [])[0] || {}).providerId || (u.email ? 'password' : 'anonymous'), disabled: !!u.disabled, teams: [] });
    if (!d.nextPageToken) break;
    page = d.nextPageToken;
  }
  const byUid = Object.fromEntries(accounts.map((a) => [a.uid, a]));

  // Teams.
  const teams = [];
  page = '';
  for (let n = 0; n < 20; n++) {
    const r = await fetch(root + '/teams?pageSize=300' + (page ? '&pageToken=' + encodeURIComponent(page) : ''), { headers: H });
    if (!r.ok) throw new Error('Couldn’t list Sports Hub teams (' + r.status + ').');
    const d = await r.json();
    for (const doc of d.documents || []) {
      const f = fsDoc(doc), id = doc.name.split('/').pop();
      teams.push({ id, name: f.name || f.teamName || id, plan: f.plan || 'free', season: [f.season, f.year].filter(Boolean).join(' '), sport: f.sport || '', created: Date.parse(doc.createTime) || 0, updated: Date.parse(doc.updateTime) || 0, owner: '', ownerEmail: '', members: 0 });
    }
    if (!d.nextPageToken) break;
    page = d.nextPageToken;
  }
  // Owners from teams/{id}/config/setup.
  for (let i = 0; i < teams.length; i += 100) {
    const chunk = teams.slice(i, i + 100);
    const r = await fetch(root + ':batchGet', { method: 'POST', headers: H, body: JSON.stringify({ documents: chunk.map((t) => docBase + 'teams/' + t.id + '/config/setup'), mask: { fieldPaths: ['owner'] } }) });
    if (!r.ok) break;
    for (const x of await r.json()) {
      if (!x.found) continue;
      const tid = x.found.name.split('/teams/')[1].split('/')[0], t = teams.find((y) => y.id === tid), owner = fsDoc(x.found).owner;
      if (t && owner) { t.owner = owner; t.ownerEmail = (byUid[owner] || {}).email || ''; }
    }
  }
  // Who belongs to which team: users/{uid}/teams/{teamId}.
  const r = await fetch(root + ':runQuery', { method: 'POST', headers: H, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'teams', allDescendants: true }], select: { fields: [{ fieldPath: '__name__' }] }, limit: 5000 } }) });
  if (r.ok) {
    for (const row of await r.json()) {
      const name = row.document && row.document.name; if (!name) continue;
      const m = /\/users\/([^/]+)\/teams\/([^/]+)$/.exec(name); if (!m) continue;
      if (byUid[m[1]]) byUid[m[1]].teams.push(m[2]);
      const t = teams.find((y) => y.id === m[2]); if (t) t.members++;
    }
  }
  const now = Date.now();
  const out = {
    setup: true, at: now,
    totals: {
      accounts: accounts.length,
      new7: accounts.filter((a) => now - a.created < 7 * DAY_MS).length,
      new30: accounts.filter((a) => now - a.created < 30 * DAY_MS).length,
      active7: accounts.filter((a) => now - a.lastActive < 7 * DAY_MS).length,
      teams: teams.length,
      plans: teams.reduce((o, t) => ((o[t.plan] = (o[t.plan] || 0) + 1), o), {}),
    },
    accounts: accounts.sort((a, b) => b.created - a.created).slice(0, 500),
    teams: teams.sort((a, b) => b.created - a.created),
  };
  await kvSet(env, 'sportshub', out);
  return out;
}

// ---------- My Gun Collection ----------
// Reads that app's own database (bound as MGC_DB). Never writes to it.
const MGC_INTERNAL = /^(kollin|test|mgc-review-.*)$/; // your own, test and Apple review accounts
const MGC_PLANS = { mgc_pro_monthly: 'Pro monthly', mgc_pro_yearly: 'Pro yearly' };
async function gunCollection(env) {
  if (!env.MGC_DB) return { setup: false };
  const rows = (await env.MGC_DB.prepare('SELECT u.username, u.created, u.pro_until, u.pro_source, (SELECT COUNT(*) FROM guns g WHERE g.username = u.username) AS guns, (SELECT MAX(s.created) FROM sessions s WHERE s.username = u.username) AS last_login, p.handle FROM users u LEFT JOIN profiles p ON p.username = u.username ORDER BY u.created DESC LIMIT 2000').all()).results;
  const now = Date.now();
  const accounts = rows.map((r) => ({ username: r.username, handle: r.handle || '', created: r.created, lastLogin: r.last_login || 0, guns: r.guns || 0, pro: r.pro_until > now, plan: MGC_PLANS[r.pro_source] || r.pro_source || '', internal: MGC_INTERNAL.test(r.username) }));
  const real = accounts.filter((a) => !a.internal);
  const list = dayList(env, 30), perDay = Object.fromEntries(list.map((d) => [d, 0]));
  for (const a of real) { const d = dayOf(a.created, env); if (d in perDay) perDay[d]++; }
  return {
    setup: true, at: now,
    totals: {
      accounts: real.length,
      new7: real.filter((a) => now - a.created < 7 * DAY_MS).length,
      new30: real.filter((a) => now - a.created < 30 * DAY_MS).length,
      pro: real.filter((a) => a.pro).length,
      withGuns: real.filter((a) => a.guns > 0).length,
    },
    days: list, daily: list.map((d) => perDay[d]),
    accounts,
  };
}

// ---------- The Rulebook AI ----------
// Reads that app's own database (bound as RBA_DB). Never writes to it.
// Test and Apple review accounts, plus your own emails listed in RBA_OWN_EMAILS (comma-separated, optional), stay out of the totals.
const RBA_INTERNAL = /^(test[^@]*|[^@]*review[^@]*)@/i;
const RBA_SESSION_DAYS = 90; // how long a Rulebook AI sign-in lasts; a session's start is its end minus this
async function rulebookAI(env) {
  if (!env.RBA_DB) return { setup: false };
  const now = Date.now();
  const own = String(env.RBA_OWN_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  let rows;
  try {
    rows = (await env.RBA_DB.prepare('SELECT u.email, u.created, u.used, u.sub_status, u.period_end, u.store, (SELECT MAX(s.exp) FROM sessions s WHERE s.uid = u.uid) AS last_exp, (SELECT MAX(r.at) FROM rulings r WHERE r.uid = u.uid) AS last_ruling FROM users u ORDER BY u.created DESC LIMIT 2000').all()).results;
  } catch (e) {
    // The app makes its tables the first time someone opens it; until then there is nothing to read.
    if (/no such (table|column)/i.test(String((e && e.message) || e))) return { setup: true, at: now, empty: true, totals: { accounts: 0, new7: 0, new30: 0, pro: 0, asked: 0, rulings: 0 }, days: dayList(env, 30), daily: dayList(env, 30).map(() => 0), accounts: [] };
    throw e;
  }
  const accounts = rows.map((r) => {
    const pro = r.sub_status === 'active' || r.sub_status === 'trialing';
    return { email: r.email || '', created: r.created || 0, lastLogin: r.last_exp ? r.last_exp - RBA_SESSION_DAYS * DAY_MS : 0, lastRuling: r.last_ruling || 0, rulings: r.used || 0, pro, store: pro ? (r.store === 'apple' ? 'App Store' : 'Website') : '', renews: pro ? r.period_end || 0 : 0, internal: RBA_INTERNAL.test(r.email || '') || own.includes(String(r.email || '').toLowerCase()) };
  });
  const real = accounts.filter((a) => !a.internal);
  const list = dayList(env, 30), perDay = Object.fromEntries(list.map((d) => [d, 0]));
  for (const a of real) { const d = dayOf(a.created, env); if (d in perDay) perDay[d]++; }
  return {
    setup: true, at: now,
    totals: {
      accounts: real.length,
      new7: real.filter((a) => now - a.created < 7 * DAY_MS).length,
      new30: real.filter((a) => now - a.created < 30 * DAY_MS).length,
      pro: real.filter((a) => a.pro).length,
      asked: real.filter((a) => a.rulings > 0).length,
      rulings: real.reduce((t, a) => t + a.rulings, 0),
    },
    days: list, daily: list.map((d) => perDay[d]),
    accounts,
  };
}

// ---------- App Store Connect ----------
const ascReady = (env) => !!(env.ASC_KEY_ID && env.ASC_ISSUER_ID && env.ASC_PRIVATE_KEY && env.ASC_VENDOR);
async function ascToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64uStr(JSON.stringify({ alg: 'ES256', kid: env.ASC_KEY_ID, typ: 'JWT' })) + '.' + b64uStr(JSON.stringify({ iss: env.ASC_ISSUER_ID, iat: now, exp: now + 1100, aud: 'appstoreconnect-v1' }));
  const der = Uint8Array.from(atob(String(env.ASC_PRIVATE_KEY).replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return unsigned + '.' + b64u(sig);
}
// Apple's daily reports use Pacific time and show up the next morning.
const pacificDay = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
// Apple's report API now and then answers 5xx/429 for no reason; try again before giving up.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ascFetch(url, tok) {
  let r;
  for (const wait of [0, 1500, 4000]) {
    if (wait) await sleep(wait);
    r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/a-gzip' } });
    if (r.status < 500 && r.status !== 429) return r;
  }
  return r;
}
let ascVersion = '1_1'; // remembered so each day costs one request, not two
async function ascReport(env, tok, day) {
  for (const version of ascVersion === '1_1' ? ['1_1', '1_0'] : ['1_0']) {
    const qs = new URLSearchParams({ 'filter[frequency]': 'DAILY', 'filter[reportType]': 'SALES', 'filter[reportSubType]': 'SUMMARY', 'filter[vendorNumber]': String(env.ASC_VENDOR).trim(), 'filter[reportDate]': day, 'filter[version]': version });
    const r = await ascFetch('https://api.appstoreconnect.apple.com/v1/salesReports?' + qs, tok);
    if (r.status === 404) { const t = await r.text(); if (/version/i.test(t) && version === '1_1') { ascVersion = '1_0'; continue; } return []; }
    if (r.status === 400 && version === '1_1') { ascVersion = '1_0'; continue; }
    if (!r.ok) { const e = new Error('App Store Connect said ' + r.status + ': ' + clip(await r.text(), 200)); e.status = r.status; throw e; }
    const text = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text();
    const lines = text.split('\n').filter(Boolean);
    if (!lines.length) return [];
    const head = lines.shift().split('\t');
    const col = (n) => head.indexOf(n);
    const C = { title: col('Title'), sku: col('SKU'), parent: col('Parent Identifier'), ptype: col('Product Type Identifier'), units: col('Units'), proceeds: col('Developer Proceeds'), country: col('Country Code'), cur: col('Currency of Proceeds'), apple: col('Apple Identifier') };
    return lines.map((l) => l.split('\t')).map((c) => ({ title: c[C.title] || '', sku: c[C.sku] || '', parent: c[C.parent] || '', ptype: c[C.ptype] || '', units: Number(c[C.units]) || 0, proceeds: (Number(c[C.proceeds]) || 0) * (Number(c[C.units]) || 0), country: c[C.country] || '', currency: c[C.cur] || '' , apple: c[C.apple] || '' }));
  }
  return [];
}
// Days older than this are final at Apple, so once saved they aren't fetched again.
const ASC_FRESH_DAYS = 4;
async function ascSync(env, days) {
  const tok = await ascToken(env);
  const done = new Set((await kvGet(env, 'ascDone')) || []);
  let rows = 0, fetched = 0;
  const failed = [];
  let lastErr = '';
  for (let i = 1; i <= days; i++) {
    const day = pacificDay(Date.now() - i * DAY_MS);
    if (i > ASC_FRESH_DAYS && done.has(day)) continue;
    let list;
    try { list = await ascReport(env, tok, day); }
    catch (e) {
      // Auth/setup problems will fail every day the same way, so stop and say so.
      if (e.status === 401 || e.status === 403) throw e;
      failed.push(day); lastErr = e.message;
      continue; // keep whatever was saved for this day before
    }
    fetched++;
    const stmts = [env.DB.prepare('DELETE FROM downloads WHERE day = ?').bind(day)];
    for (const x of list) stmts.push(env.DB.prepare('INSERT INTO downloads (day, title, sku, parent, apple_id, ptype, units, country, proceeds, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(day, x.title, x.sku, x.parent, x.apple, x.ptype, x.units, x.country, x.proceeds, x.currency));
    await env.DB.batch(stmts);
    rows += list.length;
    done.add(day);
  }
  // Keep the "done" list to the last ~400 days.
  const cutoff = pacificDay(Date.now() - 400 * DAY_MS);
  await kvSet(env, 'ascDone', [...done].filter((d) => d >= cutoff));
  if (fetched || !failed.length) await kvSet(env, 'ascSync', { at: Date.now(), days: fetched, rows, failed });
  if (!fetched && failed.length) throw new Error('Apple’s report server is having trouble right now (' + lastErr + '). Try Sync again in a bit.');
  return { ok: true, days: fetched, rows, failed };
}
// Product types: 1* = new download, 3* = redownload, 7* = update, IA*/FI1 = in-app purchase.
const ptKind = (t) => (/^(1|F1)/.test(t) ? 'new' : /^(3|F3)/.test(t) ? 're' : /^(7|F7)/.test(t) ? 'update' : /^(IA|FI)/.test(t) ? 'iap' : 'other');
async function appStore(env, days) {
  if (!ascReady(env)) return { setup: false, missing: ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY', 'ASC_VENDOR'].filter((k) => !env[k]) };
  const list = []; for (let i = days; i >= 1; i--) list.push(pacificDay(Date.now() - i * DAY_MS));
  const rows = (await env.DB.prepare('SELECT * FROM downloads WHERE day >= ?').bind(list[0]).all()).results;
  const skuTitle = {}; for (const r of rows) if (ptKind(r.ptype) !== 'iap') skuTitle[r.sku] = r.title;
  const apps = {}, countries = {};
  for (const r of rows) {
    const k = ptKind(r.ptype), name = k === 'iap' ? (skuTitle[r.parent] || r.parent || 'In-app purchases') : r.title;
    const a = apps[name] = apps[name] || { name, new: 0, re: 0, update: 0, iap: 0, proceeds: {}, daily: Object.fromEntries(list.map((d) => [d, 0])) };
    a[k === 'other' ? 'update' : k] += r.units;
    if (k === 'new' && a.daily[r.day] != null) a.daily[r.day] += r.units;
    if (r.proceeds) a.proceeds[r.currency || 'USD'] = (a.proceeds[r.currency || 'USD'] || 0) + r.proceeds;
    if (k === 'new') countries[r.country] = (countries[r.country] || 0) + r.units;
  }
  const sync = await kvGet(env, 'ascSync');
  return { setup: true, days: list, lastSync: sync, apps: Object.values(apps).map((a) => Object.assign(a, { daily: list.map((d) => a.daily[d]) })).sort((x, y) => y.new - x.new), countries: Object.entries(countries).sort((a, b) => b[1] - a[1]).slice(0, 12) };
}

// ---------- Cloudflare costs ----------
// What Cloudflare costs, split by app. Needs one Secret: CF_API_TOKEN, a read-only Cloudflare API token
// (the "Read all resources" template works). CF_ACCOUNT_ID is optional; it's looked up from the token.
// Usage comes from Cloudflare's analytics, priced at the Workers Paid list rates below, so it's a close
// estimate of the invoice, not the invoice itself.
const CF_API = 'https://api.cloudflare.com/client/v4';
const cfReady = (env) => !!env.CF_API_TOKEN;
// included = free each month on Workers Paid, then `rate` dollars per `per` units. r2 = billed even without Workers Paid.
const CF_PRICES = [
  { key: 'requests', label: 'Worker requests', included: 10e6, per: 1e6, rate: 0.30 },
  { key: 'cpuMs', label: 'Worker CPU time', unit: 'ms', included: 30e6, per: 1e6, rate: 0.02 },
  { key: 'rowsRead', label: 'Database rows read', included: 25e9, per: 1e6, rate: 0.001 },
  { key: 'rowsWritten', label: 'Database rows written', included: 50e6, per: 1e6, rate: 1.0 },
  { key: 'd1GbMo', label: 'Database storage', unit: 'GB', included: 5, per: 1, rate: 0.75 },
  { key: 'r2GbMo', label: 'File storage (R2)', unit: 'GB', included: 10, per: 1, rate: 0.015, r2: true },
  { key: 'r2A', label: 'File uploads and lists (R2 Class A)', included: 1e6, per: 1e6, rate: 4.5, r2: true },
  { key: 'r2B', label: 'File reads (R2 Class B)', included: 10e6, per: 1e6, rate: 0.36, r2: true },
  { key: 'kvReads', label: 'KV reads', included: 10e6, per: 1e6, rate: 0.5 },
  { key: 'kvWrites', label: 'KV writes', included: 1e6, per: 1e6, rate: 5 },
  { key: 'kvDeletes', label: 'KV deletes', included: 1e6, per: 1e6, rate: 5 },
  { key: 'kvLists', label: 'KV lists', included: 1e6, per: 1e6, rate: 5 },
  { key: 'kvGbMo', label: 'KV storage', unit: 'GB', included: 1, per: 1, rate: 0.5 },
];
const R2_CLASS_A = new Set(['ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload', 'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration']);
const R2_FREE = new Set(['DeleteObject', 'DeleteBucket', 'AbortMultipartUpload']);
const cents = (v) => Math.round(v * 1e4) / 1e4;

async function cfGet(env, path) {
  const r = await fetch(CF_API + path, { headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.success === false) { const e = new Error(((d.errors || [])[0] || {}).message || 'Cloudflare said ' + r.status); e.status = r.status; throw e; }
  return d.result;
}
async function cfGql(env, acct, field, filter, body) {
  const query = '{ viewer { accounts(filter: {accountTag: "' + acct + '"}) { ' + field + '(limit: 10000, filter: {' + filter + '}) ' + body + ' } } }';
  const r = await fetch(CF_API + '/graphql', { method: 'POST', headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || (d.errors && d.errors.length)) { const e = new Error(((d.errors || [])[0] || {}).message || 'Cloudflare analytics said ' + r.status); e.status = r.status; throw e; }
  const a = (((d.data || {}).viewer || {}).accounts || [])[0] || {};
  return a[field] || [];
}
async function cfAccount(env) {
  const id = String(env.CF_ACCOUNT_ID || '').trim() || (await kvGet(env, 'cfAccount'));
  if (id && /^[a-f0-9]{32}$/i.test(id)) return id;
  const list = await cfGet(env, '/accounts?per_page=5');
  if (!list || !list.length) throw new Error('The Cloudflare token can’t see an account. Check CF_API_TOKEN.');
  await kvSet(env, 'cfAccount', list[0].id);
  return list[0].id;
}
function costPeriod(which) {
  const now = new Date(), last = which === 'last';
  const y = now.getUTCFullYear(), m = now.getUTCMonth() - (last ? 1 : 0);
  const start = Date.UTC(y, m, 1), next = Date.UTC(y, m + 1, 1), end = last ? next - 1000 : now.getTime();
  const iso = (t) => new Date(t).toISOString().slice(0, 19) + 'Z';
  return {
    which: last ? 'last' : 'this', key: iso(start).slice(0, 7), closed: last,
    label: new Date(start).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    from: iso(start), to: iso(end), fromDay: iso(start).slice(0, 10), toDay: iso(end).slice(0, 10),
    frac: last ? 1 : Math.min(1, Math.max(1 / 31, (end - start) / (next - start))),
  };
}
// Which Worker binds which database, bucket and KV namespace. Changes rarely, so it's kept for a day.
async function cfBindings(env, acct, scripts) {
  const saved = (await kvGet(env, 'cfBindings', DAY_MS)) || {};
  const todo = scripts.filter((s) => !saved[s]);
  if (!todo.length) return saved;
  let got = 0;
  for (let i = 0; i < todo.length; i += 10) {
    await Promise.all(todo.slice(i, i + 10).map(async (s) => {
      try {
        const set = await cfGet(env, '/accounts/' + acct + '/workers/scripts/' + encodeURIComponent(s) + '/settings');
        saved[s] = ((set && set.bindings) || []).map((b) => (b.type === 'd1' ? ['d1', b.id || b.database_id] : b.type === 'r2_bucket' ? ['r2', b.bucket_name] : b.type === 'kv_namespace' ? ['kv', b.namespace_id] : null)).filter((b) => b && b[1]);
        got++;
      } catch {}
    }));
  }
  if (got) await kvSet(env, 'cfBindings', saved);
  return saved;
}
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// The app a database, bucket or namespace belongs to: a Worker that binds it (the one named like it, if several), else a Worker named like it.
function costOwner(type, id, name, scripts, bindings) {
  const binders = scripts.filter((s) => (bindings[s] || []).some((b) => b[0] === type && b[1] === id));
  const rn = normName(name);
  let best = '', bestLen = 0;
  for (const s of binders.length ? binders : scripts) {
    const sn = normName(s), short = Math.min(sn.length, rn.length);
    if (short >= 4 && (rn.startsWith(sn) || sn.startsWith(rn)) && short > bestLen) { best = s; bestLen = short; }
  }
  return best || binders.find((s) => !/^kme-?apps$/.test(s)) || binders[0] || '';
}
// Pure maths: usage per app in, dollars per app out.
function costSplit(usage, plan, frac) {
  const names = Object.keys(usage);
  const totals = {}, metrics = [];
  let usageCost = 0, projected = plan.fee;
  for (const p of CF_PRICES) {
    const total = names.reduce((t, n) => t + (usage[n][p.key] || 0), 0);
    totals[p.key] = total;
    const billed = plan.paid || p.r2;
    const cost = billed ? (Math.max(0, total - p.included) / p.per) * p.rate : 0;
    usageCost += cost;
    if (billed) projected += (Math.max(0, total / frac - p.included) / p.per) * p.rate;
    metrics.push({ key: p.key, label: p.label, unit: p.unit || '', total, included: p.included, cost: cents(cost) });
  }
  // Each app's usage at list price decides its share of the flat plan fee.
  const weight = {}; let weightSum = 0;
  for (const n of names) { weight[n] = CF_PRICES.reduce((t, p) => t + ((usage[n][p.key] || 0) / p.per) * p.rate, 0); weightSum += weight[n]; }
  const apps = names.map((n) => {
    let over = 0;
    for (const m of metrics) if (m.cost && totals[m.key]) over += m.cost * ((usage[n][m.key] || 0) / totals[m.key]);
    const share = weightSum ? weight[n] / weightSum : 1 / names.length;
    return Object.assign({ name: n, fee: cents(plan.fee * share), usage: cents(over), cost: cents(plan.fee * share + over), share }, usage[n]);
  }).sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.name.localeCompare(b.name));
  return { total: cents(plan.fee + usageCost), usageCost: cents(usageCost), projected: cents(projected), metrics, apps };
}
async function cfPlan(env, acct) {
  try {
    const subs = (await cfGet(env, '/accounts/' + acct + '/subscriptions')) || [];
    const items = subs.filter((s) => Number(s.price) > 0 && !/cancel|expire/i.test(String(s.state || ''))).map((s) => {
      const per = /year|annual/i.test(String(s.frequency || '')) ? 12 : /quarter/i.test(String(s.frequency || '')) ? 3 : 1;
      return { name: (s.rate_plan && (s.rate_plan.public_name || s.rate_plan.id)) || 'Subscription', price: Number(s.price) / per };
    });
    return { source: 'billing', items, fee: items.reduce((t, i) => t + i.price, 0), paid: items.some((i) => /worker/i.test(i.name)) };
  } catch {
    const saved = await kvGet(env, 'cfFee');
    const fee = typeof saved === 'number' ? saved : 5;
    return { source: typeof saved === 'number' ? 'saved' : 'assumed', items: [], fee, paid: fee > 0 };
  }
}
async function cost(env, which, fresh) {
  if (!cfReady(env)) return { setup: false };
  const per = costPeriod(which), cacheKey = 'cost:' + per.key;
  if (!fresh) {
    const c = await kvGet(env, cacheKey, per.closed ? 0 : 15 * 60000);
    if (c && (!per.closed || c.final)) return c;
  }
  const acct = await cfAccount(env);
  const notes = [];
  const soft = (what, p) => p.catch((e) => { notes.push(what + ' couldn’t be read (' + clip(e.message, 120) + ').'); return []; });
  const time = 'datetime_geq: "' + per.from + '", datetime_leq: "' + per.to + '"', days = 'date_geq: "' + per.fromDay + '", date_leq: "' + per.toDay + '"';
  let cpuEstimated = false;
  const workersQ = cfGql(env, acct, 'workersInvocationsAdaptive', time, '{ sum { requests errors cpuTimeUs } dimensions { scriptName } }')
    .catch(async (e) => {
      if (e.status === 401 || e.status === 403) throw e;
      cpuEstimated = true; // older schema: no CPU total, so use requests x the typical CPU per request
      return cfGql(env, acct, 'workersInvocationsAdaptive', time, '{ sum { requests errors } quantiles { cpuTimeP50 } dimensions { scriptName } }');
    });
  const [workers, scriptList, dbList, kvList, d1Ops, d1Size, r2Ops, r2Size, kvOps, kvSize, plan] = await Promise.all([
    workersQ, // if this one fails the token is wrong, so let it throw
    soft('The list of Workers', cfGet(env, '/accounts/' + acct + '/workers/scripts')),
    soft('Database names', cfGet(env, '/accounts/' + acct + '/d1/database?per_page=100')),
    soft('KV names', cfGet(env, '/accounts/' + acct + '/storage/kv/namespaces?per_page=100')),
    soft('Database usage', cfGql(env, acct, 'd1AnalyticsAdaptiveGroups', days, '{ sum { rowsRead rowsWritten } dimensions { databaseId } }')),
    soft('Database sizes', cfGql(env, acct, 'd1StorageAdaptiveGroups', days, '{ max { databaseSizeBytes } dimensions { databaseId } }')),
    soft('R2 usage', cfGql(env, acct, 'r2OperationsAdaptiveGroups', time, '{ sum { requests } dimensions { actionType bucketName } }')),
    soft('R2 sizes', cfGql(env, acct, 'r2StorageAdaptiveGroups', time, '{ max { payloadSize metadataSize } dimensions { bucketName } }')),
    soft('KV usage', cfGql(env, acct, 'kvOperationsAdaptiveGroups', days, '{ sum { requests } dimensions { actionType namespaceId } }')),
    soft('KV sizes', cfGql(env, acct, 'kvStorageAdaptiveGroups', days, '{ max { byteCount } dimensions { namespaceId } }')),
    cfPlan(env, acct),
  ]);
  const scripts = [...new Set(scriptList.map((s) => s.id).concat(workers.map((w) => w.dimensions.scriptName)).filter(Boolean))];
  const bindings = await cfBindings(env, acct, scripts).catch(() => ({}));
  const usage = {}, parts = {};
  const blank = () => Object.assign({ errors: 0, d1Bytes: 0, r2Bytes: 0, kvBytes: 0 }, Object.fromEntries(CF_PRICES.map((p) => [p.key, 0])));
  const app = (n) => usage[n] || (usage[n] = blank());
  for (const s of scripts) app(s);
  for (const w of workers) {
    const a = app(w.dimensions.scriptName), req = Number(w.sum.requests) || 0;
    a.requests += req; a.errors += Number(w.sum.errors) || 0;
    a.cpuMs += (cpuEstimated ? req * (Number((w.quantiles || {}).cpuTimeP50) || 0) : Number(w.sum.cpuTimeUs) || 0) / 1000;
  }
  const dbName = Object.fromEntries(dbList.map((d) => [d.uuid, d.name])), kvName = Object.fromEntries(kvList.map((k) => [k.id, k.title]));
  // A database, bucket or namespace goes to its app; one nobody claims gets its own line.
  const place = (type, id, name) => {
    const owner = costOwner(type, id, name, scripts, bindings) || name || id;
    (parts[owner] = parts[owner] || new Set()).add((type === 'd1' ? 'database ' : type === 'r2' ? 'bucket ' : 'KV ') + (name || id));
    return app(owner);
  };
  const GB = 1e9;
  for (const r of d1Ops) { const a = place('d1', r.dimensions.databaseId, dbName[r.dimensions.databaseId]); a.rowsRead += Number(r.sum.rowsRead) || 0; a.rowsWritten += Number(r.sum.rowsWritten) || 0; }
  for (const r of d1Size) { const a = place('d1', r.dimensions.databaseId, dbName[r.dimensions.databaseId]), b = Number(r.max.databaseSizeBytes) || 0; a.d1Bytes += b; a.d1GbMo += (b / GB) * per.frac; }
  for (const r of r2Ops) {
    const t = r.dimensions.actionType, a = place('r2', r.dimensions.bucketName, r.dimensions.bucketName);
    if (R2_FREE.has(t)) continue;
    a[R2_CLASS_A.has(t) ? 'r2A' : 'r2B'] += Number(r.sum.requests) || 0;
  }
  for (const r of r2Size) { const a = place('r2', r.dimensions.bucketName, r.dimensions.bucketName), b = (Number(r.max.payloadSize) || 0) + (Number(r.max.metadataSize) || 0); a.r2Bytes += b; a.r2GbMo += (b / GB) * per.frac; }
  const kvKey = { read: 'kvReads', write: 'kvWrites', delete: 'kvDeletes', list: 'kvLists' };
  for (const r of kvOps) { const k = kvKey[String(r.dimensions.actionType || '').toLowerCase()]; if (k) place('kv', r.dimensions.namespaceId, kvName[r.dimensions.namespaceId])[k] += Number(r.sum.requests) || 0; }
  for (const r of kvSize) { const a = place('kv', r.dimensions.namespaceId, kvName[r.dimensions.namespaceId]), b = Number(r.max.byteCount) || 0; a.kvBytes += b; a.kvGbMo += (b / GB) * per.frac; }
  const split = costSplit(usage, plan, per.frac);
  for (const a of split.apps) { a.parts = [...(parts[a.name] || [])].sort(); a.worker = scripts.includes(a.name); }
  if (cpuEstimated) notes.push('CPU time is estimated from each app’s typical request.');
  const out = Object.assign({ setup: true, at: Date.now(), final: per.closed, period: { which: per.which, key: per.key, label: per.label, closed: per.closed, frac: per.frac }, plan, notes }, split);
  await kvSet(env, cacheKey, out);
  return out;
}
async function costSetFee(env, fee) {
  await kvSet(env, 'cfFee', Math.round(fee * 100) / 100);
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'cost:%'").run();
  return { ok: true };
}
