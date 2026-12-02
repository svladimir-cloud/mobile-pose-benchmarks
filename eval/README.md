# eval/ — метрики и отбор данных

Python 3.13. Зависимости: `pip install -r eval/requirements.txt`. Все команды — из корня репозитория. Формат входных результатов — `docs/result_format.md`, схемы CSV — `data/README.md`. При чтении скачанных данных запускайте `python -I`.

Тесты: `python -m pytest eval/tests -q`

| Скрипт | Назначение | Пример |
|---|---|---|
| `coco_select.py` | отбор COCO-SinglePerson (921 изображение; `--min-keypoints 0` даёт 1045), `--sample N --seed S` | `python eval/coco_select.py` |
| `coco_download.py` | скачать изображения списка, sha256 | `python eval/coco_download.py` |
| `coco_eval.py` | AP/AP50/AP75/AR, PCK@0.2, ошибки, FMR, KMR(τ), бутстреп-ДИ по result-json (mode=images) | `python eval/coco_eval.py results/raw/X.json --boot 200 --out-accuracy data/accuracy_stage0.csv --out-missing data/missing_coco_stage0.csv` |
| `exercise.py` | углы, повторы, амплитуда, CKMR, разрывы, лево/право: прогон против эталона (frames) | `python eval/exercise.py run.json ref.json --exercise squat --json-out ex.json --out-missing data/missing_x.csv` |
| `fmin.py` | f_min по прореживанию 5…30 кадр/с | `python eval/fmin.py ref.json --exercise squat --amp-thr 5 --out fmin.csv` |
| `jitter.py` | J_acc до/после 1€, задержка фильтра | `python eval/jitter.py run.json --ref ref.json --out data/jitter_x.csv` (`--static T0 T1`) |
| `aggregate.py` | perf_*.csv и Markdown пригодности по (устройство, модель) | `python eval/aggregate.py --out-csv data/perf_x.csv --out-md table.md --fmin 10 --exercise-json ex.json` |

Для финальных ДИ используйте `--boot 2000`. Вывод без `--out*` — в stdout. Принятые решения (пороги, нормировки, допуски) — в `research/progress/eval.md`, раздел «Решения».

## f_min v2: подсчёт повторений против истинного числа

Находки и план — `docs/fmin_v2_plan.md`. Порядок работы для нового ролика (`datasets/media/<клип>.mp4`):

1. Кадры: `python tools/extract_frames.py datasets/media/<клип>.mp4`
2. Истинное число повторений: `datasets/media/<клип>/truth.json` — `{"segments": [{"exercise": "squat", "reps": 15, "t0": 2, "t1": 48, "tempo": "normal", "view": "front"}]}` (для попеременных подъёмов рук — `"side": "max"`, по умолчанию для `arm_raise`).
3. Опорные точки на всех кадрах: `python bench/python/run_python.py --model ref-rtmpose-x --frames datasets/media/<клип>/frames.json`
4. Порог для движения (прореживание опорных точек): `python eval/reps_truth.py decimate results/raw/<опорный>.json --truth datasets/media/<клип>/truth.json --smooth none 0.15s 3f --thr own ref --out data/reps_<клип>_ref.csv --summary-out data/reps_<клип>_ref_summary.csv`
5. Порог для модели (модель с трекингом по прореженным кадрам): `python bench/python/run_decimated.py --model rtmpose-t --frames datasets/media/<клип>/frames.json --out-dir results/raw/decimated/<клип>`, затем `python eval/reps_truth.py count results/raw/decimated/<клип>/*.json --truth ... --smooth none 0.15s`
6. MoveNet (только TF.js): `python bench/python/run_decimated.py --frames ... --write-framesets` — наборы `datasets/media/<клип>__f<f>_p<фаза>/` для режима «кадры» стенда в браузере (точки от устройства не зависят, headless-браузер допустим; скорость из него не берётся).
7. Эмуляция реального времени по задержкам телефона: `run_decimated.py --latency-from results/raw/<прогон телефона>.json` или `--latency-ms 40 66 206`.

Сводка: `f_ok` — наименьшая частота, начиная с которой счёт верен во всех фазах на всех частотах не ниже неё; `frames_per_rep_at_f_ok` — то же в кадрах на повторение.
