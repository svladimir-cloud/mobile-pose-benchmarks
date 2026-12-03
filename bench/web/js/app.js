// Страница участника: устройство -> основной тест (тестовое видео, скрыто) -> тест с камерой (необязательно)
// -> отправка результатов. Режим исследователя (все режимы и параметры) — ?expert=1.
import { detectCapabilities, detectDevice, fallbackLabel, readBattery } from "./caps.js";
import { BACKENDS, preferredBackends } from "./models.js";
import { DEFAULT_PARAMS, VideoSource, runFrames, runImages, runRealtime } from "./runner.js";
import { abs, newId, shuffle, sleep } from "./util.js";

const $ = (id) => document.getElementById(id);
const FPS_TARGET = 10;   // рабочий ориентир; окончательный порог — eval/fmin.py
const QS = new URLSearchParams(location.search);
const MAIN_VIDEO = "exercise-mix";
const CAMERA_MODELS = ["blazepose-lite", "blazepose-full", "movenet-lightning"];   // если основной тест ещё не проходили
const CAMERA_COUNTDOWN = 10, CAMERA_INTERVAL_S = 10;

const INFO = {
  about: `<p>Эту страницу сделали Сутер Владимир и Удинцев Евгений в рамках стартапа — для статьи о сравнении инструментов извлечения ключевых точек скелета.</p>
    <p>Мы делаем веб-приложение для дистанционной реабилитации (в том числе кардиореабилитации): пациент выполняет упражнения дома перед камерой телефона, приложение прямо в браузере отслеживает технику и подсказывает, а врачу уходит отчёт о занятии — видео при этом никуда не передаётся.</p>
    <p>Страница проверяет, насколько быстро ваш телефон находит положение тела человека на видео — прямо в браузере, без отправки видео куда-либо. Проверяются 15 вариантов нейросетевых моделей.</p>`,
  device: `<p>Модель и год телефона нужны, чтобы понять, на каких телефонах всё работает. На Android модель обычно определяется сама — проверьте её. iPhone модель не сообщает: посмотрите в «Настройки → Основные → Об этом устройстве». Имя — только чтобы исследователь мог уточнить детали; в открытые данные оно не попадает.</p>
    <p>Температуру можно не заполнять. Перед тестом лучше, чтобы телефон не был горячим и не стоял на зарядке.</p>`,
  main: `<p>По очереди запускаются 15 вариантов моделей на заранее записанном видео упражнений. Делать ничего не нужно — просто подождите <b>8–15 минут</b>.</p>
    <p>Не блокируйте экран, не сворачивайте браузер, не ставьте телефон на зарядку. Первый запуск дольше: скачиваются модели (≈ 270 МБ, лучше по Wi-Fi).</p>`,
  camera: `<p>Необязательная проверка на живой камере: по умолчанию 3 самые быстрые модели по 1 минуте. Длительность и модели можно выбрать.</p>
    <p>Поставьте телефон вертикально (на полку или прислоните), отойдите на 2–3 метра, чтобы в кадре было видно всё тело, и <b>делайте приседания в привычном темпе</b>. Перед началом будет отсчёт ${CAMERA_COUNTDOWN} секунд. Можно отдыхать стоя в кадре.</p>
    <p>Если отметить «Я буду считать приседания», после каждой модели страница спросит, сколько их было, — так мы проверим, правильно ли их считает программа.</p>
    <p>Видео с камеры никуда не отправляется. Координаты точек скелета сохраняются, только если отметить это: по ним можно посчитать повторения, но они описывают ваши движения, поэтому по умолчанию не сохраняются.</p>`,
  results: `<p>«Отправить результаты» открывает меню «Поделиться» — выберите мессенджер или почту и отправьте файл Сутеру Владимиру или Удинцеву Евгению. «Скачать файл» сохраняет тот же файл на телефон.</p>
    <p>В файле только числа: скорость моделей и координаты точек на тестовом видео. Видео с камеры и фото в нём нет.</p>`,
};

