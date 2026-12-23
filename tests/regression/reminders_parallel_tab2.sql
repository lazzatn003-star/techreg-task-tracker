-- TechReg Task Tracker: два одновременных запроса брони на рабочей базе. ВКЛАДКА 2.
--
-- Запустить, ПОКА вкладка 1 ещё выполняется. Та же бронь той же строки:
-- запрос должен подождать первую вкладку и получить «нет».
-- PASS — ответ «нет» после ожидания от 2 секунд. «ПОВТОРИТЬ» — запросы не
-- пересеклись по времени: выполните восстановление и начните заново.

create or replace function pg_temp.parallel_second()
returns table ("Вкладка" text, "Соединение" integer, "Ответ брони" text, "Ждал, секунд" numeric,
               "Начало" text, "Конец" text, "Итог" text)
language plpgsql as $$
declare
  v_today date := public.reminder_today();
  v_user uuid;
  v_count integer;
  v_got boolean;
  v_start timestamptz;
  v_wait numeric;
begin
  -- Пока первая вкладка не завершилась, здесь строка ещё видна как failed
  select l.user_id, l.task_count into v_user, v_count from public.reminder_log l
   where l.sent_on = v_today and l.status <> 'sent' order by l.user_id limit 1;
  if v_user is null then
    raise exception 'За сегодня нет подходящей строки журнала';
  end if;
  v_start := clock_timestamp();
  v_got := public.claim_reminder(v_user, v_today, v_count);
  v_wait := round(extract(epoch from clock_timestamp() - v_start)::numeric, 1);
  return query select 'вторая'::text, pg_backend_pid(), case when v_got then 'да' else 'нет' end, v_wait,
    to_char((v_start at time zone 'UTC') + interval '5 hours', 'HH24:MI:SS'),
    to_char((clock_timestamp() at time zone 'UTC') + interval '5 hours', 'HH24:MI:SS'),
    case when v_got then 'FAIL: оба получили бронь'
         when v_wait >= 2 then 'PASS: база отклонила второй запрос'
         else 'ПОВТОРИТЬ: запросы не пересеклись' end;
end $$;

select * from pg_temp.parallel_second();
