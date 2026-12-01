"use strict";
// FamilyCloud — семейный альбом. Весь текст выводится через textContent (защита от XSS).

const CHUNK = 8 * 1024 * 1024;       // 8 МБ на запрос
const PARALLEL = 2;                  // файлов одновременно
const PAGE = 120;                    // элементов альбома за раз
const LIVE_MS = 20000;               // проверка новых файлов
const $ = (id) => document.getElementById(id);

const state = { token: null, guest: false, tab: null };

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

function fmtBytes(b) {
  if (!b) return "0 Б";
  if (b >= 1024 ** 4) return (b / 1024 ** 4).toFixed(2) + " ТБ";
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(1) + " ГБ";
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + " МБ";
  return Math.max(1, Math.round(b / 1024)) + " КБ";
}
const fmtNum = (n) => (n || 0).toLocaleString("ru-RU");
const fmtDate = (sec) => new Date(sec * 1000).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
const fmtMs = (ms) => new Date(ms).toLocaleString("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
const monthTitle = (ms) => { const s = new Date(ms).toLocaleDateString("ru-RU", { month: "long", year: "numeric" }); return s.charAt(0).toUpperCase() + s.slice(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };

class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }

async function api(method, path, body) {
  const headers = {};
  if (state.token) headers.Authorization = "Bearer " + state.token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = {};
  try { data = await r.json(); } catch (_) { /* пусто */ }
  if (r.status === 401 && !state.guest && state.token) logoutLocal();
  if (!r.ok && r.status !== 202 && r.status !== 409) {
    const d = Array.isArray(data.detail) ? "Проверьте введённые данные" : data.detail;
    throw new ApiError(r.status, d || "Ошибка " + r.status);
  }
  data._status = r.status;
  return data;
}

async function withRetry(fn, attempts = 6) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      const permanent = e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      if (permanent || i >= attempts) throw e;
      await sleep(1000 * i * i);
    }
  }
}

function show(...ids) { for (const s of document.querySelectorAll("main > section")) s.hidden = !ids.includes(s.id); }

// ================= ЗАГРУЗКА =================
const queue = [];
let active = 0, doneCount = 0, totalCount = 0;

function addFiles(list) {
  for (const { file, album } of list) {
    if (file.name.startsWith(".") || file.name === "Thumbs.db" || file.name === "desktop.ini") continue;
    const bar = el("div", { class: "bar" });
    const status = el("span", { class: "status muted" }, "в очереди");
    const li = el("li", {},
      el("div", { class: "row between" }, el("span", { class: "name" }, (album ? album + " / " : "") + file.name), el("span", { class: "muted" }, fmtBytes(file.size))),
      el("div", { class: "progress" }, bar), status);
    $("queue").prepend(li);
    queue.push({ file, album, bar, status, li });
    totalCount++;
  }
  while ($("queue").children.length > 300) $("queue").lastChild.remove();
  updateSummary();
  pump();
}

function updateSummary() {
  $("queue-summary").hidden = totalCount === 0;
  $("queue-text").textContent = `Загружено ${doneCount} из ${totalCount}` + (queue.length + active ? ` · осталось ${queue.length + active}` : " ✓");
}

function pump() {
  while (active < PARALLEL && queue.length) {
    const job = queue.shift();
    active++;
    uploadOne(job).finally(() => { active--; doneCount++; updateSummary(); pump(); });
  }
}

async function uploadOne({ file, album, bar, status, li }) {
  const set = (text, cls) => { status.textContent = text; status.className = "status " + (cls || "muted"); };
  try {
    set("подготовка…");
    const init = await withRetry(() => api("POST", "/api/uploads", { filename: file.name, size: file.size, taken_at: file.lastModified || null, album: album || null }));
    if (init.status === "exists") { bar.style.width = "100%"; set("уже есть в облаке", "ok"); li.classList.add("done"); return; }
    const id = init.upload_id;
    let offset = init.offset || 0;
    for (let round = 0; round < 3; round++) {
      while (offset < file.size) {
        const from = offset;
        const blob = file.slice(from, Math.min(from + CHUNK, file.size));
        offset = await withRetry(async () => {
          const r = await fetch(`/api/uploads/${id}?offset=${from}`, { method: "PUT", headers: { Authorization: "Bearer " + state.token, "Content-Type": "application/octet-stream" }, body: blob });
          let d = {}; try { d = await r.json(); } catch (_) {}
          if (r.ok || r.status === 409) return d.offset;
          throw new ApiError(r.status, d.detail || "Ошибка " + r.status);
        });
        bar.style.width = (file.size ? (offset / file.size) * 100 : 100).toFixed(1) + "%";
        set(`загружено ${fmtBytes(offset)} из ${fmtBytes(file.size)}`);
      }
      set("проверка целостности на сервере…");
      let res = await withRetry(() => api("POST", `/api/uploads/${id}/complete?background=1`));
      while (res.state === "processing") { await sleep(1500); res = await withRetry(() => api("GET", `/api/uploads/${id}`)); }
      if (res.state === "failed") throw new ApiError(500, res.detail);
      if (res.state !== "done") { offset = res.offset || 0; continue; }
      bar.style.width = "100%";
      set(res.status === "exists" ? "уже есть в облаке" : (res.copies === 2 ? "сохранено ✓ (2 копии на разных дисках)" : "сохранено ✓"), "ok");
      li.classList.add("done");
      return;
    }
    throw new Error("не удалось завершить загрузку");
  } catch (e) {
    set("ошибка: " + e.message, "error");
    li.classList.add("failed");
  }
}

function fromFolderInput(files) {
  return [...files].map((f) => {
    const p = (f.webkitRelativePath || f.name).split("/");
    return { file: f, album: p.slice(0, -1).join("/") };
  });
}

async function readEntries(entry, path, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ file, album: path });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const sub = path ? path + "/" + entry.name : entry.name;
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const e of batch) await readEntries(e, sub, out);
    }
  }
}

function setupUpload() {
  const drop = $("drop");
  $("pick-files").addEventListener("click", () => $("picker").click());
  $("pick-folder").addEventListener("click", () => $("folder-picker").click());
  $("picker").addEventListener("change", (e) => { addFiles([...e.target.files].map((f) => ({ file: f, album: null }))); e.target.value = ""; });
  $("folder-picker").addEventListener("change", (e) => { addFiles(fromFolderInput(e.target.files)); e.target.value = ""; });
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", async (e) => {
    const items = [...(e.dataTransfer.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!items.length) return addFiles([...e.dataTransfer.files].map((f) => ({ file: f, album: null })));
    const out = [];
    for (const it of items) await readEntries(it, "", out);
    addFiles(out.map((x) => ({ file: x.file, album: x.album || null })));
  });
  window.addEventListener("beforeunload", (e) => { if (active || queue.length) { e.preventDefault(); e.returnValue = ""; } });
}

// ================= АЛЬБОМ =================
const cache = { playlists: [] };
const sel = { on: false, keys: new Map() };   // режим выбора: key -> item

