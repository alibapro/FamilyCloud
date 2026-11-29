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
const album = { items: [], keys: new Set(), offset: 0, total: 0, loading: false, done: false, source: "all", kind: "all", lastMonth: null, grid: null };

async function loadSources() {
  const sel = $("album-source");
  const cur = sel.value;
  sel.replaceChildren(el("option", { value: "all" }, "Все фото и видео"), el("option", { value: "mine" }, "Мои загрузки"));
  try {
    const [{ libraries }, { links }] = await Promise.all([api("GET", "/api/libraries"), api("GET", "/api/links")]);
    if (libraries.length) sel.append(el("optgroup", { label: "Папки с компьютера" }, libraries.map((l) => el("option", { value: "lib:" + l.id }, l.name))));
    const used = links.filter((l) => l.used_files > 0);
    if (used.length) sel.append(el("optgroup", { label: "Загружено по ссылкам" }, used.map((l) => el("option", { value: "link:" + l.id }, l.label))));
  } catch (_) {}
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function resetAlbum() {
  Object.assign(album, { items: [], keys: new Set(), offset: 0, total: 0, done: false, lastMonth: null, grid: null });
  $("album").replaceChildren();
  $("album-new").hidden = true;
}

async function loadAlbumPage() {
  if (album.loading || album.done) return;
  album.loading = true;
  try {
    const q = `?source=${encodeURIComponent(album.source)}&kind=${album.kind}&offset=${album.offset}&limit=${PAGE}`;
    const r = await api("GET", "/api/album" + q);
    album.total = r.total;
    album.offset += r.items.length;
    if (r.items.length < PAGE) album.done = true;
    for (const it of r.items) appendTile(it);
    $("album-count").textContent = `${fmtNum(r.total)} ${plural(r.total, "файл", "файла", "файлов")}`;
    $("album-empty").hidden = r.total > 0;
  } catch (e) { $("album-count").textContent = e.message; }
  finally { album.loading = false; }
  if (!album.done && state.tab === "album" && $("album-sentinel").getBoundingClientRect().top < innerHeight + 600) loadAlbumPage();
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

function tile(it, idx) {
  let media;
  const icon = () => el("div", { class: "fileicon" }, it.kind === "video" ? "🎬" : it.kind === "photo" ? "🖼" : "📄");
  if (it.thumb) media = el("img", { src: it.thumb, loading: "lazy", alt: "", onerror: (e) => e.target.replaceWith(icon()) });
  else media = icon();
  const t = el("button", { class: "tile", title: `${it.name}\n${it.album}`, onclick: () => openViewer(idx) }, media);
  if (it.kind === "video" && it.thumb) t.append(el("span", { class: "play" }, "▶"));
  return t;
}

let liveTimer = null;
function startLive() {
  clearInterval(liveTimer);
  liveTimer = setInterval(async () => {
    if (state.tab !== "album" || document.hidden || !$("viewer").hidden) return;
    try {
      const r = await api("GET", `/api/album?source=${encodeURIComponent(album.source)}&kind=${album.kind}&offset=0&limit=60`);
      const fresh = r.items.filter((i) => !album.keys.has(i.key));
      if (!fresh.length) return;
      if (scrollY < 300) reloadAlbum();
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
  $("album-new").addEventListener("click", () => { scrollTo({ top: 0 }); reloadAlbum(); });
  new IntersectionObserver((ents) => { if (ents[0].isIntersecting && state.tab === "album") loadAlbumPage(); }, { rootMargin: "800px" }).observe($("album-sentinel"));
}

// ================= ПРОСМОТР =================
let vIndex = -1;
function openViewer(idx) {
  vIndex = idx;
  renderViewer();
  $("viewer").hidden = false;
  document.body.style.overflow = "hidden";
}
function renderViewer() {
  const it = album.items[vIndex];
  if (!it) return;
  const body = $("viewer-body");
  body.replaceChildren();
  if (it.kind === "video" && it.view) body.append(el("video", { src: it.view, controls: true, autoplay: true, playsinline: true, preload: "metadata" }));
  else if (it.kind === "photo" && it.view) {
    const img = el("img", { src: it.thumb || it.view, alt: "" });
    body.append(img);
    if (it.thumb) { const full = new Image(); full.onload = () => { if (album.items[vIndex] === it) img.src = it.view; }; full.src = it.view; }
  } else {
    if (it.thumb) body.append(el("img", { src: it.thumb, alt: "" }));
    else body.append(el("div", { class: "fileicon big" }, it.kind === "video" ? "🎬" : "📄"));
    body.append(el("p", { class: "muted" }, "Этот формат браузер не показывает — скачайте файл."));
  }
  $("viewer-name").textContent = it.name;
  $("viewer-meta").textContent = ` · ${it.album} · ${fmtMs(it.t)} · ${fmtBytes(it.size)} · ${vIndex + 1} из ${fmtNum(album.total)}`;
  $("viewer-dl").href = it.download;
  $("viewer-prev").disabled = vIndex <= 0;
  $("viewer-next").disabled = vIndex >= album.items.length - 1 && album.done;
  if (vIndex > album.items.length - 10 && !album.done) loadAlbumPage();
  const nx = album.items[vIndex + 1];
  if (nx && nx.kind === "photo" && nx.view) new Image().src = nx.view;
}
async function step(d) {
  const n = vIndex + d;
  if (n < 0) return;
  if (n >= album.items.length) { if (album.done) return; await loadAlbumPage(); if (n >= album.items.length) return; }
  vIndex = n; renderViewer();
}
function closeViewer() { $("viewer").hidden = true; $("viewer-body").replaceChildren(); document.body.style.overflow = ""; }

function setupViewer() {
  $("viewer-close").addEventListener("click", closeViewer);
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
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    else if (dy > 120) closeViewer();
    x0 = null;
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
  if (name === "album") { loadSources(); if (!album.items.length) reloadAlbum(); }
  if (name === "stats") loadStats().catch(fail);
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
  selectTab(["album", "upload", "stats", "folders", "links"].includes(want) ? want : "album");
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
  setupUpload(); setupAlbum(); setupViewer(); setupFolders(); setupLinks();
  for (const b of document.querySelectorAll(".tab")) b.addEventListener("click", () => selectTab(b.dataset.tab));
  $("logout").addEventListener("click", async () => { try { await api("POST", "/api/auth/logout"); } catch (_) {} logoutLocal(); });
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

  if (location.pathname === "/u") {
    const token = location.hash.slice(1);
    if (token) return startGuest(token);
  }
  const saved = sessionStorage.getItem("fc_token");
  if (saved) { state.token = saved; startUser(); }
  else show("view-login");
}

init();
