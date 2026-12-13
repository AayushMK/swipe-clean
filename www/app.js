import * as db from './db.js';

/* ---------- Platform ----------
 * Website (PWA): you pick photos; the app works on copies kept in the browser.
 * Native app (Capacitor, iOS/Android): the app reads your real photo library
 * and deletes from it via the PhotoLibrary plugin.
 */
const Cap = window.Capacitor;
const NATIVE = !!Cap?.isNativePlatform?.();
const registerPlugin = window.capacitorExports?.registerPlugin || Cap?.registerPlugin;
const Lib = NATIVE ? registerPlugin('PhotoLibrary') : null;
const Notify = NATIVE ? registerPlugin('LocalNotifications') : null;
const IOS = NATIVE && Cap.getPlatform?.() === 'ios';
// A short vibration: 'light' (keep), 'medium' (delete), 'select' (a selection tick).
// iPhone's browser engine has no navigator.vibrate, so the app asks the Taptic Engine directly.
const VIBRATE_MS = { light: 8, medium: 18, select: 10 };
function haptic(style = 'light') {
  if (IOS) Lib.haptic({ style });
  else if (navigator.vibrate) navigator.vibrate(VIBRATE_MS[style] ?? 8);
}
const SITE_URL = 'https://aayushmk.github.io/swipe-clean/';
const REMINDER_ID = 1001;

/* ---------- Settings & daily stats (localStorage) ---------- */

const DEFAULTS = { dailyGoal: 100, retentionDays: 10, reminderTime: '20:00', reminderOn: false, sortOrder: 'newest',
  reminderMode: 'daily', busyThreshold: 30 };
const DAY = 24 * 60 * 60 * 1000;

const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('settings') || '{}') };
// A completely full phone makes saving throw; the app must keep working anyway.
{
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    try { set.call(this, k, v); } catch (e) { console.warn('Could not save', k, e); }
  };
}
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));

const stats = JSON.parse(localStorage.getItem('stats') || '{}'); // { 'YYYY-MM-DD': reviewedCount }
const saveStats = () => localStorage.setItem('stats', JSON.stringify(stats));

function dayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const todayCount = () => stats[dayKey()] || 0;
function bumpToday(delta) {
  const k = dayKey();
  stats[k] = Math.max(0, (stats[k] || 0) + delta);
  saveStats();
}
function streak() {
  let n = 0;
  const d = new Date();
  if ((stats[dayKey(d)] || 0) < settings.dailyGoal) d.setDate(d.getDate() - 1); // today not done yet doesn't break it
  while ((stats[dayKey(d)] || 0) >= settings.dailyGoal) { n++; d.setDate(d.getDate() - 1); }
  return n;
}

/* ---------- State ---------- */

let photos = [];                // all photo records
let tab = 'pending';
let access = 'granted';         // native: granted | limited | denied | prompt
const thumbUrls = new Map();    // id -> displayable URL

const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const byStatus = (s) => photos.filter((p) => p.status === s);
const plural = (n, w) => `${Number(n).toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const isVideo = (p) => p.kind === 'video';
const itemWord = (n, list) => {
  const v = list?.length ? list.every(isVideo) : false;
  return plural(n, v ? 'video' : (list && list.some(isVideo) ? 'item' : 'photo'));
};
function fmtDuration(sec) {
  if (!sec && sec !== 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s2 = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s2).padStart(2, '0')}` : `${m}:${String(s2).padStart(2, '0')}`;
}
function fmtBytes(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b < 10 && i ? b.toFixed(1) : Math.round(b)} ${u[i]}`;
}
const freed = () => Number(localStorage.getItem('freedBytes') || 0);
const freedDaily = () => JSON.parse(localStorage.getItem('freedDaily') || '{}');
const freedToday = () => freedDaily()[dayKey()] || 0;
function addFreed(n) {
  if (!n) return;
  localStorage.setItem('freedBytes', String(freed() + n));
  const d = freedDaily();
  d[dayKey()] = (d[dayKey()] || 0) + n;
  localStorage.setItem('freedDaily', JSON.stringify(d));
}

function forget(ids) {
  ids.forEach((id) => {
    const u = thumbUrls.get(id);
    if (u?.startsWith('blob:')) URL.revokeObjectURL(u);
    thumbUrls.delete(id);
  });
}

// Order of "To review" (the grid and the swipe view).
const SORTS = {
  newest: 'Newest first',
  oldest: 'Oldest first',
  random: 'Random',
  largest: 'Largest first',
  screenshots: 'Screenshots first',
  videos: 'Videos first',
  onthisday: 'On this day',
};
if (!SORTS[settings.sortOrder]) settings.sortOrder = DEFAULTS.sortOrder;

// Random order stays the same while the app is open (so the grid and the
// swipe view agree) and changes on every launch or when you tap Shuffle.
const randKeys = new Map();
const randKey = (p) => {
  if (!randKeys.has(p.id)) randKeys.set(p.id, Math.random());
  return randKeys.get(p.id);
};

// Days between a photo's month/day and today's, ignoring the year.
function daysFromToday(t) {
  if (!t) return 999;
  const d = new Date(t), now = new Date();
  const a = Date.UTC(2001, d.getMonth(), d.getDate()), b = Date.UTC(2001, now.getMonth(), now.getDate());
  const diff = Math.abs(a - b) / DAY;
  return Math.min(diff, 365 - diff);
}

function sortPending(list) {
  const newest = (a, b) => b.taken - a.taken;
  const by = {
    newest,
    oldest: (a, b) => a.taken - b.taken,
    random: (a, b) => randKey(a) - randKey(b),
    largest: (a, b) => (b.size ?? -1) - (a.size ?? -1) || newest(a, b),
    screenshots: (a, b) => (!!b.screenshot - !!a.screenshot) || newest(a, b),
    videos: (a, b) => (isVideo(b) - isVideo(a)) || newest(a, b),
    onthisday: (a, b) => daysFromToday(a.taken) - daysFromToday(b.taken) || newest(a, b),
  }[settings.sortOrder] || newest;
  return list.sort(by);
}

// Show all, only photos or only videos. Lasts while the app is open, for this phone's tabs and a
// computer's photos alike; the swipe deck follows it.
let kindFilter = 'all';
const kindOk = (p) => kindFilter === 'all' || (kindFilter === 'videos') === isVideo(p);
const KIND_WORD = { photos: 'photos', videos: 'videos' };

function sortList(list, status) {
  if (status === 'trash') return list.sort((a, b) => b.trashedAt - a.trashedAt);
  if (status === 'kept') return list.sort((a, b) => b.reviewedAt - a.reviewedAt);
  return sortPending(list);
}

function daysLeft(p) {
  return Math.max(0, Math.ceil((p.trashedAt + settings.retentionDays * DAY - Date.now()) / DAY));
}

/* ---------- Images (thumbnails + full size) ---------- */

async function nativeImage(id, size) {
  const { path, data } = await Lib.getImage({ id, size });
  return data || Cap.convertFileSrc(path);   // data: when the phone is too full for a file
}

// Synchronous when we already have it (web thumbs are stored blobs).
function thumbUrlNow(p) {
  if (thumbUrls.has(p.id)) return thumbUrls.get(p.id);
  if (!NATIVE && p.thumb) {
    const u = URL.createObjectURL(p.thumb);
    thumbUrls.set(p.id, u);
    return u;
  }
  return null;
}

async function loadThumb(p) {
  if (p.remote) return remoteImage(p, 360);
  const now = thumbUrlNow(p);
  if (now || !NATIVE) return now;
  try {
    const u = await nativeImage(p.id, 360);
    thumbUrls.set(p.id, u);
    return u;
  } catch { return null; }
}

async function loadFull(p) {
  if (p.remote) return isVideo(p) ? remoteVideo(p) : remoteImage(p, 2048);
  if (NATIVE) {
    if (isVideo(p)) {
      try {
        const { path } = await Lib.getVideo({ id: p.id });
        return Cap.convertFileSrc(path);
      } catch (e) {
        if (e?.code === 'NO_SPACE') { toast('Phone is full, so this video can’t play. You can still keep or delete it.'); showFullBanner(); }
        return null;
      }
    }
    try { return await nativeImage(p.id, 2048); } catch { return loadThumb(p); }
  }
  const blob = await db.getBlob(p.id);
  return blob ? URL.createObjectURL(blob) : thumbUrlNow(p);
}

/* ---------- Removing photos for good ---------- */

// Returns true if the photos are gone. On the native app, iOS/Android show
// their own "Allow Swipe Clean to delete N photos?" confirmation.
async function removeForever(ids) {
  if (!ids.length) return true;
  if (NATIVE) {
    let res;
    try { res = await Lib.deletePhotos({ ids }); } catch (e) { res = { deleted: false }; }
    if (!res.deleted) return false;
    addFreed(res.bytes);
    setTimeout(refreshStorage, 500);
  } else {
    const gone = new Set(ids);
    addFreed(photos.filter((p) => gone.has(p.id)).reduce((a, p) => a + (p.size || 0), 0));
  }
  await db.deletePhotos(ids);
  forget(ids);
  const gone = new Set(ids);
  photos = photos.filter((p) => !gone.has(p.id));
  return true;
}

const expiredIds = () => {
  const cutoff = Date.now() - settings.retentionDays * DAY;
  return photos.filter((p) => p.status === 'trash' && p.trashedAt <= cutoff).map((p) => p.id);
};

let autoPurgeTried = false;
async function purgeExpired({ force = false } = {}) {
  const ids = expiredIds();
  if (!ids.length) return 0;
  // Native deletes need the system confirmation: ask once per app launch automatically,
  // after that only when the user taps the banner.
  if (NATIVE && autoPurgeTried && !force) return 0;
  autoPurgeTried = true;
  const ok = await removeForever(ids);
  return ok ? ids.length : 0;
}

/* ---------- Native library sync ---------- */

// iOS reads file sizes during the storage scan (too slow to do while listing photos).
// File sizes for Largest first (iPhone measures them in the background). Remembered between launches
// so the order is right straight away; refreshed every launch.
let sizeCache = (() => { try { return JSON.parse(localStorage.getItem('sizeCache') || '{}'); } catch { return {}; } })();

async function syncNativeLibrary() {
  let lib = [];
  try { ({ photos: lib } = await Lib.getPhotos()); } catch (e) { console.error(e); }
  const stored = new Map((await db.getAllMeta()).map((r) => [r.id, r]));
  const inLib = new Set();
  photos = lib.map((a) => {
    inLib.add(a.id);
    const s = stored.get(a.id);
    return {
      id: a.id, name: a.name || '', taken: a.taken || 0, width: a.width, height: a.height,
      kind: a.type === 'video' ? 'video' : 'image', duration: a.duration, size: a.size ?? sizeCache[a.id],
      screenshot: !!a.screenshot,
      status: s?.status || 'pending', reviewedAt: s?.reviewedAt || 0, trashedAt: s?.trashedAt || 0,
    };
  });
  // Forget review records for photos that were deleted outside the app.
  const stale = [...stored.keys()].filter((id) => !inLib.has(id));
  if (stale.length) await db.deletePhotos(stale);
}

/* ---------- Web import ---------- */

// Poster frame + duration for a picked video file (website mode).
function videoInfo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    const done = (r) => { URL.revokeObjectURL(url); r(); };
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); };
    v.onseeked = () => {
      const MAX = 360, w = v.videoWidth, h = v.videoHeight;
      const scale = Math.min(1, MAX / Math.min(w, h));
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale); c.height = Math.round(h * scale);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob((thumb) => done(() => resolve({ thumb, duration: v.duration })), 'image/jpeg', 0.78);
    };
    v.onerror = () => done(() => reject(new Error('video')));
    v.src = url;
  });
}

async function makeThumb(file) {
  const MAX = 360;
  let src;
  try {
    src = await createImageBitmap(file);
  } catch {
    // Fallback (older Safari): decode via <img>
    src = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(url), 0); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }
  const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight;
  const scale = Math.min(1, MAX / Math.min(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext('2d').drawImage(src, 0, 0, canvas.width, canvas.height);
  if (src.close) src.close();
  return new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.78));
}

async function importFiles(fileList) {
  const files = [...fileList].filter((f) => /^(image|video)\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp|gif|mov|mp4|m4v)$/i.test(f.name));
  if (!files.length) return;
  $('importing').classList.remove('hidden');
  let added = 0, skipped = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      $('importText').textContent = `Adding… ${i + 1} / ${files.length}`;
      const sig = `${f.name}|${f.size}|${f.lastModified}`;
      if (await db.hasSig(sig)) { skipped++; continue; }
      const video = f.type.startsWith('video/') || /\.(mov|mp4|m4v)$/i.test(f.name);
      let thumb = null, duration;
      try {
        if (video) ({ thumb, duration } = await videoInfo(f));
        else thumb = await makeThumb(f);
      } catch { /* unsupported format: still importable */ }
      const meta = {
        id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        sig, name: f.name, size: f.size, type: f.type, kind: video ? 'video' : 'image', duration,
        screenshot: /screen ?shot|screenshot|screen ?record/i.test(f.name),
        taken: f.lastModified || Date.now(), addedAt: Date.now(),
        status: 'pending', reviewedAt: 0, trashedAt: 0, thumb,
      };
      await db.addPhoto(meta, f);
      photos.push(meta);
      added++;
    }
  } catch (err) {
    console.error(err);
    toast('Storage is full or unavailable — try fewer photos at once.');
  } finally {
    $('importing').classList.add('hidden');
  }
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  setTab('pending');
  if (added || skipped) toast(`Added ${plural(added, 'item')}${skipped ? ` · ${skipped} already here` : ''}`);
}

/* ---------- Rendering ---------- */

function renderCounts() {
  $('cPending').textContent = byStatus('pending').length;
  $('cKept').textContent = byStatus('kept').length;
  $('cTrash').textContent = byStatus('trash').length;

  const done = todayCount(), goal = settings.dailyGoal;
  const pct = Math.min(100, Math.round((done / goal) * 100));
  $('todayCount').textContent = done;
  $('goalCount').textContent = goal;
  $('goalPct').textContent = `${pct}%`;
  $('goalRing').style.setProperty('--p', pct);
  const pending = byStatus('pending').length;
  const s = streak();
  $('goalSub').textContent =
    done >= goal ? `Goal done for today 🎉${s > 1 ? ` · ${s}-day streak` : ''}`
    : pending === 0 ? (NATIVE ? 'Nothing left to review' : 'Add photos to start cleaning')
    : `${Math.min(goal - done, pending)} to go${s ? ` · 🔥 ${s}-day streak` : ''}`;
  $('startBtn').disabled = pending === 0;

  // Native: expired photos still waiting for the system delete confirmation
  const exp = NATIVE ? expiredIds().length : 0;
  $('expiredBar').classList.toggle('hidden', !exp);
  $('expiredText').textContent = `${plural(exp, 'photo')} passed ${settings.retentionDays} days in Deleted`;
}

// Grid renders in pages so huge libraries stay fast.
const PAGE = 240;
let gridList = [], gridShown = 0, gridIndex = new Map();
let gridBase = [];   // the list before the Photos / Videos filter
const thumbObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      thumbObserver.unobserve(e.target);
      const id = e.target.dataset.id;
      const p = remoteItems.get(id) || gridList[gridIndex.get(id)] || photos.find((x) => x.id === id);
      if (p) loadThumb(p).then((u) => { if (u) e.target.querySelector('img').src = u; });
    }
  }, { rootMargin: '600px' })
  : null;
const moreObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) appendCells(); }, { rootMargin: '800px' })
  : null;

function makeCell(p) {
  const cell = document.createElement('button');
  cell.className = 'cell';
  cell.dataset.id = p.id;
  const img = document.createElement('img');
  img.alt = ''; img.decoding = 'async'; img.draggable = false;
  const now = thumbUrlNow(p);
  if (now) img.src = now;
  else if (!NATIVE) {
    const d = document.createElement('div');
    d.className = 'noimg'; d.textContent = p.name;
    cell.append(d);
  } else if (thumbObserver) thumbObserver.observe(cell);
  else loadThumb(p).then((u) => { if (u) img.src = u; });
  if (now || NATIVE) cell.prepend(img);
  const bySize = sortable() && settings.sortOrder === 'largest' && p.size;
  if (isVideo(p) || bySize) {
    const v = document.createElement('span');
    v.className = 'vbadge';
    v.textContent = [isVideo(p) ? `▶ ${fmtDuration(p.duration)}` : '', bySize ? fmtBytes(p.size) : ''].filter(Boolean).join('  ');
    cell.append(v);
  }
  const check = document.createElement('span');
  check.className = 'check';
  cell.append(check);
  if (sel.ids.has(p.id)) cell.classList.add('sel');
  if (view?.kind === 'dups' && view.groups.some((g) => g[0] === p.id)) cell.classList.add('dup-first');
  if (view?.kind === 'remote' && p.remote) {
    const d = pcReview(p.remote.comp)[p.remote.itemId];
    if (d) {
      const b = document.createElement('span');
      b.className = 'src ' + (d === 'trash' ? 'marked' : 'kept');
      b.textContent = d === 'trash' ? 'To delete' : 'Kept';
      cell.append(b);
    }
  }
  if (view?.kind === 'pcdups') {
    const b = document.createElement('span');
    b.className = 'src' + (p.remote ? '' : ' phone');
    b.textContent = p.remote ? 'Computer' : 'Phone';
    cell.append(b);
  }
  if (tab === 'trash') {
    const left = daysLeft(p);
    const b = document.createElement('span');
    b.className = 'badge' + (left <= 1 ? ' soon' : '');
    b.textContent = left === 0 ? 'today' : `${left}d left`;
    cell.append(b);
  }
  return cell;
}

function appendCells() {
  if (gridShown >= gridList.length) return;
  const frag = document.createDocumentFragment();
  const next = gridList.slice(gridShown, gridShown + PAGE);
  next.forEach((p) => frag.append(makeCell(p)));
  gridShown += next.length;
  $('grid').append(frag);
}

function renderGrid() {
  if (gp) pinchFinish();   // a redraw mid-pinch: drop the floating photos first
  if (view) {
    const byId = new Map(photos.map((p) => [p.id, p]));
    remoteItems.forEach((p, id) => byId.set(id, p));
    gridBase = view.ids.map((id) => byId.get(id)).filter((p) => p && p.status !== 'trash');
    // A computer's photos sort and filter like this phone's; other lists keep their own order.
    gridList = view.kind === 'remote' ? sortPending(gridBase.filter(kindOk)) : gridBase;
  } else {
    gridBase = byStatus(tab);
    gridList = sortList(gridBase.filter(kindOk), tab);
  }
  gridIndex = new Map(gridList.map((p, i) => [p.id, i]));
  for (const id of sel.ids) if (!gridIndex.has(id)) sel.ids.delete(id);
  gridShown = 0;
  $('grid').textContent = '';
  appendCells();
  if (moreObserver) { moreObserver.disconnect(); moreObserver.observe($('gridEnd')); }

  const empty = $('empty');
  const filteredOut = !gridList.length && gridBase.length > 0 && kindFilter !== 'all';
  // Inside a view (person, copies, a computer) the subtitle already explains an empty list.
  empty.classList.toggle('hidden', gridList.length > 0 || (!!view && !filteredOut));
  if (filteredOut) {
    empty.innerHTML = `<div class="big">${kindFilter === 'videos' ? '🎬' : '🖼️'}</div><h3>No ${KIND_WORD[kindFilter]} here</h3><p>${plural(gridBase.length, isVideo(gridBase[0]) ? 'video' : 'photo')} ${gridBase.length === 1 ? 'is' : 'are'} hidden by the filter.</p><button class="primary small" id="emptyAction">Show all</button>`;
    $('emptyAction').onclick = () => setKindFilter('all');
  } else if (!gridList.length) {
    const days = settings.retentionDays;
    if (NATIVE && access === 'denied') {
      empty.innerHTML = `<div class="big">🔒</div><h3>Photo access is off</h3><p>Allow Swipe Clean to see your photos so you can review and clean them up.</p><button class="primary small" id="emptyAction">Open Settings</button>`;
      $('emptyAction').onclick = () => Lib.openSettings();
    } else if (tab === 'pending') {
      empty.innerHTML = photos.length
        ? `<div class="big">✨</div><h3>All caught up</h3><p>${NATIVE ? 'Every photo in your library has been reviewed. New photos show up here automatically.' : "Nothing left to review. Add more photos whenever you're ready."}</p>`
        : NATIVE
          ? `<div class="big">📷</div><h3>No photos found</h3><p>${access === 'limited' ? 'You gave access to selected photos only. Allow full access to see your whole library.' : 'Your photo library is empty.'}</p>${access === 'limited' ? '<button class="primary small" id="emptyAction">Open Settings</button>' : ''}`
          : `<div class="big">📷</div><h3>Let's clean up your photos</h3><p>Pick a batch from your library. Then swipe right to keep, left to delete.</p><button class="primary small" id="emptyAction">Choose photos</button>`;
      $('emptyAction')?.addEventListener('click', () => (NATIVE ? Lib.openSettings() : $('fileInput').click()));
    } else if (tab === 'kept') {
      empty.innerHTML = `<div class="big">💚</div><h3>No kept photos yet</h3><p>Photos you swipe right on show up here.</p>`;
    } else {
      empty.innerHTML = `<div class="big">🗑️</div><h3>Deleted is empty</h3><p>Photos you swipe left on wait here for ${plural(days, 'day')} so you can restore them.</p>`;
    }
  }

  $('gridTools').classList.toggle('hidden', !gridList.length);
  if (!gridList.length && sel.on) setSelecting(false);
  renderKindBar();
  $('sortBar').classList.toggle('hidden', !sortable() || gridList.length < 2 || sel.on);
  renderSizeStatus();
  renderSelection();
  $('sortSelect').value = settings.sortOrder;
  $('shuffleBtn').classList.toggle('hidden', settings.sortOrder !== 'random');
  $('trashBar').classList.toggle('hidden', !!view || tab !== 'trash' || !gridList.length);
  $('photosTrashHint').classList.toggle('hidden', !!view || !NATIVE || tab !== 'trash');
  renderViewBar();
  $('trashInfo').textContent = NATIVE
    ? `Deleted from your phone after ${plural(settings.retentionDays, 'day')}`
    : `Removed for good after ${plural(settings.retentionDays, 'day')}`;
}

// The Order menu: this phone's To review, and a computer's photos.
const sortable = () => (view ? view.kind === 'remote' : tab === 'pending');
const filterable = () => !view || view.kind === 'remote';

