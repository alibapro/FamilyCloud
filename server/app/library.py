"""Подключённые папки («библиотеки»): существующие папки с фото и видео на дисках компьютера.

Файлы НЕ копируются и НЕ изменяются — облако только индексирует и показывает их.
Новые файлы в папке подхватываются при пересканировании (автоматически каждые 15 минут).
"""
import logging
import os
import threading
import time
from pathlib import Path

from . import db
from .media import MEDIA_EXT, exif_taken_ms, ext_of, kind_of

log = logging.getLogger("familycloud")

SKIP_DIRS = {"$recycle.bin", "system volume information", ".familycloud", "windows", "program files",
             "program files (x86)", "programdata", "appdata", "node_modules", ".git", "thumbs"}
_scan_lock = threading.Lock()
SCANNING: set[int] = set()


def is_forbidden(path: Path, cfg) -> str | None:
    """Почему эту папку нельзя подключить (или None, если можно)."""
    p = path.resolve()
    parts = {x.lower() for x in p.parts}
    if not p.is_dir():
        return "Папка не найдена"
    if len(p.parts) <= 1:
        return "Нельзя подключить весь диск — выберите папку с фото"
    if parts & {"windows", "program files", "program files (x86)", "programdata", "appdata"}:
        return "Системные папки подключать нельзя"
    for root in (cfg.primary, cfg.mirror):
        if root and (p == root or root in p.parents or p in root.parents):
            return "Это хранилище самого облака"
    return None


def scan(cfg, lib_id: int) -> dict:
    """Пересканировать одну папку. Безопасно для очень больших папок (пакетная запись в БД)."""
    with _scan_lock:
        if lib_id in SCANNING:
            return {"busy": True}
        SCANNING.add(lib_id)
    started = time.time()
    try:
        with db.conn(cfg) as c:
            lib = c.execute("SELECT * FROM libraries WHERE id=?", (lib_id,)).fetchone()
            if not lib:
                return {"error": "not found"}
            root = Path(lib["path"])
            if not root.is_dir():
                log.warning("Подключённая папка недоступна: %s", root)
                return {"error": "unavailable"}
            known = {r["rel_path"]: (r["id"], r["size"], r["mtime"]) for r in
                     c.execute("SELECT id, rel_path, size, mtime FROM lib_files WHERE lib_id=?", (lib_id,))}
            seen, batch, added, changed = set(), [], 0, 0

            def flush():
                if batch:
                    c.execute("BEGIN")
                    c.executemany(
                        "INSERT INTO lib_files(lib_id, rel_path, name, size, mtime, taken_at, kind) VALUES(?,?,?,?,?,?,?) "
                        "ON CONFLICT(lib_id, rel_path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, "
                        "taken_at=excluded.taken_at, kind=excluded.kind",
                        batch,
                    )
                    c.execute("COMMIT")
                    batch.clear()

            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_DIRS and not d.startswith(".")]
                for fn in filenames:
                    if ext_of(fn) not in MEDIA_EXT or fn.startswith("."):
                        continue
                    full = Path(dirpath) / fn
                    try:
                        st = full.stat()
                    except OSError:
                        continue
                    rel = full.relative_to(root).as_posix()
                    seen.add(rel)
                    k = known.get(rel)
                    mtime = int(st.st_mtime)
                    if k and k[1] == st.st_size and k[2] == mtime:
                        continue
                    taken = exif_taken_ms(full) or mtime * 1000
                    batch.append((lib_id, rel, fn, st.st_size, mtime, taken, kind_of(fn)))
                    added += 0 if k else 1
                    changed += 1 if k else 0
                    if len(batch) >= 500:
                        flush()
            flush()
            gone = [known[r][0] for r in known if r not in seen]
            for i in range(0, len(gone), 500):
                part = gone[i:i + 500]
                c.execute(f"DELETE FROM lib_files WHERE id IN ({','.join('?' * len(part))})", part)
            agg = c.execute("SELECT COUNT(*) n, COALESCE(SUM(size),0) s FROM lib_files WHERE lib_id=?", (lib_id,)).fetchone()
            c.execute("UPDATE libraries SET last_scan=?, files=?, bytes=? WHERE id=?",
                      (int(time.time()), agg["n"], agg["s"], lib_id))
        res = {"added": added, "changed": changed, "removed": len(gone), "files": agg["n"], "seconds": round(time.time() - started, 1)}
        if added or changed or gone:
            log.info("Папка «%s»: %s", lib["name"], res)
        return res
    finally:
        SCANNING.discard(lib_id)


def scan_all(cfg) -> None:
    with db.conn(cfg) as c:
        ids = [r["id"] for r in c.execute("SELECT id FROM libraries")]
    for i in ids:
        try:
            scan(cfg, i)
        except Exception:
            log.exception("Ошибка сканирования папки %s", i)


def scan_async(cfg, lib_id: int) -> None:
    threading.Thread(target=scan, args=(cfg, lib_id), daemon=True).start()
