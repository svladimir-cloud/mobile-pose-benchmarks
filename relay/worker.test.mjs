// node relay/worker.test.mjs — проверка приёмника с подменой GitHub и Telegram
import assert from "node:assert/strict";
import worker, { fileName, stripPersonal, summarize } from "./worker.js";

const calls = [];
let branchExists = false;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  calls.push({ url, method: init.method || "GET", body: init.body });
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  if (url.includes("api.github.com")) {
    if (url.endsWith("/git/ref/heads/results-inbox")) return json(branchExists ? 200 : 404, {});
    if (url.endsWith("/git/ref/heads/main")) return json(200, { object: { sha: "abc" } });
    if (url.endsWith("/git/refs")) { branchExists = true; return json(201, {}); }
    if (url.includes("/contents/")) return branchExists ? json(201, {}) : json(404, { message: "Branch not found" });
    return json(200, { default_branch: "main" });
  }
  if (url.includes("api.telegram.org")) return json(200, { ok: true });
  throw new Error("unexpected " + url);
};

const env = { GITHUB_TOKEN: "t", GITHUB_REPO: "o/r", GITHUB_BRANCH: "results-inbox", TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "1",
  ALLOWED_ORIGINS: "https://svladimir-cloud.github.io" };
const ORIGIN = "https://svladimir-cloud.github.io";
const doc = { schema: "mpb-result/2", run_id: "20261202-1-x", created_at: "2026-12-02T10:11:12Z", mode: "speed", status: "ok",
  model: { id: "blazepose-lite", backend_requested: "gpu", backend_actual: "gpu" },
  device: { user_label: "iPhone 16", participant_name: "Иван" }, timing: { e2e_fps: 27.9 }, source: { kind: "video" } };
const post = (body, origin = ORIGIN) => worker.fetch(new Request("https://relay.example/", { method: "POST", headers: { Origin: origin, "Content-Type": "text/plain" }, body: JSON.stringify(body) }), env);

// одиночный результат → коммит без имени, ветка создаётся
let r = await post(doc);
assert.equal(r.status, 200);
assert.deepEqual(await r.json(), { ok: true, github: "committed" });
assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
const put = calls.filter((c) => c.method === "PUT").pop();
assert.match(put.url, /contents\/results\/inbox\/20261202-101112_iPhone-16_blazepose-lite_gpu_speed_20261202-1-x\.json$/);
const content = JSON.parse(Buffer.from(JSON.parse(put.body).content, "base64").toString("utf8"));
assert.equal(content.device.participant_name, undefined);
assert.equal(content.device.participant_named, true);
assert.ok(calls.some((c) => c.url.endsWith("/git/refs")), "ветка создана");

// итог теста → Telegram с файлом, имя в сводке есть
calls.length = 0;
r = await post({ kind: "batch", test: "основной", docs: [doc, { ...doc, run_id: "y", status: "failed", error: "тайм-аут", model: { id: "rtmo-s", backend_requested: "webgpu" } }] });
assert.equal(r.status, 200);
assert.deepEqual(await r.json(), { ok: true, telegram: "sent" });
const tg = calls.find((c) => c.url.includes("sendDocument"));
assert.ok(tg && tg.body instanceof FormData);
assert.match(tg.body.get("caption"), /iPhone 16 — Иван/);
assert.match(tg.body.get("caption"), /blazepose-lite gpu: 27\.9 кадр\/с/);
assert.match(tg.body.get("caption"), /rtmo-s webgpu: failed — тайм-аут/);

// чужой источник, мусор, не-результат
assert.equal((await post(doc, "https://evil.example")).status, 403);
assert.equal((await worker.fetch(new Request("https://relay.example/", { method: "POST", headers: { Origin: ORIGIN }, body: "{" }), env)).status, 400);
assert.equal((await post({ hello: 1 })).status, 400);
assert.equal((await worker.fetch(new Request("https://relay.example/", { method: "OPTIONS", headers: { Origin: ORIGIN } }), env)).status, 204);

// без токенов — пропуск, а не ошибка
r = await worker.fetch(new Request("https://relay.example/", { method: "POST", body: JSON.stringify(doc) }), {});
assert.deepEqual(await r.json(), { ok: true, github: "skipped" });

// длинная сводка полной матрицы
const many = Array.from({ length: 42 }, (_, i) => ({ ...doc, run_id: "r" + i }));
assert.ok(summarize({ test: "эксперт" }, many).split("\n").length > 42);
assert.equal(stripPersonal(doc).device.participant_name, undefined);
assert.ok(fileName(doc).endsWith(".json"));
console.log("relay: все проверки пройдены");
