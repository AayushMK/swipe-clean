// Swipe Clean Companion for Windows — lets the Swipe Clean phone app see and clean up photos on this PC.
//
// Same protocol as the Mac companion (companion-mac/README.md), so the phone app works with both:
//   • HTTPS on the local network with a self-signed certificate; the phone pins its SHA-256 fingerprint.
//   • Announced over Bonjour/mDNS as _swipeclean._tcp (fingerprint in the TXT record).
//   • Pairing with a 6-digit code (single use, changes every 5 minutes) shown on a local page
//     at http://localhost:8788 that opens in the browser.
//   • Photos come from folders (Pictures and OneDrive\Pictures by default, plus any you add).
//   • Deleting sends files to the Recycle Bin (on a Mac, used for testing: the Trash).
// Nothing is uploaded anywhere: photos only travel between this PC and your paired phone.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');
const { Bonjour } = require('bonjour-service');
const selfsigned = require('selfsigned');
const exifr = require('exifr');
const sharp = require('sharp');

const IS_WIN = process.platform === 'win32';
const PORT = Number(process.env.SWIPECLEAN_PORT || 8787);
const UI_PORT = Number(process.env.SWIPECLEAN_UI_PORT || 8788);
const NAME = process.env.SWIPECLEAN_NAME || os.hostname().replace(/\.local$/, '');
const DIR = IS_WIN
  ? path.join(process.env.APPDATA || os.homedir(), 'SwipeCleanCompanion')
  : path.join(os.homedir(), '.swipeclean-companion-windows');
fs.mkdirSync(DIR, { recursive: true });

// ---------- log ----------
function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  fs.appendFile(path.join(DIR, 'companion.log'), line, () => {});
}

// ---------- settings ----------
const CONFIG = path.join(DIR, 'config.json');
function defaultFolders() {
  const home = os.homedir();
  return [path.join(home, 'Pictures'), path.join(home, 'OneDrive', 'Pictures')].filter((p) => fs.existsSync(p));
}
let config = { folders: defaultFolders(), tokens: {} };
try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG, 'utf8')) }; } catch { /* first run */ }
const save = () => fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
if (!fs.existsSync(CONFIG)) save();
// Settings from before tokens were hashed: raw tokens are 72 hex characters, hashes are 64.
if (Object.keys(config.tokens).some((k) => k.length !== 64)) {
  config.tokens = Object.fromEntries(Object.entries(config.tokens).map(([k, v]) =>
    [k.length === 64 ? k : crypto.createHash('sha256').update(k).digest('hex'), v]));
  save();
}

// ---------- pairing ----------
let code = process.env.SWIPECLEAN_TEST_CODE || newCode();
let issued = Date.now();
function newCode() { return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'); }
function currentCode() {
  if (process.env.SWIPECLEAN_TEST_CODE) return process.env.SWIPECLEAN_TEST_CODE;   // testing only: fixed code
  if (Date.now() - issued > 5 * 60_000) { code = newCode(); issued = Date.now(); }
  return code;
}
// Only a hash of each phone's token is saved, so the settings file alone can't be used to connect.
const tokenKey = (t) => crypto.createHash('sha256').update(t).digest('hex');
function pair(c, phone) {
  if (c !== currentCode()) return null;
  const token = crypto.randomBytes(36).toString('hex');
  config.tokens[tokenKey(token)] = phone || 'Phone';
  save();
  code = newCode(); issued = Date.now();   // a code works once
  return token;
}

// ---------- library (folders) ----------
const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.gif', '.webp', '.tif', '.tiff', '.bmp', '.dng', '.avif']);
const VIDEO = new Set(['.mov', '.mp4', '.m4v', '.avi', '.3gp', '.mkv', '.wmv']);
const SKIP = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.trash', '.trashes']);
const CACHE = path.join(DIR, 'metadata-cache.json');
let meta = {};      // path -> { size, mtime, taken, width, height }
try { meta = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { /* none yet */ }
let items = new Map();   // id -> item

const idFor = (p) => 'f:' + crypto.createHash('sha1').update(p).digest('hex');

async function walk(dir, out) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP.has(e.name.toLowerCase())) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.toLowerCase().endsWith('.photoslibrary')) continue;   // Apple Photos' internal files
      await walk(p, out);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase();
      if (IMAGE.has(ext) || VIDEO.has(ext)) out.push(p);
    }
  }
}