function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 2600);
}
const album = { items: [], keys: new Set(), offset: 0, total: 0, loading: false, done: false, source: "all", kind: "all", lastMonth: null, grid: null };

function albumQuery(offset, limit) {
  const theme = album.source.startsWith("theme:") ? album.source.slice(6) : "";
  const src = theme ? "all" : album.source;
  return `?source=${encodeURIComponent(src)}&theme=${theme}&kind=${album.kind}&offset=${offset}&limit=${limit}`;
}

async function loadSources() {
  const sel = $("album-source");
  const cur = sel.value;
  sel.replaceChildren(el("option", { value: "all" }, "Все фото и видео"), el("option", { value: "mine" }, "Мои загрузки"));
  try {
    const [{ libraries }, { links }, { playlists }, { themes }] = await Promise.all([api("GET", "/api/libraries"), api("GET", "/api/links"), api("GET", "/api/playlists"), api("GET", "/api/themes")]);
    cache.playlists = playlists;
    for (const t of themes) THEME_LABELS[t.key] = t.label;
    sel.append(el("optgroup", { label: "Плейлисты" }, playlists.map((l) => el("option", { value: "pl:" + l.id }, (l.is_fav ? "♥ " : "") + l.name + ` (${l.n})`))));
    sel.append(el("optgroup", { label: "Темы" }, themes.filter((t) => t.count).map((t) => el("option", { value: "theme:" + t.key }, `${t.label} (${t.count})`))));
    if (libraries.length) sel.append(el("optgroup", { label: "Папки с компьютера" }, libraries.map((l) => el("option", { value: "lib:" + l.id }, l.name))));
    const used = links.filter((l) => l.used_files > 0);
    if (used.length) sel.append(el("optgroup", { label: "Загружено по ссылкам" }, used.map((l) => el("option", { value: "link:" + l.id }, l.label))));
  } catch (_) {}
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function resetAlbum() {
  wheelReset();
  Object.assign(album, { items: [], keys: new Set(), offset: 0, total: 0, done: false, lastMonth: null, grid: null });
  $("album").replaceChildren();
  $("album-new").hidden = true;
}

async function loadAlbumPage() {
  if (album.loading || album.done) return;
  album.loading = true;
  try {
    const q = albumQuery(album.offset, PAGE);
    const r = await api("GET", "/api/album" + q);
    album.total = r.total;
    album.offset += r.items.length;
    if (r.items.length < PAGE) album.done = true;
    for (const it of r.items) appendTile(it);
    if (wheel.on) { wheelRender(); wheelKick(); }
    $("album-count").textContent = `${fmtNum(r.total)} ${plural(r.total, "файл", "файла", "файлов")}`;
    $("album-empty").hidden = r.total > 0;
  } catch (e) { $("album-count").textContent = e.message; }
  finally { album.loading = false; }
  if (!album.done && !wheel.on && state.tab === "album" && $("album-sentinel").getBoundingClientRect().top < innerHeight + 600) loadAlbumPage();
}

function appendTile(it) {
  if (album.keys.has(it.key)) return;
  album.keys.add(it.key);
  const idx = album.items.push(it) - 1;
  const m = monthTitle(it.t);
  if (m !== album.lastMonth) {
    album.lastMonth = m;
    $("album").append(el("h3", { class: "month" }, m));
    album.grid = el("div", { class: "grid" });
    $("album").append(album.grid);
  }
  album.grid.append(tile(it, idx));
}

const icon = (it) => el("div", { class: "fileicon" }, it.kind === "video" ? "🎬" : it.kind === "photo" ? "🖼" : "📄");

// Миниатюра: чёткая и на обычных, и на Retina-экранах (1x/2x)
function thumbImg(it, big) {
  if (!it.thumb) return null;
  const attrs = big ? { src: it.thumb2 || it.thumb } : { src: it.thumb, srcset: it.thumb2 ? `${it.thumb} 1x, ${it.thumb2} 2x` : null };
  return el("img", { ...attrs, loading: "lazy", decoding: "async", alt: "", onerror: (e) => e.target.replaceWith(icon(it)) });
}

// Видео без готовой обложки: первый кадр рисует сам браузер, когда плитка появилась на экране
const videoObserver = new IntersectionObserver((ents) => {
  for (const e of ents) if (e.isIntersecting) { const v = e.target; v.src = v.dataset.src; videoObserver.unobserve(v); }
}, { rootMargin: "200px" });
function videoPoster(it) {
  const v = el("video", { muted: true, playsinline: true, preload: "metadata", "data-src": it.view + "#t=0.5", disablepictureinpicture: true });
  v.muted = true;
  videoObserver.observe(v);
  return v;
}

function tile(it, idx) {
  let media = thumbImg(it, false);
  if (!media && it.kind === "video" && it.view) media = videoPoster(it);
  if (!media) media = icon(it);
  const t = el("button", { class: "tile" + (sel.keys.has(it.key) ? " sel" : ""), title: `${it.name}\n${it.album}`, "data-key": it.key,
    onclick: () => { if (sel.on) toggleSel(it, t); else openViewer(idx); } }, media);
  if (it.fav) t.append(el("span", { class: "fav-mark" }, "♥"));
  if (it.kind === "video") t.append(el("span", { class: "play" }, "▶"));
  return t;
}

let liveTimer = null;
function startLive() {
  clearInterval(liveTimer);
  liveTimer = setInterval(async () => {
    if (state.tab !== "album" || document.hidden || !$("viewer").hidden) return;
    try {
      const r = await api("GET", "/api/album" + albumQuery(0, 60));
      const fresh = r.items.filter((i) => !album.keys.has(i.key));
      if (!fresh.length) return;
      if (wheel.on ? Math.round(wheel.pos) === 0 : scrollY < 300) reloadAlbum();
      else { $("album-new").textContent = `Новых файлов: ${fresh.length} — показать`; $("album-new").hidden = false; }
    } catch (_) {}
  }, LIVE_MS);
}

function reloadAlbum() { resetAlbum(); loadAlbumPage(); }

function setupAlbum() {
  $("album-source").addEventListener("change", (e) => { album.source = e.target.value; reloadAlbum(); });
  for (const b of $("album-kind").querySelectorAll("button")) b.addEventListener("click", () => {
    for (const x of $("album-kind").querySelectorAll("button")) x.classList.toggle("on", x === b);
    album.kind = b.dataset.kind; reloadAlbum();
  });
  $("album-refresh").addEventListener("click", reloadAlbum);
  $("select-toggle").addEventListener("click", () => (sel.on ? endSelect() : startSelect()));
  $("slideshow").addEventListener("click", async () => {
    if (!album.items.length) await loadAlbumPage();
    startSlideshow(album.items, wheel.on ? Math.round(wheel.pos) : 0);
  });
  $("sel-cancel").addEventListener("click", endSelect);
  $("sel-fav").addEventListener("click", async () => { const items = [...sel.keys.values()]; if (!items.length) return; await addToPlaylist(0, items); toast(`В «Мой плейлист»: ${items.length}`); endSelect(); reloadAlbum(); });
  $("sel-add").addEventListener("click", () => { const items = [...sel.keys.values()]; if (items.length) openPicker(items); });
  $("sel-reel").addEventListener("click", () => {
    const items = [...sel.keys.values()];
    if (items.length < 2) return toast("Выберите хотя бы 2 фото");
    pendingReelItems = items; endSelect(); selectTab("reels");
  });
  $("picker-close").addEventListener("click", () => ($("picker-pop").hidden = true));
  $("album-new").addEventListener("click", () => { scrollTo({ top: 0 }); reloadAlbum(); });
  new IntersectionObserver((ents) => { if (ents[0].isIntersecting && state.tab === "album" && !wheel.on) loadAlbumPage(); }, { rootMargin: "800px" }).observe($("album-sentinel"));
}


// ================= КОЛЕСО (как барабан выбора на iPhone, только с большими фото) =================
const wheel = { on: false, pos: 0, vel: 0, goto: null, raf: 0, nodes: new Map(), dragging: false, last: 0, lastT: 0, moved: 0, g: null };
const W_STEP = 24;   // градусов между соседними фото
const W_SPAN = 7;    // сколько фото рисуется по каждую сторону от центра

// Колесо занимает всё оставшееся место экрана под панелью фильтров
function wheelFit() {
  const box = $("wheel");
  const top = box.getBoundingClientRect().top + scrollY;
  box.style.height = Math.max(360, innerHeight - top - 12) + "px";
}

function wheelGeom() {
  const box = $("wheel");
  const W = box.clientWidth, H = box.clientHeight;
  const vertical = innerHeight > innerWidth * 1.05;       // телефон вертикально — колесо крутится вверх-вниз
  const along = vertical ? Math.min(H * 0.5, W * 0.95) : Math.min(W * 0.4, H * 0.8);
  const cross = vertical ? Math.min(W * 0.92, along * 1.3) : Math.min(H * 0.86, along * 1.25);
  const R = (along / 2) / Math.tan((W_STEP * Math.PI) / 360) * 1.04;  // радиус: соседние фото примыкают краями
  return { vertical, along, cw: vertical ? cross : along, ch: vertical ? along : cross, R };
}

function wheelCard(it, i) {
  const g = wheel.g;
  let media = null;
  if (it.thumb) {
    const set = [`${it.thumb} 400w`];
    if (it.thumb2) set.push(`${it.thumb2} 800w`);
    for (const x of it.srcset || []) if (x.w <= 2048) set.push(`${x.url} ${x.w}w`);
    media = el("img", { src: it.thumb2 || it.thumb, srcset: set.join(", "), sizes: Math.round(Math.max(g.cw, g.ch)) + "px", alt: "", draggable: "false", decoding: "async",
      onerror: (e) => e.target.replaceWith(it.kind === "video" && it.view ? videoPoster(it) : icon(it)) });
  } else if (it.kind === "video" && it.view) media = videoPoster(it);
  else media = icon(it);
  const c = el("div", { class: "wcard", "data-i": i }, media);
  if (it.kind === "video") c.append(el("span", { class: "play" }, "▶"));
  return c;
}

function wheelRender() {
  if (!wheel.on) return;
  const g = (wheel.g = wheel.g || wheelGeom());
  const drum = $("wheel-drum");
  drum.style.transform = `translateZ(${-g.R}px)`;
  const n = album.items.length;
  const lo = Math.max(0, Math.floor(wheel.pos) - W_SPAN), hi = Math.min(n - 1, Math.ceil(wheel.pos) + W_SPAN);
  for (const [i, node] of wheel.nodes) if (i < lo || i > hi) { node.remove(); wheel.nodes.delete(i); }
  for (let i = lo; i <= hi; i++) {
    let node = wheel.nodes.get(i);
    if (!node) { node = wheelCard(album.items[i], i); wheel.nodes.set(i, node); drum.append(node); }
    const d = i - wheel.pos, a = d * W_STEP;
    const st = node.style;
    st.width = g.cw + "px"; st.height = g.ch + "px";
    st.transform = g.vertical
      ? `translate(-50%, -50%) rotateX(${-a}deg) translateZ(${g.R}px)`
      : `translate(-50%, -50%) rotateY(${a}deg) translateZ(${g.R}px)`;
    const cos = Math.cos((a * Math.PI) / 180);
    st.opacity = Math.abs(a) >= 90 ? 0 : Math.max(0.08, cos ** 2.2).toFixed(3);
    st.zIndex = String(1000 - Math.round(Math.abs(d) * 10));
    st.pointerEvents = Math.abs(a) < 80 ? "auto" : "none";
    node.classList.toggle("center", Math.abs(d) < 0.5);
  }
  const cur = album.items[Math.round(wheel.pos)];
  $("wheel-info").textContent = cur ? `${Math.round(wheel.pos) + 1} из ${fmtNum(album.total)} · ${fmtMs(cur.t)} · ${cur.album}` : "";
  if (hi >= n - 4 && !album.done) loadAlbumPage();
}

function wheelTick() {
  wheel.raf = 0;
  const max = Math.max(0, album.items.length - 1);
  if (!wheel.dragging) {
    if (wheel.goto !== null) {
      const diff = wheel.goto - wheel.pos;
      wheel.pos += diff * 0.16; wheel.vel = 0;
      if (Math.abs(diff) < 0.002) { wheel.pos = wheel.goto; wheel.goto = null; }
    } else if (Math.abs(wheel.vel) > 0.004) {
      wheel.pos += wheel.vel; wheel.vel *= 0.93;                     // инерция
    } else {
      wheel.vel = 0;
      const diff = Math.round(wheel.pos) - wheel.pos;                // защёлкивание на ближайшем фото
      wheel.pos = Math.abs(diff) < 0.002 ? Math.round(wheel.pos) : wheel.pos + diff * 0.2;
    }
  }
  if (wheel.pos < 0) { wheel.pos = wheel.dragging ? wheel.pos : wheel.pos * 0.6; if (!wheel.dragging) wheel.vel = 0; }
  if (wheel.pos > max) { wheel.pos = wheel.dragging ? wheel.pos : max + (wheel.pos - max) * 0.6; if (!wheel.dragging) wheel.vel = 0; }
  wheelRender();
  const moving = wheel.dragging || wheel.goto !== null || Math.abs(wheel.vel) > 0.004 || Math.abs(Math.round(wheel.pos) - wheel.pos) > 0.002 || wheel.pos < 0 || wheel.pos > max;
  if (moving && wheel.on) wheel.raf = requestAnimationFrame(wheelTick);
}
const wheelKick = () => { if (!wheel.raf && wheel.on) wheel.raf = requestAnimationFrame(wheelTick); };
const wheelGo = (i) => { wheel.goto = Math.max(0, Math.min(album.items.length - 1, i)); wheelKick(); };

function setMode(mode) {
  wheel.on = mode === "wheel";
  for (const b of $("album-mode").querySelectorAll("button")) b.classList.toggle("on", b.dataset.mode === mode);
  $("album").hidden = wheel.on; $("album-sentinel").hidden = wheel.on; $("wheel").hidden = !wheel.on;
  try { localStorage.setItem("fc_mode", mode); } catch (_) {}
  if (wheel.on) { scrollTo({ top: 0 }); wheelFit(); wheel.g = null; wheelRender(); wheelKick(); }
}

function wheelReset() {
  for (const [, node] of wheel.nodes) node.remove();
  wheel.nodes.clear(); wheel.pos = 0; wheel.vel = 0; wheel.goto = null;
}

function setupWheel() {
  const box = $("wheel");
  for (const b of $("album-mode").querySelectorAll("button")) b.addEventListener("click", () => setMode(b.dataset.mode));
  box.addEventListener("wheel", (e) => {
    e.preventDefault();
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    wheel.goto = null;
    wheel.vel = Math.max(-0.7, Math.min(0.7, wheel.vel + d / (e.deltaMode === 1 ? 30 : 900)));
    wheelKick();
  }, { passive: false });
  const coord = (e) => (wheel.g && wheel.g.vertical ? e.clientY : e.clientX);
  box.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    wheel.g = wheel.g || wheelGeom();
    wheel.dragging = true; wheel.goto = null; wheel.vel = 0; wheel.moved = 0;
    wheel.last = coord(e); wheel.lastT = performance.now();
    box.setPointerCapture(e.pointerId);
    wheelKick();
  });
  box.addEventListener("pointermove", (e) => {
    if (!wheel.dragging) return;
    const c = coord(e), now = performance.now();
    const delta = c - wheel.last, stepPx = wheel.g.along * 0.9;
    wheel.pos -= delta / stepPx;
    wheel.vel = (-delta / stepPx) * (16 / Math.max(8, now - wheel.lastT));
    wheel.moved += Math.abs(delta);
    wheel.last = c; wheel.lastT = now;
  });
  const end = (e) => {
    if (!wheel.dragging) return;
    wheel.dragging = false;
    if (performance.now() - wheel.lastT > 80) wheel.vel = 0;          // палец остановился — без инерции
    if (wheel.moved < 8) {                                             // это был тап
      const card = document.elementFromPoint(e.clientX, e.clientY)?.closest(".wcard");
      if (card) {
        const i = +card.dataset.i;
        if (i === Math.round(wheel.pos)) openViewer(i); else wheelGo(i);
      }
    }
    wheelKick();
  };
  box.addEventListener("pointerup", end);
  box.addEventListener("pointercancel", end);
  document.addEventListener("keydown", (e) => {
    if (!wheel.on || state.tab !== "album" || !$("viewer").hidden) return;
    const i = wheel.goto ?? Math.round(wheel.pos);
    if (["ArrowDown", "ArrowRight", "PageDown"].includes(e.key)) { e.preventDefault(); wheelGo(i + 1); }
    if (["ArrowUp", "ArrowLeft", "PageUp"].includes(e.key)) { e.preventDefault(); wheelGo(i - 1); }
    if (e.key === "Home") wheelGo(0);
    if (e.key === "Enter") openViewer(Math.round(wheel.pos));
  });
  window.addEventListener("resize", () => { if (wheel.on) { wheelFit(); wheel.g = null; wheelRender(); } });
  let saved = "grid";
  try { saved = localStorage.getItem("fc_mode") || "grid"; } catch (_) {}
  setMode(saved);
}

