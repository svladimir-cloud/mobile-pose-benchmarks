"""Подсчёт повторений против ИСТИННОГО числа (f_min, версия 2; см. docs/fmin_v2_plan.md).

Отличия от eval/fmin.py (версия 1):
  * «правда» — число повторений из truth.json, а не счёт того же алгоритма на полной частоте;
  * счёт только внутри отрезков упражнения (t0..t1), а не по всему ролику;
  * сторона: l / r / both (среднее сторон) / max (максимум сторон — для попеременных движений);
  * сглаживание: none / <N>s (во времени) / <N>f (в отсчётах) — задаётся одинаково для всех частот;
  * пороги: own — по той же (прореженной) серии, как в реальной системе; ref — по полной частоте;
  * порог частоты выражается и в кадрах на повторение (частота × период повторения).

truth.json (рядом с frames.json ролика или по пути --truth):
  {"video": "squat_normal.mp4",
   "segments": [{"exercise": "squat", "reps": 15, "t0": 2.0, "t1": 48.0,
                 "side": "both", "tempo": "normal", "view": "front"}]}
  t0/t1 — необязательны (по умолчанию весь ролик); side — по умолчанию both, для arm_raise — max.

Режимы:
  decimate — одна серия точек полной частоты (опорная модель или лёгкая модель на всех кадрах)
             прореживается до --freqs с --phases фазовыми сдвигами:
    python eval/reps_truth.py decimate ref.json --truth truth.json --smooth none 0.15s 3f --thr own ref --out rows.csv
  count    — готовые прогоны (например, лёгкая модель на прореженных кадрах, run_decimated.py,
             или прогон стенда на телефоне); частота — из params.f_hz или по меткам времени:
    python eval/reps_truth.py count runs/*.json --truth truth.json --smooth none 3f --out rows.csv

Сводка (--summary-out или stderr): для каждого (отрезок, модель, сглаживание, пороги) —
f_ok: наименьшая проверенная частота, начиная с которой счёт верен во всех фазах на всех частотах
не ниже неё, и кадров на повторение при f_ok.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from collections import defaultdict

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import exercise as X  # noqa: E402
from fmin import decimate_indices  # noqa: E402

FREQS = [3, 4, 5, 6, 8, 10, 12, 15, 20, 30]
DEFAULT_SIDE = {"arm_raise": "max"}
ROW_COLS = ["source_file", "model", "segment", "exercise", "tempo", "view", "side", "smooth", "thr", "t0", "t1",
            "f_hz", "phase", "n_frames", "reps_true", "reps_counted", "count_err", "period_s",
            "frames_per_rep", "amp_mae_deg", "amp_max_deg"]
SUM_COLS = ["model", "segment", "exercise", "tempo", "view", "side", "smooth", "thr", "reps_true",
            "period_s", "f_ok", "frames_per_rep_at_f_ok", "full_rate_correct", "freqs_with_errors"]


# ---------------------------------------------------------------- чистые функции
def parse_smooth(spec):
    """'none' | '0.15s' | '3f' | 'p5' -> (kind, value). p<N> — окно = период повторения / N,
    период оценивается по самому сигналу (основная частота спектра), как могла бы делать система на лету."""
    spec = str(spec).strip().lower()
    if spec in ("none", "0", "0s", "0f", "1f"):
        return ("none", 0.0)
    if spec.startswith("p"):
        return ("p", float(spec[1:]))
    if spec.endswith("s"):
        return ("s", float(spec[:-1]))
    if spec.endswith("f"):
        return ("f", float(spec[:-1]))
    raise ValueError(f"сглаживание: {spec!r} (ожидается none | <сек>s | <отсчётов>f)")


def series_fps(t):
    return (len(t) - 1) / (t[-1] - t[0]) if len(t) > 1 and t[-1] > t[0] else 1.0


def dominant_period(ang, t, min_s=0.6, max_s=10.0):
    """Период повторения, с: основная частота спектра угла (пропуски — линейная интерполяция)."""
    a = np.asarray(ang, float)
    m = np.isfinite(a)
    if m.sum() < 8:
        return float("nan")
    fps = series_fps(t)
    tt = np.arange(t[0], t[-1], 1.0 / fps)
    x = np.interp(tt, t[m], a[m])
    x = x - x.mean()
    spec = np.abs(np.fft.rfft(x * np.hanning(len(x))))
    fr = np.fft.rfftfreq(len(x), 1.0 / fps)
    band = (fr >= 1.0 / max_s) & (fr <= 1.0 / min_s)
    if not band.any():
        return float("nan")
    return float(1.0 / fr[band][np.argmax(spec[band])])


def smooth_series(ang, t, spec):
    kind, v = parse_smooth(spec)
    if kind == "none":
        return np.asarray(ang, float).copy()
    if kind == "p":
        per = dominant_period(ang, t)
        if not np.isfinite(per):
            return np.asarray(ang, float).copy()
        return X.smooth(ang, per / v * series_fps(t))
    w = v * series_fps(t) if kind == "s" else v
    return X.smooth(ang, w)


def angle_for_side(kps, exercise, side, min_score):
    """Основной угол упражнения; side=max — максимум по сторонам (попеременные движения)."""
    joint = X.EXERCISE_JOINT[exercise]
    if side == "max":
        arr = np.vstack([X.angle_series(kps, X.joint_triple(joint, s), min_score) for s in ("l", "r")])
        with np.errstate(all="ignore"):
            import warnings
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", RuntimeWarning)
                return np.nanmax(arr, axis=0)
    return X.main_angle(kps, joint, side, min_score)


def count_series(t, ang_s, th):
    if th is None or th["range"] < 10:
        return []
    return X.count_reps(t, ang_s, th["low"], th["high"])


def rep_period(reps, seg_dur, n_true):
    """Период повторения, с: медиана интервалов между экстремумами, если счёт верен; иначе длительность/число."""
    if len(reps) == n_true and n_true >= 3:
        te = np.array([r["t_ext"] for r in reps])
        return float(np.median(np.diff(te)))
    return float(seg_dur / n_true) if n_true else float("nan")


def amp_errors(reps, ref_reps):
    pairs = X.match_reps(reps, ref_reps)
    a = [abs(p["ext"] - q["ext"]) for p, q in pairs]
    return (float(np.mean(a)), float(np.max(a))) if a else (float("nan"), float("nan"))


def still_bounds(t, kps, thr=0.15, min_s=0.5):
    """Отрезки неподвижности: медианная скорость точек < thr высоты человека в секунду не менее min_s.
    Возвращает список (t_start, t_end). Используется для обрезки ролика: подход к телефону и уход от него
    не считаются, упражнение — от начала первой паузы до конца последней (участник стоит 2–3 с в начале и конце)."""
    if len(t) < 3:
        return []
    with np.errstate(all="ignore"):
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            y = kps[:, :, 1]
            bh = np.nanmax(y, 1) - np.nanmin(y, 1)
            step = np.linalg.norm(np.diff(kps[:, :, :2], axis=0), axis=2)
            v = np.nanmedian(step, axis=1) / bh[1:] / np.diff(t)
    v = np.convolve(np.nan_to_num(v, nan=9.0), np.ones(5) / 5, "same")
    still = np.r_[False, v < thr]
    runs, st = [], None
    for i, ok in enumerate(still):
        if ok and st is None:
            st = i
        if (not ok or i == len(still) - 1) and st is not None:
            e = i if ok else i - 1
            if t[e] - t[st] >= min_s:
                runs.append((float(t[st]), float(t[e])))
            st = None
    return runs


def resolve_segment(t, kps, seg):
    """t0/t1 из truth.json; если их нет и trim != 'none' — от первой до последней паузы неподвижности."""
    if seg.get("t0") is not None or seg.get("t1") is not None or seg.get("trim", "still") == "none":
        return seg
    runs = still_bounds(t, kps)
    if len(runs) >= 2:
        seg = {**seg, "t0": runs[0][0], "t1": runs[-1][1], "_trim": "still"}
    return seg


def segment_mask(t, seg):
    t0 = seg.get("t0")
    t1 = seg.get("t1")
    m = np.ones(len(t), dtype=bool)
    if t0 is not None:
        m &= t >= t0
    if t1 is not None:
        m &= t <= t1
    return m


def analyze_series(t, kps, seg, smooth, thr, min_score=0.3, low_frac=0.3, high_frac=0.7,
                   freqs=FREQS, n_phases=4):
    """Режим decimate для одного отрезка: строки по (частота, фаза)."""
    seg = resolve_segment(t, kps, seg)
    m = segment_mask(t, seg)
    t, kps = t[m], kps[m]
    ex, side = seg["exercise"], seg.get("side") or DEFAULT_SIDE.get(seg["exercise"], "both")
    n_true = int(seg["reps"])
    ang = angle_for_side(kps, ex, side, min_score)
    full_s = smooth_series(ang, t, smooth)
    th_full = X.thresholds_from_ref(full_s, low_frac, high_frac)
    full = count_series(t, full_s, th_full)
    period = rep_period(full, t[-1] - t[0] if len(t) > 1 else 0.0, n_true)
    base = series_fps(t)
    rows = []
    for f in freqs:
        if f > base + 0.5:
            continue
        phases = [0] if f >= base - 0.5 else range(n_phases)
        for p in phases:
            idx = decimate_indices(t, f, p / n_phases) if f < base - 0.5 else np.arange(len(t))
            ti, ai = t[idx], ang[idx]
            s = smooth_series(ai, ti, smooth)
            th = X.thresholds_from_ref(s, low_frac, high_frac) if thr == "own" else th_full
            reps = count_series(ti, s, th)
            mae, mx = amp_errors(reps, full)
            rows.append({"segment": seg.get("_id", 0), "exercise": ex, "tempo": seg.get("tempo", ""),
                         "view": seg.get("view", ""), "side": side, "smooth": smooth, "thr": thr,
                         "t0": round(float(t[0]), 2), "t1": round(float(t[-1]), 2),
                         "f_hz": f, "phase": p, "n_frames": len(idx), "reps_true": n_true,
                         "reps_counted": len(reps), "count_err": len(reps) - n_true,
                         "period_s": round(period, 3), "frames_per_rep": round(f * period, 2),
                         "amp_mae_deg": mae, "amp_max_deg": mx})
    return rows


def count_run(t, kps, seg, smooth, min_score=0.3, low_frac=0.3, high_frac=0.7):
    """Режим count: счёт по готовому прогону (пороги — по нему самому).
    Границы отрезка — из seg (t0/t1); для прогонов на прореженных кадрах их лучше брать с опорного прогона
    (--bounds-from), чтобы обрезка не зависела от частоты."""
    seg = resolve_segment(t, kps, seg)
    m = segment_mask(t, seg)
    t, kps = t[m], kps[m]
    ex, side = seg["exercise"], seg.get("side") or DEFAULT_SIDE.get(seg["exercise"], "both")
    n_true = int(seg["reps"])
    ang = angle_for_side(kps, ex, side, min_score)
    s = smooth_series(ang, t, smooth)
    reps = count_series(t, s, X.thresholds_from_ref(s, low_frac, high_frac))
    period = rep_period(reps, t[-1] - t[0] if len(t) > 1 else 0.0, n_true)
    f = series_fps(t)
    return {"segment": seg.get("_id", 0), "exercise": ex, "tempo": seg.get("tempo", ""),
            "view": seg.get("view", ""), "side": side, "smooth": smooth, "thr": "own",
            "t0": round(float(t[0]), 2) if len(t) else None, "t1": round(float(t[-1]), 2) if len(t) else None,
            "n_frames": int(len(t)), "reps_true": n_true, "reps_counted": len(reps),
            "count_err": len(reps) - n_true, "period_s": round(period, 3),
            "frames_per_rep": round(f * period, 2), "amp_mae_deg": float("nan"), "amp_max_deg": float("nan"),
            "_fps": f}


def summarize(rows):
    """f_ok по группам (model, segment, smooth, thr)."""
    groups = defaultdict(list)
    for r in rows:
        groups[(r.get("model", ""), r["segment"], r["smooth"], r["thr"])].append(r)
    out = []
    for (model, seg, smooth, thr), rs in groups.items():
        byf = defaultdict(list)
        for r in rs:
            byf[float(r["f_hz"])].append(r)
        fs = sorted(byf)
        ok = {f: all(r["count_err"] == 0 for r in byf[f]) for f in fs}
        f_ok = next((f for i, f in enumerate(fs) if all(ok[g] for g in fs[i:])), None)
        r0 = rs[0]
        period = r0["period_s"]
        out.append({"model": model, "segment": seg, "exercise": r0["exercise"], "tempo": r0["tempo"],
                    "view": r0["view"], "side": r0["side"], "smooth": smooth, "thr": thr,
                    "reps_true": r0["reps_true"], "period_s": period, "f_ok": f_ok,
                    "frames_per_rep_at_f_ok": round(f_ok * period, 2) if f_ok is not None else None,
                    "full_rate_correct": ok[fs[-1]] if fs else None,
                    "freqs_with_errors": " ".join(f"{f:g}" for f in fs if not ok[f])})
    return out


# ---------------------------------------------------------------- ввод-вывод
def load_truth(path):
    tr = json.load(open(path, encoding="utf-8"))
    segs = tr["segments"]
    for i, s in enumerate(segs):
        s["_id"] = i
    return segs


def run_freq(doc, t):
    p = doc.get("params") or {}
    if p.get("f_hz"):
        return float(p["f_hz"]), p.get("phase", "")
    return round(series_fps(t), 2), ""


def write_csv(path, cols, rows):
    fh = open(path, "w", newline="", encoding="utf-8") if path else sys.stdout
    w = csv.DictWriter(fh, fieldnames=cols, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow({k: (round(v, 4) if isinstance(v, float) and np.isfinite(v) else v) for k, v in r.items()})
    if path:
        fh.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", choices=["decimate", "count"])
    ap.add_argument("inputs", nargs="+", help="result-json с полем frames")
    ap.add_argument("--truth", required=True)
    ap.add_argument("--smooth", nargs="+", default=["none", "0.15s", "3f"])
    ap.add_argument("--thr", nargs="+", default=["own", "ref"], choices=["own", "ref"])
    ap.add_argument("--freqs", type=float, nargs="+", default=FREQS)
    ap.add_argument("--phases", type=int, default=4)
    ap.add_argument("--side", default=None, help="переопределить сторону для всех отрезков")
    ap.add_argument("--min-score", type=float, default=0.3)
    ap.add_argument("--bounds-from", default=None,
                    help="result-json полной частоты (опорный прогон): границы отрезков по паузам берутся с него")
    ap.add_argument("--out", default=None)
    ap.add_argument("--summary-out", default=None)
    a = ap.parse_args(argv)
    segs = load_truth(a.truth)
    if a.side:
        for s in segs:
            s["side"] = a.side
    if a.bounds_from:
        bdoc = C.load_json(a.bounds_from)
        bt, bk, _ = X.frames_to_arrays(bdoc["frames"])
        segs = [resolve_segment(bt, bk, s) for s in segs]
        for s in segs:
            print(f"отрезок {s['_id']}: {s.get('t0')}–{s.get('t1')} с (по {os.path.basename(a.bounds_from)})", file=sys.stderr)
    rows = []
    for path in a.inputs:
        doc = C.load_json(path)
        t, kps, _ = X.frames_to_arrays(doc["frames"])
        model = (doc.get("model") or {}).get("id", "")
        for seg in segs:
            for sm in a.smooth:
                if a.mode == "decimate":
                    for thr in a.thr:
                        for r in analyze_series(t, kps, seg, sm, thr, a.min_score, freqs=a.freqs, n_phases=a.phases):
                            rows.append({"source_file": os.path.basename(path), "model": model, **r})
                else:
                    f, ph = run_freq(doc, t)
                    r = count_run(t, kps, seg, sm, a.min_score)
                    r.pop("_fps")
                    r["frames_per_rep"] = round(f * r["period_s"], 2)
                    rows.append({"source_file": os.path.basename(path), "model": model, "f_hz": f, "phase": ph, **r})
    write_csv(a.out, ROW_COLS, rows)
    summ = summarize(rows)
    if a.summary_out:
        write_csv(a.summary_out, SUM_COLS, summ)
    for s in summ:
        print(f"{s['model'] or '?':<18} отрезок {s['segment']} {s['exercise']:<9} {s['tempo']:<7} "
              f"сглаж={s['smooth']:<6} пороги={s['thr']:<3} истинно={s['reps_true']:<3} "
              f"f_ok={s['f_ok']} (кадров/повт. {s['frames_per_rep_at_f_ok']}); "
              f"ошибки при: {s['freqs_with_errors'] or '—'}", file=sys.stderr)


if __name__ == "__main__":
    main()
