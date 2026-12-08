# Стенд в контейнере: свой сервер для страницы `rec.html`

Зачем свой сервер: страница `rec.html` с него сама загружает записи и результаты сеанса по частям (после каждой конфигурации) в `datasets/media/recordings/<сеанс>/` (README, `manifest.json`, `state.json`, `results/`, `video/`) — без архива и ручного переноса; прерванный сеанс можно продолжить с места остановки. Результаты всех тестов — в `results/raw/`.

Нужно: Linux-сервер (VPS) или свой ПК с Docker, **1 ГБ ОЗУ**, ~3 ГБ диска. Работающий стенд занимает 20–80 МБ ОЗУ (замер 03.12.2026: 18 МБ в покое, ≈ 80 МБ при раздаче моделей 4 клиентам одновременно, приём видео 40 МБ памяти не добавил); туннель/Caddy — ещё десятки МБ. Веса по умолчанию берутся готовыми с GitHub Pages (`MODELS=pages`, без PyTorch). Вариант `MODELS=fetch` (из первоисточников с экспортом YOLO через PyTorch) требует на время сборки ~2 ГБ ОЗУ — на сервере с 1 ГБ включите swap (ниже).

## 1. Ключ SSH (если сервер — VPS)

На **своём ПК** (не на сервере и не в облачной сессии):

```bash
ssh-keygen -t ed25519 -C "mpb"          # Enter на все вопросы -> ~/.ssh/id_ed25519 и id_ed25519.pub
cat ~/.ssh/id_ed25519.pub               # эту строку — в панель хостинга («SSH-ключи») при создании VPS
ssh root@<IP сервера>                   # проверка входа
```

Закрытый ключ (`id_ed25519` без `.pub`) никому не отправлять.

## 2. Docker и репозиторий (на сервере)

**Если на сервере VPN** (WireGuard, OpenVPN и др. с пересылкой пакетов): Docker при запуске ставит политику цепочки `FORWARD` в `DROP`, и VPN может перестать пропускать трафик. До установки запомните `sudo iptables -S FORWARD | head -1`; после — проверьте, что VPN работает и политика та же. Если стала `DROP`, а была `ACCEPT`: `sudo iptables -P FORWARD ACCEPT` и в `/etc/docker/daemon.json` — `{"ip-forward-no-drop": true}` (Docker Engine 28+), затем `sudo systemctl restart docker`. Туннельному режиму порты 80/443 не нужны — не запускайте `--profile domain`, если их занимает VPN или nginx.


```bash
curl -fsSL https://get.docker.com | sh
git clone -b claude/sleepy-hopper-ycca7l https://github.com/svladimir-cloud/mobile-pose-benchmarks /opt/mpb
cd /opt/mpb/deploy
```

## 3. Запуск

**Без домена** — HTTPS через бесплатный туннель Cloudflare (адрес вида `https://….trycloudflare.com`, меняется при каждом перезапуске туннеля):

```bash
docker compose --profile tunnel up -d --build     # первая сборка ~3–5 мин: рантаймы из npm и веса с GitHub Pages
docker compose logs tunnel | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com'
```