async function describe(p) {
  const st = await fsp.stat(p);
  const ext = path.extname(p).toLowerCase();
  const cached = meta[p];
  if (cached && cached.size === st.size && cached.mtime === st.mtimeMs) return { st, m: cached };
  const m = { size: st.size, mtime: st.mtimeMs, taken: (st.birthtimeMs || st.mtimeMs), width: 0, height: 0 };
  if (IMAGE.has(ext)) {
    try {
      const x = await exifr.parse(p, { pick: ['DateTimeOriginal', 'CreateDate', 'ExifImageWidth', 'ExifImageHeight', 'ImageWidth', 'ImageHeight', 'Orientation'] });
      if (x?.DateTimeOriginal instanceof Date) m.taken = x.DateTimeOriginal.getTime();
      else if (x?.CreateDate instanceof Date) m.taken = x.CreateDate.getTime();
      m.width = x?.ExifImageWidth || x?.ImageWidth || 0;
      m.height = x?.ExifImageHeight || x?.ImageHeight || 0;
      if (!m.width) { const md = await sharp(p).metadata(); m.width = md.width || 0; m.height = md.height || 0; }
      const o = x?.Orientation;
      if (o === 6 || o === 8 || o === 5 || o === 7 || /rotate 90|rotate 270/i.test(String(o))) [m.width, m.height] = [m.height, m.width];
    } catch { /* unreadable image: keep file info only */ }
  }
  meta[p] = m;
  return { st, m };
}

async function refresh() {
  const files = [];
  for (const f of config.folders) await walk(f, files);
  const next = new Map();
  for (const p of files) {
    try {
      const { m } = await describe(p);
      const ext = path.extname(p).toLowerCase();
      const id = idFor(p);
      next.set(id, { id, source: 'folder', name: path.basename(p), size: m.size, taken: m.taken, width: m.width, height: m.height,
        kind: VIDEO.has(ext) ? 'video' : 'image', path: p,
        // Files in the iCloud Photos folder are synced: deleting one deletes it from iCloud (and the phone).
        ...(/[\\/]icloud photos[\\/]/i.test(p) ? { synced: 'icloud' } : {}) });
    } catch { /* vanished */ }
  }
  items = next;
  fs.writeFile(CACHE, JSON.stringify(meta), () => {});
  return [...items.values()];
}

// SHA-256 of a file: equal fingerprints mean byte-for-byte identical files. Cached with the file's
// size and modified time, so unchanged files are only read once.
function hashFile(p) {
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', () => resolve(null));
  });
}
async function hashItem(id) {
  const it = items.get(id);
  if (!it) return null;
  const m = meta[it.path];
  if (m?.sha && m.size === it.size) return m.sha;
  const sha = await hashFile(it.path);
  if (sha && m) m.sha = sha;
  return sha;
}

const TYPES = { '.mov': 'video/quicktime', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.3gp': 'video/3gpp', '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska', '.wmv': 'video/x-ms-wmv', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.heic': 'image/heic' };

async function thumbnail(id, size) {
  const it = items.get(id);
  if (!it || it.kind !== 'image') return null;
  try {
    return await sharp(it.path).rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  } catch { return null; }   // e.g. HEIC without a decoder
}

// ---------- deleting: Recycle Bin (Windows) / Trash (Mac, for testing) ----------
function psQuote(s) { return "'" + s.replace(/'/g, "''") + "'"; }
async function toRecycleBin(paths) {
  if (!paths.length) return [];
  if (IS_WIN) {
    const list = paths.map(psQuote).join(',');
    const script = `Add-Type -AssemblyName Microsoft.VisualBasic; foreach ($p in @(${list})) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin'); Write-Output $p } catch {} }`;
    const out = await new Promise((res) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { maxBuffer: 1 << 24 }, (e, so) => res(so || '')));
    const gone = new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    return paths.filter((p) => gone.has(p) || !fs.existsSync(p));
  }
  const trash = path.join(os.homedir(), '.Trash');
  const done = [];
  for (const p of paths) {
    try {
      let dest = path.join(trash, path.basename(p));
      if (fs.existsSync(dest)) dest = path.join(trash, `${path.parse(p).name} ${Date.now()}${path.extname(p)}`);
      await fsp.rename(p, dest);
      done.push(p);
    } catch (e) { log('trash failed', p, e.message); }
  }
  return done;
}

// ---------- HTTPS API for the phone ----------
function send(res, status, type, body) {
  log('reply', status, `(${body.length} bytes)`);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length });
  res.end(body);
}
const json = (res, obj, status = 200) => send(res, status, 'application/json', Buffer.from(JSON.stringify(obj)));
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => { chunks.push(c); if (chunks.reduce((a, b) => a + b.length, 0) > 1 << 20) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { resolve({}); } });
  });
}