const state = { cfg: null, caps: null, device: null, versions: {}, results: [], running: false, stop: false, wakeLock: null, facing: "user" };

async function loadConfig() {
  try {
    const r = await fetch(abs("api/config"));
    if (r.ok && (r.headers.get("content-type") || "").includes("json")) return { ...(await r.json()), server: true };
  } catch { /* статический хостинг */ }
  const r = await fetch(abs("config.json"));
  if (!r.ok) throw new Error("нет ни /api/config, ни config.json");
  return { ...(await r.json()), server: false };
}

async function init() {
  const [cfg, caps, device, versions] = await Promise.all([
    loadConfig(), detectCapabilities(), detectDevice(),
    fetch(abs("vendor/versions.json")).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
  ]);
  Object.assign(state, { cfg, caps, device, versions });
  restoreForm();
  renderCaps();
  // информеры
  for (const b of document.querySelectorAll(".i")) b.onclick = () => { $("infoText").innerHTML = INFO[b.dataset.info] || ""; $("info").showModal(); };
  // камера: фронтальная / основная
  for (const b of $("facing").querySelectorAll("button")) b.onclick = () => {
    state.facing = b.dataset.v;
    for (const x of $("facing").querySelectorAll("button")) x.classList.toggle("on", x === b);
  };
  $("btnMain").onclick = startMain;
  $("btnCam").onclick = startCamera;
  for (const b of $("camDur").querySelectorAll("button")) b.onclick = () => {
    for (const x of $("camDur").querySelectorAll("button")) x.classList.toggle("on", x === b);
    updateCamSub();
  };
  renderCamModels();
  decodeDeviceName();
  $("btnShare").onclick = share;
  $("btnDownload").onclick = download;
  $("stop").onclick = () => { state.stop = true; $("stop").disabled = true; $("runSub").textContent = "останавливаю после текущей модели…"; };
  $("clear").onclick = () => { try { localStorage.removeItem("mpb.results"); } catch { /* нет */ } state.results = []; $("results").querySelector("tbody").innerHTML = ""; updateSendState(); };
  if (!mainVideo()) { $("btnMain").disabled = true; $("btnMain").textContent = "Нет тестового видео"; }
  // результаты прошлых запусков (статический хостинг — хранятся в браузере)
  try { for (const d of JSON.parse(localStorage.getItem("mpb.results") || "[]")) addResult(d, false); } catch { /* нет */ }
  updateSendState();
  initExpert();
  if (QS.get("auto") === "1") autostart();
}

const FORM = ["devName", "devLabel", "devYear", "devTemp"];
function restoreForm() {
  for (const id of FORM) { try { const v = localStorage.getItem("mpb." + id); if (v) $(id).value = v; } catch { /* нет */ } }
  if (!$("devLabel").value) $("devLabel").value = state.device.ua_model || (state.device.mobile ? "" : fallbackLabel(state.device));
  if (/iPhone|iPad/.test(state.device.ua)) $("devHint").textContent = "iPhone не сообщает модель: «Настройки → Основные → Об этом устройстве».";
}

// Код модели Android (UA-CH, например SM-S721B) -> название по таблице Google Play (tools/device_names.py)
async function decodeDeviceName() {
  const code = (state.device.ua_model || "").trim();
  if (!code) return;
  try {
    const r = await fetch(abs("devices.json"));
    if (!r.ok) return;
    const t = (await r.json()).models || {};
    const c = code.toUpperCase();
    const name = t[c] || t[c.split("/")[0]] || "";
    state.device.device_name = name;
    if (!name) { $("devHint").textContent = `Код модели: ${code} — укажите название, если знаете.`; return; }
    const cur = $("devLabel").value.trim();
    if (!cur || cur.toUpperCase() === c) $("devLabel").value = `${name} (${code})`;
    $("devHint").textContent = `Определено по коду ${code}: ${name}. Исправьте, если неверно.`;
  } catch { /* таблица недоступна — участник введёт сам */ }
}
function saveForm() { for (const id of FORM) { try { localStorage.setItem("mpb." + id, $(id).value.trim()); } catch { /* нет */ } } }

