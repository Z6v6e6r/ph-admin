# Admin Panel Backend (NestJS)

Стартовый backend для админ-панели с ролевой моделью и мессенджером с клиентами.

Игры и турниры берутся из ЛК ПадлХаб и в админке доступны в режиме чтения.

Текущая целевая модель интеграций:

- NestJS = ядро (RBAC, диалоги, UI API, AI, настройки)
- Node-RED = транспортный слой коннекторов (Telegram/MAX/прочие каналы)

## Роли

- `SUPER_ADMIN`
- `TOURNAMENT_MANAGER`
- `GAME_MANAGER`
- `STATION_ADMIN` (админ станции)
- `MANAGER` (управляющий)
- `SUPPORT`
- `CLIENT`

## Быстрый запуск

```bash
npm install
npm run build
npm run start
```

Проверка индексов диалоговых коллекций (strict audit):

```bash
npm run audit:indexes:dialogs
```

API работает на `http://localhost:3000/api`.

Схема деплоя на сервере (Docker Compose: API + Node-RED + Nginx):

- `deploy/DEPLOYMENT.md`
- `deploy/PADLHUB_INFRA_BLUEPRINT.md` (привязка под текущие серверы/домены)

Локальная страница UI (готовая HTML-обертка для админ-панели):

- `http://localhost:3000/api/ui/admin`
- с параметрами, например:
  `http://localhost:3000/api/ui/admin?roles=SUPER_ADMIN&userId=local-admin`

## Источник игр и турниров

Игры по-прежнему читаются из ЛК ПадлХаб.

Обычный `GET /api/tournaments` читает Viva-каталог только из Mongo snapshot и не
запускает live-запросы или background refresh. Оперативное обновление выбранного
дня выполняется отдельно через защищённый `POST /api/tournaments/snapshot/refresh-day`.

Для ЛК ПадлХаб поддерживаются два режима:

- `mock` (по умолчанию, если URL не заданы)
- `http` (данные читаются из ЛК)

Переменные окружения:

- `LK_PADELHUB_MODE=mock|http`
- `LK_PADELHUB_GAMES_URL=https://...`
- `LK_PADELHUB_TOURNAMENTS_URL=https://...`
- `COMMUNITIES_MONGODB_URI=mongodb://...` (предпочтительный боевой источник сообществ; если не задано, используется `GAMES_MONGODB_URI`, затем `MONGODB_URI`)
- `COMMUNITIES_MONGODB_DB=games` (опционально; по умолчанию `GAMES_MONGODB_DB`, затем `MONGODB_DB`, затем `games`)
- `COMMUNITIES_MONGODB_COLLECTION=lk_communities` (опционально; по умолчанию `lk_communities`)
- `COMMUNITIES_INVITE_BASE_URL=https://padlhub.ru/community/invite/` (опционально; база для генерации invite-link, если в документе есть только `inviteCode`)
- `LK_PADELHUB_COMMUNITIES_LIST_URL=https://...` (fallback HTTP-источник списка сообществ, если Mongo для communities не настроен)
- `LK_PADELHUB_COMMUNITY_BY_ID_URL_TEMPLATE=https://.../{id}` (опционально; отдельный HTTP endpoint для загрузки одного сообщества по id)
- `LK_PADELHUB_COMMUNITIES_URL=https://...` (legacy alias для `LK_PADELHUB_COMMUNITIES_LIST_URL`)
- `LK_PADELHUB_API_TOKEN=<token>` (опционально, передается как Bearer)
- `LK_PADELHUB_STAFF_API_BASE_URL=https://...` (внутренний LK endpoint durable удаления игрока; доступен только backend-у ЦУП)
- `LK_PADELHUB_STAFF_INTEGRATION_TOKEN=<token>` (Bearer-токен только для server-to-server вызова; не передавать в браузер)
- `LK_PADELHUB_STAFF_REQUEST_TIMEOUT_MS=8000` (опционально, timeout вызова LK; 1000–30000 мс)
- `MONGODB_DB=dialog` (опционально; база для диалогов/чатов, по умолчанию `dialog`)
- `GAMES_SOURCE=lk|mongo` (по умолчанию `lk`; для Mongo-источника игр укажите `mongo`)
- `GAMES_MONGODB_URI=mongodb://...` (опционально; если не задано, используется `MONGODB_URI`)
- `GAMES_MONGODB_DB=games` (опционально; по умолчанию `games`)
- `GAMES_MONGODB_COLLECTION=lk_games` (опционально; по умолчанию `lk_games`)
- `ADVERTISING_MONGODB_DB=dialog` (опционально; база настроек, ассетов, аудита и статистики рекламы)
- `ADVERTISING_SETTINGS_COLLECTION=advertising_settings`
- `ADVERTISING_ASSETS_COLLECTION=advertising_assets`
- `ADVERTISING_ENGAGEMENTS_COLLECTION=advertising_engagements`
- `ADVERTISING_ENGAGEMENT_SECRET=<32+ random chars>` (серверный ключ приёма показов и кликов от PadlHub API; не передавать в ЛК или клиентский bundle)
- `ADMIN_AUTH_ENABLED=true|false` (по умолчанию `true`)
- `ADMIN_AUTH_REQUIRE_STAFF_TOKEN=true|false` (по умолчанию `true`)
- `ADMIN_AUTH_SECRET=<strong_secret>`
- `ADMIN_AUTH_TTL_HOURS=12`
- `ADMIN_AUTH_USERS_JSON=<json-array>` (логины админов/сотрудников)
  - пример: `[{"id":"superadmin-1","login":"superadmin","password":"change_me","roles":["SUPER_ADMIN"],"stationIds":[],"connectorRoutes":[]}]`
  - `connectorRoutes` опционален; если не задан или пустой, сотруднику доступны все коннекторы
- `ADMIN_AUTH_MONGODB_DB=dialog` (опционально; по умолчанию используется `MONGODB_DB`, затем `dialog`)
- `ADMIN_AUTH_MONGODB_COLLECTION=admin_users` (опционально; коллекция админ-учеток)
- `TELEGRAM_BOT_TOKEN=<bot_token>` (для отправки сообщений в TG из коннектора)
- `TELEGRAM_WEBHOOK_SECRET=<secret>` (опционально, проверка вебхука)
- `TELEGRAM_STATION_MAPPINGS=<json>` (опционально, mapping station<->groupChat)
- `TELEGRAM_DELIVERY_MODE=outbox|direct` (по умолчанию `outbox`; рекомендован для Node-RED)
- `TELEGRAM_INTEGRATION_TOKEN=<token>` (обязательно для входа через Telegram в режиме outbox)
- `BOT_AUTH_ENABLED=false` (общий выключатель входа ЛК через ботов; CUP и LK2 включаются согласованно)
- `BOT_AUTH_INTEGRATION_TOKEN=<32+ random chars>` (отдельный токен Node-RED → CUP `/api/integrations/bot-auth/max/update`)
- `BOT_AUTH_CUP_INTEGRATION_TOKEN=<32+ random chars>` (тот же секрет, что в LK2; CUP → LK2 bot-auth API)
- `BOT_AUTH_LK2_BASE_URL=https://api.padlhub.ru` (origin LK2 API без `/user/api/v1`)
- `BOT_AUTH_LK2_WEB_ORIGIN=https://lk2.padlhub.su` задаёт точный адрес Web без пути и завершающей косой черты.
  Для тестовой среды укажите её собственный HTTPS origin. Если значение отсутствует или некорректно,
  ЦУП пишет ошибку при запуске и отправляет только код. До выпуска проверьте наличие кнопки в обоих ботах.
- Для Telegram обязательны `TELEGRAM_WEBHOOK_SECRET` и настроенный способ отправки.
  В режиме `outbox` нужен `TELEGRAM_INTEGRATION_TOKEN` на стороне ЦУП и потребителя очереди.
  Без него выдача сообщения с доказательством запрещена. Для `direct` нужен `TELEGRAM_BOT_TOKEN`.
  Только авторизованный pull получает приватную команду. В истории, ack и fail нет тела сообщения.
