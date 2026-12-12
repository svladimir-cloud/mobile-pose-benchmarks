# Формат сырых результатов (`results/raw/*.json`)

Один файл — один прогон одной конфигурации «модель × бэкенд × источник» на одном устройстве. Пишет страница стенда (`bench/web/`) или эталонные Python-скрипты (`eval/reference.py`, `eval/python_models.py`). Читают скрипты `eval/`.

Имя файла: `<дата YYYYMMDD-HHMMSS>_<устройство>_<модель>_<бэкенд>_<режим>.json` (R5.2; символы вне `[A-Za-z0-9.-]` заменяются на `-`).

## Общая структура

```jsonc
{
  "schema": "mpb-result/2",
  "run_id": "20261127-101500-ab12",        // уникален
  "batch_id": "20261127-101200-xy",        // один запуск матрицы на устройстве
  "created_at": "2026-11-27T10:15:00.000Z",
  "mode": "speed" | "long" | "frames" | "images",
  "env": "phone" | "desktop" | "desktop-headless",
  "status": "ok" | "failed",
  "error": null,                            // текст причины при failed

  "device": {
    "user_label": "Redmi Note 11",          // ввёл участник (может быть пусто)
    "ua": "...", "ua_model": "23021RAAEG",  // UA-CH model, если доступен
    "platform": "Android", "platform_version": "13.0.0",
    "browser": "Chrome", "browser_version": "131.0.6778.81",
    "mobile": true,
    "hardware_concurrency": 8, "device_memory_gb": 4,
    "screen": [1080, 2400], "dpr": 2.75,
    "battery": { "level": 0.81, "charging": false },   // null, если API нет
    "temp_c_start": null,                    // ввёл участник
    "soc": ""                                // ввёл участник или заполняется при анализе
  },

  "capabilities": {
    "cross_origin_isolated": true,
    "wasm_simd": true, "wasm_threads": true,
    "webgl2": true, "webgpu": true,
    "webgpu_adapter": "qualcomm/adreno-6xx" // vendor/architecture или "no-adapter"/"no-api"
  },

  "model": {
    "id": "rtmpose-t",                       // id из models/manifest.json
    "family": "rtmpose", "variant": "t",
    "runtime": "onnxruntime-web", "runtime_version": "1.30.0",
    "backend_requested": "webgpu",
    "backend_actual": "webgpu",              // что реально исполнялось (или "wasm" после отката)
    "threads": 4,                            // для WASM
    "input_size": "256x192",
    "detector": "rtmdet-nano", "det_interval": 10,   // только для двухэтапных
    "files": [{ "url": "/models/rtmpose-t.onnx", "bytes": 13400000 }],
    "size_mb": 13.4,
    "score_source": "score" | "visibility"
  },

  "source": {
    "kind": "camera" | "video" | "frames" | "images",
    "name": "squat01",                        // имя клипа/набора
    "width": 720, "height": 1280,
    "fps": 30,                                // для video/frames
    "facing": "user" | "environment" | null   // для камеры
  },

  "params": {
    "warmup_frames": 50, "warmup_max_s": 15,
    "measure_frames": 200, "measure_max_s": 40,
    "long_minutes": 10,
    "seed": 12345, "order_index": 3, "repeat": 1
  },

  "cold_start": {
    "download_ms": 812.4, "download_bytes": 13400000, "from_cache": false,
    "init_ms": 640.2,
    "first_infer_ms": 1830.0
  },

  "timing": {
    "n_warmup": 50, "n_measure": 200, "duration_s": 12.3,
    "latency_ms": { "mean": 41.2, "p50": 40.0, "p95": 55.1, "p99": 61.0 },   // инференс с пред-/постобработкой
    "e2e_latency_ms": { "mean": 70.0, "p50": 68.0, "p95": 90.0, "p99": 99.0 },// кадр источника -> скелет отрисован
    "model_fps": 24.3,                       // обработанные кадры / время
    "e2e_fps": 23.9,                         // отрисованные скелеты / время
    "frames_presented": 360,                 // кадров источника за время замера
    "frames_processed": 292,
    "dropped_frames_pct": 18.9,              // 100 * (1 - processed/presented)
    "per_minute": [                          // только mode=long
      { "minute": 1, "fps": 24.1, "p50": 40.2, "p95": 55.0, "battery": 0.80 }
    ],
    "fps_ratio_10_1": 0.83,                  // только mode=long
    "events": {                              // счётчики событий трекинга (с 03.12.2026; режимы speed/long/frames)
      "frames": 292, "no_person_frames": 3, "lost": 1, "reacq": 1,
      "det_ran": 31, "det_ran_pct": 10.6,    // null — модель не сообщает о запуске детектора
      "track_lost": 2,
      "latency_det_ms": { "p50": 74.6, "p95": 139.3, "n": 31 },     // кадры с детектором
      "latency_nodet_ms": { "p50": 28.3, "p95": 68.3, "n": 261 }    // кадры без детектора
    }
  },

  "memory": { "js_heap_mb_peak": 210.5 },    // null вне Chrome
  "validity": { "hidden_during_run": false, "wake_lock": true, "notes": "" },

  // режимы video/frames/camera(по желанию): покадровые точки
  "frames": [
    { "i": 0, "media_time_s": 0.0, "t_ms": 12.3, "infer_ms": 40.1,
      "det_ran": true,            // детектор человека запускался на этом кадре; null — модель не сообщает (см. ниже)
      "track_lost": false,        // после кадра трекинг сброшен -> на следующем кадре детектор вне плана; null — не сообщает
      "lost": false,              // первый кадр без человека после кадра с человеком
      "reacq": false,             // первый кадр с человеком после потери
      "kps": [[x, y, s], ...17]   // пиксели исходного кадра, порядок COCO-17; null, если человек не найден
    }
  ],

  // режим images (COCO): одно предсказание на изображение
  "predictions": [
    { "image_id": 397133, "kps": [[x, y, s], ...17] | null, "score": 0.83, "box": [x1, y1, x2, y2] | null, "infer_ms": 41.0 }
  ]
}
```

