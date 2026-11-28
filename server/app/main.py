"""FamilyCloud — семейное облако на своих дисках.

Доступ:
  * пользователи с паролем (телефонное приложение и браузер);
  * ссылки-приглашения: человек открывает ссылку и загружает фото/видео в папку владельца,
    не видя ничего другого.
Наружу сервер выставляется через Cloudflare Tunnel или Tailscale; сам слушает только 127.0.0.1.
"""
import hashlib
import hmac
import logging
import mimetypes
import os
import re
import secrets
import threading
import time
from collections import defaultdict
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from logging.handlers import RotatingFileHandler
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from . import config, db, maint, security
from .storage import HEX64, Storage, safe_name, sha256_file

CFG = config.load()
db.init(CFG)
STORE = Storage(CFG)
LIMITER = security.Limiter(CFG.max_login_attempts, CFG.lockout_minutes * 60)
WEB_DIR = Path(__file__).parent / "web"

CFG.meta_dir.mkdir(parents=True, exist_ok=True)
log = logging.getLogger("familycloud")
if not log.handlers:
    log.setLevel(logging.INFO)
    h = RotatingFileHandler(CFG.meta_dir / "server.log", maxBytes=5_000_000, backupCount=5, encoding="utf-8")
    h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    log.addHandler(h)
    log.addHandler(logging.StreamHandler())


def _load_secret() -> bytes:
    """Секрет для подписи временных ссылок на просмотр. Создаётся один раз."""
    p = CFG.meta_dir / "secret.key"
    if not p.exists():
        p.write_bytes(secrets.token_bytes(32))
    return p.read_bytes()


SECRET = _load_secret()

# Ссылки-приглашения принимают только фото и видео
MEDIA_EXT = {
    "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "dng", "raw", "cr2", "nef", "arw",
    "mp4", "mov", "m4v", "avi", "mkv", "webm", "3gp", "mts", "m2ts", "wmv",
}
# Эти типы можно показывать прямо в браузере; всё остальное — только скачивание
SAFE_INLINE = {
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp",
    "video/mp4", "video/webm", "video/quicktime", "video/x-m4v",
}
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("video/x-m4v", ".m4v")

_upload_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)
_locks_guard = threading.Lock()
_finalize_state: dict[str, dict] = {}  # upload_id -> {"user_id", "state", ...}


def upload_lock(upload_id: str) -> threading.Lock:
    with _locks_guard:
        return _upload_locks[upload_id]


# --- фоновое обслуживание -------------------------------------------------
_stop = threading.Event()


def _maintenance_loop():
    while not _stop.is_set():
        try:
            maint.retry_mirrors(CFG, STORE)
            maint.backup_db(CFG)
            maint.cleanup_stale_uploads(CFG, STORE)
        except Exception:
            log.exception("Ошибка обслуживания")
        _stop.wait(900)


@asynccontextmanager
async def lifespan(app):
    if os.environ.get("FAMILYCLOUD_NO_MAINT") != "1":
        threading.Thread(target=_maintenance_loop, daemon=True).start()
    log.info("Сервер запущен. Основной диск: %s, зеркало: %s", CFG.primary, CFG.mirror or "нет")
    yield
    _stop.set()


