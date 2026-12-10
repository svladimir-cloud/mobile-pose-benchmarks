# Стенд замеров (bench/server.py) в контейнере. Сборка из корня репозитория:
#   docker build -f deploy/Dockerfile -t mpb-bench .
# Этапы: рантаймы браузера из npm -> веса моделей (как в сборке GitHub Pages, с экспортом YOLO в ONNX) -> итоговый образ.

# Базовые образы: Docker Hub по умолчанию; если он недоступен — REGISTRY=mirror.gcr.io/library/ (зеркало Google)
ARG REGISTRY=

# --- 1. рантаймы браузера (MediaPipe, TF.js, ONNX Runtime Web) -> bench/web/vendor
FROM ${REGISTRY}node:22-slim AS vendor
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tools/vendor.mjs tools/vendor.mjs
RUN node tools/vendor.mjs   # зависит только от package-lock.json: при изменении кода страницы не пересобирается

# --- 2. веса браузерных моделей и детектора -> models/cache
#   MODELS=pages (по умолчанию) — готовые файлы с GitHub Pages: только скачивание (~300 МБ), без PyTorch, хватает 1 ГБ ОЗУ;
#   MODELS=fetch — из первоисточников с экспортом YOLO в ONNX, как сборка Pages (~10 мин, ~2 ГБ ОЗУ и ~3 ГБ диска временно);
#   MODELS=local — готовая папка models/cache из репозитория (например, скопированная с ПК).
FROM ${REGISTRY}python:3.12-slim AS models
ARG MODELS=pages
ARG PAGES_BASE=https://svladimir-cloud.github.io/mobile-pose-benchmarks/
WORKDIR /src
COPY models models
COPY tools/fetch_models_from_site.py tools/
RUN if [ "$MODELS" = "pages" ]; then \
      python tools/fetch_models_from_site.py --base "$PAGES_BASE" --out models/cache; \
    elif [ "$MODELS" = "fetch" ]; then \
      (pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchvision \
        || pip install --no-cache-dir torch torchvision) \
      && pip install --no-cache-dir ultralytics==8.4.220 onnx onnxslim \
      && python models/fetch_models.py --skip-reference; \
    else \
      test -d models/cache && ls models/cache; \
    fi \
 && rm -rf models/cache/ref-* models/cache/*/*.pt

# --- 3. итоговый образ: только сервер стенда (стандартная библиотека Python), страница, рантаймы, веса.
# Порядок слоёв — от редко меняющихся к часто меняющимся: при обновлении кода стенда пересобираются только
# последние маленькие слои, а веса (~300 МБ) и рантаймы берутся из кэша, не копируясь заново.
FROM ${REGISTRY}python:3.12-slim
WORKDIR /app
COPY --from=models /src/models/cache models/cache
COPY --from=vendor /src/bench/web/vendor bench/web/vendor
# тестовый ролик основного теста
COPY bench/media/ datasets/media/
RUN mkdir -p results/raw logs
COPY models/sources.json models/manifest.json models/
COPY tools tools
COPY bench bench
ENV PYTHONUNBUFFERED=1
EXPOSE 8080
# HTTPS даёт туннель или Caddy (docker-compose.yml); сам сервер — HTTP внутри сети контейнеров
CMD ["python", "bench/server.py", "--http", "--host", "0.0.0.0", "--port", "8080"]
