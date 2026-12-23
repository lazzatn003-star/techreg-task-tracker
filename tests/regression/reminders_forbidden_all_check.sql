-- TechReg Task Tracker: разрешённые и запрещённые переходы сводки на рабочей базе.
--
-- ДАННЫЕ НЕ МЕНЯЮТСЯ. Каждая попытка и каждая подготовленная строка
-- отменяются сразу (вложенный блок с откатом). В конце журнал и настройки
-- сравниваются с тем, что было до проверок: при любом различии весь запуск
-- завершается ошибкой и отменяется целиком. Писем скрипт не отправляет.
-- Функции создаются во временной схеме pg_temp и исчезают вместе с сеансом.
-- Адреса и названия задач не читаются.
--
-- Локальная проверка самого скрипта, в том числе на сломанных правилах:
--   node tests/status/test_owner_checks.mjs
-- Запуск: Supabase -> SQL Editor -> вставить весь файл -> Run.
-- Ожидается: во всех строках PASS.

-- Состояние строки журнала: статус или «нет записи»
create or replace function pg_temp.state(p_user uuid, p_date date)
returns text language sql as $$
  select coalesce((select l.status from public.reminder_log l
                   where l.user_id = p_user and l.sent_on = p_date), 'нет записи')
$$;

-- Строка в нужном статусе, только разрешённым путём: sending, затем переход
create or replace function pg_temp.put(p_user uuid, p_date date, p_status text, p_age integer default 0)
returns void language plpgsql as $$
begin
  insert into public.reminder_log (user_id, sent_on, task_count, status, updated_at)
  values (p_user, p_date, 2, 'sending', now() - make_interval(mins => p_age));
  if p_status <> 'sending' then
    update public.reminder_log set status = p_status where user_id = p_user and sent_on = p_date;
  end if;
end $$;

-- Одна попытка: «ответ→статус после неё». Всё, что она изменила, отменяется
create or replace function pg_temp.attempt(p_sql text, p_user uuid, p_date date)
returns text language plpgsql as $$
declare
  v_answer text;
  v_state text;
begin
  begin
    execute p_sql into v_answer;
    v_state := pg_temp.state(p_user, p_date);
    raise exception using errcode = 'ZZ999', message = 'отмена попытки';
  exception
    when sqlstate 'ZZ999' then null;
    when others then
      v_answer := sqlstate;
      v_state := pg_temp.state(p_user, p_date);
  end;
  return case v_answer when 'true' then 'да' when 'false' then 'нет'
         else coalesce(v_answer, 'нет строк') end || '→' || v_state;
end $$;

create or replace function pg_temp.reminder_forbidden_check()
returns table (id text, checked text, answer text, result text)
language plpgsql as $$
declare
  v_today date := public.reminder_today();
  v_old date := date '2000-01-01';
  v_user uuid;
  v_other uuid;
  v_before text;
  v_after text;
  v_rows bigint;
  v_total integer := 0;
  v_passed integer := 0;
  a text[];
  v_ids text[] := '{}';
  v_status text;
  v_from text;
  v_to text;
  v_got text;
  v_sql text;
  v_done integer := 0;
  v_wrong integer := 0;
  v_statuses text[] := array['sending', 'sent', 'failed', 'unknown'];
  c_none constant text := 'нет записи';

  -- вызовы функций рассылки и прямая запись
  v_claim text := 'select public.claim_reminder(%L, %L, 2)::text';
  v_finish text := 'select public.finish_reminder(%L, %L, %L, null)::text';
  v_stale text := 'select public.close_stale_reminders()::text';
  v_update text := 'update public.reminder_log set status = %L where user_id = %L and sent_on = %L returning ''записано''';
  v_insert text := 'insert into public.reminder_log (user_id, sent_on, task_count, status) values (%L, %L, 2, %L) returning ''записано''';
