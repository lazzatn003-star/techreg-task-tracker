-- =====================================================
-- TechReg Task Tracker — разовый запуск рассылки
--
-- ВНИМАНИЕ: отправляет НАСТОЯЩИЕ письма всем, у кого сегодня есть что
-- напомнить и письма не выключены. Пока у отправителя нет своего домена,
-- Resend доставит письмо только на адрес владельца аккаунта Resend.
--
-- Выполняет владелец: Supabase -> SQL Editor (docs/supabase-setup.md, шаг 9).
-- Нужны расширение pg_net и секрет reminders_cron_secret в Vault
-- (их включает и проверяет send_reminders_schedule.sql).
-- Повторный запуск в тот же день не отправит уже отправленное письмо.
-- =====================================================

select net.http_post(
  url := 'https://gxqpululgxyvisccxilp.supabase.co/functions/v1/send-reminders',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'reminders_cron_secret')),
  body := '{}'::jsonb,
  timeout_milliseconds := 120000
) as request_id;
