// Частота кадров в готовой записи MediaRecorder — по временным меткам кадров в контейнере, без декодирования.
// MP4 (обычный и фрагментированный: moof/traf/tfdt/trun) и WebM/Matroska (Cluster/SimpleBlock/BlockGroup).
// Берутся метки декодирования кадров видеодорожки (у записей MediaRecorder B-кадров нет — порядок совпадает
// с порядком показа). Результат: кадров в окне, кадров в секунду, паузы между кадрами.

// ---------------------------------------------------------------- MP4
const BOX_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf", "edts"]);

function* boxes(dv, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(dv.getUint8(p + 4), dv.getUint8(p + 5), dv.getUint8(p + 6), dv.getUint8(p + 7));
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr) return;
    yield { type, start: p, body: p + hdr, end: Math.min(end, p + size) };
    p += size;
  }
}

function mp4Times(buf) {
  const dv = new DataView(buf);
  const tracks = new Map();   // id -> { vide, timescale, defDur, times[] }
  let cur = null;
  const tr = (id) => { if (!tracks.has(id)) tracks.set(id, { vide: false, timescale: 0, defDur: 0, times: [], t: 0 }); return tracks.get(id); };
  const walk = (start, end, ctx) => {
    for (const b of boxes(dv, start, end)) {
      const v = b.body;
      switch (b.type) {
        case "trak": { const c = { trackId: null }; walk(b.body, b.end, c); break; }
        case "tkhd": { const ver = dv.getUint8(v); ctx.trackId = dv.getUint32(v + (ver === 1 ? 20 : 12)); tr(ctx.trackId); break; }
        case "hdlr": if (ctx.trackId != null && String.fromCharCode(...new Uint8Array(buf, v + 8, 4)) === "vide") tr(ctx.trackId).vide = true; break;
        case "mdhd": { const ver = dv.getUint8(v); if (ctx.trackId != null) tr(ctx.trackId).timescale = dv.getUint32(v + (ver === 1 ? 20 : 12)); break; }
        case "stts": {   // обычный MP4: длительности кадров
          if (ctx.trackId == null) break;
          const t = tr(ctx.trackId), n = dv.getUint32(v + 4);
          let time = 0;
          for (let i = 0; i < n; i++) {
            const cnt = dv.getUint32(v + 8 + 8 * i), d = dv.getUint32(v + 12 + 8 * i);
            for (let j = 0; j < cnt; j++) { t.times.push(time); time += d; }
          }
          break;
        }
        case "trex": tr(dv.getUint32(v + 4)).defDur = dv.getUint32(v + 12); break;
        case "traf": { const c = { tfhd: null, base: null }; walk(b.body, b.end, c); break; }
        case "tfhd": {
          const flags = dv.getUint32(v) & 0xffffff, id = dv.getUint32(v + 4);
          let p = v + 8;
          if (flags & 0x1) p += 8; if (flags & 0x2) p += 4;
          const t = tr(id);
          ctx.tfhd = { id, defDur: flags & 0x8 ? dv.getUint32(p) : t.defDur };
          break;
        }
        case "tfdt": { const ver = dv.getUint8(v); ctx.base = ver === 1 ? Number(dv.getBigUint64(v + 4)) : dv.getUint32(v + 4); break; }
        case "trun": {
          if (!ctx.tfhd) break;
          const t = tr(ctx.tfhd.id), flags = dv.getUint32(v) & 0xffffff, n = dv.getUint32(v + 4);
          let p = v + 8;
          if (flags & 0x1) p += 4; if (flags & 0x4) p += 4;
          let time = ctx.base != null ? ctx.base : t.t;
          for (let i = 0; i < n; i++) {
            let d = ctx.tfhd.defDur;
            if (flags & 0x100) { d = dv.getUint32(p); p += 4; }
            if (flags & 0x200) p += 4; if (flags & 0x400) p += 4; if (flags & 0x800) p += 4;
            t.times.push(time); time += d;
          }
          t.t = time; ctx.base = time;
          break;
        }
        default: if (BOX_CONTAINERS.has(b.type)) walk(b.body, b.end, ctx);
      }
    }
  };
  walk(0, buf.byteLength, {});
  const v = [...tracks.values()].find((t) => t.vide && t.timescale) || [...tracks.values()].find((t) => t.timescale && t.times.length);
  if (!v) throw new Error("в MP4 не найдена видеодорожка");
  return v.times.map((x) => x / v.timescale);
}

