"""Точность на подвыборках COCO-SinglePerson, ближе к сценарию домашних упражнений.

  python eval/coco_subsets.py --raw results/raw --env desktop-headless --out data/accuracy_coco_subsets.csv

Подвыборки:
  all921 — все 921 изображение (правило RTMPose: ≥ 1 размеченной точки) — для сравнения с публикациями;
  kp     — основной набор: у человека размечено не меньше --min-keypoints (10) точек из 17 (657 изобр.);
  found  — из kp: изображения, где человека нашли ВСЕ модели --base-models (по умолчанию 10 моделей
           основного набора) — AP без влияния пропусков, только качество точек;
  large  — из kp: рамка человека по разметке не ниже --min-height (0,5) высоты кадра.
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
    ap.add_argument("--min-keypoints", type=int, default=10)
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--out", default="")
    a = ap.parse_args(argv)
    gt = json.loads(Path(a.gt).read_text(encoding="utf-8"))
    n_all = len(gt["images"])
    runs = latest_runs(a.raw, a.env, n_all)
    base = [m for m in a.base_models.split(",") if m in runs]
    found = set.intersection(*[{p["image_id"] for p in runs[m][1]["predictions"] if p["kps"]} for m in base])
    imgs = {i["id"]: i for i in gt["images"]}
    kp = {an["image_id"] for an in gt["annotations"] if an["num_keypoints"] >= a.min_keypoints}
    large = {an["image_id"] for an in gt["annotations"] if an["bbox"][3] >= a.min_height * imgs[an["image_id"]]["height"]} & kp
    found = found & kp
    subsets = {"all921": set(imgs), f"kp{a.min_keypoints}": kp, "found": found, "large": large}
    print(f"изображений: all {len(imgs)}, kp{a.min_keypoints} {len(kp)}, found {len(found)} "
          f"(базовых моделей {len(base)}), large {len(large)}", file=sys.stderr)
    rows = []
    for mid in sorted(runs):
        f, d = runs[mid]
        for name, ids in subsets.items():
            preds = [p for p in d["predictions"] if p["image_id"] in ids]
            m = CE.evaluate_images(gt, preds, n_boot=a.boot)
            rows.append({"model": mid, "runtime": d["model"]["runtime"], "backend": d["model"].get("backend_actual"),
                         "input_size": d["model"].get("input_size"), "subset": name, "n_images": m["n_images"],
                         "AP": round(m["AP"], 4), "ci_low": round(m["ci_low"], 4), "ci_high": round(m["ci_high"], 4),
                         "AP50": round(m["AP50"], 4), "AP75": round(m["AP75"], 4), "AR": round(m["AR"], 4),
                         "PCK@0.2": round(m["PCK@0.2"], 4), "fmr": round(m["fmr"], 4),
                         "env": a.env, "raw_file": Path(f).name})
    out = open(a.out, "w", newline="", encoding="utf-8") if a.out else sys.stdout
    w = csv.DictWriter(out, fieldnames=list(rows[0]))
    w.writeheader()
    w.writerows(rows)


if __name__ == "__main__":
    main()
