"""Генератор роликов: фото и видео -> один mp4 с плавным приближением, переходами, титрами и музыкой (ffmpeg)."""
import logging
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import media

log = logging.getLogger("familycloud")
FPS = 25
_NOWIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def find_font() -> str | None:
    for f in (r"C:\Windows\Fonts\segoeuib.ttf", r"C:\Windows\Fonts\arialbd.ttf", r"C:\Windows\Fonts\arial.ttf",
              "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
              "/System/Library/Fonts/Supplemental/Arial Bold.ttf"):
        if os.path.isfile(f):
            return f
    return None


def _esc(path: str) -> str:
    """Путь для фильтров ffmpeg: прямые слэши, экранированное двоеточие (C\\:/...)."""
    return path.replace("\\", "/").replace(":", "\\:").replace("'", "\\'")


def _run(cmd: list[str], timeout: int = 900):
    r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=timeout, creationflags=_NOWIN)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode("utf-8", "replace")[-600:])


def _frame_filter(W: int, H: int) -> str:
    """Кадр без чёрных полос: размытое заполнение фона + фото целиком по центру."""
    return (f"split[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=28:4,"
            f"eq=brightness=-0.12[bg];[b]scale={W}:{H}:force_original_aspect_ratio=decrease[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2")


def _enc(out: Path) -> list[str]:
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-r", str(FPS), "-an", str(out)]


def photo_segment(ff: str, img: Path, out: Path, W: int, H: int, dur: float, idx: int):
    frames = int(dur * FPS)
    zin = idx % 2 == 0  # чередуем приближение и отдаление
    z = f"1+0.08*on/{frames}" if zin else f"1.08-0.08*on/{frames}"
    # фото увеличивается в 2 раза перед zoompan — так движение плавное, без дрожания
    vf = (f"{_frame_filter(W * 2, H * 2)},zoompan=z='{z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
          f":d={frames}:s={W}x{H}:fps={FPS},fade=t=in:st=0:d=0.45,fade=t=out:st={dur - 0.45:.2f}:d=0.45,format=yuv420p")
    _run([ff, "-y", "-loglevel", "error", "-i", str(img), "-vf", vf, "-frames:v", str(frames)] + _enc(out))


def video_segment(ff: str, src: Path, out: Path, W: int, H: int, dur: float):
    vf = (f"fps={FPS},{_frame_filter(W, H)},fade=t=in:st=0:d=0.4,fade=t=out:st={dur - 0.4:.2f}:d=0.4,format=yuv420p")
    _run([ff, "-y", "-loglevel", "error", "-ss", "0.5", "-t", f"{dur:.2f}", "-i", str(src), "-vf", vf,
          "-t", f"{dur:.2f}"] + _enc(out))


def title_segment(ff: str, out: Path, W: int, H: int, title: str, subtitle: str, tmp: Path, dur: float = 3.0):
    font = find_font()
    (tmp / "t1.txt").write_text(title, encoding="utf-8")
    (tmp / "t2.txt").write_text(subtitle, encoding="utf-8")
    fs1, fs2 = int(min(W, H) * 0.085), int(min(W, H) * 0.045)
    ff_font = f":fontfile='{_esc(font)}'" if font else ""
    vf = (f"drawtext=textfile='{_esc(str(tmp / 't1.txt'))}'{ff_font}:fontsize={fs1}:fontcolor=white:"
          f"x=(w-text_w)/2:y=(h/2)-text_h-10,"
          f"drawtext=textfile='{_esc(str(tmp / 't2.txt'))}'{ff_font}:fontsize={fs2}:fontcolor=0xDDDDDD:"
          f"x=(w-text_w)/2:y=(h/2)+20,fade=t=in:st=0:d=0.6,fade=t=out:st={dur - 0.6:.2f}:d=0.6,format=yuv420p")
    _run([ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"color=c=0x1d2230:s={W}x{H}:d={dur}:r={FPS}",
          "-vf", vf] + _enc(out))


def render(items: list[dict], out_path: Path, title: str, subtitle: str, fmt: str = "16:9",
           music: Path | None = None, photo_sec: float = 3.5, video_sec: float = 5.0, progress=None) -> None:
    """items: [{"path": Path, "kind": "photo"|"video"}] — по порядку. Пишет готовый mp4 в out_path."""
    ff = media.find_ffmpeg()
    if not ff:
        raise RuntimeError("ffmpeg не найден — запустите update.bat")
    W, H = (1080, 1920) if fmt == "9:16" else (1920, 1080)
    tmp = Path(tempfile.mkdtemp(prefix="fc_reel_"))
    try:
        segs = []
        title_segment(ff, tmp / "000.mp4", W, H, title, subtitle, tmp)
        segs.append(tmp / "000.mp4")
        length = 3.0
        total = len(items)
        for i, it in enumerate(items, 1):
            out = tmp / f"{i:03d}.mp4"
            try:
                if it["kind"] == "video":
                    video_segment(ff, it["path"], out, W, H, video_sec)
                    length += video_sec
                else:
                    photo_segment(ff, it["path"], out, W, H, photo_sec, i)
                    length += photo_sec
                segs.append(out)
            except Exception as e:
                log.warning("Ролик: пропускаю %s (%s)", it["path"], str(e)[-200:])
            if progress:
                progress(0.05 + 0.85 * i / max(1, total))
        if len(segs) < 2:
            raise RuntimeError("Не получилось обработать ни одного файла")
        lst = tmp / "list.txt"
        lst.write_text("".join(f"file '{s.as_posix()}'\n" for s in segs), encoding="utf-8")
        joined = tmp / "joined.mp4"
        _run([ff, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", str(joined)])
        out_tmp = out_path.with_name(out_path.stem + ".part.mp4")
        out_path.parent.mkdir(parents=True, exist_ok=True)
        if music and music.is_file():
            dur = length
            _run([ff, "-y", "-loglevel", "error", "-i", str(joined), "-stream_loop", "-1", "-i", str(music),
                  "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                  "-af", f"afade=t=in:st=0:d=1.5,afade=t=out:st={max(0, dur - 3):.1f}:d=3", "-shortest",
                  "-movflags", "+faststart", str(out_tmp)], timeout=1800)
        else:
            _run([ff, "-y", "-loglevel", "error", "-i", str(joined), "-c", "copy", "-movflags", "+faststart", str(out_tmp)])
        os.replace(out_tmp, out_path)
        if progress:
            progress(1.0)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