function renderKindBar() {
  const bar = $('kindBar');
  const videos = gridBase.filter(isVideo).length, photosN = gridBase.length - videos;
  // Only worth showing when the list has both kinds (or a filter is on, so you can turn it off).
  const show = filterable() && !sel.on && ((videos && photosN) || kindFilter !== 'all');
  bar.classList.toggle('hidden', !show);
  if (!show) return;
  const n = { all: gridBase.length, photos: photosN, videos };
  bar.querySelectorAll('button').forEach((b) => {
    const k = b.dataset.kind, on = k === kindFilter;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on);
    b.querySelector('b').textContent = n[k].toLocaleString();
  });
}

// After changing the filter or order, the list starts over: make sure its controls are on screen
// without jumping past them.
function keepControlsInView() {
  const el = [$('kindBar'), $('gridTools')].find((e) => !e.classList.contains('hidden'));
  if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function setKindFilter(k) {
  if (k === kindFilter) return;
  kindFilter = k;
  renderGrid();
  keepControlsInView();
}

function render() { renderCounts(); renderStorage(); renderGrid(); }

/* ---------- Storage dashboard ---------- */

let storage = JSON.parse(localStorage.getItem('storageInfo') || 'null');
let storageLoading = false;

async function refreshStorage() {
  if (!NATIVE || storageLoading || !(access === 'granted' || access === 'limited')) return;
  storageLoading = true;
  sizeProgress = null;
  renderStorage();
  let sub = null;
  try {
    sub = await Lib.addListener?.('storageProgress', (e) => { sizeProgress = e; renderSizeStatus(); renderStorage(); });
    storage = await Lib.getStorageInfo();
    if (storage.sizes) {
      sizeCache = storage.sizes;
      delete storage.sizes;
      try { localStorage.setItem('sizeCache', JSON.stringify(sizeCache)); } catch { /* too big to keep: measured again next time */ }
      photos.forEach((p) => { if (sizeCache[p.id] != null) p.size = sizeCache[p.id]; });
      if (tab === 'pending' && settings.sortOrder === 'largest') renderGrid();
    }
    localStorage.setItem('storageInfo', JSON.stringify(storage));
  } catch (e) { console.error(e); }
  sub?.remove?.();
  storageLoading = false;
  sizeProgress = null;
  renderStorage();
  renderSizeStatus();
}

// While sizes are being measured, Largest first says so (and how far along it is).
let sizeProgress = null;
function renderSizeStatus() {
  const el = $('sizeStatus');
  const show = storageLoading && settings.sortOrder === 'largest' && !view && tab === 'pending' && !sel.on;
  el.classList.toggle('hidden', !show);
  if (!show) return;
  const { done = 0, total = 0 } = sizeProgress || {};
  const known = photos.some((p) => p.size != null);
  el.querySelector('.txt').textContent = total
    ? `Measuring file sizes… ${done.toLocaleString()} of ${total.toLocaleString()}. ${known ? 'The order updates when it’s done.' : 'Largest first appears when it’s done.'}`
    : 'Measuring file sizes…';
  el.querySelector('i').style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
}

function renderStorage() {
  const zero = (b) => fmtBytes(b) || '0 MB';
  $('cleanedToday').textContent = zero(freedToday());
  $('cleanedAll').textContent = zero(freed());

  // Website: only what was added to the app. Native: the phone's whole library.
  let s = storage;
  if (!NATIVE) {
    s = { photoBytes: 0, videoBytes: 0, photoCount: 0, videoCount: 0, totalBytes: 0, freeBytes: 0 };
    for (const p of photos) {
      if (isVideo(p)) { s.videoBytes += p.size || 0; s.videoCount++; } else { s.photoBytes += p.size || 0; s.photoCount++; }
    }
  }
  $('storageLabel').textContent = NATIVE ? 'Photos & videos on this phone' : 'Photos & videos in Swipe Clean';
  if (!s) {
    $('storageValue').textContent = storageLoading ? `Calculating…${sizeProgress?.total ? ` ${Math.round((sizeProgress.done / sizeProgress.total) * 100)}%` : ''}` : '—';
    $('storageBar').classList.add('hidden');
    $('storageLegend').textContent = '';
    $('storageSub').textContent = '';
    return;
  }
  const media = s.photoBytes + s.videoBytes;
  const pct = sizeProgress?.total ? ` ${Math.round((sizeProgress.done / sizeProgress.total) * 100)}%` : '';
  $('storageValue').textContent = zero(media) + (storageLoading ? ` · updating${pct}` : '');
  $('storageLegend').innerHTML =
    `<span><i class="dot photos"></i>Photos ${zero(s.photoBytes)} · ${s.photoCount.toLocaleString()}</span>` +
    `<span><i class="dot videos"></i>Videos ${zero(s.videoBytes)} · ${s.videoCount.toLocaleString()}</span>`;

  const bar = $('storageBar');
  if (s.totalBytes) {
    const used = Math.max(0, s.totalBytes - s.freeBytes);
    const pct = (b) => `${Math.max(0, Math.min(100, (b / s.totalBytes) * 100))}%`;
    const other = Math.max(0, used - media);
    bar.querySelector('.photos').style.width = pct(Math.min(s.photoBytes, used));
    bar.querySelector('.videos').style.width = pct(Math.min(s.videoBytes, Math.max(0, used - s.photoBytes)));
    bar.querySelector('.other').style.width = pct(other);
    bar.classList.remove('hidden');
    $('storageSub').textContent =
      `${Math.round((media / s.totalBytes) * 100)}% of your ${zero(s.totalBytes)} phone · ${zero(s.freeBytes)} free` +
      (media > used ? ' · sizes include iCloud originals' : '');
  } else {
    bar.classList.add('hidden');
    $('storageSub').textContent = '';
  }
}

/* ---------- Swipe left/right on the main screen to change tabs ---------- */

const TAB_ORDER = ['pending', 'kept', 'trash'];
function switchTabBy(step) {
  const i = TAB_ORDER.indexOf(tab) + step;
  if (i < 0 || i >= TAB_ORDER.length) return;
  setTab(TAB_ORDER[i]);
  const g = $('gridWrap');
  g.classList.remove('slide-from-left', 'slide-from-right');
  void g.offsetWidth;                       // restart the animation
  g.classList.add(step > 0 ? 'slide-from-right' : 'slide-from-left');
}
function setupTabSwipe() {
  const area = $('app');
  let x0 = 0, y0 = 0, t0 = 0, tracking = false;
  const begin = (x, y, target) => {
    if (!$('swiper').classList.contains('hidden') || target.closest('input, .tabs') || sel.on) return;
    tracking = true; x0 = x; y0 = y; t0 = performance.now();
  };
  const finish = (x, y) => {
    if (!tracking) return;
    tracking = false;
    if (sel.on) return;   // a drag that started selecting photos isn't a tab swipe
    const dx = x - x0, dy = y - y0;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy) && performance.now() - t0 < 700) {
      switchTabBy(dx < 0 ? 1 : -1);        // swipe left → next tab, right → previous
    }
  };
  area.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) begin(e.touches[0].clientX, e.touches[0].clientY, e.target);
    else tracking = false;   // two fingers: that's selecting, not a tab swipe
  }, { passive: true });
  area.addEventListener('touchend', (e) => finish(e.changedTouches[0].clientX, e.changedTouches[0].clientY), { passive: true });
  area.addEventListener('touchcancel', () => { tracking = false; }, { passive: true });
  // mouse (desktop)
  area.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') begin(e.clientX, e.clientY, e.target); });
  area.addEventListener('pointerup', (e) => { if (e.pointerType === 'mouse') finish(e.clientX, e.clientY); });
}

function setTab(t) {
  if (sel.on) setSelecting(false);
  if (view) { view = null; document.body.classList.remove('viewing'); }
  tab = t;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  render();
  window.scrollTo({ top: 0 });
}

/* ---------- Selecting several photos ----------
   Select → tap photos, or drag across them like the iPhone Photos app: start sideways and
   keep going (rows included); near the top/bottom edge the grid scrolls by itself.
   Shortcuts: drag with two fingers, or long-press a photo. */

const sel = { on: false, ids: new Set(), drag: null, suppressClick: false };

function setSelecting(on) {
  sel.on = on;
  sel.drag = null;
  if (!on) sel.ids.clear();
  document.body.classList.toggle('selecting', on);
  $('sortBar').classList.toggle('hidden', !sortable() || gridList.length < 2 || on);
  renderKindBar();
  renderSelection();
}

function toggleSelected(id) {
  if (sel.ids.has(id)) sel.ids.delete(id); else sel.ids.add(id);
  renderSelection();
}

function selectedPhotos() { return gridList.filter((p) => sel.ids.has(p.id)); }

function renderSelection() {
  document.querySelectorAll('#grid .cell').forEach((c) => c.classList.toggle('sel', sel.ids.has(c.dataset.id)));
  $('selectBtn').textContent = sel.on ? 'Cancel' : 'Select';
  $('selCount').classList.add('hidden');
  $('selectAllBtn').classList.add('hidden');
  const list = selectedPhotos(), n = list.length;
  $('selBarCount').textContent = n ? `${itemWord(n, list)} selected` : 'Tap photos or drag across them';
  $('selBarAll').textContent = n && n === gridList.length ? 'Deselect all' : 'Select all';
  const bar = $('selBar'), acts = $('selActions');
  bar.classList.toggle('hidden', !sel.on);
  if (!sel.on) return;
  const key = view ? ({ remote: 'remote', pcdups: 'pcdups' }[view.kind] || 'view') : tab;
  const actions = {
    pending: [['Share', '', 'share'], ['Delete', 'trash', 'trash'], ['Keep', 'keep', 'kept']],
    kept: [['Share', '', 'share'], ['Back to review', '', 'pending'], ['Delete', 'trash', 'trash']],
    trash: [['Restore', '', 'kept'], [NATIVE ? 'Delete from phone' : 'Delete permanently', 'trash', 'forever']],
    view: [['Share', 'keep', 'share'], ['Delete', 'trash', 'trash']],
    remote: [[`Move to ${binName(view?.comp)}`, 'trash', 'pctrash']],
    pcdups: [['Delete selected copies', 'trash', 'pcdelete']],
  }[key];
  const barKey = key === 'remote' ? `remote:${binName(view?.comp)}` : key;
  if (bar.dataset.tab !== barKey) {
    bar.dataset.tab = barKey;
    acts.textContent = '';
    actions.forEach(([label, cls, to]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls; b.textContent = label;
      b.onclick = () => applyToSelected(to);
      acts.append(b);
    });
  }
  acts.querySelectorAll('button').forEach((b) => { b.disabled = !n; });
}

// Change many photos at once (one save for all of them).
async function setStatusMany(list, status) {
  const now = Date.now();
  list.forEach((p) => {
    p.status = status;
    p.reviewedAt = status === 'pending' ? 0 : now;
    p.trashedAt = status === 'trash' ? now : 0;
  });
  if (NATIVE) {
    if (status === 'pending') await db.deletePhotos(list.map((p) => p.id));
    else await db.putManyMeta(list.map((p) => ({ id: p.id, status, reviewedAt: p.reviewedAt, trashedAt: p.trashedAt })));
  } else {
    await db.putManyMeta(list);
  }
  if (!db.storageOk()) showFullBanner();
}

async function applyToSelected(to) {
  const list = selectedPhotos();
  if (!list.length) return;
  const from = tab, n = list.length, what = itemWord(n, list);
  if (to === 'share') { openShare(list); return; }
  if (to === 'pctrash' || to === 'pcdelete') { await deleteMixed(list); return; }
  if (to === 'forever') {
    if (!NATIVE && !confirm(`Remove ${what} for good? This can't be undone.`)) return;
    const ok = await removeForever(list.map((p) => p.id));
    setSelecting(false); render();
    if (ok) deletedToast(`Deleted ${what}`); else toast('Not deleted');
    return;
  }
  const before = new Map(list.map((p) => [p.id, p.status]));
  const reviewed = to === 'pending' ? 0 : list.filter((p) => p.status === 'pending').length;
  await setStatusMany(list, to);
  bumpToday(reviewed);   // reviewing counts toward today's goal
  setSelecting(false); render();
  const done = { trash: `Moved ${what} to Deleted`, kept: from === 'trash' && !view ? `Restored ${what}` : `Kept ${what}`, pending: `Moved ${what} back to To review` }[to];
  toast(done, {
    label: 'Undo',
    fn: async () => {
      for (const st of new Set(before.values())) await setStatusMany(list.filter((p) => before.get(p.id) === st), st);
      bumpToday(-reviewed);
      render();
    },
  });
}

// Drag-select: everything between where the drag started and the finger gets the
// opposite of the starting photo's state; photos the drag leaves go back to how they were.
function rangeBegin(i) {
  if (i == null) return;
  sel.drag = { anchor: i, base: new Set(sel.ids), target: !sel.ids.has(gridList[i].id), x: 0, y: 0, raf: 0 };
  rangeTo(i);
}
function rangeTo(i) {
  const d = sel.drag;
  if (!d || i == null) return;
  const a = Math.min(d.anchor, i), b = Math.max(d.anchor, i);
  sel.ids = new Set(d.base);
  for (let k = a; k <= b; k++) { const id = gridList[k].id; if (d.target) sel.ids.add(id); else sel.ids.delete(id); }
  renderSelection();
}
function cellIndexAt(x, y) {
  const c = document.elementFromPoint(x, y)?.closest?.('#grid .cell');
  return c ? gridIndex.get(c.dataset.id) : null;
}
function rangeMove(x, y) {
  const d = sel.drag;
  if (!d) return;
  d.x = x; d.y = y;
  rangeTo(cellIndexAt(x, y));
  if (!d.raf) d.raf = requestAnimationFrame(autoScroll);
}
// Near the top or bottom edge, scroll while selecting (faster the closer you get).
function autoScroll() {
  const d = sel.drag;
  if (!d) return;
  d.raf = 0;
  const edge = 110, top = d.y - edge, bottom = window.innerHeight - edge - d.y;
  const v = top < 0 ? Math.max(-24, top / 4) : bottom < 0 ? Math.min(24, -bottom / 4) : 0;
  if (v) {
    window.scrollBy(0, v);
    rangeTo(cellIndexAt(d.x, d.y));
    d.raf = requestAnimationFrame(autoScroll);
  }
}
function rangeEnd() {
  if (sel.drag?.raf) cancelAnimationFrame(sel.drag.raf);
  sel.drag = null;
}

// Photos per row: pinch the grid to change it (2–8), remembered between visits.
function gridCols() {
  const v = parseInt($('grid').style.getPropertyValue('--cols'), 10);
  return v || Math.max(3, Math.round($('grid').clientWidth / 110));
}
function setGridCols(n) {
  n = Math.max(2, Math.min(8, n));
  if (n === parseInt($('grid').style.getPropertyValue('--cols'), 10)) return;
  $('grid').style.setProperty('--cols', n);
  $('grid').classList.add('fixed-cols');
  $('grid').classList.toggle('dense', n >= 5);
  $('grid').classList.toggle('tiny', n >= 7);
}

/* Pinch the grid like Photos. While the fingers are down only the photos on screen move: they
   are lifted out of the grid and placed by hand every frame, so nothing is laid out again and
   the zoom follows the fingers smoothly both ways. The rows always fill the screen from side to
   side (a column can be cut off at the edge, like Photos); when the size passes a step, photos
   flow to their place in the new number of columns. Letting go settles into the nearest step
   (a quick flick carries on to the next one) with the photo under the fingers staying put. */
const GRID_GAP = 3;
const PINCH_SPAN = 170;   // photos around the one under the fingers that can come into view
let gp = null;
const pinchMid = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
const pinchSpread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
const cellWidth = (W, c) => (W - GRID_GAP * (c - 1)) / c;
const colsFor = (W, w) => (W + GRID_GAP) / (w + GRID_GAP);   // how many columns of size w fill W

function pinchBegin(two, touches) {
  if (gp) pinchFinish();
  const grid = $('grid');
  if (!gridList.length) return;
  const W = grid.clientWidth, cols = gridCols(), w0 = cellWidth(W, cols);
  const r = grid.getBoundingClientRect();
  const m = pinchMid(touches);
  // The photo under the fingers (or the nearest one) and where in it the fingers are.
  let fi = two.idx;
  const p0 = w0 + GRID_GAP;
  if (fi == null) {
    const col = Math.max(0, Math.min(cols - 1, Math.floor((m.x - r.left) / p0)));
    const row = Math.max(0, Math.floor((m.y - r.top) / p0));
    fi = Math.min(gridList.length - 1, row * cols + col);
  }
  const fx = Math.max(0, Math.min(1, (m.x - r.left - (fi % cols) * p0) / w0));
  const fy = Math.max(0, Math.min(1, (m.y - r.top - Math.floor(fi / cols) * p0) / w0));
  const lo = Math.max(0, fi - PINCH_SPAN), hi = Math.min(gridList.length - 1, fi + PINCH_SPAN);
  while (gridShown <= hi && gridShown < gridList.length) appendCells();

  grid.style.height = `${grid.offsetHeight}px`;   // the page keeps its length while the photos float
  grid.classList.add('pinching');
  const live = [];
  for (const el of grid.querySelectorAll('.cell')) {
    const i = gridIndex.get(el.dataset.id);
    if (i == null || i < lo || i > hi) continue;
    el.classList.add('live');
    el.style.width = el.style.height = `${w0}px`;
    // Photos never seen yet get their picture now, so zooming out shows no empty squares.
    if (thumbObserver && !el.querySelector('img')?.src) {
      thumbObserver.unobserve(el);
      const p = gridList[i];
      loadThumb(p).then((u) => { const img = el.querySelector('img'); if (u && img) img.src = u; });
    }
    live.push({ el, i, x: (i % cols) * p0, y: Math.floor(i / cols) * p0, ox: 0, oy: 0 });
  }
  gp = {
    grid, W, B: w0, top: r.top + window.scrollY, left: r.left, scroll: window.scrollY,
    fi, fx, fy, live, n: cols, w: w0, s: 1, d0: pinchSpread(touches), m,
    spread: pinchSpread(touches), t: performance.now(), v: 0, settle: null,
  };
  pinchFrame();
  touchSeenAt = performance.now(); touchCount = 2;
  requestAnimationFrame(pinchLoop);
}

function pinchMove(touches) {
  if (!gp || gp.settle) return;
  gp.m = pinchMid(touches);
  gp.spread = pinchSpread(touches);
}

// Where every floating photo goes for a cell size w laid out in n columns, keeping the
// photo under the fingers at the point m (as far as the edges allow).
function pinchLayout(n, w, m) {
  const p = w + GRID_GAP, W = gp.W, rowW = n * p - GRID_GAP;
  const fl = { x: (gp.fi % n) * p + gp.fx * w, y: Math.floor(gp.fi / n) * p + gp.fy * w };
  let offX = (m.x - gp.left) - fl.x;
  offX = rowW >= W ? Math.max(W - rowW, Math.min(0, offX)) : (W - rowW) / 2;
  const gridTopOnScreen = gp.top - window.scrollY;
  const offY = Math.min(0, (m.y - gridTopOnScreen) - fl.y);   // never pull the first row down
  return (i) => ({ x: offX + (i % n) * p, y: offY + Math.floor(i / n) * p });
}

function pinchFrame() {
  const now = performance.now(), dt = Math.min(50, now - gp.t);
  gp.t = now;
  const W = gp.W, wMin = cellWidth(W, 8), wMax = cellWidth(W, 2);
  let w = gp.B * gp.spread / gp.d0;
  // Past the smallest or biggest size the photos resist instead of stopping dead.
  if (w > wMax) w = wMax + (w - wMax) * 0.3;
  if (w < wMin) w = Math.max(wMin * 0.7, wMin - (wMin - w) * 0.3);
  if (dt > 0) gp.v = gp.v * 0.6 + ((w - gp.w) / dt) * 0.4;   // px per ms, smoothed
  gp.w = w;
  const n = Math.max(2, Math.min(8, Math.ceil(colsFor(W, w) - 0.001)));
  const place = pinchLayout(n, w, gp.m);
  if (n !== gp.n) {
    // Columns changed: each photo starts from where it is on screen and flows to its new place.
    for (const c of gp.live) { const t = place(c.i); c.ox = c.x + c.ox - t.x; c.oy = c.y + c.oy - t.y; }
    gp.n = n;
  }
  const k = Math.exp(-dt / 70);
  const s = w / gp.B;
  for (const c of gp.live) {
    const t = place(c.i);
    c.ox *= k; c.oy *= k;
    if (Math.abs(c.ox) < 0.3) c.ox = 0;
    if (Math.abs(c.oy) < 0.3) c.oy = 0;
    c.x = t.x; c.y = t.y;
    c.el.style.transform = `translate3d(${t.x + c.ox}px,${t.y + c.oy}px,0) scale(${s})`;
  }
  gp.s = s;
}

// One loop drives the pinch: it draws each frame, and also finishes the pinch on its own when
// iOS never says the fingers lifted (its own gestures can swallow the touchend).
let touchSeenAt = 0, touchCount = 0;
['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((t) => window.addEventListener(t, (e) => {
  touchSeenAt = performance.now(); touchCount = e.touches.length;
}, { passive: true, capture: true }));
function pinchLoop() {
  if (!gp || gp.settle) return;
  const idle = performance.now() - touchSeenAt;
  if ((touchCount < 2 && idle > 80) || idle > 600) { pinchEnd(); return; }
  pinchFrame();
  requestAnimationFrame(pinchLoop);
}

// Fingers up: glide into the nearest number of columns, then hand the photos back to the grid.
function pinchEnd() {
  if (!gp) return;
  if (gp.settle) { pinchFinish(); return; }   // touched again while settling: jump to the end
  const W = gp.W;
  const projected = gp.w + gp.v * 140;   // a quick pinch carries on a little, like Photos
  const n = Math.max(2, Math.min(8, Math.round(colsFor(W, projected))));
  const cw = cellWidth(W, n), p = cw + GRID_GAP;
  // Scroll that keeps the photo under the fingers where it was, within what the page allows.
  const shown = Math.max(gridShown, gp.fi + 1);
  const gridH = Math.ceil(shown / n) * p - GRID_GAP;
  const docH = document.documentElement.scrollHeight - gp.grid.offsetHeight + gridH;
  const fy = Math.floor(gp.fi / n) * p + gp.fy * cw;
  const scrollTo = Math.max(0, Math.min(docH - window.innerHeight, gp.top + fy - gp.m.y));
  const shift = scrollTo - window.scrollY;
  const from = gp.live.map((c) => ({ x: c.x + c.ox, y: c.y + c.oy }));
  const s0 = gp.s, s1 = cw / gp.B, t0 = performance.now(), D = 260;
  gp.settle = { n, scrollTo };
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const step = () => {
    if (!gp) return;
    const t = Math.min(1, (performance.now() - t0) / D), e = ease(t), s = s0 + (s1 - s0) * e;
    gp.live.forEach((c, j) => {
      const x = from[j].x + ((c.i % n) * p - from[j].x) * e;
      const y = from[j].y + ((Math.floor(c.i / n) * p - shift) - from[j].y) * e;
      c.el.style.transform = `translate3d(${x}px,${y}px,0) scale(${s})`;
    });
    if (t < 1) requestAnimationFrame(step); else pinchFinish();
  };
  requestAnimationFrame(step);
  sel.suppressClick = true;
}

