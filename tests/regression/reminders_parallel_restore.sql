-- TechReg Task Tracker: ВОССТАНОВЛЕНИЕ после проверки двух вкладок.
--
-- Сегодняшняя строка sending, которую забронировала вкладка 1, снова
-- становится failed обычной функцией итога отправки. Текст ошибки берётся из
-- предыдущей failed-строки того же получателя. Писем не отправляется.
-- Запускать только после того, как обе вкладки показали результат.

create or replace function pg_temp.parallel_restore()
returns table ("Статус сегодня" text, "Строк" bigint, "Ошибка как в прошлый раз" text)
language plpgsql as $$
declare
  v_today date := public.reminder_today();
  v_row record;
begin
  for v_row in
    select l.user_id,
           (select p.error from public.reminder_log p
             where p.user_id = l.user_id and p.sent_on < v_today and p.status = 'failed'
             order by p.sent_on desc limit 1) as old_error
      from public.reminder_log l
     where l.sent_on = v_today and l.status = 'sending'
  loop
    perform public.finish_reminder(v_row.user_id, v_today, false, v_row.old_error);
  end loop;
  return query
    select l.status, count(*),
           case when l.status <> 'failed' then '—'
                when bool_and(l.error is not distinct from (
                  select p.error from public.reminder_log p
                   where p.user_id = l.user_id and p.sent_on < v_today and p.status = 'failed'
                   order by p.sent_on desc limit 1)) then 'да' else 'нет' end
      from public.reminder_log l
     where l.sent_on = v_today
     group by l.status order by l.status;
end $$;

select * from pg_temp.parallel_restore();
