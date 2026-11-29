"""Сортировщик фото по темам — нейросеть CLIP, работает ЛОКАЛЬНО на компьютере (фото никуда не отправляются).

Модель (~150 МБ) один раз скачивается с huggingface.co в D:\\FamilyCloud\\.familycloud\\models.
Если модель недоступна, работает простой запасной режим: распознаются только скриншоты.
"""
import json
import logging
import re
import threading
import time
import urllib.request
from pathlib import Path

log = logging.getLogger("familycloud")

MODEL_ID = "Xenova/clip-vit-base-patch32"
MODEL_FILES = {
    "vision.onnx": f"https://huggingface.co/{MODEL_ID}/resolve/main/onnx/vision_model_quantized.onnx",
    "text.onnx": f"https://huggingface.co/{MODEL_ID}/resolve/main/onnx/text_model_quantized.onnx",
    "tokenizer.json": f"https://huggingface.co/{MODEL_ID}/resolve/main/tokenizer.json",
}
MODEL_VERSION = "clip-b32-v1"

# Темы: ключ -> (название, описания для нейросети). Описания на английском — так CLIP понимает лучше.
THEMES: dict[str, tuple[str, list[str]]] = {
    "family": ("Семья и люди", ["a family photo", "a group photo of people posing together", "a portrait photo of a person",
                                "people smiling at the camera", "a selfie", "a couple together"]),
    "kids": ("Дети", ["a photo of a child", "a photo of a baby", "children playing", "a kid at school"]),
    "holiday": ("Праздники", ["a birthday party with a cake", "a wedding celebration", "a festive dinner table with guests",
                              "a new year celebration with a christmas tree", "a party with balloons"]),
    "nature": ("Природа", ["a landscape with mountains", "a forest", "a lake or a river", "flowers in a garden",
                           "a sunset sky", "snowy nature in winter"]),
    "travel": ("Путешествия и город", ["a city street", "a famous tourist landmark", "an airport or an airplane",
                                       "a beach with the sea", "a hotel or a resort", "a view from a car window on the road"]),
    "food": ("Еда", ["a plate of food", "a meal in a restaurant", "a dish on a table", "fruits and vegetables"]),
    "animals": ("Животные", ["a dog", "a cat", "a pet animal", "a horse", "a bird", "farm animals"]),
    "cars": ("Автомобили", ["a car", "a car interior", "a motorcycle"]),
    "home": ("Дом и ремонт", ["a room interior", "a house exterior", "construction or renovation work",
                              "windows and doors", "furniture"]),
    "docs": ("Документы и скриншоты", ["a screenshot of a phone screen", "a document with printed text", "a receipt or an invoice",
                                       "a chat conversation screenshot", "a page of text", "a table or a chart"]),
}
THEME_ORDER = list(THEMES)
MIN_PRIMARY = 0.22   # уверенность для основной темы
MIN_EXTRA = 0.30     # уверенность для дополнительной темы

_MEAN = (0.48145466, 0.4578275, 0.40821073)
_STD = (0.26862954, 0.26130258, 0.27577711)
_SCREENSHOT = re.compile(r"(screenshot|скриншот|снимок экрана|screen ?shot|scr_|img_\d+_\d+\.png$)", re.I)


