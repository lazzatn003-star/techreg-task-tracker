-- =====================================================
-- TechReg Task Tracker — восстановление права UPDATE на tasks.deadline
--
-- Проблема: в рабочей базе у роли authenticated не оказалось права
-- UPDATE на столбец public.tasks.deadline (проверка prod_check.sql:
-- FAIL только для deadline). Форма редактирования отправляет title,
-- priority, deadline и status одним PATCH, поэтому PostgreSQL
-- отклоняет весь запрос (42501 permission denied for table tasks,
-- HTTP 403), а приложение показывает «Нет доступа к этой задаче.».
-- Смена только статуса (галочка) при этом работает.
--
-- Что делает: выдаёт ОДНО право — UPDATE столбца deadline роли
-- authenticated, как в 20261115120000_create_tasks.sql.
--
-- Чего НЕ делает: не меняет данные, RLS, политики, права anon и права
-- на остальные столбцы (id, user_id, local_id, created_at, updated_at).
-- Какие строки можно менять, по-прежнему решает политика
-- tasks_update_own: только свои (auth.uid() = user_id).
--
-- Повторный запуск безопасен (grant идемпотентен). На базе, где право
-- уже есть (новая установка по миграции 20261115120000), ничего не меняет.
-- Если права или политики отличаются от ожидаемых, проверки ниже
-- прерывают миграцию и транзакция откатывается целиком.
--
-- Регрессионный тест: tests/regression/ (README.md там же).
--
-- Откат:
--   revoke update (deadline) on table public.tasks from authenticated;
-- =====================================================

begin;

grant update (deadline) on table public.tasks to authenticated;

do $$
declare
  col text;
begin
  -- Форма редактирования должна иметь право менять все свои поля
  foreach col in array array['title', 'priority', 'deadline', 'status'] loop
    if not has_column_privilege('authenticated', 'public.tasks', col, 'UPDATE') then
      raise exception 'Нет права UPDATE на столбец % для authenticated', col;
    end if;
  end loop;

  -- Служебные столбцы менять нельзя (в том числе передать задачу другому)
  foreach col in array array['id', 'user_id', 'local_id', 'created_at', 'updated_at'] loop
    if has_column_privilege('authenticated', 'public.tasks', col, 'UPDATE') then
      raise exception 'Лишнее право UPDATE на столбец % для authenticated', col;
    end if;
  end loop;

  -- Без входа менять задачи нельзя
  if has_any_column_privilege('anon', 'public.tasks', 'UPDATE') then
    raise exception 'У anon есть право UPDATE на public.tasks';
  end if;

  -- RLS и политика «только свои задачи» на месте
  if not (select relrowsecurity from pg_class where oid = 'public.tasks'::regclass) then
    raise exception 'RLS для public.tasks выключен';
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'tasks' and policyname = 'tasks_update_own'
      and cmd = 'UPDATE' and permissive = 'PERMISSIVE'
      and roles @> array['authenticated']::name[]
      and qual like '%auth.uid()%user_id%'
      and with_check like '%auth.uid()%user_id%'
  ) then
    raise exception 'Политика tasks_update_own отсутствует или отличается от миграции 20261115120000';
  end if;
end
$$;

commit;