// ================= ПРОСМОТР =================
let vIndex = -1, vList = null, slideTimer = null, slideOn = false;
const fromAlbum = () => vList === album.items;
function openViewer(idx, list) {
  vList = list || album.items;
  vIndex = idx;
  $("viewer").hidden = false;
  renderViewer();
  document.body.style.overflow = "hidden";
}
function renderViewer() {
  const it = vList[vIndex];
  if (!it) return;
  clearTimeout(slideTimer);
  const body = $("viewer-body");
  body.replaceChildren();
  if (it.kind === "video" && it.view) {
    playVideo(it, body);
  } else if (it.kind === "photo" && it.view) {
    // сначала мгновенно — миниатюра, потом браузер сам загружает размер под экран (телефон / ноутбук / 4K)
    const img = el("img", { src: it.thumb2 || it.thumb || it.view, alt: "", class: "photo" });
    body.append(img);
    const full = new Image();
    full.decoding = "async";
    full.sizes = "100vw";
    if (it.srcset && it.srcset.length) full.srcset = it.srcset.map((x) => `${x.url} ${x.w}w`).join(", ");
    full.src = it.view;
    full.onload = () => { if (vList[vIndex] === it && !img.classList.contains("zoomed")) { img.srcset = full.srcset; img.sizes = full.sizes; img.src = full.src; } };
    img.addEventListener("dblclick", () => toggleZoom(img, it));
  } else {
    if (it.thumb) body.append(el("img", { src: it.thumb, alt: "" }));
    else body.append(el("div", { class: "fileicon big" }, it.kind === "video" ? "🎬" : "📄"));
    body.append(el("p", { class: "muted" }, "Этот формат браузер не показывает — скачайте файл."));
  }
  const total = fromAlbum() ? album.total : vList.length;
  $("viewer-name").textContent = it.name;
  $("viewer-meta").textContent = ` · ${it.album} · ${fmtMs(it.t)} · ${fmtBytes(it.size)} · ${vIndex + 1} из ${fmtNum(total)}`;
  $("viewer-dl").href = it.download;
  $("viewer-orig").hidden = !(it.kind === "photo" && it.original);
  $("viewer-fav").textContent = it.fav ? "♥" : "♡";
  $("viewer-fav").classList.toggle("on", !!it.fav);
  $("viewer-play").textContent = slideOn ? "⏸" : "▶";
  renderThemeChips(it);
  const done = fromAlbum() ? album.done : true;
  $("viewer-prev").disabled = vIndex <= 0;
  $("viewer-next").disabled = vIndex >= vList.length - 1 && done;
  if (fromAlbum() && vIndex > album.items.length - 10 && !album.done) loadAlbumPage();
  const nx = vList[vIndex + 1];
  if (nx && nx.kind === "photo" && nx.view) new Image().src = nx.view;
  if (slideOn && it.kind !== "video") slideTimer = setTimeout(() => step(1), 4000);
}
// Видео: сервер при первом просмотре готовит лёгкую копию (720p) — ждём её, потом играем
async function playVideo(it, body) {
  const wait = el("div", { class: "video-wait" },
    it.thumb2 || it.thumb ? el("img", { src: it.thumb2 || it.thumb, alt: "" }) : null,
    el("div", { class: "video-wait-text" }, el("div", { class: "spinner" }), el("span", {}, "Загружаю видео…")));
  body.append(wait);
  const start = Date.now();
  for (;;) {
    if (vList[vIndex] !== it || $("viewer").hidden) return;   // пользователь уже листнул дальше
    let r;
    try { r = await fetch(it.view, { headers: { Range: "bytes=0-1" } }); } catch (_) { r = null; }
    if (vList[vIndex] !== it || $("viewer").hidden) return;
    if (r && (r.status === 200 || r.status === 206)) break;
    if (r && r.status === 202) {
      const sec = Math.round((Date.now() - start) / 1000);
      wait.querySelector("span").textContent = `Готовлю видео для просмотра (только в первый раз)… ${sec} с`;
      await sleep(2500);
      continue;
    }
    wait.querySelector(".video-wait-text").replaceChildren(el("span", {}, "Видео не удалось открыть."), " ", el("a", { href: it.download, class: "primary btn" }, "Скачать оригинал"));
    return;
  }
  const v = el("video", { src: it.view, controls: true, autoplay: true, playsinline: true, preload: "auto" });
  v.addEventListener("ended", () => { if (slideOn) step(1); });
  v.addEventListener("error", () => { wait.hidden = false; wait.querySelector(".video-wait-text").replaceChildren(el("span", {}, "Видео не воспроизводится."), " ", el("a", { href: it.download, class: "primary btn" }, "Скачать оригинал")); v.remove(); });
  wait.hidden = true;
  body.append(v);
}