class Classifier:
    def __init__(self, model_dir: Path):
        self.dir = model_dir
        self.lock = threading.Lock()
        self.state = "idle"          # idle | downloading | ready | error | unavailable
        self.progress = 0.0
        self.error = ""
        self._vision = None
        self._text_emb = None        # (n_prompts, d)
        self._prompt_theme: list[str] = []

    # ---------- загрузка модели ----------
    def files_present(self) -> bool:
        return all((self.dir / f).exists() for f in MODEL_FILES)

    def download(self) -> bool:
        self.dir.mkdir(parents=True, exist_ok=True)
        self.state, self.progress = "downloading", 0.0
        try:
            total_files = len(MODEL_FILES)
            for n, (name, url) in enumerate(MODEL_FILES.items()):
                dst = self.dir / name
                if dst.exists():
                    continue
                tmp = dst.with_suffix(".part")
                req = urllib.request.Request(url, headers={"User-Agent": "FamilyCloud"})
                with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
                    size = int(r.headers.get("Content-Length") or 0)
                    got = 0
                    while chunk := r.read(1 << 20):
                        f.write(chunk)
                        got += len(chunk)
                        if size:
                            self.progress = (n + got / size) / total_files
                tmp.replace(dst)
            self.progress = 1.0
            return True
        except Exception as e:
            self.state, self.error = "error", f"Не удалось скачать модель: {e}"
            log.warning(self.error)
            return False

    def load(self) -> bool:
        """Загружает модель в память и считает описания тем. Вызывается из фонового потока."""
        with self.lock:
            if self._vision is not None:
                return True
            try:
                import numpy as np  # noqa: F401
                import onnxruntime as ort
                from tokenizers import Tokenizer
            except Exception:
                self.state, self.error = "unavailable", "Не установлены компоненты нейросети (запустите update.bat)"
                return False
            if not self.files_present() and not self.download():
                return False
            try:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 2  # не загружать весь процессор
                self._vision = ort.InferenceSession(str(self.dir / "vision.onnx"), opts, providers=["CPUExecutionProvider"])
                text = ort.InferenceSession(str(self.dir / "text.onnx"), opts, providers=["CPUExecutionProvider"])
                tok = Tokenizer.from_file(str(self.dir / "tokenizer.json"))
                self._text_emb, self._prompt_theme = self._encode_prompts(text, tok)
                self.state, self.error = "ready", ""
                log.info("Сортировщик: модель загружена")
                return True
            except Exception as e:
                self._vision = None
                self.state, self.error = "error", f"Ошибка модели: {e}"
                log.exception("Сортировщик: ошибка загрузки модели")
                return False

    def _encode_prompts(self, sess, tok):
        import numpy as np
        cache = self.dir / f"prompts_{MODEL_VERSION}.json"
        prompts = [(k, p) for k, (_, ps) in THEMES.items() for p in ps]
        key = json.dumps(prompts, ensure_ascii=False)
        if cache.exists():
            try:
                d = json.loads(cache.read_text(encoding="utf-8"))
                if d.get("key") == key:
                    return np.array(d["emb"], dtype=np.float32), [k for k, _ in prompts]
            except Exception:
                pass
        names = [i.name for i in sess.get_inputs()]
        embs = []
        for _, text in prompts:
            ids = tok.encode(text).ids[:77]
            feed = {}
            for nm in names:
                if "mask" in nm:
                    feed[nm] = np.ones((1, len(ids)), dtype=np.int64)
                else:
                    feed[nm] = np.array([ids], dtype=np.int64)
            out = _pick_output(sess, sess.run(None, feed), "text_embeds")
            embs.append(out[0])
        emb = np.array(embs, dtype=np.float32)
        emb /= np.linalg.norm(emb, axis=1, keepdims=True) + 1e-8
        cache.write_text(json.dumps({"key": key, "emb": emb.tolist()}), encoding="utf-8")
        return emb, [k for k, _ in prompts]

    # ---------- классификация ----------
    @staticmethod
    def _preprocess(img_path: Path):
        import numpy as np
        from PIL import Image, ImageOps
        with Image.open(img_path) as im:
            im = ImageOps.exif_transpose(im).convert("RGB")
            w, h = im.size
            s = 224 / min(w, h)
            im = im.resize((max(224, round(w * s)), max(224, round(h * s))), Image.BICUBIC)
            w, h = im.size
            l, t = (w - 224) // 2, (h - 224) // 2
            im = im.crop((l, t, l + 224, t + 224))
            a = np.asarray(im, dtype=np.float32) / 255.0
        a = (a - np.array(_MEAN, dtype=np.float32)) / np.array(_STD, dtype=np.float32)
        return a.transpose(2, 0, 1)[None]

    def classify(self, img_path: Path) -> dict[str, float]:
        """Возвращает {тема: уверенность} — основную тему и (иногда) 1–2 дополнительные."""
        import numpy as np
        x = self._preprocess(img_path)
        name = self._vision.get_inputs()[0].name
        emb = _pick_output(self._vision, self._vision.run(None, {name: x}), "image_embeds")[0]
        emb = emb / (np.linalg.norm(emb) + 1e-8)
        logits = 100.0 * (self._text_emb @ emb)
        p = np.exp(logits - logits.max())
        p /= p.sum()
        scores: dict[str, float] = {}
        for k, v in zip(self._prompt_theme, p):
            scores[k] = scores.get(k, 0.0) + float(v)
        ranked = sorted(scores.items(), key=lambda kv: -kv[1])
        out = {}
        if ranked and ranked[0][1] >= MIN_PRIMARY:
            out[ranked[0][0]] = ranked[0][1]
            for k, v in ranked[1:3]:
                if v >= MIN_EXTRA:
                    out[k] = v
        return out


def _pick_output(sess, outs, preferred: str):
    names = [o.name for o in sess.get_outputs()]
    if preferred in names:
        return outs[names.index(preferred)]
    # запасной вариант: первый 2-мерный выход
    for o in outs:
        if getattr(o, "ndim", 0) == 2:
            return o
    return outs[0]


def heuristic(name: str, width: int | None = None, height: int | None = None) -> dict[str, float]:
    """Без нейросети: только очевидные скриншоты."""
    if _SCREENSHOT.search(name):
        return {"docs": 1.0}
    return {}


def theme_label(key: str) -> str:
    return THEMES.get(key, (key,))[0]
