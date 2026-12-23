// Напоминания о сроках: SQL, который выполняет владелец (шаг 10 плана).
// Настоящее: PostgreSQL (PGlite), миграции проекта, файлы
// tests/regression/reminders_check.sql, supabase/schedule/*.sql и все блоки ```sql
// из docs/supabase-setup.md, шаг 9. ИМИТАЦИЯ: окружение Supabase, расширения
// pg_cron и pg_net, Vault. Сеть и рабочая база не нужны.
//
//   python -I docs/hard18/fetch_pglite.py        # 1 раз
//   node tests/reminders/test_owner_sql.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { PGlite } from '../../docs/hard18/vendor/pglite-0.5.13/dist/index.js';
import { SECRET_HEADER, MIN_SECRET_LENGTH } from '../../supabase/functions/send-reminders/handler.js';

const here = new URL('./', import.meta.url);
const read = (path) => readFileSync(new URL(path, here), 'utf8').replace(/\r\n/g, '\n');

const MIGRATIONS = {
  settings: '../../supabase/migrations/20261125090000_reminder_settings.sql',
  log: '../../supabase/migrations/20261125090100_reminder_log.sql',
  grant: '../../supabase/migrations/20261127090000_reminder_tasks_read.sql'
};
// Контрольные ошибки миграций и строка проверки, которая обязана дать FAIL
const BROKEN = {
  no_tasks_grant: 9, // миграция чтения задач не применена
  settings_no_key: 2,
  log_no_day_key: 3,
  settings_open_read: 4,
  settings_update_user_id: 7,
  log_service_writes: 10,
  log_claim_open: 11,
  log_no_sent_trigger: 12
};

async function createDb(broken) {
  const sources = { settings: read(MIGRATIONS.settings), log: read(MIGRATIONS.log) };
  if (broken && broken !== 'no_tasks_grant') {
    const patch = JSON.parse(read(`broken/${broken}.json`));
    for (const r of patch.replace) {
      const from = r.from.replace(/\r\n/g, '\n');
      const count = sources[r.file].split(from).length - 1;
      if (count !== 1) throw new Error(`${broken}: фрагмент найден ${count} раз(а), ожидался 1`);
      sources[r.file] = sources[r.file].replace(from, () => r.to);
    }
  }
  const db = new PGlite();
  await db.waitReady;
  await db.exec(read('../../docs/hard18/sql/000_supabase_test_stub.sql'));
  // Права по умолчанию — как в рабочей базе (проверено 27.11.2026)
  await db.exec(`
    alter role service_role bypassrls;
    alter default privileges in schema public grant truncate, references, trigger on tables to anon, authenticated, service_role;
  `);
  await db.exec(read('../../supabase/migrations/20261115120000_create_tasks.sql'));
  await db.exec(read('../../supabase/migrations/20261115160000_restore_update_deadline_grant.sql'));
  await db.exec(sources.settings);
  await db.exec(sources.log);
  if (broken !== 'no_tasks_grant') await db.exec(read(MIGRATIONS.grant));
  return db;
}

// Имитация pg_cron, pg_net и Vault с теми же именами и параметрами функций
const STUB = `
  create schema cron;
  create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text, active boolean not null default true);
  create table cron.job_run_details (jobid bigint, status text, return_message text, start_time timestamptz);
  create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
    $f$ insert into cron.job (jobname, schedule, command) values ($1, $2, $3)
        on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
        returning jobid $f$;
  create function cron.alter_job(job_id bigint, schedule text default null, command text default null,
      database text default null, username text default null, active boolean default null) returns void language plpgsql as
    $f$ begin
      if job_id is null then raise exception 'job not found'; end if;
      update cron.job j set active = coalesce(alter_job.active, j.active) where j.jobid = alter_job.job_id;
    end $f$;
  create schema net;
  create table net.requests (id bigserial, url text, headers jsonb, body jsonb, timeout_ms integer);
  create table net._http_response (id bigint, status_code integer, content text, timed_out boolean, error_msg text, created timestamptz);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
      headers jsonb default '{}', timeout_milliseconds integer default 2000) returns bigint language sql as
    $f$ insert into net.requests (url, headers, body, timeout_ms) values ($1, $4, $2, $5) returning id $f$;
  create schema vault;
  create table vault.decrypted_secrets (name text unique, decrypted_secret text);
`;

