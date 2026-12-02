# Автоматическая доставка результатов: репозиторий и Telegram

Страница стенда на GitHub Pages — статическая и не может хранить токены (их увидит любой посетитель). Поэтому результаты отправляются на небольшой приёмник — Cloudflare Worker (`relay/worker.js`, бесплатный тариф, без зависимостей). Приёмник:

- каждый замер сразу после его завершения коммитит в репозиторий: `results/inbox/<дата>_<устройство>_<модель>_<бэкенд>_<режим>_<run_id>.json` в отдельную ветку `results-inbox` (создаётся автоматически). Если участник закроет страницу на середине, уже выполненные замеры сохранятся;
- в конце теста присылает в Telegram файл со всеми результатами и сводку: устройство, имя участника (если указано), частота каждой модели или причина отказа.

Имя участника в репозиторий не попадает: приёмник удаляет его так же, как `bench/server.py`. Оно приходит только вам в Telegram. Кнопки «Скачать» и «Поделиться» на странице остаются — на случай, если приёмник недоступен.

## Настройка (один раз, около 15 минут)

### 1. Бот в Telegram

1. В Telegram откройте @BotFather → `/newbot` → задайте имя → получите **токен** вида `123456:ABC...`.
2. Откройте своего нового бота и нажмите «Старт» (иначе бот не сможет вам писать).
3. Узнайте свой числовой id: напишите боту @userinfobot — он ответит `Id: 123456789`.

### 2. Токен GitHub

GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token:

- Repository access: **Only select repositories** → `mobile-pose-benchmarks`;
- Permissions → Repository permissions → **Contents: Read and write** (остальное не нужно);
- срок действия — по длительности сбора данных.

### 3. Cloudflare Worker

1. Зарегистрируйтесь на dash.cloudflare.com (бесплатно).
2. Compute (Workers) → Create → **Start with Hello World** → имя, например `mpb-relay` → Deploy.
3. **Edit code** → удалите шаблон и вставьте целиком содержимое `relay/worker.js` → Deploy.
4. Settings → **Variables and Secrets** → добавьте:

| Имя | Тип | Значение |
|---|---|---|
| `GITHUB_TOKEN` | Secret | токен из шага 2 |
| `GITHUB_REPO` | Text | `svladimir-cloud/mobile-pose-benchmarks` |
| `GITHUB_BRANCH` | Text | `results-inbox` |
| `TELEGRAM_BOT_TOKEN` | Secret | токен из шага 1 |
| `TELEGRAM_CHAT_ID` | Text | ваш id из шага 1 |
| `ALLOWED_ORIGINS` | Text | `https://svladimir-cloud.github.io` |

5. Скопируйте адрес воркера, например `https://mpb-relay.<ваш-поддомен>.workers.dev/`. Откройте его в браузере — должно показаться `{"ok":true,...}`.

Альтернатива для командной строки: `npx wrangler deploy relay/worker.js --name mpb-relay`, затем `npx wrangler secret put GITHUB_TOKEN` и т. д.

### 4. Подключение страницы

Адрес развёрнутого приёмника `https://mpb-relay.svladimir4102.workers.dev/` прописан в `.github/workflows/pages.yml` по умолчанию; переменная `RESULTS_ENDPOINT` нужна, только чтобы заменить его.


GitHub → репозиторий `mobile-pose-benchmarks` → Settings → Secrets and variables → Actions → вкладка **Variables** → New repository variable:

- Name: `RESULTS_ENDPOINT`
- Value: адрес воркера из шага 3.

Затем Actions → workflow **pages** → Run workflow (ветка `claude/sleepy-hopper-ycca7l`). После сборки страница начнёт отправлять результаты автоматически: под кнопками появится «отправлено авторам автоматически: N».

Чтобы отключить доставку, удалите переменную `RESULTS_ENDPOINT` и пересоберите страницу.

## Разбор присланного

```bash
git fetch origin results-inbox
git checkout origin/results-inbox -- results/inbox
python tools/import_results.py results/inbox/*.json   # разложит в results/raw/, повторы по run_id пропускаются
```

## Проверка

`node relay/worker.test.mjs` — проверка приёмника с подменой GitHub и Telegram (коммит без имени участника, создание ветки, сводка в Telegram, отказ чужим источникам и неверным данным).

## Ограничения

- Проверка источника (`ALLOWED_ORIGINS`) защищает от отправки с чужих сайтов, но не от прямых запросов: в худшем случае в ветку `results-inbox` попадёт мусорный файл. В основную ветку приёмник не пишет, токен GitHub даёт доступ только к одному репозиторию.
- Один коммит на замер: полная матрица — до 42 коммитов в ветке `results-inbox`.
- Бесплатный тариф Cloudflare Workers — 100 000 запросов в сутки, этого более чем достаточно.