## Правила

- Координаты — в пикселях **исходного** кадра/изображения, порядок COCO-17: nose, l_eye, r_eye, l_ear, r_ear, l_shoulder, r_shoulder, l_elbow, r_elbow, l_wrist, r_wrist, l_hip, r_hip, l_knee, r_knee, l_ankle, r_ankle. «Левая/правая» — анатомические стороны человека.
- BlazePose 33 → COCO-17 — по Таблице 4 статьи: 0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28. Score точки — `visibility`.
- Score экземпляра (`predictions[].score`): среднее score 17 точек (для двухэтапных моделей — произведение score бокса и среднего score точек не используется, чтобы правило было одинаковым для всех моделей).
- `kps = null` — модель не вернула человека. Точку с низким score не обнуляем: порог τ применяется при анализе.
- Время — `performance.now()`, мс. `latency_ms` начинается до предобработки и заканчивается после постобработки и синхронизации с GPU (результат прочитан на CPU).
- `e2e_latency_ms`: от `captureTime`/`expectedDisplayTime` кадра (requestVideoFrameCallback) до конца отрисовки скелета на canvas. Для режима `frames` не считается.
- `dropped_frames_pct` считается по `presentedFrames` (requestVideoFrameCallback), то есть по кадрам, которые источник выдал, но модель не успела обработать.
- Окружение: облачный headless Chromium — только `desktop-headless`; такие числа скорости не являются результатами (AGENTS.md §4).

## Покадровые события трекинга (с 03.12.2026)

Поля `frames[].det_ran`, `track_lost`, `lost`, `reacq` и сводка `timing.events` пишутся страницей (`bench/web/js/runner.js`, режимы видео/камера/кадры) и Python-прогоном кадров (`bench/python/run_python.py`). Старые файлы этих полей не имеют — скрипты должны считать их необязательными.

