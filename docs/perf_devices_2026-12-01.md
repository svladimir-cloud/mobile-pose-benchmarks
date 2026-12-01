# Пригодность моделей по устройствам

Критерии: работает — есть прогон со статусом ok; достаточно быстро — e2e_fps лучшего бэкенда >= 10; достаточно точно — по результатам exercise.py: ошибка числа повторов 0 и MAE амплитуды <= 5° (н/д — результатов нет). Лучший бэкенд — по наибольшему e2e_fps среди прогонов ok. Строки с env=desktop-headless — проверка стенда, не результат телефонов.

| Устройство | env | Источник | Модель | Лучший бэкенд | model_fps | e2e_fps | p95, мс | fps 10-я/1-я | Холодный старт, с | Работает | Достаточно быстро | Достаточно точно |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Iphone 16 | phone | camera | blazepose-full full | gpu | 29.6 | 29.6 | 26.5 | — | 0.7 | да | да | н/д |
| Iphone 16 | phone | video | blazepose-full full | gpu | 24.7 | 24.7 | 24.4 | — | 2.8 | да | да | н/д |
| Iphone 16 | phone | video | blazepose-heavy heavy | gpu | 14.6 | 14.6 | 56.3 | — | 16.6 | да | да | н/д |
| Iphone 16 | phone | camera | blazepose-lite lite | gpu | 29.9 | 29.9 | 19.0 | — | 1.6 | да | да | н/д |
| Iphone 16 | phone | video | blazepose-lite lite | gpu | 27.9 | 27.9 | 19.1 | — | 29.2 | да | да | н/д |
| Iphone 16 | phone | camera | movenet-lightning lightning | webgl | 28.3 | 28.3 | 38.8 | — | 1.1 | да | да | н/д |
| Iphone 16 | phone | video | movenet-lightning lightning | webgl | 18.3 | 18.3 | 32.9 | — | 51.3 | да | да | н/д |
| Iphone 16 | phone | video | movenet-thunder thunder | webgl | 10.4 | 10.4 | 77.2 | — | 42.4 | да | да | н/д |
| Iphone 16 | phone | video | rtmo-s s | webgpu | 4.2 | 4.2 | 262.1 | — | 17.3 | да | нет | н/д |
| Iphone 16 | phone | video | rtmpose-s s | webgpu | 5.7 | 5.7 | 248.6 | — | 9.2 | да | нет | н/д |
| Iphone 16 | phone | video | rtmpose-t t | webgpu | 6.8 | 6.8 | 196.6 | — | 13.5 | да | нет | н/д |
| Iphone 16 | phone | video | yolo11n-pose 11n | webgpu | 6.5 | 6.5 | 138.9 | — | 4.8 | да | нет | н/д |
| Iphone 16 | phone | video | yolov8n-pose v8n | webgpu | 6.3 | 6.3 | 138.0 | — | 5.0 | да | нет | н/д |
| POCO X8 PRO | phone | camera | blazepose-full full | gpu | 23.0 | 23.0 | 47.6 | — | 1.2 | да | да | н/д |
| POCO X8 PRO | phone | video | blazepose-full full | gpu | 25.5 | 25.5 | 44.6 | — | 4.2 | да | да | н/д |
| POCO X8 PRO | phone | video | blazepose-heavy heavy | gpu | 10.6 | 10.6 | 98.4 | — | 16.8 | да | да | н/д |
| POCO X8 PRO | phone | camera | blazepose-lite lite | gpu | 24.4 | 24.4 | 43.9 | — | 1.3 | да | да | н/д |
| POCO X8 PRO | phone | video | blazepose-lite lite | gpu | 29.1 | 29.1 | 38.9 | — | 3.4 | да | да | н/д |
| POCO X8 PRO | phone | camera | movenet-lightning lightning | webgl | 25.4 | 25.4 | 36.7 | — | 0.3 | да | да | н/д |
| POCO X8 PRO | phone | video | movenet-lightning lightning | webgl | 30.0 | 30.0 | 31.8 | — | 7.0 | да | да | н/д |
| POCO X8 PRO | phone | video | movenet-thunder thunder | webgl | 21.0 | 21.0 | 50.4 | — | 7.9 | да | да | н/д |
| POCO X8 PRO | phone | video | rtmo-s s | webgpu | 3.2 | 3.2 | 306.2 | — | 16.9 | да | нет | н/д |
| POCO X8 PRO | phone | video | rtmpose-s s | webgpu | 3.4 | 3.4 | 333.9 | — | 19.8 | да | нет | н/д |
| POCO X8 PRO | phone | video | rtmpose-t t | webgpu | 4.2 | 4.2 | 280.3 | — | 4.8 | да | нет | н/д |
| POCO X8 PRO | phone | video | yolo11n-pose 11n | webgpu | 4.1 | 4.1 | 233.6 | — | 3.9 | да | нет | н/д |
| POCO X8 PRO | phone | video | yolov8n-pose v8n | webgpu | 4.0 | 4.0 | 237.3 | — | 5.2 | да | нет | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | blazepose-full full | gpu | 18.7 | 18.7 | 59.7 | — | 4.7 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | blazepose-heavy heavy | gpu | 15.8 | 15.8 | 74.1 | — | 13.9 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | blazepose-lite lite | gpu | 20.5 | 20.5 | 54.4 | — | 4.0 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | camera | movenet-lightning lightning | webgl | 30.1 | 30.1 | 29.6 | — | 4.6 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | movenet-lightning lightning | webgl | 30.0 | 30.0 | 26.7 | — | 5.7 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | camera | movenet-thunder thunder | webgl | 30.0 | 30.0 | 28.8 | — | 3.8 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | movenet-thunder thunder | webgl | 29.7 | 29.7 | 27.2 | — | 7.4 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | rtmo-s s | wasm | 1.9 | 1.9 | 608.6 | — | 16.4 | да | нет | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | rtmpose-s s | wasm | 23.1 | 23.1 | 70.4 | — | 10.1 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | camera | rtmpose-t t | wasm | 9.5 | 9.5 | 219.4 | — | 7.5 | да | нет | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | rtmpose-t t | wasm | 28.4 | 28.4 | 57.1 | — | 7.8 | да | да | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | yolo11n-pose 11n | wasm | 5.3 | 5.3 | 200.6 | — | 11.1 | да | нет | н/д |
| Samsung S24 FE SM-S721B/DS | phone | video | yolov8n-pose v8n | wasm | 4.6 | 4.6 | 228.3 | — | 3.4 | да | нет | н/д |
| cloud-headless | desktop-headless | video | blazepose-full full | cpu | 10.3 | 10.3 | 102.8 | — | 0.9 | да | да | н/д |
| cloud-headless | desktop-headless | video | blazepose-heavy heavy | cpu | 4.4 | 4.4 | 260.1 | — | 1.5 | да | нет | н/д |
| cloud-headless | desktop-headless | video | blazepose-lite lite | cpu | 13.6 | 13.6 | 76.7 | — | 0.6 | да | да | н/д |
| cloud-headless | desktop-headless | video | movenet-lightning lightning | wasm | 10.7 | 10.7 | 157.8 | — | 0.4 | да | да | н/д |
| cloud-headless | desktop-headless | video | movenet-thunder thunder | wasm | 5.1 | 5.1 | 294.1 | — | 0.5 | да | нет | н/д |
| cloud-headless | desktop-headless | video | rtmo-s s | wasm | 0.8 | 0.8 | 1659.0 | — | 1.7 | да | нет | н/д |
| cloud-headless | desktop-headless | video | rtmpose-s s | wasm | 8.5 | 8.5 | 157.9 | — | 2.1 | да | нет | н/д |
| cloud-headless | desktop-headless | video | rtmpose-t t | wasm | 9.5 | 9.5 | 141.6 | — | 0.6 | да | нет | н/д |
| cloud-headless | desktop-headless | video | yolo11n-pose 11n | wasm | 1.4 | 1.4 | 983.1 | — | 0.8 | да | нет | н/д |
| cloud-headless | desktop-headless | video | yolov8n-pose v8n | wasm | 1.0 | 1.0 | 1365.5 | — | 0.8 | да | нет | н/д |
| iPhone 11 Pro max | phone | camera | blazepose-full full | gpu | 30.0 | 30.0 | 33.3 | — | 1.0 | да | да | н/д |
| iPhone 11 Pro max | phone | video | blazepose-full full | gpu | 16.0 | 16.0 | 39.8 | — | 4.4 | да | да | н/д |
| iPhone 11 Pro max | phone | video | blazepose-heavy heavy | gpu | 11.0 | 11.0 | 84.9 | — | 14.0 | да | да | н/д |
| iPhone 11 Pro max | phone | camera | blazepose-lite lite | gpu | 30.0 | 30.0 | 24.3 | — | 1.1 | да | да | н/д |
| iPhone 11 Pro max | phone | video | blazepose-lite lite | gpu | 19.9 | 19.9 | 28.6 | — | 15.1 | да | да | н/д |
| iPhone 11 Pro max | phone | video | movenet-lightning lightning | webgl | 10.7 | 10.7 | 71.3 | — | 17.0 | да | да | н/д |
| iPhone 11 Pro max | phone | video | movenet-thunder thunder | webgl | 8.1 | 8.1 | 122.0 | — | 29.3 | да | нет | н/д |
| iPhone 11 Pro max | phone | video | rtmo-s s | wasm | 1.2 | 1.2 | 875.2 | — | 20.1 | да | нет | н/д |
| iPhone 11 Pro max | phone | video | rtmpose-s s | wasm | 9.7 | 9.7 | 117.3 | — | 12.1 | да | нет | н/д |
| iPhone 11 Pro max | phone | camera | rtmpose-t t | wasm | 20.1 | 20.1 | 90.2 | — | 0.4 | да | да | н/д |
| iPhone 11 Pro max | phone | video | rtmpose-t t | wasm | 13.2 | 13.2 | 95.5 | — | 5.1 | да | да | н/д |
| iPhone 11 Pro max | phone | video | yolo11n-pose 11n | wasm | 3.0 | 3.0 | 325.4 | — | 11.5 | да | нет | н/д |
| iPhone 11 Pro max | phone | video | yolov8n-pose v8n | wasm | 2.5 | 2.5 | 381.2 | — | 9.3 | да | нет | н/д |
| iPhone 17 | phone | video | blazepose-full full | — | — | — | — | — | — | нет: тайм-аут 60 с: загрузка и инициализация | н/д | н/д |
| iPhone 17 | phone | video | blazepose-heavy heavy | gpu | 27.6 | 27.6 | 23.5 | — | 59.1 | да | да | н/д |
| iPhone 17 | phone | video | blazepose-lite lite | gpu | 28.1 | 28.1 | 17.7 | — | 53.8 | да | да | н/д |
| iPhone 17 | phone | video | movenet-lightning lightning | webgl | 27.6 | 27.6 | 25.2 | — | 31.8 | да | да | н/д |
| iPhone 17 | phone | video | movenet-thunder thunder | webgl | 26.2 | 26.2 | 24.2 | — | 79.2 | да | да | н/д |
| iPhone 17 | phone | video | rtmo-s s | — | — | — | — | — | — | нет: Failed to load model as ONNX format: TypeError: int64 is not supported
as ORT format: TypeError: null is not an object (evaluating 'o.irVersion'); тайм-аут 60 с: загрузка и инициализация | н/д | н/д |
| iPhone 17 | phone | video | rtmpose-s s | webgpu | 10.4 | 10.4 | 88.5 | — | 32.9 | да | да | н/д |
| iPhone 17 | phone | video | rtmpose-t t | webgpu | 14.3 | 14.3 | 75.6 | — | 48.5 | да | да | н/д |
| iPhone 17 | phone | video | yolo11n-pose 11n | webgpu | 9.9 | 9.9 | 88.3 | — | 20.2 | да | нет | н/д |
| iPhone 17 | phone | video | yolov8n-pose v8n | — | — | — | — | — | — | нет: cannot resolve operator 'Split' with opsets: ai.onnx v17; тайм-аут 60 с: загрузка и инициализация | н/д | н/д |
| unknown | desktop | video | blazepose-full full | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | blazepose-heavy heavy | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | blazepose-lite lite | gpu | 29.4 | 29.4 | 30.9 | — | 8.5 | да | да | н/д |
| unknown | desktop | video | movenet-lightning lightning | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | movenet-thunder thunder | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | rtmo-s s | webgpu | 2.0 | 2.0 | 554.3 | — | 14.0 | да | нет | н/д |
| unknown | desktop | video | rtmpose-s s | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | rtmpose-t t | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | yolo11n-pose 11n | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| unknown | desktop | video | yolov8n-pose v8n | — | — | — | — | — | — | нет: вкладка была скрыта во время замера | н/д | н/д |
| ноут | desktop | camera | movenet-thunder thunder | webgl | 15.8 | 15.8 | 69.3 | — | 20.9 | да | да | н/д |
| ноут | desktop | camera | rtmo-s s | — | — | — | — | — | — | нет: тайм-аут 30 с: кадр прогрева | н/д | н/д |
| ноутбук Lenovo ideapad L340 | desktop | camera | blazepose-full full | gpu | 22.7 | 22.7 | 42.5 | — | 1.3 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | blazepose-full full | gpu | 26.9 | 26.9 | 38.9 | — | 2.7 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | blazepose-heavy heavy | gpu | 16.1 | 16.1 | 62.8 | — | 7.2 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | camera | blazepose-lite lite | gpu | 19.4 | 19.4 | 34.5 | — | 2.6 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | blazepose-lite lite | gpu | 29.4 | 29.4 | 30.4 | — | 2.4 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | camera | movenet-lightning lightning | webgl | 25.6 | 25.6 | 33.4 | — | 0.2 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | movenet-lightning lightning | webgl | 29.3 | 29.3 | 35.3 | — | 2.1 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | movenet-thunder thunder | webgl | 18.2 | 18.2 | 55.4 | — | 4.8 | да | да | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | rtmo-s s | webgpu | 2.0 | 2.0 | 543.5 | — | 10.1 | да | нет | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | rtmpose-s s | webgpu | 8.3 | 8.3 | 153.9 | — | 0.5 | да | нет | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | rtmpose-t t | webgpu | 7.8 | 7.8 | 171.9 | — | 3.4 | да | нет | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | yolo11n-pose 11n | webgpu | 4.2 | 4.2 | 243.4 | — | 2.4 | да | нет | н/д |
| ноутбук Lenovo ideapad L340 | desktop | video | yolov8n-pose v8n | webgpu | 4.0 | 4.0 | 253.6 | — | 3.1 | да | нет | н/д |

