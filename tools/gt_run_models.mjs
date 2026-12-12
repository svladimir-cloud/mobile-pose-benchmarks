// Прогон моделей на размеченных кадрах (annotate.html) в headless Chromium: каждая модель в режиме «изображение»
// (каждый кадр отдельно, детектор на каждом кадре). Точность от устройства не зависит, если бэкенд считает верно,
// поэтому облако допустимо; скорость отсюда не берётся.
//
//   python3 bench/server.py --http --port 8080 &        # кадры: datasets/media/recordings/gt/<кадр>.jpg|json
//   node tools/gt_run_models.mjs [--base http://localhost:8080/] [--out gt_preds.json] [--models id:backend,…]
//
// Результат — JSON { models: [{id, backend, preds: {<кадр>: [[x, y, score]×17] | null}, infer_ms}] }.
// В нём координаты исполнителя — в репозиторий не класть.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://localhost:8080/");
const OUT = arg("--out", "gt_preds.json");
const MODELS = arg("--models", [
  "blazepose-lite:cpu", "blazepose-full:cpu", "blazepose-heavy:cpu", "movenet-lightning:wasm", "movenet-thunder:wasm",
  "rtmpose-t:wasm", "rtmpose-s:wasm", "rtmo-s:wasm", "yolo11n-pose-320:wasm", "yolov8n-pose-320:wasm", "yolo11n-pose:wasm",
].join(",")).split(",").map((s) => s.split(":"));

const b = await chromium.launch();
const p = await b.newPage();
p.on("pageerror", (e) => console.error("ошибка страницы:", String(e)));
await p.goto(BASE + "annotate.html?noinit=1");
await p.waitForFunction(() => typeof window.__gtRunModel === "function");
const out = { created_at: new Date().toISOString(), base: BASE, models: [] };
for (const [id, backend] of MODELS) {
  const t0 = Date.now();
  // та же функция, что у кнопки «Оценить модели» на странице разметки
  const r = await p.evaluate(({ id, backend }) => window.__gtRunModel(id, backend), { id, backend });
  console.log(`${id} ${backend}: ${r.error ? "ОШИБКА " + r.error : Object.keys(r.preds).length + " кадров"} (${((Date.now() - t0) / 1000).toFixed(0)} с)`);
  out.models.push(r);
}
await b.close();
writeFileSync(OUT, JSON.stringify(out));
console.log("->", OUT);
