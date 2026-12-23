# TechReg Task Tracker

Личный список задач: статический сайт (HTML, CSS, JavaScript без сборки) и Supabase (PostgreSQL, RLS).

Сайт: https://techreg-task-tracker.vercel.app

## Как вносить изменения

1. Один раз после клонирования: `git config core.hooksPath .githooks` (хук не даёт пушить в `main`).
2. Короткая ветка, коммит с явным перечислением файлов (без `git add -A`).
3. Pull request в `main`. Vercel делает превью, GitHub Actions проверяет типы и тесты.
4. Слияние только с зелёной проверкой.

Правила проекта и критерии готовности — в `CLAUDE.md`.

## Проверки

Нужны Node.js 22+, Python 3 и Google Chrome.

```
npm ci
npm run typecheck
python -I docs/hard18/fetch_pglite.py
python -I tests/regression/fetch_supabase_js.py
python -I tests/regression/fetch_pico.py
npm test
python -I tests/ui/run_ui_tests.py
```

Локальные тесты используют имитацию окружения Supabase и не обращаются к рабочей базе.

`CLAUDE.md` местами ссылается на внутренние отчёты, которые в этот репозиторий не входят.
