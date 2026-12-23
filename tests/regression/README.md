# Регрессионный тест: право UPDATE на `tasks.deadline`

Проверяет миграцию `supabase/migrations/20261115160000_restore_update_deadline_grant.sql`.

## Проблема

В рабочей базе у роли `authenticated` нет права `UPDATE` на столбец `public.tasks.deadline`. Это показала проверка `prod_check.sql`: FAIL только для `deadline`. Форма редактирования отправляет `title`, `priority`, `deadline` и `status` одним PATCH, поэтому PostgreSQL отклоняет весь запрос (`42501`, HTTP 403). Строка не меняется, а приложение показывает «Нет доступа к этой задаче.». Смена только статуса галочкой при этом работает.

## Что проверяется

| Набор | Проверки |
|---|---|
| **R** — база в состоянии рабочей | R01–R03: проблема воспроизводится. R04–R09: после миграции добавлено ровно одно право, `prod_check.sql` весь PASS, правка своей задачи сохраняется. R10–R20: чужие задачи защищены, `user_id`, `created_at` и `local_id` менять нельзя, без входа менять нельзя. R21: повторный запуск миграции безопасен |
| **N** — новая база | Миграция 2 ничего не меняет поверх миграции 1, права совпадают с исправленной базой |
| **G** — защита от ошибок | Если есть лишнее право или RLS выключен, миграция прерывается и ничего не меняет |
| **Контроль** (`--control`) | Тот же тест без исправления обязан дать FAIL на R05, R06, R08, R09, R20, N03, G01, G02 |

## Среда

- Настоящие `cloud.js` проекта и supabase-js той версии, что подключена в `index.html`. Копия сверяется по sha384 из `index.html`.
- Настоящий PostgreSQL 18.6 (PGlite 0.5.13) с миграциями проекта.
- **Имитация:** окружение Supabase (роли и `auth.uid()`, файл `docs/hard18/sql/000_supabase_test_stub.sql`) и HTTP-слой PostgREST (функция `fetch` в `deadline_grant.html`).
- Сеть: только `127.0.0.1`. Рабочая база Supabase не используется.

Это локальный тест, а не проверка рабочей базы. На рабочей базе состояние проверяется только запросом на чтение `prod_check.sql` в SQL Editor.

## Запуск

Из корня репозитория (нужны Python 3 и Google Chrome):

```
python -I docs/hard18/fetch_pglite.py              # 1 раз: PGlite (~16 МБ), проверка SHA-256
python -I tests/regression/fetch_supabase_js.py    # 1 раз: supabase-js, проверка sha384 из index.html
python -I tests/regression/run_deadline_grant.py            # тест: код выхода 0 = все PASS
python -I tests/regression/run_deadline_grant.py --control  # контроль: код 0 = тест ловит отсутствие исправления
```

Результаты: `results/deadline_grant.txt` и `.json`, контроль — `results/deadline_grant-control.txt` и `.json`.

PGlite и имитация окружения лежат в `docs/hard18/` (ветка `hard18`). Если переносить тест в `main`, их нужно перенести тоже.

## Проверка ролей: `roles_check.sql`

Один SELECT только на чтение для рабочей базы после применения миграции `supabase/migrations/20261118100000_roles_admin.sql`: RLS и права на `profiles`, функции `is_admin` и `admin_list_tasks` (security definer, пустой `search_path`, кто может вызывать), триггер создания профиля, профили у всех пользователей, у `tasks` по-прежнему 4 политики, назначен ли админ. Запускает владелец в SQL Editor (`docs/supabase-setup.md`, шаг 8). Локально его выполняет тест 7 HARD №18 (T7.14).
