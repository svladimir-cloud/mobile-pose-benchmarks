// Приёмник результатов стенда (Cloudflare Worker, без зависимостей).
//
// Страница на GitHub Pages не может хранить секреты, поэтому результаты отправляются сюда,
// а уже отсюда — в репозиторий (коммит в отдельную ветку) и в Telegram.
//
// POST / (Content-Type: text/plain, тело — JSON):
//   • один результат замера (объект с run_id и model) — коммит results/inbox/<имя>.json в ветку GITHUB_BRANCH;
//   • {"kind":"batch", "docs":[...], ...} — итог теста: файл со всеми результатами и сводка в Telegram.
// Имя участника (device.participant_name) в репозиторий не попадает — только в Telegram.
//
// Переменные окружения (Settings → Variables and Secrets):
//   GITHUB_TOKEN        секрет: fine-grained token, доступ только к репозиторию, Contents: Read and write
//   GITHUB_REPO         svladimir-cloud/mobile-pose-benchmarks
//   GITHUB_BRANCH       results-inbox (создаётся автоматически от ветки по умолчанию)
//   TELEGRAM_BOT_TOKEN  секрет: токен бота от @BotFather
//   TELEGRAM_CHAT_ID    ваш id в Telegram (число)
//   ALLOWED_ORIGINS     https://svladimir-cloud.github.io (через запятую; пусто — любые)
// Любую из двух доставок можно не настраивать — она будет пропущена.

const MAX_BODY = 8 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const okOrigin = !allowed.length || allowed.includes(origin);
    const cors = {
      "Access-Control-Allow-Origin": okOrigin && origin ? origin : allowed[0] || "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cross-Origin-Resource-Policy": "cross-origin",
      Vary: "Origin",
    };
    const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method === "GET") return reply(200, { ok: true, service: "mobile-pose-benchmarks relay" });
    if (request.method !== "POST") return reply(405, { ok: false, error: "method" });
    if (!okOrigin) return reply(403, { ok: false, error: "origin" });

    const len = Number(request.headers.get("Content-Length") || 0);
    if (len > MAX_BODY) return reply(413, { ok: false, error: "too large" });
    const text = await request.text();
    if (text.length > MAX_BODY) return reply(413, { ok: false, error: "too large" });
    let body;
    try { body = JSON.parse(text); } catch { return reply(400, { ok: false, error: "json" }); }

    try {
      if (body && body.kind === "batch") {
        const docs = Array.isArray(body.docs) ? body.docs.filter(isResult) : [];
        if (!docs.length) return reply(400, { ok: false, error: "empty batch" });
        const telegram = await sendBatchToTelegram(env, body, docs);
        return reply(200, { ok: true, telegram });
      }
      if (!isResult(body)) return reply(400, { ok: false, error: "not a result" });
      const github = await commitResult(env, body);
      return reply(200, { ok: true, github });
    } catch (e) {
      return reply(502, { ok: false, error: String(e && e.message || e).slice(0, 300) });
    }
  },
};

export function isResult(d) {
  return !!d && typeof d === "object" && typeof d.run_id === "string" && d.run_id.length < 100
    && d.model && typeof d.model.id === "string" && d.device && typeof d.device === "object";
}

export function slug(s) {
  const r = String(s || "unknown").replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return r || "unknown";
}

// То же имя файла, что даёт bench/server.py (save_result), + run_id для уникальности.
export function fileName(doc) {
  const dev = doc.device || {};
  const device = dev.user_label || dev.ua_model || dev.platform || "device";
  const m = doc.model || {};
  const stamp = String(doc.created_at || new Date().toISOString()).slice(0, 19).replace(/-/g, "").replace(/:/g, "").replace("T", "-");
  return [stamp, slug(device), slug(m.id || "model"), slug(m.backend_requested || ""), slug(doc.mode || ""), slug(doc.run_id)].join("_") + ".json";
}

export function stripPersonal(doc) {
  const d = JSON.parse(JSON.stringify(doc));
  if (d.device && d.device.participant_name) {
    delete d.device.participant_name;
    d.device.participant_named = true;
  }
  return d;
}

