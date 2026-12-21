# Реализация настроек и поддержки

[Сценарии и приёмка](../product/settings-support.md). В сравнении с выпуском 57 использованы существующие таблицы, роли и очередь. Новые переменные окружения и миграции не нужны.

## Навигация

- [reminders.mjs](../../src/learning/reminders.mjs) строит `settings` и `settings-course`. В [support.mjs](../../src/learning/support.mjs) действия `support-settings-data` и `support-settings-delete` отделены от `privacy` и от переходов с токеном задания.
- [legal.mjs](../../src/learning/legal.mjs) сохраняет корень `legal` или `legal-settings` при переходе по страницам. Для production используется только проверенный `legal-approved.json`. Отсутствие действующего комплекта не убирает вход. В [dialog.mjs](../../src/learning/dialog.mjs) тестовая проверка согласия по-прежнему предшествует обычным обработчикам.
- [owner.mjs](../../src/learning/owner.mjs) открывает `support-admin-list:0`. Счётчик учитывает чужие обращения со статусом `open` из доступных категорий. Проверки владельца, сотрудника и категории выполняются отдельно. Владелец получает только роль `support` в дополнение к ранее назначенным правам.

## Целостность ответа

`support_tickets` определяет автора, категорию и статус. `ticket_messages` хранит хронологию. Подтверждение в `learning_forms` привязано к сотруднику, обращению и записи `support_drafts`. Выход из формы, смена диалога, новое сообщение или изменение статуса после предпросмотра блокируют старое подтверждение. Запись ответа и постановка в очередь выполняются в одной транзакции.

Ключ `support-reply:<message_id>` связывает ответ с доставкой. Перед отправкой [app.mjs](../../src/learning/app.mjs) через `support.preparation` повторно проверяет полномочия, получателя и запрос удаления. В очередь, события и аудит попадают идентификаторы без текста переписки. Для проверки используйте тестовые аккаунты и заглушку Telegram.

## Проверка на Node 24

```sh
node --test test/settings-support.test.mjs test/learning-support.test.mjs test/learning-legal.test.mjs test/learning-app.test.mjs test/navigation-snapshot.test.mjs
node tools/architecture/cli.mjs check
```
