-- =====================================================
-- HARD №18 — ТОЛЬКО ДЛЯ ЛОКАЛЬНЫХ ТЕСТОВ В PGlite.
-- Минимальная ИМИТАЦИЯ окружения Supabase, без которой
-- миграции проекта не выполняются вне Supabase:
--   * роли anon, authenticated и service_role (как в Supabase);
--   * схема auth с таблицей users;
--   * функция auth.uid(), читающая id пользователя из
--     request.jwt.claims — так же, как в Supabase.
-- НЕ ПРИМЕНЯТЬ к рабочей базе: там всё это уже есть.
-- =====================================================

create role anon nologin;
create role authenticated nologin;
create role service_role nologin; -- роль серверных функций (Edge Functions)
create role supabase_auth_admin nologin; -- роль Supabase Auth (вызывает хуки)

create schema auth;

-- Поля как в auth.users Supabase (только нужные тестам)
create table auth.users (
  id                 uuid primary key,
  email              text,
  email_confirmed_at timestamptz,
  phone              text,
  phone_confirmed_at timestamptz
);
-- Номер уникален, как в Supabase (индекс users_phone_key в рабочем проекте)
create unique index users_phone_key on auth.users (phone);

-- Способы входа, которые ведёт Supabase Auth (Google и др.).
-- identity_data.email_verified — подтверждена ли почта у провайдера.
create table auth.identities (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users (id) on delete cascade,
  provider      text not null,
  provider_id   text not null,
  identity_data jsonb not null default '{}'::jsonb,
  unique (provider, provider_id)
);

-- Сессии Supabase Auth (нужные поля). Запись удаляется при выходе из аккаунта.
create table auth.sessions (
  id         uuid primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  not_after  timestamptz
);

-- Утверждения JWT целиком (как auth.jwt() в Supabase)
create function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')
  )::jsonb
$$;

create function auth.uid()
returns uuid
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
grant execute on function auth.jwt() to anon, authenticated;
grant usage on schema public to anon, authenticated, service_role;
