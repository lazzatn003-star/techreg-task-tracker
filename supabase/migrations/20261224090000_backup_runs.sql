SET lock_timeout = '5s';
-- =====================================================
-- TechReg Task Tracker — журнал резервных копий (ДЗ 35)
--
-- ТИП: АДДИТИВНАЯ. Новая таблица и новая функция; существующие
-- таблицы, права и данные не меняются.
-- СТАТУС: черновик. Проверена только локально.
-- Порядок: копия базы (techreg-test) -> рабочая база (владелец,
-- SQL Editor, ночью или после явного «да») -> код сайта.
--
-- Строку пишет скрипт бэкапа (владелец проекта, роль postgres) только
-- после того, как зашифрованный файл скопирован во второе место.
-- Приложению доступно одно: админ читает дату последней копии.
-- =====================================================

begin;

create table public.backup_runs (
  id          bigint      generated always as identity primary key,
  finished_at timestamptz not null default now(),
  -- unique: одна копия записывается только один раз (правило урока 5)
  file_name   text        not null unique,
  size_bytes  bigint      not null check (size_bytes > 0),
  sha256      text        not null check (sha256 ~ '^[0-9a-f]{64}$')
);

comment on table public.backup_runs is 'Успешные зашифрованные копии во втором месте; пишет только скрипт бэкапа';

-- Права Supabase по умолчанию дают новым объектам доступ ролям API — отзываем
revoke all on table public.backup_runs from public, anon, authenticated, service_role;
alter table public.backup_runs enable row level security;

-- Дата последней копии: только админу, только чтение
create function public.admin_last_backup()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null or not public.is_admin() then
    raise exception 'Только для администратора'
      using errcode = '42501';
  end if;

  return (select jsonb_build_object('finished_at', b.finished_at,
                                    'file_name', b.file_name,
                                    'size_bytes', b.size_bytes)
            from public.backup_runs b
           order by b.finished_at desc, b.id desc
           limit 1);
end;
$$;

revoke execute on function public.admin_last_backup() from public, anon, service_role;
grant execute on function public.admin_last_backup() to authenticated;

commit;

-- =====================================================
-- Откат (вручную, только при необходимости; теряется журнал копий,
-- сами файлы копий остаются):
--   begin;
--   drop function if exists public.admin_last_backup();
--   drop table if exists public.backup_runs;
--   commit;
-- =====================================================
