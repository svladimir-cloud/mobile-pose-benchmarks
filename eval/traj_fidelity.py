"""Насколько точно траектория угла сустава восстанавливается при пониженной частоте кадров (f_min v2, техника).

Подсчёт повторений (reps_truth.py) — нижняя граница требований: для выявления ошибок техники нужны
глубина (экстремум угла), момент разворота, форма траектории и скорость движения. Здесь каждый показатель
при частоте f сравнивается с той же моделью на полной частоте (влияние только частоты) и, для лёгких моделей,
с опорной моделью на полной частоте (частота + точность модели).

Показатели (по каждому повторению полной частоты, отрезок — по опорной серии, как в reps_truth.py):
  ext_err_deg    — |экстремум угла по кадрам частоты f − экстремум на полной частоте| (глубина/высота);
  t_ext_err_ms   — |момент экстремума при f − на полной частоте|;
  traj_rmse_deg  — СКО угла, линейно интерполированного между кадрами f, от полной частоты (по всему отрезку);
  traj_p95_deg   — 95-й процентиль той же разности;
Пиковая угловая скорость не считается: по разностям соседних кадров она определяется дрожанием точек
(на 30 кадр/с завышена в 1,2–2 раза против сглаженной), т. е. требует отдельного выбора сглаживания.

  python eval/traj_fidelity.py ref results/raw/python_ref-rtmpose-x_<clip>.json --truth T --out rows.csv
  python eval/traj_fidelity.py runs results/raw/decimated/<clip>/<clip>_<model>_*.json --truth T \
      --bounds-from results/raw/python_ref-rtmpose-x_<clip>.json --out rows.csv
"""
from __future__ import annotations

import argparse
import csv
import os
import re
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import exercise as X  # noqa: E402
import reps_truth as R  # noqa: E402
from fmin import decimate_indices  # noqa: E402

COLS = ["clip", "model", "compare_to", "exercise", "tempo", "view", "f_hz", "phase", "n_reps",
        "ext_err_deg", "ext_err_max_deg", "t_ext_err_ms", "traj_rmse_deg", "traj_p95_deg"]


def full_reps(t, ang):
    th = X.thresholds_from_ref(ang)
    return R.count_series(t, ang, th)


def metrics(t_f, a_f, reps_f, t_d, a_d):
    """t_f/a_f — полная частота (эталон сравнения), t_d/a_d — серия при частоте f (без сглаживания)."""
    ok = np.isfinite(a_d)
    t_d, a_d = t_d[ok], a_d[ok]
    okf = np.isfinite(a_f)
    if len(t_d) < 2 or okf.sum() < 2:
        return None
    m = (t_f >= t_d[0]) & (t_f <= t_d[-1]) & okf
    diff = np.interp(t_f[m], t_d, a_d) - a_f[m]
    ext, tex = [], []
    for r in reps_f:
        w = (t_d >= r["t_start"]) & (t_d <= r["t_end"])
        if w.sum() < 1:
            ext.append(np.nan)
            continue
        is_min = r["ext"] <= np.nanmedian(a_f)
        k = int(np.argmin(a_d[w]) if is_min else np.argmax(a_d[w]))
        ext.append(abs(a_d[w][k] - r["ext"]))
        tex.append(abs(t_d[w][k] - r["t_ext"]) * 1000)
    ext = np.array(ext, float)
    return {"n_reps": len(reps_f),
            "ext_err_deg": float(np.nanmean(ext)) if np.isfinite(ext).any() else np.nan,
            "ext_err_max_deg": float(np.nanmax(ext)) if np.isfinite(ext).any() else np.nan,
            "t_ext_err_ms": float(np.mean(tex)) if tex else np.nan,
            "traj_rmse_deg": float(np.sqrt(np.mean(diff ** 2))),
            "traj_p95_deg": float(np.percentile(np.abs(diff), 95))}


def series(path, seg, min_score):
    doc = C.load_json(path)
    t, kps, _ = X.frames_to_arrays(doc["frames"])
    m = R.segment_mask(t, seg)
    side = seg.get("side") or R.DEFAULT_SIDE.get(seg["exercise"], "both")
    return doc, t[m], R.angle_for_side(kps[m], seg["exercise"], side, min_score)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", choices=["ref", "runs"])
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--truth", required=True)
    ap.add_argument("--bounds-from", default=None, help="опорный прогон: отрезок и эталон сравнения для runs")
    ap.add_argument("--freqs", type=float, nargs="+", default=R.FREQS)
    ap.add_argument("--phases", type=int, default=4)
    ap.add_argument("--min-score", type=float, default=0.3)
    ap.add_argument("--clip", default="")
    ap.add_argument("--out", default=None)
    a = ap.parse_args(argv)

    seg = R.load_truth(a.truth)[0]
    ref_path = a.bounds_from or a.inputs[0]
    rdoc = C.load_json(ref_path)
    rt, rk, _ = X.frames_to_arrays(rdoc["frames"])
    seg = R.resolve_segment(rt, rk, seg)
    base = {"clip": a.clip, "exercise": seg["exercise"], "tempo": seg.get("tempo", ""), "view": seg.get("view", "")}
    _, t_ref, a_ref = series(ref_path, seg, a.min_score)
    reps_ref = full_reps(t_ref, a_ref)
    rows = []
    if a.mode == "ref":
        fps = R.series_fps(t_ref)
        for f in a.freqs:
            if f > fps + 0.5:
                continue
            for p in ([0] if f >= fps - 0.5 else range(a.phases)):
                idx = decimate_indices(t_ref, f, p / a.phases) if f < fps - 0.5 else np.arange(len(t_ref))
                mt = metrics(t_ref, a_ref, reps_ref, t_ref[idx], a_ref[idx])
                if mt:
                    rows.append({**base, "model": (rdoc.get("model") or {}).get("id", ""), "compare_to": "self_full",
                                 "f_hz": f, "phase": p, **mt})
    else:
        runs = {}
        for pth in a.inputs:
            mm = re.search(r"_f([\d.]+)_p(\d+)\.json$", pth)
            if mm:
                runs[(float(mm.group(1)), int(mm.group(2)))] = pth
        fmax = max(f for f, _ in runs)
        own_full = runs.get((fmax, 0))
        t_own, a_own = (series(own_full, seg, a.min_score)[1:] if own_full else (None, None))
        reps_own = full_reps(t_own, a_own) if own_full else []
        for (f, p), pth in sorted(runs.items()):
            doc, t_d, a_d = series(pth, seg, a.min_score)
            model = (doc.get("model") or {}).get("id", "")
            for cmp, (tf, af, rf) in (("self_full", (t_own, a_own, reps_own)), ("ref_full", (t_ref, a_ref, reps_ref))):
                if tf is None:
                    continue
                mt = metrics(tf, af, rf, t_d, a_d)
                if mt:
                    rows.append({**base, "model": model, "compare_to": cmp, "f_hz": f, "phase": p, **mt})
    fh = open(a.out, "w", newline="", encoding="utf-8") if a.out else sys.stdout
    w = csv.DictWriter(fh, fieldnames=COLS)
    w.writeheader()
    for r in rows:
        w.writerow({k: (round(v, 3) if isinstance(v, float) else v) for k, v in r.items()})


if __name__ == "__main__":
    main()