// Put the photos back into the grid in its new number of columns, in the same frame as the
// scroll, so nothing moves on screen.
function pinchFinish() {
  if (!gp) return;
  const { grid, live, settle } = gp;
  gp = null;
  if (settle) setGridCols(settle.n);
  for (const c of live) {
    c.el.classList.remove('live');
    c.el.style.transform = c.el.style.width = c.el.style.height = '';
  }
  grid.classList.remove('pinching');
  grid.style.height = '';
  if (settle) window.scrollTo(0, settle.scrollTo);
  localStorage.setItem('gridCols', String(gridCols()));
}

function setupSelection() {
  const savedCols = parseInt(localStorage.getItem('gridCols'), 10);
  if (savedCols) setGridCols(savedCols);
  const grid = $('grid');
  $('selectBtn').onclick = () => setSelecting(!sel.on);
  $('selectAllBtn').onclick = $('selBarAll').onclick = () => {
    const all = sel.ids.size === gridList.length;
    sel.ids = all ? new Set() : new Set(gridList.map((p) => p.id));
    renderSelection();
  };

  let mode = null, x0 = 0, y0 = 0, startIdx = null, pressTimer = 0, two = null;
  const mid = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
  const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
  const startRangeHere = (i) => { sel.suppressClick = true; rangeBegin(i); };

  grid.addEventListener('touchstart', (e) => {
    clearTimeout(pressTimer);
    if (gp && mode !== 'pinch') pinchEnd();
    if (e.touches.length === 1) sel.suppressClick = false;   // a fresh gesture
    if (e.touches.length === 2) {
      // Two fingers: spreading/pinching resizes the grid; sliding together selects (iPhone shortcut).
      e.preventDefault();
      clearTimeout(pressTimer);
      if (mode === 'range') rangeEnd();
      const m = mid(e.touches);
      two = { m, d: spread(e.touches), cols: gridCols(), idx: cellIndexAt(m.x, m.y) };
      mode = 'two';
      return;
    }
    if (e.touches.length > 2) return;
    const t = e.touches[0];
    x0 = t.clientX; y0 = t.clientY;
    startIdx = cellIndexAt(x0, y0);
    if (startIdx == null) { mode = null; return; }
    if (sel.on) { mode = 'decide'; return; }
    // Long-press a photo: start selecting with it (and keep dragging to add more).
    mode = 'press';
    pressTimer = setTimeout(() => {
      if (mode !== 'press') return;
      setSelecting(true);
      mode = 'range';
      startRangeHere(startIdx);
      haptic('select');
    }, 450);
  }, { passive: false });

  window.addEventListener('touchmove', (e) => {
    if (!mode) return;
    if (mode === 'two' && e.touches.length >= 2) {
      e.preventDefault();
      const m = mid(e.touches), ratio = spread(e.touches) / two.d;
      if (Math.abs(ratio - 1) > 0.05) { mode = 'pinch'; pinchBegin(two, e.touches); }
      else if (Math.hypot(m.x - two.m.x, m.y - two.m.y) > 16) {
        if (!sel.on) setSelecting(true);
        mode = 'range';
        startRangeHere(two.idx);
        rangeMove(m.x, m.y);
      }
      return;
    }
    if (mode === 'done') return;
    if (mode === 'pinch' && e.touches.length >= 2) {
      e.preventDefault();
      pinchMove(e.touches);
      return;
    }
    if (mode === 'range') {
      e.preventDefault();
      const p = e.touches.length >= 2 ? mid(e.touches) : { x: e.touches[0].clientX, y: e.touches[0].clientY };
      rangeMove(p.x, p.y);
      return;
    }
    const t = e.touches[0], dx = t.clientX - x0, dy = t.clientY - y0;
    if (Math.hypot(dx, dy) < 8) return;
    if (mode === 'press') { clearTimeout(pressTimer); mode = null; return; }   // it was a scroll
    if (mode === 'decide') {
      if (Math.abs(dx) > Math.abs(dy)) {   // sideways: select; up/down: let it scroll
        e.preventDefault();
        mode = 'range';
        startRangeHere(startIdx);
        rangeMove(t.clientX, t.clientY);
      } else mode = null;
    }
  }, { passive: false });

  const end = (e) => {
    clearTimeout(pressTimer);
    if (gp && e.touches.length < 2) {   // a pinch is over as soon as it is not two fingers any more
      pinchEnd();
      mode = e.touches.length ? 'done' : null;
      return;
    }
    if ((mode === 'range' || mode === 'pinch' || mode === 'two' || mode === 'done') && e.touches.length) return;   // a finger is still down
    if (mode === 'range') rangeEnd();
    mode = null;
  };
  // On window, not the grid: the grid redraws its photos while pinching, and iOS then sends
  // the finger-up to a photo that is no longer in the page, so the grid would never hear it
  // and stay shrunk.
  window.addEventListener('touchend', end, { passive: true });
  window.addEventListener('touchcancel', end, { passive: true });
  // If a pinch was somehow left half-done, any new touch anywhere puts the grid back.
  window.addEventListener('touchstart', (e) => { if (gp && mode !== 'pinch') { pinchEnd(); mode = null; } }, { passive: true, capture: true });

  // Mouse: while selecting, press and drag across photos.
  let mouse = null;
  grid.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || !sel.on) return;
    sel.suppressClick = false;
    mouse = { x: e.clientX, y: e.clientY, i: cellIndexAt(e.clientX, e.clientY), dragging: false };
  });
  window.addEventListener('pointermove', (e) => {
    if (!mouse || e.pointerType !== 'mouse') return;
    if (!mouse.dragging && Math.hypot(e.clientX - mouse.x, e.clientY - mouse.y) > 6 && mouse.i != null) {
      mouse.dragging = true;
      startRangeHere(mouse.i);
    }
    if (mouse.dragging) rangeMove(e.clientX, e.clientY);
  });
  window.addEventListener('pointerup', () => { if (mouse?.dragging) rangeEnd(); mouse = null; });
}


/* ---------- Results view: one person, or photos similar to one ---------- */

let view = null;   // { kind: 'person' | 'similar', title, face, ids, queryId }

function openView(v) {
  if (sel.on) setSelecting(false);
  view = v;
  document.body.classList.add('viewing');
  render();
  window.scrollTo({ top: 0 });
}

function closeView() {
  if (sel.on) setSelecting(false);
  view = null;
  document.body.classList.remove('viewing');
  render();
}

function renderViewActions() {
  const box = $('viewActions');
  box.textContent = '';
  box.classList.toggle('hidden', view?.kind !== 'remote' || !gridList.length);
  if (view?.kind !== 'remote' || !gridList.length) return;
  const comp = view.comp, marked = pcMarked(comp);
  const btn = (label, cls, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = label; b.onclick = fn; box.append(b); };
  btn('Swipe through them', 'primary small', () => openSwiper(null, comp));
  if (marked.length) btn(`Move ${marked.length} to ${binName(comp)}`, 'danger-btn small', () => applyPcMarked(comp));
}

function renderViewBar() {
  $('viewBar').classList.toggle('hidden', !view);
  if (!view) { renderViewActions(); return; }
  $('viewTitle').textContent = view.title;
  const n = gridList.length;
  const scanning = indexState?.running ? ' · still scanning, more may appear' : '';
  if (view.kind === 'pcdups') {
    const extra = view.groups.reduce((a, g) => a + g.length - 1, 0);
    $('viewSub').textContent = view.groups.length
      ? `${plural(view.groups.length, 'photo')} with copies · ${extra} ${extra === 1 ? 'copy' : 'copies'} selected — check, then Delete`
      : 'No copies found between this phone and the computer 🎉';
  } else if (view.kind === 'remote') {
    const review = pcReview(view.comp);
    const left = gridList.filter((p) => !review[p.remote.itemId]).length;
    $('viewSub').textContent = n ? `${itemWord(n, gridList)} on this computer · ${left.toLocaleString()} not reviewed yet` : 'No photos found. Add a folder in the companion (on a Mac, the Photos library too).';
  } else if (view.kind === 'dups') {
    const extra = view.groups.reduce((a, g) => a + g.length - 1, 0);
    $('viewSub').textContent = view.groups.length
      ? `${plural(view.groups.length, 'group')} · ${extra} extra ${extra === 1 ? 'copy' : 'copies'} selected — check, then Delete${scanning}`
      : (indexState?.running ? 'Still scanning your photos — duplicates will appear here' : 'No duplicates found 🎉');
  } else {
    $('viewSub').textContent = (n ? `${itemWord(n, gridList)}` : 'No matches yet') + (n ? ' · Select to share or delete' : '') + scanning;
  }
  renderViewActions();
  $('viewFace').classList.toggle('hidden', !view.face);
  if (view.face) $('viewFace').src = view.face;
}

/* ---------- Sharing (originals, never kept by the app) ---------- */

let shareList = [];
function openShare(list) {
  if (!list.length) return;
  shareList = list;
  $('shareTitle').textContent = `Share ${itemWord(list.length, list)}`;
  $('shareZip').classList.toggle('hidden', !NATIVE);
  $('jpegRow').classList.toggle('hidden', !IOS || list.every(isVideo));
  $('shareJpeg').checked = localStorage.getItem('shareJpeg') === '1';
  $('shareSheet').classList.remove('hidden');
}

function busy(text) {
  $('importText').textContent = text;
  $('importing').classList.toggle('hidden', !text);
}

async function doShare(zip) {
  $('shareSheet').classList.add('hidden');
  const list = shareList;
  localStorage.setItem('shareJpeg', $('shareJpeg').checked ? '1' : '0');
  if (NATIVE) {
    busy(list.length > 1 ? `Getting ${itemWord(list.length, list)} ready…` : 'Getting it ready…');
    try {
      await Lib.shareItems({ ids: list.map((p) => p.id), zip, jpeg: IOS && $('shareJpeg').checked });
    } catch (e) {
      toast(`Couldn't share: ${e?.message || 'something went wrong'}`);
    } finally {
      busy('');
    }
    return;
  }
  // Website: the browser's share sheet with the original files.
  const files = (await Promise.all(list.map(async (p) => {
    const b = await db.getBlob(p.id);
    return b ? new File([b], p.name || 'photo.jpg', { type: b.type || p.type || 'image/jpeg' }) : null;
  }))).filter(Boolean);
  if (files.length && navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); } catch { /* cancelled */ }
  } else {
    toast('This browser can’t share photos — use the Swipe Clean app');
  }
}

/* ---------- Similar photos & people (index built on the phone) ---------- */

// How far apart two fingerprints may be and still count as "similar".
const SIMILAR_CUT = IOS ? 0.55 : 0.45;
let indexState = null;
let people = [];

async function startIndex() {
  if (!NATIVE || indexState?.running) return;
  indexState = { ...(indexState || {}), running: true };
  renderPeople();
  try { indexState = await Lib.indexLibrary(); } catch (e) { console.error(e); }
  indexState = { ...(indexState || {}), running: false };
  await refreshPeople();
  if (view?.kind === 'similar') showSimilar({ id: view.queryId }, { refresh: true });
  if (view?.kind === 'dups') showDuplicates({ refresh: true });
}

async function showSimilar(p, { refresh = false } = {}) {
  if (!NATIVE) return;
  if (!refresh) {
    closeViewer();
    if (!$('swiper').classList.contains('hidden')) closeSwiper();
    busy('Looking for similar photos…');
  }
  try {
    const st = await Lib.indexStatus();
    indexState = { ...st, running: st.running || indexState?.running };
    if (!st.running && st.indexed < st.total) startIndex();   // keep improving in the background
    const { matches } = await Lib.findSimilar({ id: p.id, limit: 150 });
    const ids = [p.id, ...matches.filter((m) => m.d <= SIMILAR_CUT).map((m) => m.id)];
    const v = { kind: 'similar', title: 'Similar photos', queryId: p.id, ids, face: null };
    if (refresh) { if (view?.kind === 'similar' && view.queryId === p.id) { view = v; render(); } }
    else openView(v);
  } catch (e) {
    toast('Couldn’t look for similar photos');
  } finally {
    if (!refresh) busy('');
  }
}

// Duplicates: how close two fingerprints must be to count as the same picture.
const DUP_CUT = IOS ? 0.27 : 0.2;

async function showDuplicates({ refresh = false } = {}) {
  if (!NATIVE) return;
  if (!refresh) busy('Looking for duplicates…');
  try {
    const st = await Lib.indexStatus();
    indexState = { ...st, running: st.running || indexState?.running };
    if (!st.running && st.indexed < st.total) startIndex();   // first time: index in the background
    const { groups } = await Lib.findDuplicates({ maxDistance: DUP_CUT });
    const byId = new Map(photos.map((p) => [p.id, p]));
    const live = groups.map((g) => g.ids.filter((id) => byId.get(id) && byId.get(id).status !== 'trash')).filter((g) => g.length > 1);
    const v = { kind: 'dups', title: 'Duplicates', ids: live.flat(), groups: live, face: null };
    if (refresh) { if (view?.kind !== 'dups') return; view = v; }
    else openView(v);
    // Pre-select every copy except the best one in each group; the user reviews, then deletes.
    if (live.length) {
      if (!sel.on) setSelecting(true);
      sel.ids = new Set(live.flatMap((g) => g.slice(1)));
    }
    render();
  } catch (e) {
    console.error(e);
    toast('Couldn’t look for duplicates');
  } finally {
    if (!refresh) busy('');
  }
}

async function refreshPeople() {
  if (!NATIVE || !(access === 'granted' || access === 'limited')) return renderPeople();
  try {
    const st = await Lib.indexStatus();
    indexState = { ...st, running: st.running || indexState?.running };
    if (st.indexed > 0) people = (await Lib.getPeople({ strictness: parseFloat($('matchSelect').value) })).people || [];
  } catch (e) { console.error(e); }
  renderPeople();
}

function renderPeople() {
  const sec = $('people');
  sec.classList.toggle('hidden', !NATIVE || !photos.length);
  if (!NATIVE) return;
  const body = $('peopleBody');
  const st = indexState || {};
  $('matchPill').classList.toggle('hidden', !people.length);
  if (st.running) {
    const pct = st.total ? Math.round((st.indexed / st.total) * 100) : 0;
    body.innerHTML = `<div class="people-card"><span>Looking for faces on your phone… <b id="scanText">${(st.indexed || 0).toLocaleString()} of ${(st.total || 0).toLocaleString()}</b></span>
      <div class="scan-bar"><i id="scanFill" style="width:${pct}%"></i></div>
      <span>You can keep using the app. Nothing leaves your phone.</span></div>`;
    return;
  }
  if (!st.indexed) {
    body.innerHTML = `<div class="people-card"><b>Find your friends in your photos</b>
      <span>Swipe Clean groups faces so you can share every photo of someone before you clean up. It runs on your phone; nothing is uploaded.</span>
      <button class="primary small" id="scanBtn">Scan photos</button></div>`;
    $('scanBtn').onclick = startIndex;
    return;
  }
  if (!people.length) {
    body.innerHTML = `<div class="people-card"><span>No groups of faces found yet${st.indexed < st.total ? '' : '. Try “Loose match”'}.</span>
      ${st.indexed < st.total ? '<button class="primary small" id="scanBtn">Scan the rest</button>' : ''}</div>`;
    $('scanBtn')?.addEventListener('click', startIndex);
    return;
  }
  body.textContent = '';
  people.forEach((person, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'face-chip';
    const face = Cap.convertFileSrc(person.thumb);
    b.innerHTML = `<img alt="" src="${face}" /><span>${person.count}</span>`;
    b.setAttribute('aria-label', `Person ${i + 1}, ${person.count} photos`);
    b.onclick = () => {
      const byId = new Map(photos.map((p) => [p.id, p]));
      const ids = person.ids.filter((id) => byId.has(id)).sort((a, c) => byId.get(c).taken - byId.get(a).taken);
      openView({ kind: 'person', title: `Person ${i + 1}`, face, ids });
    };
    body.append(b);
  });
}

function setupFindAndShare() {
  $('viewClose').onclick = closeView;
  $('dupBtn').onclick = () => showDuplicates();
  $('viewerSimilar').onclick = () => { if (pv.p) showSimilar(pv.p); };
  $('viewerSimilar').classList.toggle('hidden', !NATIVE);
  $('shareMedia').onclick = () => doShare(false);
  $('shareZip').onclick = () => doShare(true);
  $('shareClose').onclick = () => $('shareSheet').classList.add('hidden');
  $('shareSheet').addEventListener('click', (e) => { if (e.target.id === 'shareSheet') $('shareSheet').classList.add('hidden'); });
  $('matchSelect').onchange = refreshPeople;
  if (NATIVE) {
    Lib.addListener('indexProgress', ({ done, total }) => {
      indexState = { ...(indexState || {}), indexed: done, total, running: done < total };
      const fill = $('scanFill'), text = $('scanText');
      if (fill && text) {
        fill.style.width = `${Math.round((done / Math.max(1, total)) * 100)}%`;
        text.textContent = `${done.toLocaleString()} of ${total.toLocaleString()}`;
      } else if (NATIVE) renderPeople();
    });
  }
}


/* ---------- Computers (Swipe Clean Companion on a Mac or Windows PC) ----------
   The companion shows a 6-digit code (Mac: menu bar; Windows: its window). The phone finds it on the Wi-Fi, pairs
   with the code, and from then on only talks to that computer's certificate (pinned). Photos never
   leave your home network. */

let computers = JSON.parse(localStorage.getItem('computers') || '[]');
const remoteItems = new Map();   // 'r:<computer>:<item>' -> photo-like object
const saveComputers = () => localStorage.setItem('computers', JSON.stringify(computers));
const phoneName = () => (IOS ? 'iPhone' : 'Android phone');
const binName = (c) => (c && c.platform === 'windows' ? 'Recycle Bin' : 'Trash');
// One word for a set of computers: Trash, Recycle Bin, or "Trash / Recycle Bin" when mixed.
const binNames = (comps) => [...new Set(comps.map(binName))].join(' / ');

async function rediscover(comp) {
  try {
    const { computers: found } = await Lib.discoverComputers();
    const m = found.find((c) => c.fp && c.fp === comp.fp) || found.find((c) => c.name === comp.name);
    if (m) { comp.host = m.host; comp.port = m.port; saveComputers(); return true; }
  } catch { /* ignore */ }
  return false;
}

// A computer's address can change (new Wi-Fi lease, a VPN or virtual network adapter on the PC).
// Before talking to it, check quickly that the saved address answers; if not, look it up again,
// instead of waiting for a long request to time out. Checked at most once a minute.
const pcSeenAt = new Map();    // computer id -> time it last answered
const pcChecking = new Map();  // computer id -> check in progress (thumbnails ask all at once)
function pcReachable(comp) {
  if (Date.now() - (pcSeenAt.get(comp.id) || 0) < 60000) return Promise.resolve();
  if (!pcChecking.has(comp.id)) {
    pcChecking.set(comp.id, (async () => {
      try {
        await Lib.computerRequest({ host: comp.host, port: comp.port, path: '/info', method: 'GET', token: comp.token, pin: comp.fp, timeout: 4 });
      } catch (e) {
        if (/identity changed/.test(e?.message || '')) throw e;
        await rediscover(comp);
      }
      pcSeenAt.set(comp.id, Date.now());
    })().finally(() => pcChecking.delete(comp.id)));
  }
  return pcChecking.get(comp.id);
}

async function pcCall(comp, path, { method = 'GET', body, binary = false, timeout = 30 } = {}) {
  await pcReachable(comp);
  const go = () => Lib.computerRequest({ host: comp.host, port: comp.port, path, method, body, token: comp.token, pin: comp.fp, binary, timeout });
  let r;
  try { r = await go(); } catch (e) {
    if (/identity changed/.test(e?.message || '')) throw e;
    if (!(await rediscover(comp))) throw new Error(`Can't reach ${comp.name}. Make sure Swipe Clean Companion is running and you're on the same Wi-Fi.`);
    r = await go();
  }
  if (r.status === 401) throw new Error(`${comp.name} doesn't know this phone any more. Connect it again.`);
  if (r.status >= 400) throw new Error(`${comp.name} said: ${(() => { try { return JSON.parse(r.text).error; } catch { return r.status; } })()}`);
  return binary ? r.base64 : JSON.parse(r.text);
}

const remoteImgCache = new Map();
function remoteImage(p, size) {
  const key = `${p.id}@${size}`;
  if (!remoteImgCache.has(key)) {
    remoteImgCache.set(key, pcCall(p.remote.comp, `/thumb?id=${encodeURIComponent(p.remote.itemId)}&size=${size}`, { binary: true })
      .then((b64) => `data:image/jpeg;base64,${b64}`)
      .catch(() => { remoteImgCache.delete(key); return null; }));
  }
  return remoteImgCache.get(key);
}

// A computer's video, downloaded to a temporary file on the phone so it can play. Nothing downloads
// until you ask to play it (short clips excepted), big files ask first, and each file is removed
// from the phone once it's off screen. Formats the phone can't play are reported, not tried.
const remoteVideoCache = new Map();   // id → { promise, path, url, pid }
const PLAYABLE = new Set(['mov', 'mp4', 'm4v', '3gp']);
const AUTO_VIDEO = 60e6;    // clips up to this size load by themselves in the swipe deck
const ASK_VIDEO = 300e6;    // bigger than this: ask before downloading
const videoProgress = new Map();   // download id → callback(fraction)
let progressSub = null;

