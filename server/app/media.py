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
    from PIL import Image, ImageFile, ImageOps
    ImageFile.LOAD_TRUNCATED_IMAGES = True  # недописанные/повреждённые JPEG показываем, сколько уцелело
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

_ff_cache = {"path": None, "checked": 0.0}


def find_ffmpeg() -> str | None:
    """ffmpeg из PATH или из стандартных мест установки (winget, C:\\ffmpeg, папка tools рядом с сервером).
    Проверяется заново раз в минуту — можно установить ffmpeg без перезапуска сервера."""
    if _ff_cache["path"] or time.time() - _ff_cache["checked"] < 60:
        return _ff_cache["path"]
    _ff_cache["checked"] = time.time()
    cands = [shutil.which("ffmpeg")]
    if os.name == "nt":
        la = os.environ.get("LOCALAPPDATA", "")
        cands += [os.path.join(la, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
                  str(Path(__file__).resolve().parent.parent / "tools" / "ffmpeg.exe"),
                  r"C:\ffmpeg\bin\ffmpeg.exe"]
        cands += [str(x) for x in Path(la, "Microsoft", "WinGet", "Packages").glob("Gyan.FFmpeg*/*/bin/ffmpeg.exe")] if la else []
    for c in cands:
        if c and os.path.isfile(c):
            _ff_cache["path"] = c
            break
    return _ff_cache["path"]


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
    """Кадр из видео (через ffmpeg). Для коротких роликов берётся самый первый кадр."""
    ff = find_ffmpeg()
    if not ff:
        return False
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".tmp.jpg")
    for seek in ("1", "0"):
        try:
            subprocess.run(
                [ff, "-y", "-loglevel", "error", "-ss", seek, "-i", str(src), "-frames:v", "1",
                 "-vf", f"scale='min({size},iw)':-2", "-q:v", "3", str(tmp)],
                timeout=60, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if tmp.exists() and tmp.stat().st_size > 0:
                os.replace(tmp, dst)
                return True
        except Exception:
            pass
        tmp.unlink(missing_ok=True)
    return False


# Размеры (по длинной стороне) и качество JPEG. Браузер сам выбирает подходящий под экран.
VARIANT_SIZES = {
    "thumb": (400, 76),    # плитка в сетке
    "thumb2": (800, 80),   # плитка на экранах высокой плотности, колесо
    "w1280": (1280, 85),   # телефон
    "w2048": (2048, 86),   # ноутбук / планшет
    "w3200": (3200, 88),   # 4K и увеличение
}
PHOTO_WIDTHS = ("w1280", "w2048", "w3200")


def cached(cache_dir: Path, key: str, src: Path, variant: str) -> Path | None:
    """Готовит (один раз) и возвращает уменьшенную копию. Кеш обновляется при изменении файла."""
    try:
        st = src.stat()
    except OSError:
        return None
    is_video = kind_of(src.name) == "video"
    if variant not in VARIANT_SIZES or (is_video and variant not in ("thumb", "thumb2")):
        return None
    dst = cache_dir / variant / key[:2] / f"{key}_{int(st.st_mtime)}_{st.st_size}.jpg"
    if dst.exists():
        return dst
    fail = dst.with_suffix(".fail")
    if fail.exists() and time.time() - fail.stat().st_mtime < 86400:
        return None  # недавно не получилось — не пытаемся на каждый запрос
    size, q = VARIANT_SIZES[variant]
    ok = make_video_thumb(src, dst, size) if is_video else make_image(src, dst, size, q)
    if not ok:
        try:
            fail.parent.mkdir(parents=True, exist_ok=True)
            fail.touch()
        except OSError:
            pass
    return dst if ok else None


# ---- лёгкая копия видео для просмотра (720p H.264 + AAC, faststart) ----
VIDEO_PREVIEW = "v720"


def video_preview_path(cache_dir: Path, key: str, src: Path) -> Path | None:
    try:
        st = src.stat()
    except OSError:
        return None
    return cache_dir / VIDEO_PREVIEW / key[:2] / f"{key}_{int(st.st_mtime)}_{st.st_size}.mp4"


def make_video_preview(src: Path, dst: Path) -> bool:
    """Перекодирует видео так, чтобы оно играло в любом браузере и быстро грузилось через интернет."""
    ff = find_ffmpeg()
    if not ff:
        return False
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".tmp.mp4")
    # длинная сторона — не больше 1280 px, ориентация (поворот с телефона) учитывается ffmpeg автоматически
    vf = "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'"
    cmd = [ff, "-y", "-loglevel", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-vf", vf,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-maxrate", "2500k", "-bufsize", "5000k",
           "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-movflags", "+faststart", str(tmp)]
    try:
        subprocess.run(cmd, timeout=3600, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        os.replace(tmp, dst)
        return True
    except Exception as e:
        log.warning("Не удалось подготовить видео %s: %s", src, e)
        tmp.unlink(missing_ok=True)
        try:
            dst.with_suffix(".fail").touch()
        except OSError:
            pass
        return False


def now_ms() -> int:
    return int(time.time() * 1000)
