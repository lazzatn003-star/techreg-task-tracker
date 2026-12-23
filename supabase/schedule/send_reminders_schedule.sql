-- =====================================================
-- TechReg Task Tracker — расписание ежедневной рассылки
--
-- Это НЕ миграция: выполняет только владелец проекта, вручную
-- (Supabase -> SQL Editor, весь файл), по инструкции
-- docs/supabase-setup.md, шаг 9.
-- Статус: проверен локально с имитацией cron, net и Vault
-- (tests/reminders/test_owner_sql.mjs). Выполнен владельцем 27.11.2026.
--
-- До выполнения: в Vault есть секрет reminders_cron_secret с тем же
-- значением, что REMINDERS_CRON_SECRET у функции. Самого секрета
-- в этом файле нет и быть не должно.
--
-- Расписание создаётся ВЫКЛЮЧЕННЫМ. Время: 03:00 UTC = 08:00 по Астане.
-- Повторный запуск файла не создаёт второе расписание, но снова
-- выключает существующее.
-- =====================================================

begin;

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $check$
begin
  if not exists (select 1 from vault.decrypted_secrets
                 where name = 'reminders_cron_secret' and length(decrypted_secret) >= 16) then
    raise exception 'В Vault нет секрета reminders_cron_secret (не короче 16 символов). Сначала добавьте его.';
  end if;
end;
$check$;

select cron.schedule(
  'techreg-send-reminders',
  '0 3 * * *',
  $job$
  select net.http_post(
    url := 'https://gxqpululgxyvisccxilp.supabase.co/functions/v1/send-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'reminders_cron_secret')),
    body := '{}'::jsonb,
    -- по умолчанию pg_net ждёт ответ лишь несколько секунд
    timeout_milliseconds := 120000
  );
  $job$
);

select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'techreg-send-reminders'),
  active := false
);

commit;