function remoteVideo(p, { onProgress, ask = true } = {}) {
  const have = remoteVideoCache.get(p.id);
  if (have) { if (onProgress && have.pid) videoProgress.set(have.pid, onProgress); return have.promise; }
  const comp = p.remote.comp;
  const ext = (p.name?.split('.').pop() || 'mov').toLowerCase();
  if (!PLAYABLE.has(ext)) { toast(`This phone can't play .${ext} videos. You can still keep or delete it.`); return Promise.resolve(null); }
  const size = p.size || 0;
  if (NATIVE && storage?.freeBytes != null && size > storage.freeBytes - 500e6) {
    toast(`Not enough free space on this phone to play this ${fmtBytes(size)} video. You can still keep or delete it.`);
    return Promise.resolve(null);
  }
  if (ask && size > ASK_VIDEO && !confirm(`Download this ${fmtBytes(size)} video from ${comp.name} to play it?\n\nIt can take a while over Wi-Fi. It's removed from this phone when you move on.`)) {
    return Promise.resolve(null);
  }
  pruneRemoteVideos();
  const entry = { pid: `${p.id}:${Date.now()}` };
  if (onProgress) videoProgress.set(entry.pid, onProgress);
  entry.promise = (async () => {
    if (!progressSub && Lib.addListener) progressSub = await Lib.addListener('pcProgress', (e) => videoProgress.get(e.id)?.(e.fraction));
    await pcReachable(comp);
    const r = await Lib.computerRequest({ host: comp.host, port: comp.port, path: `/file?id=${encodeURIComponent(p.remote.itemId)}`,
      method: 'GET', token: comp.token, pin: comp.fp, timeout: 3600, saveExt: ext, progressId: entry.pid });
    if (r.cancelled) return null;
    if (r.status === 404) { toast(`Update Swipe Clean Companion on ${comp.name} to play its videos here`); return null; }
    if (r.status !== 200 || !r.path) throw new Error(`status ${r.status}`);
    entry.path = r.path;
    entry.url = Cap.convertFileSrc(r.path);
    return entry.url;
  })().catch(() => { toast(`Couldn't load this video from ${comp.name}`); return null; })
    .then((u) => {
      videoProgress.delete(entry.pid);
      entry.pid = null;
      if (!u && remoteVideoCache.get(p.id) === entry) remoteVideoCache.delete(p.id);
      return u;
    });
  remoteVideoCache.set(p.id, entry);
  return entry.promise;
}

// Stop downloading videos that aren't wanted any more (keep = ids still on screen).
function cancelRemoteVideos(keep = []) {
  for (const [id, e] of remoteVideoCache) if (e.pid && !keep.includes(id)) Lib.cancelDownload?.({ id: e.pid });
}

// Remove downloaded videos that are no longer playing on screen.
function pruneRemoteVideos(keepIds = []) {
  if (!NATIVE || !Lib.removePcFiles) return;
  const onScreen = new Set([...document.querySelectorAll('video')].map((v) => v.getAttribute('src')));
  const keep = [];
  for (const [id, e] of remoteVideoCache) {
    if (e.pid) continue;                                  // still downloading
    if (e.url && (onScreen.has(e.url) || keepIds.includes(id))) keep.push(e.path);
    else remoteVideoCache.delete(id);
  }
  Lib.removePcFiles({ keep }).catch(() => {});
}

async function loadComputerItems(comp) {
  // A big Photos library can take a while to list the first time.
  const { items } = await pcCall(comp, '/items', { timeout: 120 });
  for (const id of [...remoteItems.keys()]) if (id.startsWith(`r:${comp.id}:`)) remoteItems.delete(id);
  for (const it of items) {
    const id = `r:${comp.id}:${it.id}`;
    remoteItems.set(id, { id, remote: { comp, itemId: it.id, source: it.source }, name: it.name, size: it.size, taken: it.taken, synced: it.synced,
      width: it.width, height: it.height, kind: it.kind, duration: it.duration, status: 'remote',
      screenshot: /screen ?shot|screenshot|screen ?record/i.test(it.name || '') });
  }
  return [...remoteItems.values()].filter((p) => p.remote.comp === comp);
}

/* Reviewing a computer's photos with the swipe deck. Choices are remembered per computer:
   kept photos don't come back, and ones marked for deleting wait until you confirm, then go
   to that computer's Trash / Recycle Bin (never deleted outright). */
const pcReviewKey = (comp) => `pcReview:${comp.id}`;
const pcReview = (comp) => JSON.parse(localStorage.getItem(pcReviewKey(comp)) || '{}');
function setPcReview(comp, itemId, status) {
  const r = pcReview(comp);
  if (status) r[itemId] = status; else delete r[itemId];
  localStorage.setItem(pcReviewKey(comp), JSON.stringify(r));
}
const pcMarked = (comp) => {
  const r = pcReview(comp);
  return [...remoteItems.values()].filter((p) => p.remote.comp.id === comp.id && r[p.remote.itemId] === 'trash');
};
async function applyPcMarked(comp) {
  const list = pcMarked(comp);
  if (!list.length) return;
  await deleteMixed(list);
  list.forEach((p) => { if (!remoteItems.has(p.id)) setPcReview(comp, p.remote.itemId, null); });
  render();
}

/* ---------- Identical copies between two devices ----------
   Finds files that are byte-for-byte the same on two devices (this phone, a Mac, a PC), whatever
   their names. Comparing every photo with every other would be slow, and isn't needed: identical
   files always have the same size, so files are first grouped by size, and only files whose size
   also appears on the other device are read and fingerprinted (SHA-256). Equal fingerprints mean
   identical files. Photos that are the same iCloud Photos item on both devices aren't copies
   (deleting one deletes both), so they're left out.
   You decide one pair at a time; nothing is deleted until Apply. Phone photos go to Deleted
   (restorable), computer files to that computer's Trash / Recycle Bin. */

const GLYPHS = {
  phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>',
  mac: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg>',
  windows: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16v4"/></svg>',
};
const TINTS = ['#4cc9f0', '#ffb547', '#ff8fab', '#7ee081'];
const PHONE_DEV = { key: 'phone', name: 'This phone', phone: true, glyph: GLYPHS.phone, tint: '#8b7bff' };
function allDevices() {
  return [...(NATIVE ? [PHONE_DEV] : []),
    ...computers.map((c, i) => ({ key: c.id, name: c.name, comp: c, glyph: c.platform === 'windows' ? GLYPHS.windows : GLYPHS.mac, tint: TINTS[i % TINTS.length] }))];
}
const lc = (d) => (d.phone ? 'this phone' : d.name);   // the device's name inside a sentence
const devChip = (d) => `<span class="cx-dev" style="--tint:${d.tint}">${d.glyph}<b>${esc(d.name)}</b></span>`;

const cx = { a: null, b: null, slot: 'b', groups: [], i: 0, choices: [], skipped: 0, stop: false, screen: '' };

function openCopies(comp = null) {
  $('pcSheet').classList.add('hidden');
  const devs = allDevices();
  if (devs.length < 2) { toast('Pair a computer first: tap Your computer, then connect.'); return; }
  cx.a = devs[0];
  cx.b = (comp && devs.find((d) => d.comp === comp)) || devs[1];
  cx.slot = 'b';
  $('pairs').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  history.pushState({ pairs: true }, '');
  cxPick();
}

function closePairs(fromPop = false, { ask = true } = {}) {
  if ($('pairs').classList.contains('hidden')) return;
  cx.stop = true;
  const decided = cx.choices.filter((c) => c !== 'both').length;
  if (ask && cx.screen === 'deck' && decided
      && confirm(`Apply what you chose for ${plural(cx.choices.length, 'pair')} so far?\n\nCancel leaves everything as it is.`)) {
    cxApply();
    return;
  }
  $('pairs').classList.add('hidden');
  $('pairStage').textContent = '';
  $('pairActions').textContent = '';
  stopPairVideos();
  cancelRemoteVideos();
  pruneRemoteVideos();
  document.body.style.overflow = '';
  if (!fromPop && history.state?.pairs) history.back();
  render();
}

function cxHead(title, sub = '', undo = false) {
  $('pairsTitle').textContent = title;
  $('pairsLeft').textContent = sub;
  $('pairsUndo').classList.toggle('hidden', !undo);
  $('pairsUndo').disabled = !cx.choices.length;
}

function cxBridge(progress = null) {
  const line = progress == null ? '' : `<i style="width:${Math.round(progress * 100)}%"></i>`;
  return `<div class="cx-bridge${progress == null ? '' : ' busy'}">
    <button type="button" class="cx-slot${cx.screen === 'pick' && cx.slot === 'a' ? ' on' : ''}" data-slot="a" style="--tint:${cx.a.tint}">${cx.a.glyph}<b>${esc(cx.a.name)}</b></button>
    <div class="cx-line">${line}</div>
    <button type="button" class="cx-slot${cx.screen === 'pick' && cx.slot === 'b' ? ' on' : ''}" data-slot="b" style="--tint:${cx.b.tint}">${cx.b.glyph}<b>${esc(cx.b.name)}</b></button>
  </div>`;
}

// 1. Pick the two devices.
function cxPick() {
  cx.screen = 'pick';
  cx.choices = [];
  cxHead('Find identical copies');
  const devs = allDevices();
  const stage = $('pairStage');
  stage.innerHTML = `<div class="cx-screen">${cxBridge()}
    <p class="cx-lede">Finds files that are exactly the same on both, even if their names differ. You choose what happens to each one, and nothing is deleted until you apply.</p>
    <p class="cx-label">${cx.slot === 'a' ? 'Left side' : 'Right side'}: pick a device</p>
    <div class="cx-list">${devs.map((d) => `<button type="button" class="cx-row${[cx.a.key, cx.b.key].includes(d.key) ? ' used' : ''}" data-key="${esc(d.key)}" style="--tint:${d.tint}">${d.glyph}<span><b>${esc(d.name)}</b><small>${d.phone ? 'Photos and videos on this phone' : (d.comp.platform === 'windows' ? 'Windows PC' : 'Mac')}</small></span></button>`).join('')}</div>
  </div>`;
  stage.querySelectorAll('.cx-slot').forEach((b) => (b.onclick = () => { cx.slot = b.dataset.slot; cxPick(); }));
  stage.querySelectorAll('.cx-row').forEach((b) => (b.onclick = () => {
    const d = devs.find((x) => x.key === b.dataset.key);
    const other = cx.slot === 'a' ? 'b' : 'a';
    if (cx[other].key === d.key) cx[other] = cx[cx.slot];   // picked the other side's device: swap
    cx[cx.slot] = d;
    cx.slot = other;
    cxPick();
  }));
  const actions = $('pairActions');
  actions.innerHTML = '<button type="button" class="primary wide" id="cxGo">Find identical copies</button>';
  $('cxGo').onclick = cxSearch;
}

// 2. Search, with progress.
function cxProgress(step, frac, detail) {
  const steps = [`Listing photos on ${lc(cx.a)} and ${lc(cx.b)}`, 'Matching file sizes', 'Comparing the files'];
  $('pairStage').innerHTML = `<div class="cx-screen">${cxBridge(frac)}
    <ol class="cx-steps">${steps.map((t, k) => `<li class="${k < step ? 'done' : k === step ? 'now' : ''}"><span>${esc(t)}</span>${k === step && detail ? `<small>${esc(detail)}</small>` : ''}</li>`).join('')}</ol>
  </div>`;
}

async function phoneFileInfo() {
  if (!IOS) { photos.forEach((p) => { p.osize = p.size; }); return; }
  if (photos.every((p) => p.osize != null)) return;
  const { names, sizes } = await Lib.getFileNames();
  photos.forEach((p) => { if (names[p.id]) p.name = names[p.id]; if (sizes[p.id] != null) p.osize = sizes[p.id]; });
}

async function cxList(dev) {
  if (dev.phone) {
    await phoneFileInfo();
    return { items: photos.filter((p) => p.status !== 'trash'), skipped: 0 };
  }
  const all = await loadComputerItems(dev.comp);
  const items = all.filter((r) => r.synced !== 'icloud');
  return { items, skipped: all.length - items.length };
}
const cxSize = (p) => (p.remote ? p.size : p.osize ?? p.size) || 0;

// Fingerprints for some of a device's items; calls tick(n) as files are done.
async function cxHash(dev, list, tick) {
  const hashes = {}, cloud = {};
  if (!list.length) return { hashes, cloud };
  if (dev.phone) {
    const sub = await Lib.addListener('hashProgress', (e) => tick(e.done));
    try {
      const r = await Lib.hashItems({ ids: list.map((p) => p.id) });
      Object.assign(hashes, r.hashes);
      if (IOS) Object.assign(cloud, (await Lib.cloudIds({ ids: Object.keys(r.hashes) }).catch(() => ({ cloud: {} }))).cloud);
    } finally { sub.remove(); }
    return { hashes, cloud };
  }
  const byItem = new Map(list.map((p) => [p.remote.itemId, p.id]));
  const ids = [...byItem.keys()];
  for (let k = 0; k < ids.length && !cx.stop; k += 20) {
    const part = ids.slice(k, k + 20);
    const r = await pcCall(dev.comp, '/hash', { method: 'POST', body: { ids: part }, timeout: 600 });
    Object.entries(r.hashes || {}).forEach(([id, h]) => { hashes[byItem.get(id)] = h; });
    Object.entries(r.cloud || {}).forEach(([id, c]) => { cloud[byItem.get(id)] = c; });
    tick(k + part.length);
  }
  return { hashes, cloud };
}

async function cxSearch() {
  cx.screen = 'search';
  cx.stop = false;
  cxHead('Looking for copies');
  $('pairActions').innerHTML = '<button type="button" class="ghost wide" id="cxStop">Stop</button>';
  $('cxStop').onclick = () => { cx.stop = true; cxPick(); };
  try {
    cxProgress(0, 0.05);
    const [A, B] = await Promise.all([cxList(cx.a), cxList(cx.b)]);
    if (cx.stop) return;
    cx.skipped = A.skipped + B.skipped;

    cxProgress(1, 0.15);
    const bySize = new Map();
    const put = (side, p) => {
      const n = cxSize(p);
      if (!n) return;
      const k = `${p.kind}|${n}`;
      if (!bySize.has(k)) bySize.set(k, { a: [], b: [] });
      bySize.get(k)[side].push(p);
    };
    A.items.forEach((p) => put('a', p));
    B.items.forEach((p) => put('b', p));
    const cand = [...bySize.values()].filter((g) => g.a.length && g.b.length);
    const ca = cand.flatMap((g) => g.a), cb = cand.flatMap((g) => g.b);
    const total = ca.length + cb.length;

    let doneA = 0, doneB = 0;
    const tick = () => cxProgress(2, 0.2 + 0.8 * ((doneA + doneB) / Math.max(1, total)),
      `${doneA + doneB} of ${total} files that could be copies`);
    tick();
    const [ha, hb] = await Promise.all([
      cxHash(cx.a, ca, (n) => { doneA = n; tick(); }),
      cxHash(cx.b, cb, (n) => { doneB = n; tick(); }),
    ]);
    if (cx.stop) return;

    const byHash = new Map();
    const add = (side, p, h) => { if (!byHash.has(h)) byHash.set(h, { a: [], b: [], hash: h }); byHash.get(h)[side].push(p); };
    ca.forEach((p) => { const h = ha.hashes[p.id]; if (h) add('a', p, h); });
    cb.forEach((p) => { const h = hb.hashes[p.id]; if (h) add('b', p, h); });
    let synced = 0;
    cx.groups = [...byHash.values()].filter((g) => {
      if (!g.a.length || !g.b.length) return false;
      const cl = new Set(g.a.map((p) => ha.cloud[p.id]).filter(Boolean));
      if (g.b.some((p) => cl.has(hb.cloud[p.id]))) { synced++; return false; }   // one iCloud photo, not two
      return true;
    }).sort((x, y) => (y.a[0].taken || 0) - (x.a[0].taken || 0));
    cx.synced = synced;
    cx.missing = total - Object.keys(ha.hashes).length - Object.keys(hb.hashes).length;
    cxSummary();
  } catch (e) {
    if (cx.stop) return;
    toast(e.message);
    cxPick();
  }
}

// 3. What was found.
function cxSummary() {
  cx.screen = 'summary';
  cx.i = 0; cx.choices = [];
  const n = cx.groups.length;
  const bytes = cx.groups.reduce((s, g) => s + cxSize(g.a[0]), 0);
  cxHead('Identical copies');
  const notes = [];
  if (cx.synced) notes.push(`${plural(cx.synced, 'photo')} ${cx.synced === 1 ? 'is' : 'are'} the same iCloud Photos item on both devices. That's one photo synced, not two copies, so ${cx.synced === 1 ? 'it was' : 'they were'} left out: deleting it on one device would delete it on both.`);
  if (cx.skipped) notes.push(`${plural(cx.skipped, 'file')} in an iCloud Photos folder on a PC ${cx.skipped === 1 ? 'was' : 'were'} skipped for the same reason.`);
  if (cx.missing > 0) notes.push(`${plural(cx.missing, 'file')} couldn't be read, so ${cx.missing === 1 ? 'it' : 'they'} weren't compared.`);
  $('pairStage').innerHTML = `<div class="cx-screen">${cxBridge(n ? 1 : null)}
    ${n ? `<p class="cx-result"><b>${n} ${n === 1 ? 'file is' : 'files are'}</b> on both, byte for byte. One set of copies takes ${fmtBytes(bytes)}.</p>`
        : `<p class="cx-result"><b>No identical copies.</b> Nothing on ${esc(lc(cx.a))} is also on ${esc(lc(cx.b))}.</p>`}
    ${notes.map((t) => `<p class="cx-note">${esc(t)}</p>`).join('')}
  </div>`;
  const actions = $('pairActions');
  if (!n) {
    actions.innerHTML = '<button type="button" class="primary wide" id="cxAgain">Compare other devices</button>';
    $('cxAgain').onclick = cxPick;
    return;
  }
  actions.innerHTML = `<button type="button" class="primary wide" id="cxOne">Go through them one by one</button>
    <button type="button" class="ghost" id="cxAllA">Keep all on ${esc(lc(cx.a))}</button>
    <button type="button" class="ghost" id="cxAllB">Keep all on ${esc(lc(cx.b))}</button>`;
  $('cxOne').onclick = () => { cx.screen = 'deck'; cxDeck(); };
  $('cxAllA').onclick = () => { cx.choices = cx.groups.map(() => 'a'); cx.i = n; cxDone(); };
  $('cxAllB').onclick = () => { cx.choices = cx.groups.map(() => 'b'); cx.i = n; cxDone(); };
}

// 4. One pair at a time.
function stopPairVideos() { $('pairStage').querySelectorAll('video').forEach((v) => { v.pause(); v.removeAttribute('src'); v.load?.(); }); }

