"""Точность на подвыборках COCO-SinglePerson, ближе к сценарию домашних упражнений.

  python eval/coco_subsets.py --raw results/raw --env desktop-headless --out data/accuracy_coco_subsets.csv

Подвыборки:
  all921 — все 921 изображение (правило RTMPose: ≥ 1 размеченной точки) — для сравнения с публикациями;
  body8  — основной набор: у человека размечено не меньше --min-body (8) из 12 точек тела
           (№ 5–16: плечи, локти, запястья, тазобедренные суставы, колени, голеностопы) — 616 изобр.;
  found  — из body8: изображения, где человека нашли ВСЕ модели --base-models (по умолчанию 10 моделей
           основного набора) — AP без влияния пропусков, только качество точек;
  large  — из body8: рамка человека по разметке не ниже --min-height (0,5) высоты кадра.
Для каждой подвыборки считаются AP по 17 точкам (стандарт COCO) и AP_body — по 12 точкам тела
(точки головы № 0–4 в разметке не учитываются, OKS считается только по суставам).
Для каждой модели берётся последний полный (921 предсказание) прогон mode=images в окружении --env.
"""
from __future__ import annotations

import argparse
import csv
import glob
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import coco_eval as CE  # noqa: E402

BASE = ["blazepose-lite", "blazepose-full", "blazepose-heavy", "movenet-lightning", "movenet-thunder",
        "rtmpose-t", "rtmpose-s", "rtmo-s", "yolov8n-pose", "yolo11n-pose"]


def latest_runs(raw, env, n_expected):
    runs = {}
    for f in sorted(glob.glob(f"{raw}/*_images.json")):
        d = json.loads(Path(f).read_text(encoding="utf-8"))
        if d.get("env") != env or d.get("status") != "ok" or len(d.get("predictions") or []) != n_expected:
            continue
        runs[d["model"]["id"]] = (f, d)   # sorted -> последний перезаписывает
    return runs


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--raw", default="results/raw")
    ap.add_argument("--env", default="desktop-headless")
    ap.add_argument("--gt", default="datasets/coco/single_person_gt.json")
    ap.add_argument("--base-models", default=",".join(BASE))
    ap.add_argument("--min-height", type=float, default=0.5)
    ap.add_argument("--min-body", type=int, default=8, help="минимум размеченных точек тела (№ 5–16)")
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--out", default="")
    a = ap.parse_args(argv)
    gt = json.loads(Path(a.gt).read_text(encoding="utf-8"))
    n_all = len(gt["images"])
    runs = latest_runs(a.raw, a.env, n_all)
    base = [m for m in a.base_models.split(",") if m in runs]
    found = set.intersection(*[{p["image_id"] for p in runs[m][1]["predictions"] if p["kps"]} for m in base])
    imgs = {i["id"]: i for i in gt["images"]}
    nbody = lambda an: sum(1 for j in range(5, 17) if an["keypoints"][3 * j + 2] > 0)  # noqa: E731
    kp = {an["image_id"] for an in gt["annotations"] if nbody(an) >= a.min_body}
    large = {an["image_id"] for an in gt["annotations"] if an["bbox"][3] >= a.min_height * imgs[an["image_id"]]["height"]} & kp
    found = found & kp
    subsets = {"all921": set(imgs), f"body{a.min_body}": kp, "found": found, "large": large}
    # разметка без головы: точки 0–4 невидимы (v=0) -> OKS только по суставам
    gt_body = json.loads(json.dumps(gt))
    for an in gt_body["annotations"]:
        for j in range(5):
            an["keypoints"][3 * j:3 * j + 3] = [0, 0, 0]
        an["num_keypoints"] = nbody(an)
    print(f"изображений: all {len(imgs)}, body{a.min_body} {len(kp)}, found {len(found)} "
          f"(базовых моделей {len(base)}), large {len(large)}", file=sys.stderr)
    rows = []
    for mid in sorted(runs):
        f, d = runs[mid]
        for name, ids in subsets.items():
            preds = [p for p in d["predictions"] if p["image_id"] in ids]
            m = CE.evaluate_images(gt, preds, n_boot=a.boot)
            mb = CE.evaluate_images(gt_body, preds, n_boot=a.boot)
            rows.append({"model": mid, "runtime": d["model"]["runtime"], "backend": d["model"].get("backend_actual"),
                         "input_size": d["model"].get("input_size"), "subset": name, "n_images": m["n_images"],
                         "AP": round(m["AP"], 4), "ci_low": round(m["ci_low"], 4), "ci_high": round(m["ci_high"], 4),
                         "AP50": round(m["AP50"], 4), "AP75": round(m["AP75"], 4), "AR": round(m["AR"], 4),
                         "AP_body": round(mb["AP"], 4), "AP_body_ci_low": round(mb["ci_low"], 4),
                         "AP_body_ci_high": round(mb["ci_high"], 4),
                         "PCK@0.2": round(m["PCK@0.2"], 4), "fmr": round(m["fmr"], 4),
                         "env": a.env, "raw_file": Path(f).name})
    out = open(a.out, "w", newline="", encoding="utf-8") if a.out else sys.stdout
    w = csv.DictWriter(out, fieldnames=list(rows[0]))
    w.writeheader()
    w.writerows(rows)


if __name__ == "__main__":
    main()
