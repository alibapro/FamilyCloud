"""SQLite: пользователи, устройства, файлы, журнал."""
import sqlite3
import time
from contextlib import contextmanager

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE NOT NULL COLLATE NOCASE,
    pw_hash TEXT NOT NULL,
    folder TEXT UNIQUE NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices(
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen INTEGER,
    last_ip TEXT,
    revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS uploads(
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    taken_at INTEGER,
    created_at INTEGER NOT NULL
);
-- файлы никогда не удаляются вместе с пользователем (нет ON DELETE CASCADE)
CREATE TABLE IF NOT EXISTS files(
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    rel_path TEXT NOT NULL,
    original_name TEXT NOT NULL,
    taken_at INTEGER,
    created_at INTEGER NOT NULL,
    mirrored INTEGER NOT NULL DEFAULT 0,
    last_verified INTEGER,
    UNIQUE(user_id, sha256)
);
CREATE TABLE IF NOT EXISTS audit(
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    user_id INTEGER,
    event TEXT NOT NULL,
    ip TEXT,
    detail TEXT
);
-- ссылки-приглашения для загрузки без аккаунта
CREATE TABLE IF NOT EXISTS links(
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    max_bytes INTEGER NOT NULL,
    max_files INTEGER,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    used_files INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0
);
-- подключённые папки компьютера (файлы не копируются, только индексируются)
CREATE TABLE IF NOT EXISTS libraries(
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_scan INTEGER,
    files INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS lib_files(
    id INTEGER PRIMARY KEY,
    lib_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    taken_at INTEGER,
    kind TEXT NOT NULL,
    UNIQUE(lib_id, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_lib_files_taken ON lib_files(taken_at);
-- плейлисты ("Мой плейлист" = is_fav) и их элементы; src: f — загруженный файл, l — файл из папки
CREATE TABLE IF NOT EXISTS playlists(
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_fav INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_items(
    pl_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    src TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY(pl_id, src, item_id)
);
-- темы (сортировщик); tagged — что уже обработано (manual=1 — тему задал человек)
CREATE TABLE IF NOT EXISTS tags(
    src TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    theme TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY(src, item_id, theme)
);
CREATE INDEX IF NOT EXISTS idx_tags_theme ON tags(theme);
CREATE TABLE IF NOT EXISTS tagged(
    src TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    model TEXT NOT NULL,
    manual INTEGER NOT NULL DEFAULT 0,
    done_at INTEGER NOT NULL,
    PRIMARY KEY(src, item_id)
);
-- ролики (генерация видео)
CREATE TABLE IF NOT EXISTS reels(
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    params TEXT NOT NULL,
    state TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    error TEXT,
    file_id INTEGER,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_files_user ON files(user_id);
CREATE INDEX IF NOT EXISTS idx_files_unmirrored ON files(mirrored);
"""


def connect(cfg) -> sqlite3.Connection:
    cfg.db_path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(cfg.db_path, timeout=30, isolation_level=None, check_same_thread=False)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA synchronous=FULL")
    c.execute("PRAGMA foreign_keys=ON")
    return c


@contextmanager
def conn(cfg):
    c = connect(cfg)
    try:
        yield c
    finally:
        c.close()


def _add_column(c, table: str, col: str, ddl: str) -> None:
    cols = {r["name"] for r in c.execute(f"PRAGMA table_info({table})")}
    if col not in cols:
        c.execute(f"ALTER TABLE {table} ADD COLUMN {ddl}")


def init(cfg) -> None:
    with conn(cfg) as c:
        c.executescript(SCHEMA)
        # миграции для баз, созданных прошлой версией
        _add_column(c, "uploads", "link_id", "link_id INTEGER")
        _add_column(c, "files", "link_id", "link_id INTEGER")
        _add_column(c, "uploads", "album", "album TEXT")


def audit(c: sqlite3.Connection, user_id, event: str, ip: str | None = None, detail: str | None = None) -> None:
    c.execute(
        "INSERT INTO audit(ts, user_id, event, ip, detail) VALUES(?,?,?,?,?)",
        (int(time.time()), user_id, event, ip, (detail or "")[:500]),
    )
