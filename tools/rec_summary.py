"""Сводка сеансов rec.html (протокол rec-v1) по папкам сеансов на сервере стенда.

  python3 tools/rec_summary.py [папка с сеансами, по умолчанию deploy/data/recordings] [--session rec-…]

По каждому сеансу (устройство) и конфигурации «модель × бэкенд»:
  • живые подходы без записи / с записью — медиана времени на кадр (среднее по повторам) и разница (цена записи);
  • «по часам» (replay-stream) — разница с живыми без записи;
  • «те же кадры» (replay-same, до 12.12.2026) — покадрово с живым подходом, который дал запись (разница источника кадра);
  • совмещение живых кадров с прогоном «все кадры» той же записи: общий сдвиг времени, доля сопоставленных кадров,
    отклонение точек (с 12.12.2026 вместо «тех же кадров»);
  • «все кадры» (replay-all) — частота кадров записи и скорость офлайн-обработки;
  • правильность: проверка GPU-бэкенда (backend-check), уверенных точек (score ≥ 0,3) в живых подходах;
  • фактическая частота камеры (если сохранялась), замеры нагрева.
Только стандартная библиотека Python.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import bisect
import math
import statistics as st


def med(xs):
    xs = [x for x in xs if x is not None]
    return st.median(xs) if xs else None


def mean(xs):
    xs = [x for x in xs if x is not None]
    return st.mean(xs) if xs else None


def pct(a, b):
    return None if a in (None, 0) or b is None else 100.0 * (b / a - 1)


def f1(x, nd=1):
    return "—" if x is None else f"{x:.{nd}f}"


def fp(x):
    return "—" if x is None else f"{x:+.0f}%"


def load(folder):
    docs = []
    for p in sorted(glob.glob(os.path.join(folder, "results", "*.json"))):
        try:
            docs.append(json.load(open(p, encoding="utf-8")))
        except Exception:  # noqa: BLE001
            pass
    state = {}
    sp = os.path.join(folder, "state.json")
    if os.path.exists(sp):
        try:
            state = json.load(open(sp, encoding="utf-8"))
        except Exception:  # noqa: BLE001
            pass
    return docs, state


def kps_dev(a, b, thr=0.3):
    """Медиана расстояния между точками двух кадров в долях диагонали фигуры (по уверенным точкам обоих)."""
    if not a or not b:
        return None
    xs = [p[0] for p in a if p[2] >= thr]
    ys = [p[1] for p in a if p[2] >= thr]
    if len(xs) < 5:
        return None
    diag = math.hypot(max(xs) - min(xs), max(ys) - min(ys)) or 1.0
    ds = [math.hypot(p[0] - q[0], p[1] - q[1]) for p, q in zip(a, b) if p[2] >= thr and q[2] >= thr]
    return st.median(ds) / diag if ds else None


def align(live, allrun, lo=-0.5, hi=0.3, step=1 / 120, tol=0.02):
    """Совмещение живого подхода с прогоном «все кадры» той же записи.

    Время кадров записи (media_time_s от начала упражнения) может быть сдвинуто относительно живых (в Chrome на Android
    на 0,1–0,2 с). Подбирается один общий сдвиг на всю запись, при котором медиана отклонения точек минимальна;
    затем каждый живой кадр сопоставляется с ближайшим кадром записи (не дальше tol). Возвращает сдвиг (мс),
    долю сопоставленных живых кадров, медиану и 95-й процентиль отклонения точек (доля диагонали фигуры)."""
    rf = sorted((f for f in (allrun.get("frames") or []) if f.get("kps")), key=lambda f: f["media_time_s"])
    lf = [f for f in (live.get("frames") or []) if f.get("kps")]
    if len(rf) < 20 or len(lf) < 20:
        return None
    rt = [f["media_time_s"] for f in rf]

    def pairs(off):
        out = []
        for f in lf:
            t = f["media_time_s"] + off
            j = bisect.bisect_left(rt, t)
            c = [k for k in (j - 1, j) if 0 <= k < len(rt)]
            if not c:
                continue
            k = min(c, key=lambda i: abs(rt[i] - t))
            if abs(rt[k] - t) <= tol:
                x = kps_dev(f["kps"], rf[k]["kps"])
                if x is not None:
                    out.append(x)
        return out

    best = None
    n = int(round((hi - lo) / step))
    for i in range(n + 1):
        off = lo + i * step
        v = pairs(off)
        if len(v) >= 0.5 * len(lf):
            m = st.median(v)
            if best is None or m < best[0]:
                best = (m, off, v)
    if best is None:
        return None
    m, off, v = best
    q95 = st.quantiles(v, n=20)[18] if len(v) >= 20 else None
    return {"offset_ms": 1000 * off, "matched": len(v) / len(lf), "dev": m, "dev95": q95}


def points_ok(doc):
    fr = [f for f in (doc.get("frames") or []) if f.get("kps")]
    if not fr:
        return None
    return mean([sum(1 for k in f["kps"] if k[2] >= 0.3) for f in fr])


def session_report(folder):
    docs, state = load(folder)
    dev = (state.get("device") or {})
    print(f"\n### {os.path.basename(folder)} — {dev.get('label') or '?'} | {(dev.get('ua') or '')[:90]}")
    if not docs:
        print("  нет результатов")
        return
    # попытка конфигурации, засчитанная в state (прерванные попытки не учитываются)
    accepted = {int(k): (v or {}).get("attempt") for k, v in (state.get("done") or {}).items()}
    by_id = {d.get("run_id"): d for d in docs}
    cfg = {}
    for d in docs:
        p = d.get("params") or {}
        k = p.get("config_index")
        if k is None or d.get("status") != "ok":
            continue
        if accepted.get(k) is not None and p.get("config_attempt") not in (None, accepted.get(k)):
            continue
        m = d.get("model") or {}
        key = (k, m.get("id"), m.get("backend_actual") or m.get("backend_requested"), p.get("threads_test") or 0)
        cfg.setdefault(key, {}).setdefault(p.get("condition"), []).append(d)
    checks = {}
    for d in docs:
        p = d.get("params") or {}
        if p.get("condition") == "backend-check":
            checks[p.get("config_index")] = d
    print(f"{'конфигурация':30} {'без зап.':>8} {'с зап.':>8} {'цена':>6} | {'по часам':>8} {'разн.':>6} | {'те же':>8} {'разн.':>6} | {'запись к/с':>10} {'офлайн':>7} | {'точек':>5} {'камера':>7} | проверка GPU")
    for key in sorted(cfg):
        k, mid, be, tt = key
        c = cfg[key]
        lat = lambda ds: mean([(x.get("timing") or {}).get("latency_ms", {}).get("p50") for x in ds])  # noqa: E731
        norec, rec = lat(c.get("live-norec", [])), lat(c.get("live-rec", []))
        stream = lat(c.get("replay-stream", []))
        # «те же кадры»: покадрово с живым подходом-источником
        pairs = []
        for x in c.get("replay-same", []):
            live = by_id.get((x.get("params") or {}).get("live_run_id"))
            if not live:
                continue
            lf = {f["i"]: f for f in (live.get("frames") or [])}
            pairs += [(lf[f["live_i"]]["infer_ms"], f["infer_ms"]) for f in (x.get("frames") or []) if f.get("live_i") in lf]
        same_live, same_rep = med([a for a, _ in pairs]), med([b for _, b in pairs])
        rec_fps, off_fps = None, None
        # частота кадров в видео за время замера (по меткам контейнера; есть с 11.12.2026), иначе — по «все кадры»
        fs = [((x.get("params") or {}).get("recording") or {}).get("frame_stats") or {} for x in c.get("live-rec", [])]
        live_rec_fps = mean([f.get("fps") for f in fs])
        gap_max = max([f.get("gap_ms_max") for f in fs if f.get("gap_ms_max") is not None], default=None)
        for x in c.get("replay-all", []):
            t = x.get("timing") or {}
            seg = (x.get("params") or {}).get("segment_s")
            if seg and t.get("source_frames"):
                rec_fps = t["source_frames"] / (seg[1] - seg[0])
            off_fps = t.get("offline_fps")
        if live_rec_fps is not None:
            rec_fps = live_rec_fps
        pts = mean([points_ok(x) for x in c.get("live-norec", []) + c.get("live-rec", [])])
        cam = mean([(x.get("timing") or {}).get("camera_fps_measured") for x in c.get("live-norec", []) + c.get("live-rec", [])])
        ch = checks.get(k)
        chs = "—"
        if ch is not None:
            m = (ch.get("params") or {}).get("check") or {}
            chs = ("ok" if ch.get("status") == "ok" else "НЕВЕРНО") + (f" (откл. {m.get('median_err')}, точек {m.get('points_gpu')}/{m.get('points_cpu')})" if m else f" ({(ch.get('error') or '')[:40]})")
        fb = ((state.get("configs") or [{}] * (k + 1))[k] or {}).get("fallback_from") if k < len(state.get("configs") or []) else None
        thr = mean([(x.get("model") or {}).get("threads") for x in c.get("live-norec", []) + c.get("live-rec", [])]) if be == "wasm" else None
        name = f"{k + 1}. {mid} {be}" + (f"×{thr:.0f}" if thr else "") + (f" (было {fb})" if fb else "") + (" [потоки]" if tt else "")
        print(f"{name[:30]:30} {f1(norec):>8} {f1(rec):>8} {fp(pct(norec, rec)):>6} | {f1(stream):>8} {fp(pct(norec, stream)):>6} | "
              f"{f1(same_rep):>8} {fp(pct(same_live, same_rep)):>6} | {f1(rec_fps):>5}{('/' + f1(gap_max, 0)) if gap_max is not None else '':>5} {f1(off_fps):>7} | {f1(pts):>5} {f1(cam):>7} | {chs}")
    # совмещение живых подходов с записью и прогонов «все кадры» тех же записей (одинаковые ли кадры и точки)
    al = []
    for key in sorted(cfg):
        for x in cfg[key].get("replay-all", []):
            live = by_id.get((x.get("params") or {}).get("live_run_id"))
            a = align(live, x) if live else None
            if a:
                al.append(f"{key[0] + 1}.{(x.get('params') or {}).get('repeat')} {a['offset_ms']:+.0f} мс, {100 * a['matched']:.0f} %, "
                          f"{100 * a['dev']:.2f} % / {100 * (a['dev95'] or 0):.1f} %")
    if al:
        print("живые кадры ↔ «все кадры» (конф.повтор: сдвиг, сопоставлено, откл. точек медиана / 95 %):", " | ".join(al))
    probes = [d for d in docs if (d.get("params") or {}).get("condition") == "heat-probe" and d.get("status") == "ok"]
    if probes:
        rows = {}
        for d in sorted(probes, key=lambda x: x.get("created_at", "")):
            m = d.get("model") or {}
            rows.setdefault(f"{m.get('id')} {m.get('backend_actual')}" + (f"×{m.get('threads')}" if m.get("backend_actual") == "wasm" and m.get("threads") else ""), []).append(f"{(d.get('params') or {}).get('probe_phase')} {f1((d.get('timing') or {}).get('latency_ms', {}).get('p50'))}")
        print("нагрев (медиана мс):", " | ".join(f"{k}: " + ", ".join(v) for k, v in rows.items()))
    fails = [d for d in docs if d.get("status") not in ("ok", None) and (d.get("params") or {}).get("condition") not in ("backend-check",)]
    if fails:
        errs = {}
        for d in fails:
            e = str(d.get("error") or d.get("status"))[:60]
            errs[e] = errs.get(e, 0) + 1
        print("не ok:", "; ".join(f"{v}× {k}" for k, v in errs.items()))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", nargs="?", default="deploy/data/recordings")
    ap.add_argument("--session", default=None, help="только этот сеанс (rec-…)")
    a = ap.parse_args()
    print("Медиана времени на кадр, мс. «цена» — с записью против без записи; «по часам» и «те же» — запись против живой камеры"
          " (для «те же» — покадрово на тех же кадрах). «запись к/с» — кадров в секунду в самой записи за время замера"
          " / самая длинная пауза между кадрами, мс; «×N» — потоков WASM; «[потоки]» — проверка с меньшим числом потоков; «офлайн» — кадров в секунду"
          " при обработке всех кадров; «точек» — уверенных точек из 17 в живых подходах; «камера» — фактическая частота камеры.")
    for f in sorted(glob.glob(os.path.join(a.folder, "rec-*"))):
        if a.session and os.path.basename(f) != a.session:
            continue
        if os.path.isdir(f):
            session_report(f)


if __name__ == "__main__":
    main()
