// Протокол rec-v1: живые подходы с записью видео и прогон всех кадров каждой записи
// (docs/plan_realtime_recording.md). Одна кнопка: страница сама проводит подходы, подаёт голосом и
// сигналами команды, гоняет записи и отправляет результаты.
//
// На каждую конфигурацию «модель × бэкенд» (порядок конфигураций случайный, seed сохраняется):
//   с 12.12.2026 — rep подходов, все с записью (до этого — ABBA с записью / без записи; адрес norec=1),
//   между подходами отдых. После всех подходов (человек уже не нужен) — все кадры каждой записи (1б);
//   кадры записи сопоставляются с живыми при анализе (tools/rec_summary.py). «По часам» и «те же кадры» убраны 12.12.2026.
// Параметры адресной строки (необязательно): rep=1..4 (подходов на конфигурацию, по умолчанию 2), facing=environment,
// models=id:backend,id:backend…, short=1 (короткие отрезки — только проверка стенда), env=…, label=…,
// norec=1 (прежняя схема ABBA: rep пар «с записью / без записи»),
// threads=N (весь сеанс с N потоками WASM), tthreads=N (потоков в проверке «меньше потоков», по умолчанию 2)
import { detectCapabilities, detectDevice, fallbackLabel, heapMb, readBattery } from "./caps.js";
import { preferredBackends, setWasmThreads, wasmThreadsDefault, wasmThreadsLocked } from "./models.js";
import { recordingFrameStats } from "./vstats.js";
import { FRAME_TIMEOUT_MS, VideoSource, cameraStream, baseDoc, drawSkeleton, eventTracker, roundKps, setupAdapter, withTimeout } from "./runner.js";
import { abs, newId, now, round, shuffle, sleep, srcSize, summarize } from "./util.js";

const $ = (id) => document.getElementById(id);
const QS = new URLSearchParams(location.search);
const SHORT = QS.get("short") === "1";
const REPEATS = Math.min(4, Math.max(1, parseInt(QS.get("rep") || "2", 10) || 2));
// Схема подходов (с 12.12.2026): "rec" — REPEATS подходов на конфигурацию, все с записью (цена записи ≈ 0 на POCO, A72,
// iPhone); "abba" — прежняя схема с записью / без записи по ABBA (REPEATS пар; адрес norec=1; у старых сеансов).
const SCHEME = QS.get("norec") === "1" ? "abba" : "rec";
const FACING = QS.get("facing") === "environment" ? "environment" : "user";
// Упражнение: подъём со стула, руки скрещены на груди, корпус под ~45° к телефону; темп задают сигналы.
const EX = SHORT
  ? { name: "sit-to-stand-arms-crossed-45", still: 1, reps: 2, period: 1.5, pre: 3, rest: 2, first: 3 }
  : { name: "sit-to-stand-arms-crossed-45", still: 3, reps: 10, period: 3, pre: 4, rest: 3, first: 10 };
const MEASURE_S = 2 * EX.still + EX.reps * EX.period;
const REPLAY_WARM_S = 3;                  // запись прогоняется с запасом до начала упражнения (прогрев трекинга)
const ALL_FRAMES_MAX_S = SHORT ? 120 : 15 * 60;
const DET_INTERVAL = 10;
const MODE_RU = { stream: "как с камеры", same: "те же кадры", all: "все кадры" };
const VIDEO_BPS = 2_500_000;
// Прерывистая запись: кадров в секунду в самом видео меньше REC_FPS_MIN_FRAC от частоты камеры. Для моделей на WASM
// (ONNX Runtime, TF.js) это повод проверить меньшее число потоков (THREADS_TEST): потоки модели отнимают ядра
// у кодировщика видео. Число потоков меняется только перезагрузкой страницы, поэтому проверка — отдельным этапом.
const REC_FPS_MIN_FRAC = 0.8;
const THREADS_TEST = Math.max(1, parseInt(QS.get("tthreads") || "2", 10) || 2);
const THREADS_MANUAL = parseInt(QS.get("threads") || "", 10) || null;   // threads=N — весь сеанс с N потоками WASM
const DEFAULT_CONFIGS = [
  ["blazepose-lite", ["gpu", "cpu"]], ["blazepose-full", ["cpu"]],
  ["movenet-lightning", ["webgl"]], ["movenet-lightning", ["wasm"]],
  ["rtmpose-t", ["wasm"]],   // RTMPose-t WebGPU убрана 12.12.2026: в 3–4,7 раза медленнее WASM на POCO, A72, iPhone; на A72 неверна
  ["yolo11n-pose-320", ["webgpu", "wasm"]],
];

const S = { errors: [], cfg: null, caps: null, device: null, versions: {}, stop: false, running: false, wakeLock: null,
  docs: [], sent: 0, unsent: 0, videos: [], hidden: false };

// ---------------------------------------------------------------- инициализация
async function loadConfig() {
  try {
    const r = await fetch(abs("api/config"));
    if (r.ok && (r.headers.get("content-type") || "").includes("json")) return { ...(await r.json()), server: true };
  } catch { /* статический хостинг */ }
  const r = await fetch(abs("config.json"));
  return { ...(await r.json()), server: false };
}

// Название устройства: введённое раньше на этом адресе -> по коду модели (Android) -> введённое в прошлых сеансах
// на этом сервере с этого же браузера (адрес туннеля меняется, а хранилище браузера привязано к адресу)
// -> «система · браузер»
async function deviceLabel(device) {
  try { const v = localStorage.getItem("mpb.devLabel"); if (v) return v; } catch { /* нет */ }
  const code = (device.ua_model || "").trim();
  if (!code) {
    if (S.cfg && S.cfg.server) {
      try {
        const all = (await (await fetch(abs("api/rec/sessions"), { cache: "no-store" })).json()).sessions || [];
        const mine = all.filter((x) => x.ua === navigator.userAgent && x.label).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        if (mine.length) return mine[0].label;
      } catch { /* нет связи */ }
    }
    return fallbackLabel(device);
  }
  try {
    const t = (await (await fetch(abs("devices.json"))).json()).models || {};
    const name = t[code.toUpperCase()] || t[code.toUpperCase().split("/")[0]];
    return name ? `${name} (${code})` : code;
  } catch { return code; }
}

function configs() {
  const want = QS.get("models")
    ? QS.get("models").split(",").map((s) => { const [id, ...bs] = s.split(":"); return [id, bs.length ? bs : null]; })   // id:основной[:запасной]
    : DEFAULT_CONFIGS;
  const out = [];
  for (const [id, backs] of want) {
    const m = S.cfg.models.find((x) => x.id === id && x.ready);
    if (!m) continue;
    const ok = preferredBackends(m, S.caps);
    const b = (backs || ok).find((x) => ok.includes(x));
    if (b) out.push({ model: m, backend: b, alts: (backs || ok).filter((x) => ok.includes(x) && x !== b) });
  }
  return out;
}
// запасной бэкенд на процессоре для конфигурации, у которой видеокарта считает неверно (из списка конфигурации,
// для старых сеансов без alts — из DEFAULT_CONFIGS)
// Не дублировать: если та же модель на этом процессорном бэкенде уже есть в сеансе отдельной конфигурацией
// (RTMPose-t WASM, MoveNet WASM), запасной вариант не нужен.
function cpuFallback(model, backend, alts, cfgs) {
  if (!model) return null;
  let list = alts;
  if (!list) {
    const d = DEFAULT_CONFIGS.find(([id, backs]) => id === model.id && backs.includes(backend));
    list = d ? d[1].filter((x) => x !== backend) : [];
  }
  const ok = preferredBackends(model, S.caps);
  return list.find((x) => ok.includes(x) && !GPU_BACKENDS.has(x)
    && !(cfgs || []).some((c) => c && c.model === model.id && c.backend === x)) || null;
}
// модель на WASM с настраиваемым числом потоков, и потоков сейчас больше, чем в проверке
function threadable(model, backend) {
  return !!model && backend === "wasm" && (model.runtime === "tfjs" || model.runtime === "onnxruntime-web") && wasmThreadsDefault() > THREADS_TEST;
}
function lowRecFps(info) {
  const fs = info && info.frame_stats;
  return !!fs && fs.fps != null && fs.fps < REC_FPS_MIN_FRAC * (fs.nominal_fps || info.fps || 30);
}
function noteChoppy(st, k, model, backend, info) {
  const forced = SHORT && QS.get("forcechoppy") === model.id;   // только проверка стенда: имитация прерывистой записи
  if (st.wasm_threads || !threadable(model, backend) || !(lowRecFps(info) || forced)) return;
  const tt = st.threads_test = st.threads_test || { threads: THREADS_TEST, configs: {} };
  const c = tt.configs[k] = tt.configs[k] || { model: model.id, backend, done: false, rec_fps: [] };
  c.rec_fps.push(info.frame_stats.fps);
}
// осталась проверка «меньше потоков»: номера конфигураций
function pendingThreads(st) {
  const tt = st && st.threads_test;
  return tt ? Object.entries(tt.configs || {}).filter(([, c]) => !c.done).map(([k]) => +k) : [];
}
// в завершённом сеансе есть конфигурация, пропущенная из-за неверного результата, которую можно переделать на процессоре
function pendingFallback(st) {
  return Object.entries(st.done || {}).some(([k, d]) => {
    const c = (st.configs || [])[+k];
    if (!c || d.failed !== "wrong-output" || c.fallback_from) return false;
    const m = S.cfg.models.find((x) => x.id === c.model && x.ready);
    return !!cpuFallback(m, c.backend, c.alts || null, st.configs);
  });
}

const setsPerConfig = (scheme, reps) => (scheme === "abba" ? 2 * reps : reps);
// нужен ли ещё прогон «все кадры» этой записи: схема "rec" — каждая запись; старые сеансы — первая запись конфигурации
function needAll(st, d, r) {
  if ((st.scheme || "abba") === "rec") return !r.all;
  return r.repeat === 1 && !d.replay_all;
}
function estimateMin(n) {
  const m = setsPerConfig(SCHEME, REPEATS);
  const live = m * (EX.pre + MEASURE_S) + (m - 1) * EX.rest;
  return Math.round((EX.first + 60 + n * (20 + live)) / 60);   // + замер нагрева в начале; прогоны записей — потом, без человека
}

async function init() {
  const [cfg, caps, device, versions] = await Promise.all([
    loadConfig(), detectCapabilities(), detectDevice(),
    fetch(abs("vendor/versions.json")).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
  ]);
  Object.assign(S, { cfg, caps, device, versions });
  $("devLabel").value = QS.get("label") || await deviceLabel(device);
  const list = configs();
  const recOk = typeof MediaRecorder !== "undefined";
  $("plan").textContent = `${list.length} конфигураций × ${setsPerConfig(SCHEME, REPEATS)} подходов по ${MEASURE_S} с · с вами ≈ ${estimateMin(list.length)} мин, потом телефон досчитывает сам`;
  if (!list.length) { $("btnStart").disabled = true; $("plan").textContent = "Нет доступных моделей"; }
  if (!recOk) $("plan").textContent += " · запись видео в этом браузере недоступна — будут только подходы без записи";
  $("btnStart").onclick = () => start(null);
  $("btnResume").onclick = () => start(S.resumeSid);
  $("btnStop").onclick = () => { S.stop = true; $("btnStop").disabled = true; say("Останавливаю"); setBig("Останавливаю…"); };
  for (const id of ["btnVideos", "btnOldVideos"]) $(id).onclick = saveArchive;
  for (const id of ["btnDelVideos", "btnDelOldVideos"]) $(id).onclick = deleteVideos;
  renderVideos();
  $("btnResults").onclick = downloadResults;
  $("btnMore").onclick = () => location.reload();   // число потоков WASM меняется только с новой страницей
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && S.running) S.hidden = true;
    if (!document.hidden && S.running) acquireWakeLock();
  });
  window.__mpbRec = S;
  if (S.cfg.server) {
    await checkpoint();          // дозагрузить оставшееся с прошлого раза (после загрузки видео удаляются из браузера)
    renderVideos();
    await findResumable();
  }
}

