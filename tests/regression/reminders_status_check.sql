-- TechReg Task Tracker: проверка миграции переходов статусов
-- (20261128090000_reminder_status_rules).
-- ТОЛЬКО ЧТЕНИЕ: один SELECT по системным каталогам, данные и настройки не меняются.
-- Запуск: Supabase -> SQL Editor -> вставить -> Run. Ожидается PASS во всех строках.
select n, "проверка", case when ok then 'PASS' else 'FAIL' end as "итог" from (
  select 1 as n, 'Статусы: sending, sent, failed, unknown' as "проверка",
         coalesce((select pg_get_constraintdef(oid) like '%sending%sent%failed%unknown%' from pg_constraint
                   where conrelid = 'public.reminder_log'::regclass
                     and conname = 'reminder_log_status_valid'), false) as ok
  union all
  select 2, 'Триггер разрешённых переходов reminder_log_transitions включён',
         exists (select 1 from pg_trigger where tgrelid = 'public.reminder_log'::regclass
                 and tgname = 'reminder_log_transitions' and tgenabled <> 'D')
  union all
  select 3, 'Бронь: только на сегодня и не для отказавшихся от писем',
         coalesce((select prosrc like '%reminder_today()%' and prosrc like '%reminder_settings%' from pg_proc
                   where oid = to_regprocedure('public.claim_reminder(uuid, date, integer)')), false)
  union all
  select 4, 'Зависшие отправки закрывает только сервер',
         coalesce(has_function_privilege('service_role', to_regprocedure('public.close_stale_reminders()'), 'EXECUTE')
                  and not has_function_privilege('anon', to_regprocedure('public.close_stale_reminders()'), 'EXECUTE')
                  and not has_function_privilege('authenticated', to_regprocedure('public.close_stale_reminders()'), 'EXECUTE'),
                  false)
  union all
  select 5, 'Бронь и итог по-прежнему вызывает только сервер',
         (select bool_and(has_function_privilege('service_role', f, 'EXECUTE')
                          and not has_function_privilege('anon', f, 'EXECUTE')
                          and not has_function_privilege('authenticated', f, 'EXECUTE'))
          from unnest(array['public.claim_reminder(uuid, date, integer)',
                            'public.finish_reminder(uuid, date, boolean, text)']) as f)
) r order by n;
