// Тренировка отката базы: последняя миграция 20261128090000 (статусы сводки).
// Выполняется ровно тот SQL отката, что записан в конце файла миграции.
// Среда: PGlite (настоящий PostgreSQL) + ИМИТАЦИЯ окружения Supabase.
// Рабочая база не используется, сеть не нужна. Все данные выдуманные.
//
//   node tests/db-rollback/test_rollback.mjs      # код выхода 1, если есть FAIL

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { PGlite } from '../../docs/hard18/vendor/pglite-0.5.13/dist/index.js';
import { USER_A, USER_B } from '../../docs/hard18/tests/harness.js';

const here = new URL('./', import.meta.url);
const read = path => readFileSync(new URL(path, here), 'utf8').replace(/\r\n/g, '\n');
const dir = '../../supabase/migrations/';
const LAST = '20261128090000_reminder_status_rules.sql';
const files = readdirSync(new URL(dir, here)).filter(f => f.endsWith('.sql')).sort();
if (files[files.length - 1] !== LAST) throw new Error('Появилась новая миграция: тренировка написана для ' + LAST);

// Откат из комментария в конце миграции: строки между «--   begin;» и «--   commit;»
function rollbackSql() {
  const lines = read(dir + LAST).split('\n');
  const from = lines.indexOf('--   begin;');
  const to = lines.indexOf('--   commit;');
  if (from < 0 || to < from) throw new Error('Не найден блок отката в миграции');
  const sql = lines.slice(from, to + 1).map(l => l.replace(/^--   /, '')).join('\n');
  // «claim_reminder: выполнить определение из 20261125090100 с create or replace»
  const old = read(dir + '20261125090100_reminder_log.sql')
    .match(/create function public\.claim_reminder[\s\S]*?\n\$\$;/)[0]
    .replace('create function', 'create or replace function');
  const marker = /-- claim_reminder: .*\n/;
  if (!marker.test(sql)) throw new Error('В откате нет строки про claim_reminder');
  return sql.replace(marker, () => old + '\n');
}

const db = new PGlite();
await db.waitReady;
await db.exec(read('../../docs/hard18/sql/000_supabase_test_stub.sql'));
await db.exec(`
  alter role service_role bypassrls;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`);
for (const f of files) {
  await db.exec(read(dir + f));
  await db.exec('reset role');
}

const query = async (sql, params) => (await db.query(sql, params || [])).rows;
await query('insert into auth.users (id, email) values ($1, $2), ($3, $4)', [USER_A, 'a@test.local', USER_B, 'b@test.local']);
await query("insert into public.tasks (user_id, title) values ($1, 'Выдуманная задача 1'), ($2, 'Выдуманная задача 2')", [USER_A, USER_B]);
await query('insert into public.reminder_settings (user_id, email) values ($1, true), ($2, false)', [USER_A, USER_B]);
await query('select public.claim_reminder($1, public.reminder_today(), 2)', [USER_A]);
await query('select public.finish_reminder($1, public.reminder_today(), true)', [USER_A]);

const data = async () => JSON.stringify({
  tasks: await query('select * from public.tasks order by title'),
  settings: await query('select * from public.reminder_settings order by user_id'),
  log: await query('select * from public.reminder_log order by user_id, sent_on')
});
const hasNew = async () => (await query(
  "select count(*)::int as n from pg_proc where proname in ('reminder_today', 'close_stale_reminders', 'reminder_log_check_transition')"
))[0].n;
// Бронь вчерашнего дня: новые правила отказывают, старые разрешают (проверка с отменой)
const claimsPast = async () => {
  await db.exec('begin');
  const r = await query("select public.claim_reminder($1, current_date - 3, 1) as ok", [USER_A]);
  await db.exec('rollback');
  return r[0].ok;
};
const run = async sql => {
  try { await db.exec(sql); return ''; } catch (e) { await db.exec('rollback'); return e.message; }
};

const lines = [];
let failed = 0;
const check = (id, name, pass, detail) => {
  if (!pass) failed += 1;
  lines.push(`${id}   ${pass ? 'PASS' : 'FAIL'} ${name}${pass || !detail ? '' : ' — ' + detail}`);
};

const before = await data();
check('B1', `Все миграции (${files.length}) применены: новые правила действуют`, await hasNew() === 3 && await claimsPast() === false);

let error = await run(rollbackSql());
check('B2', 'Откат из файла миграции выполнился без ошибок', error === '', error);
check('B3', 'После отката задачи, настройки и журнал не изменились', await data() === before);
check('B4', 'После отката действуют прежние правила: новых функций нет, прошлый день бронируется',
  await hasNew() === 0 && await claimsPast() === true);

error = await run(read(dir + LAST));
check('B5', 'Возврат: миграция применена повторно без ошибок', error === '', error);
check('B6', 'После возврата данные не изменились, новые правила снова действуют',
  await data() === before && await hasNew() === 3 && await claimsPast() === false);

// Оговорка из миграции: со строкой unknown откат не должен пройти и не должен ничего испортить
await query('select public.claim_reminder($1, public.reminder_today(), 1)', [USER_B]);
await query('update public.reminder_settings set email = true where user_id = $1', [USER_B]);
await query('select public.claim_reminder($1, public.reminder_today(), 1)', [USER_B]);
await query("update public.reminder_log set status = 'unknown' where user_id = $1", [USER_B]);
const withUnknown = await data();
error = await run(rollbackSql());
check('B7', 'Со строкой unknown откат отклоняется целиком: правила и данные прежние',
  /reminder_log_status_valid/.test(error) && await hasNew() === 3 && await data() === withUnknown, error || 'откат прошёл');

const text = [
  'Тренировка отката базы: ' + LAST,
  'Запуск: ' + new Date().toISOString(),
  'PostgreSQL (PGlite), локально; окружение Supabase имитировано. Рабочая база не менялась.',
  '',
  ...lines,
  '',
  `Итог: ${lines.length - failed} из ${lines.length} PASS`
].join('\n') + '\n';
writeFileSync(new URL('results.txt', here), text);
console.log(text);
process.exit(failed ? 1 : 0);