// незавершённый сеанс этого же браузера на сервере (по строке User-Agent — она не зависит от адреса туннеля)
async function findResumable() {
  try {
    const r = await fetch(abs("api/rec/sessions"), { cache: "no-store" });
    const all = (await r.json()).sessions || [];
    const mine = [];
    for (const x of all.filter((y) => y.ua === navigator.userAgent).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))) {
      if (!x.finished || x.n_all < x.n_need_all) { mine.push(x); continue; }
      // завершённый сеанс, где модель пропущена из-за неверного результата на видеокарте и её можно переделать на процессоре
      try {
        const st = await (await fetch(abs(`media/recordings/${encodeURIComponent(x.session_id)}/state.json`), { cache: "no-store" })).json();
        if (pendingFallback(st)) { x.fallback = true; mine.push(x); }
        else if (pendingThreads(st).length) { x.threads = pendingThreads(st).length; x.tthreads = st.threads_test.threads; mine.push(x); }
      } catch { /* нет state */ }
    }
    if (!mine.length) return;
    const x = mine[0];
    S.resumeSid = x.session_id;
    const when = x.updated_at ? new Date(x.updated_at).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) : "";
    $("resumeText").textContent = x.fallback
      ? `Сеанс (${when}${x.label ? ", " + x.label : ""}) можно дополнить: модель, которая неверно считала на видеокарте, будет сделана на процессоре.`
      : x.threads
      ? `Сеанс (${when}${x.label ? ", " + x.label : ""}) можно дополнить: видео записывалось рывками — проверка тех же моделей с ${x.tthreads} потоками процессора (${x.threads} мод. × 2 подхода, ≈ ${2 * x.threads + 1} мин).`
      : `Есть незавершённый сеанс (${when}${x.label ? ", " + x.label : ""}): подходы выполнены для ${x.n_live} из ${x.n_configs} моделей, проверка записей — ${x.n_all} из ${x.n_need_all}. Можно продолжить с места остановки.`;
    $("resumeBox").hidden = false;
    try { if (sessionStorage.getItem("mpb.reloadHint")) { sessionStorage.removeItem("mpb.reloadHint"); $("plan").textContent = "Страница перезапущена для смены числа потоков — нажмите «Продолжить»"; } } catch { /* нет */ }
    $("btnStart").textContent = "Начать новый сеанс";
    $("btnStart").classList.add("alt");
  } catch { /* нет связи — просто новый сеанс */ }
}

