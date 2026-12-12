"""Сервер стенда: раздаёт страницу, рантаймы, модели, видео и принимает результаты.

  python bench/server.py                  # HTTPS на 8443 (самоподписанный сертификат с IP локальной сети)
  python bench/server.py --http --port 8080   # без TLS (для туннеля cloudflared/ngrok или localhost)

Заголовки Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy включают
crossOriginIsolated -> SharedArrayBuffer -> многопоточный WASM (ONNX Runtime, TF.js).
Только стандартная библиотека + cryptography (для сертификата).
"""
from __future__ import annotations

import argparse
import datetime as dt
import ipaddress
import json
import mimetypes
import os
import re
import socket
import ssl
import sys
import threading
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "bench" / "web"
MODELS = ROOT / "models" / "cache"
MANIFEST = ROOT / "models" / "sources.json"
MEDIA = ROOT / "datasets" / "media"
COCO_IMG = ROOT / "datasets" / "coco" / "val2017"
COCO_LIST = ROOT / "datasets" / "coco" / "single_person_list.json"
RAW = ROOT / "results" / "raw"
RUNS_LOG = ROOT / "logs" / "runs.md"
CERT_DIR = ROOT / "bench" / ".cert"
MAX_POST = 64 * 1024 * 1024
MAX_VIDEO = 512 * 1024 * 1024
RECORDINGS = ROOT / "datasets" / "media" / "recordings"
_log_lock = threading.Lock()

for ext, mt in {".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm",
                ".onnx": "application/octet-stream", ".task": "application/octet-stream",
                ".bin": "application/octet-stream", ".json": "application/json", ".mp4": "video/mp4",
                ".webm": "video/webm", ".mov": "video/quicktime", ".jpg": "image/jpeg"}.items():
    mimetypes.add_type(mt, ext)

VIDEO_EXT = {".mp4", ".webm", ".mov", ".m4v"}


def lan_ips() -> list[str]:
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


def ensure_cert(ips: list[str]) -> tuple[Path, Path]:
    CERT_DIR.mkdir(parents=True, exist_ok=True)
    crt, key = CERT_DIR / "cert.pem", CERT_DIR / "key.pem"
    stamp = CERT_DIR / "ips.txt"
    want = ",".join(sorted(ips))
    if crt.exists() and key.exists() and stamp.exists() and stamp.read_text() == want:
        return crt, key
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    pk = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "mobile-pose-bench")])
    san = [x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
    san += [x509.IPAddress(ipaddress.ip_address(ip)) for ip in ips]
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(pk.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(days=1))
            .not_valid_after(now + dt.timedelta(days=825))
            .add_extension(x509.SubjectAlternativeName(san), critical=False).sign(pk, hashes.SHA256()))
    key.write_bytes(pk.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                     serialization.NoEncryption()))
    crt.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    stamp.write_text(want)
    return crt, key


def list_media(media: Path | None = None) -> list[dict]:
    """Видео в datasets/media + наборы кадров datasets/media/<клип>/frames (после tools/extract_frames.py)."""
    media = media or MEDIA
    out = []
    if not media.exists():
        return out
    for p in sorted(media.iterdir()):
        if p.is_file() and p.suffix.lower() in VIDEO_EXT:
            out.append({"kind": "video", "name": p.stem, "url": f"media/{p.name}", "bytes": p.stat().st_size})
        elif p.is_dir() and (p / "frames.json").exists():
            meta = json.loads((p / "frames.json").read_text(encoding="utf-8"))
            out.append({"kind": "frames", "name": p.name, "url": f"media/{p.name}/frames.json",
                        "count": meta.get("count"), "fps": meta.get("fps"),
                        "width": meta.get("width"), "height": meta.get("height")})
    return out


def available_models() -> list[dict]:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    out = []
    for m in manifest["models"]:
        if m["role"] not in ("browser", "detector"):
            continue
        d = MODELS / m["id"]
        files = sorted(f.name for f in d.iterdir()) if d.exists() else []
        files = [f for f in files if not f.endswith(".pt")]
        ready = bool(files) and (("export" not in m) or m["export"]["out"] in files) and \
            (("derive" not in m) or m["derive"]["out"] in files)
        out.append({k: m.get(k) for k in ("id", "family", "variant", "role", "runtime", "input_size",
                                           "keypoints", "detector", "license", "weights_note")}
                   | {"ready": ready, "files": files,
                      "bytes": sum((d / f).stat().st_size for f in files) if ready else 0})
    return out


