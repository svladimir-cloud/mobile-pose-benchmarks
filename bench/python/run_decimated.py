"""Прогон модели по ПРОРЕЖЕННЫМ кадрам ролика (f_min, версия 2; см. docs/fmin_v2_plan.md).

Модель получает только каждый k-й кадр — как если бы она успевала обработать f кадр/с, —
и работает со своим трекингом (BlazePose, RTMPose с детектором раз в N кадров). Так измеряется
порог частоты для конкретной модели, а не только для движения (eval/reps_truth.py decimate).

  # равномерное прореживание: частоты × фазовые сдвиги, по файлу result-json на каждую пару
  python bench/python/run_decimated.py --model rtmpose-t --frames datasets/media/squat_normal/frames.json \
      --freqs 3 4 5 6 8 10 12 15 20 30 --phases 4 --out-dir results/raw/decimated/squat_normal

  # эмуляция реального времени: модель берёт самый свежий кадр, когда освободилась;
  # занятость — постоянная задержка (мс) или распределение infer_ms из прогона на телефоне
  python bench/python/run_decimated.py --model rtmpose-t --frames .../frames.json --latency-ms 40 66 206
  python bench/python/run_decimated.py --model blazepose-lite --frames .../frames.json \
      --latency-from results/raw/20261201-085824_iPhone-17_blazepose-lite_gpu_speed.json

  # наборы кадров для браузерного режима «кадры» (MoveNet есть только в TF.js):
  # datasets/media/<ролик>__f<f>_p<фаза>/frames.json со ссылками на исходные кадры
  python bench/python/run_decimated.py --frames .../frames.json --write-framesets --freqs 5 10 15 --phases 4

Затем: python eval/reps_truth.py count results/raw/decimated/squat_normal/*.json --truth .../truth.json
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "eval"))
from fmin import decimate_indices  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


def realtime_indices(t, latencies_ms):
    """Индексы кадров при эмуляции реального времени: кадр i берётся, если модель свободна к моменту t[i];
    после него модель занята latencies_ms[n] (по кругу). Возвращает (индексы, задержки взятых кадров)."""
    idx, used = [], []
    t_free = -1e9
    n = 0
    for i, ti in enumerate(t):
        if ti + 1e-9 >= t_free:
            lat = float(latencies_ms[n % len(latencies_ms)])
            idx.append(i)
            used.append(lat)
            t_free = ti + lat / 1000.0
            n += 1
    return np.array(idx, dtype=int), used


def run_on(est, family, bgr_loader, t, idx):
    """Последовательный прогон по выбранным кадрам с правильными метками времени (для трекинга MediaPipe)."""
    est.reset()
    frames, lat = [], []
    for n, i in enumerate(idx):
        bgr = bgr_loader(i)
        if family == "blazepose" and hasattr(est, "ts"):
            est.ts = int(round(t[i] * 1000)) - 33  # __call__ прибавит 33 мс
        t0 = time.perf_counter()
        kps, _ = est(bgr)
        lat.append((time.perf_counter() - t0) * 1000)
        frames.append({"i": int(n), "src_i": int(i), "media_time_s": round(float(t[i]), 4), "t_ms": None,
                       "infer_ms": round(lat[-1], 2),
                       "kps": None if kps is None else [[round(float(a), 1), round(float(b), 1), round(float(c), 3)]
                                                        for a, b, c in kps]})
    return frames


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", help="id модели из models/sources.json (Python-реализация)")
    ap.add_argument("--frames", required=True, help="frames.json ролика (tools/extract_frames.py)")
    ap.add_argument("--freqs", type=float, nargs="+", default=[3, 4, 5, 6, 8, 10, 12, 15, 20, 30])
    ap.add_argument("--phases", type=int, default=4)
    ap.add_argument("--latency-ms", type=float, nargs="+", default=None, help="эмуляция: постоянная задержка, мс")
    ap.add_argument("--latency-from", default=None, help="эмуляция: infer_ms кадров из result-json телефона")
    ap.add_argument("--det-interval", type=int, default=10, help="RTMPose: детектор раз в N обработанных кадров")
    ap.add_argument("--write-framesets", action="store_true", help="только записать наборы кадров для браузера")
    ap.add_argument("--out-dir", default=None)
    a = ap.parse_args()

    fpath = Path(a.frames).resolve()
    meta = json.loads(fpath.read_text(encoding="utf-8"))
    fps = float(meta["fps"])
    t = np.arange(len(meta["files"])) / fps
    clip = fpath.parent.name

    plans = []  # (метка, индексы, params)
    if a.latency_ms or a.latency_from:
        plans_lat = [(f"rt_{lat:g}ms", [lat], None) for lat in (a.latency_ms or [])]
        if a.latency_from:
            doc = json.loads(Path(a.latency_from).read_text(encoding="utf-8"))
            lats = [f["infer_ms"] for f in doc.get("frames", []) if f.get("infer_ms")]
            if not lats:
                raise SystemExit(f"{a.latency_from}: нет infer_ms в frames")
            plans_lat.append((f"rt_{Path(a.latency_from).stem[:40]}", lats, Path(a.latency_from).name))
        for label, lats, src in plans_lat:
            idx, used = realtime_indices(t, lats)
            f_eff = (len(idx) - 1) / (t[idx[-1]] - t[idx[0]]) if len(idx) > 1 else 0.0
            plans.append((label, idx, {"decimation": "realtime-emulated", "f_hz": round(f_eff, 3),
                                       "latency_ms_median": float(np.median(used)), "latency_source": src}))
    else:
        for f in a.freqs:
            if f > fps + 1e-6:
                continue
            phases = [0] if abs(f - fps) < 1e-6 else range(a.phases)
            for p in phases:
                idx = decimate_indices(t, f, p / a.phases) if f < fps - 1e-6 else np.arange(len(t))
                plans.append((f"f{f:g}_p{p}", idx, {"decimation": "uniform", "f_hz": f, "phase": p,
                                                   "n_phases": a.phases}))

    if a.write_framesets:
        for label, idx, params in plans:
            d = fpath.parent.parent / f"{clip}__{label}"
            d.mkdir(parents=True, exist_ok=True)
            files = [f"../{clip}/{meta['files'][i]}" for i in idx]
            sub = {**{k: v for k, v in meta.items() if k != "files"}, "count": len(files), "fps": params["f_hz"],
                   "files": files, "source": meta.get("source"), "decimated_from": clip, "params": params}
            (d / "frames.json").write_text(json.dumps(sub, ensure_ascii=False), encoding="utf-8")
            print(f"{d.name}: {len(files)} кадров")
        return

    if not a.model:
        raise SystemExit("--model обязателен (кроме --write-framesets)")
    import cv2
    import run_python as RP

    m = RP.MODELS[a.model]
    est = RP.make(a.model, image_mode=False, det_interval=a.det_interval)
    out_dir = Path(a.out_dir or ROOT / "results" / "raw" / "decimated" / clip)
    out_dir.mkdir(parents=True, exist_ok=True)

    def load(i):
        return cv2.imread(str(fpath.parent / meta["files"][i]))

    for label, idx, params in plans:
        frames = run_on(est, m["family"], load, t, idx)
        found = sum(1 for f in frames if f["kps"] is not None)
        doc = {"schema": "mpb-result/2", "run_id": time.strftime("%Y%m%d-%H%M%S") + f"-dec-{label}",
               "mode": "frames", "env": "python-reference", "status": "ok", "error": None,
               "model": {"id": a.model, "family": m["family"], "variant": m["variant"], "runtime": "python",
                         "backend_actual": "cpu", "input_size": m["input_size"],
                         "det_interval": a.det_interval if m["family"] == "rtmpose" else None},
               "params": {**params, "source_fps": fps, "n_frames_source": len(t)},
               "source": {"kind": "frames", "name": clip, "width": meta["width"], "height": meta["height"],
                          "fps": params["f_hz"]},
               "frames": frames}
        out = out_dir / f"{clip}_{a.model}_{label}.json"
        out.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        print(f"{out.name}: {len(frames)} кадров, человек найден на {found}", flush=True)


if __name__ == "__main__":
    main()