function cxMedia(p) {
  const box = document.createElement('div');
  box.className = 'cx-media';
  const img = document.createElement('img');
  img.alt = ''; img.draggable = false;
  const quick = thumbUrlNow(p);
  if (quick) img.src = quick;
  box.append(img);
  if (isVideo(p)) {
    Promise.resolve(p.remote ? remoteImage(p, 720) : loadThumb(p)).then((u) => { if (u) img.src = u; });
    const play = document.createElement('button');
    play.type = 'button'; play.className = 'cx-play';
    play.setAttribute('aria-label', 'Play video');
    play.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>';
    play.onclick = async () => {
      play.classList.add('loading');
      play.innerHTML = '<span class="spinner small"></span>';
      const u = p.remote
        ? await remoteVideo(p, { onProgress: (f) => { play.innerHTML = `<span class="pct">${Math.round(f * 100)}%</span>`; } })
        : await loadFull(p);
      if (!u || !box.isConnected) { play.classList.remove('loading'); play.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>'; return; }
      const v = document.createElement('video');
      v.src = u; v.controls = true; v.playsInline = true; v.autoplay = true;
      v.setAttribute('playsinline', '');
      v.addEventListener('play', () => $('pairStage').querySelectorAll('video').forEach((o) => { if (o !== v) o.pause(); }));
      box.replaceChildren(v);
      v.play().catch(() => {});
    };
    box.append(play);
  } else {
    Promise.resolve(loadFull(p)).then((u) => { if (u && img.isConnected) img.src = u; });
    box.onclick = () => openViewer(p, { readOnly: true, from: box });
  }
  return box;
}

function cxSide(dev, list, side) {
  const p = list[0];
  const el = document.createElement('div');
  el.className = 'cx-side';
  el.dataset.side = side;
  el.style.setProperty('--tint', dev.tint);
  const head = document.createElement('div');
  head.className = 'cx-side-head';
  head.innerHTML = `${dev.glyph}<b>${esc(dev.name)}</b>`;
  const meta = document.createElement('div');
  meta.className = 'cx-meta';
  const px = p.width ? `${p.width} × ${p.height}` : '';
  meta.innerHTML = `<b>${esc(p.name || (isVideo(p) ? 'Video' : 'Photo'))}</b><span>${esc([fmtDate(p.taken), px].filter(Boolean).join('  ·  '))}</span>${list.length > 1 ? `<span class="more">+${list.length - 1} more identical on ${esc(dev.name)}</span>` : ''}`;
  el.append(head, cxMedia(p), meta);
  return el;
}

function cxDeck() {
  stopPairVideos();
  const total = cx.groups.length;
  if (cx.i >= total) { cxDone(); return; }
  const g = cx.groups[cx.i];
  cxHead('Identical copies', `${cx.i + 1} of ${total}`, true);
  const card = document.createElement('div');
  card.className = 'cx-card';
  const match = document.createElement('p');
  match.className = 'cx-match';
  match.textContent = `Identical file · ${fmtBytes(cxSize(g.a[0]))}`;
  const sides = document.createElement('div');
  sides.className = 'cx-sides';
  sides.append(cxSide(cx.a, g.a, 'a'), cxSide(cx.b, g.b, 'b'));
  card.append(match, sides);
  const stage = $('pairStage');
  stage.replaceChildren(card);
  requestAnimationFrame(() => card.classList.add('in'));

  const actions = $('pairActions');
  actions.innerHTML = `<button type="button" class="keep-one" data-c="a" style="--tint:${cx.a.tint}">Keep on ${esc(lc(cx.a))}</button>
    <button type="button" class="keep-one" data-c="b" style="--tint:${cx.b.tint}">Keep on ${esc(lc(cx.b))}</button>
    <button type="button" class="both" data-c="both">Keep both</button>
    <button type="button" class="none" data-c="none">Delete both</button>`;
  actions.querySelectorAll('button').forEach((b) => (b.onclick = () => cxChoose(b.dataset.c)));

  // Get the next pair's pictures ready so it appears instantly.
  const next = cx.groups[cx.i + 1];
  if (next) [next.a[0], next.b[0]].forEach((p) => { if (!isVideo(p)) loadFull(p); });
}

let cxBusy = false;
function cxChoose(choice) {
  if (cxBusy) return;
  cxBusy = true;
  const going = { a: { a: false, b: true }, b: { a: true, b: false }, both: { a: false, b: false }, none: { a: true, b: true } }[choice];
  $('pairStage').querySelectorAll('.cx-side').forEach((el) => el.classList.add(going[el.dataset.side] ? 'going' : 'staying'));
  haptic(choice === 'none' ? 'medium' : 'light');
  cx.choices.push(choice);
  cx.i++;
  setTimeout(() => {
    $('pairStage').querySelector('.cx-card')?.classList.add('out');
    setTimeout(() => { cxBusy = false; cxDeck(); }, 160);
  }, 260);
}

function undoPair() {
  if (!cx.choices.length || cxBusy) return;
  cx.choices.pop();
  cx.i = cx.choices.length;
  cx.screen = 'deck';
  cxDeck();
}

// 5. Check and apply.
function cxPlan() {
  const del = cx.choices.flatMap((c, k) => {
    const g = cx.groups[k];
    return c === 'a' ? g.b : c === 'b' ? g.a : c === 'none' ? [...g.a, ...g.b] : [];
  });
  return { del, phone: del.filter((p) => !p.remote), pc: del.filter((p) => p.remote), kept: cx.choices.filter((c) => c === 'both').length };
}

function cxDone() {
  cx.screen = 'done';
  stopPairVideos();
  cxHead('Ready to apply', `All ${cx.groups.length} checked`, true);
  const { del, phone, pc, kept } = cxPlan();
  const byDev = new Map();
  pc.forEach((p) => { const k = p.remote.comp.id; byDev.set(k, [...(byDev.get(k) || []), p]); });
  const lines = [];
  if (phone.length) lines.push([PHONE_DEV, `${itemWord(phone.length, phone)} to Deleted. You can restore ${phone.length === 1 ? 'it' : 'them'} for ${plural(settings.retentionDays, 'day')}.`]);
  byDev.forEach((list) => {
    const comp = list[0].remote.comp;
    const dev = allDevices().find((d) => d.comp === comp);
    lines.push([dev, `${itemWord(list.length, list)} to the ${binName(comp)}, ${fmtBytes(list.reduce((s, p) => s + cxSize(p), 0))}.`]);
  });
  $('pairStage').innerHTML = `<div class="cx-screen">
    <ul class="cx-plan">${lines.map(([d, t]) => `<li style="--tint:${d.tint}">${d.glyph}<span><b>${esc(d.name)}</b>${esc(t)}</span></li>`).join('')}
    ${kept ? `<li class="kept"><span><b>Kept on both</b>${plural(kept, 'file')}</span></li>` : ''}</ul>
    ${del.length ? '' : '<p class="cx-result">Nothing to delete.</p>'}
  </div>`;
  const actions = $('pairActions');
  actions.innerHTML = del.length
    ? '<button type="button" class="primary wide" id="cxApply">Apply</button><button type="button" class="ghost wide" id="cxCancel">Close without changing anything</button>'
    : '<button type="button" class="primary wide" id="cxCancel">Close</button>';
  if (del.length) $('cxApply').onclick = cxApply;
  $('cxCancel').onclick = () => closePairs(false, { ask: false });
}

async function cxApply() {
  const { del } = cxPlan();
  if (!del.length) { closePairs(false, { ask: false }); return; }
  const done = await deleteMixed(del);
  if (done === false) return;   // cancelled the computer's confirmation: stay here
  closePairs(false, { ask: false });
}


async function browseComputer(comp) {
  $('pcSheet').classList.add('hidden');
  busy(`Loading photos from ${comp.name}…`);
  try {
    const list = (await loadComputerItems(comp)).sort((a, b) => b.taken - a.taken);
    openView({ kind: 'remote', title: comp.name, ids: list.map((p) => p.id), face: null, comp });
  } catch (e) { toast(e.message); } finally { busy(''); }
}

// Delete a mix of phone photos (→ Deleted tab, as usual) and computer photos (→ that computer's Trash).
async function deleteMixed(list, { confirmFirst = true } = {}) {
  const remote = list.filter((p) => p.remote), local = list.filter((p) => !p.remote);
  const byComp = new Map();
  remote.forEach((p) => { const c = p.remote.comp; if (!byComp.has(c)) byComp.set(c, []); byComp.get(c).push(p); });
  if (confirmFirst && remote.length) {
    const where = [...byComp.keys()].map((c) => c.name).join(', ');
    const fromPhotos = remote.some((p) => p.remote.source === 'photos');
    if (!confirm(`Move ${itemWord(remote.length, remote)} to the ${binNames([...byComp.keys()])} on ${where}?${fromPhotos ? '\n\nPhotos-app items go to Recently Deleted; your Mac will ask you to confirm.' : ''}`)) return false;
  }
  busy(remote.length ? `Moving to the ${binNames([...byComp.keys()])}…` : '');
  let moved = 0;
  try {
    for (const [comp, items] of byComp) {
      // Photos-library deletes wait for you to confirm on the Mac.
      const { deleted } = await pcCall(comp, '/trash', { method: 'POST', body: { ids: items.map((p) => p.remote.itemId) }, timeout: 300 });
      const gone = new Set(deleted);
      items.forEach((p) => { if (gone.has(p.remote.itemId)) { remoteItems.delete(p.id); moved++; } });
    }
  } catch (e) { toast(e.message); }
  busy('');
  if (local.length) { await setStatusMany(local, 'trash'); }
  if (view) {
    const gone = new Set([...list.filter((p) => !remoteItems.has(p.id) && p.remote).map((p) => p.id), ...local.map((p) => p.id)]);
    view.ids = view.ids.filter((id) => !gone.has(id));
    if (view.groups) {
      view.groups = view.groups.map((g) => g.filter((id) => !gone.has(id))).filter((g) => g.length > 1);
      view.ids = view.groups.flat();   // photos left without copies drop out of the list
    }
  }
  setSelecting(false);
  render();
  const parts = [];
  if (moved) parts.push(`${itemWord(moved, remote)} moved to the ${binNames([...byComp.keys()])}`);
  if (local.length) parts.push(`${itemWord(local.length, local)} moved to Deleted`);
  if (parts.length) toast(parts.join(' · '));
  return true;
}

// Home-screen shortcut to Find copies (shown once a computer is paired).
function renderCopiesButton() {
  const btn = $('pcCopiesBtn');
  btn.classList.toggle('hidden', !computers.length);
  if (!computers.length) return;
  $('pcCopiesSub').textContent = computers.length === 1
    ? `Files that are exactly the same on this phone and ${computers[0].name}`
    : 'Files that are exactly the same on two of your devices';
}

function chooseCopiesComputer() { openCopies(); }

function renderComputersButton() {
  renderCopiesButton();
  const c = computers[0];
  $('pcTitle').textContent = computers.length > 1 ? 'Your computers' : c ? c.name : 'Your computer';
  $('pcSub').textContent = computers.length > 1 ? computers.map((x) => x.name).join(', ')
    : c ? 'Browse its photos or remove copies' : 'See photos on your Mac or PC and remove copies';
}

async function openComputers() {
  $('pcSheet').classList.remove('hidden');
  const body = $('pcBody');
  body.textContent = '';
  computers.forEach((c, i) => {
    const card = document.createElement('div');
    card.className = 'pc-card';
    card.innerHTML = `<b></b><small>Paired · photos stay on your home network</small>
      <div class="pc-actions"><button class="primary" data-a="copies">Find copies</button><button data-a="browse">Browse photos</button><button class="danger" data-a="forget">Forget</button></div>`;
    card.querySelector('b').textContent = c.name;
    card.querySelector('[data-a=copies]').onclick = () => openCopies(c);
    card.querySelector('[data-a=browse]').onclick = () => browseComputer(c);
    card.querySelector('[data-a=forget]').onclick = () => { computers.splice(i, 1); saveComputers(); renderComputersButton(); openComputers(); };
    body.append(card);
  });
  const add = document.createElement('div');
  add.className = 'pc-card';
  add.innerHTML = `<b>${computers.length ? 'Connect another computer' : 'Connect your computer'}</b>
    <ol class="pc-steps"><li>Install <b>Swipe Clean Companion</b> on your Mac or Windows PC. It's free.
      <button class="secondary-pill pc-get" id="pcGetLink">Send the download link to your computer</button></li>
    <li>Open it on the computer (on a Mac it sits in the menu bar).</li>
    <li>Keep this phone on the same Wi-Fi.</li><li>Pick your computer below and type the 6-digit code the companion shows.</li></ol>
    <div id="pcFound"><small>Looking for computers…</small></div>`;
  body.append(add);
  $('pcGetLink').onclick = shareCompanionLink;
  try {
    const { computers: found } = await Lib.discoverComputers();
    const box = $('pcFound');
    if (!box) return;
    box.textContent = '';
    const fresh = found.filter((f) => !computers.some((c) => c.fp && c.fp === f.fp));
    if (!fresh.length) {
      box.innerHTML = `<small>${found.length ? 'Your paired computers are all here.' : 'No computer found. Check that Swipe Clean Companion is running and you’re on the same Wi-Fi.'}</small>`;
      return;
    }
    fresh.forEach((f) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'pc-found';
      b.textContent = `💻  ${f.name}`;
      b.onclick = () => askCode(f);
      box.append(b);
    });
  } catch (e) { const box = $('pcFound'); if (box) box.innerHTML = `<small>Couldn’t search the network: ${e.message}</small>`; }
}

function askCode(f) {
  const box = $('pcFound');
  box.innerHTML = `<small>Type the 6-digit code that Swipe Clean Companion shows on <b></b></small>
    <input class="pc-code" id="pcCode" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000" />
    <div class="pc-actions" style="margin-top:10px"><button class="primary" id="pcPair">Connect</button></div>`;
  box.querySelector('b').textContent = f.name;
  const input = $('pcCode');
  input.focus();
  const go = async () => {
    const code = input.value.replace(/\D/g, '');
    if (code.length !== 6) { toast('The code has 6 digits'); return; }
    try {
      const r = await Lib.computerRequest({ host: f.host, port: f.port, path: '/pair', method: 'POST', body: { code, name: phoneName() }, pin: f.fp || '' });
      if (r.status !== 200) { toast('That code didn’t work. Check the companion for the current code.'); return; }
      const { token, name, platform } = JSON.parse(r.text);
      const fp = f.fp || r.fp;
      computers.push({ id: fp.slice(0, 12), name: name || f.name, host: f.host, port: f.port, fp, token, platform: platform || 'mac' });
      saveComputers();
      renderComputersButton();
      toast(`Connected to ${name || f.name}`);
      openComputers();
    } catch (e) { toast(e.message); }
  };
  $('pcPair').onclick = go;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}

function setupComputers() {
  if (!NATIVE) return;
  renderComputersButton();
  $('pcBtn').onclick = openComputers;
  $('pcCopiesBtn').onclick = chooseCopiesComputer;
  $('pcClose').onclick = () => $('pcSheet').classList.add('hidden');
  $('pcSheet').addEventListener('click', (e) => { if (e.target.id === 'pcSheet') $('pcSheet').classList.add('hidden'); });
}

/* ---------- Status changes ---------- */

async function setStatus(p, status) {
  p.status = status;
  p.reviewedAt = status === 'pending' ? 0 : Date.now();
  p.trashedAt = status === 'trash' ? Date.now() : 0;
  if (NATIVE) {
    // Only review state is stored; the photo itself stays in the library.
    if (status === 'pending') await db.deletePhotos([p.id]);
    else await db.putMeta({ id: p.id, status, reviewedAt: p.reviewedAt, trashedAt: p.trashedAt });
  } else {
    await db.putMeta(p);
  }
  if (!db.storageOk()) showFullBanner();
}

/* ---------- Swipe view ---------- */

const swipe = { queue: [], index: 0, history: [], urls: new Map(), goalCelebrated: false, muted: true };

// comp: swipe through that computer's photos (the ones on screen) instead of the phone's.
function openSwiper(startId, comp = null) {
  swipe.comp = comp;
  let list;
  if (comp) {
    const review = pcReview(comp);
    // Same order and filter as the grid on screen.
    const all = view?.kind === 'remote' && view.comp === comp ? gridList.slice() : (view?.ids || []).map((id) => remoteItems.get(id)).filter(Boolean);
    list = all.filter((p) => !review[p.remote.itemId]);
    const tapped = startId && all.find((p) => p.id === startId);
    if (tapped && !list.includes(tapped)) list.unshift(tapped);   // looking again at one you already decided on
  } else {
    list = sortList(byStatus('pending').filter(kindOk), 'pending');
  }
  if (!list.length) {
    const what = kindFilter === 'all' ? 'photo' : kindFilter.slice(0, -1);
    toast(comp ? `You’ve been through every ${what} on ${comp.name}` : `No ${what}s left to review`);
    return;
  }
  $('swiperClose').querySelector('span').textContent = comp ? comp.name : 'All photos';
  let start = startId ? list.findIndex((p) => p.id === startId) : 0;
  if (start < 0) start = 0;
  // start at the tapped photo, then continue with the rest
  swipe.queue = [...list.slice(start), ...list.slice(0, start)];
  swipe.index = 0;
  swipe.history = [];
  swipe.goalCelebrated = todayCount() >= settings.dailyGoal;
  $('swiper').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  history.pushState({ swiper: true }, '');
  renderDeck();
}

function closeSwiper(fromPop = false) {
  if ($('swiper').classList.contains('hidden')) return;
  $('swiper').classList.add('hidden');
  $('swiper').style.backgroundColor = '';
  document.body.style.overflow = '';
  swipe.urls.forEach((u) => { if (u?.startsWith('blob:')) URL.revokeObjectURL(u); });
  swipe.urls.clear();
  $('deck').textContent = '';
  cancelRemoteVideos();
  pruneRemoteVideos();
  if (!fromPop && history.state?.swiper) history.back();
  render();
}

async function fullUrl(p) {
  if (swipe.urls.has(p.id)) return swipe.urls.get(p.id);
  const pending = loadFull(p);
  swipe.urls.set(p.id, pending);
  const url = await pending;
  swipe.urls.set(p.id, url);
  return url;
}

function fmtDate(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function updateSwiperBar() {
  const done = todayCount(), goal = settings.dailyGoal;
  $('swiperBar').style.width = `${Math.min(100, (done / goal) * 100)}%`;
  $('swiperCount').textContent = `${done} / ${goal} today`;
  const left = swipe.queue.length - swipe.index;
  $('swiperLeft').textContent = left > 0 ? `${left.toLocaleString()} left` : '';
  $('btnUndo').disabled = swipe.history.length === 0;
  const finished = swipe.index >= swipe.queue.length;
  $('btnKeep').disabled = $('btnTrash').disabled = finished;
  const cur = swipe.queue[swipe.index];
  $('swiperShare').classList.toggle('hidden', finished || !cur || !!cur.remote);
}

function infoText(p) {
  return [p.remote ? `On ${p.remote.comp.name}` : '', fmtDate(p.taken), isVideo(p) ? fmtDuration(p.duration) : '', fmtBytes(p.size)].filter(Boolean).join(' · ');
}

function buildCard(p, isTop) {
  const card = document.createElement('div');
  card.className = 'card' + (isTop ? '' : ' back');
  card.dataset.id = p.id;
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  const quick = thumbUrlNow(p);          // instant low-res, then swap to full
  if (quick) img.src = quick;
  card.append(img);
  card.insertAdjacentHTML('beforeend',
    `<div class="stamp keep">KEEP</div><div class="stamp trash">DELETE</div>
     <div class="info"></div>`);
  const info = card.querySelector('.info');
  info.textContent = infoText(p);
  if (NATIVE && p.size == null) {
    Lib.getInfo({ id: p.id }).then(({ size }) => { p.size = size; info.textContent = infoText(p); }).catch(() => {});
  }

  if (isVideo(p) && p.remote) {
    // A computer's video: its picture first; the file downloads when you tap (short clips by themselves).
    card.classList.add('is-video');
    remoteImage(p, 1024).then((u) => { if (u && img.isConnected) img.src = u; });
    const badge = document.createElement('div');
    badge.className = 'vplay';
    badge.textContent = `▶ Tap to play · ${fmtBytes(p.size) || 'video'}`;
    card.append(badge);
    if (isTop && p.size && p.size <= AUTO_VIDEO) playRemoteCard(card, p);
    else if (!isTop && p.size && p.size <= AUTO_VIDEO) remoteVideo(p, { ask: false });   // get the next short clip ready
  } else if (isVideo(p)) {
    card.classList.add('is-video');
    const badge = document.createElement('div');
    badge.className = 'vplay';
    badge.textContent = isTop ? 'Loading video…' : '▶';
    card.append(badge);
    if (isTop) {
      Promise.resolve(fullUrl(p)).then((u) => {
        if (!u || !card.isConnected) { badge.textContent = 'Video unavailable'; return; }
        const v = document.createElement('video');
        v.src = u; v.muted = swipe.muted; v.loop = true; v.playsInline = true; v.autoplay = true;
        v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
        if (quick) v.poster = quick;
        v.addEventListener('playing', () => { img.remove(); updateMuteBadge(card); }, { once: true });
        card.insertBefore(v, img);
        v.play().catch(() => { badge.textContent = '▶ Tap to play'; });
      });
    } else {
      fullUrl(p);   // start preparing the next video in the background
    }
  } else {
    Promise.resolve(fullUrl(p)).then((u) => { if (u) img.src = u; });
  }
  return card;
}

// Download (with progress) and play a computer's video on its swipe card.
async function playRemoteCard(card, p) {
  if (card.dataset.loading) return;
  card.dataset.loading = '1';
  const badge = card.querySelector('.vplay');
  const show = (f) => { if (badge) badge.textContent = `Loading video ${Math.round(f * 100)}%`; };
  show(0);
  const u = await remoteVideo(p, { onProgress: show });
  delete card.dataset.loading;
  if (!card.isConnected) return;
  if (!u) { if (badge) badge.textContent = `▶ Tap to play · ${fmtBytes(p.size) || 'video'}`; return; }
  const img = card.querySelector('img');
  const v = document.createElement('video');
  v.src = u; v.muted = swipe.muted; v.loop = true; v.playsInline = true; v.autoplay = true;
  v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
  if (img?.src) v.poster = img.src;
  v.addEventListener('playing', () => { img?.remove(); updateMuteBadge(card); }, { once: true });
  card.insertBefore(v, card.firstChild);
  v.play().catch(() => { if (badge) badge.textContent = '▶ Tap to play'; });
}

function updateMuteBadge(card) {
  const b = card.querySelector('.vplay');
  if (b) b.textContent = '▶ Tap to watch with sound';
}

// Tap on a card: open it full size, like Photos. A playing video carries on from the same moment, with sound.
function tapCard(card) {
  const v = card.querySelector('video');
  const cur = swipe.queue[swipe.index];
  if (!v && cur?.remote && isVideo(cur) && cur.id === card.dataset.id) { playRemoteCard(card, cur); return; }
  if (!v) {   // photo: open it full size
    const p = swipe.queue[swipe.index];
    if (p && p.id === card.dataset.id) openViewer(p, { fromSwipe: true, from: card });
    return;
  }
  const p = swipe.queue[swipe.index];
  if (!p || p.id !== card.dataset.id) return;
  const at = v.currentTime || 0;
  v.pause();
  openViewer(p, { fromSwipe: true, from: card, startAt: at });
}

function renderDeck() {
  const deck = $('deck');
  deck.textContent = '';
  updateSwiperBar();

  if (swipe.index >= swipe.queue.length && swipe.comp) {
    const comp = swipe.comp, marked = pcMarked(comp);
    deck.innerHTML = `<div class="card-done">
      <div><div class="big">✨</div><h3>Done with ${esc(comp.name)}</h3>
      <p>${marked.length ? `${itemWord(marked.length, marked)} marked to move to the ${binName(comp)}. Nothing is deleted until you confirm.` : 'Nothing marked for deleting.'}</p>
      ${marked.length ? `<button class="primary small" id="doneApply">Move ${itemWord(marked.length, marked)} to the ${binName(comp)}</button>` : ''}
      <button class="link" id="doneBack">Back to ${esc(comp.name)}</button></div></div>`;
    $('doneBack').onclick = () => closeSwiper();
    if (marked.length) $('doneApply').onclick = async () => { closeSwiper(); await applyPcMarked(comp); };
    return;
  }
  if (swipe.index >= swipe.queue.length) {
    const goalDone = todayCount() >= settings.dailyGoal;
    const n = byStatus('trash').length;
    deck.innerHTML = `<div class="card-done">
      <div><div class="big">${goalDone ? '🎉' : '✨'}</div>
      <h3>${goalDone ? 'Daily goal done!' : 'All caught up'}</h3>
      <p>${itemWord(n, byStatus('trash'))} waiting in Deleted · restore any within ${plural(settings.retentionDays, 'day')}.</p>
      <button class="primary small" id="doneBack">Back to photos</button></div></div>`;
    $('doneBack').onclick = () => closeSwiper();
    return;
  }

  const top = swipe.queue[swipe.index];
  const next = swipe.queue[swipe.index + 1];
  if (swipe.comp) { cancelRemoteVideos([top.id, next?.id]); pruneRemoteVideos([top.id, next?.id]); }
  if (next) deck.append(buildCard(next, false));
  const card = buildCard(top, true);
  deck.append(card);
  attachDrag(card); attachPinch(card);
  // warm the cache for the one after
  const after = swipe.queue[swipe.index + 2];
  if (after && !isVideo(after)) fullUrl(after);
}

// Calls start/move/end with {x, y}. Uses touch events on phones (most reliable
// on iOS) and pointer events for mouse/trackpad.
function onDrag(el, { start, move, end }, capture = false) {
  if ('ontouchstart' in window) {
    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (start({ x: t.clientX, y: t.clientY }, e) === false) return;
      const id = t.identifier;
      const find = (list) => [...list].find((x) => x.identifier === id);
      const onMove = (ev) => { const p = find(ev.changedTouches); if (p) { ev.preventDefault(); move({ x: p.clientX, y: p.clientY }); } };
      const onEnd = (ev) => {
        if (!find(ev.changedTouches)) return;
        window.removeEventListener('touchmove', onMove);
        window.removeEventListener('touchend', onEnd);
        window.removeEventListener('touchcancel', onEnd);
        end();
      };
      window.addEventListener('touchmove', onMove, { passive: false });
      window.addEventListener('touchend', onEnd);
      window.addEventListener('touchcancel', onEnd);
    }, { passive: true, capture });
  }
  {
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' && 'ontouchstart' in window) return;   // handled above
      if (start({ x: e.clientX, y: e.clientY }, e) === false) return;
      el.setPointerCapture(e.pointerId);
      const onMove = (ev) => move({ x: ev.clientX, y: ev.clientY });
      const onEnd = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onEnd);
        el.removeEventListener('pointercancel', onEnd);
        end();
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onEnd);
      el.addEventListener('pointercancel', onEnd);
    }, { capture });
  }
}

