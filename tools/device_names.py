"""Расшифровка кода модели Android-телефона (UA-CH `model`, например SM-S721B) в торговое название.

Источник — публичный список устройств, поддерживаемых Google Play:
  https://storage.googleapis.com/play_public/supported_devices.csv  (UTF-16, столбцы
  Retail Branding, Marketing Name, Device, Model). Года выпуска в нём нет.

  # 1) сжать список в таблицу для страницы стенда (код -> название)
  python -I tools/device_names.py build datasets/devices/supported_devices.csv --out bench/web/devices.json
  # 2) расшифровать коды в result-json (поле device.ua_model) -> CSV run_id, код, название, подпись участника
  python -I tools/device_names.py decode results/raw/*.json --table bench/web/devices.json --out data/device_names.csv

iPhone: Safari модель не сообщает (только «iPhone»), её указывает участник.
Скачанный CSV — данные, не код: читается только как текст (запускать с -I).
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import sys
from pathlib import Path


def norm(code: str) -> str:
    return code.strip().upper()


def nice_name(brand: str, name: str, model: str) -> str:
    brand, name = brand.strip(), name.strip()
    if not name:
        return ""
    if brand and not name.lower().startswith(brand.lower()):
        return f"{brand} {name}"
    return name


def build_table(csv_path: Path) -> dict[str, str]:
    """Код -> название. Если у кода несколько названий (региональные варианты) — самое частое, при равенстве короткое."""
    raw = csv_path.read_bytes()
    text = raw.decode("utf-16") if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else raw.decode("utf-8-sig")
    votes: dict[str, dict[str, int]] = {}
    for r in csv.DictReader(io.StringIO(text)):
        code = norm(r.get("Model") or "")
        nm = nice_name(r.get("Retail Branding") or "", r.get("Marketing Name") or "", code)
        if not code or not nm or nm.upper() == code:
            continue
        votes.setdefault(code, {}).setdefault(nm, 0)
        votes[code][nm] += 1
    return {c: sorted(v.items(), key=lambda kv: (-kv[1], len(kv[0])))[0][0] for c, v in sorted(votes.items())}


def lookup(table: dict[str, str], code: str) -> str:
    """Точное совпадение; иначе без суффикса региона/памяти после '/' (SM-S721B/DS -> SM-S721B)."""
    c = norm(code)
    if not c:
        return ""
    if c in table:
        return table[c]
    base = c.split("/")[0]
    return table.get(base, "")


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("csv")
    b.add_argument("--out", default="bench/web/devices.json")
    d = sub.add_parser("decode")
    d.add_argument("inputs", nargs="+")
    d.add_argument("--table", default="bench/web/devices.json")
    d.add_argument("--out", default=None)
    a = ap.parse_args(argv)

    if a.cmd == "build":
        table = build_table(Path(a.csv))
        out = Path(a.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps({"source": "Google Play supported devices", "n": len(table), "models": table},
                                  ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"{out}: {len(table)} кодов, {out.stat().st_size / 1e6:.2f} МБ")
        return

    table = json.loads(Path(a.table).read_text(encoding="utf-8"))["models"]
    rows, seen = [], set()
    for p in a.inputs:
        try:
            doc = json.loads(Path(p).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        for x in doc if isinstance(doc, list) else [doc]:
            dev = x.get("device") or {}
            code = dev.get("ua_model") or ""
            key = (x.get("run_id"), code)
            if key in seen:
                continue
            seen.add(key)
            rows.append({"run_id": x.get("run_id", ""), "ua_model": code,
                         "device_name": lookup(table, code) or ("iPhone (модель не сообщается)" if "iPhone" in (dev.get("ua") or "") else ""),
                         "user_label": dev.get("user_label", ""), "platform": dev.get("platform", ""),
                         "browser": dev.get("browser", "")})
    fh = open(a.out, "w", newline="", encoding="utf-8") if a.out else sys.stdout
    w = csv.DictWriter(fh, fieldnames=["run_id", "ua_model", "device_name", "user_label", "platform", "browser"])
    w.writeheader()
    w.writerows(rows)


if __name__ == "__main__":
    main()