function renderCaps() {
  const c = state.caps, d = state.device;
  const yes = (v) => (v ? '<b class="ok">да</b>' : '<b class="bad">нет</b>');
  $("caps").innerHTML = [
    `${d.platform || "?"} ${d.platform_version || ""} · ${d.browser} ${d.browser_version}`,
    `ядер: ${d.hardware_concurrency ?? "?"} · ОЗУ: ${d.device_memory_gb ?? "?"} ГБ`,
    `многопоточность: ${yes(c.cross_origin_isolated)} · SIMD: ${yes(c.wasm_simd)} · WebGL2: ${yes(c.webgl2)} · WebGPU: ${yes(c.webgpu && !c.webgpu_fallback)}`,
    d.battery ? `заряд: ${Math.round(d.battery.level * 100)}%${d.battery.charging ? " (на зарядке — лучше отключить)" : ""}` : "",
  ].filter(Boolean).join("<br>");
}

function browserModels() { return state.cfg.models.filter((m) => m.role === "browser" && m.ready); }
function mainVideo() {
  const vids = state.cfg.media.filter((m) => m.kind === "video");
  return vids.find((m) => m.name === MAIN_VIDEO) || vids[0] || null;
}

// ---------------------------------------------------------------- запуск
function makeCtx(device) {
  return {
    batchId: newId("b"), newId: () => newId(),
    env: QS.get("env") || (device.mobile ? "phone" : (navigator.webdriver ? "desktop-headless" : "desktop")),
    device, caps: state.caps, versions: state.versions, models: state.cfg.models, wakeLock: state.wakeLock,
  };
}

async function readDevice() {
  saveForm();
  return {
    ...state.device, battery: await readBattery(),
    participant_name: $("devName").value.trim() || null,
    user_label: $("devLabel").value.trim(), year: parseInt($("devYear").value, 10) || null,
    temp_c_start: parseFloat(String($("devTemp").value).replace(",", ".")) || null,
    note: ($("devNote") && $("devNote").value.trim()) || "",
  };
}

async function acquireWakeLock() {
  try { if ("wakeLock" in navigator) state.wakeLock = await navigator.wakeLock.request("screen"); } catch { state.wakeLock = null; }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.running) acquireWakeLock(); });

function setButtons(running) {
  for (const id of ["btnMain", "btnCam", "btnExpert"]) if ($(id)) $(id).disabled = running || (id === "btnMain" && !mainVideo());
  $("stop").disabled = !running;
}