async function step(d) {
  const n = vIndex + d;
  if (n < 0) return;
  if (n >= vList.length) {
    if (!fromAlbum() || album.done) { if (slideOn) { vIndex = 0; renderViewer(); } return; }
    await loadAlbumPage(); if (n >= vList.length) return;
  }
  vIndex = n; $("viewer-body").classList.remove("zoom"); $("viewer-orig").textContent = "Оригинал"; renderViewer();
}
function startSlideshow(list, idx = 0) {
  if (!list.length) return toast("Нечего показывать");
  slideOn = true;
  openViewer(idx, list);
}

const THEME_LABELS = {};
function renderThemeChips(it) {
  const box = $("viewer-themes");
  box.replaceChildren();
  for (const k of it.themes || []) box.append(el("span", { class: "chip" }, THEME_LABELS[k] || k));
  const selEl = el("select", { class: "chip-select", title: "Поменять тему" },
    el("option", { value: "" }, (it.themes || []).length ? "Изменить тему…" : "Указать тему…"),
    Object.entries(THEME_LABELS).map(([k, v]) => el("option", { value: k }, v)));
  selEl.addEventListener("change", async () => {
    if (!selEl.value) return;
    await api("POST", `/api/items/${it.src}/${it.id}/themes`, { themes: [selEl.value] });
    it.themes = [selEl.value]; renderThemeChips(it); toast("Тема сохранена");
  });
  box.append(selEl);
}