// Pinch a swipe card to zoom into the photo right there; it springs back when you let go.
function attachPinch(card) {
  let p0 = null, el = null;
  const geo = (ts) => ({
    d: Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY),
    x: (ts[0].clientX + ts[1].clientX) / 2, y: (ts[0].clientY + ts[1].clientY) / 2,
  });
  card.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2) return;
    el = card.querySelector('video') || card.querySelector('img');
    if (!el) return;
    const g = geo(e.touches), r = el.getBoundingClientRect();
    p0 = g;
    card.pinching = true; card.pinched = true;
    card.style.transition = 'none'; card.style.transform = '';
    card.querySelectorAll('.stamp').forEach((s) => { s.style.opacity = 0; });
    card.classList.add('zooming');
    el.style.transition = 'none';
    el.style.transformOrigin = `${g.x - r.left}px ${g.y - r.top}px`;
  }, { passive: true });
  card.addEventListener('touchmove', (e) => {
    if (!card.pinching || e.touches.length < 2 || !p0) return;
    e.preventDefault();
    const g = geo(e.touches);
    const s = Math.max(1, Math.min(5, g.d / p0.d));
    el.style.transform = `translate(${g.x - p0.x}px, ${g.y - p0.y}px) scale(${s})`;
  }, { passive: false });
  const finish = (e) => {
    if (!card.pinching || e.touches.length >= 2) return;
    card.pinching = false;
    if (el) {
      el.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1)';
      el.style.transform = '';
      setTimeout(() => { if (!card.pinching) card.classList.remove('zooming'); }, 260);
    }
  };
  card.addEventListener('touchend', finish);
  card.addEventListener('touchcancel', finish);
}

function attachDrag(card) {
  let x0 = 0, y0 = 0, dx = 0, dy = 0, t0 = 0;
  let mode = null;   // decided after a few px: 'side' (keep/delete) or 'down' (back to grid)
  const keepStamp = card.querySelector('.stamp.keep');
  const trashStamp = card.querySelector('.stamp.trash');
  const swiperEl = $('swiper');

  onDrag(card, {
    start: (p, e) => {
      if (edgeBack.active || e.__edge) return false;
      card.pinched = false;
      mode = null; x0 = p.x; y0 = p.y; dx = dy = 0; t0 = performance.now();
      card.style.transition = 'none';
    },
    move: (p) => {
      if (card.pinching || card.pinched) return;   // two fingers: zooming, not swiping
      dx = p.x - x0; dy = p.y - y0;
      if (!mode && Math.hypot(dx, dy) > 10) mode = dy > Math.abs(dx) ? 'down' : 'side';
      if (mode === 'down') {
        const d = Math.max(0, dy);
        card.style.transform = `translate(${dx * 0.3}px, ${d}px) scale(${Math.max(0.8, 1 - d / 1200)})`;
        swiperEl.style.backgroundColor = `rgba(14,14,20,${Math.max(0.35, 1 - d / 500)})`;
        return;
      }
      card.style.transform = `translate(${dx}px, ${dy * 0.4}px) rotate(${dx / 18}deg)`;
      keepStamp.style.opacity = Math.max(0, Math.min(1, dx / 90));
      trashStamp.style.opacity = Math.max(0, Math.min(1, -dx / 90));
    },
    end: () => {
      if (card.pinching || card.pinched) { card.style.transform = ''; keepStamp.style.opacity = 0; trashStamp.style.opacity = 0; return; }
      const dt = Math.max(1, performance.now() - t0);
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && dt < 400) {
        card.style.transform = '';
        tapCard(card);
        return;
      }
      if (mode === 'down') {
        if (dy > 120 || (dy / dt > 0.5 && dy > 40)) {
          card.style.transition = 'transform .22s ease-in, opacity .22s';
          card.style.transform = `translate(${dx * 0.3}px, ${window.innerHeight}px) scale(.8)`;
          card.style.opacity = '0';
          card.querySelector('video')?.pause();
          setTimeout(() => closeSwiper(), 200);
        } else {
          card.style.transition = 'transform .25s cubic-bezier(.2,.9,.3,1.2)';
          card.style.transform = '';
          swiperEl.style.backgroundColor = '';
        }
        return;
      }
      const v = dx / dt; // px per ms
      const threshold = Math.min(120, card.offsetWidth * 0.28);
      if (dx > threshold || (v > 0.5 && dx > 30)) decide('kept');
      else if (dx < -threshold || (v < -0.5 && dx < -30)) decide('trash');
      else {
        card.style.transition = 'transform .25s cubic-bezier(.2,.9,.3,1.2)';
        card.style.transform = '';
        keepStamp.style.opacity = trashStamp.style.opacity = 0;
      }
    },
  });
}

// iPhone-style back: swipe in from the left edge of the screen.
const edgeBack = { active: false };
function setupEdgeBack() {
  const el = $('swiper');
  const EDGE = 24;
  let x0 = 0, dx = 0, t0 = 0;
  // The swipe view never scrolls: stop iOS from turning drags into page scrolling.
  el.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  onDrag(el, {
    start: (p, e) => {
      if (p.x > EDGE || el.classList.contains('hidden')) return false;
      e.__edge = true;                 // the card ignores this touch
      edgeBack.active = true; x0 = p.x; dx = 0; t0 = performance.now();
      el.style.transition = 'none';
    },
    move: (p) => {
      dx = Math.max(0, p.x - x0);
      el.style.transform = `translateX(${dx}px)`;
      el.style.boxShadow = '-12px 0 30px rgba(0,0,0,.5)';
    },
    end: () => {
      edgeBack.active = false;
      const v = dx / Math.max(1, performance.now() - t0);
      const go = dx > window.innerWidth * 0.3 || (v > 0.5 && dx > 40);
      el.style.transition = 'transform .22s ease-out';
      el.style.transform = go ? `translateX(${window.innerWidth}px)` : '';
      setTimeout(() => {
        el.style.transition = el.style.transform = el.style.boxShadow = '';
        if (go) closeSwiper();
      }, 220);
    },
  }, true);   // capture phase: runs before the card's handler
}

let deciding = false;
async function decide(status) {
  if (deciding || swipe.index >= swipe.queue.length) return;
  deciding = true;
  const p = swipe.queue[swipe.index];
  const card = $('deck').querySelector(`.card:not(.back)`);
  if (card) {
    const dir = status === 'kept' ? 1 : -1;
    card.querySelector(`.stamp.${status === 'kept' ? 'keep' : 'trash'}`).style.opacity = 1;
    card.style.transition = 'transform .3s ease-in, opacity .3s';
    card.style.transform = `translate(${dir * window.innerWidth * 1.2}px, 40px) rotate(${dir * 28}deg)`;
    card.style.opacity = '0';
    card.querySelector('video')?.pause();
    const back = $('deck').querySelector('.card.back');
    if (back) back.classList.remove('back');
  }
  haptic(status === 'trash' ? 'medium' : 'light');

  swipe.history.push({ id: p.id });
  if (p.remote) setPcReview(p.remote.comp, p.remote.itemId, status);   // applied when you confirm
  else await setStatus(p, status);
  bumpToday(1);
  swipe.index++;

  if (!swipe.goalCelebrated && todayCount() >= settings.dailyGoal) {
    swipe.goalCelebrated = true;
    toast(`🎉 Daily goal of ${settings.dailyGoal} done! Keep going if you like.`);
    refreshNativeReminders();   // no reminder later today
  }
  await new Promise((r) => setTimeout(r, 220));
  renderDeck();
  deciding = false;
}

async function undo() {
  const last = swipe.history.pop();
  if (!last || deciding) return;
  const p = remoteItems.get(last.id) || photos.find((x) => x.id === last.id);
  if (!p) return;
  if (p.remote) setPcReview(p.remote.comp, p.remote.itemId, null);
  else await setStatus(p, 'pending');
  bumpToday(-1);
  swipe.index = Math.max(0, swipe.index - 1);
  swipe.queue[swipe.index] = p;
  renderDeck();
}

/* ---------- Full-size viewer ----------
   Works like the iPhone Photos app:
   - opens by growing out of the thumbnail you tapped and shrinks back into it when closed;
   - the picture fills a black screen; pinch or double-tap to zoom (up to the photo's real
     pixels), drag to look around, swipe sideways for the next one, swipe down to close,
     swipe up (or ⓘ) for details, tap to hide the controls;
   - a strip of thumbnails along the bottom to scrub through, glass buttons, the date on top;
   - videos get Photos' player: play / pause, a scrubber with times, and a sound button.
   Pictures sharpen in steps: thumbnail → screen size → 4096 px. */

const DETAIL_PX = 4096;
const pv = {
  p: null, fromSwipe: false, urls: [], list: [], i: 0, info: false, muted: false, closing: false,
  s: 1, tx: 0, ty: 0, w: 0, h: 0, max: 3,   // scale, position of the image's top-left, fitted size
};
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const PV_ICONS = {
  share: '<path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 10.5H7a2 2 0 0 0-2 2V19a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6.5a2 2 0 0 0-2-2h-1.5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r=".6" fill="currentColor"/>',
  trash: '<path d="M4 6.5h16M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7M6.5 6.5l.9 12.6c.1 1 .9 1.9 2 1.9h5.2c1.1 0 1.9-.9 2-1.9l.9-12.6"/><path d="M10 10.5v6.5M14 10.5v6.5"/>',
  keep: '<circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.7 2.7L16.2 9.5"/>',
  review: '<path d="M9 14.5L4.5 10 9 5.5"/><path d="M4.5 10H15a4.5 4.5 0 0 1 0 9h-3"/>',
};
const pvIcon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${PV_ICONS[name]}</svg>`;

async function detailUrl(p) {
  if (p.remote) return isVideo(p) ? null : remoteImage(p, 4096);
  if (NATIVE) {
    if (isVideo(p)) return null;
    try { return await nativeImage(p.id, DETAIL_PX); } catch { return null; }
  }
  const blob = await db.getBlob(p.id);   // website: the original file itself
  if (!blob) return null;
  const u = URL.createObjectURL(blob);
  pv.urls.push(u);
  return u;
}

function pvStageSize() { const r = $('pvStage').getBoundingClientRect(); return { W: r.width, H: r.height }; }

// Where a picture of natW × natH sits when fitted to the screen.
function pvFitRect(natW, natH) {
  const { W, H } = pvStageSize();
  const k = Math.min(W / natW, H / natH);
  return { left: (W - natW * k) / 2, top: (H - natH * k) / 2, width: natW * k, height: natH * k };
}

// Size the image to fit the screen; zoom happens on top of this with a transform.
function pvFit(natW, natH, animate = false) {
  const img = $('viewerImg');
  if (!natW || !natH) return;
  const r = pvFitRect(natW, natH);
  pv.w = r.width; pv.h = r.height;
  img.style.width = pv.w + 'px'; img.style.height = pv.h + 'px';
  pv.s = 1; pv.tx = r.left; pv.ty = r.top;
  pvApply(animate);
}

function pvSetMax(natW) {
  // Allow zooming until one photo pixel is bigger than one screen pixel, and at least 3x.
  pv.max = Math.max(3, (natW / pv.w) / (window.devicePixelRatio || 1) * 2);
}

function pvClamp() {
  const { W, H } = pvStageSize();
  const dw = pv.w * pv.s, dh = pv.h * pv.s;
  pv.tx = dw <= W ? (W - dw) / 2 : Math.min(0, Math.max(W - dw, pv.tx));
  pv.ty = dh <= H ? (H - dh) / 2 : Math.min(0, Math.max(H - dh, pv.ty));
}

function pvApply(animate, clamp = true) {
  const img = $('viewerImg');
  if (clamp) pvClamp();
  img.classList.toggle('settle', !!animate);
  img.style.transform = `translate3d(${pv.tx}px, ${pv.ty}px, 0) scale(${pv.s})`;
}

// Zoom to scale s keeping the screen point (x, y) still.
function pvZoomAt(s, x, y, animate) {
  s = Math.max(1, Math.min(pv.max, s));
  pv.tx = x - (x - pv.tx) * (s / pv.s);
  pv.ty = y - (y - pv.ty) * (s / pv.s);
  pv.s = s;
  pvApply(animate);
}

const pvShowingVideo = () => !$('viewerVideo').classList.contains('hidden');

function pvToggleChrome() {
  if (pv.info) { pvCloseInfo(); return; }
  $('viewer').classList.toggle('bare');
}

/* --- Opening and closing: the picture flies between its thumbnail and the full screen --- */

function pvFly(url, from, to) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'pv-fly';
    el.style.backgroundImage = `url("${url}")`;
    const place = (r) => Object.assign(el.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', borderRadius: r.radius || '0px' });
    place(from);
    document.body.append(el);
    el.getBoundingClientRect();
    el.classList.add('go');
    place(to);
    let done = false;
    const end = () => { if (!done) { done = true; resolve(el); } };
    el.addEventListener('transitionend', end, { once: true });
    setTimeout(end, 420);
  });
}

// The thumbnail (grid cell or swipe card) a photo should fly back into, if it's on screen.
function pvHome(p) {
  const id = CSS.escape(p.id);
  const el = pv.fromSwipe ? document.querySelector(`#deck .card[data-id="${id}"]:not(.back)`)
    : document.querySelector(`#grid .cell[data-id="${id}"]`);
  if (!el || el.closest('.hidden')) return null;
  const r = el.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight || !r.width) return null;
  if (pv.fromSwipe) {   // the card shows the whole picture: fly to where it sits inside the card
    const w = p.width, h = p.height;
    if (!w || !h) return null;
    const k = Math.min(r.width / w, r.height / h);
    return { left: r.left + (r.width - w * k) / 2, top: r.top + (r.height - h * k) / 2, width: w * k, height: h * k };
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height, radius: getComputedStyle(el).borderRadius };
}

// Where the picture is on screen right now (zoomed, dragged or playing).
function pvShownRect() {
  if (pvShowingVideo()) {
    const v = $('viewerVideo'), r = v.getBoundingClientRect();
    const vw = v.videoWidth || pv.p?.width, vh = v.videoHeight || pv.p?.height;
    if (!vw || !vh) return null;
    const k = Math.min(r.width / vw, r.height / vh);
    return { left: r.left + (r.width - vw * k) / 2, top: r.top + (r.height - vh * k) / 2, width: vw * k, height: vh * k };
  }
  if (!pv.w) return null;
  const st = $('pvStage').getBoundingClientRect();
  return { left: st.left + pv.tx, top: st.top + pv.ty, width: pv.w * pv.s, height: pv.h * pv.s };
}

/* --- Gestures --- */

function setupViewerGestures() {
  const stage = $('pvStage'), viewer = $('viewer');
  let mode = null, start = null, lastTap = 0, lastTapAt = null, tapTimer = null, moved = false;
  const pt = (t) => ({ x: t.clientX, y: t.clientY });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  stage.addEventListener('touchstart', (e) => {
    if (pv.closing) return;
    e.preventDefault();
    const ts = [...e.touches].map(pt);
    moved = false;
    if (pv.info) { mode = 'info'; start = { p: ts[0] }; return; }
    if (ts.length >= 2) {
      if (pvShowingVideo()) { mode = null; return; }
      mode = 'pinch';
      start = { d: dist(ts[0], ts[1]), m: mid(ts[0], ts[1]), s: pv.s, tx: pv.tx, ty: pv.ty };
    } else {
      mode = pv.s > 1.01 ? 'pan' : 'maybe-close';
      start = { p: ts[0], tx: pv.tx, ty: pv.ty, t: performance.now(), dx: 0, dy: 0 };
    }
  }, { passive: false });

  stage.addEventListener('touchmove', (e) => {
    if (!mode) return;
    e.preventDefault();
    const ts = [...e.touches].map(pt);
    if (mode === 'pinch' && ts.length >= 2) {
      moved = true;
      const m = mid(ts[0], ts[1]);
      const s = Math.max(0.6, Math.min(pv.max * 1.15, start.s * dist(ts[0], ts[1]) / start.d));
      // keep the point that was under the fingers under the fingers
      pv.tx = m.x - (start.m.x - start.tx) * (s / start.s);
      pv.ty = m.y - (start.m.y - start.ty) * (s / start.s);
      pv.s = s;
      pvApply(false, false);
      if (s > 1.05) loadDetail();
      return;
    }
    if (!ts.length) return;
    const dx = ts[0].x - start.p.x, dy = ts[0].y - start.p.y;
    if (Math.hypot(dx, dy) > 8) moved = true;
    if (mode === 'info') { start.dy = dy; return; }
    if (mode === 'pan') {
      pv.tx = start.tx + dx; pv.ty = start.ty + dy;
      pvApply(false);
      return;
    }
    if (mode !== 'maybe-close' || !moved) return;
    if (!start.axis) start.axis = Math.abs(dx) > Math.abs(dy) ? 'nav' : dy < 0 ? 'up' : 'close';
    start.dx = dx; start.dy = dy;
    if (start.axis === 'nav') {
      // Sideways: the photo follows the finger; past the first/last photo it resists.
      const atEnd = (dx < 0 && pv.i >= pv.list.length - 1) || (dx > 0 && pv.i <= 0);
      stage.style.transition = 'none';
      stage.style.transform = `translate3d(${atEnd ? dx * 0.3 : dx}px,0,0)`;
    } else if (start.axis === 'up') {
      stage.style.transition = 'none';
      stage.style.transform = `translate3d(0,${Math.max(-140, dy * 0.5)}px,0)`;
    } else {
      // Swipe down to close: the picture follows the finger, shrinks, and the black fades.
      const d = Math.max(0, dy);
      const k = Math.max(0.55, 1 - d / 900);
      viewer.style.backgroundColor = `rgba(0,0,0,${Math.max(0, 1 - d / 320)})`;
      viewer.classList.add('bare', 'dragging');
      if (pvShowingVideo()) {
        const v = $('viewerVideo');
        v.style.transition = 'none';
        v.style.transform = `translate3d(${dx}px,${d}px,0) scale(${k})`;
      } else {
        pv.s = k;
        pv.tx = start.tx + dx + pv.w * (1 - k) / 2;
        pv.ty = start.ty + d + pv.h * (1 - k) / 2;
        pvApply(false, false);
      }
    }
  }, { passive: false });

  stage.addEventListener('touchend', (e) => {
    if (!mode) return;
    if (e.touches.length) {   // one finger lifted mid-pinch: carry on panning with the other
      mode = pv.s > 1.01 ? 'pan' : 'maybe-close';
      start = { p: pt(e.touches[0]), tx: pv.tx, ty: pv.ty, t: performance.now(), dx: 0, dy: 0 };
      return;
    }
    const was = mode; mode = null;
    if (was === 'info') {
      if (!moved || start.dy > 30) pvCloseInfo();
      return;
    }
    if (was === 'pinch') {
      if (pv.s < 1) { pv.s = 1; }
      pvApply(true);
      return;
    }
    if (was === 'maybe-close' && moved && start.axis === 'nav') {
      const dx = start.dx;
      const dt = performance.now() - start.t;
      const dir = dx < 0 ? 1 : -1;
      const far = Math.abs(dx) > stage.clientWidth * 0.22 || (Math.abs(dx) > 40 && Math.abs(dx) / dt > 0.45);
      if (far && pv.list[pv.i + dir]) {
        stage.style.transition = 'transform .18s ease-in';
        stage.style.transform = `translate3d(${-dir * stage.clientWidth}px,0,0)`;
        setTimeout(() => pvGo(dir), 170);
      } else {
        stage.style.transition = 'transform .22s cubic-bezier(.2,.8,.2,1)';
        stage.style.transform = '';
      }
      return;
    }
    if (was === 'maybe-close' && moved && start.axis === 'up') {
      stage.style.transition = 'transform .22s cubic-bezier(.2,.8,.2,1)';
      stage.style.transform = '';
      if (start.dy < -50) pvOpenInfo();
      return;
    }
    if (was === 'maybe-close' && moved) {
      viewer.classList.remove('dragging');
      if (start.dy > 90) { closeViewer(); return; }
      viewer.style.backgroundColor = '';
      viewer.classList.remove('bare');
      if (pvShowingVideo()) {
        const v = $('viewerVideo');
        v.style.transition = 'transform .26s cubic-bezier(.2,.8,.2,1)';
        v.style.transform = '';
      } else { pv.s = 1; pv.tx = start.tx; pv.ty = start.ty; pvApply(true); }
      return;
    }
    if (moved) { pvApply(true); return; }
    if (pvShowingVideo()) { pvToggleChrome(); return; }   // videos: a tap shows / hides the player
    // A tap: two quick taps zoom, one tap shows/hides the controls.
    const now = performance.now(), at = start.p;
    if (now - lastTap < 300 && lastTapAt && dist(at, lastTapAt) < 40) {
      clearTimeout(tapTimer); lastTap = 0;
      if (pv.s > 1.01) { pv.s = 1; pvApply(true); }
      else { loadDetail(); pvZoomAt(Math.min(pv.max, 2.5), at.x, at.y, true); }
      return;
    }
    lastTap = now; lastTapAt = at;
    tapTimer = setTimeout(pvToggleChrome, 300);
  });

  // Computer: scroll wheel / trackpad pinch zooms at the pointer, double-click toggles, drag pans.
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (pvShowingVideo() || pv.info) return;
    loadDetail();
    pvZoomAt(pv.s * Math.exp(-e.deltaY / 300), e.clientX, e.clientY, false);
  }, { passive: false });
  stage.addEventListener('dblclick', (e) => {
    if (pvShowingVideo() || pv.info) return;
    if (pv.s > 1.01) { pv.s = 1; pvApply(true); } else { loadDetail(); pvZoomAt(2.5, e.clientX, e.clientY, true); }
  });
  let drag = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    if (pv.s <= 1.01) { drag = { click: true, x: e.clientX, y: e.clientY }; return; }
    drag = { x: e.clientX, y: e.clientY, tx: pv.tx, ty: pv.ty };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || drag.click) return;
    pv.tx = drag.tx + e.clientX - drag.x; pv.ty = drag.ty + e.clientY - drag.y; pvApply(false);
  });
  stage.addEventListener('pointerup', (e) => {
    // A mouse click (not a drag) on a video plays / pauses it, like Photos on a Mac.
    if (drag?.click && pvShowingVideo() && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) pvPlayPause();
    drag = null;
  });

  $('viewerClose').onclick = () => closeViewer();
  window.addEventListener('resize', () => {
    if (viewer.classList.contains('hidden')) return;
    const img = $('viewerImg');
    pvFit(img.naturalWidth || pv.p?.width, img.naturalHeight || pv.p?.height);
    if (pv.info) pvPlaceForInfo();
  });
  document.addEventListener('keydown', (e) => {
    if (viewer.classList.contains('hidden')) return;
    if (e.key === 'Escape') { if (pv.info) pvCloseInfo(); else closeViewer(); }
    else if (e.key === 'ArrowRight') pvGo(1);
    else if (e.key === 'ArrowLeft') pvGo(-1);
    else if (e.key === ' ' && pv.p && isVideo(pv.p)) { e.preventDefault(); pvPlayPause(); }
    else if (e.key === 'i') pv.info ? pvCloseInfo() : pvOpenInfo();
  });

  setupStrip();
  setupPlayer();
}