// Общий цикл: plan = [{model, backends, fallback}], kind: "speed"|"long"|"frames"|"images"
async function runPlan({ plan, kind, source, params, cover, frames, images, test, afterRun }) {
  if (state.running || !plan.length) return;
  const batchDocs = [];
  state.running = true; state.stop = false;
  setButtons(true);
  $("run").hidden = false;
  $("cover").hidden = !cover;
  $("stage").classList.toggle("covered", !!cover);
  $("run").scrollIntoView({ behavior: "smooth", block: "start" });
  await acquireWakeLock();
  const ctx = makeCtx(await readDevice());
  const n = plan.length;
  let i = 0;
  const show = (frac, sub) => {
    const pct = Math.min(100, Math.round(100 * (i + Math.max(0, Math.min(1, frac))) / n));
    $("bar").style.width = pct + "%";
    $("runPct").textContent = pct + " %";
    if (sub !== undefined) $("runSub").textContent = sub;
  };
  const ui = {
    overlay: $("overlay"),
    download: (got, total) => show(0.1 * (total ? got / total : 0), `загрузка модели: ${(got / 1e6).toFixed(1)}${total ? " из " + (total / 1e6).toFixed(1) : ""} МБ`),
    phase: (t) => show(t === "прогрев" ? 0.1 : 0.15, t === "прогрев" ? "подготовка модели…" : "замер…"),
    progress: (p) => {
      const f = p.total ? p.processed / p.total : Math.max(p.processed / (p.limitFrames || Infinity), p.elapsed * 1000 / (p.limitMs || Infinity));
      show(0.15 + 0.85 * f, p.fps ? `${p.fps.toFixed(1)} кадр/с` : "");
    },
  };
  try {
    if (source) await source.ready;
    for (i = 0; i < n; i++) {
      if (state.stop) break;
      const p = plan[i];
      $("runModel").textContent = `Модель ${i + 1} из ${n}`;
      $("coverText").textContent = `Модель ${i + 1} из ${n}`;
      show(0, "загрузка модели…");
      for (const b of p.backends) {
        if (state.stop) break;
        const pr = { ...params, order_index: p.order_index ?? i, repeat: p.repeat ?? 1 };
        let doc;
        for (let attempt = 1; attempt <= 3; attempt++) {
          if (kind === "frames") doc = await runFrames(ctx, p.model, b, frames, pr, ui);
          else if (kind === "images") doc = await runImages(ctx, p.model, b, images, pr, ui);
          else doc = await runRealtime(ctx, p.model, b, source.src, pr, kind, ui);
          doc.params.seed = params.seed; doc.params.attempt = attempt;
          if (doc.status !== "invalid" || state.stop) break;
          // вкладку скрывали — ждём возврата и перемеряем эту же модель
          $("coverText").textContent = "Вкладка была свёрнута — эта модель будет перемеряна";
          $("runSub").textContent = "не переключайтесь на другие окна до конца теста";
          await waitVisible();
          await sleep(1500);
          if (source && source.src.kind === "video") source.src.video.play().catch(() => {});
          $("coverText").textContent = `Модель ${i + 1} из ${n}`;
        }
        if (afterRun && doc.status === "ok" && !state.stop) await afterRun(doc);
        addResult(doc, true);
        batchDocs.push(doc);
        await send(doc);
        if (doc.status === "ok" || !p.fallback) break;
      }
      if (params.pause_s && i < n - 1 && !state.stop) await sleep(params.pause_s * 1000);
    }
    show(1);
    $("runModel").innerHTML = state.stop ? "Остановлено" : '<span class="done">Готово ✓</span>';
    $("coverText").textContent = state.stop ? "Остановлено" : "Готово ✓";
    $("runSub").textContent = state.stop ? "" : "Теперь отправьте результаты (шаг 4).";
  } catch (e) {
    $("runModel").textContent = "Ошибка";
    $("runSub").textContent = e.message;
  } finally {
    if (source) source.src.close();
    $("countdown").hidden = true;
    state.running = false;
    setButtons(false);
    try { if (state.wakeLock) await state.wakeLock.release(); } catch { /* нет */ }
    await sendBatch(batchDocs, test || kind, state.stop);
    if (kind === "speed" && test === "основной") renderCamModels();
    window.__mpbDone = true;
  }
}

function waitVisible() {
  if (!document.hidden) return Promise.resolve();
  return new Promise((r) => { const f = () => { if (!document.hidden) { document.removeEventListener("visibilitychange", f); r(); } }; document.addEventListener("visibilitychange", f); });
}

function openSource(spec) {
  const src = new VideoSource($("video"));
  return { src, ready: src.open(spec) };
}

// Основной тест: все модели на лучшем бэкенде, тестовое видео (скрыто), фиксированные параметры
function startMain() {
  const mv = mainVideo();
  if (!mv) return;
  const seed = Math.floor(Math.random() * 1e6);
  const plan = shuffle(browserModels().map((m) => ({ model: m, backends: preferredBackends(m, state.caps), fallback: true })), seed)
    .map((p, k) => ({ ...p, order_index: k }));
  // ?warm=5/3&meas=20/5 — только для проверки стенда (короткий прогон)
  const pair = (k, d) => (QS.get(k) || d).split("/").map(Number);
  const [wf, ws] = pair("warm", "50/15"), [mf, ms] = pair("meas", "200/40");
  runPlan({ plan, kind: "speed", test: "основной", cover: true, source: openSource({ kind: "video", url: mv.url }),
    params: { ...DEFAULT_PARAMS, warmup_frames: wf, warmup_max_s: ws, measure_frames: mf, measure_max_s: ms, seed, pause_s: 1 } });
}