begin
  -- Пользователь без строк вчера, сегодня и завтра: настоящие строки не задеваются
  select u.id into v_user from auth.users u
   where not exists (select 1 from public.reminder_log l where l.user_id = u.id
                     and (l.sent_on between v_today - 2 and v_today + 1 or l.sent_on <= v_old + 5))
     and not exists (select 1 from public.reminder_settings s where s.user_id = u.id and not s.email)
   order by u.id limit 1;
  select u.id into v_other from auth.users u where u.id <> v_user order by u.id limit 1;
  if v_user is null or v_other is null then
    raise exception 'Нужен пользователь без сводок за последние дни и ещё один пользователь';
  end if;

  select count(*), md5(coalesce(string_agg(l::text, ',' order by l::text), '')) into v_rows, v_before
    from public.reminder_log l;
  select v_before || md5(coalesce(string_agg(s::text, ',' order by s::text), '')) into v_before
    from public.reminder_settings s;

  -- ===== Разрешённые переходы: база не отклоняет всё подряд =====
  id := 'T1'; checked := 'нет записи → sending: бронь на сегодня';
  a := array[pg_temp.attempt(format(v_claim, v_user, v_today), v_user, v_today)];
  answer := 'бронь ' || a[1];
  result := case when a[1] = 'да→sending' then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'T2, T3'; checked := 'sending → sent и sending → failed';
  begin
    perform pg_temp.put(v_user, v_today, 'sending');
    a := array[pg_temp.attempt(format(v_finish, v_user, v_today, true), v_user, v_today),
               pg_temp.attempt(format(v_finish, v_user, v_today, false), v_user, v_today)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := format('итог «ушло» %s; итог «сбой» %s', a[1], a[2]);
  result := case when a = array['да→sent', 'да→failed'] then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'T4'; checked := 'failed → sending: повтор в тот же день';
  begin
    perform pg_temp.put(v_user, v_today, 'failed');
    a := array[pg_temp.attempt(format(v_claim, v_user, v_today), v_user, v_today)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := 'бронь ' || a[1];
  result := case when a[1] = 'да→sending' then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'T5'; checked := 'зависшая 16 минут sending → unknown';
  begin
    perform pg_temp.put(v_user, v_old, 'sending', 16);
    a := array[pg_temp.attempt(v_stale, v_user, v_old)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := 'закрытие ' || a[1];
  result := case when a[1] = '1→unknown' then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'T6'; checked := 'свежая sending (14 минут) не закрывается';
  begin
    perform pg_temp.put(v_user, v_old, 'sending', 14);
    a := array[pg_temp.attempt(v_stale, v_user, v_old)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := 'закрытие ' || a[1];
  result := case when a[1] = '0→sending' then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  -- ===== Запрещённые переходы =====
  id := 'F1'; checked := 'sending: вторая бронь отклоняется';
  begin
    perform pg_temp.put(v_user, v_today, 'sending');
    a := array[pg_temp.attempt(format(v_claim, v_user, v_today), v_user, v_today)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := 'бронь ' || a[1];
  result := case when a[1] = 'нет→sending' then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  -- F2, F3: из конечных статусов никуда
  foreach v_status in array array['sent', 'unknown'] loop
    id := case v_status when 'sent' then 'F2' else 'F3' end;
    checked := format('из конечного %s никуда', v_status);
    begin
      perform pg_temp.put(v_user, v_today, v_status);
      a := array[pg_temp.attempt(format(v_claim, v_user, v_today), v_user, v_today),
                 pg_temp.attempt(format(v_finish, v_user, v_today, true), v_user, v_today),
                 pg_temp.attempt(format(v_finish, v_user, v_today, false), v_user, v_today),
                 pg_temp.attempt(v_stale, v_user, v_today)];
      foreach v_to in array v_statuses loop
        if v_to <> v_status then
          a := a || pg_temp.attempt(format(v_update, v_to, v_user, v_today), v_user, v_today);
        end if;
      end loop;
      raise exception using errcode = 'ZZ999';
    exception when sqlstate 'ZZ999' then null;
    end;
    answer := format('бронь %s; итоги %s, %s; закрытие %s; прямая запись %s',
                     a[1], a[2], a[3], a[4], array_to_string(a[5:7], ', '));
    result := case when a = array['нет→' || v_status, 'нет→' || v_status, 'нет→' || v_status, '0→' || v_status,
                                  '23514→' || v_status, '23514→' || v_status, '23514→' || v_status]
              then 'PASS' else 'FAIL' end;
    v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;
  end loop;

  id := 'F4'; checked := 'failed → sent или unknown без новой брони';
  begin
    perform pg_temp.put(v_user, v_today, 'failed');
    a := array[pg_temp.attempt(format(v_finish, v_user, v_today, true), v_user, v_today),
               pg_temp.attempt(format(v_update, 'sent', v_user, v_today), v_user, v_today),
               pg_temp.attempt(format(v_update, 'unknown', v_user, v_today), v_user, v_today)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := format('итог «ушло» %s; прямая запись %s, %s', a[1], a[2], a[3]);
  result := case when a = array['нет→failed', '23514→failed', '23514→failed'] then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'F5'; checked := 'новую запись нельзя начать с sent, failed, unknown';
  a := array[pg_temp.attempt(format(v_insert, v_user, v_old, 'sent'), v_user, v_old),
             pg_temp.attempt(format(v_insert, v_user, v_old, 'failed'), v_user, v_old),
             pg_temp.attempt(format(v_insert, v_user, v_old, 'unknown'), v_user, v_old)];
  answer := array_to_string(a, ', ');
  result := case when a = array_fill('23514→' || c_none, array[3]) then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'F6'; checked := 'вчерашняя failed не повторяется; бронь только на сегодня';
  begin
    perform pg_temp.put(v_user, v_today - 1, 'failed');
    a := array[pg_temp.attempt(format(v_claim, v_user, v_today - 1), v_user, v_today - 1),
               pg_temp.attempt(format(v_claim, v_user, v_today - 2), v_user, v_today - 2),
               pg_temp.attempt(format(v_claim, v_user, v_today + 1), v_user, v_today + 1)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := format('вчера %s; позавчера %s; завтра %s', a[1], a[2], a[3]);
  result := case when a = array['нет→failed', 'нет→' || c_none, 'нет→' || c_none] then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'F7'; checked := 'дату и получателя сводки менять нельзя';
  begin
    perform pg_temp.put(v_user, v_old, 'failed');
    v_sql := 'update public.reminder_log set status = ''sending'', %s where user_id = %L and sent_on = %L returning ''записано''';
    a := array[pg_temp.attempt(format(v_sql, format('sent_on = %L', v_old + 1), v_user, v_old), v_user, v_old),
               pg_temp.attempt(format(v_sql, format('user_id = %L', v_other), v_user, v_old), v_user, v_old)];
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := format('смена даты %s; смена получателя %s', a[1], a[2]);
  result := case when a = array['23514→failed', '23514→failed'] then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  id := 'R1'; checked := 'письма выключены → бронь отклоняется';
  begin
    insert into public.reminder_settings as s (user_id, email) values (v_user, false)
    on conflict (user_id) do update set email = false;
    a := array[pg_temp.attempt(format(v_claim, v_user, v_today), v_user, v_today)];
    perform pg_temp.put(v_user, v_today, 'failed');
    a := a || pg_temp.attempt(format(v_claim, v_user, v_today), v_user, v_today);
    raise exception using errcode = 'ZZ999';
  exception when sqlstate 'ZZ999' then null;
  end;
  answer := format('первая бронь %s; повтор после сбоя %s', a[1], a[2]);
  result := case when a = array['нет→' || c_none, 'нет→failed'] then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  -- M1: все пары «из → в» прямой записью; должны пройти только разрешённые
  id := 'M1'; checked := 'прямая запись: из 20 пар проходят только 5';
  foreach v_from in array array[c_none] || v_statuses loop
    foreach v_to in array v_statuses loop
      begin
        if v_from = c_none then
          v_got := pg_temp.attempt(format(v_insert, v_user, v_old, v_to), v_user, v_old);
        else
          perform pg_temp.put(v_user, v_old, v_from);
          v_got := pg_temp.attempt(format(v_update, v_to, v_user, v_old), v_user, v_old);
        end if;
        raise exception using errcode = 'ZZ999';
      exception when sqlstate 'ZZ999' then null;
      end;
      if v_got like 'записано%' then v_done := v_done + 1; end if;
      if (v_got like 'записано%') <> ((v_from || '→' || v_to) = any (array[
            c_none || '→sending', 'sending→sent', 'sending→failed', 'sending→unknown', 'failed→sending'])) then
        v_wrong := v_wrong + 1;
        v_ids := v_ids || (v_from || '→' || v_to);
      end if;
    end loop;
  end loop;
  answer := format('прошли %s из 20; расхождений с таблицей %s %s', v_done, v_wrong, array_to_string(v_ids, ', '));
  result := case when v_done = 5 and v_wrong = 0 then 'PASS' else 'FAIL' end;
  v_total := v_total + 1; v_passed := v_passed + (result = 'PASS')::integer; return next;

  -- Журнал и настройки те же, что до проверок; иначе отменяется весь запуск
  select md5(coalesce(string_agg(l::text, ',' order by l::text), '')) into v_after from public.reminder_log l;
  select v_after || md5(coalesce(string_agg(s::text, ',' order by s::text), '')) into v_after
    from public.reminder_settings s;
  if v_after <> v_before then
    raise exception 'Журнал или настройки изменились: весь запуск отменён';
  end if;
  id := 'Z'; checked := 'журнал и настройки после проверок не изменились';
  answer := format('строк в журнале до и после: %s', v_rows);
  result := 'PASS';
  v_total := v_total + 1; v_passed := v_passed + 1; return next;

  id := 'ИТОГ'; checked := format('рабочая база, %s по Астане', to_char((now() at time zone 'UTC') + interval '5 hours', 'DD.MM.YYYY HH24:MI'));
  answer := format('PASS %s из %s', v_passed, v_total);
  result := case when v_passed = v_total then 'PASS' else 'FAIL' end;
  return next;
end $$;

select id as "№", result as "Итог", checked as "Проверка", answer as "Ответ базы"
from pg_temp.reminder_forbidden_check();
