-- =====================================================
-- TechReg Task Tracker — роли «пользователь» и «админ» (EASY №16, шаг 3)
--
-- СТАТУС: ПРИМЕНЕНА к рабочей базе (проект gxqpululgxyvisccxilp) владельцем
-- 18.11.2026 в SQL Editor; админ назначен (README, «Роли»).
-- Проверена только локально: PGlite + имитация окружения Supabase
-- (docs/hard18/tests/test7_roles.js, tests/e2e/stand.html E30–E33).
-- Применяет владелец в Supabase SQL Editor.
--
-- Что могут роли:
--   * пользователь (user, по умолчанию) — как раньше: видит и меняет
--     только свои задачи (политики tasks_*_own не меняются);
--   * админ (admin) — то же самое со своими задачами и ДОПОЛНИТЕЛЬНО
--     читает задачи всех пользователей через функцию admin_list_tasks().
--     Только чтение: менять и удалять чужие задачи админ не может.
--
-- Почему функция, а не политика RLS «админ видит все tasks»:
--   приложение загружает личный список запросом без фильтра по user_id
--   (его ограничивает только RLS). С такой политикой в ЛИЧНЫЙ список
--   админа попали бы задачи всех пользователей, а кнопки «Изменить» и
--   «Удалить» у чужих задач молча не срабатывали бы. Поэтому политики
--   tasks остаются прежними (ровно 4, проверка 7 в prod_check.sql), а
--   чтение всех задач — отдельная функция с проверкой роли на сервере.
--
-- Кто назначает админа: только владелец проекта в SQL Editor
-- (update public.profiles set role = 'admin' ...). У ролей API
-- (anon, authenticated) нет прав insert/update/delete на profiles,
-- поэтому сделать себя админом из браузера нельзя.
--
-- Миграция не зависит от 20261116090000 (периоды) и 20261116120000
-- (WhatsApp) — в рабочей базе они не применены.
-- Одна транзакция; данные не удаляются. Повторный запуск прерывается
-- на create table («already exists») и ничего не меняет.
-- =====================================================

begin;

-- ----- 1. Профили: роль каждого пользователя -----
create table public.profiles (
  id         uuid        primary key references auth.users (id) on delete cascade,
  role       text        not null default 'user'
                         constraint profiles_role_valid check (role in ('user', 'admin')),
  created_at timestamptz not null default now()
);

comment on table public.profiles is 'Роль пользователя TechReg Task Tracker: user или admin. Меняет только владелец проекта (SQL Editor)';

-- Права Supabase по умолчанию дают новым таблицам в public все права
-- ролям API — отзываем их явно. Пользователь может только ЧИТАТЬ
-- свою строку (политика ниже); вставлять, менять и удалять — нельзя.
revoke all on table public.profiles from public;
revoke all on table public.profiles from anon;
revoke all on table public.profiles from authenticated;
grant select on table public.profiles to authenticated;

alter table public.profiles enable row level security;

create policy "profiles_select_own"
  on public.profiles for select
  to authenticated
  using ((select auth.uid()) = id);

-- ----- 2. Профиль создаётся автоматически при регистрации -----
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id) values (new.id)
  on conflict (id) do nothing;
  return new;
end;
$$;

-- Триггерную функцию никто не вызывает напрямую
revoke execute on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row
  execute function public.handle_new_user();

-- Профили для уже существующих пользователей (роль user)
insert into public.profiles (id)
select u.id from auth.users u
on conflict (id) do nothing;

-- ----- 3. Проверка роли на сервере -----
-- Сообщает только роль ТЕКУЩЕГО пользователя (auth.uid()).
create function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = (select auth.uid()) and p.role = 'admin'
  )
$$;

revoke execute on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- ----- 4. Все задачи всех пользователей — только для админа, только чтение -----
-- Не админу (и без входа) — ошибка 42501. Возвращает массив JSON:
-- [{ id, user_id, owner_email, title, priority, deadline, status,
--    created_at, updated_at }], новые сверху, не больше 1000 строк.
create function public.admin_list_tasks()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if (select auth.uid()) is null or not public.is_admin() then
    raise exception 'Только для администратора'
      using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc, x.id), '[]'::jsonb)
    into result
    from (
      select t.id, t.user_id, u.email as owner_email, t.title, t.priority,
             t.deadline, t.status, t.created_at, t.updated_at
        from public.tasks t
        left join auth.users u on u.id = t.user_id
       order by t.created_at desc, t.id
       limit 1000
    ) x;
  return result;
end;
$$;

revoke execute on function public.admin_list_tasks() from public, anon;
grant execute on function public.admin_list_tasks() to authenticated;

commit;

-- =====================================================
-- Откат (вручную, только при необходимости; роли будут потеряны,
-- задачи и пользователи не затрагиваются):
--   begin;
--   drop function if exists public.admin_list_tasks();
--   drop function if exists public.is_admin();
--   drop trigger if exists on_auth_user_created on auth.users;
--   drop function if exists public.handle_new_user();
--   drop table if exists public.profiles;
--   commit;
-- =====================================================