// Тест с камерой: выбранные модели (по умолчанию 3 самые быстрые по основному тесту), выбранная длительность
function fastestModels() {
  const ok = state.results.filter((d) => d.status === "ok" && d.mode === "speed" && d.source && d.source.kind === "video" && d.timing && d.timing.e2e_fps);
  ok.sort((a, b) => b.timing.e2e_fps - a.timing.e2e_fps);
  const out = [];
  for (const d of ok) {
    if (!out.find((x) => x.id === d.model.id)) out.push({ id: d.model.id, backend: d.model.backend_actual || d.model.backend_requested });
    if (out.length === 3) break;
  }
  return out;
}

function renderCamModels() {
  if (!state.cfg) return;
  const box = $("camModels");
  const fast = fastestModels();
  const def = fast.length ? fast.map((x) => x.id) : CAMERA_MODELS;
  const keep = state.camTouched ? new Set([...box.querySelectorAll("input:checked")].map((i) => i.value)) : null;
  box.innerHTML = "";
  for (const m of browserModels()) {
    const l = document.createElement("label");
    const on = keep ? keep.has(m.id) : def.includes(m.id);
    l.innerHTML = `<input type="checkbox" value="${m.id}" ${on ? "checked" : ""}> ${m.id}`;
    l.querySelector("input").onchange = () => { state.camTouched = true; updateCamSub(); };
    box.appendChild(l);
  }
  updateCamSub();
}

function camDuration() { const b = $("camDur").querySelector("button.on"); return b ? Number(b.dataset.v) : 60; }
function updateCamSub() {
  const n = $("camModels").querySelectorAll("input:checked").length;
  $("camModelsN").textContent = String(n);
  const min = (n * (camDuration() + 15) + CAMERA_COUNTDOWN) / 60;   // + загрузка и прогрев модели
  $("camSub").textContent = `⏱ ≈ ${Math.max(1, Math.round(min * 2) / 2).toString().replace(".", ",")} мин · приседания · необязательно`;
}

function askReps(doc, k, n) {
  return new Promise((resolve) => {
    const dlg = $("repsDlg");
    $("repsText").textContent = `Модель ${k} из ${n} готова. Сколько приседаний вы сделали, пока она работала?`;
    $("repsInput").value = "";
    const done = (v) => { dlg.close(); resolve(v); };
    $("repsOk").onclick = () => { const v = parseInt($("repsInput").value, 10); done(Number.isFinite(v) && v >= 0 ? v : null); };
    $("repsSkip").onclick = () => done(null);
    dlg.showModal();
    setTimeout(() => $("repsInput").focus(), 50);
  });
}

async function startCamera() {
  const ids = [...$("camModels").querySelectorAll("input:checked")].map((i) => i.value);
  if (!ids.length) { $("camModelsBox").open = true; return; }
  const fast = fastestModels();
  const picked = [];
  for (const id of ids) {
    const m = browserModels().find((x) => x.id === id);
    if (!m) continue;
    const f = fast.find((x) => x.id === id);
    // бэкенд — как в основном тесте, иначе — лучший доступный с запасными
    picked.push(f ? { model: m, backends: [f.backend], fallback: false } : { model: m, backends: preferredBackends(m, state.caps), fallback: true });
  }
  const dur = camDuration(), count = $("camCount").checked, points = $("camPoints").checked;
  const source = openSource({ kind: "camera", facing: state.facing });
  // отсчёт, пока человек отходит от телефона
  $("run").hidden = false; $("cover").hidden = true; $("stage").classList.remove("covered"); $("countdown").hidden = false;
  $("bar").style.width = "0%"; $("runPct").textContent = "0 %"; $("runModel").textContent = "Тест с камерой"; $("runSub").textContent = "делайте приседания в привычном темпе, пока идёт тест";
  $("run").scrollIntoView({ behavior: "smooth", block: "start" });
  try { await source.ready; } catch (e) { $("countdown").hidden = true; $("runModel").textContent = "Нет доступа к камере"; $("runSub").textContent = e.message; return; }
  for (let s = CAMERA_COUNTDOWN; s > 0; s--) { $("cdNum").textContent = s; await sleep(1000); }
  $("countdown").hidden = true;
  let k = 0;
  await runPlan({ plan: picked, kind: "speed", test: "камера", cover: false, source,
    afterRun: async (doc) => {
      k++;
      doc.params.reps_counting = count;
      if (count) doc.params.reps_reported = await askReps(doc, k, picked.length);
    },
    params: { ...DEFAULT_PARAMS, warmup_frames: 30, warmup_max_s: 5, measure_frames: 1e6, measure_max_s: dur,
      store_frames: points, store_camera_points: points, interval_s: CAMERA_INTERVAL_S, seed: 0, pause_s: 0 } });
}