// ---------------------------------------------------------------- подсказки: крупный текст, сигналы, голос
let audio = null;
function unlockAudio() {
  try { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch { audio = null; }
  try { speechSynthesis.speak(new SpeechSynthesisUtterance("")); } catch { /* нет синтеза речи */ }
}
function beep(freq = 880, ms = 150) {
  if (!audio) return;
  try {
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = freq; g.gain.value = 0.3; o.connect(g).connect(audio.destination);
    o.start(); o.stop(audio.currentTime + ms / 1000);
  } catch { /* нет звука */ }
}
function say(text) {
  try { const u = new SpeechSynthesisUtterance(text); u.lang = "ru-RU"; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch { /* нет */ }
}
function setBig(text, sub = "") { $("big").textContent = text; $("bigSub").textContent = sub; }
function setStatus(text) { $("status").textContent = text; }
function setBar(frac) { $("bar").style.width = Math.round(100 * Math.min(1, Math.max(0, frac))) + "%"; }

async function countdown(sec, text, sub = "") {
  for (let s = sec; s > 0 && !S.stop; s--) {
    setBig(`${text} ${s}`, sub);
    if (s <= 3) beep(660, 100);
    await sleep(1000);
  }
}

async function acquireWakeLock() {
  try { if ("wakeLock" in navigator) S.wakeLock = await navigator.wakeLock.request("screen"); } catch { S.wakeLock = null; }
}

// ---------------------------------------------------------------- запись видео (MediaRecorder)
function pickMime() {
  // MP4 предпочтительнее: у WebM из MediaRecorder нет индекса для перемотки и длительности
  for (const t of ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=h264", "video/webm;codecs=vp8", "video/webm"]) {
    try { if (MediaRecorder.isTypeSupported(t)) return t; } catch { /* нет */ }
  }
  return "";
}

// Запись: перебираем форматы, пока MediaRecorder действительно не запустится (isTypeSupported на части
// телефонов отвечает «да», а start() падает); последний вариант — без параметров (формат выбирает браузер).
class Recorder {
  static async create(stream) {
    const opts = [];
    for (const t of ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=h264", "video/webm;codecs=vp8", "video/webm"]) {
      try { if (MediaRecorder.isTypeSupported(t)) opts.push({ mimeType: t, videoBitsPerSecond: VIDEO_BPS }); } catch { /* нет */ }
    }
    opts.push({ videoBitsPerSecond: VIDEO_BPS }, {});
    const errors = [];
    for (const o of opts) {
      const rec = new Recorder();
      try { await rec.begin(stream, o); rec.tried = errors; return rec; } catch (e) { errors.push(`${o.mimeType || "по умолчанию"}: ${e && e.message || e}`); rec.abort(); }
    }
    throw new Error("запись видео не запускается: " + errors.join("; "));
  }
  begin(stream, o) {
    this.mime = o.mimeType || "";
    this.bps = o.videoBitsPerSecond || null;
    this.chunks = [];
    this.r = new MediaRecorder(stream, o);
    this.r.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    const s = stream.getVideoTracks()[0].getSettings();
    this.settings = { width: s.width || null, height: s.height || null, fps: s.frameRate || null };
    return new Promise((res, rej) => {
      let done = false;
      const ok = () => { if (!done) { done = true; this.t0 = now(); res(); } };
      const bad = (e) => { if (!done) { done = true; rej(e && e.error ? e.error : e || new Error("ошибка MediaRecorder")); } };
      this.r.onstart = ok;
      this.r.onerror = bad;
      this.tCall = now();   // момент вызова start(): onstart в Chrome на Android приходит с задержкой (см. offset_call_s)
      try { this.r.start(1000); } catch (e) { bad(e); return; }   // части по 1 с: запись не копится одним куском
      setTimeout(() => (this.r.state === "recording" ? ok() : bad(new Error("не перешёл в состояние recording"))), 1500);
    });
  }
  abort() { try { if (this.r && this.r.state !== "inactive") this.r.stop(); } catch { /* нет */ } }
  stop() {
    return new Promise((res) => {
      this.r.onstop = () => res(new Blob(this.chunks, { type: this.r.mimeType || this.mime || "video/webm" }));
      this.r.stop();
    });
  }
  info(bytes) {
    return { mime: this.r.mimeType || this.mime || null, requested_mime: this.mime || null, video_bps: this.bps, bytes, ...this.settings,
      mime_fallbacks: this.tried && this.tried.length ? this.tried : undefined };
  }
}

// Записи хранятся в хранилище сайта (IndexedDB) до тех пор, пока не сохранены в файлы телефона («Поделиться» →
// «Сохранить видео»/«Файлы») или не загружены на свой сервер. Переживают перезагрузку страницы и новый запуск:
// несохранённые записи страница предлагает сохранить при открытии. Если IndexedDB недоступна — только в памяти.
const store = {
  mem: new Map(), db: null,
  async open() {
    if (this.db !== null) return this.db;
    this.db = await new Promise((res) => {
      try {
        const r = indexedDB.open("mpb-rec", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("v");
        r.onsuccess = () => res(r.result); r.onerror = () => res(false);
      } catch { res(false); }
    });
    return this.db;
  },
  async tx(mode, fn) {
    const db = await this.open();
    if (!db) return null;
    return new Promise((res) => {
      const t = db.transaction("v", mode), q = fn(t.objectStore("v"));
      t.oncomplete = () => res(q ? q.result : true); t.onerror = () => res(null);
    });
  },
  async put(k, blob) { if (!(await this.tx("readwrite", (s) => s.put(blob, k)))) this.mem.set(k, blob); },
  async get(k) { return this.mem.get(k) || (await this.tx("readonly", (s) => s.get(k))); },
  async del(k) { this.mem.delete(k); await this.tx("readwrite", (s) => s.delete(k)); },
  async keys() { return [...new Set([...this.mem.keys(), ...((await this.tx("readonly", (s) => s.getAllKeys())) || [])])].sort(); },
};

// ---------------------------------------------------------------- проигрывание записи по кадрам
function once(el, ev, ms) {
  return new Promise((res) => { const t = setTimeout(res, ms); el.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true }); });
}

// Пошаговая выдача кадров записи: play -> requestVideoFrameCallback -> pause. Пока модель считает, видео стоит,
// декодер не работает — «идеальная камера» без накладных расходов на источник.
class FileStepper {
  constructor(video) { this.v = video; }
  async open(blob) {
    const v = this.v;
    $("video").hidden = true; v.hidden = false;
    if (v.srcObject) { v.srcObject.getTracks().forEach((t) => t.stop()); v.srcObject = null; }
    this.url = URL.createObjectURL(blob);
    v.muted = true; v.playsInline = true; v.loop = false; v.src = this.url;
    await once(v, "loadeddata", 10000);
    if (!Number.isFinite(v.duration)) { v.currentTime = 1e7; await once(v, "seeked", 5000); }   // WebM без длительности
    this.duration = v.duration;
  }
  async seek(t) {
    const v = this.v;
    v.pause();
    v.currentTime = Math.max(0, t);
    await once(v, "seeked", 5000);
  }
  // перемотка с фактическим временем показанного кадра (requestVideoFrameCallback после seeked; иначе — цель)
  async seekExact(t) {
    const v = this.v;
    v.pause();
    let mt = null;
    const shown = new Promise((res) => { const g = setTimeout(res, 400); v.requestVideoFrameCallback((ts, md) => { clearTimeout(g); mt = md.mediaTime; res(); }); });
    v.currentTime = Math.max(0, t);
    await once(v, "seeked", 5000);
    await shown;
    return mt ?? t;
  }
  next(rate = 1) {
    const v = this.v;
    if (v.ended) return Promise.resolve(null);
    v.playbackRate = rate;
    return new Promise((res) => {
      const g = setTimeout(() => { v.pause(); res(null); }, 2000 / rate + 500);
      v.requestVideoFrameCallback((ts, md) => { v.pause(); clearTimeout(g); res({ mediaTime: md.mediaTime }); });
      v.play().catch(() => { clearTimeout(g); res(null); });
    });
  }
  close() {
    const v = this.v;
    v.pause(); v.playbackRate = 1; v.removeAttribute("src"); v.load();
    v.hidden = true; $("video").hidden = false;
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

// ---------------------------------------------------------------- документы результата
function makeCtx(device) {
  return {
    batchId: S.batchId, newId: () => newId(),
    env: QS.get("env") || (device.mobile ? "phone" : (navigator.webdriver ? "desktop-headless" : "desktop")),
    device, caps: S.caps, versions: S.versions, models: S.cfg.models, wakeLock: S.wakeLock,
  };
}

function segDoc(ctx, base, mode, params) {
  const doc = baseDoc(ctx, base.modelObj, base.backend, mode);
  doc.model = structuredClone(base.model);
  doc.params = {
    protocol: "rec-v1", session_id: S.sessionId, seed: S.seed, det_interval: DET_INTERVAL, store_frames: true,
    exercise: { name: EX.name, reps: EX.reps, period_s: EX.period, still_s: EX.still }, measure_s: MEASURE_S, ...params,
  };
  return doc;
}

const pick = (s) => ({ mean: s.mean, p50: s.p50, p95: s.p95, p99: s.p99 });

// ---------------------------------------------------------------- живой подход
// Подготовка (EX.pre с, модель работает — прогрев, кадры не учитываются), затем замер MEASURE_S с по сценарию:
// EX.still с сидя, EX.reps подъёмов по сигналу каждые EX.period с, EX.still с сидя.
async function liveSet({ ctx, cam, adapter, base, cond, repeat, label }) {
  const doc = segDoc(ctx, base, "speed", { condition: cond, repeat, recording: null });
  doc.source = cam.info();
  const overlay = $("overlay"), video = cam.video;
  S.hidden = document.hidden;
  let recorder = null;
  if (cond === "live-rec") recorder = await Recorder.create(video.srcObject);
  adapter.reset();
  const step = async (ts) => {
    const t0 = now();
    const r = await withTimeout(adapter.estimate(video, t0), FRAME_TIMEOUT_MS, "кадр");
    const t1 = now();
    drawSkeleton(overlay, video, r.kps);
    return { r, t0, t1, t2: now(), ts };
  };
  // подготовка
  say(cond === "live-rec" ? "Приготовьтесь. Идёт запись" : "Приготовьтесь");
  const preEnd = now() + EX.pre * 1000;
  let nw = 0, lastSec = -1;
  while (now() < preEnd && !S.stop) {
    const left = Math.ceil((preEnd - now()) / 1000);
    if (left !== lastSec) { lastSec = left; setBig(`Сядьте ${left}`, label); if (left <= 3) beep(660, 100); }
    const f = await cam.next();
    await step(f.frameTs); nw++;
  }
  // замер
  const timers = [];
  const start = now();
  setBig("Сидите", label);
  for (let k = 1; k <= EX.reps; k++) {
    // одно повторение = период EX.period: первая половина — встать (высокий тон), вторая — сесть (низкий тон)
    const t = (EX.still + (k - 1) * EX.period) * 1000;
    timers.push(setTimeout(() => { beep(990, 180); setBig(`Встать ${k} / ${EX.reps}`, label); }, t));
    timers.push(setTimeout(() => { beep(520, 140); setBig(`Сесть ${k} / ${EX.reps}`, label); }, t + EX.period * 500));
  }
  timers.push(setTimeout(() => setBig("Сидите", label), (EX.still + EX.reps * EX.period) * 1000));
  const lat = [], e2e = [], frames = [], events = eventTracker();
  let processed = 0, heap = heapMb() || 0, pres0 = null, pres1 = null;
  while (now() - start < MEASURE_S * 1000 && !S.stop) {
    const f = await cam.next();
    const { r, t0, t1, t2 } = await step(f.frameTs);
    processed++;
    lat.push(t1 - t0);
    if (f.frameTs && f.frameTs <= t2) e2e.push(t2 - f.frameTs);
    const ev = events.step(r, t1 - t0);
    if (f.presented != null) { if (pres0 === null) pres0 = f.presented; pres1 = f.presented; }
    frames.push({ i: processed - 1, media_time_s: round(((f.frameTs || t0) - start) / 1000, 4), t_ms: round(t0 - start, 1),
      infer_ms: round(t1 - t0, 2), presented: f.presented ?? null, ...ev, kps: roundKps(r.kps) });
    if (processed % 15 === 0) { heap = Math.max(heap, heapMb() || 0); setBar((now() - start) / (MEASURE_S * 1000)); }
  }
  const end = now();
  timers.forEach(clearTimeout);
  beep(440, 500);
  const dur = (end - start) / 1000;
  let blob = null;
  if (recorder) {
    blob = await recorder.stop();
    doc.params.recording = { ...recorder.info(blob.size), offset_s: round((start - recorder.t0) / 1000, 3), duration_s: round(dur, 3),
      // то же смещение от момента вызова start() (onstart может прийти позже первого записанного кадра)
      offset_call_s: recorder.tCall ? round((start - recorder.tCall) / 1000, 3) : null };
    // кадры в самом видео за время замера (по меткам времени контейнера, без декодирования): рывки записи
    const off = (start - recorder.t0) / 1000;
    doc.params.recording.frame_stats = await recordingFrameStats(blob, off, off + dur, recorder.settings.fps || 30);
  }
  const ls = summarize(lat), es = summarize(e2e);
  const fps = doc.source.fps;
  doc.timing = {
    n_warmup: nw, n_measure: processed, duration_s: round(dur, 2),
    latency_ms: pick(ls), e2e_latency_ms: pick(es),
    model_fps: round(processed / dur, 2), e2e_fps: round(processed / dur, 2),
    frames_presented: fps ? Math.round(dur * fps) : null, frames_processed: processed,
    // по заявленной частоте камеры (presentedFrames в Safari недостоверен)
    dropped_frames_pct: fps ? round(100 * Math.max(0, 1 - processed / (dur * fps)), 1) : null,
    // фактическая частота камеры за подход — по presentedFrames (Chrome/Android; в Safari счётчик недостоверен)
    camera_frames: pres0 !== null ? pres1 - pres0 + 1 : null,
    camera_fps_measured: pres0 !== null && dur ? round((pres1 - pres0 + 1) / dur, 2) : null,
    events: events.summary(),
  };
  doc.memory.js_heap_mb_peak = heap || null;
  doc.frames = frames;
  if (S.hidden) { doc.status = "invalid"; doc.error = "вкладка была скрыта во время подхода"; doc.validity.hidden_during_run = true; }
  if (S.stop) { doc.status = "invalid"; doc.error = "остановлено"; }
  return { doc, blob };
}

// ---------------------------------------------------------------- прогон записи
// mode "stream" (1а): виртуальные часы — после обработки кадра часы = время кадра + время обработки (с отрисовкой).
//   Следующим обрабатывается самый свежий кадр, «пришедший» за время обработки (как у живой камеры: после
//   обработки requestVideoFrameCallback отдаёт последний пришедший кадр); если такого нет — первый кадр после часов,
//   и часы ждут его. Промежуточные кадры считаются пропущенными. Перемотки и ожидание кадров в часы не входят.
// mode "all" (1б): каждый кадр по порядку, без ограничения по времени.
async function replay({ ctx, adapter, base, stepper, rec, mode, repeat, liveRunId, onProgress }) {
  const doc = segDoc(ctx, base, mode === "stream" ? "speed" : "frames", {
    condition: mode === "stream" ? "replay-stream" : "replay-all", repeat, recording: rec.info, live_run_id: liveRunId,
    virtual_clock: mode === "stream",
  });
  const segStart = rec.info.offset_s, segEnd = segStart + rec.info.duration_s;
  doc.params.segment_s = [round(segStart, 3), round(segEnd, 3)];
  const v = stepper.v, overlay = $("overlay");
  const { w, h } = srcSize(v);
  doc.source = { kind: "recording", name: rec.name, width: w, height: h, fps: rec.info.fps, facing: null };
  S.hidden = document.hidden;
  await stepper.seek(segStart - REPLAY_WARM_S);
  adapter.reset();
  const base0 = now() + 1;   // монотонные метки времени для MediaPipe: больше всех прежних
  // половинная скорость: обратный вызов успевает остановить видео на каждом кадре (на скорости 1 часть кадров
  // проскакивала — проверка в headless Chromium 03.12.2026)
  const rate = 0.5;
  const nomStep = rec.info.fps ? 1 / rec.info.fps : 1 / 30;
  const lat = [], e2e = [], frames = [], events = eventTracker();
  let clock = -Infinity, cand = null, stepped = 0, processed = 0, nw = 0, gaps = 0, seen = -Infinity, busy = 0, seeks = 0;
  const wall0 = now();
  while (!S.stop) {
    if (mode === "all" && now() - wall0 > ALL_FRAMES_MAX_S * 1000) { doc.validity.notes = `прервано по лимиту ${ALL_FRAMES_MAX_S} с`; break; }
    let f = await stepper.next(rate);
    if (!f || f.mediaTime > segEnd) {
      if (!f || !cand) break;
      f = { mediaTime: Infinity };   // конец отрезка: обработать последний пришедший кадр
    }
    if (f.mediaTime > seen && Number.isFinite(f.mediaTime)) {   // учёт кадров источника — по первому появлению
      if (f.mediaTime >= segStart) {
        if (stepped && f.mediaTime - seen > 1.5 * nomStep) gaps++;
        stepped++;
      }
      seen = f.mediaTime;
    }
    if (mode === "stream") {
      if (f.mediaTime <= clock) { cand = f; continue; }   // кадр «пришёл», пока модель была занята
      if (cand) {                                          // обработать самый свежий пришедший кадр
        await stepper.seek(cand.mediaTime + 0.001);
        seeks++;
        f = cand; cand = null;
      }
    }
    const inSeg = f.mediaTime >= segStart;
    const t0 = now();
    const r = await withTimeout(adapter.estimate(v, base0 + f.mediaTime * 1000), FRAME_TIMEOUT_MS, "кадр");
    const t1 = now();
    drawSkeleton(overlay, v, r.kps);
    const t2 = now();
    // обработка начинается, когда модель свободна и кадр уже пришёл
    const startV = Math.max(clock, f.mediaTime);
    clock = startV + (t2 - t0) / 1000;
    if (!inSeg) { nw++; continue; }
    processed++; busy += t2 - t0;
    lat.push(t1 - t0);
    if (mode === "stream") e2e.push((clock - f.mediaTime) * 1000);   // от прихода кадра до отрисовки скелета
    const ev = events.step(r, t1 - t0);
    frames.push({ i: processed - 1, media_time_s: round(f.mediaTime - segStart, 4), video_time_s: round(f.mediaTime, 4),
      t_ms: mode === "stream" ? round((startV - segStart) * 1000, 1) : null, infer_ms: round(t1 - t0, 2), ...ev, kps: roundKps(r.kps) });
    if (onProgress && processed % 10 === 0) onProgress((f.mediaTime - segStart) / (segEnd - segStart));
  }
  const dur = segEnd - segStart, ls = summarize(lat);
  doc.timing = { n_warmup: nw, n_measure: processed, latency_ms: pick(ls), events: events.summary(),
    source_frames: stepped, source_gaps: gaps, seeks, wall_s: round((now() - wall0) / 1000, 1) };
  if (mode === "stream") {
    Object.assign(doc.timing, {
      duration_s: round(dur, 2), model_fps: round(processed / dur, 2), e2e_fps: round(processed / dur, 2),
      e2e_latency_ms: pick(summarize(e2e)),
      frames_presented: stepped, frames_processed: processed,
      dropped_frames_pct: stepped ? round(100 * Math.max(0, 1 - processed / stepped), 1) : null,
    });
  } else {
    // офлайн-обработка: сколько кадров в секунду и во сколько раз дольше самого отрезка
    Object.assign(doc.timing, { offline_fps: busy ? round(processed / (busy / 1000), 2) : null,
      processing_to_duration: dur ? round(busy / 1000 / dur, 2) : null });
  }
  doc.frames = frames;
  if (S.hidden) { doc.status = "invalid"; doc.error = "вкладка была скрыта во время прогона записи"; doc.validity.hidden_during_run = true; }
  if (S.stop) { doc.status = "invalid"; doc.error = "остановлено"; }
  if (!processed && doc.status === "ok") { doc.status = "failed"; doc.error = "не удалось получить кадры записи"; }
  return doc;
}

// mode «те же кадры» (1в): ровно те кадры записи, которые модель обработала в живом подходе (по
// frames[].media_time_s живого результата + offset_s записи; точность сопоставления ±1 кадр). Время на кадр
// и точки сравниваются с живым подходом покадрово: разница — только в источнике кадра (камера / файл).
async function liveDocOf(runId) {
  const b = await store.get(`doc:${S.sessionId}/${runId}`);
  if (b) { try { return JSON.parse(await b.text()); } catch { /* битый — с сервера */ } }
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch(abs(`media/recordings/${encodeURIComponent(S.sessionId)}/results/${encodeURIComponent(runId)}.json`), { cache: "no-store" });
      if (r.ok) return await r.json();
      if (r.status === 404) break;
    } catch { /* сеть — ещё попытка */ }
    await sleep(2000 * i);
  }
  throw new Error("нет результата живого подхода " + runId);
}
async function replaySame({ ctx, adapter, base, stepper, rec, repeat, liveRunId, onProgress }) {
  const live = await liveDocOf(liveRunId);
  const targets = (live.frames || []).filter((f) => Number.isFinite(f.media_time_s)).map((f) => ({ i: f.i, t: f.media_time_s }));
  if (!targets.length) throw new Error("в результате живого подхода нет кадров");
  const doc = segDoc(ctx, base, "frames", { condition: "replay-same", repeat, recording: rec.info, live_run_id: liveRunId, n_live_frames: targets.length });
  const off = rec.info.offset_s, segEnd = off + rec.info.duration_s;
  doc.params.segment_s = [round(off, 3), round(segEnd, 3)];
  const v = stepper.v, overlay = $("overlay");
  const { w, h } = srcSize(v);
  doc.source = { kind: "recording", name: rec.name, width: w, height: h, fps: rec.info.fps, facing: null };
  S.hidden = document.hidden;
  const step = rec.info.fps ? 1 / rec.info.fps : 1 / 30;
  const first = off + Math.max(0, targets[0].t);
  // прогрев трекинга, как в живом подходе: кадры за REPLAY_WARM_S до первого живого кадра — по порядку, не в замер
  await stepper.seek(Math.max(0, first - REPLAY_WARM_S));
  adapter.reset();
  const base0 = now() + 1;
  let cur = -Infinity, nw = 0, lastTs = 0;
  const ts = (t) => (lastTs = Math.max(lastTs + 1, base0 + t * 1000));
  while (!S.stop) {
    const f = await stepper.next(0.5);
    if (!f) break;
    cur = f.mediaTime;
    if (cur >= first - step / 2) break;
    await withTimeout(adapter.estimate(v, ts(cur)), FRAME_TIMEOUT_MS, "кадр"); nw++;
  }
  const lat = [], frames = [], events = eventTracker(), devs = [];
  let seeks = 0;
  const wall0 = now();
  for (let j = 0; j < targets.length && !S.stop; j++) {
    const want = off + targets[j].t;
    if (want > segEnd + 0.5) break;
    if (!(Math.abs(cur - want) <= step / 2)) {
      if (want > cur && want - cur < 0.4) {        // близко впереди — шагами (дешевле перемотки)
        while (cur < want - step / 2) { const f = await stepper.next(0.5); if (!f) break; cur = f.mediaTime; }
      } else { cur = await stepper.seekExact(want + 0.001); seeks++; }
    }
    const t0 = now();
    const r = await withTimeout(adapter.estimate(v, ts(cur)), FRAME_TIMEOUT_MS, "кадр");
    const t1 = now();
    drawSkeleton(overlay, v, r.kps);
    lat.push(t1 - t0);
    devs.push(Math.abs(cur - want) * 1000);
    const ev = events.step(r, t1 - t0);
    frames.push({ i: j, live_i: targets[j].i, media_time_s: round(targets[j].t, 4), video_time_s: round(cur, 4),
      dev_ms: round((cur - want) * 1000, 1), t_ms: null, infer_ms: round(t1 - t0, 2), ...ev, kps: roundKps(r.kps) });
    if (onProgress && j % 10 === 0) onProgress(j / targets.length);
  }
  const ls = summarize(lat), ds = summarize(devs);
  doc.timing = { n_warmup: nw, n_measure: frames.length, latency_ms: pick(ls), events: events.summary(),
    seeks, wall_s: round((now() - wall0) / 1000, 1), match_dev_ms: { p50: ds.p50, p95: ds.p95 } };
  doc.frames = frames;
  if (S.hidden) { doc.status = "invalid"; doc.error = "вкладка была скрыта во время прогона записи"; doc.validity.hidden_during_run = true; }
  if (S.stop) { doc.status = "invalid"; doc.error = "остановлено"; }
  if (!frames.length && doc.status === "ok") { doc.status = "failed"; doc.error = "не удалось получить кадры записи"; }
  return doc;
}

// ---------------------------------------------------------------- отправка
function keepLocal(doc) {
  try {
    const all = JSON.parse(localStorage.getItem("mpb.results") || "[]");
    all.push(doc);
    localStorage.setItem("mpb.results", JSON.stringify(all.slice(-60)));
  } catch { /* переполнено — остаётся «Скачать результаты» */ }
}
async function send(doc) {
  S.docs.push(doc);
  await keepDoc(doc);
  try {
    const url = S.cfg.server ? abs("api/result") : S.cfg.results_endpoint;
    if (!url) { S.unsent++; keepLocal(doc); return; }
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": S.cfg.server ? "application/json" : "text/plain" }, body: JSON.stringify(doc) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    S.sent++;
  } catch { S.unsent++; keepLocal(doc); }
}
async function sendBatch() {
  const url = !S.cfg.server && S.cfg.results_endpoint;
  if (!url || !S.docs.length) return;
  // итог без покадровых точек: покадровые данные уже ушли отдельными файлами
  const slim = S.docs.map(({ frames, ...d }) => d);
  try {
    await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ kind: "batch", test: "запись/без записи (rec-v1)", stopped: S.stop, docs: slim }) });
  } catch { /* нет связи */ }
}
// свой сервер (bench/server.py): записи загружаются сами и после этого удаляются из хранилища сайта
// ---------------------------------------------------------------- архив сеанса: видео + результаты + описание
// В хранилище сайта (IndexedDB) лежат записи (ключ — имя файла, «<сеанс>_…mp4») и копии результатов
// (ключ «doc:<сеанс>/<run_id>»). Всё это переживает перезагрузку страницы и удаляется только после того, как
// архив сеанса сохранён через «Поделиться» (или загружен на свой сервер).
const sessionOfKey = (k) => (k.startsWith("doc:") ? k.slice(4).split("/")[0] : k.split("_")[0]);
async function sessionsInStore() {
  const by = new Map();
  for (const k of await store.keys()) {
    const sid = sessionOfKey(k);
    if (!by.has(sid)) by.set(sid, { videos: [], docs: [] });
    by.get(sid)[k.startsWith("doc:") ? "docs" : "videos"].push(k);
  }
  return by;
}
async function keepDoc(doc) {
  try { await store.put(`doc:${S.sessionId}/${doc.run_id}`, new Blob([JSON.stringify(doc)], { type: "application/json" })); } catch { /* нет места */ }
}

