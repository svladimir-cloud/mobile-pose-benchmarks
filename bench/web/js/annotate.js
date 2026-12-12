// Разметка точек скелета на кадрах собственных записей упражнения (мини-набор для оценки точности на крупном человеке).
// Кадры берутся из записей сеансов rec.html на этом сервере: с каждого телефона — отрезок из EX_REPS повторений
// подряд с шагом STEP_S. Точки заранее ставит модель PREFILL (сильнее проверяемых), человек их поправляет.
// Всё хранится на сервере в datasets/media/recordings/gt/ (на сервере стенда — deploy/data/recordings/gt; не в git):
//   index.json — список кадров; <кадр>.jpg — кадр; <кадр>.json — точки COCO-17 [x, y, v] (v: 2 видна, 1 закрыта, 0 нет).
// Параметры адреса: reps=2 (повторений в отрезке), step=0.25 (шаг, с), rep0=3 (с какого повторения), prefill=rtmo-s.
import { setupAdapter } from "./runner.js";
import { COCO17, SKELETON, abs, round, sleep } from "./util.js";

const $ = (id) => document.getElementById(id);
const QS = new URLSearchParams(location.search);
const EX_REPS = Math.max(1, Math.min(5, parseInt(QS.get("reps") || "2", 10) || 2));
const STEP_S = Math.max(0.05, parseFloat(QS.get("step") || "0.25") || 0.25);
const REP0 = Math.max(1, parseInt(QS.get("rep0") || "3", 10) || 3);
const PREFILL = (QS.get("prefill") || "rtmo-s,rtmpose-s,rtmpose-t").split(",");
const RU = ["нос", "левый глаз", "правый глаз", "левое ухо", "правое ухо", "левое плечо", "правое плечо", "левый локоть",
  "правый локоть", "левое запястье", "правое запястье", "левое бедро (таз)", "правое бедро (таз)", "левое колено",
  "правое колено", "левая лодыжка", "правая лодыжка"];
const SIDE = COCO17.map((n) => (n.startsWith("left") ? "L" : n.startsWith("right") ? "R" : "C"));
const COLOR = { L: "#3b82f6", R: "#f97316", C: "#22c55e" };
const VNAME = { 2: "видна", 1: "закрыта", 0: "нет" };

const S = { cfg: null, index: null, cur: -1, img: null, ann: null, sel: 0, drag: false, scale: 1, t0: 0, prevAnn: null };

async function getJson(url) {
  const r = await fetch(abs(url), { cache: "no-store" });
  if (!r.ok) return null;
  try { return await r.json(); } catch { return null; }
}
async function put(name, body, type) {
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch(abs(`api/gt/save?name=${encodeURIComponent(name)}`), { method: "POST", headers: { "Content-Type": type }, body });
      if (r.ok) return true;
    } catch { /* повтор */ }
    await sleep(1000 * i);
  }
  throw new Error("не сохранилось на сервере: " + name);
}
const putJson = (name, obj) => put(name, JSON.stringify(obj, null, 1), "application/json");

// ---------------------------------------------------------------- список кадров
// с каждого телефона (сеанса) — первая запись с упражнением; отрезок с повторения REP0, EX_REPS повторений, шаг STEP_S
async function planFrames() {
  const all = ((await getJson("api/rec/sessions")) || {}).sessions || [];
  const byLabel = new Map();
  for (const x of all.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))) {
    const st = await getJson(`media/recordings/${encodeURIComponent(x.session_id)}/state.json`);
    if (!st || st.short) continue;
    const label = (st.device && st.device.label) || x.label || x.session_id;
    if (/headless/i.test(label) || byLabel.has(label)) continue;
    const ex = st.exercise || { still: 3, reps: 10, period: 3 };
    for (const d of Object.values(st.done || {})) {
      const r = (d.recordings || []).find((y) => y.info && y.file);
      if (!r) continue;
      const head = await fetch(abs(`media/recordings/${encodeURIComponent(x.session_id)}/video/${encodeURIComponent(r.file)}`), { method: "HEAD" }).catch(() => null);
      if (!head || !head.ok) continue;
      byLabel.set(label, { sid: x.session_id, label, file: r.file, offset: r.info.offset_s || 0, ex });
      break;
    }
  }
  const frames = [];
  for (const v of byLabel.values()) {
    const t0 = v.offset + v.ex.still + (REP0 - 1) * v.ex.period;
    const n = Math.round((EX_REPS * v.ex.period) / STEP_S);
    for (let j = 0; j < n; j++) {
      const t = round(t0 + j * STEP_S, 3);
      frames.push({ id: `${v.file.replace(/\.[^.]+$/, "")}_t${Math.round(t * 1000)}`, sid: v.sid, label: v.label, file: v.file, t });
    }
  }
  return { version: 1, created_at: new Date().toISOString(), params: { reps: EX_REPS, step_s: STEP_S, rep0: REP0 }, frames };
}