// ---------------------------------------------------------------- результаты
function addResult(doc, isNew) {
  if (isNew !== false || !state.results.find((d) => d.run_id === doc.run_id)) state.results.push(doc);
  const t = doc.timing || {}, c = doc.cold_start || {};
  const fps = t.e2e_fps ?? (t.latency_ms && t.latency_ms.mean ? 1000 / t.latency_ms.mean : null);
  const verdict = doc.status !== "ok" ? `<span class="bad" title="${escapeHtml(doc.error || "")}">ошибка</span>`
    : fps == null ? "" : fps >= FPS_TARGET ? '<span class="ok">✓</span>' : '<span class="warn">медленно</span>';
  const startS = c.download_ms != null ? (c.download_ms + c.init_ms + c.first_infer_ms) / 1000 : null;
  const tr = document.createElement("tr");
  tr.innerHTML = `<td>${doc.model.id}${doc.source && doc.source.kind === "camera" ? " 📷" : ""}</td><td>${doc.model.backend_actual || doc.model.backend_requested}</td>
    <td class="n">${fmt(fps, 1)}</td><td class="n">${fmt(t.latency_ms && t.latency_ms.p50, 0)}</td><td class="n">${fmt(startS, 1)}</td><td>${verdict}</td>`;
  $("results").querySelector("tbody").appendChild(tr);
}

const fmt = (v, d) => (v == null || !Number.isFinite(v) ? "—" : v.toFixed(d));
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let sent = 0, unsent = 0, sendError = "";
function keepLocal(doc) {
  try {
    const all = JSON.parse(localStorage.getItem("mpb.results") || "[]");
    all.push(doc);
    localStorage.setItem("mpb.results", JSON.stringify(all.slice(-60)));
  } catch { /* переполнено — остаётся «Скачать файл» */ }
}
function updateSendState() {
  const n = state.results.length;
  $("sendState").textContent = !n ? "" : (state.cfg.server || state.cfg.results_endpoint)
    ? `Результатов: ${n}, отправлено авторам автоматически: ${sent}` + (unsent ? `, не отправлено: ${unsent} — отправьте файл кнопкой выше (причина: ${sendError || "нет связи"})` : "")
    : `Результатов: ${n}. Отправьте их кнопкой выше.`;
}
async function send(doc) {
  try {
    const url = state.cfg.server ? abs("api/result") : state.cfg.results_endpoint;
    if (!url) { keepLocal(doc); return; }
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": state.cfg.server ? "application/json" : "text/plain" }, body: JSON.stringify(doc) });
    if (!r.ok) {
      let msg = ""; try { msg = (await r.json()).error || ""; } catch { /* нет тела */ }
      throw new Error(`HTTP ${r.status}${msg ? ": " + msg : ""}`);
    }
    sent++;
  } catch (e) { unsent++; sendError = String(e && e.message || e).slice(0, 160); keepLocal(doc); } finally { updateSendState(); }
}