- После подтверждения контакта ЦУП получает два одноразовых доказательства. Кнопка передаёт
  секрет во фрагменте ссылки в исходный браузер. Срок ссылки до двух минут. Для другого браузера
  или компьютера предусмотрен код в том же сообщении. Не журналировать трафик с доказательствами.
  Повтор контакта после сбоя отправки ограничен тремя попытками без продления срока.
  При включённом входе сообщение из шести цифр без контекста не уходит в поддержку.
  Бот предлагает ввести код в ЛК или добавить пояснение к номеру заявки.
  Незавершённые попытки и очередь хранятся в памяти процесса. Используйте один экземпляр.
  После перезапуска начните вход заново. При откате сначала отключите вход через ботов в ЛК2 и ЦУП.
- `BOT_AUTH_TENANT_KEY=local-padel`, `BOT_AUTH_PENDING_TTL_SECONDS=300`, `BOT_AUTH_TIMEOUT_MS=3000`
- `MAX_BOT_ACCESS_TOKEN=<bot_token>` (в CUP — только для проверки `hash` контакта MAX и ответов auth-бота; в Node-RED уже используется для отправки MAX)
- Node-RED flow: `BOT_AUTH_INTEGRATION_TOKEN` должен совпадать с CUP-токеном; URL auth-пробы берётся из `SUPPORT_API_BASE_URL`.
- `SUPPORT_INTEGRATION_TOKEN=<token>` (опционально, защита `support` integration endpoint'ов для Node-RED/внешних коннекторов)
- `REQUEST_BODY_LIMIT=20mb` (опционально; лимит JSON body для текстов и фото-вложений в чатах)
- `SUPPORT_MONGODB_URI=mongodb://...` (опционально; primary URI для `support`, иначе используется `MONGODB_URI`)
- `SUPPORT_MONGODB_DB=dialog` (опционально; primary БД для `support`, иначе используется `MONGODB_DB`, затем `dialog`)
- `SUPPORT_WEB_MONGODB_URI=mongodb://...` (опционально; URI backend-а для `LK_WEB_MESSENGER`, если не задан — используется primary URI)
- `SUPPORT_WEB_MONGODB_DB=games` (опционально; отдельная БД для `LK_WEB_MESSENGER`)
- `SUPPORT_MAX_MONGODB_URI=mongodb://...` (опционально; URI backend-а для `MAX_BOT`, если не задан — используется primary URI)
- `SUPPORT_MAX_MONGODB_DB=dialog` (опционально; отдельная БД для `MAX_BOT`; если не задано, `MAX_BOT` пишет в primary backend)
- `SUPPORT_CLIENTS_COLLECTION=support_clients` (опционально; коллекция профилей клиентов)
- `SUPPORT_DIALOGS_COLLECTION=support_dialogs` (опционально; коллекция диалогов)
- `SUPPORT_MESSAGES_COLLECTION=support_messages` (опционально; коллекция сообщений)
- `SUPPORT_RESPONSE_METRICS_COLLECTION=support_response_metrics` (опционально; коллекция метрик ответа)
- `SUPPORT_OUTBOX_COLLECTION=support_outbox` (опционально; коллекция outbox)
- `SUPPORT_PERSISTENCE_SYNC_INTERVAL_MS=0` (опционально; периодический full-resync support-state из Mongo в память. `0` — выключен, если события пишутся напрямую в Mongo — задайте `5000` или больше)
- `HTTP_METRICS_LOG_INTERVAL_MS=60000` (опционально; интервал логирования агрегированных p50/p95 метрик по `/api/messenger/*` и `/api/support/*`; `0` — выключить)
- `WEB_PUSH_ENABLED=true|false` (опционально; по умолчанию `true`)
- `WEB_PUSH_VAPID_PUBLIC_KEY=<base64url_public_key>` (обязательно для web push)
- `WEB_PUSH_VAPID_PRIVATE_KEY=<base64url_private_key>` (обязательно для web push)
- `WEB_PUSH_SUBJECT=mailto:support@your-domain.com` (опционально; по умолчанию `mailto:support@padelhub.local`)
- `WEB_PUSH_CLICK_URL=/` (опционально; куда открывать приложение по клику на push)
- `WEB_PUSH_MONGODB_URI=mongodb://...` (опционально; отдельный URI для хранения push-подписок, иначе `SUPPORT_MONGODB_URI`/`MONGODB_URI`)
- `WEB_PUSH_MONGODB_DB=dialog` (опционально; отдельная БД для push-подписок, иначе `SUPPORT_MONGODB_DB`/`MONGODB_DB`)
- `WEB_PUSH_SUBSCRIPTIONS_COLLECTION=web_push_subscriptions` (опционально; коллекция подписок web push)
- `VIVA_ADMIN_API_BASE_URL=https://api.vivacrm.ru` (опционально; базовый URL Viva Admin API)
- `VIVA_ADMIN_API_TOKEN=<token>` (опционально; если задан, используется как статический Bearer token)
- `VIVA_ADMIN_TOKEN_URL=https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token` (опционально; URL получения access token)
- `VIVA_ADMIN_CLIENT_ID=React-auth-dev` (опционально; client_id для password grant)
- `VIVA_ADMIN_USERNAME=<login>` (опционально; логин Viva для получения access token)
- `VIVA_ADMIN_PASSWORD=<password>` (опционально; пароль Viva для получения access token)
- `VIVA_ADMIN_CACHE_TTL_MS=600000` (опционально; TTL кэша ссылок на ЛК клиентов)
- `VIVA_ADMIN_TIMEOUT_MS=5000` (опционально; timeout запросов к Viva в миллисекундах)
- `VIVA_END_USER_API_BASE_URL=https://api.vivacrm.ru` (опционально; базовый URL Viva End-User API для вкладки «Турниры»)
- `VIVA_END_USER_USER_AGENT=PadlHub-LK-Tournament-Refresh/1.0` (опционально; идентифицируемый User-Agent для server-side End-User API; Viva отклоняет стандартный `undici` User-Agent с `403`)
- `VIVA_END_USER_WIDGET_ID=iSkq6G` (опционально; идентификатор end-user виджета расписания)
- `VIVA_END_USER_WIDGET_IDS=iSkq6G,anotherWidgetKey` (опционально; список widget key через запятую; если задан — турниры агрегируются по всем указанным виджетам)
- `VIVA_TOURNAMENT_EXERCISE_TYPE_IDS=839,1013` (опционально; какие `exerciseTypeIds` считать турнирами)
  - Дополнительно ЦУП импортирует точную связку `type.id=840` («Закрытые категории») и `direction.id=6078` («1,5 часовая игра юр лицо»), независимо от этого списка. Остальные направления типа `840` автоматически турнирами не становятся. Поиск дат включает `840`, затем события фильтруются по направлению; это может добавить загрузку дней с закрытыми событиями в пределах выбранного окна.
  - У импортированной связки `840/6078` устанавливается `isPublic=false`: скин по умолчанию закрытый, администратор может явно выбрать публикацию. События направления `6078` с типом `839` обрабатываются как обычные турниры. После установки обновления нужно штатно обновить нужные даты в ЦУП через «Обновить из Viva». Откат кода не удаляет сохранённый список: для исключения импортированных событий нужно обновить те же даты после отката; созданные скины сохраняются.
- `VIVA_TOURNAMENT_LOOKAHEAD_DAYS=14` (опционально; на сколько дней вперед грузить турниры)
- `VIVA_END_USER_TIMEOUT_MS=5000` (опционально; timeout запросов к Viva End-User API; при включённом governor также ограничивает полное общее ожидание, включая чтение тела ответа. После таймаута ключ освобождается, следующий вызов может выполнить новый запрос с учётом circuit breaker.)
- `VIVA_TOURNAMENT_SNAPSHOT_MANUAL_REFRESH_COOLDOWN_MS=15000` (опционально; минимальный интервал между ручными обновлениями выбранного дня; параллельные запросы объединяются)
- `TOURNAMENTS_VIVA_STATUS_SYNC_INTERVAL_MS=3600000` (опционально; интервал сверки отменённых Viva-турниров; `0` полностью отключает worker)
- `TOURNAMENTS_VIVA_STATUS_SYNC_RUN_ON_STARTUP=true|false` (опционально; немедленная сверка при старте; по умолчанию `false` в production и `true` вне production)
- `QUICK_REPLIES_NO_REPLY_SWEEP_ENABLED=true|false` (опционально; включает фоновые автоответы Messenger/Support; по умолчанию `false` в production и `true` вне production)
- `TOURNAMENTS_HOSTING_ACCESS_CACHE_TTL_MS=15000` (опционально; короткий cache/single-flight проверки поля доступа в Viva-профиле, чтобы повторные нажатия не создавали profile fan-out)
- `TOURNAMENTS_MONGODB_URI=mongodb://...` (опционально; отдельный Mongo URI для кастомных турниров, иначе используется `MONGODB_URI`)
- `TOURNAMENTS_MONGODB_DB=tournaments` (опционально; база кастомных турниров, по умолчанию `tournaments`)
- `TOURNAMENTS_MONGODB_COLLECTION=custom_tournaments` (опционально; коллекция кастомных турниров)
- `TOURNAMENTS_PUBLIC_BASE_URL=https://padlhub.su/api/tournaments/public/` (опционально; база для генерации публичной ссылки на турнир; для директории `/tournaments` ссылка теперь включает `tournamentId`, `date` и `slug`, для legacy API-базы сохраняется формат `/api/tournaments/public/:slug`)
- `TOURNAMENTS_PUBLIC_DIRECTORY_URL=https://padlhub.ru/tournaments` (опционально; куда вести пользователя после успешной заявки или из join-flow)
- `TOURNAMENTS_PUBLIC_REQUIRE_LK_AUTH` (устаревший compatibility-параметр; публичный join-flow теперь всегда требует штатную авторизацию через LK PadelHub)
- `TOURNAMENTS_PUBLIC_LK_AUTH_URL=https://padlhub.ru/lk_new` (опционально; куда вести пользователя для реальной авторизации LK; на 9 апреля 2026 актуальная точка входа именно `padlhub.ru/lk_new`)
- `TOURNAMENTS_PUBLIC_LK_AUTH_POLL_MS=1500` (опционально; рекомендованный интервал polling для Tilda-блока после открытия LK в popup)
- `TOURNAMENTS_PUBLIC_KEYCLOAK_BASE_URL=https://kc.vivacrm.ru` (опционально; база Keycloak/Viva auth для отправки и проверки SMS-кода)
- `TOURNAMENTS_PUBLIC_KEYCLOAK_REALM=prod` (опционально; realm Keycloak)
- `TOURNAMENTS_LK_KEYCLOAK_REALM=clients` (опционально; realm access-токена Viva LK для защищённых турнирных операций; по умолчанию `clients`)
- внутренний verifier LK-токенов для частого чтения result state описан в
  [`docs/lk-identity-verifier.md`](docs/lk-identity-verifier.md); он проверяет
  подпись и обязательные claims локально по раздельно кешируемым JWKS текущего
  `clients` и совместимого legacy `prod` issuer'ов и не вызывает Viva `/profile`
  на каждый запрос.
- `TOURNAMENTS_PUBLIC_TENANT_KEY=iSkq6G` (опционально; tenant/widget key для auth, по умолчанию `VIVA_END_USER_WIDGET_ID` или `iSkq6G`)
- `TOURNAMENTS_PUBLIC_AUTH_CLIENT_ID=widget` (опционально; client_id для обмена phone+code на токен)
- `TOURNAMENTS_PUBLIC_AUTH_CHANNEL=cascade` (опционально; канал отправки кода, как в LK)
- `TOURNAMENTS_PUBLIC_AUTH_TIMEOUT_MS=5000` (опционально; timeout запросов auth)
- `TOURNAMENTS_PUBLIC_SESSION_COOKIE=ph_tournament_client` (опционально; имя signed-cookie публичной турнирной сессии)
- `TOURNAMENTS_PUBLIC_SESSION_SECRET=<strong_secret>` (опционально; отдельный secret для публичной турнирной cookie; если не задан — используется `ADMIN_AUTH_SECRET`)
- `TOURNAMENTS_PUBLIC_SESSION_TTL_DAYS=30` (опционально; сколько дней хранить публичную турнирную сессию)

Публичные endpoint'ы кастомных турниров:

- `GET /api/tournaments/public`
- `GET /api/tournaments/public/list`
- `GET /api/tournaments/public/:slug` - browser-friendly публичная карточка турнира для запросов с `Accept: text/html` (или `format=html`): редиректит на deeplink вида `/tournaments?tournamentId=<id>&date=YYYY-MM-DD&slug=<slug>`; при `Accept: application/json` или `format=json` вернет JSON
- `GET /api/tournaments/public/:slug/join` - browser-friendly join flow для ссылки с Tilda; всегда требует штатную авторизацию в LK, возвращает пользователя по точному `returnUrl`, затем проверяет уровень и ведет до записи или waitlist
- `POST /api/tournaments/public/:slug/join` - submit join-flow (поддерживает HTML form и JSON; при `Accept: application/json` или `format=json` вернет JSON)
- `POST /api/tournaments/public/:slug/access-check` - проверка допуска по уровню (`levelLabel`); если уровень не передан, сервис вернет статус онбординга
- `POST /api/tournaments/public/:slug/registrations` - запись участника в турнир или waitlist
- `POST /api/tournaments/public/:slug/mechanics-access` - проверка доступа к турнирной механике по номеру телефона

Админские endpoint'ы кастомных турниров:

- `POST /api/tournaments/snapshot/refresh-day` - авторизованное обновление только выбранной даты из Viva для профиля с доступом к проведению турниров; body `{ "date": "YYYY-MM-DD" }`
- `POST /api/tournaments/custom/from-source/:sourceTournamentId` - создать кастомный турнир на основе турнира из Viva
- `POST /api/tournaments/custom/from-viva-link` - создать/обновить кастомный турнир по ссылке вида `https://cabinet.vivacrm.ru/schedule/{studioId}/exercise/{exerciseId}?date=YYYY-MM-DD`
- `GET /api/tournaments/custom/:id` - получить кастомный турнир целиком для редактирования
- `PATCH /api/tournaments/custom/:id` - обновить кастомный турнир, skin, участников, waitlist и телефоны доступа

VAPID ключи для web push можно сгенерировать командой:

```bash
npx web-push generate-vapid-keys
```

Рекомендуемая схема для разделения коннекторов:

- `LK_WEB_MESSENGER` -> `games`
- `MAX_BOT` -> `dialog`
- `LK_ACADEMY_WEB_MESSENGER` -> `games` (или отдельная БД под Academy)
- `MAX_ACADEMY_BOT` -> `dialog` (или отдельная БД под Academy)
- `PROMO_WEB_MESSENGER` -> `games` (чат с сайта/лендинга, станция `promo`)

Пример:

```env
MONGODB_DB=dialog
SUPPORT_MONGODB_DB=dialog
SUPPORT_WEB_MONGODB_DB=games
# SUPPORT_MAX_MONGODB_DB=dialog
```

Для Viva CRM поддерживаются два режима:

- статический токен через `VIVA_ADMIN_API_TOKEN`
- автоматическое получение access token через password grant:
  `VIVA_ADMIN_TOKEN_URL + VIVA_ADMIN_CLIENT_ID + VIVA_ADMIN_USERNAME + VIVA_ADMIN_PASSWORD`

Для `Сообществ` backend сначала читает коллекцию `lk_communities` из MongoDB. HTTP-источник
`LK_PADELHUB_COMMUNITIES_LIST_URL` используется только как fallback, если communities-Mongo не
настроен. Для реального разделения list/detail в HTTP fallback задайте также
`LK_PADELHUB_COMMUNITY_BY_ID_URL_TEMPLATE`. `LK_PADELHUB_COMMUNITIES_URL` остаётся legacy-алиасом
для списка. Mock-данные остаются только как локальный dev fallback.

## Публичная витрина сообществ

Для вывода сообществ на Tilda, в iframe или на отдельный экран доступны публичные endpoint'ы:

- `GET /api/communities/public`
- `GET /api/communities/public/list`
- `GET /api/communities/public/showcase`
- `GET /api/client-script/communities-showcase.js`

Параметры:

- `stationId=nagatino` или `stationId=nagatino,terehova` для фильтра по станциям
- `tag=beginners` или `tag=beginners,ladies` для фильтра по тегам/focusTags
- `limit=6` для ограничения числа карточек
- `refreshMs=120000` для автообновления showcase-страницы

Пример Tilda-embed:

```html
<div
  data-ph-communities-showcase
  data-api-base="https://example.com/api"
  data-station-ids="nagatino"
  data-limit="6"
  data-refresh-ms="120000"
></div>
<script src="https://example.com/api/client-script/communities-showcase.js" defer></script>
```

Важно:

- для embed достаточно `data-api-base="https://example.com/api"`
- сам виджет запрашивает каталог по `GET /api/communities/public/list`, потому что точный путь `/api/communities/public` может пересекаться с внутренним маршрутом `/api/communities/:id`

Прямая витрина по ссылке/для iframe:

```text
https://example.com/api/communities/public/showcase?stationId=nagatino&limit=6&refreshMs=120000
```

## Публичные турниры для Tilda

Для страницы `padlhub.ru/tournaments` доступны:

- `GET /api/tournaments/public/list`
- `GET /api/tournaments/public/showcase`
- `GET /api/client-script/tournaments-showcase.js`

Параметры каталога и витрины:

- `stationId=nagatino` или `stationId=nagatino,terehova`
- `limit=12`
- `includePast=true`
- `refreshMs=120000`

Каждый элемент каталога содержит:

- `publicUrl` - публичная карточка турнира
- `joinUrl` - ссылка на join-flow
- `registrationOpen` - флаг открытой регистрации

Короткий Tilda-embed по аналогии с community showcase:

```html
<div
  data-ph-tournaments-showcase
  data-api-base="https://example.com/api"
  data-limit="12"
  data-refresh-ms="120000"
></div>
<script src="https://example.com/api/client-script/tournaments-showcase.js" defer></script>
```

Рекомендация по доменам для production:

- предпочитать один origin для страницы и API (`https://<host>/api`), чтобы не ловить кросс-доменные ограничения браузера
- если это невозможно (например, страница на `padlhub.ru`, API на `padlhub.su`), обязательно указывать явный `data-api-base` в embed и держать `TOURNAMENTS_PUBLIC_BASE_URL`/`TOURNAMENTS_PUBLIC_DIRECTORY_URL` согласованными
- проверять, что `publicUrl` и `joinUrl` резолвятся в тот же API-host, который отдает `client-script/tournaments-showcase.js`

Опционально можно добавить:

- `data-station-ids="nagatino"`
- `data-include-past="1"`
- `data-title="Турниры PadelHub"`
- `data-subtitle="Выбирайте турнир и записывайтесь через LK."`

Прямая витрина по ссылке/для iframe:

```text
https://example.com/api/tournaments/public/showcase?stationId=nagatino&limit=6&refreshMs=120000
```

Join-flow внутри виджета делает следующее:

- при первом заходе создает защищенную cookie-сессию с черновиком турнирных данных
- если пользователь не авторизован в LK, возвращает `AUTH_REQUIRED`, `authUrl` (на `TOURNAMENTS_PUBLIC_LK_AUTH_URL`) и `authCheckUrl`; встроенная форма телефона/SMS-кода в карточке не используется
- `authUrl` всегда содержит `returnUrl=<absolute_join_url>` и `source=tournament_join`; после логина в `lk_new` пользователь возвращается в этот `returnUrl`
- после возврата из `lk_new` виджет poll'ит `authCheckUrl` до тех пор, пока ответ не перестанет быть `AUTH_REQUIRED`
- телефон и профиль получает только из подтверждённой LK identity после возврата
- если для турнира задан `accessLevels` и уровень не определен, просит выбрать свой уровень
- если уровень подходит, записывает в турнир
- если уровень не подходит, предлагает оставить заявку в `waitlist`

Для headless-интеграции join-flow можно дергать как JSON:

```bash
curl "http://localhost:3000/api/tournaments/public/pervyy-turnir/join?format=json"
```

## Расписание ЦУП (нативный блок)

В админ-панели появился раздел `Расписание` (диспетчерская дня). Он работает с собственным API ЦУП и не обращается к Viva/Lunda. Доступ определяется правами:

- `schedule:read` — просмотр дня, истории и сводки;
- `schedule:write` — создание, изменение и перенос событий;
- `schedule:cancel` — отмена событий.

Права уже включены в каталог ролей. Для существующих ролей, сохранённых в MongoDB, выдайте их через редактор ролей; `SUPER_ADMIN` получает доступ автоматически.

API (префикс `/api`):

- `GET /admin/scheduling/day?date=YYYY-MM-DD&stationId=...` — корты, события, сводка и доступные действия;
- `POST /admin/scheduling/occurrences` — создать событие (требуется заголовок `Idempotency-Key`);
- `PATCH /admin/scheduling/occurrences/:id` — изменить/перенести событие (нужен `expectedVersion` и `Idempotency-Key`);
- `POST /admin/scheduling/occurrences/:id/cancel` — отменить событие (нужен `expectedVersion` и `Idempotency-Key`);
- `GET /admin/scheduling/occurrences/:id/events` — история изменений.

Конфликты по корту и времени проверяются на сервере (`409 SCHEDULE_RESOURCE_CONFLICT`), устаревшая версия — `409 SCHEDULE_VERSION_CONFLICT`. Запись события, аудит-событие и запись идемпотентности выполняются одной транзакцией MongoDB; конфликтные изменения по станции+дате сериализуются распределённой блокировкой в коллекции `cup_schedule_locks`. События и история хранятся в MongoDB-коллекциях `cup_schedule_occurrences`, `cup_schedule_events`, `cup_schedule_idempotency` (имена переопределяются переменными ниже). Разовый перенос схемы и backfill не требуются: коллекции создаются при первой записи, уникальность обеспечивается `_id`. Для пилота дополнительных индексов нет; перед ростом нагрузки рекомендуется добавить `{ stationId: 1, date: 1 }` для `occurrences`, `{ occurrenceId: 1, at: 1 }` для `events` и TTL-политику для событий/идемпотентности (идемпотентность ищется по `_id`).

Переменные окружения:

- `SCHEDULING_MONGODB_URI` / `SCHEDULING_MONGODB_DB` — отдельные URI/БД (по умолчанию `MONGODB_URI` / `MONGODB_DB` или `dialog`);
- `SCHEDULING_MEMORY_STORE=true` — локальный in-memory режим для разработки/предпросмотра без MongoDB (в production игнорируется);
- `SCHEDULING_OCCURRENCES_COLLECTION`, `SCHEDULING_EVENTS_COLLECTION`, `SCHEDULING_IDEMPOTENCY_COLLECTION`, `SCHEDULING_LOCKS_COLLECTION` — имена коллекций (по умолчанию `cup_schedule_*`);
- `SCHEDULING_MONGODB_URI` и `MONGODB_URI` не заданы в production — API расписания отвечает `503`;
- `SCHEDULING_COURTS_JSON` — JSON-массив кортов `[{ "id": "court-1", "name": "Корт №1", "number": 1 }]`;
- `SCHEDULING_COURTS_BY_STATION_JSON` — JSON-объект `{ "Lyubertsy": [...] }` для кортов конкретной станции;
- `SCHEDULING_STATIONS_JSON` — JSON-массив станций `[{ "id": "Lyubertsy", "name": "Люберцы" }]`;
- `SCHEDULING_DEFAULT_STATION` — станция по умолчанию для пользователя без ограничения по станциям (по умолчанию `Terehovo`);
- `SCHEDULING_WORKDAY_START_HOUR`, `SCHEDULING_WORKDAY_END_HOUR` — границы рабочего дня для сетки (по умолчанию 8 и 23).

Локальная проверка: `npx ts-node test/scheduling.service.test.ts && node --test test/scheduling-admin-ui.test.mjs`.

## Аутентификация в MVP

Поддерживаются два режима:

- staff-пользователи (админка): логин через `POST /api/auth/login`, затем Bearer token/cookie
- тех. и клиентские интеграции: заголовки `x-user-*` (обратная совместимость)

Если `ADMIN_AUTH_ENABLED=true` и `ADMIN_AUTH_REQUIRE_STAFF_TOKEN=true`, staff-доступ
(`SUPER_ADMIN`, `MANAGER`, `SUPPORT`, `STATION_ADMIN`, `TOURNAMENT_MANAGER`, `GAME_MANAGER`)
разрешается только по токену.

Параметры staff-входа:

- login page: `GET /api/ui/admin/login`
- admin page: `GET /api/ui/admin` (без токена редиректит на login)
- `POST /api/auth/login`
- `POST /api/auth/logout`

Источник staff-учеток:

- если доступен `MONGODB_URI`, auth читает учетки из Mongo-коллекции `admin_users`
- если Mongo-коллекция пуста, но задан `ADMIN_AUTH_USERS_JSON`, вне production пользователи автоматически сидируются в Mongo при старте
- production startup никогда не сидирует пользователей или роли: при пустой коллекции `ADMIN_AUTH_USERS_JSON` используется только в памяти процесса, а постоянное заполнение выполняется отдельным явно подтверждённым действием
- если Mongo недоступен, используется `ADMIN_AUTH_USERS_JSON`

Dev fallback:

- если в Mongo нет учеток, `ADMIN_AUTH_USERS_JSON` пуст и `NODE_ENV != production`, создается временный пользователь:
  `login=admin`, `password=admin12345`
- в production при отсутствии учеток и в Mongo, и в `ADMIN_AUTH_USERS_JSON` приложение завершается с ошибкой запуска

Для обратной совместимости пользователь может передаваться заголовками:

- `x-user-id: <id>`
- `x-user-name: <display_name>` или `x-user-title: <display_name>` (опционально)
- `x-user-phone: <phone>` или `x-user-primary-phone: <phone>` (опционально, но нужен для автозаполнения join-flow)
- `x-user-level-label: <level>` или `x-user-level: <level>` (опционально; используется для проверки допуска по уровню)
- `x-user-subscriptions: <json_or_semicolon_list>` (опционально; JSON-массив абонементов или строка `Абонемент 1; Абонемент 2`)
- `x-user-roles: ROLE_1,ROLE_2` или `x-user-role: ROLE`
- `x-station-ids: station_1,station_2` или `x-station-id: station_1` (для ограничения доступа сотрудника по станциям)
- `x-connector-routes: MAX_ACADEMY_BOT,LK_ACADEMY_WEB_MESSENGER,PROMO_WEB_MESSENGER` или `x-connector-route: MAX_ACADEMY_BOT` (для ограничения доступа сотрудника по видам коннекторов; если заголовка нет, доступны все)

Для `project-fixed 6` контракт после авторизации для турнирного join-flow:

- обязательно передавать `x-user-id` и поддерживать возврат на `returnUrl`, который backend добавляет в `authUrl`
- рекомендуется передавать `x-user-phone`, `x-user-level-label`, `x-user-subscriptions` для бесшовного flow без ручного ввода
- как альтернатива headers можно передавать `Authorization: Bearer <token>`; backend сначала пытается валидировать Bearer/cookie, затем fallback на `x-user-*`

Подробная спецификация интеграции находится в [docs/project-fixed6-tournaments-auth-contract.md](/Users/zver/Desktop/ph-ab/docs/project-fixed6-tournaments-auth-contract.md).

Пример:

```bash
curl http://localhost:3000/api/games \
  -H "x-user-id: manager-1" \
  -H "x-user-roles: GAME_MANAGER"
```

## Основные endpoint'ы

- `GET /api/auth/me`
- `GET /api/auth/permissions`
- `GET /api/auth/config`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/games`
- `GET /api/games/:id`
- `GET /api/tournaments`
- `GET /api/tournaments/:id`
- `GET /api/messenger/threads`
- `GET /api/messenger/threads?connector=TG_BOT&stationId=station-msk-1`
- `GET /api/messenger/dialogs`
- `GET /api/messenger/dialogs/:dialogId`
- `GET /api/messenger/dialogs/:dialogId/messages`
- `POST /api/messenger/dialogs/:dialogId/messages`
- `POST /api/messenger/threads`
- `GET /api/messenger/threads/:threadId/messages`
- `POST /api/messenger/threads/:threadId/messages`
- `GET /api/messenger/web-push/config`
- `POST /api/messenger/web-push/subscriptions`
- `DELETE /api/messenger/web-push/subscriptions`
- `GET /api/messenger/threads/:threadId/response-metrics`
- `PATCH /api/messenger/threads/:threadId/close`
- `GET /api/messenger/connectors`
- `GET /api/messenger/connectors/:connector/stations`
- `GET /api/messenger/connectors/:connector/stations/:stationId/dialogs`
- `GET /api/messenger/settings`
- `GET /api/messenger/settings/viva`
- `PATCH /api/messenger/settings/viva`
- `GET /api/messenger/settings/stations`
- `POST /api/messenger/settings/stations`
- `PATCH /api/messenger/settings/stations/:stationId`
- `GET /api/messenger/settings/connectors`
- `POST /api/messenger/settings/connectors`
- `PATCH /api/messenger/settings/connectors/:connectorId`
- `GET /api/messenger/settings/access-rules`
- `POST /api/messenger/settings/access-rules`
- `PATCH /api/messenger/settings/access-rules/:ruleId`
- `POST /api/integrations/telegram/webhook`
- `GET /api/integrations/telegram/stations`
- `GET /api/integrations/telegram/outbox/pull?limit=20&leaseSec=30`
- `POST /api/integrations/telegram/outbox/:id/ack`
- `POST /api/integrations/telegram/outbox/:id/fail`
- `GET /api/integrations/telegram/outbox?limit=100`
- `GET /api/support/clients/resolve?connector=MAX_BOT&phone=79991234567`
- `POST /api/support/dialogs/events`
- `GET /api/support/analytics/dialogs?from=2026-03-01&to=2026-03-31` (выгрузка диалогов за период для `JSON/CSV`-экспорта в админке)
- `GET /api/support/debug/runtime` (staff-only диагностика runtime-состояния support persistence/connector registry)

Для UI-режима диалогов рекомендуется поток:
`GET /api/messenger/dialogs` -> `GET /api/messenger/dialogs/:dialogId/messages` по клику.
Маршруты `threads/*` сохранены для обратной совместимости.

Параметры чтения сообщений:
- `limit` (по умолчанию 100, максимум 500)
- `before` (ISO timestamp; возвращает сообщения строго раньше этого времени)
- `includeService` (`true|false`, по умолчанию `false`)

## Приставки трансляции в Питере

В ЦУП откройте «Настройки», «Станции» и «Системные ID и маршрутизация станции». В карточке «Питер» управляющий или суперадмин может сохранить два разных UUID либо очистить оба поля. Если другое окно изменило пару, перечитайте карточку перед повторным сохранением.

Настройки хранятся отдельной записью `_id: "Piter"` в коллекции `messenger_station_broadcast_settings`. Первая запись использует встроенный уникальный индекс `_id`. Перенос существующих данных и создание дополнительных индексов не нужны. Для проверки после записи перечитайте пару через авторизованный `GET /api/messenger/settings/stations/Piter/broadcast-targets`. Перед включением в ЛК1 опубликуйте серверную проекцию по инструкции ЛК1. При откате сначала остановите трансляции и восстановите предыдущую проекцию ЛК1. Запись ЦУП можно сохранить для повторного включения.

## Коннекторы мессенджера

Поддерживаемые маршруты:

- `TG_BOT`
- `MAX_BOT`
- `MAX_ACADEMY_BOT`
- `LK_WEB_MESSENGER`
- `LK_ACADEMY_WEB_MESSENGER`

Для каждого коннектора в `messenger/settings/connectors` теперь поддерживается поле `config`
(JSON-объект с runtime-настройками, редактируется во вкладке `Настройки`).

Базовые presets:

- `MAX_BOT`:
  `inboundEnabled`, `outboxEnabled`, `outboxPollIntervalMs`, `outboxPullLimit`,
  `outboxLeaseSec`, `requireIntegrationToken`, `normalizeStationAlias`,
  `allowedMessageKinds`
- `MAX_ACADEMY_BOT`:
  `inboundEnabled`, `outboxEnabled`, `outboxPollIntervalMs`, `outboxPullLimit`,
  `outboxLeaseSec`, `requireIntegrationToken`, `normalizeStationAlias`,
  `allowedMessageKinds`
- `LK_WEB_MESSENGER`:
  `inboundEnabled`, `widgetEnabled`, `ingestPath`, `sourceTag`,
  `syncFromMongoEnabled`, `syncIntervalMs`, `mapAuthorizedAsVerified`,
  `resolveStationAliasByName`
- `LK_ACADEMY_WEB_MESSENGER`:
  `inboundEnabled`, `widgetEnabled`, `ingestPath`, `sourceTag`,
  `syncFromMongoEnabled`, `syncIntervalMs`, `mapAuthorizedAsVerified`,
  `resolveStationAliasByName`

Можно сохранять и дополнительные custom-ключи в `config` для будущих коннекторов.

## План внедрения: Academy коннекторы

Новые route:

- `MAX_ACADEMY_BOT` (бот в MAX Академии будущего)
- `LK_ACADEMY_WEB_MESSENGER` (сообщения из ЛК Академии будущего)

Поддерживаемые alias (ingest `connector`/`channel`):

- `MAX_ACADEMY_BOT`, `MAX_ACADEMY`, `ACADEMY_MAX_BOT`, `AF_MAX_BOT`, `AB_MAX_BOT`
- `LK_ACADEMY_WEB_MESSENGER`, `LK_ACADEMY`, `ACADEMY_WEB`, `ACADEMY_LK`, `AF_LK`, `AB_LK`

## PROMO WEB-коннектор

Route и alias:

- `PROMO_WEB_MESSENGER`
- `PROMO_WEB`, `WEB_PROMO`, `PROMO_WIDGET`, `SITE_WIDGET`, `PROMO`

Для сайта/лендинга используется станция:

- `stationId = promo`
- `stationName = PROMO`

В access rules или `x-station-ids` доступ к PROMO задается как станция `promo`.
В админке и web-виджете для `PROMO_WEB_MESSENGER` поддерживаются фото-вложения (`attachments[]`, `type=IMAGE`, `url` как `https://...` или `data:image/...`).

Этап 1. Подготовка конфигурации (без клиентского трафика):

1. Обновить backend до версии с новыми route.
2. В `messenger/settings/connectors` создать 2 записи (`MAX_ACADEMY_BOT`, `LK_ACADEMY_WEB_MESSENGER`) с `isActive=false`.
3. Настроить access rules для staff ролей (read/write) на новые route и нужные станции.

Точка теста:

- `GET /api/messenger/settings/connectors` и `GET /api/support/connectors` возвращают новые route.
- Существующие `MAX_BOT`/`LK_WEB_MESSENGER` продолжают работать без изменений.

Этап 2. Inbound dry-run:

1. Отправлять тестовые события в `POST /api/support/dialogs/events` с новыми route.
2. Проверить создание диалога, нормализацию клиента/станции и отображение в админке.

Точка теста:

- Диалоги видны в разделе новых route.
- Поиск `GET /api/support/clients/resolve` корректно находит клиента по `connector + externalUserId`.

Этап 3. Outbox и доставка:

1. Включить `isActive=true` для `MAX_ACADEMY_BOT`.
2. Настроить polling `GET /api/support/outbox/pull?connector=MAX_ACADEMY_BOT`.
3. Для `LK_ACADEMY_WEB_MESSENGER` включить прием входящих из ЛК (через integration flow).

Точка теста:

- Ответ из админки (`POST /api/support/dialogs/:dialogId/reply`) создает outbox-команду в нужном route.
- `ack/fail` корректно меняют статус в outbox.

Этап 4. Canary rollout:

1. Включить новые коннекторы для 1-2 станций.
2. Мониторить 24 часа: количество непрочитанных, SLA первого ответа, долю `FAILED` outbox.
3. После стабильности включить остальные станции.

Точка теста:

- Нет роста ошибок ingest/outbox.
- Нет регрессий по текущим коннекторам (`MAX_BOT`, `LK_WEB_MESSENGER`, `TG_BOT`).

Rollback (быстрый):

1. Выключить `isActive` у `MAX_ACADEMY_BOT` и `LK_ACADEMY_WEB_MESSENGER`.
2. Остановить внешние poll/webhook потоки для новых route.
3. Старые route продолжают обслуживать трафик без миграций данных.

При создании диалога (`POST /api/messenger/threads`) обязательно передаются:

- `connector`
- `stationId`

Дополнительно можно передать `stationName`, `subject`, `assignedSupportId`, `aiMode`.

## AI-коннектор в мессенджере

AI-коннектор базово:

- классифицирует диалоги (`topic`)
- оценивает тональность (`sentiment`) и срочность (`urgency`)
- дает оценку качества обработки (`qualityScore`)
- генерирует подсказку сотруднику
- может отправлять автоответ клиенту (если включен `AUTO_REPLY`)

Режимы AI по диалогу:

- `DISABLED`
- `SUGGEST`
- `AUTO_REPLY`

По умолчанию диалог создается с `SUGGEST`. Для клиента режим фиксируется как `SUGGEST`,
изменение режима (`PATCH /ai-mode`) доступно только сотрудникам.

AI endpoint'ы:

- `GET /api/messenger/threads/:threadId/ai-insight`
- `POST /api/messenger/threads/:threadId/ai-analyze`
- `GET /api/messenger/threads/:threadId/ai-suggestions`
- `POST /api/messenger/threads/:threadId/ai-suggest`
- `GET /api/messenger/threads/:threadId/ai-mode`
- `PATCH /api/messenger/threads/:threadId/ai-mode`

## Telegram Connector (bridge)

Добавлен bridge-коннектор для Telegram:

- входящие из личного чата клиента -> `connector=TG_BOT`, тред по клиенту/станции
- сообщения клиента автоматически транслируются в station group chat
- ответы администратора из station group (reply) автоматически отправляются клиенту
- ответы администратора из web-панели по `TG_BOT` также уходят клиенту в Telegram
- для каждой станции формируется свой список диалогов в админке

Webhook endpoint:

- `POST /api/integrations/telegram/webhook`
- `GET /api/integrations/telegram/stations`
- `GET /api/integrations/telegram/outbox/pull`
- `POST /api/integrations/telegram/outbox/:id/ack`
- `POST /api/integrations/telegram/outbox/:id/fail`
- `GET /api/integrations/telegram/outbox`

Важно:

- для станций используется mapping `callback_key -> stationId -> groupChatId`
- по умолчанию в коде зашиты ключи из текущего flow (`yas`, `nagat`, `nagat_p`, `tereh`, `kuncev`, `festival`, `sochi`, `seleger`, `t-sbora`)
- при необходимости mapping можно полностью переопределить через `TELEGRAM_STATION_MAPPINGS` (JSON-массив)
- при `TELEGRAM_DELIVERY_MODE=outbox` исходящие сообщения не отправляются напрямую в Telegram API, а складываются в outbox для доставки через Node-RED

### Node-RED (рекомендуемый контур)

Inbound (Telegram -> Nest):

1. `telegram receiver` (или ваш текущий `Padel recive`)
2. `http request` -> `POST /api/integrations/telegram/webhook`
3. Передавать сырой `update` из Telegram как JSON body
4. Если включен секрет, передать заголовок `x-telegram-bot-api-secret-token`

Outbound (Nest outbox -> Telegram -> ack/fail):

1. `inject` (каждые 1-2 сек)
2. `http request` -> `GET /api/integrations/telegram/outbox/pull?limit=20&leaseSec=30`
3. `split` по `commands[]`
4. `switch` по `msg.payload.method`:
   - `sendMessage`
   - `answerCallbackQuery`
5. Для каждого метода `http request` к Telegram Bot API:
   - `POST https://api.telegram.org/bot<TOKEN>/sendMessage`
   - `POST https://api.telegram.org/bot<TOKEN>/answerCallbackQuery`
6. При успехе -> `POST /api/integrations/telegram/outbox/:id/ack`
7. При ошибке -> `POST /api/integrations/telegram/outbox/:id/fail` (можно `requeue=true`)

Для доставки входа через бота обязательно задайте `TELEGRAM_INTEGRATION_TOKEN` и передавайте его в заголовке. Для остальных сообщений заголовок нужен при настроенном токене.

- `x-integration-token: <token>`

## Viva CRM -> Support (через Node-RED)

Для входящих служебных событий из Viva CRM добавлен готовый flow:

- `node-red/phab-viva-inbound-flow.json`

Что делает flow:

- поднимает входящий webhook `POST /vivatest` в Node-RED
- принимает payload от Viva вида `{ phone, email, content, notificationType }`
- очищает `email: "null"`
- отправляет событие в `POST /api/support/dialogs/events`
- пишет сообщение в диалог как служебное (`direction=SYSTEM`, `kind=SYSTEM`)
- дополнительно включает `deliverToClient=true`, поэтому сообщение уходит клиенту штатно через `support outbox -> MAX bridge`
- использует `connector=MAX_BOT`, чтобы событие ложилось в MAX-контур клиента

Node-RED env vars:

- `PHAB_API_BASE=http://localhost:3000/api`
- `SUPPORT_INTEGRATION_TOKEN=<optional>`

Пример payload от Viva:

```json
{
  "phone": "79104303190",
  "email": "null",
  "content": "2515",
  "notificationType": "OTP"
}
```

Что будет отправлено из Node-RED в backend:

```json
{
  "connector": "MAX_BOT",
  "phone": "79104303190",
  "displayName": "Viva CRM",
  "direction": "SYSTEM",
  "kind": "SYSTEM",
  "deliverToClient": true,
  "text": "⬇️ код для входа в личный кабинет: 2515",
  "meta": {
    "source": "viva_crm"
  }
}
```

## Academy Future: Node-RED flow templates

Для шага подключения транспортного контура добавлены готовые flow-файлы:

- `node-red/max-academy-support-bridge-flow.json`
  - клон MAX bridge под `connector=MAX_ACADEMY_BOT`
  - webhook path: `POST /integrations/max-academy/webhook`
  - outbox polling: `/api/support/outbox/pull?connector=MAX_ACADEMY_BOT`
  - env: `SUPPORT_API_BASE_URL`, `SUPPORT_INTEGRATION_TOKEN`,
    `MAX_ACADEMY_BOT_WEBHOOK_SECRET`, `MAX_ACADEMY_BOT_ACCESS_TOKEN`
- `node-red/lk-academy-support-ingest-flow.json`
  - входящий webhook для ЛК Академии: `POST /integrations/lk-academy/webhook`
  - нормализация payload и запись в `POST /api/support/dialogs/events`
  - route события: `connector=LK_ACADEMY_WEB_MESSENGER`
  - env: `SUPPORT_API_BASE_URL`, `SUPPORT_INTEGRATION_TOKEN`

Рекомендованный порядок запуска:

1. Импортировать оба flow в Node-RED.
2. Задать env-переменные.
3. Прогнать тестовые payload в оба webhook path.
4. Проверить в backend:
   - `GET /api/support/connectors`
   - `GET /api/support/outbox/pull?connector=MAX_ACADEMY_BOT`

## Клиентский скачиваемый скрипт

Скрипт для сайта клиента лежит в репозитории:

- `client-sdk/phab-client-messenger.js`

Сервер отдает его через:

- `GET /api/client-script/messenger-widget.js` (вставка через `<script src=...>`)
- `GET /api/client-script/messenger-widget.download.js` (скачивание файла)
- `GET /api/client-script/messenger-push-sw.js` (service worker для web push)

Пример подключения на сайт:

```html
<script src="https://YOUR_DOMAIN/api/client-script/messenger-widget.js"></script>
<script>
  window.PHABMessengerWidget.init({
    apiBaseUrl: "https://YOUR_DOMAIN/api",
    connectorRoute: "LK_WEB_MESSENGER",
    clientId: "client-12345",
    pollIntervalMs: 5000,
    enableWebPush: true,
    // webPushServiceWorkerUrl: "/api/client-script/messenger-push-sw.js",
    stations: [
      { id: "station-msk-1", name: "Москва #1" },
      { id: "station-spb-1", name: "Санкт-Петербург #1" }
    ]
  });
</script>
```

Что делает скрипт:

- рендерит чат-виджет на сайте
- дает клиенту выбрать станцию
- создает диалог с коннектором из `connectorRoute` (по умолчанию `LK_WEB_MESSENGER`)
- отправляет и получает сообщения и фото
- сохраняет сессию диалога в `localStorage`
- регистрирует `service worker` и подписывает устройство на web push (если поддерживается браузером/доменом)

## Встраиваемый админ-скрипт (Tilda)

Админ-скрипт:

- `client-sdk/phab-admin-panel.js`

После `npm run build` копия доступна в:

- `dist/phab-admin-panel.js`
- `dist/client-sdk/phab-admin-panel.js`

Сервер отдает его через:

- `GET /api/client-script/admin-panel.js` (вставка через `<script src=...>`)
- `GET /api/client-script/admin-panel.download.js` (скачивание файла)

Текущие разделы в UI:

- `Переписка`
- `Игры`
- `Турниры`
- `Настройки` (станции, коннекторы, права доступа)

В ЦУПе на `padlhub.su` раздел **Настройки → Станции** использует этот served SDK и существующий
PadlHub Location Admin API. В редакторе станции фото рекомендательных карточек разделены на
«Игра», «Игра с тренером», «Тренировка» и «Турнир». Можно загрузить несколько JPEG/PNG/WebP,
просмотреть их, включить нужные варианты и удалить привязку. Общий лимит — 48 привязок на станцию;
один файл можно использовать в разных типах. Новое фото неактивно до выбора администратора.
Чтобы фото появилось в рекомендациях, станцию нужно опубликовать; черновик сохраняет настройки.
Галерея станции и фото рекомендаций остаются отдельными наборами.

Этот интерфейс требует API-контракт `recommendationPhotos` из
[LK2 PR #375](https://github.com/Z6v6e6r/lk2/pull/375). Сначала выпускается API с миграцией и
минимальными runtime-правами, затем этот SDK. Используются существующие
`PADLHUB_NOTIFICATION_API_BASE_URL` / `PADLHUB_NOTIFICATION_TENANT_KEY` и права
`locations.read/manage/publish`.
Файлы сохраняются через `/location-media`, а привязки — через versioned-сохранение выбранного
канонического UUID станции. Новых Mongo-коллекций, токенов или разрешений этот интерфейс не создаёт.
Проверка поведения без внешних сервисов: `node --test test/location-recommendation-photos-ui.test.mjs`.

### Блоки «Уведомления» и «Станции» без второй PadlHub-сессии

По умолчанию оба блока, как и раньше, требуют операторскую PadlHub-сессию (код по телефону или
вставленный admin-токен). Если в окружении ЦУПа задан `PADLHUB_ADMIN_DELEGATION_TOKEN` (тот же
секрет, что `CUP_ADMIN_DELEGATION_TOKEN` в PadlHub API), панель получает
`padlhubAdminProxyBaseUrl = /api/ui/padlhub-admin` и работает через серверный мост:

- браузер вызывает только `/api/ui/padlhub-admin/{tenantKey}/...` под обычной сессией ЦУПа
  (роль `SUPER_ADMIN`); карточка PadlHub-логина скрыта;
- ЦУП сам подписывает `Authorization: Bearer cupv1.<issuedAtMs>.<hmac>` (HMAC-SHA256 от
  `cupv1\n{tenantKey}\n{issuedAtMs}` на `PADLHUB_ADMIN_DELEGATION_TOKEN`), ставит
  `X-App-Platform: cup-admin`, сам генерирует `X-Correlation-ID` и передаёт наверх только явный
  список путей (`notifications/**`, `locations**`, `location-media`) и только для
  `PADLHUB_NOTIFICATION_TENANT_KEY`; секрет в браузер и в запрос не попадает;
- `Idempotency-Key` кампаний и сохранений станции пробрасывается как есть, а команда без него
  отклоняется до вызова PadlHub; из query пробрасываются только `limit`/`cursor`/`days`, тело
  загрузки станции ограничено (`PADLHUB_ADMIN_PROXY_MAX_MEDIA_BYTES`, по умолчанию 12 МиБ) и
  превышение даёт `413 PADLHUB_ADMIN_PROXY_MEDIA_TOO_LARGE`;
- `/session` реально спрашивает LK2 (capabilities), поэтому выключенный контур, ротация секрета или
  чужой tenant видны сразу, а не на первом действии оператора;
- без токена или базового URL мост не объявляется, панель остаётся в прежнем режиме, а маршруты
  отвечают `503 PADLHUB_ADMIN_PROXY_NOT_CONFIGURED`.

Внешний nginx перед ЦУПом обязан пропускать тело больше 1 МиБ (`client_max_body_size 20m` внутри
`location ^~ /api/`): стандартный лимит Ubuntu `1m` отвечает `413 text/html` ещё до ph-admin, и
до этой правки панель показывала его как `PadlHub Admin API: HTTP 413`, блокируя фото станций,
обложки и фото для витрины событий. Процедура, проба и rollback — `deploy/server-147/README.md`,
§3. Панель перед `location-media` сама уменьшает фото до 1600 px и отправляет WebP (JPEG, если
браузер не умеет WebP), держа тело не больше 6 МиБ, поэтому снимок 8–20 МБ не упирается в лимит
моста (12 МиБ) или LK2 (8 МиБ); если файл не декодируется или больше 25 МБ, оператор получает
понятную ошибку. Проверка: `node --test test/cup-station-photo-upload.test.mjs`.

Секрет живёт только в EnvironmentFile сервиса: в HTML-конфиг панели он не попадает.
Проверка: `npm run test:cup-admin-delegation`.

Пример подключения на Tilda:

```html
<div id="phab-admin-root"></div>
<script src="https://YOUR_DOMAIN/api/client-script/admin-panel.js"></script>
<script>
  window.PHABAdminPanel.init({
    mountSelector: "#phab-admin-root",
    apiBaseUrl: "https://YOUR_DOMAIN/api",
    userId: "superadmin-1",
    roles: ["SUPER_ADMIN"],
    stationIds: [],
    pollIntervalMs: 8000
  });
</script>
```

Для сотрудника станции:

```html
<script>
  window.PHABAdminPanel.init({
    mountSelector: "#phab-admin-root",
    apiBaseUrl: "https://YOUR_DOMAIN/api",
    userId: "station-admin-1",
    roles: ["STATION_ADMIN"],
    stationIds: ["station-msk-1"],
    connectorRoutes: ["MAX_ACADEMY_BOT", "LK_ACADEMY_WEB_MESSENGER", "PROMO_WEB_MESSENGER"]
  });
</script>
```

Пример PROMO-чата для Zero Block Tilda:

```html
<script src="https://YOUR_DOMAIN/api/client-script/messenger-widget.js"></script>
<script>
  window.PHABMessengerWidget.init({
    apiBaseUrl: "https://YOUR_DOMAIN/api",
    connectorRoute: "PROMO_WEB_MESSENGER",
    clientId: "promo-client-" + Math.random().toString(36).slice(2, 10),
    title: "PROMO",
    launcherText: "Написать",
    stations: [{ id: "promo", name: "PROMO" }]
  });
</script>
```

Если нужно быстро проверить UI локально без Tilda, открывайте:

- `GET /api/ui/admin`
- если включена auth-защита (`ADMIN_AUTH_ENABLED=true`): сначала `GET /api/ui/admin/login`

Эта страница автоматически подключает `admin-panel.js` и монтирует интерфейс.
# Coordinated-release compatibility

Dependency-bound features stay disabled until their own runtime acceptance:

- `SUPPORT_MAX_OUTBOX_MODE=legacy` (default) retains the existing poller/auth and
  durable `$set` transitions. Explicit receipt protocol/receipt fields are rejected,
  never downgraded. `receipt-v1` keeps strict token/protocol/Mongo fencing and
  insert-only enqueue. Unknown values fail startup. Legacy startup refuses any
  persisted MAX lease/receipt-v1 state; never switch back after v1 use. The configured
  MAX authority must pass a bounded primary/majority marker read; an unavailable
  authority or failed audit stops startup instead of selecting a fallback queue.
- `PHAB_LOCATION_PHOTOS_ENABLED=false` hides upload/activation and omits the new
  station-save field. A profile with existing photos cannot be silently saved
  while disabled. Enable only after LK2 migration0102, exact ACL and API acceptance.
- `PHAB_NOTIFICATION_SCENARIOS_ENABLED=false` makes no scenario calls while
  preserving existing notification channels/campaigns.
- `PHAB_COMMUNITY_POLICIES_ENABLED=false` hides the type editor and rejects policy
  mutations server-side; ordinary edits remain available. Enable only after all
  LK/worker/Node-RED consumers are compatible.

The three booleans accept only true/false (absent means false), validated before
startup. They do not grant permissions. Public UI config carries booleans only.
These defaults permit the CUP service update without activating LK/LK2/Node-RED
features, changing credentials, running migrations or sending real test messages.
They do not claim that those dependent features have been published.

Community policy activation is additionally default-deny per type through
`PHAB_COMMUNITY_POLICY_TYPES_ENABLED=STATION,LEAGUE`. Unknown/duplicate/empty
entries reject startup. The server enforces this allowlist; the UI shows only
allowed choices and keeps an existing disabled type read-only. Returning to
FRIENDS remains permitted under the existing role/station/CAS checks, even
when typed activation is disabled. Switching directly from a disabled typed
policy to another typed policy is rejected.

MAX receipt-v1 senders may report `failure={status:null,code:"local_deferred"}`
only when provider transport never started. The backend returns the command to
PENDING with bounded exponential backoff, restores its consumed claim attempt,
and records an independent admission-stage deferral. The same receipt remains
idempotent. Provider timeout/error or unknown delivery can never use this path.
Deploy this compatible backend before the matching rate-limited adapter; legacy
mode still rejects receipt-v1 fields.