// ---------------------------------------------------------------- WebM / Matroska (EBML)
function vint(u8, p, keepMarker) {
  const b = u8[p];
  let len = 1, mask = 0x80;
  while (len <= 8 && !(b & mask)) { len++; mask >>= 1; }
  if (len > 8) throw new Error("WebM: неверная длина");
  let val = keepMarker ? b : b & (mask - 1), unknown = (b & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) { val = val * 256 + u8[p + i]; if (u8[p + i] !== 0xff) unknown = false; }
  return { val, len, unknown };
}
const uint = (u8, p, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + u8[p + i]; return v; };

function webmTimes(buf) {
  const u8 = new Uint8Array(buf);
  const ID = { Segment: 0x18538067, Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7,
    TrackType: 0x83, Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1 };
  const MASTER = new Set([ID.Segment, ID.Info, ID.Tracks, ID.TrackEntry, ID.Cluster, ID.BlockGroup]);
  let scale = 1e6, clusterTc = 0;
  const video = new Set(), blocks = [];
  let entry = null;
  const walk = (start, end) => {
    let p = start;
    while (p < end) {
      const id = vint(u8, p, true), sz = vint(u8, p + id.len, false);
      const body = p + id.len + sz.len;
      const stop = sz.unknown ? end : Math.min(end, body + sz.val);
      if (MASTER.has(id.val)) {
        if (id.val === ID.TrackEntry) { entry = {}; walk(body, stop); if (entry.type === 1 && entry.num != null) video.add(entry.num); entry = null; }
        else walk(body, stop);
        if (sz.unknown) return;   // элемент неизвестной длины (запись «на лету») — дочерние элементы до конца
      } else if (id.val === ID.TimecodeScale) scale = uint(u8, body, sz.val);
      else if (id.val === ID.TrackNumber && entry) entry.num = uint(u8, body, sz.val);
      else if (id.val === ID.TrackType && entry) entry.type = uint(u8, body, sz.val);
      else if (id.val === ID.Timecode) clusterTc = uint(u8, body, sz.val);
      else if (id.val === ID.SimpleBlock || id.val === ID.Block) {
        const tn = vint(u8, body, false);
        const rel = (u8[body + tn.len] << 8 | u8[body + tn.len + 1]) << 16 >> 16;
        blocks.push({ track: tn.val, t: clusterTc + rel });
      }
      p = stop;
    }
  };
  try { walk(0, u8.length); } catch { /* обрезанный файл — что успели */ }
  const vt = video.size ? video : new Set(blocks.map((b) => b.track).slice(0, 1));
  return blocks.filter((b) => vt.has(b.track)).map((b) => (b.t * scale) / 1e9).sort((a, b) => a - b);
}

// ---------------------------------------------------------------- сводка
// times — метки кадров (с); окно [from, to) по времени записи (с); expectedFps — заявленная частота камеры
export function frameStats(times, from = 0, to = Infinity, expectedFps = null) {
  const all = [...times].sort((a, b) => a - b);
  const t0 = all.length ? all[0] : 0;
  const ts = all.map((t) => t - t0).filter((t) => t >= from && t < to);
  const gaps = [];
  for (let i = 1; i < ts.length; i++) gaps.push((ts[i] - ts[i - 1]) * 1000);
  const sorted = [...gaps].sort((a, b) => a - b);
  const q = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
  const span = Number.isFinite(to) ? to - from : (ts.length > 1 ? ts[ts.length - 1] - ts[0] : 0);
  // номинальная частота: заявленная камерой, но не выше видимой по медиане пауз (S24 заявляет 60, а отдаёт 30)
  const p50 = q(0.5);
  const nominal = p50 ? Math.min(expectedFps || Infinity, 1000 / p50) : expectedFps;
  const exp = nominal ? 1000 / nominal : null;
  const r = (x, n = 1) => (x == null ? null : Math.round(x * 10 ** n) / 10 ** n);
  return {
    frames: ts.length, total_frames: all.length, window_s: r(span, 3),
    fps: span > 0 ? r(ts.length / span, 2) : null, nominal_fps: nominal ? r(nominal, 2) : null,
    gap_ms_p50: r(q(0.5)), gap_ms_p95: r(q(0.95)), gap_ms_max: r(sorted.length ? sorted[sorted.length - 1] : null),
    // паузы длиннее 1,5 номинального периода кадра (пропущен хотя бы один кадр): «рывки» на видео
    gaps_long: gaps.filter((g) => g > (exp ? 1.5 * exp : 50)).length,
  };
}

export async function videoFrameTimes(blob) {
  const buf = await blob.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  return { container: isWebm ? "webm" : "mp4", times: isWebm ? webmTimes(buf) : mp4Times(buf) };
}

export async function recordingFrameStats(blob, from, to, expectedFps) {
  try {
    const { container, times } = await videoFrameTimes(blob);
    return { container, ...frameStats(times, from, to, expectedFps) };
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
}