// Итог теста — одним файлом авторам (Telegram), если задан приёмник results_endpoint (relay/worker.js)
async function sendBatch(docs, test, stopped) {
  const url = !state.cfg.server && state.cfg.results_endpoint;
  if (!url || !docs.length) return;
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ kind: "batch", test, stopped: !!stopped, docs }) });
    if (!r.ok) throw new Error("HTTP " + r.status);
  } catch { /* файл остаётся доступен кнопками «Скачать»/«Поделиться» */ }
}

function bundle() {
  const label = ($("devLabel").value || "phone").replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 30);
  const name = `pose-test_${label}_${new Date().toISOString().slice(0, 10)}.json`;
  return new File([JSON.stringify(state.results)], name, { type: "application/json" });
}
function download() {
  if (!state.results.length) { $("sendState").textContent = "Пока нечего сохранять — сначала запустите тест."; return; }
  const f = bundle(), a = document.createElement("a");
  a.href = URL.createObjectURL(f); a.download = f.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function share() {
  if (!state.results.length) { $("sendState").textContent = "Пока нечего отправлять — сначала запустите тест."; return; }
  const f = bundle();
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f], title: "Результаты теста" }); } catch { /* отмена */ }
  } else download();
}

// ---------------------------------------------------------------- режим исследователя (?expert=1)
function initExpert() {
  if (QS.get("expert") !== "1" && QS.get("auto") !== "1") return;
  $("expert").classList.add("on");
  $("pSeed").value = String(Math.floor(Math.random() * 1e6));
  const sel = $("source");
  for (const m of state.cfg.media.filter((m) => m.kind === "video")) sel.add(new Option(`видео: ${m.name}`, "video:" + m.url));
  sel.add(new Option("камера (фронтальная)", "camera:user"));
  sel.add(new Option("камера (основная)", "camera:environment"));
  sel.add(new Option("видео из галереи…", "local:"));
  for (const m of state.cfg.media.filter((m) => m.kind === "frames")) sel.add(new Option(`кадры: ${m.name} (${m.count})`, "frames:" + m.url + ":" + m.name));
  const bsel = $("backend");
  for (const [v, t] of [["auto", "лучший доступный"], ["all-cpu", "CPU для всех"], ["all-gpu", "GPU/WebGL для всех"], ["all-webgpu", "WebGPU"], ["gpu", "gpu"], ["cpu", "cpu"], ["webgl", "webgl"], ["wasm", "wasm"], ["webgpu", "webgpu"]]) bsel.add(new Option(t, v));
  const box = $("models");
  for (const m of state.cfg.models.filter((m) => m.role === "browser")) {
    const l = document.createElement("label");
    l.innerHTML = `<input type="checkbox" value="${m.id}" ${m.ready ? "checked" : "disabled"}> ${m.id}`;
    box.appendChild(l);
  }
  sel.addEventListener("change", () => {
    const local = sel.value.startsWith("local:");
    $("localFile").hidden = !local;
    if (local && !state.localUrl) { try { $("localFile").click(); } catch { /* нужно нажать на поле */ } }
  });
  $("localFile").addEventListener("change", () => {
    const f = $("localFile").files[0];
    if (!f) return;
    if (state.localUrl) URL.revokeObjectURL(state.localUrl);
    state.localUrl = URL.createObjectURL(f);
    state.localName = f.name.replace(/\.[^.]+$/, "");
  });
  $("btnExpert").onclick = startExpert;
}

function expertParams() {
  const pair = (s) => s.split("/").map((x) => parseFloat(x.trim()));
  const [wf, ws] = pair($("pWarm").value), [mf, ms] = pair($("pMeas").value);
  return {
    ...DEFAULT_PARAMS,
    warmup_frames: wf || 50, warmup_max_s: ws || 15, measure_frames: mf || 200, measure_max_s: ms || 40,
    det_interval: parseInt($("pDet").value, 10) || 1, long_minutes: parseFloat($("pLong").value) || 10,
    seed: parseInt($("pSeed").value, 10) || 1, repeats: parseInt($("pRep").value, 10) || 1,
    pause_s: parseFloat($("pPause").value) || 0, coco_limit: parseInt($("pCoco").value, 10) || 0,
  };
}

