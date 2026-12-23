-- TechReg Task Tracker: сколько записей сейчас в каждом статусе (docs/status-table.md).
-- ТОЛЬКО ЧТЕНИЕ. Адреса и названия задач не выводятся.
-- Запуск: Supabase -> SQL Editor -> вставить -> Run.
with statuses(n, status) as (values (1, 'sending'), (2, 'sent'), (3, 'failed'), (4, 'unknown'))
select s.n, s.status as item,
       count(l.user_id)::int as rows,
       count(l.user_id) filter (where l.sent_on = (now() at time zone 'Asia/Almaty')::date)::int as today,
       coalesce(string_agg(to_char(l.sent_on, 'DD.MM') || ' задач ' || l.task_count
         || coalesce(' (' || l.error || ')', ''), '; ' order by l.sent_on), '') as details
from statuses s left join public.reminder_log l on l.status = s.status
group by s.n, s.status
union all
select 10, 'получают письма', count(*)::int, null, 'пользователи с email, письма не выключены'
from auth.users u left join public.reminder_settings s on s.user_id = u.id
where coalesce(u.email, '') <> '' and coalesce(s.email, true)
union all
select 11, 'отказались от писем', count(*)::int, null, ''
from public.reminder_settings where not email
union all
select 12, 'проверено (время Астаны)', null, null,
       to_char(now() at time zone 'Asia/Almaty', 'DD.MM.YYYY HH24:MI')
order by 1;
