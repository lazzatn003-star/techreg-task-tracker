-- TechReg Task Tracker: проверка ролей (миграция 20261118100000_roles_admin.sql).
-- ТОЛЬКО ЧТЕНИЕ: один SELECT по системным каталогам и таблицам, ничего не меняет.
-- Запуск: Supabase -> SQL Editor -> вставить -> Run. Ожидается PASS во всех строках.
-- Ошибка «relation "public.profiles" does not exist» — миграция ещё не применена.
-- Строка 10 даёт FAIL, пока админ не назначен.
select * from (
  select 1 as n, 'profiles: таблица есть, RLS включён' as "проверка",
         case when c.relrowsecurity then 'PASS' else 'FAIL' end as "итог", '' as "подробности"
  from pg_class c where c.oid = 'public.profiles'::regclass
  union all
  select 2, 'profiles: у authenticated только SELECT, у anon — ничего',
         case when count(*) filter (where g) = 1 and bool_or(g and r = 'authenticated' and p = 'SELECT') then 'PASS' else 'FAIL' end,
         coalesce(string_agg(r || ':' || p, ', ') filter (where g), 'прав нет')
  from (select r, p, has_table_privilege(r, 'public.profiles', p) g
          from unnest(array['anon', 'authenticated']) r,
               unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p) x
  union all
  select 3, 'profiles: ровно одна политика — SELECT своей строки (auth.uid() = id)',
         case when count(*) = 1 and bool_and(p.cmd = 'SELECT' and p.permissive = 'PERMISSIVE' and p.qual like '%auth.uid()%id%') then 'PASS' else 'FAIL' end,
         coalesce(string_agg(p.policyname || ' [' || p.cmd || '] using ' || coalesce(p.qual, '-'), '; '), 'политик нет')
  from pg_policies p where p.schemaname = 'public' and p.tablename = 'profiles'
  union all
  select 4, 'Роль ограничена значениями user и admin (check)',
         case when count(*) = 1 then 'PASS' else 'FAIL' end, coalesce(string_agg(pg_get_constraintdef(k.oid), '; '), '')
  from pg_constraint k where k.conrelid = 'public.profiles'::regclass and k.contype = 'c'
    and pg_get_constraintdef(k.oid) like '%user%admin%'
  union all
  select 5, 'Функции is_admin, admin_list_tasks, handle_new_user: security definer, search_path пустой',
         case when count(*) = 3 and bool_and(f.prosecdef and array_to_string(f.proconfig, ',') = 'search_path=""') then 'PASS' else 'FAIL' end,
         coalesce(string_agg(f.proname || ' secdef=' || f.prosecdef || ' ' || coalesce(array_to_string(f.proconfig, ','), 'без search_path'), '; '), 'функций нет')
  from pg_proc f
  where f.oid in (to_regprocedure('public.is_admin()'), to_regprocedure('public.admin_list_tasks()'), to_regprocedure('public.handle_new_user()'))
  union all
  select 6, 'Вызов функций: is_admin и admin_list_tasks — только authenticated; handle_new_user — никто из ролей API',
         case when has_function_privilege('authenticated', 'public.is_admin()', 'EXECUTE')
                and has_function_privilege('authenticated', 'public.admin_list_tasks()', 'EXECUTE')
                and not has_function_privilege('anon', 'public.is_admin()', 'EXECUTE')
                and not has_function_privilege('anon', 'public.admin_list_tasks()', 'EXECUTE')
                and not has_function_privilege('anon', 'public.handle_new_user()', 'EXECUTE')
                and not has_function_privilege('authenticated', 'public.handle_new_user()', 'EXECUTE')
              then 'PASS' else 'FAIL' end, ''
  union all
  select 7, 'Триггер on_auth_user_created на auth.users создаёт профиль',
         case when count(*) = 1 then 'PASS' else 'FAIL' end,
         coalesce(string_agg(t.tgname || ' -> ' || t.tgfoid::regproc::text, ', '), 'триггера нет')
  from pg_trigger t where t.tgrelid = 'auth.users'::regclass and t.tgname = 'on_auth_user_created' and not t.tgisinternal
  union all
  select 8, 'У каждого пользователя есть профиль',
         case when count(*) filter (where p.id is null) = 0 then 'PASS' else 'FAIL' end,
         'пользователей ' || count(*) || ', без профиля ' || count(*) filter (where p.id is null)
  from auth.users u left join public.profiles p on p.id = u.id
  union all
  -- Админ читает все задачи через функцию, а не через политику: личный список не смешивается
  select 9, 'У tasks по-прежнему ровно 4 политики «свои строки» (нет политики для админа)',
         case when count(*) = 4 and bool_and(p.policyname in ('tasks_select_own', 'tasks_insert_own', 'tasks_update_own', 'tasks_delete_own')) then 'PASS' else 'FAIL' end,
         coalesce(string_agg(p.policyname, ', ' order by p.policyname), 'политик нет')
  from pg_policies p where p.schemaname = 'public' and p.tablename = 'tasks'
  union all
  select 10, 'Назначен хотя бы один админ',
         case when count(*) >= 1 then 'PASS' else 'FAIL' end,
         'админов: ' || count(*) || coalesce(' (' || string_agg(u.email, ', ' order by u.email) || ')', '')
  from public.profiles p join auth.users u on u.id = p.id where p.role = 'admin'
) checks order by n;
