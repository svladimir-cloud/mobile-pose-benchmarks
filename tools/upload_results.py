"""Догрузить на свой сервер результаты, скачанные со страницы rec.html кнопкой «Скачать результаты».

  python3 tools/upload_results.py <файл.json> [<файл2.json> ...] --base https://<сервер>:8443/ [--upload]

Без --upload только показывает, каких результатов нет на сервере (проверка по папке сеанса
datasets/media/recordings/<сеанс>/results/<run_id>.json). С --upload отправляет недостающие так же, как страница:
в results/raw (POST /api/result) и в папку сеанса (POST /api/video?session=…&name=results/<run_id>.json).
Повторный запуск безопасен: уже лежащие на сервере результаты не отправляются.
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.parse
import urllib.request


def req(url: str, method: str = "GET", body: bytes | None = None, ctype: str = "application/json") -> int:
    r = urllib.request.Request(url, data=body, method=method, headers={"Content-Type": ctype, "User-Agent": "mpb-upload/1"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+")
    ap.add_argument("--base", required=True, help="адрес стенда, например https://152-228-112-235.sslip.io:8443/")
    ap.add_argument("--upload", action="store_true", help="отправить недостающие (иначе только показать)")
    a = ap.parse_args()
    base = a.base if a.base.endswith("/") else a.base + "/"
    seen, missing, sent = set(), 0, 0
    for f in a.files:
        docs = json.load(open(f, encoding="utf-8"))
        for d in docs if isinstance(docs, list) else [docs]:
            rid = d.get("run_id")
            sid = (d.get("params") or {}).get("session_id")
            if not rid or rid in seen or not str(d.get("schema", "")).startswith("mpb-result/"):
                continue
            seen.add(rid)
            p = d.get("params") or {}
            what = f"{rid}  {p.get('condition')}  {(d.get('model') or {}).get('id')}  r{p.get('repeat')}  {d.get('status')}"
            if not sid:
                print("без сеанса, пропуск:", what)
                continue
            path = f"media/recordings/{urllib.parse.quote(sid)}/results/{urllib.parse.quote(rid)}.json"
            if req(base + path, "HEAD") == 200:
                continue
            missing += 1
            if not a.upload:
                print("нет на сервере:", what)
                continue
            body = json.dumps(d, ensure_ascii=False).encode("utf-8")
            c1 = req(base + "api/result", "POST", body)
            c2 = req(base + "api/video?" + urllib.parse.urlencode({"session": sid, "name": f"results/{rid}.json"}), "POST", body)
            ok = c1 == 200 and c2 == 200
            sent += ok
            print("отправлено:" if ok else f"ОШИБКА ({c1}, {c2}):", what)
    print(f"всего результатов в файлах: {len(seen)}, не было на сервере: {missing}" + (f", отправлено: {sent}" if a.upload else ""))
    if missing and not a.upload:
        print("чтобы отправить недостающие — тот же запуск с --upload")


if __name__ == "__main__":
    sys.exit(main())