async function addToPlaylist(plId, items, remove = false) {
  const r = await api("POST", `/api/playlists/${plId}/items`, { items: items.map((i) => ({ src: i.src, id: i.id })), remove });
  if (plId === 0 || (cache.playlists.find((p) => p.id === plId) || {}).is_fav) for (const i of items) i.fav = !remove;
  return r;
}

async function openPicker(items) {
  const { playlists } = await api("GET", "/api/playlists");
  cache.playlists = playlists;
  const ul = $("picker-list");
  ul.replaceChildren(...playlists.map((p) => el("li", {}, el("button", { class: "linkish", onclick: async () => {
    await addToPlaylist(p.id, items); $("picker-pop").hidden = true; toast(`Добавлено в «${p.name}»: ${items.length}`); endSelect();
  } }, (p.is_fav ? "♥ " : "📃 ") + `${p.name} (${p.n})`))));
  $("picker-pop").hidden = false;
  $("picker-create").onclick = async () => {
    const name = $("picker-new").value.trim();
    if (!name) return;
    await api("POST", "/api/playlists", { name, items: items.map((i) => ({ src: i.src, id: i.id })) });
    $("picker-new").value = ""; $("picker-pop").hidden = true; toast(`Создан плейлист «${name}»`); endSelect();
  };
}

// ---- выбор нескольких
function toggleSel(it, tileEl) {
  if (sel.keys.has(it.key)) sel.keys.delete(it.key); else sel.keys.set(it.key, it);
  tileEl.classList.toggle("sel", sel.keys.has(it.key));
  $("sel-count").textContent = `Выбрано: ${sel.keys.size}`;
}
function startSelect() {
  if (wheel.on) setMode("grid");
  sel.on = true; sel.keys.clear();
  document.body.classList.add("selecting");
  $("selbar").hidden = false; $("sel-count").textContent = "Выбрано: 0";
  $("select-toggle").textContent = "✕ Отменить выбор";
}
function endSelect() {
  sel.on = false; sel.keys.clear();
  document.body.classList.remove("selecting");
  $("selbar").hidden = true;
  $("select-toggle").textContent = "☑ Выбрать";
  for (const t of document.querySelectorAll(".tile.sel")) t.classList.remove("sel");
}

// Полное разрешение с прокруткой: двойной щелчок или кнопка «Оригинал»
function toggleZoom(img, it) {
  const body = $("viewer-body");
  if (img.classList.toggle("zoomed")) {
    body.classList.add("zoom");
    img.removeAttribute("srcset");
    img.src = it.original || img.src;
    $("viewer-orig").textContent = "Вписать в экран";
  } else {
    body.classList.remove("zoom");
    $("viewer-orig").textContent = "Оригинал";
    renderViewer();
  }
}

function closeViewer() { slideOn = false; clearTimeout(slideTimer); if (wheel.on && vIndex >= 0 && fromAlbum()) { wheel.pos = vIndex; wheel.goto = null; wheelKick(); } $("viewer").hidden = true; $("viewer-body").replaceChildren(); $("viewer-body").classList.remove("zoom"); $("viewer-orig").textContent = "Оригинал"; document.body.style.overflow = ""; }

function setupViewer() {
  $("viewer-close").addEventListener("click", closeViewer);
  $("viewer-orig").addEventListener("click", () => { const img = $("viewer-body").querySelector("img.photo"); if (img) toggleZoom(img, vList[vIndex]); });
  $("viewer-fav").addEventListener("click", async () => {
    const it = vList[vIndex]; const was = !!it.fav;
    await addToPlaylist(0, [it], was);
    $("viewer-fav").textContent = it.fav ? "♥" : "♡"; $("viewer-fav").classList.toggle("on", !!it.fav);
    toast(it.fav ? "Добавлено в «Мой плейлист»" : "Убрано из «Моего плейлиста»");
  });
  $("viewer-add").addEventListener("click", () => openPicker([vList[vIndex]]));
  $("viewer-play").addEventListener("click", () => { slideOn = !slideOn; renderViewer(); });
  $("viewer-prev").addEventListener("click", () => step(-1));
  $("viewer-next").addEventListener("click", () => step(1));
  $("viewer-body").addEventListener("click", (e) => { if (e.target.id === "viewer-body") closeViewer(); });
  document.addEventListener("keydown", (e) => {
    if ($("viewer").hidden) return;
    if (e.key === "Escape") closeViewer();
    if (e.key === "ArrowLeft") step(-1);
    if (e.key === "ArrowRight") step(1);
  });
  let x0 = null, y0 = null;
  $("viewer").addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  $("viewer").addEventListener("touchend", (e) => {
    if (x0 === null || $("viewer-body").classList.contains("zoom")) { x0 = null; return; }
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    else if (dy > 120) closeViewer();
    x0 = null;
  });
}

