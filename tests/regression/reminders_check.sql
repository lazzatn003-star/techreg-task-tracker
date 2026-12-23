-- TechReg Task Tracker: проверка миграций напоминаний
-- (20261125090000_reminder_settings, 20261125090100_reminder_log).
-- ТОЛЬКО ЧТЕНИЕ: один SELECT по системным каталогам, данные и настройки не меняются.
-- Запуск: Supabase -> SQL Editor -> вставить -> Run. Ожидается PASS во всех строках.
-- Если миграции не применены, запрос завершится ошибкой «relation ... does not exist».
select n, "проверка", case when ok then 'PASS' else 'FAIL' end as "итог" from (
  select 1 as n, 'RLS включён для reminder_settings и reminder_log' as "проверка",
         (select bool_and(relrowsecurity) from pg_class
          where oid in ('public.reminder_settings'::regclass, 'public.reminder_log'::regclass)) as ok
  union all
  select 2, 'Одна строка настроек на пользователя: первичный ключ (user_id)',
         coalesce((select pg_get_constraintdef(oid) from pg_constraint
                   where conrelid = 'public.reminder_settings'::regclass and contype = 'p') = 'PRIMARY KEY (user_id)', false)
  union all
  select 3, 'Одно письмо в сутки: первичный ключ (user_id, sent_on)',
         coalesce((select pg_get_constraintdef(oid) from pg_constraint
                   where conrelid = 'public.reminder_log'::regclass and contype = 'p') = 'PRIMARY KEY (user_id, sent_on)', false)
  union all
  select 4, 'Политики настроек: три, все только для своей строки (auth.uid() = user_id)',
         (select count(*) = 3 and bool_and(
                   coalesce(qual like '%auth.uid()%user_id%', true) and
                   coalesce(with_check like '%auth.uid()%user_id%', true))
          from pg_policies where schemaname = 'public' and tablename = 'reminder_settings')
  union all
  select 5, 'Журнал: политик нет (пользователи его не видят)',
         (select count(*) = 0 from pg_policies where schemaname = 'public' and tablename = 'reminder_log')
  union all
  select 6, 'anon: нет прав на настройки и журнал',
         not has_table_privilege('anon', 'public.reminder_settings', 'SELECT, INSERT, UPDATE, DELETE')
         and not has_any_column_privilege('anon', 'public.reminder_settings', 'SELECT, INSERT, UPDATE')
         and not has_table_privilege('anon', 'public.reminder_log', 'SELECT, INSERT, UPDATE, DELETE')
  union all
  select 7, 'authenticated: настройки читает и вставляет, меняет шесть полей, но не user_id и не удаляет',
         has_table_privilege('authenticated', 'public.reminder_settings', 'SELECT')
         and has_table_privilege('authenticated', 'public.reminder_settings', 'INSERT')
         and (select bool_and(has_column_privilege('authenticated', 'public.reminder_settings', c, 'UPDATE'))
              from unnest(array['in_app', 'email', 'd3', 'd1', 'd0', 'overdue']) as c)
         and not has_column_privilege('authenticated', 'public.reminder_settings', 'user_id', 'UPDATE')
         and not has_table_privilege('authenticated', 'public.reminder_settings', 'DELETE')
  union all
  select 8, 'authenticated: нет прав на журнал',
         not has_table_privilege('authenticated', 'public.reminder_log', 'SELECT, INSERT, UPDATE, DELETE')
  union all
  select 9, 'Сервер: читает задачи, настройки и журнал',
         has_table_privilege('service_role', 'public.tasks', 'SELECT')
         and has_table_privilege('service_role', 'public.reminder_settings', 'SELECT')
         and has_table_privilege('service_role', 'public.reminder_log', 'SELECT')
  union all
  select 10, 'Сервер: не пишет в журнал и настройки напрямую',
         not has_table_privilege('service_role', 'public.reminder_log', 'INSERT, UPDATE, DELETE, TRUNCATE')
         and not has_table_privilege('service_role', 'public.reminder_settings', 'INSERT, UPDATE, DELETE, TRUNCATE')
  union all
  select 11, 'claim_reminder и finish_reminder вызывает только сервер',
         (select bool_and(has_function_privilege('service_role', f, 'EXECUTE')
                          and not has_function_privilege('anon', f, 'EXECUTE')
                          and not has_function_privilege('authenticated', f, 'EXECUTE'))
          from unnest(array['public.claim_reminder(uuid, date, integer)',
                            'public.finish_reminder(uuid, date, boolean, text)']) as f)
  union all
  select 12, 'Отправленное не меняется: триггер reminder_log_keep_sent включён',
         exists (select 1 from pg_trigger where tgrelid = 'public.reminder_log'::regclass
                 and tgname = 'reminder_log_keep_sent' and tgenabled <> 'D')
) r order by n;