// ZIP без сжатия (видео уже сжато): локальные заголовки + данные + центральный каталог
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
async function crc32(blob) {
  let c = 0xFFFFFFFF;
  for (let off = 0; off < blob.size; off += 8 << 20) {
    const u = new Uint8Array(await blob.slice(off, off + (8 << 20)).arrayBuffer());
    for (let i = 0; i < u.length; i++) c = CRC_T[(c ^ u[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}
async function makeZip(entries) {   // entries: [{name, blob}]
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name), size = e.blob.size, crc = await crc32(e.blob);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true);
    h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(h.buffer, name, e.blob);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true); c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true);
    c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(c.buffer, name);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((a, x) => a + (x.byteLength ?? x.length), 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

const README = `Архив сеанса страницы rec.html (протокол rec-v1, docs/plan_realtime_recording.md).

manifest.json — сводка: устройство, порядок конфигураций и для каждой записи — какой подход её дал и какие прогоны её обрабатывали.
results/      — все результаты сеанса (формат docs/result_format.md), те же файлы, что отправлены автоматически.
video/        — записи подходов «камера с записью».

Связь: results/*.json -> params.recording.file = имя файла в video/; params.recording.offset_s и duration_s — где в ролике
замеряемый отрезок упражнения; frames[].media_time_s — секунды от начала этого отрезка (одинаково для подхода и прогонов записи).
На ПК: распаковать в datasets/media/recordings/<сеанс>/ и не переименовывать файлы.
`;

function manifestOf(sid, docs, videos) {
  const d0 = docs[0] || {};
  const cfgs = new Map();
  for (const d of docs) {
    const k = d.params && d.params.config_index;
    if (k == null) continue;
    if (!cfgs.has(k)) cfgs.set(k, { config_index: k, model: d.model.id, backend: d.model.backend_actual || d.model.backend_requested, runs: [], recordings: {} });
    const c = cfgs.get(k), rec = d.params.recording;
    c.runs.push({ run_id: d.run_id, file: `results/${d.run_id}.json`, condition: d.params.condition, repeat: d.params.repeat,
      order_in_config: d.params.order_in_config ?? null, status: d.status, recording: rec ? rec.file || null : null });
    if (rec && rec.file) {
      const r = c.recordings[rec.file] || (c.recordings[rec.file] = { file: `video/${rec.file}`, in_archive: videos.includes(rec.file),
        repeat: d.params.repeat, offset_s: rec.offset_s, duration_s: rec.duration_s, bytes: rec.bytes, mime: rec.mime, recorded_by: null, processed_by: [] });
      if (d.params.condition === "live-rec") r.recorded_by = d.run_id; else r.processed_by.push({ run_id: d.run_id, condition: d.params.condition });
    }
  }
  return {
    protocol: "rec-v1", session_id: sid, created_at: d0.created_at || null, env: d0.env || null,
    device: d0.device ? { user_label: d0.device.user_label, ua: d0.device.ua, platform: d0.device.platform, platform_version: d0.device.platform_version,
      browser: d0.device.browser, browser_version: d0.device.browser_version } : null,
    seed: d0.params ? d0.params.seed : null, exercise: d0.params ? d0.params.exercise : null,
    n_results: docs.length, n_videos: videos.length,
    configs: [...cfgs.values()].sort((a, b) => a.config_index - b.config_index).map((c) => ({ ...c, recordings: Object.values(c.recordings) })),
  };
}

// файлы одного сеанса: manifest.json, results/<run_id>.json, video/<имя>
async function sessionEntries(sid, g) {
  const docs = [];
  for (const k of g.docs) { const b = await store.get(k); if (b) { try { docs.push(JSON.parse(await b.text())); } catch { /* битый */ } } }
  docs.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const out = [{ name: "manifest.json", blob: new Blob([JSON.stringify(manifestOf(sid, docs, g.videos), null, 1)], { type: "application/json" }) }];
  for (const d of docs) out.push({ name: `results/${d.run_id}.json`, blob: new Blob([JSON.stringify(d)], { type: "application/json" }) });
  for (const k of g.videos) { const b = await store.get(k); if (b) out.push({ name: `video/${k}`, blob: b }); }
  return out;
}

async function buildArchive(by) {
  const entries = [{ name: "README.txt", blob: new Blob([README], { type: "text/plain" }) }];
  const label = (S.device && S.device.user_label) || ($("devLabel").value || "").trim() || "phone";
  for (const [sid, g] of by) {
    const pre = by.size > 1 ? `${sid}/` : "";
    for (const e of await sessionEntries(sid, g)) entries.push({ name: pre + e.name, blob: e.blob });
  }
  const first = [...by.keys()][0] || "rec";
  const name = `${first}_${label.replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 30)}${by.size > 1 ? `_+${by.size - 1}` : ""}.zip`;
  return new File([await makeZip(entries)], name, { type: "application/zip" });
}

// ---------------------------------------------------------------- свой сервер: сохранение по частям и продолжение
// После каждой конфигурации (подходы + прогон записей) и после каждого досчёта всё, что лежит в браузере
// (видео, результаты), загружается в datasets/media/recordings/<сеанс>/ и удаляется из браузера; туда же —
// state.json (порядок конфигураций, что сделано). По state.json страница продолжает прерванный сеанс.
// Загрузка идёт только в паузах (камера выключена, модель не считает) — на замеры не влияет.
async function putServer(sid, name, blob) {
  const r = await fetch(abs(`api/video?session=${encodeURIComponent(sid)}&name=${encodeURIComponent(name)}`),
    { method: "POST", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
  if (!r.ok) throw new Error("HTTP " + r.status);
}
// note — показывать ход и итог (крупная подпись и строка состояния); итог держится 2 с, чтобы его было видно
// keepVideos — видео загрузить, но оставить в браузере (они ещё нужны для прогонов записей в конце сеанса);
// уже загруженные повторно не отправляются
const uploadedVideos = new Set((() => { try { return JSON.parse(localStorage.getItem("mpb.uploaded") || "[]"); } catch { return []; } })());
function markUploaded(k) {
  uploadedVideos.add(k);
  try { localStorage.setItem("mpb.uploaded", JSON.stringify([...uploadedVideos].slice(-500))); } catch { /* нет */ }
}
async function checkpoint(note = "", keepVideos = false) {
  if (!S.cfg || !S.cfg.server) return false;
  const by = await sessionsInStore();
  for (const g of by.values()) g.videos = g.videos.filter((k) => !uploadedVideos.has(k) || !keepVideos);
  const total = [...by.values()].reduce((n, g) => n + g.docs.length + g.videos.filter((k) => !uploadedVideos.has(k)).length, 0) + (S.state ? 1 : 0);
  let done = 0, failed = 0;
  const show = () => { if (note) { const t = `${note}: ${done} из ${total}…`; setStatus(t); $("bigSub").textContent = t; } };
  show();
  for (const [sid, g] of by) {
    const items = [...g.docs.map((k) => [k, `results/${k.split("/")[1]}.json`]), ...g.videos.map((k) => [k, `video/${k}`])];
    for (const [k, name] of items) {
      const isVideo = name.startsWith("video/");
      try {
        if (!(isVideo && uploadedVideos.has(k))) {
          const b = await store.get(k);
          // видео того же размера уже есть на сервере (например, загружено прошлой версией страницы) — не загружать повторно
          let already = false;
          if (b && isVideo) {
            try {
              const h = await fetch(abs(`media/recordings/${encodeURIComponent(sid)}/${name}`), { method: "HEAD", cache: "no-store" });
              already = h.ok && Number(h.headers.get("content-length")) === b.size;
            } catch { /* нет связи — загрузить */ }
          }
          if (b && !already) await putServer(sid, name, b);
          done++;
        }
        if (isVideo) markUploaded(k);
        if (!(isVideo && keepVideos)) await store.del(k);
      } catch { failed++; }
      show();
    }
  }
  if (S.state) {
    S.state.updated_at = new Date().toISOString();
    try { await putServer(S.state.session_id, "state.json", new Blob([JSON.stringify(S.state, null, 1)], { type: "application/json" })); done++; } catch { failed++; }
  }
  if (note) {
    const t = failed ? `Не сохранилось файлов: ${failed} из ${total} — повторю на следующем шаге` : `Сохранено на сервере ✓ (${total} из ${total})`;
    setStatus(t); $("bigSub").textContent = t;
    await sleep(2000);
  }
  return !failed;
}
async function finalizeServer(sid) {
  try { const r = await fetch(abs(`api/rec/finalize?session=${encodeURIComponent(sid)}`), { method: "POST" }); return r.ok; } catch { return false; }
}
// видео для досчёта: из браузера или (если уже на сервере) скачать обратно
// скачанное сохраняется в браузере (не качать заново для следующего прогона); до 3 попыток при сбое сети
async function recordingBlob(file) {
  const b = await store.get(file);
  if (b) return b;
  let err = null;
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch(abs(`media/recordings/${encodeURIComponent(S.sessionId)}/video/${encodeURIComponent(file)}`), { cache: "no-store" });
      if (!r.ok) throw new Error(`нет записи ${file} (HTTP ${r.status})`);
      const blob = await r.blob();
      markUploaded(file);
      await store.put(file, blob);
      return blob;
    } catch (e) { err = e; await sleep(2000 * i); }
  }
  throw new Error(`не удалось скачать запись ${file}: ${err && err.message || err}`);
}
function waitVisible() {
  if (!document.hidden) return Promise.resolve();
  return new Promise((r) => { const f = () => { if (!document.hidden) { document.removeEventListener("visibilitychange", f); r(); } }; document.addEventListener("visibilitychange", f); });
}

// один ZIP на всё несохранённое: «Поделиться» (iPhone: «Сохранить в Файлы»; Android: «Файлы»/Диск), иначе скачивание.
// После успешного «Поделиться» сеансы из архива удаляются из браузера; после скачивания — остаются до кнопки «Удалить».
async function saveArchive() {
  const by = await sessionsInStore();
  if (!by.size) return renderVideos();
  renderVideos("Собираю архив…");
  let file;
  try { file = await buildArchive(by); } catch (e) { return renderVideos("Не удалось собрать архив: " + (e && e.message || e)); }
  const keys = [...by.values()].flatMap((g) => [...g.videos, ...g.docs]);
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "Архив сеанса" });
      for (const k of keys) await store.del(k);
      return renderVideos(`Архив сохранён ✓ (${file.name})`);
    } catch { /* отмена — скачать */ }
  }
  const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  renderVideos(`Архив скачан в «Загрузки» (${file.name}, ${(file.size / 1e6).toFixed(0)} МБ). Проверьте, что он там, затем можно удалить данные из браузера.`);
}
async function deleteVideos() {
  if (!confirm("Удалить записи и результаты из памяти браузера? Сохранённые архивы и отправленные результаты останутся.")) return;
  for (const k of await store.keys()) await store.del(k);
  renderVideos();
}
// блок «Архив» (на экране запуска и на итоговом): виден, пока в браузере есть несохранённые сеансы
async function renderVideos(note = "", force = false) {
  const by = await sessionsInStore();
  for (const id of ["videosBox", "oldVideosBox"]) $(id).hidden = true;
  if (force) { $("status").textContent = note; return; }
  const box = S.running ? null : $("done").hidden ? "oldVideos" : "videos";
  if (!box) return;
  $(box + "Box").hidden = !by.size && !note;
  let mb = 0, nv = 0;
  for (const g of by.values()) for (const k of g.videos) { const b = await store.get(k); if (b) { mb += b.size / 1e6; nv++; } }
  $(box + "Text").textContent = note || (by.size
    ? `Не сохранено: ${by.size === 1 ? "1 сеанс" : by.size + " сеансов"}, видео ${nv} (${mb.toFixed(0)} МБ) — пока только в памяти браузера. Сохраните архив (видео + результаты + описание) в «Файлы»: видео нужны для эталона на ПК. Автоматически видео никуда не отправляются.`
    : "");
}
function downloadResults() {
  const f = new File([JSON.stringify(S.docs)], `rec-v1_${S.sessionId}.json`, { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
}

// ---------------------------------------------------------------- сценарий
function extOf(mime) { return /mp4/.test(mime || "") ? "mp4" : "webm"; }

// ---------------------------------------------------------------- замер нагрева
// Одна и та же модель на одном и том же фрагменте тестового ролика (все кадры подряд), в начале сеанса,
// после всех подходов (перед прогонами записей) и в конце. Сравнение медианы времени на кадр между точками
// показывает, насколько телефон замедлился от нагрева к моменту прогонов записей. Две модели: на процессоре
// (WASM) и на видеокарте (MediaPipe GPU / WebGL) — нагрев влияет на них по-разному.
const PROBE_SEG = SHORT ? { offset_s: 1, duration_s: 2 } : { offset_s: 3, duration_s: 5 };   // перед отрезком — прогрев
const PROBE_CONFIGS = [["rtmpose-t", ["wasm"]], ["blazepose-lite", ["gpu"]], ["movenet-lightning", ["webgl"]]];
function probeConfigs() {
  const out = [];
  for (const [id, backs] of PROBE_CONFIGS) {
    const m = S.cfg.models.find((x) => x.id === id && x.ready);
    if (!m) continue;
    const b = backs.find((x) => preferredBackends(m, S.caps).includes(x));
    if (!b) continue;
    if (out.some((o) => (o.backend === "wasm") === (b === "wasm"))) continue;   // по одной: процессор и видеокарта
    out.push({ model: m, backend: b });
  }
  return out;
}
async function heatProbe(ctx, phase) {
  const vid = (S.cfg.media || []).find((m) => m.kind === "video" && m.name === "exercise-mix") || (S.cfg.media || []).find((m) => m.kind === "video");
  if (!vid) return;
  let blob;
  try { blob = await (await fetch(abs(vid.url))).blob(); } catch { return; }
  const ps = probeConfigs();
  for (let i = 0; i < ps.length && !S.stop; i++) {
    const { model, backend } = ps[i];
    setStatus(`Замер нагрева (${phase}) ${i + 1} из ${ps.length}: ${model.id} · ${backend}`); setBar(0);
    const stepper = new FileStepper($("video2"));
    let adapter = null;
    const rec = { name: vid.name, file: vid.url.split("/").pop(), info: { ...PROBE_SEG, fps: 30 }, repeat: 1 };
    try {
      await stepper.open(blob);
      await stepper.seek(0);
      const doc0 = baseDoc(ctx, model, backend, "frames");
      adapter = await setupAdapter(ctx, doc0, model, backend, { mode: "video", detInterval: DET_INTERVAL }, stepper.v, null);
      const d = await replay({ ctx, adapter, base: { modelObj: model, backend, model: doc0.model }, stepper, rec, mode: "all", repeat: 1, liveRunId: null, onProgress: setBar });
      d.params.condition = "heat-probe"; d.params.probe_phase = phase; d.params.recording = null; d.params.probe_video = vid.name;
      d.cold_start = doc0.cold_start;
      const bat = await readBattery();
      d.params.battery = bat;
      await send(d);
      (S.state.probes = S.state.probes || []).push({ phase, model: model.id, backend, run_id: d.run_id, status: d.status,
        p50: d.timing && d.timing.latency_ms ? d.timing.latency_ms.p50 : null, offline_fps: d.timing ? d.timing.offline_fps : null,
        battery: bat ? bat.level : null, at: new Date().toISOString() });
    } catch (e) {
      const d = segDoc(ctx, { modelObj: model, backend, model: { id: model.id } }, "frames", { condition: "heat-probe", probe_phase: phase });
      d.status = "failed"; d.error = String(e && e.message || e); await send(d);
    } finally { if (adapter) adapter.dispose(); stepper.close(); }
  }
}

// Перед первым подходом: ждём, пока в кадре стабильно (POSE_HOLD_MS подряд) видно POSE_FRAC точек скелета
// (score >= 0,3 и внутри кадра), затем — обычный отсчёт. Через POSE_MAX_S ожидания отсчёт начинается всё равно
// (при повороте на 45° часть точек дальней стороны может не набрать уверенности).
const POSE_FRAC = 0.8, POSE_HOLD_MS = 1000, POSE_MAX_S = SHORT ? 5 : 40;
async function waitForPose(adapter, cam, label) {
  const video = cam.video, overlay = $("overlay");
  const need = Math.ceil(POSE_FRAC * 17);
  const t0 = now();
  let okSince = null, lastSay = t0;
  adapter.reset();
  while (!S.stop) {
    await cam.next();
    const r = await withTimeout(adapter.estimate(video, now()), FRAME_TIMEOUT_MS, "кадр");
    drawSkeleton(overlay, video, r.kps);
    const { w, h } = srcSize(video);
    const n = r.kps ? r.kps.filter((p) => p[2] >= 0.3 && p[0] >= 0 && p[1] >= 0 && p[0] < w && p[1] < h).length : 0;
    setBig(`Видно точек: ${n} из 17`, n >= need ? "отлично, не двигайтесь" : `встаньте так, чтобы было видно всё тело (нужно ${need})`);
    if (n >= need) {
      if (okSince === null) okSince = now();
      if (now() - okSince >= POSE_HOLD_MS) { beep(880, 200); return true; }
    } else okSince = null;
    if (now() - t0 > POSE_MAX_S * 1000) { say("Начинаем. Постарайтесь, чтобы было видно всё тело"); return false; }
    if (now() - lastSay > 15000) { lastSay = now(); say("Отойдите дальше, чтобы было видно всё тело"); }
  }
  return false;
}

// Доступ к камере — до любых замеров: если его не дали, ничего не запускаем (иначе отказ обнаружится только
// после замера нагрева). Разрешение сохраняется для сайта, дальше камера включается без вопросов.
// Камера открывается один раз на весь живой этап и держится (между подходами и моделями дорожка только отключается):
// Safari на iPhone при каждом новом getUserMedia снова спрашивает разрешение. Останавливается после всех подходов.
async function ensureCamera(facing = FACING) {
  try {
    if (S.camStream && S.camFacing === facing && S.camStream.getVideoTracks().some((t) => t.readyState === "live")) return null;
    releaseCamera();
    S.camStream = await cameraStream(facing); S.camFacing = facing;
    S.camStream.getVideoTracks().forEach((t) => { t.enabled = false; });
    return null;
  } catch (e) { return e || new Error("нет доступа к камере"); }
}
function releaseCamera() {
  if (S.camStream) S.camStream.getTracks().forEach((t) => t.stop());
  S.camStream = null;
}

// ---------------------------------------------------------------- проверка правильности GPU-бэкендов
// На части телефонов GPU-бэкенд работает, но считает неверно (Galaxy A72, WebGPU, 11.12.2026: RTMPose-t — 8 уверенных
// точек из 17 на каждом кадре, YOLO — человек не найден ни разу; на WASM у той же модели 17 из 17).
// До подходов каждая конфигурация на видеокарте прогоняется на тех же кадрах тестового ролика, что и та же модель
// на процессоре (эталон: CPU/WASM совпадает с Python-реализацией, R1.5), в режиме «каждый кадр отдельно».
// Расхождение — конфигурация пропускается, в результатах condition = "backend-check" с цифрами.
const CHECK_T = SHORT ? [1.5, 2.5] : [3.5, 4.5, 5.5, 6.5, 7.5];
const GPU_BACKENDS = new Set(["webgl", "webgpu", "gpu"]);
const CPU_OF = { "mediapipe-tasks-vision": "cpu", tfjs: "wasm", "onnxruntime-web": "wasm" };
const cpuRefCache = new Map();
// кадр записи около t, действительно показанный видеоэлементом. Только перемотка остановленного видео в Safari (iOS)
// кадр не отрисовывает — модель получала пустую картинку; поэтому перемотка чуть раньше и один шаг воспроизведения.
async function frameAt(stepper, t) {
  await stepper.seek(Math.max(0, t - 0.1));
  const f = await stepper.next(0.5);
  return f ? f.mediaTime : stepper.seekExact(t);
}
async function runOnCheckFrames(ctx, model, backend, blob) {
  const stepper = new FileStepper($("video2"));
  let adapter = null;
  try {
    await stepper.open(blob);
    await frameAt(stepper, CHECK_T[0]);
    const doc0 = baseDoc(ctx, model, backend, "frames");
    adapter = await setupAdapter(ctx, doc0, model, backend, { mode: "image", detInterval: 1 }, stepper.v, null);
    const out = [];
    for (const t of CHECK_T) {
      const t0 = now();
      const vt = await frameAt(stepper, t);
      adapter.reset();
      const t1 = now();
      const r = await withTimeout(adapter.estimate(stepper.v, now()), FRAME_TIMEOUT_MS, "кадр");
      // время на получение кадра и на счёт — чтобы видеть, что тормозит проверку (видео или модель)
      out.push({ t: round(vt, 3), kps: r.kps ? roundKps(r.kps) : null, seek_ms: round(t1 - t0, 1), infer_ms: round(now() - t1, 1) });
    }
    return { frames: out, model: doc0.model, cold_start: doc0.cold_start };
  } finally { if (adapter) adapter.dispose(); stepper.close(); }
}
function compareKps(ref, gpu) {
  let found = 0, agree = 0;
  const errs = [], nRef = [], nGpu = [];
  for (let i = 0; i < ref.length; i++) {
    const a = ref[i].kps, b = gpu[i].kps;
    if (a) found++;
    if (!a || !b) continue;
    agree++;
    const ok = a.map((p) => p[2] >= 0.3);
    const xs = a.filter((_, j) => ok[j]).map((p) => p[0]), ys = a.filter((_, j) => ok[j]).map((p) => p[1]);
    const diag = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) || 1;
    for (let j = 0; j < a.length; j++) if (ok[j]) errs.push(Math.hypot(a[j][0] - b[j][0], a[j][1] - b[j][1]) / diag);
    nRef.push(ok.filter(Boolean).length); nGpu.push(b.filter((p) => p[2] >= 0.3).length);
  }
  const med = (v) => (v.length ? v.slice().sort((x, y) => x - y)[Math.floor(v.length / 2)] : null);
  const m = { frames: ref.length, found_cpu: found, found_both: agree, median_err: med(errs) === null ? null : round(med(errs), 4),
    points_cpu: med(nRef), points_gpu: med(nGpu) };
  // норма: человек найден там же, где на процессоре (допускается 1 расхождение); точки на месте (медиана отклонения
  // < 10 % диагонали человека); уверенных точек не меньше половины от числа на процессоре
  m.pass = found === 0 || (agree >= found - 1 && m.median_err !== null && m.median_err < 0.10 && m.points_gpu >= 0.5 * m.points_cpu);
  return m;
}
let checkBlob = null;
async function checkVideoBlob() {
  if (checkBlob) return checkBlob;
  const vid = (S.cfg.media || []).find((m) => m.kind === "video" && m.name === "exercise-mix") || (S.cfg.media || []).find((m) => m.kind === "video");
  if (!vid) return null;
  for (let i = 1; i <= 3 && !checkBlob; i++) { try { checkBlob = { name: vid.name, blob: await (await fetch(abs(vid.url))).blob() }; } catch { await sleep(2000 * i); } }
  return checkBlob;
}
// проверка одной конфигурации на видеокарте; false — считает неверно (конфигурацию пропустить)
async function backendCheck(ctx, model, backend, k, st, label) {
  if (!GPU_BACKENDS.has(backend)) return true;
  st.checks = st.checks || {};
  // проверка, не давшая результата (эталон не нашёл человека — так было в Safari до 12.12.2026), повторяется
  if (st.checks[k] && !st.checks[k].inconclusive && st.checks[k].found_cpu !== 0) return st.checks[k].pass;
  const v = await checkVideoBlob();
  if (!v) return true;
  setBig("Проверка модели", `${label}: правильность на видеокарте (~20 с)`);
  setStatus(`Проверка правильности: ${model.id} · ${backend} против ${CPU_OF[model.runtime]}`);
  const doc = segDoc(ctx, { modelObj: model, backend, model: { id: model.id } }, "frames", { condition: "backend-check", config_index: k });
  const tCheck = now();
  try {
    if (!cpuRefCache.has(model.id)) cpuRefCache.set(model.id, await runOnCheckFrames(ctx, model, CPU_OF[model.runtime], v.blob));
    const ref = cpuRefCache.get(model.id), gpu = await runOnCheckFrames(ctx, model, backend, v.blob);
    doc.model = structuredClone(gpu.model);
    const m = compareKps(ref.frames, gpu.frames);
    if (SHORT && QS.get("failcheck") === model.id) m.pass = false;   // только проверка стенда: имитация неверного результата
    // эталон на процессоре не нашёл человека ни на одном кадре — сравнивать не с чем: конфигурацию не пропускаем, но отмечаем
    if (!m.found_cpu) { m.pass = true; m.inconclusive = true; }
    Object.assign(doc.params, { reference_backend: CPU_OF[model.runtime], check: m, probe_video: v.name });
    doc.frames = gpu.frames.map((f, j) => ({ i: j, media_time_s: f.t, kps: f.kps, kps_cpu: ref.frames[j].kps,
      seek_ms: f.seek_ms, infer_ms: f.infer_ms, seek_ms_cpu: ref.frames[j].seek_ms, infer_ms_cpu: ref.frames[j].infer_ms }));
    doc.cold_start = gpu.cold_start || null;
    doc.params.cold_start_cpu = ref.cold_start || null;
    doc.params.check_s = round((now() - tCheck) / 1000, 1);
    if (m.inconclusive) { doc.status = "failed"; doc.error = "проверка не дала результата: на процессоре человек не найден ни на одном кадре"; }
    else if (!m.pass) { doc.status = "failed"; doc.error = `неверный результат на ${backend}: найден ${m.found_both} из ${m.found_cpu}, отклонение ${m.median_err}, уверенных точек ${m.points_gpu} против ${m.points_cpu}`; }
    st.checks[k] = { pass: m.pass, run_id: doc.run_id, ...m };
  } catch (e) {
    doc.status = "failed"; doc.error = "проверка не выполнилась: " + String(e && e.message || e);
    st.checks[k] = { pass: true, error: doc.error };   // проверка не удалась — конфигурацию не пропускаем
  }
  await send(doc);
  return st.checks[k].pass;
}

// Для сеансов, записанных до подсчёта частоты кадров видео: скачать записи моделей на WASM и посчитать
// (только разбор контейнера, без декодирования). Прерывистые — в проверку «меньше потоков».
async function backfillRecFps(st) {
  for (const [k, d] of Object.entries(st.done || {})) {
    const c = st.configs[+k] || {}, model = S.cfg.models.find((m) => m.id === c.model && m.ready);
    if (!threadable(model, c.backend) || !d.live) continue;
    for (const r of d.recordings || []) {
      if (!r.info || r.info.frame_stats || S.stop) continue;
      setBig("Подготовка", "проверяю частоту кадров прошлых записей");
      try {
        const blob = await recordingBlob(r.file);
        r.info.frame_stats = await recordingFrameStats(blob, r.info.offset_s || 0, (r.info.offset_s || 0) + (r.info.duration_s || MEASURE_S), r.info.fps || 30);
        r.info.frame_stats.backfilled = true;
        await store.del(r.file);
        noteChoppy(st, +k, model, c.backend, r.info);
      } catch (e) { S.errors.push(`частота кадров записи ${r.file}: ${e && e.message || e}`); }
    }
  }
}

async function start(resumeSid) {
  if (S.running) return;
  S.running = true; S.stop = false;
  unlockAudio();
  $("plan").textContent = "Запрашиваю доступ к камере…";
  const camErr = await ensureCamera();
  if (camErr) {
    S.running = false;
    $("plan").textContent = `Нет доступа к камере (${camErr.name || camErr.message}). Разрешите камеру для этого сайта: значок слева от адреса → «Разрешения» → «Камера» → «Разрешить», затем снова нажмите «Начать» (обновлять страницу не нужно).`;
    $("plan").style.color = "var(--bad)";
    return;
  }
  $("plan").style.color = "";
  try { localStorage.setItem("mpb.devLabel", $("devLabel").value.trim()); } catch { /* нет */ }
  $("setup").hidden = true; $("run").hidden = false; $("done").hidden = true;
  await acquireWakeLock();
  S.batchId = newId("b");
  let st = null;
  if (resumeSid) {
    try { st = await (await fetch(abs(`media/recordings/${encodeURIComponent(resumeSid)}/state.json`), { cache: "no-store" })).json(); } catch { st = null; }
  }
  const device = { ...S.device, battery: await readBattery(), user_label: $("devLabel").value.trim() };
  const ctx = makeCtx(device);
  let list;
  if (st) {
    S.sessionId = st.session_id; S.seed = st.seed;
    list = st.configs.map((c, k) => ({ model: S.cfg.models.find((m) => m.id === c.model && m.ready) || null, backend: c.backend, alts: c.alts || null, k }));
  } else {
    S.sessionId = newId("rec-"); S.seed = Math.floor(Math.random() * 1e6);
    list = shuffle(configs(), S.seed).map((x, k) => ({ ...x, k }));
    st = {
      protocol: "rec-v1", session_id: S.sessionId, seed: S.seed, created_at: new Date().toISOString(),
      device: { label: device.user_label, ua: navigator.userAgent, platform: device.platform, platform_version: device.platform_version,
        browser: device.browser, browser_version: device.browser_version },
      repeats: REPEATS, scheme: SCHEME, short: SHORT, exercise: EX, facing: FACING,
      configs: list.map((x) => ({ model: x.model.id, backend: x.backend, alts: x.alts })), done: {}, attempts: {}, finished: false,
      wasm_threads: THREADS_MANUAL || undefined,
    };
  }
  S.state = st;
  if ((st.facing || FACING) !== S.camFacing) await ensureCamera(st.facing || FACING);   // продолжение сеанса с другой камерой
  const reps = st.repeats || REPEATS;
  // этап «меньше потоков»: только когда остальное сделано (иначе основные подходы шли бы не с тем числом потоков)
  const threadsOnly = !!st.finished && !pendingFallback(st) && pendingThreads(st).length > 0;
  const wantThreads = threadsOnly ? st.threads_test.threads : st.wasm_threads || null;
  if (wasmThreadsLocked(wantThreads)) {   // движки уже запущены на этой странице с другим числом потоков
    S.running = false;
    try { sessionStorage.setItem("mpb.reloadHint", "1"); } catch { /* нет */ }
    location.reload();
    return;
  }
  setWasmThreads(wantThreads);
  const recOk = typeof MediaRecorder !== "undefined";
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* нет */ }   // чтобы браузер не стёр записи
  await checkpoint();   // state.json нового сеанса — сразу на сервер
  const cam = new VideoSource($("video"));
  let firstDone = false;
  // живые подходы одной конфигурации: камера, модель, подходы по списку order ([условие, повтор]).
  // threadsTest — число потоков WASM при проверке «меньше потоков» (в имени файла и params.threads_test)
  const runSets = async ({ model, backend, k, label, order, attempt, threadsTest = null }) => {
      setStatus(`${label}: ${model.id} · ${backend}`); setBar(0);
      // камера и модель
      setBig("Включаю камеру…", label);
      // если браузер снова спросит разрешение на камеру — подсказать голосом (человек может стоять далеко)
      const ask = setTimeout(() => { say("Разрешите доступ к камере на телефоне"); setBig("Разрешите доступ к камере", label); }, 3000);
      try { await cam.open({ kind: "camera", facing: st.facing || FACING, stream: S.camFacing === (st.facing || FACING) ? S.camStream : null }); }
      catch (e) { throw new Error("камера не включилась: " + (e && e.name ? e.name + " " : "") + (e && e.message || e)); }
      finally { clearTimeout(ask); }
      $("stage").classList.remove("covered");
      setBig("Загружаю модель…", label);
      const doc0 = baseDoc(ctx, model, backend, "speed");
      let adapter;
      try {
        adapter = await setupAdapter(ctx, doc0, model, backend, { mode: "video", detInterval: DET_INTERVAL }, cam.video,
          { download: (got, total) => setBig(`Загружаю модель ${total ? Math.round(100 * got / total) + " %" : ""}`, label) });
      } catch (e) {
        doc0.status = "failed"; doc0.error = String(e && e.message || e);
        doc0.params = { protocol: "rec-v1", session_id: S.sessionId, condition: "load", config_index: k, config_attempt: attempt };
        if (threadsTest) doc0.params.threads_test = threadsTest;
        await send(doc0); cam.close();
        return { failed: "load" };
      }
      const base = { modelObj: model, backend, model: doc0.model };
      if (!firstDone) {
        firstDone = true;
        say("Сядьте на стул вполоборота к телефону, руки скрестите на груди. Нужно, чтобы было видно всё тело");
        await waitForPose(adapter, cam, label);
        await countdown(EX.first, "Сядьте на стул", "вполоборота к телефону, руки на груди");
      }
      const pending = [];
      for (let j = 0; j < order.length && !S.stop; j++) {
        const [cond0, rep] = order[j];
        const cond = cond0 === "live-rec" && !recOk ? "live-norec" : cond0;   // нет MediaRecorder — только без записи
        let doc, blob;
        try { ({ doc, blob } = await liveSet({ ctx, cam, adapter, base, cond, repeat: rep, label })); }
        catch (e) {
          // подход не получился (например, запись не запустилась) — фиксируем ошибку и идём дальше
          const msg = String(e && e.message || e);
          S.errors.push(`${model.id} · ${backend}, подход ${j + 1} (${cond}): ${msg}`);
          doc = segDoc(ctx, base, "speed", { condition: cond, repeat: rep, recording: null });
          doc.status = "failed"; doc.error = msg; doc.source = cam.info(); blob = null;
          setBig("Ошибка подхода", msg.slice(0, 80));
          await sleep(2000);
        }
        doc.params.config_index = k; doc.params.order_in_config = j; doc.params.config_attempt = attempt;
        if (threadsTest) doc.params.threads_test = threadsTest;
        if (j === 0) doc.cold_start = doc0.cold_start;
        // имя файла записи — в результате подхода и всех прогонов этой записи (связь «видео ↔ результаты»)
        const name = `${S.sessionId}_${k + 1}_${model.id}_${backend}${threadsTest ? `_t${threadsTest}` : ""}_r${rep}${attempt > 1 ? `_a${attempt}` : ""}`;
        const file = doc.params.recording ? `${name}.${extOf(doc.params.recording.mime)}` : null;
        if (file) doc.params.recording.file = file;
        await send(doc);
        // запись прерывистая (тяжёлая модель на процессоре мешает кодировщику) — проверить с меньшим числом потоков
        if (!threadsTest && doc.status === "ok" && doc.params.recording) noteChoppy(st, k, model, backend, doc.params.recording);
        if (blob && blob.size && doc.status === "ok") {
          await store.put(file, blob);
          const rec = { name, file, info: doc.params.recording, cfgIndex: k, repeat: rep, base, liveRunId: doc.run_id };
          pending.push(rec);
          S.videos.push({ name, file });
        }
        if (j < order.length - 1 && !S.stop) { say("Отдых"); await countdown(EX.rest, "Отдых", label); }
      }
      cam.close();
      adapter.dispose();
      return { pending, threads: doc0.model.threads };
  };
  // старый сеанс: частота кадров в уже записанных видео моделей на WASM — посчитать по файлам с сервера
  if (resumeSid && !threadsOnly && !S.stop) await backfillRecFps(st);
  if (!S.stop) {
    setBig("Замер нагрева", "до начала упражнений, ~1 мин — можно занять место у стула");
    say("Короткий замер до начала упражнений. Можно пока занять место у стула");
    await heatProbe(ctx, resumeSid ? "resume-start" : "start");
    await checkpoint();
  }
  try {
    for (const cfg of list) {
      const { model, k } = cfg;
      let backend = cfg.backend;
      // переключить конфигурацию на процессорный бэкенд той же модели (видеокарта считает неверно)
      const switchToCpu = async (why) => {
        const alt = cpuFallback(model, backend, cfg.alts, st.configs);
        if (!alt) return false;
        const from = backend;
        backend = cfg.backend = alt;
        st.configs[k] = { ...st.configs[k], backend: alt, fallback_from: from, fallback_reason: why };
        S.errors.push(`${model.id}: на ${from} результат неверный (${(st.checks && st.checks[k] && st.checks[k].median_err) ?? "—"} отклонение) — переключено на ${alt}`);
        say("Эта модель неверно считает на видеокарте, переключаю на процессор");
        await checkpoint();
        return true;
      };
      if (S.stop) break;
      // сеанс прошлой версии: конфигурация пропущена из-за неверного результата на видеокарте — переделать на процессоре
      if (st.done[k] && st.done[k].failed === "wrong-output" && !st.configs[k].fallback_from && cpuFallback(model, backend, cfg.alts, st.configs)) {
        if (await switchToCpu("wrong-output")) delete st.done[k];
      }
      if (st.done[k] && st.done[k].live) continue;   // уже сделано в прошлый раз
      const label = `Модель ${k + 1} из ${list.length}`;
      if (!model) { setStatus(`${label}: ${st.configs[k].model} недоступна — пропуск`); continue; }
      if (!(await backendCheck(ctx, model, backend, k, st, label)) && !(await switchToCpu("wrong-output"))) {   // неверно и нет процессорного варианта — без подходов
        const attempt = (st.attempts[k] || 0) + 1;
        st.attempts[k] = attempt;
        st.done[k] = { live: true, attempt, failed: "wrong-output", recordings: [], replay_all: null };
        S.errors.push(`${model.id} · ${backend}: результат неверный, процессорного варианта нет — пропущена`);
        say("Эта модель на телефоне считает неверно, пропускаю");
        await checkpoint();
        continue;
      }
      const attempt = (st.attempts[k] || 0) + 1;
      st.attempts[k] = attempt;
      const A = k % 2 === 0 ? "live-rec" : "live-norec", B = A === "live-rec" ? "live-norec" : "live-rec";
      const order = [];
      if ((st.scheme || "abba") === "rec") for (let r = 1; r <= reps; r++) order.push(["live-rec", r]);
      else for (let r = 1; r <= reps; r++) order.push(...(r % 2 ? [[A, r], [B, r]] : [[B, r], [A, r]]));
      const res = await runSets({ model, backend, k, label, order, attempt });
      if (res.failed) {
        st.done[k] = { live: true, attempt, failed: res.failed, recordings: [], replay_all: null };
        await checkpoint();
        continue;
      }
      // конфигурация засчитана, только если её не прервали; прерванная при продолжении повторяется целиком
      if (!S.stop) st.done[k] = { live: true, attempt, replay_all: null,
        recordings: res.pending.map((r) => ({ file: r.file, repeat: r.repeat, info: r.info, live_run_id: r.liveRunId, stream: null })) };
      setBig("Отдыхайте", "");
      await checkpoint("Сохраняю на сервер");   // видео — на сервер и из браузера (для прогонов в конце скачиваются обратно по одной модели)
    }
    // Проверка «меньше потоков» (видео записывалось рывками): те же модели, подходы с записью и без
    if (threadsOnly && !S.stop) {
      const tt = st.threads_test, ks = pendingThreads(st);
      for (const k of ks) {
        if (S.stop) break;
        const c = tt.configs[k], model = S.cfg.models.find((m) => m.id === c.model && m.ready);
        const label = `Потоки: модель ${ks.indexOf(k) + 1} из ${ks.length}`;
        if (!model) { c.done = "unavailable"; continue; }
        const A = k % 2 === 0 ? "live-rec" : "live-norec", B = A === "live-rec" ? "live-norec" : "live-rec";
        const res = await runSets({ model, backend: c.backend, k, label, order: [[A, 1], [B, 1]],
          attempt: (st.done[k] && st.done[k].attempt) || 1, threadsTest: tt.threads });
        if (S.stop) break;
        c.done = res.failed ? `failed-${res.failed}` : true;
        if (!res.failed) {
          c.threads_actual = res.threads;
          c.recordings = res.pending.map((r) => ({ file: r.file, live_run_id: r.liveRunId, frame_stats: r.info.frame_stats || null }));
        }
        setBig("Отдыхайте", "");
        await checkpoint("Сохраняю на сервер");
        for (const r of res.pending || []) if (uploadedVideos.has(r.file)) await store.del(r.file);
      }
    }
    // Прогоны записей — после всех подходов, без человека (включая конфигурации прошлых запусков):
    // по каждой конфигурации — все её записи по тем же кадрам, что вживую, затем все кадры первой записи (1б).
    if (!S.stop && firstDone) {
      say("Упражнения закончены. Спасибо! Дальше телефон работает сам, не блокируйте экран");
      $("stage").classList.add("covered");
      setBig("Можно отдыхать", "замер нагрева после упражнений");
      await heatProbe(ctx, "after-live");   // как и в начале — при открытой (отключённой) камере
      releaseCamera();
      await checkpoint();
    }
    else if (!S.stop) {   // продолжение без подходов — только прогоны записей
      releaseCamera();
      $("stage").classList.add("covered");
      say("Телефон проверяет записи. Не блокируйте экран");
    }
    const tasks = [];
    for (const { model, backend, k } of list) {
      const d = st.done[k];
      if (!model || !d || !d.live) continue;
      const items = [];
      for (const r of d.recordings || []) {
        const rec = { name: r.file.replace(/\.[^.]+$/, ""), file: r.file, info: r.info, cfgIndex: k, repeat: r.repeat, liveRunId: r.live_run_id, ref: r };
        // прогон «по часам» (replay-stream) убран 12.12.2026: не заменяет живую камеру (на трёх телефонах расхождение
        // разного знака), а в Safari из-за перемотки назад на каждом кадре идёт до 45 мин на запись; код режима оставлен
        // «те же кадры» (replay-same) убраны 12.12.2026: кадры записи сопоставляются с живыми при анализе по общему сдвигу
        // (tools/rec_summary.py), по прогону «все кадры» — он теперь делается по каждой записи (у старых сеансов — по первой)
        if (needAll(st, d, r)) items.push({ mode: "all", rec });
      }
      if (items.length) tasks.push({ k, model, backend, attempt: d.attempt, items });
    }
    const nItems = tasks.reduce((n, t) => n + t.items.length, 0);
    if (nItems && !S.stop) {
      $("stage").classList.add("covered");
      let n = 0;
      for (const t of tasks) {
        if (S.stop) break;
        // конфигурация на видеокарте без проверки правильности (подходы записаны до её появления): проверить сейчас;
        // считает неверно — прогоны записей пропустить (время неверного счёта ни с чем не сравнить)
        if (GPU_BACKENDS.has(t.backend) && !(await backendCheck(ctx, t.model, t.backend, t.k, st, `Модель ${t.k + 1}`))) {
          for (const { mode, rec } of t.items) {
            rec.ref[mode] = "skipped-wrong-output";
            if (mode === "all" && rec.repeat === 1) st.done[t.k].replay_all = "skipped-wrong-output";
          }
          st.done[t.k].wrong_output = true;
          S.errors.push(`${t.model.id} · ${t.backend}: результат неверный — прогоны записей пропущены`);
          n += t.items.length;
          await checkpoint();
          continue;
        }
        const base0 = { modelObj: t.model, backend: t.backend };
        let adapter = null, coldStart = null, modelInfo = null;
        for (const { mode, rec } of t.items) {
          if (S.stop) break;
          n++;
          setStatus(`Проверка записей ${n} из ${nItems}: ${t.model.id} · ${t.backend} · ${MODE_RU[mode]}`); setBar(0);
          setBig("Можно отдыхать", `телефон проверяет записи: ${n} из ${nItems}`);
          // до 3 попыток: прогон, прерванный уходом вкладки в фон или сбоем сети, повторяется после возврата на вкладку
          let d = null, lastErr = null;
          for (let tryN = 1; tryN <= 3 && !S.stop && !d; tryN++) {
            if (document.hidden) { setBig("Вернитесь на эту вкладку", "проверка записей продолжится"); await waitVisible(); await acquireWakeLock(); }
            const stepper = new FileStepper($("video2"));
            try {
              await stepper.open(await recordingBlob(rec.file));
              if (!adapter) {
                await stepper.seek(rec.info.offset_s);
                const doc0 = baseDoc(ctx, t.model, t.backend, mode === "stream" ? "speed" : "frames");
                adapter = await setupAdapter(ctx, doc0, t.model, t.backend, { mode: "video", detInterval: DET_INTERVAL }, stepper.v, null);
                coldStart = doc0.cold_start; modelInfo = doc0.model;
              }
              const args = { ctx, adapter, base: { ...base0, model: modelInfo }, stepper, rec, mode, repeat: rec.repeat, liveRunId: rec.liveRunId, onProgress: setBar };
              const r = mode === "same" ? await replaySame(args) : await replay(args);
              if (r.status === "invalid" && !S.stop) { lastErr = new Error(r.error); continue; }   // вкладку скрывали — повторить
              d = r;
              d.params.attempts = tryN;
            } catch (e) { lastErr = e; await sleep(3000 * tryN); }
            finally { stepper.close(); }
          }
          if (d) {
            if (coldStart) { d.cold_start = coldStart; coldStart = null; }
            d.params.config_index = t.k; d.params.config_attempt = t.attempt;
            await send(d);
            if (d.status === "ok") {
              rec.ref[mode] = d.run_id;
              if (mode === "all" && rec.repeat === 1) st.done[t.k].replay_all = d.run_id;   // как в старых сеансах
            }
          } else if (!S.stop) {
            d = segDoc(ctx, { ...base0, model: modelInfo || { id: t.model.id } }, mode === "stream" ? "speed" : "frames",
              { condition: "replay-" + mode, repeat: rec.repeat, config_index: t.k, config_attempt: t.attempt, attempts: 3 });
            d.status = "failed"; d.error = String(lastErr && lastErr.message || lastErr); await send(d);
            S.errors.push(`${t.model.id} · ${t.backend}, ${MODE_RU[mode]}: ${d.error}`);
          }
        }
        if (adapter) adapter.dispose();
        await checkpoint("Сохраняю на сервер");
        // видео этой модели больше не нужны: в браузере не держим (не больше двух видео одновременно)
        for (const f of new Set(t.items.map((x) => x.rec.file))) if (uploadedVideos.has(f)) await store.del(f);
      }
    }
    if (!S.stop) { setBig("Можно отдыхать", "замер нагрева в конце"); await heatProbe(ctx, "end"); }
    st.finished = list.every(({ model, k }) => !model || (st.done[k] && st.done[k].live &&
      (st.done[k].recordings || []).every((r) => !needAll(st, st.done[k], r))));
  } catch (e) {
    const msg = String(e && e.message || e);
    S.errors.push(msg);
    setStatus("Ошибка: " + msg);
    const d = baseDoc(ctx, { id: "-", family: "-", variant: "-", runtime: "-" }, "-", "speed");
    d.status = "failed"; d.error = msg; d.params = { protocol: "rec-v1", session_id: S.sessionId, condition: "session-error" };
    await send(d);
  } finally {
    cam.close();
    releaseCamera();
    await sendBatch();
    if (S.cfg.server) {
      S.uploaded = await checkpoint("Сохраняю на сервер");
      if (st.finished) await finalizeServer(S.sessionId);
    }
    S.running = false;
    try { if (S.wakeLock) await S.wakeLock.release(); } catch { /* нет */ }
    await finish();
  }
}