// ================= ТЕМЫ =================
function openAlbumWith(source) {
  album.source = source;
  selectTab("album");
  loadSources().then(() => { $("album-source").value = source; });
  reloadAlbum();
}

let themesTimer = null;
async function loadThemes() {
  const r = await api("GET", "/api/themes");
  for (const t of r.themes) THEME_LABELS[t.key] = t.label;
  const m = r.model;
  let st;
  if (m.state === "ready") st = r.left ? `Сортировщик работает: осталось разобрать ${fmtNum(r.left)} из ${fmtNum(r.total)}. Новые фото разбираются автоматически.` : `Все ${fmtNum(r.total)} файлов разобраны по темам. Новые фото разбираются автоматически.`;
  else if (m.state === "downloading") st = `Скачивается нейросеть для сортировки: ${Math.round(m.progress * 100)}% (один раз, ~150 МБ)…`;
  else if (m.state === "unavailable" || m.state === "error") st = `Сортировщик пока не работает: ${m.error}. Сейчас распознаются только скриншоты.`;
  else st = "Сортировщик запускается…";
  $("themes-status").textContent = st + " Тему любого фото можно поправить вручную при просмотре.";
  $("theme-grid").replaceChildren(...r.themes.map((t) => el("button", { class: "theme-card" + (t.count ? "" : " empty"), onclick: () => t.count && openAlbumWith("theme:" + t.key) },
    el("div", { class: "mosaic" }, t.covers.length ? t.covers.map((u) => el("img", { src: u, alt: "", loading: "lazy" })) : el("div", { class: "fileicon" }, "🗂")),
    el("div", { class: "theme-title" }, el("b", {}, t.label), el("span", { class: "muted small" }, fmtNum(t.count))))));
  clearTimeout(themesTimer);
  if ((m.state === "ready" && r.left) || m.state === "downloading" || m.state === "idle") themesTimer = setTimeout(() => state.tab === "themes" && loadThemes(), 5000);
}

// ================= ПЛЕЙЛИСТЫ =================
async function loadPlaylists() {
  const { playlists } = await api("GET", "/api/playlists");
  cache.playlists = playlists;
  $("pl-grid").replaceChildren(...playlists.map((p) => el("div", { class: "theme-card" },
    el("button", { class: "mosaic one", onclick: () => openAlbumWith("pl:" + p.id) }, p.cover ? el("img", { src: p.cover, alt: "" }) : el("div", { class: "fileicon" }, p.is_fav ? "♥" : "📃")),
    el("div", { class: "theme-title" }, el("b", {}, (p.is_fav ? "♥ " : "") + p.name), el("span", { class: "muted small" }, `${fmtNum(p.n)} ${plural(p.n, "файл", "файла", "файлов")}`)),
    el("div", { class: "row wrap pl-actions" },
      el("button", { class: "ghost", onclick: async () => {
        const r = await api("GET", `/api/album?source=pl:${p.id}&limit=500`); startSlideshow(r.items.reverse());
      } }, "▶ Слайдшоу"),
      el("button", { class: "ghost", onclick: () => { pendingReelPl = p.id; selectTab("reels"); } }, "🎬 Ролик"),
      p.is_fav ? null : el("button", { class: "ghost", onclick: async () => {
        const name = prompt("Новое название", p.name); if (!name) return;
        await api("PATCH", `/api/playlists/${p.id}`, { name }); loadPlaylists();
      } }, "✎"),
      p.is_fav ? null : el("button", { class: "danger", onclick: async () => {
        if (!confirm(`Удалить плейлист «${p.name}»? Сами фото останутся.`)) return;
        await api("DELETE", `/api/playlists/${p.id}`); loadPlaylists();
      } }, "Удалить")))));
}
function setupPlaylists() {
  $("pl-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = new FormData(e.target).get("name").trim();
    if (!name) return;
    await api("POST", "/api/playlists", { name }); e.target.reset(); loadPlaylists();
  });
}

// ================= РОЛИКИ =================
let pendingReelItems = null, pendingReelPl = null, reelTimer = null, reelOpts = null;
function reelKind() { return new FormData($("reel-form")).get("kind"); }
function reelUpdate() {
  const k = reelKind(), f = $("reel-form");
  $("rk-year").hidden = k !== "year"; $("rk-theme").hidden = k !== "theme"; $("rk-pl").hidden = k !== "pl"; $("rk-year2").hidden = k !== "theme";
  const auto = { year: "Лучшее за " + f.year.value, theme: (f.theme.selectedOptions[0] || {}).textContent || "Тема", pl: (f.pl.selectedOptions[0] || {}).textContent || "Плейлист", all: "Семейный альбом" }[k];
  if (!f.title.dataset.touched) f.title.value = pendingReelItems ? `Избранные моменты` : auto;
}
async function loadReels() {
  const f = $("reel-form");
  if (!reelOpts) {
    reelOpts = await api("GET", "/api/reels/options");
    f.year.replaceChildren(...reelOpts.years.map((y) => el("option", { value: y }, y)));
    f.year2.append(...reelOpts.years.map((y) => el("option", { value: y }, y)));
    f.theme.replaceChildren(...reelOpts.themes.map((t) => el("option", { value: t.key }, t.label)));
    f.music.append(...reelOpts.music.map((m) => el("option", { value: m }, m)));
    $("music-hint").textContent = reelOpts.music.length ? "" : `Чтобы добавить музыку, положите mp3-файлы в папку ${reelOpts.music_dir}`;
    if (!reelOpts.ffmpeg) $("reel-error").textContent = "Для роликов нужен ffmpeg: запустите update.bat";
  }
  const { playlists } = await api("GET", "/api/playlists");
  f.pl.replaceChildren(...playlists.map((p) => el("option", { value: p.id }, p.name)));
  if (pendingReelPl) { f.kind.value = "pl"; f.pl.value = pendingReelPl; pendingReelPl = null; }
  if (pendingReelItems) { $("reel-kind").hidden = true; $("reel-error").textContent = `Ролик из выбранных фото: ${pendingReelItems.length}`; }
  reelUpdate();
  await loadReelList();
}
async function loadReelList() {
  const { reels } = await api("GET", "/api/reels");
  const ul = $("reel-list");
  ul.replaceChildren(...(reels.length ? reels.map((r) => {
    const st = { queued: "в очереди…", running: `создаётся… ${Math.round(r.progress * 100)}%`, done: "готов ✓", failed: "ошибка: " + (r.error || "") }[r.state];
    return el("li", {},
      el("div", { class: "grow" }, el("b", {}, "🎬 " + r.title), el("div", { class: "muted small" }, st),
        r.state === "running" || r.state === "queued" ? el("div", { class: "progress" }, el("div", { class: "bar", style: `width:${Math.max(3, r.progress * 100)}%` })) : null),
      r.item ? el("div", { class: "row" },
        el("button", { class: "primary", onclick: () => openViewer(0, [r.item]) }, "▶ Смотреть"),
        el("a", { class: "ghost btn", href: r.item.download }, "Скачать")) : null);
  }) : [el("li", { class: "muted" }, "Пока нет роликов.")]));
  clearTimeout(reelTimer);
  if (reels.some((r) => r.state === "queued" || r.state === "running")) reelTimer = setTimeout(() => state.tab === "reels" && loadReelList(), 2000);
}
function setupReels() {
  const f = $("reel-form");
  f.addEventListener("change", (e) => { if (e.target.name !== "title") reelUpdate(); });
  f.title.addEventListener("input", () => (f.title.dataset.touched = "1"));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    $("reel-error").textContent = "";
    const k = reelKind();
    const body = { title: f.title.value.trim(), count: +f.count.value, fmt: f.fmt.value, music: f.music.value, videos: f.videos.checked };
    if (pendingReelItems) body.items = pendingReelItems.map((i) => ({ src: i.src, id: i.id }));
    else if (k === "year") body.year = +f.year.value;
    else if (k === "theme") { body.theme = f.theme.value; body.year = +f.year2.value; }
    else if (k === "pl") body.source = "pl:" + f.pl.value;
    try {
      const r = await api("POST", "/api/reels", body);
      toast(`Ролик поставлен в очередь (${r.count} фото/видео)`);
      pendingReelItems = null; $("reel-kind").hidden = false; delete f.title.dataset.touched; reelUpdate();
      loadReelList();
    } catch (err) { $("reel-error").textContent = err.message; }
  });
}