// ---------------------------------------------------------------- кадр из видео + предварительная разметка
let prefillAdapter = null, prefillModel = null;
async function prefill(canvas) {
  if (!prefillAdapter) {
    const models = S.cfg.models || [];
    for (const id of PREFILL) {
      const m = models.find((x) => x.id === id && x.ready);
      if (!m) continue;
      try {
        prefillAdapter = await setupAdapter({ models, versions: {} }, { model: {} }, m, "wasm", { mode: "image", detInterval: 1 }, canvas, null);
        prefillModel = m.id;
        break;
      } catch (e) { console.warn("предразметка", id, e); }
    }
    if (!prefillAdapter) throw new Error("нет модели для предварительной разметки");
  }
  prefillAdapter.reset();
  const r = await prefillAdapter.estimate(canvas, performance.now());
  return r.kps;
}

async function grabFrame(video, t) {
  video.pause();
  const shown = new Promise((res) => { const g = setTimeout(() => res(null), 800); video.requestVideoFrameCallback((ts, md) => { clearTimeout(g); res(md.mediaTime); }); });
  video.currentTime = t;
  await new Promise((res) => { const g = setTimeout(res, 5000); video.addEventListener("seeked", () => { clearTimeout(g); res(); }, { once: true }); });
  const mt = await shown;
  const c = document.createElement("canvas");
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext("2d").drawImage(video, 0, 0);
  return { canvas: c, mediaTime: mt };
}

async function prepareAll() {
  $("btnPrepare").disabled = true;
  const fr = S.index.frames;
  const video = document.createElement("video");
  video.muted = true; video.playsInline = true;
  let curFile = null, url = null, made = 0;
  const have = await existing();
  for (let i = 0; i < fr.length; i++) {
    const f = fr[i];
    setProgress(i / fr.length, `Готовлю кадры: ${i + 1} из ${fr.length} (${f.label})`);
    if (have.has(f.id)) continue;
    if (curFile !== f.file) {
      if (url) URL.revokeObjectURL(url);
      const blob = await (await fetch(abs(`media/recordings/${encodeURIComponent(f.sid)}/video/${encodeURIComponent(f.file)}`))).blob();
      url = URL.createObjectURL(blob);
      video.src = url;
      await new Promise((res) => { video.addEventListener("loadeddata", res, { once: true }); setTimeout(res, 10000); });
      curFile = f.file;
    }
    const { canvas, mediaTime } = await grabFrame(video, f.t);
    const kps = await prefill(canvas);
    const jpg = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.92));
    await put(`${f.id}.jpg`, jpg, "image/jpeg");
    const pts = (kps || COCO17.map(() => [canvas.width / 2, canvas.height / 2, 0])).map((p) => [round(p[0], 1), round(p[1], 1), p[2] >= 0.3 ? 2 : 1]);
    await putJson(`${f.id}.json`, { id: f.id, sid: f.sid, label: f.label, file: f.file, t_file: f.t, media_time: mediaTime,
      width: canvas.width, height: canvas.height, keypoints: COCO17, prefill: { model: prefillModel, kps: kps ? kps.map((p) => p.map((v) => round(v, 3))) : null },
      kps: pts, status: "prefill", updated_at: new Date().toISOString(), seconds_spent: 0 });
    made++;
  }
  if (url) URL.revokeObjectURL(url);
  if (prefillAdapter) { prefillAdapter.dispose(); prefillAdapter = null; }
  setProgress(1, `Кадры готовы (новых: ${made})`);
  await start();
}

