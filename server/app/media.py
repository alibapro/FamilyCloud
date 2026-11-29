"""Фото и видео: типы файлов, дата съёмки из EXIF, миниатюры и превью."""
import logging
import os
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path

log = logging.getLogger("familycloud")

PHOTO_EXT = {"jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "dng", "raw", "cr2", "nef", "arw"}
VIDEO_EXT = {"mp4", "mov", "m4v", "avi", "mkv", "webm", "3gp", "mts", "m2ts", "wmv"}
MEDIA_EXT = PHOTO_EXT | VIDEO_EXT
# Pillow умеет открыть эти форматы (HEIC — если установлен pillow-heif)
THUMBABLE = {"jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif"}

try:
    from PIL import Image, ImageOps
    try:
        import pillow_heif  # type: ignore
        pillow_heif.register_heif_opener()
        HEIC = True
    except Exception:
        HEIC = False
        THUMBABLE -= {"heic", "heif"}
    PIL_OK = True
except Exception:  # Pillow не установлен — миниатюр не будет, всё остальное работает
    PIL_OK = False
    HEIC = False

FFMPEG = shutil.which("ffmpeg")


def ext_of(name: str) -> str:
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def kind_of(name: str) -> str:
    e = ext_of(name)
    return "photo" if e in PHOTO_EXT else "video" if e in VIDEO_EXT else "file"


def exif_taken_ms(path: Path, name: str | None = None) -> int | None:
    """Дата съёмки из EXIF (DateTimeOriginal), в мс. Читает только заголовок файла."""
    if not PIL_OK or ext_of(name or path.name) not in {"jpg", "jpeg", "tif", "tiff", "heic", "heif"}:
        return None
    try:
        with Image.open(path) as im:
            ex = im.getexif()
            raw = ex.get_ifd(0x8769).get(36867) or ex.get(306)
        if raw:
            dt = datetime.strptime(str(raw).strip()[:19], "%Y:%m:%d %H:%M:%S")
            if 1990 <= dt.year <= 2100:
                return int(dt.timestamp() * 1000)
    except Exception:
        pass
    return None


def make_image(src: Path, dst: Path, size: int, quality: int) -> bool:
    """JPEG-копия уменьшенного размера с учётом поворота из EXIF."""
    if not PIL_OK or ext_of(src.name) not in THUMBABLE:
        return False
    try:
        with Image.open(src) as im:
            if im.format == "JPEG":
                im.draft("RGB", (size * 2, size * 2))  # быстрое декодирование больших JPEG
            im = ImageOps.exif_transpose(im)
            im.thumbnail((size, size))
            if im.mode not in ("RGB", "L"):
                im = im.convert("RGB")
            dst.parent.mkdir(parents=True, exist_ok=True)
            tmp = dst.with_suffix(".tmp")
            im.save(tmp, "JPEG", quality=quality, optimize=True)
            os.replace(tmp, dst)
        return True
    except Exception as e:
        log.warning("Не удалось сделать миниатюру %s: %s", src, e)
        return False


def make_video_thumb(src: Path, dst: Path, size: int) -> bool:
    """Кадр из видео — только если установлен ffmpeg."""
    if not FFMPEG:
        return False
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".tmp.jpg")
    try:
        subprocess.run(
            [FFMPEG, "-y", "-loglevel", "error", "-ss", "1", "-i", str(src), "-frames:v", "1",
             "-vf", f"scale='min({size},iw)':-2", str(tmp)],
            timeout=30, check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        os.replace(tmp, dst)
        return True
    except Exception:
        tmp.unlink(missing_ok=True)
        return False


def cached(cache_dir: Path, key: str, src: Path, variant: str) -> Path | None:
    """variant: thumb (360px) или preview (1600px). Кеш на диске, обновляется при изменении файла."""
    try:
        st = src.stat()
    except OSError:
        return None
    dst = cache_dir / variant / key[:2] / f"{key}_{int(st.st_mtime)}_{st.st_size}.jpg"
    if dst.exists():
        return dst
    size, q = (360, 72) if variant == "thumb" else (1600, 85)
    ok = make_video_thumb(src, dst, size) if kind_of(src.name) == "video" else make_image(src, dst, size, q)
    return dst if ok else None


def now_ms() -> int:
    return int(time.time() * 1000)
