-- =====================================================
-- TechReg Task Tracker — настройки напоминаний
--
-- Статус: проверена локально (PGlite, tests/reminders/test_db.mjs).
-- Применена в рабочей базе владельцем 27.11.2026.
-- Применять только владельцу (Supabase → SQL Editor, весь файл целиком).
--
-- Правило «одна строка настроек на пользователя» держит база:
-- user_id — первичный ключ. Двойное «Сохранить» и две вкладки
-- не создают вторую строку.
--
-- Сохранение из приложения: upsert с on conflict (user_id), поле
-- user_id в запросе НЕ передаётся (берётся из auth.uid()):
-- права менять user_id у пользователя нет.
--
-- Существующие таблицы и данные не меняются.
-- =====================================================

begin;

create table public.reminder_settings (
  user_id    uuid        not null default auth.uid()
                         references auth.users (id) on delete cascade,
  in_app     boolean     not null default true,
  email      boolean     not null default true,
  d3         boolean     not null default true,
  d1         boolean     not null default true,
  d0         boolean     not null default true,
  overdue    boolean     not null default true,
  updated_at timestamptz not null default now(),

  constraint reminder_settings_one_per_user primary key (user_id)
);

comment on table public.reminder_settings is 'Настройки напоминаний: одна строка на пользователя, доступ только владельцу (RLS)';

-- set_updated_at() создана миграцией 20261115120000
create trigger reminder_settings_set_updated_at
  before update on public.reminder_settings
  for each row
  execute function public.set_updated_at();

alter table public.reminder_settings enable row level security;

revoke all on table public.reminder_settings from anon;
revoke all on table public.reminder_settings from authenticated;
revoke all on table public.reminder_settings from service_role;

grant select, insert on table public.reminder_settings to authenticated;
grant update (in_app, email, d3, d1, d0, overdue) on table public.reminder_settings to authenticated;
-- Серверная рассылка только читает настройки
grant select on table public.reminder_settings to service_role;

create policy "reminder_settings_select_own" on public.reminder_settings for select
  to authenticated using ((select auth.uid()) = user_id);
create policy "reminder_settings_insert_own" on public.reminder_settings for insert
  to authenticated with check ((select auth.uid()) = user_id);
create policy "reminder_settings_update_own" on public.reminder_settings for update
  to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

commit;

-- =====================================================
-- Откат (вручную, только при необходимости; удаляет настройки):
--   begin;
--   drop table if exists public.reminder_settings;
--   commit;
-- =====================================================