// какие кадры уже есть (по json)
async function existing() {
  const out = new Map();
  await Promise.all(S.index.frames.map(async (f) => { const a = await getJson(`media/recordings/gt/${f.id}.json`); if (a) out.set(f.id, a.status); }));
  return out;
}

// ---------------------------------------------------------------- редактор
const cv = $("canvas"), ctx = cv.getContext("2d"), loupe = $("loupe"), lctx = loupe.getContext("2d");

function draw() {
  if (!S.img) return;
  ctx.drawImage(S.img, 0, 0);
  const k = S.ann.kps, r = Math.max(4, cv.width / 140);
  ctx.lineWidth = Math.max(2, cv.width / 300);
  for (const [a, b] of SKELETON) {
    if (!k[a][2] || !k[b][2]) continue;
    ctx.strokeStyle = "#ffffffaa";
    ctx.beginPath(); ctx.moveTo(k[a][0], k[a][1]); ctx.lineTo(k[b][0], k[b][1]); ctx.stroke();
  }
  k.forEach((p, i) => {
    if (!p[2]) return;
    ctx.beginPath(); ctx.arc(p[0], p[1], i === S.sel ? r * 1.7 : r, 0, 6.283);
    ctx.fillStyle = COLOR[SIDE[i]]; ctx.globalAlpha = p[2] === 1 ? 0.45 : 1; ctx.fill(); ctx.globalAlpha = 1;
    ctx.strokeStyle = i === S.sel ? "#fff" : "#000"; ctx.lineWidth = i === S.sel ? 3 : 1.5; ctx.stroke();
    if (i === S.sel) { ctx.font = `${Math.round(r * 3.5)}px system-ui`; ctx.fillStyle = "#fff"; ctx.fillText(RU[i], p[0] + r * 2.2, p[1] - r * 2.2); }
  });
}

function renderTable() {
  const k = S.ann.kps;
  $("points").innerHTML = k.map((p, i) => `<tr data-i="${i}" class="${i === S.sel ? "sel" : ""}"><td><span class="dot" style="background:${COLOR[SIDE[i]]}"></span>${RU[i]}</td>
    <td class="v">${[2, 1, 0].map((v) => `<span data-v="${v}" class="${p[2] === v ? "on" : ""}">${VNAME[v]}</span>`).join("")}</td></tr>`).join("");
  for (const tr of $("points").querySelectorAll("tr")) {
    tr.onclick = (e) => {
      const i = +tr.dataset.i;
      const v = e.target.dataset && e.target.dataset.v;
      S.sel = i;
      if (v !== undefined) setVis(i, +v);
      renderTable(); draw();
    };
  }
}

function setVis(i, v) {
  const p = S.ann.kps[i];
  if (v && !p[2] && (p[0] <= 0 || p[1] <= 0)) { p[0] = cv.width / 2; p[1] = cv.height / 2; }
  p[2] = v;
}

