-- TechReg Task Tracker: база отклоняет запрещённый переход (F4: failed -> sent).
-- ОЖИДАЕТСЯ ОШИБКА 23514 «Запрещённый переход статуса сводки: failed -> sent».
-- Данные не меняются в любом случае: весь блок — одна операция. Если база
-- вдруг пропустит переход, блок сам завершится ошибкой и изменение отменится.
-- Запуск: Supabase -> SQL Editor -> вставить -> Run.
do $$
begin
  update public.reminder_log set status = 'sent'
   where status = 'failed' and sent_on = date '2026-11-28';

  raise exception 'ПРОВЕРКА НЕ ПРОЙДЕНА: переход не отклонён (изменение отменено)';
end $$;
