-- TechReg Task Tracker: два одновременных запроса брони на рабочей базе. ВКЛАДКА 1.
--
-- МЕНЯЕТ ОДНУ СТРОКУ: сегодняшняя failed-сводка станет sending. Писем не
-- отправляется. После вкладки 2 обязательно выполнить
-- reminders_parallel_restore.sql — он вернёт failed и прежний текст ошибки.
--
-- Порядок: Run здесь -> в течение 40 секунд Run во вкладке 2.
-- Первый запрос бронирует день и 40 секунд не завершается.

create or replace function pg_temp.parallel_first()
returns table ("Вкладка" text, "Соединение" integer, "Ответ брони" text, "Начало" text, "Конец" text)
language plpgsql as $$
declare
  v_today date := public.reminder_today();
  v_user uuid;
  v_count integer;
  v_got boolean;
  v_start timestamptz := clock_timestamp();
begin
  select l.user_id, l.task_count into v_user, v_count from public.reminder_log l
   where l.sent_on = v_today and l.status = 'failed' order by l.user_id limit 1;
  if v_user is null then
    raise exception 'За сегодня нет строки failed: сначала выполните reminders_parallel_restore.sql';
  end if;
  v_got := public.claim_reminder(v_user, v_today, v_count);
  perform pg_sleep(40);
  return query select 'первая'::text, pg_backend_pid(), case when v_got then 'да' else 'нет' end,
    to_char((v_start at time zone 'UTC') + interval '5 hours', 'HH24:MI:SS'),
    to_char((clock_timestamp() at time zone 'UTC') + interval '5 hours', 'HH24:MI:SS');
end $$;

select * from pg_temp.parallel_first();