function toImg(e) {
  const b = cv.getBoundingClientRect();
  return [(e.clientX - b.left) * (cv.width / b.width), (e.clientY - b.top) * (cv.height / b.height)];
}
function showLoupe(x, y) {
  const z = 3, s = loupe.width / z;
  lctx.drawImage(cv, x - s / 2, y - s / 2, s, s, 0, 0, loupe.width, loupe.height);
  lctx.strokeStyle = "#fff"; lctx.lineWidth = 1;
  lctx.beginPath(); lctx.moveTo(90, 70); lctx.lineTo(90, 110); lctx.moveTo(70, 90); lctx.lineTo(110, 90); lctx.stroke();
  loupe.style.display = "block";
}
cv.addEventListener("pointerdown", (e) => {
  if (!S.ann) return;
  const [x, y] = toImg(e);
  const tol = 25 * (cv.width / cv.getBoundingClientRect().width);
  let best = -1, bd = Infinity;
  S.ann.kps.forEach((p, i) => { if (!p[2]) return; const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = i; } });
  if (best >= 0 && bd <= tol) { S.sel = best; S.drag = true; cv.setPointerCapture(e.pointerId); }
  else if (S.sel >= 0 && !S.ann.kps[S.sel][2]) {   // точка выбрана, но не поставлена — поставить щелчком
    S.ann.kps[S.sel] = [x, y, 2]; S.drag = true; cv.setPointerCapture(e.pointerId);
  }
  renderTable(); draw();
});
cv.addEventListener("pointermove", (e) => {
  if (!S.drag) return;
  const [x, y] = toImg(e);
  const p = S.ann.kps[S.sel];
  p[0] = round(Math.max(0, Math.min(cv.width, x)), 1); p[1] = round(Math.max(0, Math.min(cv.height, y)), 1);
  draw(); showLoupe(p[0], p[1]);
});
cv.addEventListener("pointerup", () => { S.drag = false; loupe.style.display = "none"; draw(); });

document.addEventListener("keydown", (e) => {
  if (!S.ann || e.target.tagName === "INPUT") return;
  const key = e.key.toLowerCase();
  if (key === "v" || key === "м") setVis(S.sel, 2);
  else if (key === "o" || key === "щ") setVis(S.sel, 1);
  else if (key === "x" || key === "ч") setVis(S.sel, 0);
  else if (e.key === "Tab") { e.preventDefault(); S.sel = (S.sel + (e.shiftKey ? 16 : 1)) % 17; }
  else if (e.key === "Enter") { e.preventDefault(); done(); return; }
  else if (e.key === "ArrowRight") { go(+1); return; }
  else if (e.key === "ArrowLeft") { go(-1); return; }
  else return;
  renderTable(); draw();
});

async function open(i) {
  const f = S.index.frames[i];
  const ann = await getJson(`media/recordings/gt/${f.id}.json`);
  if (!ann) { setProgress(null, "Кадр ещё не подготовлен — нажмите «Подготовить кадры»"); $("btnPrepare").hidden = false; return; }
  const img = new Image();
  img.src = abs(`media/recordings/gt/${f.id}.jpg?v=${encodeURIComponent(ann.updated_at || "")}`);
  await img.decode();
  if (S.ann && S.ann.status === "done") S.prevAnn = S.ann;
  S.cur = i; S.img = img; S.ann = ann; S.sel = 0; S.t0 = performance.now();
  cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  $("frameInfo").textContent = `Кадр ${i + 1} из ${S.index.frames.length} · ${f.label} · ${f.t.toFixed(2)} с записи · ${ann.status === "done" ? "размечен ✓" : ann.status === "skipped" ? "пропущен (сложный)" : "предразметка " + (ann.prefill && ann.prefill.model || "")}`;
  $("pointsCard").hidden = false; $("nav").hidden = false;
  renderTable(); draw(); await updateProgress();
}