| Модель | `det_ran` | `track_lost` |
|---|---|---|
| RTMPose-t/s + RTMDet-nano | точно: плановый запуск (`frame % det_interval == 0`) или после сброса трекинга | средний score 17 точек < 0,3 или человек не найден |
| BlazePose (MediaPipe Tasks) | `null`: API не сообщает, запускался ли детектор (косвенно — по `infer_ms` и кадрам после `lost`) | `null` |
| MoveNet | `null`: отдельного детектора нет; при score позы < 0,25 трекер обрезки сбрасывается — это кадр с `kps = null` | `null` |
| RTMO, YOLO | `null`: одноэтапные, весь кадр каждый раз | `null` |

- `lost`/`reacq` считаются одинаково для всех моделей по `kps == null`. Первый замеряемый кадр событием не считается (состояние до него неизвестно).
- Счётчики `timing.events` ведутся и при съёмке камерой без сохранения точек: в них нет координат.
- Время кадров с детектором и без (`latency_det_ms` / `latency_nodet_ms`) отделяет цену детектора от цены модели позы; у RTMPose 95-й процентиль задержки в основном определяется долей кадров с детектором.

## Протокол «запись / без записи» (`params.protocol = "rec-v1"`, страница `rec.html`, с 03.12.2026)

Один подход или прогон записи — один файл. Общие поля `params`: `session_id` (сеанс; при продолжении прерванного сеанса — тот же), `config_attempt` (попытка конфигурации: прерванная конфигурация при продолжении повторяется целиком, засчитывается последняя — `state.json`/`manifest.json`), `seed` (порядок конфигураций), `config_index`, `order_in_config`, `repeat`, `exercise` (`name`, `reps`, `period_s`, `still_s`), `measure_s`, `det_interval`.

| `params.condition` | `mode` | `source.kind` | Что это |
|---|---|---|---|
| `live-rec` | `speed` | `camera` | камера, модель + запись ролика (`MediaRecorder`) |
| `live-norec` | `speed` | `camera` | камера, только модель |
| `replay-stream` | `speed` | `recording` | запись по виртуальным часам (1а): кадр подаётся, когда модель освободилась; перемотка и декодирование в часы не входят **С 12.12.2026 не прогоняется** (есть в сеансах до этой даты) |
| `replay-all` | `frames` | `recording` | все кадры записи по порядку (1б) |
| `replay-same` | `frames` | `recording` | ровно те кадры записи, которые модель обработала в живом подходе (`params.live_run_id`, `n_live_frames`); `frames[].live_i` — номер кадра в живом результате, `video_time_s` — фактическое время показанного кадра, `dev_ms` — отклонение от нужного (точность сопоставления ±1 кадр), `timing.match_dev_ms` |
| `load` | — | — | модель не загрузилась (`status=failed`) |
| `backend-check` | `frames` | `recording` (тестовый ролик) | проверка правильности GPU-бэкенда непосредственно перед подходами этой конфигурации (норма: человек найден там же, где на CPU, допускается 1 расхождение; медиана отклонения точек < 10 % диагонали человека; уверенных точек ≥ половины от CPU): та же модель на тех же кадрах на видеокарте и на процессоре (`params.reference_backend`), каждый кадр отдельно; `params.check` = `found_cpu`, `found_both`, `median_err` (медиана отклонения точек в долях диагонали человека), `points_cpu`/`points_gpu` (уверенных точек), `pass`; `frames[].kps` и `kps_cpu`. Не прошла — конфигурация переключается на процессорный бэкенд той же модели, если он есть в её списке (`state.json`: `configs[k].fallback_from`), иначе пропускается (`done[k].failed = "wrong-output"`) |
| `heat-probe` | `frames` | `recording` (тестовый ролик) | замер нагрева: та же модель на том же фрагменте тестового ролика, все кадры; `params.probe_phase` = `start` / `resume-start` / `after-live` / `end`, `params.battery` |

