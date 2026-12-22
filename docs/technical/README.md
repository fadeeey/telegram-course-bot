# Технический указатель

[Карта продукта](../product/README.md) · [Локальный запуск](../../README.md#локальный-запуск) · [Навигация бота](../ARCHITECTURE.md)

Это карта исходного кода. Различия с выпуском 57 описаны в [настройках и поддержке](settings-support.md) и [очереди напоминаний и оплате](reminders-payments.md). Точную версию среды сверяйте по подтверждённому выпуску и digest образа.

## От команды до данных

[Telegram](../../src/telegram.mjs) проверяет отправителя, разбирает команды, ссылки и кнопки. [Очередь обновлений](../../src/telegram-update-queue.mjs) сохраняет входящие события. [Приложение](../../src/learning/app.mjs) связывает обработчики, платёжный клиент и фоновые задачи. [Диалог](../../src/learning/dialog.mjs) обрабатывает регистрацию, повторные обновления и формы. [Хранилище](../../src/learning/store.mjs) открывает SQLite, управляет транзакциями и версионирует каталог. Дополнительные миграции находятся в модулях функций.

В таблице пути модулей даны относительно [src/learning](../../src/learning/), тестов — относительно [test](../../test/).

| Область | Код и данные | С чего начать проверку |
|---|---|---|
| Вход, бесплатный урок, тексты | `dialog.mjs`, `config.mjs`, `accounts`, `learning_address`, `events` | `learning-onboarding.test.mjs`, `learning-free-video.test.mjs` |
| Семья и доступ | `family.mjs`, `grants.mjs`, `enrollments`, `family_invites`, `family_requests` | `learning-family-roles.test.mjs`, `learning-grants.test.mjs` |
| Блоки, видео и PDF | `blocks.mjs`, `block_progress`, `learning_enrollment_catalogs`, [каталог](../../src/course-release.mjs), [медиа](../../src/release-media.mjs) | `learning-blocks.test.mjs`, [проверка PDF](../NOTES_STAGING.md) |
| Профиль, расписание, привычки и сводки | `profile.mjs`, `reminders.mjs`, `parent-notifications.mjs`, `outbox.mjs`, `participants`, `training_slots`, `notification_preferences` | `learning-reminders.test.mjs`, `learning-outbox.test.mjs`, [условия доставки](reminders-payments.md) |
| Счета и покупки | `store.mjs`, `payment-server.mjs`, `paykeeper.mjs`, `orders`, `payments`, `learning_provider_invoices` | `learning-paykeeper.test.mjs`, `learning-purchase.test.mjs`, [режимы и сверка](../PAYMENTS.md) |
| Владелец и коды | `owner.mjs`, `promo_codes`, `learning_owner_audit`. Сверять сохранённую сумму заказа и отдельные права владельца | `learning-owner.test.mjs`, `learning-amd-sports.test.mjs`, `learning-percent-promo.test.mjs` |
| Воронка и источники | `audience.mjs`, `owner-stats.mjs`, `traffic.mjs`, `learning_sources`, `accounts.source`, события и заказы | `learning-traffic.test.mjs`, `learning-app.test.mjs` |
| Документы, обращения и удаление | `legal.mjs`, `support.mjs`, `support_roles`, `support_tickets`, `deletion_requests` | `settings-support.test.mjs`, `learning-legal.test.mjs`, [проверки адресата](settings-support.md) |

### Примеры автоматических уведомлений

[Общие шаблоны](../../src/learning/notification-content.mjs) формируют текст и клавиатуру для доставки и для [примеров владельца](../../src/learning/notification-previews.mjs). При добавлении события проверьте, что его действительно планирует очередь, и учтите флаги среды. Для примеров используйте синтетические значения без чтения заказов и переписки. После проверки роли в `owner.mjs` остаются только видимые свойства кнопок и безопасное действие `owner:noop`. В `telegram.mjs` отдельное сообщение не заменяет меню. [Тест имитации Telegram](../../test/notification-previews.test.mjs) проверяет адресата, действия кнопок, состояние данных и условия показа.

## Среды и выпуск

1. Для локальной проверки используйте Node.js 24 и тестовые данные. Веб-демо в [server.mjs](../../src/server.mjs) запускается отдельно. Тесты Telegram используют подмену API. [Настройка локального бота](../LOCAL_DEVELOPMENT.md).
2. [Контракт](../../src/runtime/contract.mjs) проверяет среду, идентичность бота, режимы, каталоги и контрольные суммы файлов. Staging и production используют отдельные токены, базы и материалы. Симуляция и sandbox не подтверждают работу live. Требования к production описаны в [платёжной инструкции](../PAYMENTS.md#production-с-реальными-платежами).
3. [Checks](../../.github/workflows/checks.yml) проверяет PR. После push в main отдельная задача собирает и проверяет образ, затем публикует кандидата. Для совместимости проверяйте и миграции отдельных модулей, которые не входят в хеш одного `store.mjs`. На тестовой копии проверьте повторное открытие, целостность базы и сохранность заказов.
4. Публикация кандидата не запускает production. См. [интерфейс выпуска](../RUNTIME_OPERATIONS.md#интерфейс-rootless-выпуска), [отдельное подтверждение production](../RUNTIME_OPERATIONS.md#production-как-отдельный-rootless-project), [наблюдение и восстановление](../RUNTIME_OPERATIONS.md#наблюдение-и-восстановление). Образ, конфигурацию и набор материалов проверяют вместе.

### Выпуск и откат с родительской сводкой

[Манифест кандидата](../../tools/ops/create-candidate.mjs) вычисляет `schema.learning.sourceSha256` только по `src/learning/store.mjs`. При добавлении [прав доступа и миграций сводки](reminders-payments.md#доступ-к-родительской-сводке) этот хеш остался прежним. Для [подтверждения совместимости](../../tools/ops/rootless-host.mjs) каждого образа, включая образ отката, проверьте на изолированной копии базы следующее.

- После двух запусков `PRAGMA integrity_check` возвращает `ok`, `PRAGMA foreign_key_check` не возвращает строк. Сравните заказы, платежи, доступы и прогресс до и после. В `learning_migrations` проверьте `progress-sharing-1` и `parent-notifications-consent-1`.
- Проверьте прежнюю связанную пару без отдельного разрешения. У родителя остаётся библиотека без сводки и отметок. Старые задания `parent-progress` и `parent-report` не отправляются. Проверьте разрешение и отзыв с актуальным разделом 2 из внешнего комплекта. [Локальные тесты](../../test/progress-sharing.test.mjs) используют синтетические данные.
- При локальной проверке код `5a8b193` смог открыть обновлённую SQLite, но снова показал сводку без разрешения. Такой откат не сохраняет ограничение доступа. Перед возобновлением работы с пользователями используйте версию, в которой проверка разрешения действует и для просмотра, и для отправки.

## Локальные проверки

После установки зависимостей начните с `node --test test/learning-app.test.mjs` или профильного файла из таблицы. Для общей проверки выполните команды из корня проекта.

```sh
npm test
npm run architecture:check
git diff --check
```

[Архитектурные правила](../../src/architecture/contracts.mjs) и статическая карта помогают найти переходы. Для проверки реального маршрута вызовите обработчик в тесте и перейдите по возвращённой кнопке. Проверьте разрешённую роль, чужой аккаунт, повторное нажатие и отсутствие лишних отправок.
