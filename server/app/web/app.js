"use strict";
// FamilyCloud — веб-интерфейс. Весь текст выводится через textContent (защита от XSS).

const CHUNK = 8 * 1024 * 1024;       // 8 МБ — меньше лимита Cloudflare (100 МБ на запрос)
const PARALLEL = 2;                  // сколько файлов грузим одновременно
const $ = (id) => document.getElementById(id);

const state = {
  token: null,
  guest: false,
  filesCursor: 0,
};

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

function fmtBytes(b) {
  if (!b) return "0 Б";
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(1) + " ГБ";
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + " МБ";
  return Math.max(1, Math.round(b / 1024)) + " КБ";
}
const fmtDate = (sec) => new Date(sec * 1000).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(method, path, body) {
  const headers = {};
  if (state.token) headers.Authorization = "Bearer " + state.token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = {};
  try { data = await r.json(); } catch (_) { /* пустой ответ */ }
  if (r.status === 401 && !state.guest && state.token) { logoutLocal(); }
  if (!r.ok && r.status !== 202 && r.status !== 409) throw new ApiError(r.status, data.detail || "Ошибка " + r.status);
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

function show(...ids) {
  for (const s of document.querySelectorAll("main > section")) s.hidden = !ids.includes(s.id);
}

// ---------- загрузка ----------
const queue = [];
let active = 0;

function addFiles(files) {
  for (const f of files) {
    const bar = el("div", { class: "bar" });
    const status = el("span", { class: "status muted" }, "в очереди");
    const li = el("li", {}, el("div", { class: "row between" }, el("span", { class: "name" }, f.name), el("span", { class: "muted" }, fmtBytes(f.size))),
      el("div", { class: "progress" }, bar), status);
    $("queue").prepend(li);
    queue.push({ file: f, bar, status, li });
  }
  pump();
}

function pump() {
  while (active < PARALLEL && queue.length) {
    const job = queue.shift();
    active++;
    uploadOne(job).finally(() => { active--; pump(); });
  }
}

async function uploadOne({ file, bar, status, li }) {
  const set = (text, cls) => { status.textContent = text; status.className = "status " + (cls || "muted"); };
  try {
    set("подготовка…");
    const init = await withRetry(() => api("POST", "/api/uploads", { filename: file.name, size: file.size, taken_at: file.lastModified || null }));
    if (init.status === "exists") { bar.style.width = "100%"; set("уже есть в облаке", "ok"); li.classList.add("done"); return; }
    const id = init.upload_id;
    let offset = init.offset || 0;
    for (let round = 0; round < 3; round++) {
      while (offset < file.size) {
        const from = offset;
        const blob = file.slice(from, Math.min(from + CHUNK, file.size));
        offset = await withRetry(async () => {
          const r = await fetch(`/api/uploads/${id}?offset=${from}`, {
            method: "PUT", headers: { Authorization: "Bearer " + state.token, "Content-Type": "application/octet-stream" }, body: blob,
          });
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
      if (res.state !== "done") { offset = res.offset || 0; continue; }  // сервер перезапускался — догружаем
      bar.style.width = "100%";
      set(res.status === "exists" ? "уже есть в облаке" : (res.mirrored ? "сохранено ✓ (2 копии)" : "сохранено ✓"), "ok");
      li.classList.add("done");
      return;
    }
    throw new Error("не удалось завершить загрузку");
  } catch (e) {
    set("ошибка: " + e.message, "error");
    li.classList.add("failed");
  }
}

function setupDrop() {
  const drop = $("drop");
  $("picker").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
  window.addEventListener("beforeunload", (e) => { if (active || queue.length) { e.preventDefault(); e.returnValue = ""; } });
}

// ---------- мои файлы ----------
async function loadFiles(reset) {
  if (reset) { $("grid").replaceChildren(); state.filesCursor = 0; }
  const me = await api("GET", "/api/me");
  $("files-summary").textContent = `${me.files} файлов, ${fmtBytes(me.bytes)} · свободно ${fmtBytes(me.free_bytes)}` + (me.mirror ? " · 2 копии на разных дисках" : "");
  const q = state.filesCursor ? `?before_id=${state.filesCursor}&limit=60` : "?before_id=999999999999&limit=60";
  const { files } = await api("GET", "/api/files" + q);
  for (const f of files) $("grid").append(tile(f));
  if (files.length) state.filesCursor = files[files.length - 1].id;
  $("more-files").hidden = files.length < 60;
  if (!files.length && reset) $("grid").append(el("p", { class: "muted" }, "Пока пусто — загрузите первые файлы."));
}

function tile(f) {
  let media;
  if (f.kind === "image" && f.inline) media = el("img", { src: f.url, loading: "lazy", alt: "" });
  else if (f.kind === "video" && f.inline) media = el("video", { src: f.url + "#t=0.1", preload: "metadata", muted: true });
  else media = el("div", { class: "fileicon" }, f.kind === "video" ? "🎬" : f.kind === "image" ? "🖼" : "📄");
  const t = el("button", { class: "tile", title: f.original_name, onclick: () => openViewer(f) }, media,
    el("span", { class: "tile-name" }, f.original_name),
    f.link_label ? el("span", { class: "badge" }, "по ссылке: " + f.link_label) : null);
  if (f.kind === "video") t.append(el("span", { class: "play" }, "▶"));
  return t;
}

function openViewer(f) {
  const body = $("viewer-body");
  body.replaceChildren();
  if (f.kind === "image" && f.inline) body.append(el("img", { src: f.url, alt: "" }));
  else if (f.kind === "video" && f.inline) body.append(el("video", { src: f.url, controls: true, autoplay: true, playsinline: true }));
  else body.append(el("div", { class: "fileicon big" }, "📄"), el("p", { class: "muted" }, "Предпросмотр недоступен для этого формата — скачайте файл."));
  $("viewer-name").textContent = `${f.original_name} · ${fmtBytes(f.size)}`;
  $("viewer-dl").href = f.download_url;
  $("viewer").hidden = false;
}
function closeViewer() { $("viewer").hidden = true; $("viewer-body").replaceChildren(); }

// ---------- ссылки ----------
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

// ---------- навигация и вход ----------
function selectTab(name) {
  for (const b of document.querySelectorAll(".tab")) b.classList.toggle("active", b.dataset.tab === name);
  show("view-" + name);
  if (name === "files") loadFiles(true).catch((e) => alert(e.message));
  if (name === "links") loadLinks().catch((e) => alert(e.message));
}

function logoutLocal() {
  sessionStorage.removeItem("fc_token");
  state.token = null;
  $("nav").hidden = true;
  show("view-login");
}

async function startUser() {
  $("nav").hidden = false;
  selectTab("upload");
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
    show("view-guest", "view-upload");
  } catch (e) {
    $("guest-title").textContent = "Ссылка недействительна";
    $("guest-info").textContent = "Срок действия ссылки истёк или её отключили. Попросите новую у владельца.";
    show("view-guest");
  }
}

function init() {
  setupDrop();
  setupLinks();
  for (const b of document.querySelectorAll(".tab")) b.addEventListener("click", () => selectTab(b.dataset.tab));
  $("logout").addEventListener("click", async () => { try { await api("POST", "/api/auth/logout"); } catch (_) {} logoutLocal(); });
  $("refresh-files").addEventListener("click", () => loadFiles(true));
  $("more-files").addEventListener("click", () => loadFiles(false));
  $("viewer-close").addEventListener("click", closeViewer);
  $("viewer").addEventListener("click", (e) => { if (e.target.id === "viewer") closeViewer(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeViewer(); });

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