// Swap in a sharper picture without moving anything on screen.
function pvShow(url, token) {
  return new Promise((resolve) => {
    if (!url) return resolve(false);
    const probe = new Image();
    probe.onload = () => {
      if (token !== pv.token) return resolve(false);
      const img = $('viewerImg');
      const first = !pv.w;
      img.src = url;
      if (first) pvFit(probe.naturalWidth, probe.naturalHeight);
      pvSetMax(probe.naturalWidth);
      if (pv.info) pvPlaceForInfo();
      resolve(true);
    };
    probe.onerror = () => resolve(false);
    probe.src = url;
  });
}

let detailRequested = false;
async function loadDetail() {
  if (detailRequested || !pv.p || isVideo(pv.p)) return;
  detailRequested = true;
  const token = pv.token;
  const u = await detailUrl(pv.p);
  await pvShow(u, token);
}

// The viewer moves through a list: what's left to review (from the swipe view) or the
// photos in the current tab (Kept / Deleted). Swipe left for the next one, right for the previous.
// `from` is the thumbnail that was tapped; the picture grows out of it.
async function openViewer(p, { fromSwipe = false, readOnly = false, from = null, startAt = 0 } = {}) {
  pv.fromSwipe = fromSwipe;
  pv.startAt = { id: p.id, t: startAt };
  pv.readOnly = readOnly;
  pv.list = readOnly ? [p] : fromSwipe ? swipe.queue.slice(swipe.index) : [...gridList];
  pv.i = Math.max(0, pv.list.findIndex((x) => x.id === p.id));
  pv.cache = new Map();
  pv.info = false; pv.closing = false;
  const viewer = $('viewer');
  viewer.classList.remove('hidden', 'bare', 'info', 'leaving', 'dragging');
  viewer.style.backgroundColor = '';

  const fromEl = from?.querySelector?.('img') || from;
  const thumb = fromEl?.currentSrc || fromEl?.src || thumbUrlNow(p);
  const src = from?.getBoundingClientRect?.();
  if (!src || !src.width || !thumb || !p.width || !p.height || reducedMotion()) { pvLoad(0); return; }

  // Grow out of the thumbnail: the black fades in while the picture flies to its place.
  viewer.classList.add('hold', 'entering');
  viewer.getBoundingClientRect();
  pvLoad(0);
  viewer.classList.remove('entering');
  const to = pvFitRect(p.width, p.height);
  let r = { left: src.left, top: src.top, width: src.width, height: src.height, radius: getComputedStyle(fromEl).borderRadius };
  if (from.closest?.('.card')) {   // a swipe card shows the whole picture inside it
    const k = Math.min(src.width / p.width, src.height / p.height);
    r = { left: src.left + (src.width - p.width * k) / 2, top: src.top + (src.height - p.height * k) / 2, width: p.width * k, height: p.height * k };
  }
  const el = await pvFly(thumb, r, to);
  viewer.classList.remove('hold');
  pvFadeAway(el);
}

function pvFadeAway(el) {
  el.classList.remove('go');
  el.style.transition = 'opacity .16s';
  el.style.opacity = '0';
  setTimeout(() => el.remove(), 180);
}

// URL for a photo's screen-size picture, shared by the viewer and its neighbours.
function pvUrlFor(p) {
  if (pv.fromSwipe) return fullUrl(p);
  if (!pv.cache.has(p.id)) pv.cache.set(p.id, loadFull(p));
  return pv.cache.get(p.id);
}

// Title like Photos: "Today" / "Yesterday" / "Tuesday" / "12 March 2024", the time under it.
function pvTitle(p) {
  if (!p.taken) return { day: p.name || '', time: '' };
  const d = new Date(p.taken), now = new Date();
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(d)) / 864e5);
  const day = days === 0 ? 'Today' : days === 1 ? 'Yesterday'
    : days > 1 && days < 7 ? d.toLocaleDateString(undefined, { weekday: 'long' })
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return { day, time };
}

// Show pv.list[pv.i]. dir = +1 / -1 slides it in from the right / left.
async function pvLoad(dir) {
  const img = $('viewerImg'), vid = $('viewerVideo'), stage = $('pvStage');
  const p = pv.list[pv.i];
  if (!p) { closeViewer(); return; }
  pv.p = p; pv.token = Symbol('view'); pv.w = 0; pv.s = 1;
  detailRequested = false;
  const token = pv.token;
  vid.pause(); vid.removeAttribute('src'); vid.load();
  vid.style.transform = ''; vid.style.transition = '';
  img.removeAttribute('src'); img.style.transform = '';
  img.classList.remove('hidden'); vid.classList.add('hidden');
  $('pvLoading').classList.add('hidden');
  $('pvBigPlay').classList.add('hidden');

  const t = pvTitle(p);
  $('pvDay').textContent = t.day;
  $('pvTime').textContent = p.status === 'trash' && !pv.fromSwipe && !p.remote
    ? `${plural(daysLeft(p), 'day')} left` : t.time;
  pvActions(p);
  pvRenderStrip();
  $('pvPlayer').classList.toggle('hidden', !isVideo(p));
  pvSyncPlayer(true);
  if (pv.info) pvFillInfo();

  // Slide the new photo in from the side it came from.
  stage.style.transition = 'none';
  stage.style.transform = dir ? `translate3d(${dir * stage.clientWidth}px,0,0)` : '';
  if (dir) requestAnimationFrame(() => requestAnimationFrame(() => {
    stage.style.transition = 'transform .24s cubic-bezier(.2,.8,.2,1)';
    stage.style.transform = '';
  }));

  // Get the neighbours ready so the next swipe is instant.
  [pv.list[pv.i + 1], pv.list[pv.i - 1]].forEach((n) => { if (n && !isVideo(n)) pvUrlFor(n); });

  if (isVideo(p)) {
    // The still picture first, then the video takes its place (after a moment, so
    // scrubbing through the strip doesn't start loading every video it passes).
    // (iPhone thumbnails are square crops, so there the video simply appears.)
    if (p.width && p.height) pvFit(p.width, p.height);
    const poster = p.remote ? await remoteImage(p, 1024) : NATIVE ? null : thumbUrlNow(p);
    if (token !== pv.token) return;
    if (poster) await pvShow(poster, token);
    if (pv.scrubbing) await new Promise((r) => setTimeout(r, 250));
    if (token !== pv.token) return;
    // A big video on a computer waits for a tap on play, like the swipe cards do.
    if (p.remote && !remoteVideoCache.get(p.id)?.path && (p.size || 0) > AUTO_VIDEO) {
      $('pvBigPlay').classList.remove('hidden');
      return;
    }
    pvStartVideo(p, token, { auto: true });
    return;
  }
  // Sharpen in steps; each step replaces the picture in place.
  if (p.width && p.height) pvFit(p.width, p.height);
  // (iPhone thumbnails are square crops, so the app's first step there is the screen-size picture.)
  const thumb = NATIVE ? null : thumbUrlNow(p);
  if (thumb) await pvShow(thumb, token);
  await pvShow(await pvUrlFor(p), token);
  if (token === pv.token) loadDetail();
}

async function pvStartVideo(p, token = pv.token, { auto = false } = {}) {
  const img = $('viewerImg'), vid = $('viewerVideo'), loading = $('pvLoading');
  $('pvBigPlay').classList.add('hidden');
  loading.classList.remove('hidden');
  loading.querySelector('span').textContent = '';
  let u;
  if (p.remote) {
    u = await remoteVideo(p, {
      ask: !auto || (p.size || 0) > AUTO_VIDEO,
      onProgress: (f) => { if (token === pv.token) loading.querySelector('span').textContent = `${Math.round(f * 100)}%`; },
    });
  } else u = await pvUrlFor(p);
  if (token !== pv.token) return;
  loading.classList.add('hidden');
  if (!u) { if (p.remote) $('pvBigPlay').classList.remove('hidden'); return; }
  vid.poster = img.getAttribute('src') || '';
  vid.src = u;
  vid.muted = pv.muted;
  if (pv.startAt?.id === p.id && pv.startAt.t > 0.3) {
    const t = pv.startAt.t;
    vid.addEventListener('loadedmetadata', () => { try { vid.currentTime = t; } catch {} }, { once: true });
  }
  pv.startAt = null;
  vid.classList.remove('hidden'); img.classList.add('hidden');
  vid.play().catch(() => {
    // Some browsers only start videos silently on their own; start muted rather than not at all.
    vid.muted = true;
    vid.play().catch(() => {});
    pvSyncPlayer();
  });
}

// Move to the next (+1) or previous (-1) photo. Returns false at either end.
function pvGo(dir) {
  const j = pv.i + dir;
  if (j < 0 || j >= pv.list.length) return false;
  pv.i = j;
  pvLoad(dir);
  return true;
}

// After acting on the photo on screen: drop it from the list and show the next one.
function pvAfterAction() {
  pv.list.splice(pv.i, 1);
  if (!pv.list.length) { closeViewer(); return; }
  if (pv.i >= pv.list.length) pv.i = pv.list.length - 1;
  pvLoad(1);
}

// The swipe deck always shows the photo the viewer was on.
function pvSyncDeck() {
  if (!pv.fromSwipe || !pv.p) return;
  const at = swipe.queue.indexOf(pv.p, swipe.index);
  if (at > swipe.index) {
    swipe.queue.splice(at, 1);
    swipe.queue.splice(swipe.index, 0, pv.p);
    renderDeck();
  }
}

/* --- Bottom toolbar: Share on the left, a glass pill in the middle, Delete on the right --- */

function pvActions(p) {
  const bar = $('viewerActions');
  bar.textContent = '';
  const make = ({ icon, text, label, cls = '', fn, after = true }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pv-btn ' + cls + (text ? ' text' : '');
    b.setAttribute('aria-label', label || text);
    b.innerHTML = icon ? pvIcon(icon) : '';
    if (text) b.append(text);
    b.onclick = async () => {
      if (b.disabled) return;
      if (!after) { fn(); return; }
      b.disabled = true;
      await fn();
      if (!pv.fromSwipe) render();
      pvAfterAction();
    };
    return b;
  };
  const info = make({ icon: 'info', label: 'Info', fn: () => (pv.info ? pvCloseInfo() : pvOpenInfo()), after: false });
  const share = p.remote ? null : make({ icon: 'share', label: 'Share', fn: () => openShare([p]), after: false });
  let left = share, mid = [info], right = null;

  if (pv.readOnly) {
    // just looking
  } else if (p.remote && !pv.fromSwipe) {
    right = make({ icon: 'trash', label: `Move to ${binName(p.remote.comp)} on ${p.remote.comp.name}`, cls: 'red', fn: async () => { await deleteMixed([p], { confirmFirst: false }); } });
  } else if (pv.fromSwipe) {
    const decideHere = (status) => async () => { pvSyncDeck(); await decide(status); };
    mid = [make({ icon: 'keep', label: 'Keep', cls: 'green', fn: decideHere('kept') }), info];
    right = make({ icon: 'trash', label: 'Delete', cls: 'red', fn: decideHere('trash') });
  } else if (p.status === 'trash') {
    left = make({ text: 'Delete', label: NATIVE ? 'Delete from phone now' : 'Delete forever', cls: 'red', fn: async () => {
      if (await removeForever([p.id])) deletedToast(`Deleted ${itemWord(1, [p])}`);
      else toast('Not deleted');
    } });
    right = make({ text: 'Recover', label: 'Recover: move back to Kept', cls: 'accent', fn: () => setStatus(p, 'kept') });
  } else if (p.status === 'pending') {
    mid = [make({ icon: 'keep', label: 'Keep', cls: 'green', fn: async () => { await setStatus(p, 'kept'); bumpToday(1); } }), info];
    right = make({ icon: 'trash', label: 'Delete', cls: 'red', fn: async () => { await setStatus(p, 'trash'); bumpToday(1); } });
  } else {
    mid = [make({ icon: 'review', label: 'Back to To review', fn: () => setStatus(p, 'pending') }), info];
    right = make({ icon: 'trash', label: 'Move to Deleted', cls: 'red', fn: () => setStatus(p, 'trash') });
  }
  const slot = (b) => b || Object.assign(document.createElement('span'), { className: 'pv-slot' });
  const pill = document.createElement('div');
  pill.className = 'pv-pill';
  pill.append(...mid);
  bar.append(slot(left), pill, slot(right));
  $('viewerSimilar').classList.toggle('hidden', !NATIVE || !!p.remote);
}

/* --- Thumbnail strip: tap one to jump to it, or drag along it to scrub --- */

const STRIP_STEP = 32;    // each thumbnail, plus its 1px gap
function pvRenderStrip() {
  const strip = $('pvStrip');
  strip.classList.toggle('hidden', pv.list.length < 2);
  if (pv.list.length < 2) return;
  const a = Math.max(0, pv.i - 30), b = Math.min(pv.list.length, pv.i + 31);
  const row = document.createElement('div');
  row.className = 'pv-strip-row';
  for (let j = a; j < b; j++) {
    const q = pv.list[j];
    const t = document.createElement('div');
    t.className = 'pv-th' + (j === pv.i ? ' cur' : '') + (isVideo(q) ? ' vid' : '');
    t.dataset.j = j;
    const u = thumbUrlNow(q);
    if (u) t.style.backgroundImage = `url("${u}")`;
    else loadThumb(q).then((u2) => { if (u2) t.style.backgroundImage = `url("${u2}")`; });
    row.append(t);
  }
  // Keep the current one in the middle of the screen.
  row.style.transform = `translateX(${-((pv.i - a) * STRIP_STEP + 4 + 32)}px)`;
  strip.replaceChildren(row);
}

function setupStrip() {
  const strip = $('pvStrip');
  let sd = null;
  strip.addEventListener('pointerdown', (e) => {
    sd = { x: e.clientX, i: pv.i, moved: false };
    pv.scrubbing = true;
    strip.setPointerCapture(e.pointerId);
  });
  strip.addEventListener('pointermove', (e) => {
    if (!sd) return;
    const dx = e.clientX - sd.x;
    if (Math.abs(dx) > 4) sd.moved = true;
    const j = Math.max(0, Math.min(pv.list.length - 1, sd.i - Math.round(dx / STRIP_STEP)));
    if (j !== pv.i) { pv.i = j; pvLoad(0); }
  });
  const up = (e) => {
    if (!sd) return;
    if (!sd.moved) {
      const t = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pv-th');
      const j = t ? +t.dataset.j : pv.i;
      if (j !== pv.i) { pv.i = j; pvLoad(0); }
    }
    sd = null;
    pv.scrubbing = false;
  };
  strip.addEventListener('pointerup', up);
  strip.addEventListener('pointercancel', () => { sd = null; pv.scrubbing = false; });
}

/* --- Video player: play / pause, scrubber with times, sound --- */

function fmtClock(s) {
  s = Math.max(0, Math.round(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function pvSyncPlayer(reset = false) {
  const v = $('viewerVideo');
  const d = (isFinite(v.duration) && v.duration) || pv.p?.duration || 0;
  const t = reset ? 0 : v.currentTime || 0;
  $('pvFill').style.transform = `scaleX(${d ? Math.min(1, t / d) : 0})`;
  $('pvKnob').style.left = `${d ? Math.min(100, (t / d) * 100) : 0}%`;
  $('pvCur').textContent = fmtClock(t);
  $('pvRem').textContent = '-' + fmtClock(d - t);
  const playing = !reset && !v.paused && !v.ended && !!v.getAttribute('src');
  $('pvPlay').classList.toggle('playing', playing);
  $('pvPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('pvMute').classList.toggle('muted', v.muted || pv.muted);
  $('pvMute').setAttribute('aria-label', v.muted ? 'Turn sound on' : 'Turn sound off');
}

function pvPlayPause() {
  const v = $('viewerVideo');
  if (!pv.p || !isVideo(pv.p)) return;
  if (!v.getAttribute('src')) { pvStartVideo(pv.p); return; }
  if (v.ended) v.currentTime = 0;
  if (v.paused) v.play().catch(() => {}); else v.pause();
}

function setupPlayer() {
  const v = $('viewerVideo'), track = $('pvTrack');
  let raf = 0;
  const tick = () => { pvSyncPlayer(); raf = !v.paused && !v.ended ? requestAnimationFrame(tick) : 0; };
  ['play', 'playing'].forEach((ev) => v.addEventListener(ev, () => { if (!raf) raf = requestAnimationFrame(tick); }));
  ['pause', 'ended', 'loadedmetadata', 'volumechange', 'seeked', 'emptied'].forEach((ev) => v.addEventListener(ev, () => pvSyncPlayer()));
  v.addEventListener('ended', () => $('viewer').classList.remove('bare'));   // controls come back at the end

  $('pvPlay').onclick = pvPlayPause;
  $('pvBigPlay').onclick = () => pv.p && pvStartVideo(pv.p);
  $('pvMute').onclick = () => {
    pv.muted = !v.muted;
    v.muted = pv.muted;
    pvSyncPlayer();
  };

  // Drag along the scrubber to move through the video; it plays on from there.
  let sc = null;
  const seekTo = (x) => {
    const r = track.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (x - r.left) / r.width));
    if (isFinite(v.duration) && v.duration) {
      const t = f * v.duration;
      if (v.fastSeek && sc?.moving) v.fastSeek(t); else v.currentTime = t;
    }
    pvSyncPlayer();
  };
  track.addEventListener('pointerdown', (e) => {
    if (!v.getAttribute('src')) return;
    sc = { playing: !v.paused && !v.ended, moving: false };
    v.pause();
    track.classList.add('drag');
    track.setPointerCapture(e.pointerId);
    seekTo(e.clientX);
  });
  track.addEventListener('pointermove', (e) => { if (sc) { sc.moving = true; seekTo(e.clientX); } });
  const end = (e) => {
    if (!sc) return;
    sc.moving = false;
    seekTo(e.clientX);
    if (sc.playing) v.play().catch(() => {});
    track.classList.remove('drag');
    sc = null;
  };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
}

/* --- Info: swipe up (or ⓘ) and the picture moves up to make room for the details --- */

function pvFillInfo() {
  const p = pv.p;
  if (!p) return;
  const body = $('pvInfoBody');
  const d = p.taken ? new Date(p.taken) : null;
  const when = d ? d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    + ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : 'Date unknown';
  const mp = p.width && p.height ? Math.round((p.width * p.height) / 1e6) : 0;
  const rows = [
    [isVideo(p) ? 'Video' : 'Photo', [isVideo(p) && p.duration ? fmtDuration(p.duration) : '', p.screenshot ? 'Screenshot' : ''].filter(Boolean).join(' · ')],
    ['Size', [p.width && p.height ? `${p.width} × ${p.height}` : '', mp && !isVideo(p) ? `${mp} MP` : '', fmtBytes(p.size)].filter(Boolean).join(' · ')],
    ['Where', p.remote ? `On ${p.remote.comp.name}` : NATIVE ? 'On this phone' : 'In this browser'],
  ];
  if (!p.remote) {
    const st = p.status === 'trash' ? `Deleted ${fmtDate(p.trashedAt)} · ${plural(daysLeft(p), 'day')} left`
      : p.status === 'kept' ? `Kept ${fmtDate(p.reviewedAt)}` : 'Not reviewed yet';
    rows.push(['Status', st]);
  }
  body.innerHTML = `<b class="pv-when"></b><small class="pv-name"></small><dl></dl><div class="pv-info-actions"></div>`;
  body.querySelector('.pv-when').textContent = when;
  body.querySelector('.pv-name').textContent = p.name || '';
  const dl = body.querySelector('dl');
  rows.filter((r) => r[1]).forEach(([k, val]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = val;
    dl.append(dt, dd);
  });
  const acts = body.querySelector('.pv-info-actions');
  const act = (label, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label;
    b.onclick = fn;
    acts.append(b);
  };
  if (!pv.readOnly && !pv.fromSwipe && !p.remote && p.status !== 'pending') {
    act('Back to To review', async () => { pvCloseInfo(); await setStatus(p, 'pending'); render(); pvAfterAction(); });
  }
  if (NATIVE && !p.remote && !isVideo(p)) act('Find similar photos', () => { pvCloseInfo(); showSimilar(p); });
}

// Fit the picture into the space above the info sheet.
function pvPlaceForInfo() {
  const sheet = $('pvInfo'), { W, H } = pvStageSize();
  const top = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-top')) || 0;
  const avail = Math.max(120, H - sheet.offsetHeight - top - 64);
  const y0 = top + 56;
  if (pvShowingVideo()) {
    const v = $('viewerVideo');
    const vw = v.videoWidth || pv.p?.width || 16, vh = v.videoHeight || pv.p?.height || 9;
    const ch = Math.min(H, W * vh / vw);
    const k = Math.min(1, avail / ch);
    v.style.transition = 'transform .3s cubic-bezier(.2,.8,.2,1)';
    v.style.transform = `translate3d(0,${y0 + avail / 2 - H / 2}px,0) scale(${k})`;
    return;
  }
  if (!pv.w) return;
  const k = Math.min(1, avail / pv.h);
  pv.s = k;
  pv.tx = (W - pv.w * k) / 2;
  pv.ty = y0 + (avail - pv.h * k) / 2;
  pvApply(true, false);
}

function pvOpenInfo() {
  if (!pv.p || pv.info) return;
  pv.info = true;
  pvFillInfo();
  const viewer = $('viewer');
  viewer.classList.remove('bare');
  viewer.classList.add('info');
  requestAnimationFrame(pvPlaceForInfo);
}

function pvCloseInfo() {
  if (!pv.info) return;
  pv.info = false;
  $('viewer').classList.remove('info');
  if (pvShowingVideo()) {
    const v = $('viewerVideo');
    v.style.transition = 'transform .3s cubic-bezier(.2,.8,.2,1)';
    v.style.transform = '';
  } else if (pv.w) { pv.s = 1; pvApply(true); }
}

/* --- Closing: shrink back into the thumbnail if it's on screen, otherwise fade --- */

async function closeViewer() {
  const viewer = $('viewer');
  if (viewer.classList.contains('hidden') || pv.closing) return;
  pv.closing = true;
  pvSyncDeck();   // closing from the swipe view lands on the photo you were looking at
  const p = pv.p;
  const shown = p && pvShownRect();
  const img = $('viewerImg'), vid = $('viewerVideo');
  const url = pvShowingVideo() ? (vid.poster || thumbUrlNow(p)) : (img.currentSrc || img.src);
  const home = p && !reducedMotion() ? pvHome(p) : null;
  vid.pause();
  if (shown && url && home) {
    viewer.classList.add('hold', 'leaving');
    const el = await pvFly(url, shown, home);
    pvTeardown();
    pvFadeAway(el);
    return;
  }
  if (!reducedMotion()) {
    viewer.classList.add('leaving');
    await new Promise((r) => setTimeout(r, 200));
  }
  pvTeardown();
}

function pvTeardown() {
  const viewer = $('viewer');
  if (pv.fromSwipe) $('deck').querySelector('.card:not(.back) video')?.play().catch(() => {});
  viewer.classList.add('hidden');
  viewer.classList.remove('hold', 'leaving', 'info', 'dragging', 'bare');
  viewer.style.backgroundColor = '';
  $('pvStage').style.transform = '';
  pv.token = null; pv.p = null; pv.info = false; pv.closing = false;
  if (!pv.fromSwipe) pv.cache?.forEach((u) => Promise.resolve(u).then((x) => { if (x?.startsWith('blob:')) URL.revokeObjectURL(x); }));
  pv.cache = new Map();
  const vid = $('viewerVideo');
  vid.pause(); vid.removeAttribute('src'); vid.removeAttribute('poster'); vid.load();
  vid.style.transform = '';
  $('viewerImg').removeAttribute('src');
  $('pvStrip').textContent = '';
  pv.urls.forEach((u) => URL.revokeObjectURL(u));
  pv.urls = [];
}

/* ---------- Reminders ---------- */

// Native app: a real daily local notification.
// One notification per day for the next REMINDER_DAYS days. Re-planned every time
// the app opens, so today's is skipped once the goal is done, and the text
// says how many are waiting. (A plain repeating reminder can't do either.)
const REMINDER_DAYS = 21;
const reminderIds = () => [REMINDER_ID, ...Array.from({ length: REMINDER_DAYS }, (_, i) => REMINDER_ID + 1 + i)];

async function cancelNativeReminders() {
  await Notify.cancel({ notifications: reminderIds().map((id) => ({ id })) }).catch(() => {});
  await Lib.cancelBusyCheck().catch(() => {});
}

function reminderText(isToday) {
  const waiting = byStatus('pending').length;
  const left = Math.max(0, settings.dailyGoal - (isToday ? todayCount() : 0));
  if (!waiting) return 'Time to clean up — new photos are waiting to be reviewed.';
  if (waiting <= left) return `${waiting.toLocaleString()} ${waiting === 1 ? 'photo' : 'photos'} left to review — finish them off today.`;
  return `Swipe through ${left || settings.dailyGoal} photos today · ${waiting.toLocaleString()} waiting to review.`;
}

// ask = may show the permission prompt. Returns true if reminders are scheduled.
async function scheduleNativeReminder({ ask = true } = {}) {
  let perm = await Notify.checkPermissions().catch(() => ({ display: 'denied' }));
  if (perm.display !== 'granted' && ask) perm = await Notify.requestPermissions();
  if (perm.display !== 'granted') {
    if (ask) toast('Notifications are off — allow them in Settings');
    return false;
  }
  await cancelNativeReminders();
  const [hour, minute] = settings.reminderTime.split(':').map(Number);
  if (settings.reminderMode === 'busy') {
    // The phone itself checks at this time each day and only notifies on busy days.
    await Lib.scheduleBusyCheck({ hour, minute, threshold: settings.busyThreshold });
    return true;
  }
  const now = new Date();
  const goalDone = todayCount() >= settings.dailyGoal;
  const list = [];
  for (let i = 0; i < REMINDER_DAYS; i++) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hour, minute, 0, 0);
    if (at <= now || (i === 0 && goalDone)) continue;
    list.push({
      id: REMINDER_ID + 1 + i,
      title: 'Swipe Clean 🧹',
      body: reminderText(i === 0),
      schedule: { at, allowWhileIdle: true },
      // A daily nudge doesn't need to-the-second timing; without this, Android
      // asks for the extra "Alarms & reminders" permission.
      isExactNotification: false,
    });
  }
  if (list.length) {
    await Notify.schedule({ notifications: list });
    // iOS: the plugin schedules them without a sound; give them the normal alert sound.
    if (IOS) await Lib.soundOnReminders().catch(() => {});
  }
  return true;
}