function expertPlan(mode, params) {
  const plan = [];
  const forced = $("backend").value || "auto";
  const alias = { "all-cpu": { "mediapipe-tasks-vision": "cpu", tfjs: "wasm", "onnxruntime-web": "wasm" },
    "all-gpu": { "mediapipe-tasks-vision": "gpu", tfjs: "webgl", "onnxruntime-web": "webgl" },
    "all-webgpu": { "mediapipe-tasks-vision": "gpu", tfjs: "webgpu", "onnxruntime-web": "webgpu" } };
  const models = mode === "quick" || mode === "full" ? browserModels()
    : [...$("models").querySelectorAll("input:checked")].map((i) => browserModels().find((m) => m.id === i.value)).filter(Boolean);
  for (const m of models) {
    if (mode === "full") { for (const b of BACKENDS[m.runtime]) plan.push({ model: m, backends: [b] }); continue; }
    const f = alias[forced] ? alias[forced][m.runtime] : forced;
    const bs = forced === "auto" || mode === "quick" ? preferredBackends(m, state.caps) : (BACKENDS[m.runtime].includes(f) ? [f] : null);
    if (bs) plan.push({ model: m, backends: bs, fallback: forced === "auto" || mode === "quick" });
  }
  let out = [];
  for (let r = 0; r < params.repeats; r++) out = out.concat(shuffle(plan, params.seed + r).map((p, k) => ({ ...p, repeat: r + 1, order_index: k })));
  return out;
}

function startExpert() {
  const mode = $("mode").value, params = expertParams();
  const plan = expertPlan(mode, params);
  const [kind, ...rest] = $("source").value.split(":");
  if (mode === "images") {
    let items = state.cfg.coco.items;
    if (params.coco_limit) items = items.slice(0, params.coco_limit);
    return runPlan({ plan, kind: "images", images: items, params, cover: false, test: "эксперт: images" });
  }
  if (mode === "frames" || kind === "frames") {
    const url = rest.slice(0, -1).join(":"), name = rest[rest.length - 1];
    return runPlan({ plan, kind: "frames", frames: { url, name }, params, cover: false, test: "эксперт: frames" });
  }
  let spec;
  if (kind === "local") spec = { kind: "video", url: state.localUrl, name: "local-" + state.localName };
  else if (kind === "camera") spec = { kind, facing: rest[0] };
  else spec = { kind, url: rest.join(":") };
  // тестовый ролик и в режиме исследователя закрыт заставкой; камеру и своё видео из галереи — показываем
  return runPlan({ plan, kind: mode === "long" ? "long" : "speed", source: openSource(spec), params, cover: kind === "video", test: `эксперт: ${mode}, ${kind}` });
}

// автозапуск: ?auto=1 — основной тест; ?auto=1&mode=…&source=…&models=…&backend=… — режим исследователя
function autostart() {
  if (QS.get("label")) $("devLabel").value = QS.get("label");
  if (!QS.get("mode") && !QS.get("source")) return startMain();
  if (QS.get("mode")) $("mode").value = QS.get("mode");
  if (QS.get("backend")) $("backend").value = QS.get("backend");
  if (QS.get("source")) $("source").value = QS.get("source");
  if (QS.get("models")) {
    const want = QS.get("models").split(",");
    for (const i of $("models").querySelectorAll("input")) i.checked = want.includes(i.value) && !i.disabled;
  }
  for (const [k, id] of [["warm", "pWarm"], ["meas", "pMeas"], ["det", "pDet"], ["long", "pLong"], ["coco", "pCoco"], ["seed", "pSeed"], ["pause", "pPause"]]) {
    if (QS.get(k)) $(id).value = QS.get(k);
  }
  startExpert();
}

window.__mpb = state;
init().catch((e) => { $("caps").textContent = "Ошибка инициализации: " + e.message; });