**Со своим доменом** (A-запись домена -> IP сервера, открыты порты 80 и 443; сертификат Let's Encrypt Caddy получит сам):

```bash
DOMAIN=bench.example.ru docker compose --profile domain up -d --build
```

**Без Cloudflare, без своего домена** (нужно, если сервер и участники в России: провайдеры замедляют сайты за Cloudflare, и ссылка `trycloudflare.com` бесконечно грузится). Имя даёт бесплатный sslip.io по IP сервера, сертификат Let's Encrypt Caddy получает сам; нужен свободный порт 80 (только для выдачи сертификата), сайт — на `HTTPS_PORT` (8443, если 443 занят, например, Xray):

```bash
IP=$(curl -s -4 ifconfig.me)
printf 'BENCH_PORT=18765\nDOMAIN=%s.sslip.io\nHTTPS_PORT=8443\n' "${IP//./-}" | sudo tee /opt/mpb/deploy/.env
cd /opt/mpb/deploy && sudo docker compose --profile tunnel stop tunnel; sudo docker compose --profile domain up -d --build
sudo docker compose logs caddy | grep -iE "certificate obtained|error" | tail -5
```

Адрес: `https://<IP через дефисы>.sslip.io:8443/`. Если порт 80 занят nginx — в `.env` добавить `CADDY_HTTP=127.0.0.1:18081` и подключить к nginx блок из `deploy/nginx-acme.conf.example` (только для имени стенда, остальные сайты nginx не затрагивает). Если у хостинга есть свой сетевой экран, в нём должны быть открыты порты 80 и 8443.

Ссылка для телефона: `<адрес>/rec.html` (основной тест — `<адрес>/`).

Откуда веса (`MODELS=… docker compose … up -d --build`):
- `pages` (по умолчанию) — готовые файлы со страницы GitHub Pages: те же, что получают телефоны;
- `fetch` — из первоисточников (MediaPipe, Kaggle, OpenMMLab, Ultralytics) с экспортом YOLO в ONNX, как сборка Pages; нужен ~2 ГБ ОЗУ;
- `local` — папка `models/cache/`, скопированная на сервер с ПК.

Если ОЗУ мало (для `fetch` или если сборка падает с «Killed»), временный swap на 2 ГБ:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
```

## 4. Проверка

```bash
curl -s localhost:18080/api/health                # {"ok": true}  (порт на хосте — BENCH_PORT, по умолчанию 18080)
docker compose logs -f bench                      # запросы страницы, POST /api/result и /api/video
```

На телефоне в блоке «Возможности браузера» главной страницы должно быть «многопоточность: да» (заголовки COOP/COEP ставит сам сервер, туннель и Caddy их передают).

## 5. Где данные и как забрать на ПК

На сервере в `deploy/data/` — вне git, поэтому `git pull` их не трогает и не конфликтует с ними; смонтированы в контейнер, переживают пересборку:

| Что | Где |
|---|---|
| результаты (JSON) | `/opt/mpb/deploy/data/results/` |
| журнал прогонов | `/opt/mpb/deploy/data/logs/runs.md` |
| сеансы `rec.html` (видео + результаты + manifest) | `/opt/mpb/deploy/data/recordings/<сеанс>/` |

```bash
rsync -av root@<IP>:/opt/mpb/deploy/data/results/ results/raw/
rsync -av root@<IP>:/opt/mpb/deploy/data/recordings/ datasets/media/recordings/
```

## Обновление и остановка

Сайт на сервере — это код, собранный в образ из `/opt/mpb` в момент сборки. Изменения в git сами на сервер не попадают: после них нужен `git pull` и пересборка (адрес туннеля при этом не меняется, если перезапускается только `bench`):

```bash
cd /opt/mpb && sudo git pull && cd deploy && sudo docker compose up -d --build bench     # только стенд, туннель и адрес остаются
docker compose --profile tunnel down
```

## Безопасность

- Страница и приём результатов открыты всем, кто знает адрес. Сервер принимает только JSON `mpb-result/*` (≤ 64 МБ) и файлы сеансов `rec-…` с белым списком имён и расширений (≤ 512 МБ каждый); пути не выходят за `datasets/media/recordings/`.
- Видео сеансов `rec.html` — это записи исполнителей: адрес не публиковать; при необходимости закрыть паролем (Caddy `basicauth`).
- Быстрый туннель Cloudflare (`trycloudflare.com`) — для проверок: без гарантий доступности, адрес меняется при перезапуске контейнера `tunnel`, по документации Cloudflare — до 200 одновременных запросов, тело запроса до 100 МБ (поэтому страница загружает сеанс по файлам; запись подхода ≈ 11 МБ). Для постоянной работы — именованный туннель (аккаунт и домен в Cloudflare) или свой домен через nginx/Caddy.

## Проверено

03.12.2026 в облачной среде: образ собран (итоговый этап; этапы скачивания рантаймов и весов повторяют сборку GitHub Pages и там не проверялись — сеть сборки в облаке закрыта), контейнер `bench` запущен через `docker compose`, страница `rec.html` прогнана в headless Chromium с поддельной камерой (env=desktop-headless): 8 результатов в `results/raw/`, сеанс целиком (README, manifest, 8 результатов, 2 видео) в `datasets/media/recordings/<сеанс>/`. Туннель и Caddy в облаке не проверялись.
