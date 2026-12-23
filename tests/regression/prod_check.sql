-- TechReg Task Tracker: проверка прав UPDATE для таблицы tasks.
-- ТОЛЬКО ЧТЕНИЕ: один SELECT по системным каталогам, данные и настройки не меняются.
-- Запуск: Supabase -> SQL Editor -> вставить -> Run. Ожидается PASS во всех строках.
select * from (
  select 1 as n, 'RLS включён для tasks' as "проверка",
         case when c.relrowsecurity then 'PASS' else 'FAIL' end as "итог", '' as "подробности"
  from pg_class c where c.oid = 'public.tasks'::regclass
  union all
  select 2, 'authenticated: SELECT на tasks',
         case when has_table_privilege('authenticated', 'public.tasks', 'SELECT') then 'PASS' else 'FAIL' end, ''
  union all
  select 3, 'authenticated: UPDATE столбца ' || col,
         case when has_column_privilege('authenticated', 'public.tasks', col, 'UPDATE') then 'PASS' else 'FAIL' end, ''
  from unnest(array['title', 'priority', 'deadline', 'status']) as col
  union all
  -- Рабочие периоды (миграция 20261116090000): право UPDATE на tasks.period_id.
  -- Строка выводится, только если столбец period_id есть: в базе без миграции периодов
  -- проверять нечего (has_column_privilege с несуществующим столбцом дал бы ошибку).
  select 3, 'authenticated: UPDATE столбца period_id (рабочие периоды)',
         case when has_column_privilege('authenticated', 'public.tasks', 'period_id', 'UPDATE') then 'PASS' else 'FAIL' end, ''
  from information_schema.columns
  where table_schema = 'public' and table_name = 'tasks' and column_name = 'period_id'
  union all
  select 4, 'Политика UPDATE для authenticated: using и with check = «auth.uid() = user_id»',
         case when count(*) filter (where p.permissive = 'PERMISSIVE'
                                      and p.qual like '%auth.uid()%user_id%'
                                      and p.with_check like '%auth.uid()%user_id%') >= 1
              then 'PASS' else 'FAIL' end,
         coalesce(string_agg(p.policyname || ' [' || p.permissive || '] using ' || coalesce(p.qual, '-')
                             || ' with check ' || coalesce(p.with_check, '-'), '; '), 'политик UPDATE нет')
  from pg_policies p
  where p.schemaname = 'public' and p.tablename = 'tasks' and p.cmd in ('UPDATE', 'ALL')
    and (p.roles @> array['authenticated']::name[] or p.roles @> array['public']::name[])
  union all
  select 5, 'Нет ограничивающих (RESTRICTIVE) политик UPDATE',
         case when count(*) = 0 then 'PASS' else 'FAIL' end,
         coalesce(string_agg(p.policyname, ', '), '')
  from pg_policies p
  where p.schemaname = 'public' and p.tablename = 'tasks' and p.cmd in ('UPDATE', 'ALL') and p.permissive = 'RESTRICTIVE'
  union all
  select 6, 'Триггеры tasks: только tasks_set_updated_at',
         case when count(*) filter (where t.tgname <> 'tasks_set_updated_at') = 0 then 'PASS' else 'FAIL' end,
         coalesce(string_agg(t.tgname || ' -> ' || t.tgfoid::regproc::text, ', '), 'триггеров нет')
  from pg_trigger t where t.tgrelid = 'public.tasks'::regclass and not t.tgisinternal
  union all
  -- Лишняя разрешающая политика (например, using (true)) объединяется с
  -- правильной через OR и открывает чужие строки — см. HARD №18, t3d.
  select 7, 'У tasks ровно 4 политики: tasks_select_own, tasks_insert_own, tasks_update_own, tasks_delete_own',
         case when count(*) = 4 and count(*) filter (where p.policyname in
                ('tasks_select_own', 'tasks_insert_own', 'tasks_update_own', 'tasks_delete_own')) = 4
              then 'PASS' else 'FAIL' end,
         coalesce(string_agg(p.policyname || ' (' || p.cmd || ')', ', '), 'политик нет')
  from pg_policies p where p.schemaname = 'public' and p.tablename = 'tasks'
) r order by n, "проверка";
