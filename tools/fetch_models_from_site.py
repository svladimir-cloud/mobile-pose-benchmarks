"""Скачать готовые браузерные веса со стенда, собранного на GitHub Pages (или с любого запущенного стенда).

  python tools/fetch_models_from_site.py [--base https://svladimir-cloud.github.io/mobile-pose-benchmarks/] [--out models/cache]

Берёт список моделей из <base>config.json (статический сайт) или <base>api/config (bench/server.py) и кладёт
файлы в <out>/<id>/<файл> — ту же раскладку, что делает models/fetch_models.py. PyTorch не нужен: YOLO уже
экспортирован в ONNX при сборке Pages. Это те же файлы, что получают телефоны со страницы Pages.
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from pathlib import Path

DEFAULT_BASE = "https://svladimir-cloud.github.io/mobile-pose-benchmarks/"


def get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "mpb-fetch/1"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default=DEFAULT_BASE)
    ap.add_argument("--out", default="models/cache")
    a = ap.parse_args()
    base = a.base if a.base.endswith("/") else a.base + "/"
    cfg = None
    for path in ("config.json", "api/config"):
        try:
            cfg = json.loads(get(base + path))
            break
        except Exception:  # noqa: BLE001
            continue
    if not cfg:
        sys.exit(f"нет {base}config.json и {base}api/config")
    out = Path(a.out)
    n = total = 0
    for m in cfg.get("models", []):
        if not m.get("ready", True) or str(m.get("role", "")).startswith("reference"):
            continue
        for f in m.get("files", []):
            dst = out / m["id"] / f
            if dst.exists() and dst.stat().st_size > 0:
                continue
            dst.parent.mkdir(parents=True, exist_ok=True)
            data = get(f"{base}models/{m['id']}/{f}")
            tmp = dst.with_suffix(dst.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(dst)
            n += 1
            total += len(data)
            print(f"  {m['id']}/{f}: {len(data) / 1e6:.1f} МБ", flush=True)
    print(f"готово: {n} файлов, {total / 1e6:.0f} МБ -> {out}")


if __name__ == "__main__":
    main()