// ================= СТАТИСТИКА =================
async function loadStats() {
  const s = await api("GET", "/api/stats");
  const photos = s.kinds.photo || { files: 0, bytes: 0 }, videos = s.kinds.video || { files: 0, bytes: 0 };
  const libFiles = s.libraries.reduce((a, l) => a + l.files, 0);
  const card = (big, label, sub) => el("div", { class: "stat" }, el("div", { class: "stat-big" }, big), el("div", { class: "stat-label" }, label), sub ? el("div", { class: "muted small" }, sub) : null);
  $("stats-cards").replaceChildren(
    card(fmtNum(photos.files), "фото", fmtBytes(photos.bytes)),
    card(fmtNum(videos.files), "видео", fmtBytes(videos.bytes)),
    card(fmtNum(s.mine.files), "загружено в облако", fmtBytes(s.mine.bytes)),
    card(fmtNum(libFiles), "в папках с компьютера", `${s.libraries.length} ${plural(s.libraries.length, "папка", "папки", "папок")}`),
    card(s.mirror ? "2" : "1", s.mirror ? "копии каждой загрузки" : "копия загрузок", s.mirror ? "на разных дисках" : "второй диск не настроен"),
  );
  $("stats-disks").replaceChildren(...s.disks.map((d) => {
    const pct = d.total ? Math.round((d.used / d.total) * 100) : 0;
    return el("div", { class: "disk" },
      el("div", { class: "row between" }, el("b", {}, d.label), el("span", { class: "muted small" }, `свободно ${fmtBytes(d.free)} из ${fmtBytes(d.total)}`)),
      el("div", { class: "progress big" + (pct > 90 ? " warn" : "") }, el("div", { class: "bar", style: `width:${pct}%` })),
      el("div", { class: "muted small" }, `занято ${pct}% (${fmtBytes(d.used)})`));
  }));
  const years = Object.entries(s.years);
  const max = Math.max(1, ...years.map(([, n]) => n));
  $("stats-years").replaceChildren(...(years.length ? years.map(([y, n]) => el("div", { class: "yrow" },
    el("span", { class: "y" }, y), el("div", { class: "ybar" }, el("div", { style: `width:${Math.max(2, (n / max) * 100)}%` })), el("span", { class: "muted small" }, fmtNum(n))))
    : [el("p", { class: "muted" }, "Пока нет данных.")]));
  const rows = [el("tr", {}, el("th", {}, "Источник"), el("th", {}, "Файлов"), el("th", {}, "Объём"))];
  rows.push(el("tr", {}, el("td", {}, "Мои загрузки"), el("td", {}, fmtNum(s.mine.files)), el("td", {}, fmtBytes(s.mine.bytes))));
  for (const l of s.libraries) rows.push(el("tr", {}, el("td", {}, "📁 " + l.name + (l.available ? "" : " (недоступна)") + (l.scanning ? " — сканируется…" : "")), el("td", {}, fmtNum(l.files)), el("td", {}, fmtBytes(l.bytes))));
  for (const l of s.links) rows.push(el("tr", {}, el("td", {}, "🔗 " + l.label), el("td", {}, fmtNum(l.files)), el("td", {}, fmtBytes(l.bytes))));
  $("stats-sources").replaceChildren(...rows);
  const notes = [];
  if (!s.thumbs.photos) notes.push("Миниатюры выключены: не установлен Pillow (запустите update.bat).");
  else if (!s.thumbs.heic) notes.push("Фото iPhone (HEIC) без миниатюр: не установлен pillow-heif (запустите update.bat).");
  if (!s.thumbs.video) notes.push("Чтобы у видео были превью-кадры, установите ffmpeg (команда: winget install Gyan.FFmpeg) и перезапустите сервер.");
  $("stats-note").textContent = notes.join(" ");
}

// ================= ПАПКИ =================
let fsCurrent = "";
async function loadFolders() {
  const r = await api("GET", "/api/libraries");
  $("folder-add").hidden = !r.can_manage;
  $("folder-remote").hidden = r.can_manage;
  const ul = $("libs");
  ul.replaceChildren();
  if (!r.libraries.length) ul.append(el("li", { class: "muted" }, "Пока ни одной папки."));
  for (const l of r.libraries) {
    const st = l.scanning ? "сканируется…" : l.available ? (l.last_scan ? "проверено " + new Date(l.last_scan * 1000).toLocaleString("ru-RU") : "ожидает проверки") : "⚠ папка недоступна (диск отключён?)";
    ul.append(el("li", {},
      el("div", {}, el("b", {}, "📁 " + l.name), el("div", { class: "muted small" }, (l.path ? l.path + " · " : "") + `${fmtNum(l.files)} файлов, ${fmtBytes(l.bytes)} · ${st}`)),
      r.can_manage ? el("div", { class: "row" },
        el("button", { class: "ghost", onclick: async () => { await api("POST", `/api/libraries/${l.id}/scan`); setTimeout(loadFolders, 800); } }, "Проверить сейчас"),
        el("button", { class: "danger", onclick: async () => {
          if (!confirm(`Убрать «${l.name}» из облака?\n\nФайлы на диске НЕ удаляются — папка просто перестанет показываться в альбоме.`)) return;
          await api("DELETE", `/api/libraries/${l.id}`); loadFolders(); loadSources();
        } }, "Убрать")) : null));
  }
  if (r.can_manage && !$("fs-list").children.length) browse("");
  if (r.libraries.some((l) => l.scanning)) setTimeout(() => state.tab === "folders" && loadFolders(), 2000);
}