const lines = [];
let failed = 0;
function check(id, name, ok, detail) {
  if (!ok) failed++;
  lines.push(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${ok ? '' : ' — получено ' + JSON.stringify(detail).slice(0, 400)}`);
}
const attempt = async (db, sql) => {
  try {
    return { ok: true, results: await db.exec(sql) };
  } catch (error) {
    await db.exec('rollback').catch(() => {});
    return { ok: false, message: error.message };
  }
};

// ----- Проверка миграций -----
const CHECK_SQL = read('../regression/reminders_check.sql');
let db = await createDb();
let rows = (await db.query(CHECK_SQL)).rows;
check('P01', 'reminders_check.sql на применённых миграциях: 12 строк, все PASS',
  rows.length === 12 && rows.every((r) => r['итог'] === 'PASS'), rows.filter((r) => r['итог'] !== 'PASS'));
for (const [name, line] of Object.entries(BROKEN)) {
  const bad = await createDb(name);
  const badRows = (await bad.query(CHECK_SQL)).rows;
  const failedRows = badRows.filter((r) => r['итог'] === 'FAIL').map((r) => r.n);
  check(`C-${name}`, `контрольная ошибка миграции: строка ${line} даёт FAIL`, failedRows.includes(line), failedRows);
  await bad.close();
}

// ----- Расписание -----
// Расширений pg_cron и pg_net в PGlite нет: их объекты создаёт имитация
const SCHEDULE = read('../../supabase/schedule/send_reminders_schedule.sql');
const EXTENSIONS = ['create extension if not exists pg_cron;', 'create extension if not exists pg_net;'];
let schedule = SCHEDULE;
for (const line of EXTENSIONS) {
  if (schedule.split(line).length !== 2) throw new Error('не найдена строка: ' + line);
  schedule = schedule.replace(line, '');
}
await db.exec(STUB);
const jobs = async () => (await db.query('select jobname, schedule, active, command from cron.job')).rows;

let out = await attempt(db, schedule);
check('R01', 'без секрета в Vault — понятная ошибка, расписания нет',
  !out.ok && out.message.includes('reminders_cron_secret') && (await jobs()).length === 0, out);
await db.exec(`insert into vault.decrypted_secrets values ('reminders_cron_secret', '${'x'.repeat(MIN_SECRET_LENGTH - 1)}')`);
out = await attempt(db, schedule);
check('R02', 'секрет короче, чем принимает функция, — ошибка, расписания нет', !out.ok && (await jobs()).length === 0, out);

const SECRET = 'test-schedule-secret-0123456789';
await db.exec(`update vault.decrypted_secrets set decrypted_secret = '${SECRET}'`);
out = await attempt(db, schedule);
let job = await jobs();
check('R03', 'с секретом: одно расписание на 03:00 UTC, создано выключенным, запрос ещё не отправлен',
  out.ok && job.length === 1 && job[0].schedule === '0 3 * * *' && job[0].active === false &&
  (await db.query('select count(*)::int as n from net.requests')).rows[0].n === 0, { out, job });
check('R04', 'в тексте расписания нет значения секрета', !job[0].command.includes(SECRET) && !SCHEDULE.includes(SECRET), job[0].command);

const requestOk = (r) => r.url === 'https://gxqpululgxyvisccxilp.supabase.co/functions/v1/send-reminders' &&
  r.headers[SECRET_HEADER] === SECRET && r.timeout_ms >= 60000;
await db.exec(job[0].command);
let requests = (await db.query('select * from net.requests')).rows;
check('R05', 'команда расписания: адрес функции, заголовок x-cron-secret из Vault, ожидание не меньше минуты',
  requests.length === 1 && requestOk(requests[0]), requests);

const config = read('../../config.js');
check('R06', 'адрес проекта в расписании совпадает с config.js', config.includes('https://gxqpululgxyvisccxilp.supabase.co'), 'нет в config.js');

await db.exec('delete from net.requests');
out = await attempt(db, read('../../supabase/schedule/send_reminders_now.sql'));
requests = (await db.query('select * from net.requests')).rows;
check('R07', 'разовый запуск: один такой же запрос', out.ok && requests.length === 1 && requestOk(requests[0]), { out, requests });

await db.exec('update cron.job set active = true');
out = await attempt(db, schedule);
job = await jobs();
check('R08', 'повторный запуск файла расписания: второго нет, существующее снова выключено',
  out.ok && job.length === 1 && job[0].active === false, { out, job });

// ----- Блоки SQL из инструкции -----
const doc = read('../../docs/supabase-setup.md');
const start = doc.indexOf('## Шаг 9. Напоминания');
const end = doc.indexOf('## Что не делается автоматически');
const blocks = Array.from(doc.slice(start, end).matchAll(/```sql\n([\s\S]*?)```/g), (m) => m[1]);
const errors = [];
const states = [];
for (const block of blocks) {
  const result = await attempt(db, block);
  if (!result.ok) errors.push(result.message);
  if (block.includes('cron.alter_job')) states.push((await jobs())[0].active);
}
check('D01', 'все блоки SQL шага 9 выполняются без ошибок', start > 0 && end > start && blocks.length === 6 && errors.length === 0,
  { blocks: blocks.length, errors });
check('D02', '«Включить» и «Выключить» из инструкции меняют состояние расписания',
  JSON.stringify(states) === '[true,false]', states);
const migrationFiles = Array.from(doc.slice(start, end).matchAll(/`((?:supabase|tests)\/[\w/.-]+\.(?:sql|mjs))`/g), (m) => m[1]);
const missing = migrationFiles.filter((file) => { try { read('../../' + file); return false; } catch (error) { return true; } });
check('D03', 'файлы, названные в шаге 9, существуют', migrationFiles.length >= 6 && missing.length === 0, { migrationFiles, missing });

lines.push(`Итого: ${lines.length - failed} PASS, ${failed} FAIL`);
const text = lines.join('\n') + '\n';
process.stdout.write(text);
const results = new URL('./results/', import.meta.url);
mkdirSync(results, { recursive: true });
writeFileSync(new URL('owner_sql.txt', results), text);
process.exit(failed ? 1 : 0);