def safe_child(base: Path, rel: str) -> Path | None:
    p = (base / rel).resolve()
    try:
        p.relative_to(base.resolve())
    except ValueError:
        return None
    return p


class Handler(SimpleHTTPRequestHandler):
    server_version = "mpb/1"

    def log_message(self, fmt, *args):  # короче стандартного
        if self.command == "POST" or "/api/" in self.path:
            sys.stderr.write(f"{self.address_string()} {fmt % args}\n")

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    # ---------- маршрутизация ----------
    def route(self) -> Path | None:
        path = unquote(urlparse(self.path).path)
        if path in ("/", ""):
            return WEB / "index.html"
        for prefix, base in (("/models/", MODELS), ("/media/", MEDIA), ("/coco/", COCO_IMG)):
            if path.startswith(prefix):
                return safe_child(base, path[len(prefix):])
        return safe_child(WEB, path.lstrip("/"))

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/config":
            return self.send_json(self.config())
        if path == "/api/health":
            return self.send_json({"ok": True})
        if path == "/api/rec/sessions":
            return self.send_json({"sessions": rec_sessions()})
        target = self.route()
        if target is None or not target.is_file():
            return self.send_error(HTTPStatus.NOT_FOUND)
        self.send_file(target)

    def do_HEAD(self):
        target = self.route()
        if target is None or not target.is_file():
            return self.send_error(HTTPStatus.NOT_FOUND)
        self.send_file(target, head=True)

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/video":
            return self.save_video()
        if path == "/api/gt/save":
            return self.save_gt()
        if path == "/api/rec/finalize":
            sid = (parse_qs(urlparse(self.path).query).get("session") or [""])[0]
            if not re.fullmatch(r"rec-[A-Za-z0-9-]{4,60}", sid) or not (RECORDINGS / sid).is_dir():
                return self.send_error(HTTPStatus.BAD_REQUEST, "нет такого сеанса")
            m = build_rec_manifest(RECORDINGS / sid)
            return self.send_json({"ok": True, "configs": len(m["configs"]), "results": m["n_results"]})
        if path != "/api/result":
            return self.send_error(HTTPStatus.NOT_FOUND)
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_POST:
            return self.send_error(HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        try:
            doc = json.loads(self.rfile.read(n))
            assert isinstance(doc, dict) and str(doc.get("schema", "")).startswith("mpb-result/")
        except Exception:  # noqa: BLE001
            return self.send_error(HTTPStatus.BAD_REQUEST, "ожидается JSON mpb-result")
        name = save_result(doc)
        self.send_json({"ok": True, "file": name})

    def save_gt(self):
        """Разметка точек (страница annotate.html) -> datasets/media/recordings/gt/<имя> (не в git; на сервере —
        deploy/data/recordings/gt). Имя: index.json | <кадр>.jpg | <кадр>.json. Повторная запись заменяет файл."""
        name = (parse_qs(urlparse(self.path).query).get("name") or [""])[0]
        if not re.fullmatch(r"[A-Za-z0-9._-]{1,160}\.(jpg|json)", name) or ".." in name:
            return self.send_error(HTTPStatus.BAD_REQUEST, "имя: <кадр>.jpg|json")
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > 20 * 1024 * 1024:
            return self.send_error(HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        data = self.rfile.read(n)
        if len(data) != n:
            return self.send_error(HTTPStatus.BAD_REQUEST, "файл передан не полностью")
        if name.endswith(".json"):
            try:
                json.loads(data)
            except Exception:  # noqa: BLE001
                return self.send_error(HTTPStatus.BAD_REQUEST, "ожидается JSON")
        target = RECORDINGS / "gt" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + ".part")
        tmp.write_bytes(data)
        tmp.replace(target)
        self.send_json({"ok": True, "file": f"gt/{name}"})

    def save_video(self):
        """Файл сеанса со страницы rec.html -> datasets/media/recordings/<сеанс>/<имя> (не в git).

        Сеанс: ?session=rec-… ; имя: manifest.json, README.txt, video/<файл>.mp4|webm, results/<run_id>.json.
        Без session — старый вид (одно видео в корень recordings/). Каждый файл — отдельный запрос
        (у туннеля Cloudflare лимит 100 МБ на запрос, архив сеанса больше).
        """
        q = parse_qs(urlparse(self.path).query)
        name = (q.get("name") or [""])[0]
        session = (q.get("session") or [""])[0]
        if session and not re.fullmatch(r"rec-[A-Za-z0-9-]{4,60}", session):
            return self.send_error(HTTPStatus.BAD_REQUEST, "session: rec-…")
        if not re.fullmatch(r"(?:(?:video|results)/)?[A-Za-z0-9._-]{1,120}\.(mp4|webm|json|txt)", name) or ".." in name:
            return self.send_error(HTTPStatus.BAD_REQUEST, "имя: [video/|results/]<имя>.mp4|webm|json|txt")
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_VIDEO:
            return self.send_error(HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        target = (RECORDINGS / session / name) if session else (RECORDINGS / name)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + ".part")
        with open(tmp, "wb") as f:
            left = n
            while left > 0:
                chunk = self.rfile.read(min(left, 1 << 20))
                if not chunk:
                    break
                f.write(chunk)
                left -= len(chunk)
        if left:
            tmp.unlink(missing_ok=True)
            return self.send_error(HTTPStatus.BAD_REQUEST, "файл передан не полностью")
        tmp.replace(target)
        self.send_json({"ok": True, "file": str(target.relative_to(ROOT))})

    # ---------- ответы ----------
    def config(self) -> dict:
        coco = []
        if COCO_LIST.exists():
            items = json.loads(COCO_LIST.read_text(encoding="utf-8"))
            coco = [it for it in items if (COCO_IMG / it["file_name"]).exists()]
        return {"models": available_models(), "media": list_media(),
                "coco": {"count": len(coco), "items": coco}, "server_time": dt.datetime.now().isoformat()}

    def send_json(self, obj, code=200):
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, target: Path, head: bool = False):
        size = target.stat().st_size
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        status = HTTPStatus.OK
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
            if not m:
                return self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            elif m.group(2):
                start = max(0, size - int(m.group(2)))
            if start > end:
                return self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            status = HTTPStatus.PARTIAL_CONTENT
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        rel = target.as_posix()
        # модели/рантаймы кэшируются (повторный заход меряет «тёплый» старт), страница — нет
        if "/models/cache/" in rel or "/vendor/" in rel:
            self.send_header("Cache-Control", "public, max-age=604800")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if head:
            return
        with target.open("rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 20, left))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
                left -= len(chunk)


def slug(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9.-]+", "-", s or "unknown").strip("-")[:40] or "unknown"


PARTICIPANTS = ROOT / "results" / "participants.local.csv"   # имена участников — только локально (в .gitignore)


def strip_personal(doc: dict) -> dict:
    """Имя участника не попадает в results/raw (публичный репозиторий): уходит в локальный CSV."""
    dev = doc.get("device") or {}
    name = dev.pop("participant_name", None)
    if name:
        new = not PARTICIPANTS.exists()
        with _log_lock, PARTICIPANTS.open("a", encoding="utf-8") as f:
            if new:
                f.write("batch_id,run_id,device,name\n")
            safe = str(name).replace(",", " ").replace("\n", " ")[:80]
            f.write(f"{doc.get('batch_id', '')},{doc.get('run_id', '')},{slug(dev.get('user_label', ''))},{safe}\n")
        dev["participant_named"] = True
    return doc


def _run_id_of(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8")).get("run_id")
    except Exception:  # noqa: BLE001
        return None


def save_result(doc: dict) -> str:
    RAW.mkdir(parents=True, exist_ok=True)
    doc = strip_personal(doc)
    dev = doc.get("device") or {}
    device = dev.get("user_label") or dev.get("ua_model") or dev.get("platform") or "device"
    model = doc.get("model") or {}
    stamp = (doc.get("created_at") or dt.datetime.now(dt.timezone.utc).isoformat())[:19].replace("-", "").replace(":", "").replace("T", "-")
    name = "_".join([stamp, slug(device), slug(model.get("id", "model")), slug(model.get("backend_requested", "")),
                     slug(doc.get("mode", ""))]) + ".json"
    path = RAW / name
    i = 1
    # тот же результат (run_id) повторно — перезаписать, а не плодить копии _1, _2
    while path.exists() and _run_id_of(path) != doc.get("run_id"):
        path = RAW / name.replace(".json", f"_{i}.json")
        i += 1
    path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    t = doc.get("timing") or {}
    line = (f"| {doc.get('created_at', '')[:19]} | {doc.get('run_id', '')} | {model.get('id', '')} | "
            f"{model.get('backend_actual') or model.get('backend_requested', '')} | {doc.get('env', '')} / {slug(device)} | "
            f"{doc.get('mode', '')} {(doc.get('source') or {}).get('name', '')} | {t.get('n_measure', len(doc.get('predictions') or doc.get('frames') or []))} | "
            f"results/raw/{path.name} | {doc.get('status', '')} |\n")
    with _log_lock:
        if not RUNS_LOG.exists() or "| дата |" not in RUNS_LOG.read_text(encoding="utf-8"):
            with RUNS_LOG.open("a", encoding="utf-8") as f:
                f.write("\n| дата | run_id | модель | бэкенд | окружение / устройство | режим, источник | замеров | файл | статус |\n"
                        "|---|---|---|---|---|---|---|---|---|\n")
        with RUNS_LOG.open("a", encoding="utf-8") as f:
            f.write(line)
    return path.name


REC_README = """Сеанс страницы rec.html (протокол rec-v1, docs/plan_realtime_recording.md).

manifest.json — сводка: устройство, порядок конфигураций; для каждой записи — какой подход её дал и какие прогоны её
                обрабатывали; runs[].superseded = true — прогоны прерванной попытки, которую потом повторили (не учитывать).
state.json    — состояние сеанса для продолжения (что сделано).
results/      — все результаты сеанса (формат docs/result_format.md).
video/        — записи подходов «камера с записью».

Связь: results/*.json -> params.recording.file = имя файла в video/; params.recording.offset_s и duration_s — где в ролике
замеряемый отрезок упражнения; frames[].media_time_s — секунды от начала этого отрезка.
"""


def rec_sessions() -> list[dict]:
    """Сеансы rec.html на сервере (по state.json) — для продолжения прерванного сеанса."""
    out = []
    if not RECORDINGS.exists():
        return out
    for st_path in sorted(RECORDINGS.glob("rec-*/state.json")):
        try:
            st = json.loads(st_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            continue
        done = st.get("done") or {}
        # прогоны записей: каждая запись по тем же кадрам + все кадры первой записи конфигурации
        n_need = n_rep = 0
        for d in done.values():
            recs = d.get("recordings") or []
            # с 12.12.2026 только «все кадры»: схема "rec" — по каждой записи, старые сеансы — по первой записи конфигурации
            if st.get("scheme") == "rec":
                n_need += len(recs)
                n_rep += sum(1 for r in recs if r.get("all"))
            else:
                n_need += 1 if any(r.get("repeat") == 1 for r in recs) else 0
                n_rep += 1 if d.get("replay_all") else 0
        out.append({
            "session_id": st.get("session_id"), "label": (st.get("device") or {}).get("label"),
            "ua": (st.get("device") or {}).get("ua"), "created_at": st.get("created_at"), "updated_at": st.get("updated_at"),
            "finished": bool(st.get("finished")), "n_configs": len(st.get("configs") or []),
            "n_live": sum(1 for d in done.values() if d.get("live")),
            "n_need_all": n_need, "n_all": n_rep,
        })
    return out


def build_rec_manifest(folder: Path) -> dict:
    """manifest.json + README.txt сеанса по state.json и results/*.json (так же, как в архиве со страницы)."""
    st_path = folder / "state.json"
    st = json.loads(st_path.read_text(encoding="utf-8")) if st_path.exists() else {}
    docs = []
    for p in sorted((folder / "results").glob("*.json")):
        try:
            docs.append(json.loads(p.read_text(encoding="utf-8")))
        except Exception:  # noqa: BLE001
            continue
    docs.sort(key=lambda d: str(d.get("created_at")))
    videos = sorted(p.name for p in (folder / "video").glob("*") if p.suffix in (".mp4", ".webm"))
    accepted = {str(k): (v or {}).get("attempt") for k, v in (st.get("done") or {}).items()}
    cfgs: dict[int, dict] = {}
    for d in docs:
        prm = d.get("params") or {}
        k = prm.get("config_index")
        if k is None:
            continue
        mdl = d.get("model") or {}
        c = cfgs.setdefault(k, {"config_index": k, "model": mdl.get("id"), "backend": mdl.get("backend_actual") or mdl.get("backend_requested"),
                                "accepted_attempt": accepted.get(str(k)), "runs": [], "recordings": {}})
        att = prm.get("config_attempt")
        sup = accepted.get(str(k)) is not None and att is not None and att != accepted.get(str(k))
        rec = prm.get("recording") or None
        c["runs"].append({"run_id": d.get("run_id"), "file": f"results/{d.get('run_id')}.json", "condition": prm.get("condition"),
                          "repeat": prm.get("repeat"), "order_in_config": prm.get("order_in_config"), "attempt": att,
                          "superseded": sup, "status": d.get("status"), "recording": (rec or {}).get("file")})
        if rec and rec.get("file"):
            r = c["recordings"].setdefault(rec["file"], {
                "file": f"video/{rec['file']}", "in_folder": rec["file"] in videos, "repeat": prm.get("repeat"), "attempt": att,
                "superseded": sup, "offset_s": rec.get("offset_s"), "duration_s": rec.get("duration_s"), "bytes": rec.get("bytes"),
                "mime": rec.get("mime"), "recorded_by": None, "processed_by": []})
            if prm.get("condition") == "live-rec":
                r["recorded_by"] = d.get("run_id")
            else:
                r["processed_by"].append({"run_id": d.get("run_id"), "condition": prm.get("condition")})
    d0 = docs[0] if docs else {}
    man = {
        "protocol": "rec-v1", "session_id": st.get("session_id") or folder.name, "created_at": st.get("created_at"),
        "updated_at": st.get("updated_at"), "finished": bool(st.get("finished")), "env": d0.get("env"),
        "device": st.get("device"), "seed": st.get("seed"), "repeats": st.get("repeats"), "exercise": st.get("exercise"),
        "order": st.get("configs"), "n_results": len(docs), "n_videos": len(videos),
        "heat_probes": st.get("probes") or [],
        "configs": [{**c, "recordings": list(c["recordings"].values())} for _, c in sorted(cfgs.items())],
    }
    (folder / "manifest.json").write_text(json.dumps(man, ensure_ascii=False, indent=1), encoding="utf-8")
    (folder / "README.txt").write_text(REC_README, encoding="utf-8")
    return man


def print_qr(url: str) -> None:
    try:
        import qrcode  # необязательная зависимость
        qr = qrcode.QRCode(border=1)
        qr.add_data(url)
        qr.print_ascii(invert=True)
    except Exception:  # noqa: BLE001
        pass


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8443)
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--http", action="store_true", help="без TLS (localhost или за туннелем HTTPS)")
    a = ap.parse_args()
    if not (WEB / "vendor").exists():
        print("нет bench/web/vendor — выполните: npm ci && npm run vendor", file=sys.stderr)
    ips = lan_ips()
    httpd = ThreadingHTTPServer((a.host, a.port), Handler)
    scheme = "http" if a.http else "https"
    if not a.http:
        crt, key = ensure_cert(ips)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(crt, key)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    print(f"\nСтенд замеров: {scheme}://localhost:{a.port}/   (протокол «запись / без записи»: /rec.html)")
    for ip in ips:
        url = f"{scheme}://{ip}:{a.port}/"
        print(f"  с телефона (та же Wi-Fi сеть): {url}")
    if ips and not a.http:
        print_qr(f"{scheme}://{ips[0]}:{a.port}/")
    print("Результаты: results/raw/, журнал: logs/runs.md. Остановить: Ctrl+C\n", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
