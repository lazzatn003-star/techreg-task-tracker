-- =====================================================
-- TechReg Task Tracker — журнал ежедневных писем-сводок
--
-- Статус: проверена локально (PGlite, tests/reminders/test_db.mjs).
-- Применена в рабочей базе владельцем 27.11.2026. Применять только
-- владельцу, после миграции 20261125090000.
--
-- Правило «не больше одного письма в сутки на пользователя».
-- Одного уникального ключа мало: если строку писать ПОСЛЕ отправки,
-- два параллельных запуска оба отправят письмо, и ключ отклонит
-- только вторую запись. Поэтому:
--   1. claim_reminder() ДО отправки атомарно бронирует день
--      (insert ... on conflict по первичному ключу). Письмо
--      отправляется только при ответе true.
--   2. finish_reminder() записывает итог: sent или failed.
--   3. Повторная бронь возможна только из failed.
--   4. Строка sent не меняется (триггер); удалить строку или
--      записать в таблицу напрямую роли API не могут.
--
-- Строка, оставшаяся в sending (функция упала посреди отправки),
-- повторно НЕ бронируется: неизвестно, ушло ли письмо, а правило —
-- «не больше одного».
-- =====================================================

begin;

create table public.reminder_log (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  sent_on    date        not null,  -- дата по Астане
  task_count integer     not null
                         constraint reminder_log_has_tasks check (task_count > 0),
  status     text        not null
                         constraint reminder_log_status_valid
                         check (status in ('sending', 'sent', 'failed')),
  error      text,                  -- краткая причина, без ключей и текста письма
  updated_at timestamptz not null default now(),

  constraint reminder_log_one_per_day primary key (user_id, sent_on)
);

comment on table public.reminder_log is 'Журнал писем-сводок: не больше одной строки на пользователя в сутки';

-- ----- Отправленное остаётся отправленным -----
create function public.reminder_log_keep_sent()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status = 'sent' then
    raise exception 'Сводка за этот день уже отправлена, запись не меняется'
      using errcode = '23514';
  end if;
  new.updated_at = now();
  return new;
end;
$$;

revoke execute on function public.reminder_log_keep_sent() from public, anon, authenticated, service_role;

create trigger reminder_log_keep_sent
  before update on public.reminder_log
  for each row
  execute function public.reminder_log_keep_sent();

-- ----- Права: пользователи журнал не видят, сервер только читает -----
alter table public.reminder_log enable row level security;

revoke all on table public.reminder_log from anon;
revoke all on table public.reminder_log from authenticated;
revoke all on table public.reminder_log from service_role;
grant select on table public.reminder_log to service_role;

-- ----- Бронь дня: вызывать ДО отправки -----
create function public.claim_reminder(p_user_id uuid, p_sent_on date, p_task_count integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  insert into public.reminder_log as l (user_id, sent_on, task_count, status)
  values (p_user_id, p_sent_on, p_task_count, 'sending')
  on conflict (user_id, sent_on) do update
     set status = 'sending', task_count = excluded.task_count, error = null
   where l.status = 'failed';
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$$;

-- ----- Итог отправки: только для забронированной строки -----
create function public.finish_reminder(p_user_id uuid, p_sent_on date, p_ok boolean, p_error text default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  if p_ok is null then
    raise exception 'Не указан итог отправки' using errcode = '22023';
  end if;

  update public.reminder_log l
     set status = case when p_ok then 'sent' else 'failed' end,
         error  = case when p_ok then null else left(p_error, 200) end
   where l.user_id = p_user_id
     and l.sent_on = p_sent_on
     and l.status = 'sending';
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$$;

revoke execute on function public.claim_reminder(uuid, date, integer) from public, anon, authenticated;
revoke execute on function public.finish_reminder(uuid, date, boolean, text) from public, anon, authenticated;
grant execute on function public.claim_reminder(uuid, date, integer) to service_role;
grant execute on function public.finish_reminder(uuid, date, boolean, text) to service_role;

commit;

-- =====================================================
-- Откат (вручную, только при необходимости; удаляет журнал):
--   begin;
--   drop function if exists public.claim_reminder(uuid, date, integer);
--   drop function if exists public.finish_reminder(uuid, date, boolean, text);
--   drop table if exists public.reminder_log;
--   drop function if exists public.reminder_log_keep_sent();
--   commit;
-- =====================================================