async function finish() {
  $("run").hidden = true; $("done").hidden = false;
  say(S.stop ? "Остановлено" : "Готово");
  const n = S.docs.length;
  $("doneText").textContent = (S.stop ? "Остановлено. " : "Готово ✓ ") +
    (S.cfg.server || S.cfg.results_endpoint
      ? `Результатов: ${n}, отправлено автоматически: ${S.sent}${S.unsent ? `, не отправлено: ${S.unsent} — нажмите «Скачать результаты»` : ""}.`
      : `Результатов: ${n}. Автоотправка не настроена — нажмите «Скачать результаты».`);
  if (S.cfg.server && S.state) {
    $("doneText").textContent += S.uploaded ? " Видео и результаты сохранены на сервере ✓" : " Часть данных не сохранилась на сервере — нажмите «Сохранить архив».";
    if (!S.state.finished) $("doneText").textContent += " Сеанс не завершён: откройте страницу снова — можно продолжить с места остановки.";
    const nt = pendingThreads(S.state).length;
    if (S.state.finished && nt && !S.stop) {
      $("doneText").textContent += ` Видео записывалось рывками у ${nt} мод. на процессоре — осталась проверка с ${S.state.threads_test.threads} потоками`
        + ` (${nt} × 2 подхода, ≈ ${2 * nt + 1} мин, снова с упражнением). Нажмите «Продолжить», когда будете готовы.`;
      $("btnMore").hidden = false;
    }
  }
  if (S.errors.length) $("doneText").textContent += " Ошибки: " + S.errors.join(" | ");
  $("btnResults").hidden = !S.unsent;
  await renderVideos();
  if ((await sessionsInStore()).size) say("Нажмите «Сохранить архив»");
  window.__mpbDone = true;
}

init().catch((e) => { $("plan").textContent = "Ошибка инициализации: " + e.message; });
