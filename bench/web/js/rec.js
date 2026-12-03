// Протокол «камера с записью / без записи / запись по виртуальным часам / все кадры записи»
// (docs/plan_realtime_recording.md). Одна кнопка: страница сама проводит подходы, подаёт голосом и
// сигналами команды, гоняет записи и отправляет результаты.
//
// На каждую конфигурацию «модель × бэкенд» (порядок конфигураций случайный, seed сохраняется):
//   живые подходы по схеме ABBA (A/B = с записью / без записи; что первое — чередуется по конфигурациям),
//   между подходами отдых; затем камера выключается, и каждая запись прогоняется по виртуальным часам (1а).
// В конце (человек уже не нужен) — все кадры первой записи каждой конфигурации (1б).
// Параметры адресной строки (необязательно): rep=1..4 (повторов пары, по умолчанию 2), facing=environment,
// models=id:backend,id:backend…, short=1 (короткие отрезки — только проверка стенда), env=…, label=…
import { detectCapabilities, detectDevice, heapMb, readBattery } from "./caps.js";
import { preferredBackends } from "./models.js";
import { FRAME_TIMEOUT_MS, VideoSource, baseDoc, drawSkeleton, eventTracker, roundKps, setupAdapter, withTimeout } from "./runner.js";
import { abs, newId, now, round, shuffle, sleep, srcSize, summarize } from "./util.js";

const $ = (id) => document.getElementById(id);
const QS = new URLSearchParams(location.search);
const SHORT = QS.get("short") === "1";
const REPEATS = Math.min(4, Math.max(1, parseInt(QS.get("rep") || "2", 10) || 2));
const FACING = QS.get("facing") === "environment" ? "environment" : "user";
// Упражнение: подъём со стула, руки скрещены на груди, корпус под ~45° к телефону; темп задают сигналы.
const EX = SHORT
  ? { name: "sit-to-stand-arms-crossed-45", still: 1, reps: 2, period: 1.5, pre: 3, rest: 2, first: 3 }
  : { name: "sit-to-stand-arms-crossed-45", still: 3, reps: 10, period: 3, pre: 8, rest: 20, first: 20 };
const MEASURE_S = 2 * EX.still + EX.reps * EX.period;
const REPLAY_WARM_S = 3;                  // запись прогоняется с запасом до начала упражнения (прогрев трекинга)
const ALL_FRAMES_MAX_S = SHORT ? 120 : 15 * 60;
const DET_INTERVAL = 10;
const VIDEO_BPS = 2_500_000;
const DEFAULT_CONFIGS = [
  ["blazepose-lite", ["gpu"]], ["blazepose-full", ["cpu"]],
  ["movenet-lightning", ["webgl"]], ["movenet-lightning", ["wasm"]],
  ["rtmpose-t", ["wasm"]], ["rtmpose-t", ["webgpu"]],
  ["yolo11n-pose-320", ["webgpu", "wasm"]],
];

const S = { cfg: null, caps: null, device: null, versions: {}, stop: false, running: false, wakeLock: null,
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

async function deviceLabel(device) {
  try { const v = localStorage.getItem("mpb.devLabel"); if (v) return v; } catch { /* нет */ }
  const code = (device.ua_model || "").trim();
  if (!code) return "";
  try {
    const t = (await (await fetch(abs("devices.json"))).json()).models || {};
    const name = t[code.toUpperCase()] || t[code.toUpperCase().split("/")[0]];
    return name ? `${name} (${code})` : code;
  } catch { return code; }
}

function configs() {
  const want = QS.get("models")
    ? QS.get("models").split(",").map((s) => { const [id, b] = s.split(":"); return [id, b ? [b] : null]; })
    : DEFAULT_CONFIGS;
  const out = [];
  for (const [id, backs] of want) {
    const m = S.cfg.models.find((x) => x.id === id && x.ready);
    if (!m) continue;
    const ok = preferredBackends(m, S.caps);
    const b = (backs || ok).find((x) => ok.includes(x));
    if (b) out.push({ model: m, backend: b });
  }
  return out;
}

function estimateMin(n) {
  const live = 2 * REPEATS * (EX.pre + MEASURE_S) + (2 * REPEATS - 1) * EX.rest;
  const replay = REPEATS * (MEASURE_S + REPLAY_WARM_S) * 2.6;
  return Math.round((EX.first + n * (20 + live + replay)) / 60);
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
  $("plan").textContent = `${list.length} конфигураций × ${2 * REPEATS} подходов по ${MEASURE_S} с · с вами ≈ ${estimateMin(list.length)} мин, потом телефон досчитывает сам`;
  if (!list.length) { $("btnStart").disabled = true; $("plan").textContent = "Нет доступных моделей"; }
  if (!recOk) $("plan").textContent += " · запись видео в этом браузере недоступна — будут только подходы без записи";
  $("btnStart").onclick = start;
  $("btnStop").onclick = () => { S.stop = true; $("btnStop").disabled = true; say("Останавливаю"); setBig("Останавливаю…"); };
  for (const id of ["btnVideos", "btnOldVideos"]) $(id).onclick = saveVideos;
  for (const id of ["btnDelVideos", "btnDelOldVideos"]) $(id).onclick = deleteVideos;
  renderVideos();
  $("btnResults").onclick = downloadResults;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && S.running) S.hidden = true;
    if (!document.hidden && S.running) acquireWakeLock();
  });
  window.__mpbRec = S;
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