async function save(status) {
  const a = S.ann;
  a.status = status; a.updated_at = new Date().toISOString();
  a.seconds_spent = round((a.seconds_spent || 0) + (performance.now() - S.t0) / 1000, 1);
  S.t0 = performance.now();
  await putJson(`${a.id}.json`, a);
}
async function done() {
  try { await save("done"); } catch (e) { setProgress(null, String(e.message || e)); return; }
  S.status.set(S.ann.id, "done");
  await go(+1);
}
async function skip() {
  try { await save("skipped"); } catch (e) { setProgress(null, String(e.message || e)); return; }
  S.status.set(S.ann.id, "skipped");
  await go(+1);
}
const isTodo = (id) => !["done", "skipped"].includes(S.status.get(id));
// «Дальше» с галочкой — следующий неразмеченный по кругу (после последнего — с начала списка);
// когда неразмеченных нет — пропущенные; «Назад» — просто предыдущий кадр
async function go(d) {
  const fr = S.index.frames, n = fr.length, only = $("onlyTodo").checked;
  if (d < 0 || !only) {
    const j = S.cur + d;
    if (j >= 0 && j < n) return open(j);
    return;
  }
  for (const want of [isTodo, (id) => S.status.get(id) === "skipped"]) {
    for (let s = 1; s <= n; s++) {
      const j = (S.cur + s) % n;
      if (j !== S.cur && want(fr[j].id)) return open(j);
    }
  }
  await updateProgress();
  setProgress(1, `Все кадры (${n}) размечены ✓ Нажмите «Скачать разметку» или пришлите архив с сервера.`);
}
async function updateProgress() {
  const fr = S.index.frames, n = fr.length;
  const nd = fr.filter((f) => S.status.get(f.id) === "done").length, ns = fr.filter((f) => S.status.get(f.id) === "skipped").length;
  setProgress(nd / n, `Размечено ${nd} из ${n}` + (ns ? `, пропущено ${ns}` : "") + `, осталось ${n - nd - ns}`);
  renderStrip();
}
function renderStrip() {
  const fr = S.index.frames;
  let html = "", last = null;
  fr.forEach((f, i) => {
    if (f.label !== last) { html += `<b>${f.label}</b>`; last = f.label; }
    const st = S.status.get(f.id);
    html += `<i data-i="${i}" class="${st === "done" ? "done" : st === "skipped" ? "skipped" : ""}${i === S.cur ? " cur" : ""}" title="${i + 1}: ${f.t.toFixed(2)} с"></i>`;
  });
  $("strip").innerHTML = html;
  for (const el of $("strip").querySelectorAll("i")) el.onclick = () => open(+el.dataset.i);
}
// вся разметка одним JSON-файлом (кадры остаются на сервере; для оценки их присылать архивом с сервера)
async function download() {
  const docs = (await Promise.all(S.index.frames.map((f) => getJson(`media/recordings/gt/${f.id}.json`)))).filter(Boolean);
  const blob = new Blob([JSON.stringify({ index: S.index, annotations: docs, exported_at: new Date().toISOString() }, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `mpb-gt-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function setProgress(frac, text) {
  if (frac != null) $("bar").style.width = Math.round(100 * frac) + "%";
  if (text) $("status").textContent = text;
}

$("btnPrepare").onclick = () => prepareAll().catch((e) => { setProgress(null, "Ошибка: " + (e.message || e)); $("btnPrepare").disabled = false; });
$("btnDone").onclick = done;
$("btnSkip").onclick = skip;
$("btnDownload").onclick = () => download().catch((e) => setProgress(null, "Ошибка: " + (e.message || e)));
$("btnNext").onclick = () => go(+1);
$("btnPrev").onclick = () => go(-1);
$("btnReset").onclick = () => {
  const p = S.ann.prefill && S.ann.prefill.kps;
  if (!p) return;
  S.ann.kps = p.map((q) => [round(q[0], 1), round(q[1], 1), q[2] >= 0.3 ? 2 : 1]);
  renderTable(); draw();
};
$("btnCopyPrev").onclick = () => {
  if (!S.prevAnn || S.prevAnn.width !== S.ann.width) return;
  S.ann.kps = S.prevAnn.kps.map((p) => [...p]);
  renderTable(); draw();
};

async function start() {
  const have = await existing();
  S.status = have;
  const missing = S.index.frames.filter((f) => !have.has(f.id)).length;
  $("btnPrepare").hidden = missing === 0;
  if (missing) setProgress(0, `Кадров в списке: ${S.index.frames.length}, не подготовлено: ${missing}. Подготовка займёт несколько минут (видео скачиваются с сервера, точки ставит модель).`);
  else {
    const first = S.index.frames.findIndex((f) => isTodo(f.id));
    await open(first >= 0 ? first : 0);
  }
}

async function init() {
  S.cfg = await getJson("api/config");
  if (!S.cfg) { setProgress(null, "Нужен сервер стенда (bench/server.py)"); return; }
  S.index = await getJson("media/recordings/gt/index.json");
  if (!S.index) {
    setProgress(null, "Выбираю кадры из записей…");
    S.index = await planFrames();
    if (!S.index.frames.length) { setProgress(null, "Нет записей с упражнением на сервере"); return; }
    await putJson("index.json", S.index);
  }
  const labels = [...new Set(S.index.frames.map((f) => f.label))];
  setProgress(null, `${S.index.frames.length} кадров: ${labels.join(", ")}`);
  await start();
}
// ---------------------------------------------------------------- оценка моделей
// Все модели протокола и несколько для сравнения — в режиме «изображение» на кадрах этого набора, в этом браузере
// (точность от устройства не зависит, если бэкенд считает верно; берутся процессорные бэкенды). Результат —
// gt/preds.json на сервере; таблицу считает tools/eval_gt.py на сервере.
const EVAL_MODELS = ["blazepose-lite:cpu", "blazepose-full:cpu", "blazepose-heavy:cpu", "movenet-lightning:wasm", "movenet-thunder:wasm",
  "rtmpose-t:wasm", "rtmpose-s:wasm", "rtmo-s:wasm", "yolo11n-pose-320:wasm", "yolov8n-pose-320:wasm", "yolo11n-pose:wasm"];
async function runModel(id, backend, onFrame) {
  const cfg = S.cfg || await getJson("api/config");
  const index = S.index || await getJson("media/recordings/gt/index.json");
  const m = (cfg.models || []).find((x) => x.id === id && x.ready);
  if (!m) return { id, backend, error: "модель недоступна" };
  const load = (src) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = abs(src); });
  const frames = index.frames;
  let adapter;
  try {
    const first = await load(`media/recordings/gt/${frames[0].id}.jpg`);
    adapter = await setupAdapter({ models: cfg.models, versions: {} }, { model: {} }, m, backend, { mode: "image", detInterval: 1 }, first, null);
  } catch (e) { return { id, backend, error: String(e && e.message || e) }; }
  const preds = {}, ms = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    let im;
    try { im = await load(`media/recordings/gt/${f.id}.jpg`); } catch { continue; }
    adapter.reset();
    const t = performance.now();
    const r = await adapter.estimate(im, performance.now());
    ms.push(performance.now() - t);
    preds[f.id] = r.kps ? r.kps.map((q) => [round(q[0], 1), round(q[1], 1), round(q[2], 3)]) : null;
    if (onFrame) onFrame(i + 1, frames.length);
  }
  adapter.dispose();
  ms.sort((a, c) => a - c);
  return { id, backend, preds, infer_ms_p50: round(ms[Math.floor(ms.length / 2)], 1) };
}
window.__gtRunModel = runModel;   // для tools/gt_run_models.mjs
async function evalAll() {
  $("btnEval").disabled = true;
  const out = { created_at: new Date().toISOString(), env: navigator.userAgent, models: [] };
  for (let k = 0; k < EVAL_MODELS.length; k++) {
    const [id, backend] = EVAL_MODELS[k].split(":");
    const r = await runModel(id, backend, (i, n) => setProgress((k + i / n) / EVAL_MODELS.length, `Оценка: ${id} (${k + 1} из ${EVAL_MODELS.length}), кадр ${i} из ${n}`));
    out.models.push(r);
  }
  await putJson("preds.json", out);
  setProgress(1, "Готово: точки моделей сохранены на сервере (gt/preds.json). Теперь посчитайте таблицу командой на сервере.");
  $("btnEval").disabled = false;
}
$("btnEval").onclick = () => evalAll().catch((e) => { setProgress(null, "Ошибка оценки: " + (e.message || e)); $("btnEval").disabled = false; });

// noinit=1 — страница только как среда для tools/gt_run_models.mjs (ничего не выбирает и не сохраняет)
if (!QS.get("noinit")) init().catch((e) => setProgress(null, "Ошибка: " + (e.message || e)));