async function api(req, res) {
  const url = new URL(req.url, 'https://x');
  log('request', req.method, url.pathname + url.search.slice(0, 60));
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  const authed = Boolean(token) && Boolean(config.tokens[tokenKey(token)]);
  try {
    if (req.method === 'GET' && url.pathname === '/info') return json(res, { name: NAME, platform: IS_WIN ? 'windows' : process.platform, version: 1, paired: authed });
    if (req.method === 'POST' && url.pathname === '/pair') {
      const b = await readBody(req);
      const t = pair(String(b.code || ''), String(b.name || 'Phone'));
      return t ? json(res, { token: t, name: NAME, platform: IS_WIN ? 'windows' : process.platform }) : json(res, { error: 'Wrong or expired code' }, 401);
    }
    if (!authed) return json(res, { error: 'Not paired' }, 401);
    if (req.method === 'GET' && url.pathname === '/items') {
      const list = await refresh();
      return json(res, { items: list.map(({ path: _p, ...it }) => it), photosLibrary: false, folders: config.folders });
    }
    if (req.method === 'GET' && url.pathname === '/thumb') {
      const buf = await thumbnail(url.searchParams.get('id') || '', Math.min(4096, Number(url.searchParams.get('size')) || 360));
      return buf ? send(res, 200, 'image/jpeg', buf) : json(res, { error: 'No preview' }, 404);
    }
    if (req.method === 'POST' && url.pathname === '/hash') {
      const b = await readBody(req);
      const ids = Array.isArray(b.ids) ? b.ids : [];
      const hashes = {}, missing = [];
      for (const id of ids) { const h = await hashItem(id); if (h) hashes[id] = h; else missing.push(id); }
      fs.writeFile(CACHE, JSON.stringify(meta), () => {});
      return json(res, { hashes, missing, cloud: {} });
    }
    if (req.method === 'GET' && url.pathname === '/file') {
      // The original file, streamed (used to play videos on the phone).
      const it = items.get(url.searchParams.get('id') || '');
      if (!it) return json(res, { error: 'Not found' }, 404);
      const st = await fsp.stat(it.path);
      log('file', path.basename(it.path), st.size);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(it.path).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size });
      fs.createReadStream(it.path).pipe(res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/trash') {
      const b = await readBody(req);
      const ids = Array.isArray(b.ids) ? b.ids : [];
      const byPath = new Map(ids.map((id) => [items.get(id)?.path, id]).filter(([p]) => p));
      const done = await toRecycleBin([...byPath.keys()]);
      const deleted = done.map((p) => byPath.get(p));
      deleted.forEach((id) => items.delete(id));
      return json(res, { deleted });
    }
    return json(res, { error: 'Not found' }, 404);
  } catch (e) {
    log('error', e.stack || e.message);
    return json(res, { error: 'Something went wrong' }, 500);
  }
}