- `params.recording` (у `live-rec` и прогонов записи): `file` — имя файла записи (`<session_id>_<номер конфигурации>_<модель>_<бэкенд>_r<повтор>.mp4|webm`; по нему ролик связывается с результатами), `mime` (фактический), `requested_mime`, `video_bps`, `bytes`, `width`, `height`, `fps` (настройки дорожки камеры), `offset_s` — где в ролике начинается замеряемый отрезок, `duration_s` — его длительность. `replay-*`: `segment_s` = [начало, конец] в секундах ролика, `live_run_id` — `run_id` живого подхода, который записан; `virtual_clock: true` у `replay-stream`.
- Схема подходов rec-v1 с 12.12.2026: `state.json` → `scheme: "rec"` — `repeats` подходов `live-rec` на конфигурацию и `replay-all` по каждой записи (`done[k].recordings[].all` = `run_id`); `replay-same` и `replay-stream` больше не прогоняются. Без `scheme` (старые сеансы) — ABBA с записью / без и `replay-all` по первой записи (`done[k].replay_all`).
- `params.recording.offset_call_s` (с 12.12.2026) — то же, что `offset_s`, но от момента вызова `MediaRecorder.start()`, а не от события `onstart`. В Chrome на Android `onstart` приходит с задержкой, и по `offset_s` кадры записи сдвинуты относительно живых (разд. 8д плана).
- `frames[].media_time_s` в rec-v1 — секунды **от начала упражнения** (начала замера), одинаково для живых подходов и прогонов записи, поэтому кадры подхода `live-rec` и его прогонов сопоставляются напрямую. У прогонов записи есть ещё `video_time_s` — время в файле. У `replay-stream` `t_ms` — виртуальное время начала обработки кадра.
- `params.attempts` у прогонов записей — с какой попытки прогон прошёл (прогон, прерванный уходом вкладки в фон или сбоем сети, повторяется до 3 раз); `timing.camera_fps_measured` у живых подходов — фактическая частота камеры за подход (по `presentedFrames`, Chrome/Android).
- `params.recording.frame_stats` (у `live-rec` с 11.12.2026): кадры самого видео за время замера, по меткам времени контейнера — `container`, `frames`, `total_frames` (во всём файле), `window_s`, `fps`, `gap_ms_p50`/`gap_ms_p95`/`gap_ms_max` (паузы между кадрами), `nominal_fps` (номинальная частота: заявленная камерой, но не выше видимой по медиане пауз — с 12.12.2026), `gaps_long` (пауз длиннее 1,5 номинального периода; до 12.12.2026 — длиннее 2 периодов по заявленной частоте, у S24 с заявленными 60 кадр/с это число завышено), `backfilled: true` — посчитано позже по файлу с сервера (только в `state.json`).
- `params.threads_test` — подход проверки «меньше потоков» (число потоков WASM); такие подходы идут после основного сеанса, их записи не прогоняются. `model.threads` — фактическое число потоков WASM.
- `timing` у живых подходов: `dropped_frames_pct` — по заявленной частоте камеры (`frames_presented` = длительность × частота), а не по `presentedFrames`.
- `timing` у прогонов записи: `source_frames` (кадров записи в отрезке), `source_gaps` (шагов между кадрами > 1,5 номинального периода — проскочившие кадры источника или переменная частота записи), `seeks`, `wall_s`. У `replay-stream` ещё `e2e_latency_ms` — от «прихода» кадра до отрисовки скелета по виртуальным часам. У `replay-all`: `offline_fps` (кадров в секунду чистой обработки) и `processing_to_duration` (во сколько раз обработка дольше отрезка).
- Сами ролики в результаты не входят. С `bench/server.py` страница отправляет их на `POST /api/video?name=…` → `datasets/media/recordings/` (не в git); иначе — кнопка «Сохранить архив» в конце: ZIP с `manifest.json`, `results/<run_id>.json` и `video/` (описание — `docs/plan_realtime_recording.md`, разд. 8).