## Доля устройств, на которых модель пригодна (env=phone)

| Модель | Устройств | Работает | Достаточно быстро | Точность известна / достаточна | Пригодна (работает + быстро, точность не хуже порога) | Доля |
|---|---|---|---|---|---|---|
| blazepose-full full | 5 | 4 | 4 | 0 / 0 | 4 | 80% |
| blazepose-heavy heavy | 5 | 5 | 5 | 0 / 0 | 5 | 100% |
| blazepose-lite lite | 5 | 5 | 5 | 0 / 0 | 5 | 100% |
| movenet-lightning lightning | 5 | 5 | 5 | 0 / 0 | 5 | 100% |
| movenet-thunder thunder | 5 | 5 | 4 | 0 / 0 | 4 | 80% |
| rtmo-s s | 5 | 4 | 0 | 0 / 0 | 0 | 0% |
| rtmpose-s s | 5 | 5 | 2 | 0 / 0 | 2 | 40% |
| rtmpose-t t | 5 | 5 | 3 | 0 / 0 | 3 | 60% |
| yolo11n-pose 11n | 5 | 5 | 0 | 0 / 0 | 0 | 0% |
| yolov8n-pose v8n | 5 | 4 | 0 | 0 / 0 | 0 | 0% |

Малая выборка устройств: доли описательные, без доверительных интервалов.