// ---------- local page (http://localhost:8788): pairing code, phones, folders ----------
function pickFolder() {
  return new Promise((resolve) => {
    if (IS_WIN) {
      const script = "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Choose a folder with photos for Swipe Clean'; if ($f.ShowDialog() -eq 'OK') { $f.SelectedPath }";
      execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], (e, out) => resolve((out || '').trim() || null));
    } else {
      execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose a folder with photos for Swipe Clean")'], (e, out) => resolve((out || '').trim().replace(/\/$/, '') || null));
    }
  });
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Swipe Clean Companion</title><style>
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#0e0e14;color:#f3f3f7;margin:0;padding:32px;max-width:560px}
h1{font-size:20px;margin:0 0 4px}.muted{color:#9a9ab0}.code{font:600 52px/1.1 ui-monospace,Consolas,monospace;letter-spacing:.08em;margin:12px 0 4px}
.card{background:#181822;border:1px solid #2c2c3c;border-radius:16px;padding:18px 20px;margin:16px 0}
button{font:inherit;font-weight:600;border:1px solid #2c2c3c;background:#222230;color:#f3f3f7;border-radius:999px;padding:8px 14px;cursor:pointer}
button.primary{background:#8b7bff;border-color:#8b7bff;color:#fff}ul{padding-left:18px;margin:6px 0}li{margin:4px 0}
.x{border:0;background:none;color:#ff4d6d;padding:0 6px}</style></head><body>
<h1>Swipe Clean Companion</h1><div class="muted" id="name"></div>
<div class="card"><div class="muted">Pairing code</div><div class="code" id="code">— — —</div>
<div class="muted">On your phone: Swipe Clean → Your computer → tap this PC → type the code. Phone and PC must be on the same Wi-Fi. The code changes every 5 minutes.</div>
<p><button id="new">New code</button></p></div>
<div class="card"><b>Folders with photos</b><ul id="folders"></ul><button class="primary" id="add">Add a folder…</button></div>
<div class="card"><b>Paired phones</b><ul id="phones"></ul><button id="unpair">Unpair all phones</button></div>
<script>
const $ = (id) => document.getElementById(id);
async function load() {
  const s = await (await fetch('/ui/state')).json();
  $('name').textContent = s.name;
  $('code').textContent = s.code.slice(0, 3) + ' ' + s.code.slice(3);
  $('folders').innerHTML = s.folders.length ? '' : '<li class="muted">None yet</li>';
  s.folders.forEach((f) => { const li = document.createElement('li'); li.textContent = f + ' ';
    const x = document.createElement('button'); x.className = 'x'; x.textContent = 'remove'; x.onclick = () => post('/ui/remove-folder', { folder: f }); li.append(x); $('folders').append(li); });
  $('phones').innerHTML = s.phones.length ? s.phones.map((p) => '<li></li>').join('') : '<li class="muted">No phones paired yet</li>';
  [...$('phones').children].forEach((li, i) => { if (s.phones[i]) li.textContent = s.phones[i]; });
}
async function post(u, b) { await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }); load(); }
$('new').onclick = () => post('/ui/new-code'); $('add').onclick = () => post('/ui/add-folder'); $('unpair').onclick = () => post('/ui/unpair');
load(); setInterval(load, 5000);
</script></body></html>`;

async function ui(req, res) {
  // Only this computer may open the page (it shows the pairing code).
  const ip = req.socket.remoteAddress || '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) { res.writeHead(403); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const ok = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (url.pathname === '/ui/state') return ok({ name: NAME, code: currentCode(), folders: config.folders, phones: [...new Set(Object.values(config.tokens))] });
  if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
  const b = await readBody(req);
  if (url.pathname === '/ui/new-code') { code = newCode(); issued = Date.now(); return ok({}); }
  if (url.pathname === '/ui/add-folder') {
    const f = await pickFolder();
    if (f && !config.folders.includes(f)) { config.folders.push(f); save(); }
    return ok({ folder: f });
  }
  if (url.pathname === '/ui/remove-folder') { config.folders = config.folders.filter((x) => x !== b.folder); save(); return ok({}); }
  if (url.pathname === '/ui/unpair') { config.tokens = {}; save(); return ok({}); }
  res.writeHead(404); res.end();
}

// ---------- start ----------
async function identity() {
  const keyFile = path.join(DIR, 'key.pem'), certFile = path.join(DIR, 'cert.pem');
  if (!fs.existsSync(certFile)) {
    const notAfterDate = new Date(); notAfterDate.setFullYear(notAfterDate.getFullYear() + 10);
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'Swipe Clean Companion' }], { keySize: 2048, algorithm: 'sha256', notAfterDate });
    fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
    fs.writeFileSync(certFile, pems.cert);
  }
  const cert = fs.readFileSync(certFile, 'utf8');
  const fp = new crypto.X509Certificate(cert).fingerprint256.replace(/:/g, '').toLowerCase();
  return { key: fs.readFileSync(keyFile, 'utf8'), cert, fp };
}

(async () => {
  const id = await identity();
  https.createServer({ key: id.key, cert: id.cert }, api).listen(PORT, '0.0.0.0', () => log('listening', PORT));
  http.createServer(ui).listen(UI_PORT, '127.0.0.1');
  const bonjour = new Bonjour();
  // The phone looks the computer up by this name, so it has to be a .local mDNS name
  // (os.hostname() alone, e.g. DESKTOP-1A2B3C, doesn't resolve).
  const host = os.hostname().replace(/\.local$/i, '').replace(/[^A-Za-z0-9-]/g, '-') + '.local';
  bonjour.publish({ name: NAME, host, type: 'swipeclean', protocol: 'tcp', port: PORT, txt: { fp: id.fp, v: '1' } });
  const page = `http://localhost:${UI_PORT}`;
  console.log(`Swipe Clean Companion is running.\nPairing page: ${page}\nFolders: ${config.folders.join(', ') || 'none'}\nKeep this window open while you use the phone app.`);
  if (!process.env.SWIPECLEAN_NO_BROWSER) {
    if (IS_WIN) exec(`start "" "${page}"`); else execFile('open', [page]);
  }
  const stop = () => { bonjour.unpublishAll(() => process.exit(0)); setTimeout(() => process.exit(0), 1500); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
})();