async function browse(path) {
  $("lib-error").textContent = "";
  try {
    const r = await api("GET", "/api/fs?path=" + encodeURIComponent(path));
    fsCurrent = r.path;
    $("lib-add").disabled = !r.path;
    $("fs-path").replaceChildren(
      el("button", { class: "linkish", onclick: () => browse("") }, "Этот компьютер"),
      r.path ? el("span", {}, " › " + r.path) : null);
    const items = [];
    if (r.path) items.push(el("li", {}, el("button", { class: "linkish", onclick: () => browse(r.parent || "") }, "⬑ Наверх")));
    for (const d of r.dirs) items.push(el("li", {}, el("button", { class: "linkish", onclick: () => browse(d.path) }, (r.path ? "📁 " : "💽 ") + d.name)));
    if (!r.dirs.length) items.push(el("li", { class: "muted small" }, "Вложенных папок нет."));
    $("fs-list").replaceChildren(...items);
  } catch (e) { $("lib-error").textContent = e.message; }
}

function setupFolders() {
  $("lib-add").addEventListener("click", async () => {
    $("lib-error").textContent = "";
    try {
      await api("POST", "/api/libraries", { path: fsCurrent, name: $("lib-name").value.trim() || null });
      $("lib-name").value = "";
      loadFolders(); loadSources();
    } catch (e) { $("lib-error").textContent = e.message; }
  });
}

// ================= ССЫЛКИ =================
async function loadLinks() {
  const { links } = await api("GET", "/api/links");
  const ul = $("links");
  ul.replaceChildren();
  if (!links.length) ul.append(el("li", { class: "muted" }, "Ссылок пока нет."));
  for (const l of links) {
    const usage = `${l.used_files} файлов, ${fmtBytes(l.used_bytes)} из ${fmtBytes(l.max_bytes)}` + (l.max_files ? ` · макс. ${l.max_files} файлов` : "");
    const st = l.revoked ? "отключена" : (l.active ? "действует до " + fmtDate(l.expires_at) : "срок истёк");
    ul.append(el("li", { class: l.active ? "" : "inactive" },
      el("div", {}, el("b", {}, l.label), el("div", { class: "muted small" }, st + " · " + usage)),
      l.active ? el("button", { class: "danger", onclick: async () => {
        if (!confirm(`Отключить ссылку «${l.label}»? Загруженные файлы останутся.`)) return;
        await api("DELETE", `/api/links/${l.id}`); loadLinks();
      } }, "Отключить") : null));
  }
}

function setupLinks() {
  $("link-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = { label: fd.get("label").trim(), days: +fd.get("days"), max_gb: +fd.get("max_gb") };
    if (fd.get("max_files")) body.max_files = +fd.get("max_files");
    try {
      const r = await api("POST", "/api/links", body);
      $("new-link-url").value = location.origin + r.path;
      $("new-link").hidden = false;
      e.target.reset();
      loadLinks();
    } catch (err) { alert(err.message); }
  });
  $("copy-link").addEventListener("click", async () => {
    const inp = $("new-link-url");
    try { await navigator.clipboard.writeText(inp.value); } catch (_) { inp.select(); document.execCommand("copy"); }
    $("copy-link").textContent = "Скопировано ✓";
    setTimeout(() => ($("copy-link").textContent = "Копировать"), 2000);
  });
}

// ================= НАВИГАЦИЯ И ВХОД =================
function selectTab(name) {
  state.tab = name;
  for (const b of document.querySelectorAll(".tab")) b.classList.toggle("active", b.dataset.tab === name);
  show("view-" + name);
  const fail = (e) => alert(e.message);
  if (name === "album") { loadSources(); if (!album.items.length) reloadAlbum(); if (wheel.on) requestAnimationFrame(() => { wheelFit(); wheel.g = null; wheelRender(); }); }
  if (name === "stats") loadStats().catch(fail);
  if (name === "themes") loadThemes().catch(fail);
  if (name === "playlists") loadPlaylists().catch(fail);
  if (name === "reels") loadReels().catch(fail);
  if (name !== "album" && sel.on) endSelect();
  if (name === "folders") loadFolders().catch(fail);
  if (name === "links") loadLinks().catch(fail);
  try { history.replaceState(null, "", "/#" + name); } catch (_) {}
}

function logoutLocal() {
  sessionStorage.removeItem("fc_token");
  state.token = null;
  $("nav").hidden = true;
  clearInterval(liveTimer);
  show("view-login");
}

function startUser() {
  $("nav").hidden = false;
  const want = location.hash.slice(1);
  selectTab(["album", "themes", "playlists", "reels", "upload", "stats", "folders", "links"].includes(want) ? want : "album");
  startLive();
}

async function startGuest(token) {
  state.guest = true;
  state.token = token;
  try {
    const info = await api("GET", "/api/link/info");
    $("guest-title").textContent = `Загрузка для ${info.owner}: «${info.label}»`;
    $("guest-info").textContent = `Можно загрузить фото и видео. Осталось ${fmtBytes(info.bytes_left)}` +
      (info.files_left !== null ? `, ${info.files_left} файлов` : "") + `. Ссылка действует до ${fmtDate(info.expires_at)}`;
    $("picker").setAttribute("accept", "image/*,video/*," + info.extensions.map((x) => "." + x).join(","));
    $("folder-hint").textContent = "Можно выбрать сразу всю папку с фото.";
    show("view-guest", "view-upload");
  } catch (e) {
    $("guest-title").textContent = "Ссылка недействительна";
    $("guest-info").textContent = "Срок действия ссылки истёк или её отключили. Попросите новую у владельца.";
    show("view-guest");
  }
}

function init() {
  setupUpload(); setupAlbum(); setupWheel(); setupViewer(); setupPlaylists(); setupReels(); setupFolders(); setupLinks();
  for (const b of document.querySelectorAll(".tab")) b.addEventListener("click", () => selectTab(b.dataset.tab));
  $("logout").addEventListener("click", async () => { if (document.body.classList.contains("in-app")) return; try { await api("POST", "/api/auth/logout"); } catch (_) {} logoutLocal(); });
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    $("login-error").textContent = "";
    try {
      const r = await api("POST", "/api/auth/login", { username: fd.get("username").trim(), password: fd.get("password"), device_name: navigator.platform || "web", web: true });
      state.token = r.token;
      sessionStorage.setItem("fc_token", r.token);
      e.target.reset();
      startUser();
    } catch (err) { $("login-error").textContent = err.message; }
  });

  // Режим приложения FamilyCloud: приложение открывает /#app=<токен устройства>
  if (location.hash.startsWith("#app=")) {
    const t = decodeURIComponent(location.hash.slice(5).split("&")[0]);
    sessionStorage.setItem("fc_token", t);
    sessionStorage.setItem("fc_app", "1");
    history.replaceState(null, "", "/#album");
  }
  if (sessionStorage.getItem("fc_app")) document.body.classList.add("in-app");

  if (location.pathname === "/u") {
    const token = location.hash.slice(1);
    if (token) return startGuest(token);
  }
  const saved = sessionStorage.getItem("fc_token");
  if (saved) { state.token = saved; startUser(); }
  else show("view-login");
}

init();