function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function gh(env, method, path, body) {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "mpb-relay",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch { /* пусто */ }
  return { status: r.status, data };
}

async function ensureBranch(env, branch) {
  const ref = await gh(env, "GET", `/git/ref/heads/${encodeURIComponent(branch)}`);
  if (ref.status === 200) return;
  const repo = await gh(env, "GET", "");
  if (repo.status !== 200) throw new Error(`github repo: ${repo.status}`);
  const base = await gh(env, "GET", `/git/ref/heads/${encodeURIComponent(repo.data.default_branch)}`);
  if (base.status !== 200) throw new Error(`github base ref: ${base.status}`);
  const made = await gh(env, "POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: base.data.object.sha });
  if (made.status !== 201 && made.status !== 422) throw new Error(`github create branch: ${made.status}`);
}

export async function commitResult(env, doc) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return "skipped";
  const branch = env.GITHUB_BRANCH || "results-inbox";
  const clean = stripPersonal(doc);
  const path = `results/inbox/${fileName(clean)}`;
  const body = {
    message: `Результат: ${slug((clean.device || {}).user_label || "device")} ${clean.model.id} ${clean.model.backend_actual || clean.model.backend_requested || ""} (${clean.status || ""})`,
    content: b64(JSON.stringify(clean)),
    branch,
  };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await gh(env, "PUT", `/contents/${path}`, body);
    if (r.status === 201 || r.status === 200) return "committed";
    if (r.status === 422 && r.data && /sha/.test(String(r.data.message))) return "exists"; // тот же run_id уже записан
    if (r.status === 404 && attempt === 1) { await ensureBranch(env, branch); continue; }
    if (r.status === 409 || r.status >= 500) { await new Promise((ok) => setTimeout(ok, 400 * attempt + Math.random() * 400)); continue; }
    throw new Error(`github put: ${r.status} ${r.data && r.data.message || ""}`);
  }
  throw new Error("github put: retries exhausted");
}

export function summarize(body, docs) {
  const d0 = docs[0] || {};
  const dev = d0.device || {};
  const fmt = (v) => (typeof v === "number" && isFinite(v) ? v.toFixed(1) : "—");
  const lines = [
    `📱 ${dev.user_label || "без названия"}${dev.participant_name ? " — " + dev.participant_name : ""}`,
    `${dev.platform || ""} ${dev.platform_version || ""}, ${dev.browser || ""} ${dev.browser_version || ""}`.trim(),
    `Тест: ${body.test || "—"}${body.stopped ? " (остановлен)" : ""}, результатов: ${docs.length}`,
    "",
  ];
  for (const d of docs) {
    const t = d.timing || {};
    const src = d.source && d.source.kind === "camera" ? " 📷" : "";
    const be = (d.model && (d.model.backend_actual || d.model.backend_requested)) || "";
    lines.push(d.status === "ok"
      ? `${d.model.id}${src} ${be}: ${fmt(t.e2e_fps)} кадр/с`
      : `${d.model.id}${src} ${be}: ${d.status}${d.error ? " — " + String(d.error).slice(0, 60) : ""}`);
  }
  return lines.join("\n");
}

export async function sendBatchToTelegram(env, body, docs) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return "skipped";
  const text = summarize(body, docs);
  const dev = (docs[0] && docs[0].device) || {};
  const name = `pose-test_${slug(dev.user_label || "phone")}_${String(docs[0].created_at || new Date().toISOString()).slice(0, 10)}.json`;
  const form = new FormData();
  form.append("chat_id", String(env.TELEGRAM_CHAT_ID));
  form.append("caption", text.length <= 1000 ? text : text.slice(0, 990) + "\n…");
  form.append("document", new Blob([JSON.stringify(docs)], { type: "application/json" }), name);
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  if (!r.ok) throw new Error(`telegram: ${r.status}`);
  if (text.length > 1000) {
    // длинная сводка (полная матрица) — отдельным сообщением, частями по 4000 знаков
    for (let i = 0; i < text.length; i += 4000) {
      await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: text.slice(i, i + 4000) }),
      });
    }
  }
  return "sent";
}