// Keep the planned reminders fresh (quietly — never shows a prompt).
async function refreshNativeReminders() {
  if (!NATIVE || !settings.reminderOn) return;
  settings.reminderOn = await scheduleNativeReminder({ ask: false }).catch(() => settings.reminderOn);
  saveSettings();
  updateReminderButton();
}

// Website: a repeating calendar event (works without notifications support).
function downloadReminder() {
  const [hh, mm] = settings.reminderTime.split(':').map(Number);
  const start = new Date();
  start.setHours(hh, mm, 0, 0);
  if (start < new Date()) start.setDate(start.getDate() + 1);
  const p = (n) => String(n).padStart(2, '0');
  const local = (d) => `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}00`;
  const end = new Date(start.getTime() + 15 * 60 * 1000);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const url = location.href.split('#')[0];
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SwipeClean//EN', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:swipeclean-daily-${Date.now()}@swipeclean`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${local(start)}`,
    `DTEND:${local(end)}`,
    'RRULE:FREQ=DAILY',
    `SUMMARY:🧹 Swipe Clean: review ${settings.dailyGoal} photos`,
    `DESCRIPTION:Time for today's photo cleanup. Open Swipe Clean: ${url}`,
    `URL:${url}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Swipe Clean reminder', 'TRIGGER:PT0M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const blob = new Blob([ics], { type: 'text/calendar' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'swipe-clean-reminder.ics';
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast('Open the file and tap “Add” to set your daily reminder');
}

async function onReminderButton() {
  settings.reminderTime = $('setTime').value || settings.reminderTime;
  if (NATIVE) {
    settings.reminderMode = $('setMode').value === 'busy' ? 'busy' : 'daily';
    settings.busyThreshold = Math.max(1, parseInt($('setBusy').value, 10) || DEFAULTS.busyThreshold);
    settings.reminderOn = await scheduleNativeReminder();
    saveSettings();
    updateReminderButton();
    if (settings.reminderOn) {
      toast(settings.reminderMode === 'busy'
        ? `At ${settings.reminderTime} you'll be reminded only if you took ${settings.busyThreshold}+ photos`
        : `Daily reminder set for ${settings.reminderTime}`);
    }
  } else {
    saveSettings();
    downloadReminder();
  }
}

function updateReminderButton() {
  if (!NATIVE) return;
  $('reminderBtn').textContent = settings.reminderOn ? '🔔 Reminder is on — tap to update' : '🔔 Turn on reminder';
  $('reminderNote').textContent = reminderNoteText(settings.reminderMode, settings.busyThreshold);
}

function reminderNoteText(mode, n) {
  return mode === 'busy'
    ? `At this time each day the app counts the photos you took in the last 24 hours and only notifies you if there are ${n} or more.${IOS ? ' iPhone decides exactly when the app may check, so it can come a bit later than this time.' : ''}`
    : 'A notification at this time every day (skipped once you’ve hit your daily goal).';
}

// Website extra nudge: a notification when the app is opened later in the day.
function maybeNotify() {
  if (NATIVE || !('Notification' in window) || Notification.permission !== 'granted') return;
  const [hh, mm] = settings.reminderTime.split(':').map(Number);
  const now = new Date();
  const due = new Date(); due.setHours(hh, mm, 0, 0);
  const key = `notified-${dayKey()}`;
  if (now >= due && todayCount() < settings.dailyGoal && byStatus('pending').length && !localStorage.getItem(key)) {
    localStorage.setItem(key, '1');
    navigator.serviceWorker?.ready.then((reg) =>
      reg.showNotification('Swipe Clean', {
        body: `${settings.dailyGoal - todayCount()} photos left for today's goal.`,
        icon: 'icons/icon-192.png', tag: 'daily',
      })
    ).catch(() => {});
  }
}

/* ---------- Settings sheet ---------- */

function openSettings() {
  $('setGoal').value = settings.dailyGoal;
  $('setDays').value = settings.retentionDays;
  $('setTime').value = settings.reminderTime;
  $('setMode').value = settings.reminderMode;
  $('setBusy').value = settings.busyThreshold;
  showModeFields();
  const total = Object.values(stats).reduce((a, b) => a + b, 0);
  $('statsBox').innerHTML = `
    <div class="stat"><b>${total}</b><span>reviewed all-time</span></div>
    <div class="stat"><b>${streak()}</b><span>day streak</span></div>
    <div class="stat"><b>${fmtBytes(freed()) || '0 MB'}</b><span>space freed</span></div>`;
  $('notifyBtn').classList.toggle('hidden', NATIVE || !('Notification' in window) || Notification.permission !== 'default');
  updateReminderButton();
  $('settings').classList.remove('hidden');
}

function showModeFields() {
  const busy = $('setMode').value === 'busy';
  $('busyField').classList.toggle('hidden', !busy);
  $('timeLabel').textContent = busy ? 'Check at this time' : 'Daily reminder time';
  if (NATIVE) $('reminderNote').textContent = reminderNoteText($('setMode').value, parseInt($('setBusy').value, 10) || DEFAULTS.busyThreshold);
}

async function saveSettingsForm(e) {
  e.preventDefault();
  const oldTime = settings.reminderTime, oldGoal = settings.dailyGoal;
  const oldMode = settings.reminderMode, oldBusy = settings.busyThreshold;
  if (NATIVE) {
    settings.reminderMode = $('setMode').value === 'busy' ? 'busy' : 'daily';
    settings.busyThreshold = Math.max(1, parseInt($('setBusy').value, 10) || DEFAULTS.busyThreshold);
  }
  const modeChanged = oldMode !== settings.reminderMode || oldBusy !== settings.busyThreshold;
  settings.dailyGoal = Math.max(1, parseInt($('setGoal').value, 10) || DEFAULTS.dailyGoal);
  settings.retentionDays = Math.max(0, parseInt($('setDays').value, 10) || 0);
  settings.reminderTime = $('setTime').value || DEFAULTS.reminderTime;
  saveSettings();
  if (NATIVE && (modeChanged || (settings.reminderOn && (oldTime !== settings.reminderTime || oldGoal !== settings.dailyGoal)))) {
    settings.reminderOn = await scheduleNativeReminder({ ask: true }).catch(() => settings.reminderOn);
    saveSettings();
  }
  $('settings').classList.add('hidden');
  render();
  const n = await purgeExpired({ force: true });
  render();
  toast(n ? `Saved · ${plural(n, 'expired photo')} deleted` : 'Saved');
}

/* ---------- Share & install ---------- */

async function shareApp() {
  const url = NATIVE ? SITE_URL : location.href.split('#')[0];
  const data = { title: 'Swipe Clean', text: 'Clean up your photo library by swiping — right to keep, left to delete.', url };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(url); toast('Link copied — send it to anyone'); }
  } catch { /* user cancelled */ }
}

// The companion is installed on the computer, not the phone, so send its download page there
// (AirDrop, Messages, email, or copy the link).
const COMPANION_URL = `${SITE_URL}#companion`;
async function shareCompanionLink() {
  const data = { title: 'Swipe Clean Companion', text: 'Download Swipe Clean Companion for your Mac or Windows PC:', url: COMPANION_URL };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(COMPANION_URL); toast('Link copied. Open it on your computer'); }
  } catch { /* cancelled */ }
}

let installEvent = null;
function setupInstallHint() {
  if (NATIVE) return;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone || localStorage.getItem('installDismissed')) return;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (/android/i.test(navigator.userAgent)) {
    // The Android app reads the whole library and really deletes photos.
    $('installText').innerHTML = '<a href="../SwipeClean.apk" download>Get the Android app</a> — it deletes photos from your phone';
    $('installBtn').classList.add('hidden');
    $('installHint').classList.remove('hidden');
    return;
  }
  if (ios) {
    $('installText').innerHTML = 'Install: tap <b>Share</b> → <b>Add to Home Screen</b>';
    $('installBtn').classList.add('hidden');
    $('installHint').classList.remove('hidden');
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
    $('installText').textContent = 'Install Swipe Clean on your home screen';
    $('installBtn').classList.remove('hidden');
    $('installHint').classList.remove('hidden');
  });
}

/* ---------- Toast ---------- */

let toastTimer;
function toast(msg, action) {
  const t = $('toast');
  t.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => { t.classList.add('hidden'); action.fn(); };
    t.append(b);
  }
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), action ? 6000 : 3200);
}

// iPhone: deleted items sit in Photos' "Recently Deleted" for 30 days. Apps can't
// empty it, so offer a shortcut to the Photos app.
async function openPhotosApp() {
  let opened = false;
  try { ({ opened } = await Lib.openPhotosApp()); } catch { /* ignore */ }
  if (!opened) toast('Open Photos → Collections → Utilities → Recently Deleted');
}
function deletedToast(msg) {
  toast(msg, IOS ? { label: 'Empty in Photos', fn: openPhotosApp } : null);
}

/* ---------- Wire up ---------- */

function bind() {
  setupEdgeBack();
  setupTabSwipe();
  $('addBtn').onclick = () => $('fileInput').click();
  $('fileInput').onchange = async (e) => { await importFiles(e.target.files); e.target.value = ''; };
  $('startBtn').onclick = () => openSwiper();
  document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

  $('grid').addEventListener('click', (e) => {
    const cell = e.target.closest('.cell');
    if (!cell) return;
    const p = remoteItems.get(cell.dataset.id) || photos.find((x) => x.id === cell.dataset.id);
    if (!p) return;
    if (sel.suppressClick) { sel.suppressClick = false; return; }
    if (sel.on) { toggleSelected(p.id); haptic('select'); return; }
    if (view?.kind === 'remote') openSwiper(p.id, view.comp);
    else if (view) openViewer(p, { from: cell });
    else if (p.status === 'pending') openSwiper(p.id);
    else openViewer(p, { from: cell });
  });

  $('swiperClose').onclick = () => closeSwiper();
  $('btnKeep').onclick = () => decide('kept');
  $('btnTrash').onclick = () => decide('trash');
  $('btnUndo').onclick = undo;
  $('swiperShare').onclick = () => {
    const p = swipe.queue[swipe.index];
    if (p && !p.remote) openShare([p]);
  };
  window.addEventListener('popstate', () => { closeSwiper(true); closePairs(true, { ask: false }); });
  $('pairsClose').onclick = () => closePairs();
  $('pairsUndo').onclick = undoPair;
  document.addEventListener('keydown', (e) => {
    if ($('swiper').classList.contains('hidden')) return;
    if (e.key === 'ArrowRight') decide('kept');
    else if (e.key === 'ArrowLeft') decide('trash');
    else if (e.key === 'Escape') closeSwiper();
    else if ((e.metaKey || e.ctrlKey) && e.key === 'z') undo();
  });

  setupViewerGestures();
  setupSelection();
  setupFindAndShare();
  setupComputers();

  $('restoreAllBtn').onclick = async () => {
    const list = byStatus('trash');
    for (const p of list) await setStatus(p, 'kept');
    render();
    toast(`Restored ${itemWord(list.length, list)}`);
  };
  $('emptyTrashBtn').onclick = async () => {
    const list = byStatus('trash');
    const ids = list.map((p) => p.id);
    if (!ids.length) return;
    if (!NATIVE && !confirm(`Remove ${itemWord(ids.length, list)} for good? This can't be undone.`)) return;
    const ok = await removeForever(ids);
    render();
    if (ok) deletedToast(`Deleted ${itemWord(ids.length, list)}`); else toast('Not deleted');
  };
  $('expiredBtn').onclick = async () => {
    const n = await purgeExpired({ force: true });
    render();
    if (n) deletedToast(`Deleted ${plural(n, 'item')} from your phone`);
  };

  $('settingsBtn').onclick = openSettings;
  $('settingsClose').onclick = () => $('settings').classList.add('hidden');
  $('settings').addEventListener('click', (e) => { if (e.target.id === 'settings') $('settings').classList.add('hidden'); });
  $('settingsForm').onsubmit = saveSettingsForm;
  $('reminderBtn').onclick = onReminderButton;
  $('setMode').onchange = showModeFields;
  $('setBusy').oninput = showModeFields;
  // iPhone: tapping the styled time field didn't open the time wheel. Open it ourselves.
  $('setTime').addEventListener('click', (e) => {
    try { e.currentTarget.showPicker?.(); } catch { /* not supported: focus is enough */ }
  });
  $('notifyBtn').onclick = async () => {
    const r = await Notification.requestPermission();
    $('notifyBtn').classList.add('hidden');
    toast(r === 'granted' ? 'Notifications on' : 'Notifications blocked');
  };
  $('resetBtn').onclick = async () => {
    const msg = NATIVE
      ? 'Reset all progress? Every photo goes back to To review. Nothing is deleted from your phone.'
      : 'Remove all photos and progress from Swipe Clean? (Your phone\'s photo library is not touched.)';
    if (!confirm(msg)) return;
    await db.deletePhotos((await db.getAllMeta()).map((r) => r.id));
    localStorage.clear();
    if (NATIVE) await cancelNativeReminders();
    location.reload();
  };

  $('shareBtn').onclick = shareApp;
  $('openPhotosBtn').onclick = openPhotosApp;
  $('installBtn').onclick = async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice;
    installEvent = null;
    $('installHint').classList.add('hidden');
  };
  $('installDismiss').onclick = () => { localStorage.setItem('installDismissed', '1'); $('installHint').classList.add('hidden'); };

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    if (NATIVE && $('swiper').classList.contains('hidden')) {
      await syncNativeLibrary();   // pick up new photos / ones deleted elsewhere
      render();
    }
    if (await purgeExpired()) render(); else renderCounts();
    maybeNotify();
    refreshNativeReminders();
  });
}

// Phone completely full: say why progress isn't saved, and point at what frees space fastest.
function showFullBanner() {
  if (!NATIVE) return;
  $('fullText').innerHTML = IOS
    ? '<b>Your iPhone is full.</b> Swipe Clean can’t save your progress until there’s a little space. Delete a few big videos, then empty <b>Recently Deleted</b> in Photos to free the space.'
    : '<b>Your phone is full.</b> Swipe Clean can’t save your progress until there’s a little space. Delete a few big videos first.';
  $('fullBar').classList.remove('hidden');
}

function setupSort() {
  $('fullBtn').onclick = () => {
    settings.sortOrder = 'largest';
    saveSettings();
    setTab('pending');
    renderGrid();
  };
  const sel = $('sortSelect');
  sel.innerHTML = Object.entries(SORTS).map(([v, label]) => `<option value="${v}">${label}</option>`).join('');
  sel.onchange = () => {
    settings.sortOrder = sel.value;
    saveSettings();
    if (settings.sortOrder === 'random') randKeys.clear();
    if (settings.sortOrder === 'largest' && !view && photos.some((p) => p.size == null)) refreshStorage();
    renderGrid();
    keepControlsInView();
  };
  $('shuffleBtn').onclick = () => { randKeys.clear(); renderGrid(); };
  $('kindBar').querySelectorAll('button').forEach((b) => { b.onclick = () => setKindFilter(b.dataset.kind); });
}

async function init() {
  bind();
  setupSort();
  setupInstallHint();
  if (NATIVE) {
    document.body.classList.add('native');
    $('resetBtn').textContent = 'Reset progress (photos are not deleted)';
    $('daysNote').textContent = Cap.getPlatform?.() === 'ios'
      ? 'After this, they\'re deleted from your iPhone (iOS keeps them in Recently Deleted for 30 more days). 0 = delete right away.'
      : 'After this, they go to your phone\'s bin, where Android keeps them for 30 more days. 0 = delete right away.';
    if (!IOS) {
      // Android 11+: deleted items wait in the gallery's bin; there's no one app to open for it.
      $('photosTrashHint').querySelector('span').textContent =
        'Android keeps deleted items in a bin for 30 days. Empty it in Google Photos (Collections → Bin) or your Gallery app (Recycle bin).';
      $('openPhotosBtn').classList.add('hidden');
    }
    try { ({ status: access } = await Lib.requestAccess()); } catch (e) { console.error('PhotoLibrary.requestAccess failed:', e?.code, e?.message || e); access = 'denied'; }
    if (access === 'granted' || access === 'limited') { await syncNativeLibrary(); refreshStorage(); refreshPeople(); }
  } else {
    photos = await db.getAllMeta();
  }
  render();
  const purged = await purgeExpired();
  render();
  if (purged) deletedToast(`${plural(purged, 'item')} passed ${settings.retentionDays} days in Deleted and ${purged === 1 ? 'was' : 'were'} removed`);
  else if (byStatus('pending').length && todayCount() < settings.dailyGoal && todayCount() > 0) {
    toast(`${settings.dailyGoal - todayCount()} left for today's goal`);
  }
  maybeNotify();
  if (!db.storageOk()) showFullBanner();
  if (NATIVE) {
    // Daily reminder is on by default: ask for notifications once, on first launch.
    if (!settings.reminderAsked) {
      settings.reminderAsked = true;
      settings.reminderOn = await scheduleNativeReminder({ ask: true }).catch(() => false);
      saveSettings();
      updateReminderButton();
      if (settings.reminderOn) toast(`Daily reminder on at ${settings.reminderTime} · change it in ⚙︎`);
    } else {
      refreshNativeReminders();
    }
  }
  if (!NATIVE && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Android Back button: close whatever is open, step back to "To review",
// and only then let the app close. Returns true if it handled the press.
window.swipeCleanBack = () => {
  if (!$('viewer').classList.contains('hidden')) { closeViewer(); return true; }
  if (sel.on) { setSelecting(false); return true; }
  if (view) { closeView(); return true; }
  if (!$('settings').classList.contains('hidden')) { $('settings').classList.add('hidden'); return true; }
  if (!$('swiper').classList.contains('hidden')) { closeSwiper(); return true; }
  if (tab !== 'pending') { setTab('pending'); return true; }
  return false;
};

// Exposed for testing/debugging in the console
window.swipeClean = { importFiles, purgeExpired, settings, render, get photos() { return photos; } };

init();