class Recorder {
  constructor(stream) {
    this.mime = pickMime();
    const o = { videoBitsPerSecond: VIDEO_BPS };
    if (this.mime) o.mimeType = this.mime;
    this.r = new MediaRecorder(stream, o);
    this.chunks = [];
    this.r.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    const s = stream.getVideoTracks()[0].getSettings();
    this.settings = { width: s.width || null, height: s.height || null, fps: s.frameRate || null };
  }
  start() {
    return new Promise((res) => {
      let done = false;
      const fin = () => { if (!done) { done = true; this.t0 = now(); res(); } };
      this.r.onstart = fin;
      this.r.start(1000);               // части по 1 с: запись не копится одним куском
      setTimeout(fin, 1000);
    });
  }
  stop() {
    return new Promise((res) => {
      this.r.onstop = () => res(new Blob(this.chunks, { type: this.r.mimeType || this.mime || "video/webm" }));
      this.r.stop();
    });
  }
  info(bytes) {
    return { mime: this.r.mimeType || this.mime || null, requested_mime: this.mime || null, video_bps: VIDEO_BPS, bytes, ...this.settings };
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
    v.pause(); v.removeAttribute("src"); v.load();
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
  if (cond === "live-rec") { recorder = new Recorder(video.srcObject); await recorder.start(); }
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
    timers.push(setTimeout(() => { beep(990, 180); setBig(`Встать ${k} / ${EX.reps}`, label); }, (EX.still + (k - 1) * EX.period) * 1000));
  }
  timers.push(setTimeout(() => setBig("Сидите", label), (EX.still + EX.reps * EX.period) * 1000));
  const lat = [], e2e = [], frames = [], events = eventTracker();
  let processed = 0, heap = heapMb() || 0;
  while (now() - start < MEASURE_S * 1000 && !S.stop) {
    const f = await cam.next();
    const { r, t0, t1, t2 } = await step(f.frameTs);
    processed++;
    lat.push(t1 - t0);
    if (f.frameTs && f.frameTs <= t2) e2e.push(t2 - f.frameTs);
    const ev = events.step(r, t1 - t0);
    frames.push({ i: processed - 1, media_time_s: round(((f.frameTs || t0) - start) / 1000, 4), t_ms: round(t0 - start, 1),
      infer_ms: round(t1 - t0, 2), ...ev, kps: roundKps(r.kps) });
    if (processed % 15 === 0) { heap = Math.max(heap, heapMb() || 0); setBar((now() - start) / (MEASURE_S * 1000)); }
  }
  const end = now();
  timers.forEach(clearTimeout);
  beep(440, 500);
  const dur = (end - start) / 1000;
  let blob = null;
  if (recorder) {
    blob = await recorder.stop();
    doc.params.recording = { ...recorder.info(blob.size), offset_s: round((start - recorder.t0) / 1000, 3), duration_s: round(dur, 3) };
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
async function uploadVideos() {
  if (!S.cfg.server) return;
  for (const k of await store.keys()) {
    try {
      const blob = await store.get(k);
      const r = await fetch(abs("api/video?name=" + encodeURIComponent(k)), { method: "POST", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await store.del(k);
    } catch { /* останется в хранилище, будет предложено сохранить */ }
  }
}
// сохранить в файлы телефона: меню «Поделиться» (iPhone: «Сохранить N видео» -> Фото; Android: «Файлы»/Диск),
// иначе — скачивание. Из хранилища сайта удаляются только после успешного «Поделиться».
async function saveVideos() {
  const keys = await store.keys(), files = [];
  for (const k of keys) { const b = await store.get(k); if (b) files.push(new File([b], k, { type: b.type })); }
  if (!files.length) return renderVideos();
  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files, title: "Записи упражнения" });
      for (const k of keys) await store.del(k);
      return renderVideos("Видео сохранены ✓");
    } catch { /* отмена — скачать */ }
  }
  for (const f of files) { const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); await sleep(700); }
  renderVideos("Видео скачаны в «Загрузки». Проверьте, что файлы там, затем можно удалить их из браузера.");
}
async function deleteVideos() {
  if (!confirm("Удалить записи из памяти браузера? Сохранённые в файлы телефона копии останутся.")) return;
  for (const k of await store.keys()) await store.del(k);
  renderVideos();
}
// блок «Записи» (на экране запуска и на итоговом): виден, пока в хранилище сайта есть несохранённые записи
async function renderVideos(note = "") {
  const keys = await store.keys();
  for (const id of ["videosBox", "oldVideosBox"]) $(id).hidden = true;
  const box = S.running ? null : $("done").hidden ? "oldVideos" : "videos";
  if (!box) return;
  $(box + "Box").hidden = !keys.length && !note;
  let mb = 0;
  for (const k of keys) { const b = await store.get(k); if (b) mb += b.size / 1e6; }
  $(box + "Text").textContent = note || (keys.length
    ? `Несохранённых записей: ${keys.length} (${mb.toFixed(0)} МБ) — они пока только в памяти браузера. Сохраните их в файлы телефона: они нужны для разметки на ПК. Автоматически видео никуда не отправляются.`
    : "");
}
function downloadResults() {
  const f = new File([JSON.stringify(S.docs)], `rec-v1_${S.sessionId}.json`, { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
}

// ---------------------------------------------------------------- сценарий
function extOf(mime) { return /mp4/.test(mime || "") ? "mp4" : "webm"; }

async function start() {
  if (S.running) return;
  S.running = true; S.stop = false;
  unlockAudio();
  try { localStorage.setItem("mpb.devLabel", $("devLabel").value.trim()); } catch { /* нет */ }
  $("setup").hidden = true; $("run").hidden = false; $("done").hidden = true;
  await acquireWakeLock();
  S.sessionId = newId("rec-"); S.batchId = newId("b"); S.seed = Math.floor(Math.random() * 1e6);
  const device = { ...S.device, battery: await readBattery(), user_label: $("devLabel").value.trim() };
  const ctx = makeCtx(device);
  const list = shuffle(configs(), S.seed);
  const recOk = typeof MediaRecorder !== "undefined";
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* нет */ }   // чтобы браузер не стёр записи
  const recs = [];   // {name, file, blob-key, info, cfgIndex, repeat, base}
  const cam = new VideoSource($("video"));
  try {
    for (let k = 0; k < list.length && !S.stop; k++) {
      const { model, backend } = list[k];
      const label = `Модель ${k + 1} из ${list.length}`;
      setStatus(`${label}: ${model.id} · ${backend}`); setBar(0);
      // камера и модель
      setBig("Включаю камеру…", label);
      // если браузер снова спросит разрешение на камеру — подсказать голосом (человек может стоять далеко)
      const ask = setTimeout(() => { say("Разрешите доступ к камере на телефоне"); setBig("Разрешите доступ к камере", label); }, 3000);
      try { await cam.open({ kind: "camera", facing: FACING }); } finally { clearTimeout(ask); }
      $("stage").classList.remove("covered");
      setBig("Загружаю модель…", label);
      const doc0 = baseDoc(ctx, model, backend, "speed");
      let adapter;
      try {
        adapter = await setupAdapter(ctx, doc0, model, backend, { mode: "video", detInterval: DET_INTERVAL }, cam.video,
          { download: (got, total) => setBig(`Загружаю модель ${total ? Math.round(100 * got / total) + " %" : ""}`, label) });
      } catch (e) {
        doc0.status = "failed"; doc0.error = String(e && e.message || e); doc0.params = { protocol: "rec-v1", session_id: S.sessionId, condition: "load" };
        await send(doc0); cam.close(); continue;
      }
      const base = { modelObj: model, backend, model: doc0.model };
      if (k === 0) { say("Сядьте на стул вполоборота к телефону, руки скрестите на груди"); await countdown(EX.first, "Сядьте на стул", "вполоборота к телефону, руки на груди"); }
      // живые подходы ABBA
      const A = k % 2 === 0 ? "live-rec" : "live-norec", B = A === "live-rec" ? "live-norec" : "live-rec";
      const order = [];
      for (let r = 1; r <= REPEATS; r++) order.push(...(r % 2 ? [[A, r], [B, r]] : [[B, r], [A, r]]));
      const pending = [];
      for (let j = 0; j < order.length && !S.stop; j++) {
        const [cond0, rep] = order[j];
        const cond = cond0 === "live-rec" && !recOk ? "live-norec" : cond0;   // нет MediaRecorder — только без записи
        const { doc, blob } = await liveSet({ ctx, cam, adapter, base, cond, repeat: rep, label });
        doc.params.config_index = k; doc.params.order_in_config = j;
        if (j === 0) doc.cold_start = doc0.cold_start;
        // имя файла записи — в результате подхода и всех прогонов этой записи (связь «видео ↔ результаты»)
        const name = `${S.sessionId}_${k + 1}_${model.id}_${backend}_r${rep}`;
        const file = doc.params.recording ? `${name}.${extOf(doc.params.recording.mime)}` : null;
        if (file) doc.params.recording.file = file;
        await send(doc);
        if (blob && blob.size && doc.status === "ok") {
          await store.put(file, blob);
          const rec = { name, file, info: doc.params.recording, cfgIndex: k, repeat: rep, base, liveRunId: doc.run_id };
          recs.push(rec); pending.push(rec);
          S.videos.push({ name, file });
        }
        if (j < order.length - 1 && !S.stop) { say("Отдых"); await countdown(EX.rest, "Отдых", label); }
      }
      cam.close();
      // 1а: записи этой конфигурации по виртуальным часам (камера выключена, человек отдыхает)
      if (pending.length && !S.stop) {
        say("Отдыхайте. Телефон проверяет запись");
        $("stage").classList.add("covered");
        for (const rec of pending) {
          if (S.stop) break;
          setBig("Отдыхайте", `${label}: проверка записи ${rec.repeat} из ${pending.length}`);
          const stepper = new FileStepper($("video"));
          try {
            await stepper.open(await store.get(rec.file));
            const d = await replay({ ctx, adapter, base, stepper, rec, mode: "stream", repeat: rec.repeat, liveRunId: rec.liveRunId, onProgress: setBar });
            d.params.config_index = k;
            await send(d);
          } catch (e) {
            const d = segDoc(ctx, base, "speed", { condition: "replay-stream", repeat: rec.repeat, config_index: k });
            d.status = "failed"; d.error = String(e && e.message || e); await send(d);
          } finally { stepper.close(); }
        }
      }
      adapter.dispose();
    }
    // 1б: все кадры первой записи каждой конфигурации — без человека
    const firsts = recs.filter((r) => r.repeat === 1);
    if (firsts.length && !S.stop) {
      say("Упражнения закончены. Спасибо! Телефон досчитывает, не блокируйте экран");
      $("stage").classList.add("covered");
      for (let i = 0; i < firsts.length && !S.stop; i++) {
        const rec = firsts[i];
        setStatus(`Досчёт ${i + 1} из ${firsts.length}: ${rec.base.modelObj.id} · ${rec.base.backend}`); setBar(0);
        setBig("Можно отдыхать", `телефон досчитывает: ${i + 1} из ${firsts.length}`);
        const stepper = new FileStepper($("video"));
        let adapter = null;
        try {
          await stepper.open(await store.get(rec.file));
          await stepper.seek(rec.info.offset_s);
          const doc0 = baseDoc(ctx, rec.base.modelObj, rec.base.backend, "frames");
          adapter = await setupAdapter(ctx, doc0, rec.base.modelObj, rec.base.backend, { mode: "video", detInterval: DET_INTERVAL }, stepper.v, null);
          const d = await replay({ ctx, adapter, base: { ...rec.base, model: doc0.model }, stepper, rec, mode: "all", repeat: 1, liveRunId: rec.liveRunId, onProgress: setBar });
          d.cold_start = doc0.cold_start; d.params.config_index = rec.cfgIndex;
          await send(d);
        } catch (e) {
          const d = segDoc(ctx, rec.base, "frames", { condition: "replay-all", repeat: 1, config_index: rec.cfgIndex });
          d.status = "failed"; d.error = String(e && e.message || e); await send(d);
        } finally { if (adapter) adapter.dispose(); stepper.close(); }
      }
    }
  } catch (e) {
    setStatus("Ошибка: " + (e && e.message || e));
  } finally {
    cam.close();
    await sendBatch();
    await uploadVideos();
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
  $("btnResults").hidden = !S.unsent;
  await renderVideos();
  if ((await store.keys()).length) say("Нажмите «Сохранить видео»");
  window.__mpbDone = true;
}

init().catch((e) => { $("plan").textContent = "Ошибка инициализации: " + e.message; });
