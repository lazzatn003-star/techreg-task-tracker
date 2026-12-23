-- =====================================================
-- TechReg Task Tracker — переходы статусов сводки (задание 24)
--
-- Статус: проверена локально (tests/status/test_status.mjs, PostgreSQL 17;
-- tests/reminders/test_send.mjs). Применена в рабочей базе владельцем 28.11.2026.
-- Применять только владельцу (Supabase -> SQL Editor, весь файл),
-- после миграций 20261125090000, 20261125090100 и 20261127090000.
--
-- Таблица статусов — docs/status-table.md. Здесь код переходов,
-- которых не было:
--   1. sending -> unknown: строка, зависшая после падения функции,
--      закрывается, письмо не повторяется;
--   2. любая запись в журнал проходит только по разрешённому переходу,
--      даже прямым запросом в SQL Editor;
--   3. вчерашняя failed не повторяется: бронь только на сегодня;
--   4. отказавшийся от писем (email = false) не получает ни первую
--      попытку, ни повтор — это проверяет база, а не только функция.
--
-- Данные не меняются и не удаляются: расширяется список статусов,
-- добавляются две функции и триггер, заменяется claim_reminder
-- (права на неё сохраняются).
-- =====================================================

begin;

alter table public.reminder_log drop constraint reminder_log_status_valid;
alter table public.reminder_log add constraint reminder_log_status_valid
  check (status in ('sending', 'sent', 'failed', 'unknown'));

-- ----- «Сегодня» для рассылки: дата по Астане (UTC+5) -----
create function public.reminder_today()
returns date
language sql
stable
set search_path = ''
as $$
  select ((pg_catalog.now() at time zone 'UTC') + interval '5 hours')::date
$$;

revoke execute on function public.reminder_today() from public, anon, authenticated, service_role;

-- ----- Только разрешённые переходы -----
create function public.reminder_log_check_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'sending' then
      raise exception 'Запись журнала начинается только со статуса sending, получен %', new.status
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.user_id <> old.user_id or new.sent_on <> old.sent_on then
    raise exception 'Получателя и дату сводки менять нельзя'
      using errcode = '23514';
  end if;

  if not ((old.status = 'sending' and new.status in ('sent', 'failed', 'unknown'))
       or (old.status = 'failed' and new.status = 'sending')) then
    raise exception 'Запрещённый переход статуса сводки: % -> %', old.status, new.status
      using errcode = '23514';
  end if;

  new.updated_at = pg_catalog.now();
  return new;
end;
$$;

revoke execute on function public.reminder_log_check_transition() from public, anon, authenticated, service_role;

create trigger reminder_log_transitions
  before insert or update on public.reminder_log
  for each row
  execute function public.reminder_log_check_transition();

-- ----- Бронь дня: только сегодня и только для не отказавшихся -----
create or replace function public.claim_reminder(p_user_id uuid, p_sent_on date, p_task_count integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  -- Бронь только на сегодняшний день: вчерашняя failed окончательна
  if p_sent_on is distinct from public.reminder_today() then
    return false;
  end if;

  -- Отказавшийся от писем не возвращается в получатели
  if exists (select 1 from public.reminder_settings s
             where s.user_id = p_user_id and not s.email) then
    return false;
  end if;

  insert into public.reminder_log as l (user_id, sent_on, task_count, status)
  values (p_user_id, p_sent_on, p_task_count, 'sending')
  on conflict (user_id, sent_on) do update
     set status = 'sending', task_count = excluded.task_count, error = null
   where l.status = 'failed';
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$$;

-- ----- Зависшая отправка: sending -> unknown -----
-- Функция рассылки живёт не дольше нескольких минут, поэтому строка
-- sending старше 15 минут уже не получит итога. Письмо могло уйти,
-- поэтому повтора нет: unknown — конечный статус.
create function public.close_stale_reminders()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  update public.reminder_log l
     set status = 'unknown',
         error  = 'нет итога отправки: письмо могло уйти, повтора нет'
   where l.status = 'sending'
     and l.updated_at < pg_catalog.now() - interval '15 minutes';
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

revoke execute on function public.close_stale_reminders() from public, anon, authenticated;
grant execute on function public.close_stale_reminders() to service_role;

commit;

-- =====================================================
-- Откат (вручную, только при необходимости). Если уже есть строки
-- unknown, сначала решить, что с ними делать: старое ограничение
-- их не пропустит.
--   begin;
--   drop trigger if exists reminder_log_transitions on public.reminder_log;
--   drop function if exists public.reminder_log_check_transition();
--   drop function if exists public.close_stale_reminders();
--   -- claim_reminder: выполнить определение из 20261125090100 с create or replace
--   drop function if exists public.reminder_today();
--   alter table public.reminder_log drop constraint reminder_log_status_valid;
--   alter table public.reminder_log add constraint reminder_log_status_valid
--     check (status in ('sending', 'sent', 'failed'));
--   commit;
-- =====================================================
