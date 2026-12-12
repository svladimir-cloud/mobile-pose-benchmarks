"""Точность моделей на собственных размеченных кадрах (annotate.html, вопрос К7 docs/research_design.md).

  python3 -I tools/eval_gt.py <папка gt> <gt_preds.json> [--boot 2000] [--md итог.md]

Эталон — кадры со статусом «done» (точки поправлены человеком; «skipped» и «prefill» не учитываются).
Нормировка — диагональ рамки вокруг размеченных точек кадра («диагональ фигуры»).
Метрики по модели:
  • найдено — доля кадров, где модель нашла человека;
  • PCK@0,05 / @0,1 — доля размеченных точек с ошибкой меньше 5 % / 10 % диагонали (ненайденный кадр — промах);
  • медиана и p95 ошибки точки (по найденным кадрам), отдельно — по видимым точкам (v=2);
  • OKS — по константам COCO, площадь ≈ 0,53 · площадь рамки точек (приближение: сегментации нет); AP — доля кадров
    с OKS ≥ t, среднее по t = 0,50…0,95;
  • ошибка по суставам;
  • перестановки лево/право — точки, у которых ошибка с переставленными сторонами вдвое меньше.
Попарное сравнение (по умолчанию BlazePose Lite против Full): разность средней ошибки по кадрам с бутстреп-ДИ
по кадрам. Кадры одного отрезка зависимы (соседние через 0,25 с), поэтому ДИ занижены — это оговорка.
Отдельно — насколько человек поправил предварительную разметку (смещение модели, которая её ставила).
Только стандартная библиотека Python.
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import random
import statistics as st

NAMES = ["нос", "л. глаз", "п. глаз", "л. ухо", "п. ухо", "л. плечо", "п. плечо", "л. локоть", "п. локоть",
         "л. запястье", "п. запястье", "л. таз", "п. таз", "л. колено", "п. колено", "л. лодыжка", "п. лодыжка"]
SIGMAS = [.026, .025, .025, .035, .035, .079, .079, .072, .072, .062, .062, .107, .107, .087, .087, .089, .089]
FLIP = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15]
GROUPS = {"голова": [0, 1, 2, 3, 4], "плечи": [5, 6], "локти": [7, 8], "запястья": [9, 10], "таз": [11, 12],
          "колени": [13, 14], "лодыжки": [15, 16]}


def load_gt(folder):
    out = {}
    for p in glob.glob(os.path.join(folder, "*.json")):
        if os.path.basename(p) == "index.json":
            continue
        try:
            a = json.load(open(p, encoding="utf-8"))
        except Exception:  # noqa: BLE001
            continue
        if a.get("status") == "done" and a.get("kps"):
            out[a["id"]] = a
    return out


def frame_geom(kps):
    pts = [(x, y) for x, y, v in kps if v > 0]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    w, h = max(xs) - min(xs), max(ys) - min(ys)
    return math.hypot(w, h) or 1.0, max(w * h, 1.0)


def frame_errors(gt, pred):
    """Ошибки точек кадра в долях диагонали: список (сустав, ошибка, v); None — человек не найден."""
    diag, _ = frame_geom(gt)
    if not pred:
        return None
    return [(j, math.hypot(pred[j][0] - g[0], pred[j][1] - g[1]) / diag, g[2]) for j, g in enumerate(gt) if g[2] > 0]


def oks(gt, pred):
    _, area = frame_geom(gt)
    s = 0.53 * area
    num = den = 0
    for j, g in enumerate(gt):
        if g[2] <= 0:
            continue
        den += 1
        if pred:
            d2 = (pred[j][0] - g[0]) ** 2 + (pred[j][1] - g[1]) ** 2
            num += math.exp(-d2 / (2 * s * (2 * SIGMAS[j]) ** 2))
    return num / den if den else 0.0


def q(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(p * len(v)))] if v else None


def evaluate(gt, preds):
    found = errs = 0
    all_e, vis_e, per_j, frame_mean, oks_v, swaps, n_pts = [], [], {j: [] for j in range(17)}, {}, [], 0, 0
    pck05 = pck10 = 0
    for fid, g in gt.items():
        pr = preds.get(fid)
        labeled = [j for j in range(17) if g["kps"][j][2] > 0]
        n_pts += len(labeled)
        oks_v.append(oks(g["kps"], pr))
        fe = frame_errors(g["kps"], pr)
        if fe is None:
            continue
        found += 1
        diag, _ = frame_geom(g["kps"])
        for j, e, v in fe:
            all_e.append(e)
            per_j[j].append(e)
            if v == 2:
                vis_e.append(e)
            pck05 += e < 0.05
            pck10 += e < 0.10
            fj = FLIP[j]
            ef = math.hypot(pr[fj][0] - g["kps"][j][0], pr[fj][1] - g["kps"][j][1]) / diag
            if fj != j and ef < 0.5 * e and e > 0.05:
                swaps += 1
        frame_mean[fid] = st.mean(e for _, e, _ in fe)
    thr = [0.5 + 0.05 * i for i in range(10)]
    ap = st.mean(sum(o >= t for o in oks_v) / len(oks_v) for t in thr) if oks_v else None
    return {"n": len(gt), "found": found / len(gt) if gt else None, "pck05": pck05 / n_pts if n_pts else None,
            "pck10": pck10 / n_pts if n_pts else None, "med": q(all_e, .5), "p95": q(all_e, .95),
            "med_vis": q(vis_e, .5), "oks": st.mean(oks_v) if oks_v else None, "ap": ap, "swaps": swaps,
            "per_j": {j: q(v, .5) for j, v in per_j.items()}, "frame_mean": frame_mean}


def paired(a, b, n_boot, seed=0):
    ids = sorted(set(a) & set(b))
    if len(ids) < 5:
        return None
    d = [b[i] - a[i] for i in ids]
    rnd = random.Random(seed)
    boots = sorted(st.mean(rnd.choice(d) for _ in d) for _ in range(n_boot))
    return st.mean(d), boots[int(0.025 * n_boot)], boots[int(0.975 * n_boot) - 1], len(ids)


def pct(x, nd=1):
    return "—" if x is None else f"{100 * x:.{nd}f}"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("gt")
    ap.add_argument("preds")
    ap.add_argument("--boot", type=int, default=2000)
    ap.add_argument("--pair", default="blazepose-lite,blazepose-full")
    ap.add_argument("--md", default=None)
    a = ap.parse_args()
    gt = load_gt(a.gt)
    P = json.load(open(a.preds, encoding="utf-8"))
    labels = sorted({g.get("label") for g in gt.values()})
    per_label = ", ".join(f"{lb}: {sum(1 for g in gt.values() if g.get('label') == lb)}" for lb in labels)
    lines = [f"Эталон: {len(gt)} кадров со статусом «готово» ({per_label}).",
             "Ошибки — в % диагонали фигуры; режим «изображение» (каждый кадр отдельно).", ""]
    hdr = "| Модель | найдено, % | PCK@0,05 | PCK@0,1 | медиана | p95 | медиана (видимые) | OKS | AP(OKS) | лево/право |"
    lines += [hdr, "|---" * 10 + "|"]
    res = {}
    for m in P["models"]:
        key = f"{m['id']} {m['backend']}"
        if m.get("error"):
            lines.append(f"| {key} | ошибка: {m['error'][:60]} |||||||||")
            continue
        r = evaluate(gt, m["preds"])
        res[m["id"]] = r
        lines.append(f"| {key} | {pct(r['found'], 0)} | {pct(r['pck05'])} | {pct(r['pck10'])} | {pct(r['med'], 2)} | {pct(r['p95'], 1)} | "
                     f"{pct(r['med_vis'], 2)} | {pct(r['oks'])} | {pct(r['ap'])} | {r['swaps']} |")
    lines += ["", "Медиана ошибки по суставам, % диагонали:", ""]
    lines.append("| Модель | " + " | ".join(GROUPS) + " |")
    lines.append("|---|" + "---|" * len(GROUPS))
    for mid, r in res.items():
        cells = []
        for js in GROUPS.values():
            v = [r["per_j"][j] for j in js if r["per_j"][j] is not None]
            cells.append(pct(st.mean(v), 2) if v else "—")
        lines.append(f"| {mid} | " + " | ".join(cells) + " |")
    x, y = a.pair.split(",")
    if x in res and y in res:
        pr = paired(res[x]["frame_mean"], res[y]["frame_mean"], a.boot)
        if pr:
            lines += ["", f"{y} минус {x}: средняя ошибка кадра {pct(pr[0], 2)} п.п. диагонали, 95 % ДИ [{pct(pr[1], 2)}; {pct(pr[2], 2)}] "
                      f"по {pr[3]} кадрам (бутстреп по кадрам; кадры одного отрезка зависимы — ДИ занижен)."]
    # насколько поправлена предварительная разметка
    moved, big, secs, pre_model = [], 0, [], None
    for g in gt.values():
        pf = (g.get("prefill") or {}).get("kps")
        pre_model = (g.get("prefill") or {}).get("model") or pre_model
        secs.append(g.get("seconds_spent") or 0)
        if not pf:
            continue
        diag, _ = frame_geom(g["kps"])
        for j, gp in enumerate(g["kps"]):
            if gp[2] > 0:
                d = math.hypot(pf[j][0] - gp[0], pf[j][1] - gp[1]) / diag
                moved.append(d)
                big += d > 0.01
    if moved:
        lines += ["", f"Поправки предварительной разметки ({pre_model}): медиана смещения точки {pct(q(moved, .5), 2)} %, p95 {pct(q(moved, .95), 1)} %, "
                  f"сдвинуто больше чем на 1 % диагонали — {pct(big / len(moved), 0)} % точек; время на кадр — медиана {q(secs, .5):.0f} с. "
                  f"Модель предразметки получает преимущество в оценке — её строку сравнивать с оговоркой."]
    txt = "\n".join(lines)
    print(txt)
    if a.md:
        open(a.md, "w", encoding="utf-8").write(txt + "\n")


if __name__ == "__main__":
    main()
