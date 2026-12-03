# Стенд в контейнере: свой сервер для страницы `rec.html`

Зачем свой сервер: страница `rec.html` с него сама загружает записи и результаты сеанса в `datasets/media/recordings/<сеанс>/` (README, `manifest.json`, `results/`, `video/`) — без архива и ручного переноса. Результаты всех тестов — в `results/raw/`.

Нужно: Linux-сервер (VPS) или свой ПК с Docker; 2 ГБ ОЗУ и ~5 ГБ диска на время сборки (PyTorch нужен только для экспорта YOLO и в итоговый образ не попадает; итоговый образ ≈ 0,5 ГБ).

## 1. Ключ SSH (если сервер — VPS)

На **своём ПК** (не на сервере и не в облачной сессии):

```bash
ssh-keygen -t ed25519 -C "mpb"          # Enter на все вопросы -> ~/.ssh/id_ed25519 и id_ed25519.pub
cat ~/.ssh/id_ed25519.pub               # эту строку — в панель хостинга («SSH-ключи») при создании VPS
ssh root@<IP сервера>                   # проверка входа
```

Закрытый ключ (`id_ed25519` без `.pub`) никому не отправлять.

## 2. Docker и репозиторий (на сервере)

```bash
curl -fsSL https://get.docker.com | sh
git clone -b claude/sleepy-hopper-ycca7l https://github.com/svladimir-cloud/mobile-pose-benchmarks /opt/mpb
cd /opt/mpb/deploy
```

## 3. Запуск

**Без домена** — HTTPS через бесплатный туннель Cloudflare (адрес вида `https://….trycloudflare.com`, меняется при каждом перезапуске туннеля):

```bash
docker compose --profile tunnel up -d --build     # первая сборка ~10–15 мин: скачиваются веса, YOLO экспортируется в ONNX
docker compose logs tunnel | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com'
```

**Со своим доменом** (A-запись домена -> IP сервера, открыты порты 80 и 443; сертификат Let's Encrypt Caddy получит сам):

```bash
DOMAIN=bench.example.ru docker compose --profile domain up -d --build
```

Ссылка для телефона: `<адрес>/rec.html` (основной тест — `<адрес>/`).

Если на ПК уже есть веса в `models/cache/` (после `python models/fetch_models.py --skip-reference`), можно не скачивать их заново: скопировать папку на сервер в `/opt/mpb/models/cache/` и собирать с `MODELS=local docker compose … up -d --build`.

## 4. Проверка

```bash
curl -s localhost:8080/api/health                 # {"ok": true}
docker compose logs -f bench                      # запросы страницы, POST /api/result и /api/video
```

На телефоне в блоке «Возможности браузера» главной страницы должно быть «многопоточность: да» (заголовки COOP/COEP ставит сам сервер, туннель и Caddy их передают).

## 5. Где данные и как забрать на ПК

На сервере в папке репозитория (смонтированы в контейнер, переживают пересборку):

| Что | Где |
|---|---|
| результаты (JSON) | `/opt/mpb/results/raw/` |
| журнал прогонов | `/opt/mpb/logs/runs.md` |
| сеансы `rec.html` (видео + результаты + manifest) | `/opt/mpb/datasets/media/recordings/<сеанс>/` |

```bash
rsync -av root@<IP>:/opt/mpb/results/raw/ results/raw/
rsync -av root@<IP>:/opt/mpb/datasets/media/recordings/ datasets/media/recordings/
```

## Обновление и остановка

```bash
cd /opt/mpb && git pull && cd deploy && docker compose --profile tunnel up -d --build
docker compose --profile tunnel down
```

## Безопасность

- Страница и приём результатов открыты всем, кто знает адрес. Сервер принимает только JSON `mpb-result/*` (≤ 64 МБ) и файлы сеансов `rec-…` с белым списком имён и расширений (≤ 512 МБ каждый); пути не выходят за `datasets/media/recordings/`.
- Видео сеансов `rec.html` — это записи исполнителей: адрес не публиковать; при необходимости закрыть паролем (Caddy `basicauth`).
- Туннель Cloudflare ограничивает запрос 100 МБ — поэтому страница загружает сеанс по файлам (одна запись подхода ≈ 11 МБ).

## Проверено

03.12.2026 в облачной среде: образ собран (итоговый этап; этапы скачивания рантаймов и весов повторяют сборку GitHub Pages и там не проверялись — сеть сборки в облаке закрыта), контейнер `bench` запущен через `docker compose`, страница `rec.html` прогнана в headless Chromium с поддельной камерой (env=desktop-headless): 8 результатов в `results/raw/`, сеанс целиком (README, manifest, 8 результатов, 2 видео) в `datasets/media/recordings/<сеанс>/`. Туннель и Caddy в облаке не проверялись.