app = FastAPI(title="FamilyCloud", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

PAGE_CSP = (
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self'; style-src 'self'; "
    "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers.setdefault("Content-Security-Policy", PAGE_CSP)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    resp.headers.setdefault("Cache-Control", "no-store")
    resp.headers["Strict-Transport-Security"] = "max-age=31536000"
    return resp


def client_ip(request: Request) -> str:
    ip = request.client.host if request.client else "?"
    if CFG.trust_proxy and ip in ("127.0.0.1", "::1"):
        # Cloudflare Tunnel передаёт настоящий IP посетителя в CF-Connecting-IP
        cf = request.headers.get("cf-connecting-ip")
        if cf:
            return cf.strip()[:64]
        fwd = request.headers.get("x-forwarded-for")
        if fwd:
            return fwd.split(",")[0].strip()[:64]
    return ip


def is_internet(request: Request) -> bool:
    """Запрос пришёл из публичного интернета (Cloudflare Tunnel или Tailscale Funnel),
    а не с этого компьютера и не с устройства вашей сети Tailscale."""
    if not (request.client and request.client.host in ("127.0.0.1", "::1")):
        return False
    if request.headers.get("cf-connecting-ip"):
        return True
    host = request.headers.get("host", "").split(":")[0].lower()
    # Tailscale добавляет Tailscale-User-Login только своим устройствам; через Funnel его нет
    # (и подделать его нельзя — Tailscale вырезает этот заголовок из входящих запросов)
    if host.endswith(".ts.net") and not request.headers.get("tailscale-user-login"):
        return True
    return False


# --- аутентификация --------------------------------------------------------
@dataclass
class Principal:
    kind: str            # "device" (пользователь) или "link" (гость по ссылке)
    user_id: int         # владелец файлов
    username: str
    folder: str          # куда класть загрузки
    ip: str
    device_id: int | None = None
    link: dict | None = field(default=None)


def _label_folder(label: str) -> str:
    """Название ссылки -> имя папки: без слэшей и «..»."""
    return safe_name(re.sub(r"\.{2,}", ".", re.sub(r"[/\\]+", "-", label)))


def auth(request: Request, authorization: str = Header(default="")) -> Principal:
    if not authorization.startswith("Bearer "):
        raise HTTPException(401, "Требуется вход")
    raw = authorization[7:].strip()
    if not raw or len(raw) > 200:
        raise HTTPException(401, "Требуется вход")
    th = security.token_hash(raw)
    now = int(time.time())
    ip = client_ip(request)
    with db.conn(CFG) as c:
        row = c.execute(
            "SELECT d.id AS did, d.expires_at, u.id AS uid, u.username, u.folder "
            "FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash=? AND d.revoked=0",
            (th,),
        ).fetchone()
        if row and row["expires_at"] >= now:
            c.execute("UPDATE devices SET last_seen=?, last_ip=? WHERE id=?", (now, ip, row["did"]))
            return Principal("device", row["uid"], row["username"], row["folder"], ip, device_id=row["did"])
        lk = c.execute(
            "SELECT l.*, u.username, u.folder FROM links l JOIN users u ON u.id=l.owner_id "
            "WHERE l.token_hash=? AND l.revoked=0",
            (th,),
        ).fetchone()
        if lk and lk["expires_at"] >= now:
            folder = f"{lk['folder']}/Входящие/{_label_folder(lk['label'])}"
            return Principal("link", lk["owner_id"], lk["username"], folder, ip, link=dict(lk))
    raise HTTPException(401, "Ссылка или сессия недействительна")


def auth_user(p: Principal = Depends(auth)) -> Principal:
    if p.kind != "device":
        raise HTTPException(403, "Недоступно по гостевой ссылке")
    return p


class LoginIn(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)
    device_name: str = Field(default="phone", max_length=64)
    web: bool = False  # вход из браузера — короткая сессия


@app.post("/api/auth/login")
def login(body: LoginIn, request: Request):
    ip = client_ip(request)
    if not CFG.internet_login and is_internet(request):
        raise HTTPException(403, "Вход по паролю из интернета отключён. Гостевые ссылки работают.")
    ukey, ikey = "u:" + body.username.lower(), "ip:" + ip
    if LIMITER.blocked(ukey) or LIMITER.blocked(ikey, limit=CFG.max_login_attempts * 4):
        raise HTTPException(429, f"Слишком много попыток. Подождите {CFG.lockout_minutes} мин.")
    with db.conn(CFG) as c:
        u = c.execute("SELECT * FROM users WHERE username=?", (body.username,)).fetchone()
        ok = security.verify_password(u["pw_hash"] if u else security.DUMMY_HASH, body.password)
        if not (u and ok):
            LIMITER.fail(ukey)
            LIMITER.fail(ikey)
            db.audit(c, u["id"] if u else None, "login_failed", ip, body.username)
            log.warning("Неудачный вход: %s с %s", body.username, ip)
            raise HTTPException(401, "Неверный логин или пароль")
        LIMITER.reset(ukey)
        token, th = security.new_token()
        now = int(time.time())
        expires = now + (12 * 3600 if body.web else CFG.token_days * 86400)
        name = ("Браузер " + body.device_name) if body.web else body.device_name
        c.execute(
            "INSERT INTO devices(user_id, name, token_hash, created_at, expires_at, last_seen, last_ip) VALUES(?,?,?,?,?,?,?)",
            (u["id"], name[:64], th, now, expires, now, ip),
        )
        db.audit(c, u["id"], "login", ip, name)
    log.info("Вход: %s (%s) с %s", u["username"], name, ip)
    return {"token": token, "username": u["username"], "expires_at": expires, "is_admin": bool(u["is_admin"])}


@app.post("/api/auth/logout")
def logout(p: Principal = Depends(auth_user)):
    with db.conn(CFG) as c:
        c.execute("UPDATE devices SET revoked=1 WHERE id=?", (p.device_id,))
        db.audit(c, p.user_id, "logout", p.ip)
    return {"ok": True}


@app.get("/api/health")
def health():
    return {"ok": True}


@app.get("/api/me")
def me(p: Principal = Depends(auth_user)):
    with db.conn(CFG) as c:
        r = c.execute("SELECT COUNT(*) n, COALESCE(SUM(size),0) s FROM files WHERE user_id=?", (p.user_id,)).fetchone()
    return {
        "username": p.username,
        "files": r["n"],
        "bytes": r["s"],
        "free_bytes": STORE.free_bytes(),
        "mirror": STORE.mirror is not None,
    }


# --- ссылки-приглашения -----------------------------------------------------
class LinkIn(BaseModel):
    label: str = Field(min_length=1, max_length=60)
    days: int = Field(default=7, ge=1, le=365)
    max_gb: float = Field(default=20, gt=0, le=2000)
    max_files: int | None = Field(default=None, ge=1, le=100000)


@app.post("/api/links")
def create_link(body: LinkIn, p: Principal = Depends(auth_user)):
    token, th = security.new_token()
    now = int(time.time())
    exp = now + body.days * 86400
    with db.conn(CFG) as c:
        cur = c.execute(
            "INSERT INTO links(owner_id, token_hash, label, created_at, expires_at, max_bytes, max_files) VALUES(?,?,?,?,?,?,?)",
            (p.user_id, th, body.label.strip(), now, exp, int(body.max_gb * 1024**3), body.max_files),
        )
        db.audit(c, p.user_id, "link_created", p.ip, body.label)
    # токен передаётся после «#», поэтому он не попадает в логи сервера и Cloudflare
    return {"id": cur.lastrowid, "token": token, "path": f"/u#{token}", "expires_at": exp}


@app.get("/api/links")
def list_links(p: Principal = Depends(auth_user)):
    with db.conn(CFG) as c:
        rows = c.execute(
            "SELECT id, label, created_at, expires_at, max_bytes, max_files, used_bytes, used_files, revoked "
            "FROM links WHERE owner_id=? ORDER BY id DESC",
            (p.user_id,),
        ).fetchall()
    now = int(time.time())
    return {"links": [dict(r) | {"active": (not r["revoked"]) and r["expires_at"] >= now} for r in rows]}


@app.delete("/api/links/{link_id}")
def revoke_link(link_id: int, p: Principal = Depends(auth_user)):
    with db.conn(CFG) as c:
        n = c.execute("UPDATE links SET revoked=1 WHERE id=? AND owner_id=?", (link_id, p.user_id)).rowcount
        db.audit(c, p.user_id, "link_revoked", p.ip, str(link_id))
    if not n:
        raise HTTPException(404, "Ссылка не найдена")
    return {"ok": True}


@app.get("/api/link/info")
def link_info(p: Principal = Depends(auth)):
    if p.kind != "link":
        raise HTTPException(400, "Это не гостевая ссылка")
    lk = p.link
    return {
        "label": lk["label"],
        "owner": p.username,
        "expires_at": lk["expires_at"],
        "bytes_left": max(0, lk["max_bytes"] - lk["used_bytes"]),
        "files_left": None if lk["max_files"] is None else max(0, lk["max_files"] - lk["used_files"]),
        "extensions": sorted(MEDIA_EXT),
    }


# --- загрузка с докачкой ---------------------------------------------------
class InitIn(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    size: int = Field(ge=0)
    sha256: str | None = Field(default=None, max_length=64)  # браузер может не передавать
    taken_at: int | None = None  # мс с 1970


def _get_upload(c, p: Principal, upload_id: str):
    if not re.fullmatch(r"[0-9a-f]{32}", upload_id):
        raise HTTPException(404, "Загрузка не найдена")
    up = c.execute("SELECT * FROM uploads WHERE id=? AND user_id=?", (upload_id, p.user_id)).fetchone()
    if not up:
        raise HTTPException(404, "Загрузка не найдена")
    if p.kind == "link" and up["link_id"] != p.link["id"]:
        raise HTTPException(404, "Загрузка не найдена")
    return up


def _ext(name: str) -> str:
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


@app.post("/api/uploads")
def init_upload(body: InitIn, p: Principal = Depends(auth)):
    sha = (body.sha256 or "").lower()
    if sha and not HEX64.match(sha):
        raise HTTPException(400, "Неверный sha256")
    if body.size > CFG.max_file_bytes:
        raise HTTPException(413, "Файл слишком большой")
    link_id = None
    with db.conn(CFG) as c:
        if p.kind == "link":
            link_id = p.link["id"]
            if _ext(body.filename) not in MEDIA_EXT:
                raise HTTPException(415, "По этой ссылке можно загружать только фото и видео")
            lk = c.execute("SELECT * FROM links WHERE id=?", (link_id,)).fetchone()
            pending = c.execute(
                "SELECT COALESCE(SUM(size),0) s, COUNT(*) n FROM uploads WHERE link_id=?", (link_id,)
            ).fetchone()
            if lk["max_files"] is not None and lk["used_files"] + pending["n"] >= lk["max_files"]:
                raise HTTPException(403, "Достигнут лимит количества файлов для этой ссылки")
            if lk["used_bytes"] + pending["s"] + body.size > lk["max_bytes"]:
                raise HTTPException(403, "Достигнут лимит объёма для этой ссылки")
        if sha:
            f = c.execute("SELECT id FROM files WHERE user_id=? AND sha256=?", (p.user_id, sha)).fetchone()
            if f:
                return {"status": "exists", "file_id": f["id"]}
            up = c.execute(
                "SELECT id FROM uploads WHERE user_id=? AND sha256=? AND size=? AND link_id IS ?",
                (p.user_id, sha, body.size, link_id),
            ).fetchone()
            if up:
                return {"status": "pending", "upload_id": up["id"], "offset": STORE.part_size(up["id"])}
        if STORE.free_bytes() - body.size < CFG.min_free_bytes:
            log.error("Мало места на дисках")
            raise HTTPException(507, "На сервере заканчивается место")
        uid = secrets.token_hex(16)
        c.execute(
            "INSERT INTO uploads(id, user_id, filename, size, sha256, taken_at, created_at, link_id) VALUES(?,?,?,?,?,?,?,?)",
            (uid, p.user_id, body.filename, body.size, sha, body.taken_at, int(time.time()), link_id),
        )
    STORE.part_path(uid).touch()
    return {"status": "pending", "upload_id": uid, "offset": 0}


@app.get("/api/uploads/{upload_id}")
def upload_status(upload_id: str, p: Principal = Depends(auth)):
    st = _finalize_state.get(upload_id)
    if st and st["user_id"] == p.user_id:
        return {k: v for k, v in st.items() if k != "user_id"}
    with db.conn(CFG) as c:
        up = _get_upload(c, p, upload_id)
    return {"state": "receiving", "offset": STORE.part_size(up["id"]), "size": up["size"]}


@app.put("/api/uploads/{upload_id}")
async def put_chunk(upload_id: str, offset: int, request: Request, p: Principal = Depends(auth)):
    cl = request.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > CFG.chunk_max_bytes:
        raise HTTPException(413, "Слишком большой кусок")
    with db.conn(CFG) as c:
        up = _get_upload(c, p, upload_id)
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > CFG.chunk_max_bytes:
            raise HTTPException(413, "Слишком большой кусок")

    def write():
        with upload_lock(upload_id):
            part = STORE.part_path(upload_id)
            cur = part.stat().st_size if part.exists() else 0
            if offset != cur:
                return cur, False
            if cur + len(data) > up["size"]:
                raise HTTPException(400, "Данных больше, чем заявленный размер")
            with open(part, "ab") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            return cur + len(data), True

    new_offset, ok = await run_in_threadpool(write)
    if not ok:
        return JSONResponse(status_code=409, content={"detail": "Смещение не совпадает", "offset": new_offset})
    return {"offset": new_offset}


class _Incomplete(Exception):
    def __init__(self, offset: int):
        self.offset = offset


def _finalize(up, p: Principal) -> dict:
    """Проверка хеша, раскладка по папкам, зеркало, запись в БД. Вызывается под upload_lock."""
    upload_id = up["id"]
    part = STORE.part_path(upload_id)
    size = part.stat().st_size if part.exists() else 0
    if size != up["size"]:
        raise _Incomplete(size)
    actual = sha256_file(part)
    if up["sha256"] and actual != up["sha256"]:
        part.unlink(missing_ok=True)
        with db.conn(CFG) as c:
            c.execute("DELETE FROM uploads WHERE id=?", (upload_id,))
            db.audit(c, p.user_id, "hash_mismatch", p.ip, up["filename"])
        log.warning("Хеш не совпал: %s (%s)", up["filename"], p.username)
        raise HTTPException(422, "Контрольная сумма не совпала — файл будет загружен заново")

    with db.conn(CFG) as c:
        f = c.execute("SELECT id FROM files WHERE user_id=? AND sha256=?", (p.user_id, actual)).fetchone()
        if f:
            part.unlink(missing_ok=True)
            c.execute("DELETE FROM uploads WHERE id=?", (upload_id,))
            return {"status": "exists", "file_id": f["id"], "mirrored": True, "sha256": actual}

    rel = STORE.place(part, p.folder, up["filename"], up["taken_at"], actual)
    mirrored = False
    try:
        mirrored = STORE.mirror_copy(rel, actual)
    except Exception as e:
        log.error("Не удалось записать зеркало %s: %s (повторим позже)", rel, e)

    with db.conn(CFG) as c:
        c.execute("BEGIN IMMEDIATE")
        cur = c.execute(
            "INSERT INTO files(user_id, sha256, size, rel_path, original_name, taken_at, created_at, mirrored, last_verified, link_id) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            (p.user_id, actual, up["size"], rel, safe_name(up["filename"]), up["taken_at"], int(time.time()),
             int(mirrored), int(time.time()), up["link_id"]),
        )
        c.execute("DELETE FROM uploads WHERE id=?", (upload_id,))
        if up["link_id"]:
            c.execute("UPDATE links SET used_files=used_files+1, used_bytes=used_bytes+? WHERE id=?",
                      (up["size"], up["link_id"]))
        c.execute("COMMIT")
        file_id = cur.lastrowid
    if p.kind == "link":
        log.info("Гость по ссылке «%s» (%s) загрузил %s", p.link["label"], p.ip, rel)
    return {"status": "stored", "file_id": file_id, "mirrored": mirrored or STORE.mirror is None, "sha256": actual}


def _finalize_bg(up, p: Principal):
    uid = up["id"]
    try:
        with upload_lock(uid):
            res = _finalize(up, p)
        _finalize_state[uid] = {"user_id": p.user_id, "state": "done", **res}
    except _Incomplete as e:
        _finalize_state[uid] = {"user_id": p.user_id, "state": "incomplete", "offset": e.offset}
    except HTTPException as e:
        _finalize_state[uid] = {"user_id": p.user_id, "state": "failed", "detail": e.detail}
    except Exception as e:
        log.exception("Ошибка сохранения %s", uid)
        _finalize_state[uid] = {"user_id": p.user_id, "state": "failed", "detail": f"Ошибка сервера: {e}"}
    finally:
        with _locks_guard:
            _upload_locks.pop(uid, None)


@app.post("/api/uploads/{upload_id}/complete")
def complete_upload(upload_id: str, background: int = 0, p: Principal = Depends(auth)):
    """background=1: проверка большого файла идёт в фоне (через Cloudflare запрос ограничен 100 с),
    клиент опрашивает GET /api/uploads/{id}."""
    st = _finalize_state.get(upload_id)
    if st and st["user_id"] == p.user_id:
        return {k: v for k, v in st.items() if k != "user_id"}
    with db.conn(CFG) as c:
        up = _get_upload(c, p, upload_id)
    if background:
        if len(_finalize_state) > 2000:  # не копим результаты бесконечно
            for k in list(_finalize_state)[:1000]:
                _finalize_state.pop(k, None)
        _finalize_state[upload_id] = {"user_id": p.user_id, "state": "processing"}
        threading.Thread(target=_finalize_bg, args=(up, p), daemon=True).start()
        return JSONResponse(status_code=202, content={"state": "processing"})
    try:
        with upload_lock(upload_id):
            return _finalize(up, p)
    except _Incomplete as e:
        return JSONResponse(status_code=409, content={"detail": "Файл загружен не полностью", "offset": e.offset})
    finally:
        with _locks_guard:
            _upload_locks.pop(upload_id, None)


# --- проверка перед удалением с телефона ------------------------------------
class VerifyIn(BaseModel):
    hashes: list[str] = Field(max_length=5000)
    deep: bool = False


@app.post("/api/files/verify")
def verify(body: VerifyIn, p: Principal = Depends(auth_user)):
    """Файл «безопасен», только если он есть на основном диске И на зеркале (если оно настроено)."""
    safe, unsafe = [], []
    with db.conn(CFG) as c:
        for h in body.hashes:
            h = h.lower()
            row = HEX64.match(h) and c.execute(
                "SELECT id, rel_path, size, mirrored FROM files WHERE user_id=? AND sha256=?", (p.user_id, h)
            ).fetchone()
            if not row:
                unsafe.append(h)
                continue
            sha = h if body.deep else None
            ok = STORE.copy_ok(STORE.primary, row["rel_path"], row["size"], sha)
            if ok and STORE.mirror is not None:
                if not row["mirrored"]:
                    try:
                        STORE.mirror_copy(row["rel_path"], h)
                        c.execute("UPDATE files SET mirrored=1 WHERE id=?", (row["id"],))
                    except Exception as e:
                        log.warning("Зеркало недоступно: %s", e)
                ok = STORE.copy_ok(STORE.mirror, row["rel_path"], row["size"], sha)
            (safe if ok else unsafe).append(h)
        db.audit(c, p.user_id, "verify", p.ip, f"safe={len(safe)} unsafe={len(unsafe)}")
    return {"safe": safe, "unsafe": unsafe}


# --- просмотр и скачивание --------------------------------------------------
def _sign(file_id: int, user_id: int, exp: int) -> str:
    return hmac.new(SECRET, f"{file_id}:{user_id}:{exp}".encode(), hashlib.sha256).hexdigest()[:40]


def _raw_url(file_id: int, user_id: int, download: bool = False) -> str:
    exp = int(time.time()) + 3600
    return f"/api/raw/{file_id}?u={user_id}&e={exp}&s={_sign(file_id, user_id, exp)}" + ("&dl=1" if download else "")


@app.get("/api/files")
def list_files(after_id: int = 0, before_id: int = 0, limit: int = 200, p: Principal = Depends(auth_user)):
    limit = max(1, min(limit, 1000))
    with db.conn(CFG) as c:
        if before_id:
            rows = c.execute(
                "SELECT f.id, f.original_name, f.size, f.sha256, f.taken_at, f.created_at, f.rel_path, l.label AS link_label "
                "FROM files f LEFT JOIN links l ON l.id=f.link_id WHERE f.user_id=? AND f.id<? ORDER BY f.id DESC LIMIT ?",
                (p.user_id, before_id, limit),
            ).fetchall()
        else:
            rows = c.execute(
                "SELECT f.id, f.original_name, f.size, f.sha256, f.taken_at, f.created_at, f.rel_path, l.label AS link_label "
                "FROM files f LEFT JOIN links l ON l.id=f.link_id WHERE f.user_id=? AND f.id>? ORDER BY f.id LIMIT ?",
                (p.user_id, after_id, limit),
            ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        mime = mimetypes.guess_type(r["original_name"])[0] or ""
        d["kind"] = "image" if mime.startswith("image/") else "video" if mime.startswith("video/") else "file"
        d["inline"] = mime in SAFE_INLINE
        d["url"] = _raw_url(r["id"], p.user_id)
        d["download_url"] = _raw_url(r["id"], p.user_id, download=True)
        out.append(d)
    return {"files": out}


def _send_file(r, download: bool):
    for root in (STORE.primary, STORE.mirror):
        if STORE.copy_ok(root, r["rel_path"], r["size"]):
            path = STORE.resolve(root, r["rel_path"])
            mime = mimetypes.guess_type(r["original_name"])[0] or "application/octet-stream"
            inline = (not download) and mime in SAFE_INLINE
            resp = FileResponse(
                path,
                media_type=mime if inline else "application/octet-stream",
                filename=r["original_name"],
                content_disposition_type="inline" if inline else "attachment",
            )
            # загруженный файл никогда не исполняется как страница нашего сайта
            resp.headers["Content-Security-Policy"] = "default-src 'none'; media-src 'self'; img-src 'self'; sandbox"
            resp.headers["Cache-Control"] = "private, max-age=3600"
            return resp
    raise HTTPException(503, "Файл временно недоступен (диск отключён?)")


@app.get("/api/raw/{file_id}")
def raw(file_id: int, u: int, e: int, s: str, dl: int = 0):
    if e < time.time() or not hmac.compare_digest(_sign(file_id, u, e), s):
        raise HTTPException(403, "Ссылка устарела — обновите страницу")
    with db.conn(CFG) as c:
        r = c.execute("SELECT * FROM files WHERE id=? AND user_id=?", (file_id, u)).fetchone()
    if not r:
        raise HTTPException(404, "Файл не найден")
    return _send_file(r, bool(dl))


@app.get("/api/files/{file_id}/download")
def download(file_id: int, p: Principal = Depends(auth_user)):
    with db.conn(CFG) as c:
        r = c.execute("SELECT * FROM files WHERE id=? AND user_id=?", (file_id, p.user_id)).fetchone()
    if not r:
        raise HTTPException(404, "Файл не найден")
    return _send_file(r, True)


# --- веб-интерфейс -----------------------------------------------------------
_STATIC = {"app.js": "text/javascript", "style.css": "text/css", "icon.svg": "image/svg+xml"}


@app.get("/")
@app.get("/u")
def web_index():
    return FileResponse(WEB_DIR / "index.html", media_type="text/html; charset=utf-8")


@app.get("/static/{name}")
def web_static(name: str):
    if name not in _STATIC:
        raise HTTPException(404)
    resp = FileResponse(WEB_DIR / name, media_type=_STATIC[name])
    resp.headers["Cache-Control"] = "no-cache"
    return resp
