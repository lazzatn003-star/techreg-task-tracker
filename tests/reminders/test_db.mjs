// Напоминания о сроках: правила в базе (шаги 5 и 7 плана, задание 23).
// Среда: PGlite (настоящий PostgreSQL) + ИМИТАЦИЯ окружения Supabase.
// Рабочая база не используется, сеть не нужна.
// PGlite — одно соединение: «параллельные запуски» здесь идут по очереди.
// Настоящую одновременность держит первичный ключ + insert ... on conflict.
//
//   python -I docs/hard18/fetch_pglite.py     # 1 раз
//   node tests/reminders/test_db.mjs          # все варианты: correct и контрольные ошибки
//   node tests/reminders/test_db.mjs correct  # один вариант

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '../../docs/hard18/vendor/pglite-0.5.13/dist/index.js';
import {
  asUser, asAnon, asAdmin, asService, attempt, createReport, USER_A, USER_B, USER_C
} from '../../docs/hard18/tests/harness.js';

const here = new URL('./', import.meta.url);
const read = path => readFileSync(new URL(path, here), 'utf8').replace(/\r\n/g, '\n');

const MIGRATIONS = {
  settings: '../../supabase/migrations/20261125090000_reminder_settings.sql',
  log: '../../supabase/migrations/20261125090100_reminder_log.sql'
};

// Контрольная ошибка: точная замена фрагмента; не найден ровно один раз — запуск прерывается.
function applyBreak(sources, patch) {
  for (const r of patch.replace) {
    const sql = sources[r.file];
    const from = r.from.replace(/\r\n/g, '\n');
    const count = sql.split(from).length - 1;
    if (count !== 1) {
      throw new Error(`Контрольная ошибка «${patch.title}»: фрагмент найден ${count} раз(а), ожидался 1`);
    }
    sources[r.file] = sql.replace(from, () => r.to);
  }
}

async function createDb(patch) {
  const sources = { settings: read(MIGRATIONS.settings), log: read(MIGRATIONS.log) };
  if (patch) applyBreak(sources, patch);
  const db = new PGlite();
  await db.waitReady;
  await db.exec(read('../../docs/hard18/sql/000_supabase_test_stub.sql'));
  // Как в Supabase: service_role обходит RLS, а новые объекты public сразу получают
  // все права у ролей API — поэтому revoke в миграциях проверяется по-настоящему.
  await db.exec(`
    alter role service_role bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  await db.exec(read('../../supabase/migrations/20261115120000_create_tasks.sql'));
  await db.exec(read('../../supabase/migrations/20261115160000_restore_update_deadline_grant.sql'));
  await db.exec(sources.settings);
  await db.exec(sources.log);
  await asAdmin(db);
  await db.query('insert into auth.users (id, email) values ($1, $2), ($3, $4), ($5, $6)',
    [USER_A, 'a@test.local', USER_B, 'b@test.local', USER_C, 'c@test.local']);
  return db;
}

async function runChecks(db, report) {
  const check = report.check;
  const one = async (sql, params) => (await db.query(sql, params || [])).rows[0];
  const settingsCount = async user => {
    await asAdmin(db);
    return (await one('select count(*)::int as n from public.reminder_settings where user_id = $1', [user])).n;
  };

  // ---------- Настройки: одна строка на пользователя ----------
  await asUser(db, USER_A);
  let r = await attempt(db, 'insert into public.reminder_settings default values returning *');
  check('S1', 'Первая строка настроек создаётся, всё включено по умолчанию',
    r.ok && r.rows[0].user_id === USER_A && ['in_app', 'email', 'd3', 'd1', 'd0', 'overdue'].every(k => r.rows[0][k] === true),
    r.message);

  r = await attempt(db, 'insert into public.reminder_settings default values');
  check('S2', 'ЗАПРЕЩЕНО: вторая строка настроек того же пользователя — 23505',
    !r.ok && r.code === '23505', r.ok ? 'вставка прошла' : r.code);

  const upsert = 'insert into public.reminder_settings (email) values (false) '
    + 'on conflict (user_id) do update set email = excluded.email';
  const first = await attempt(db, upsert);
  const second = await attempt(db, upsert);
  let n = await settingsCount(USER_A);
  let row = await one('select email from public.reminder_settings where user_id = $1 limit 1', [USER_A]);
  check('S3', 'Двойное «Сохранить» (upsert дважды): строка одна, значение сохранено',
    first.ok && second.ok && n === 1 && row.email === false, `строк: ${n}; ${first.message || second.message || ''}`);

  await asUser(db, USER_B);
  r = await attempt(db, 'select * from public.reminder_settings');
  check('S4', 'B не видит настройки A', r.ok && r.rows.length === 0, r.ok ? `строк: ${r.rows.length}` : r.message);
  r = await attempt(db, 'update public.reminder_settings set d0 = false where user_id = $1 returning user_id', [USER_A]);
  check('S5', 'B не меняет настройки A', !r.ok || r.rows.length === 0, r.ok ? `строк: ${r.rows.length}` : r.code);
  r = await attempt(db, 'insert into public.reminder_settings (user_id) values ($1)', [USER_C]);
  check('S6', 'ЗАПРЕЩЕНО: B создаёт настройки за другого пользователя — 42501',
    !r.ok && r.code === '42501', r.ok ? 'вставка прошла' : r.code);

  await asUser(db, USER_A);
  r = await attempt(db, 'update public.reminder_settings set user_id = $1', [USER_B]);
  const priv = await one("select has_column_privilege('public.reminder_settings', 'user_id', 'update') as p");
  check('S7', 'ЗАПРЕЩЕНО: передать свою строку другому (update user_id): 42501 и нет права на столбец',
    !r.ok && r.code === '42501' && priv.p === false, `${r.ok ? 'изменение прошло' : r.code}; право: ${priv.p}`);
  r = await attempt(db, 'delete from public.reminder_settings');
  check('S8', 'ЗАПРЕЩЕНО: удалить строку настроек — 42501',
    !r.ok && r.code === '42501', r.ok ? 'удаление прошло' : r.code);

  await asAnon(db);
  r = await attempt(db, 'select * from public.reminder_settings');
  check('S9', 'Без входа настройки не читаются — 42501', !r.ok && r.code === '42501', r.ok ? 'чтение прошло' : r.code);

  // ---------- «Готово» дважды ----------
  await asUser(db, USER_A);
  await attempt(db, "insert into public.tasks (title, deadline) values ('Отчёт', current_date)");
  const done1 = await attempt(db, "update public.tasks set status = 'done' returning id");
  const done2 = await attempt(db, "update public.tasks set status = 'done' returning id");
  r = await attempt(db, 'select status from public.tasks');
  check('D1', '«Готово» дважды безвредно: одна задача в статусе done',
    done1.ok && done2.ok && r.ok && r.rows.length === 1 && r.rows[0].status === 'done', JSON.stringify(r.rows));

  // ---------- Письмо: не больше одного в сутки ----------
  const DAY = '2026-11-25';
  const NEXT = '2026-11-26';
  const claim = (user, day, count = 3) =>
    attempt(db, 'select public.claim_reminder($1, $2, $3) as ok', [user, day, count]);
  const finish = (user, day, ok, error = null) =>
    attempt(db, 'select public.finish_reminder($1, $2, $3, $4) as ok', [user, day, ok, error]);
  const logRows = async (user, day) => {
    await asAdmin(db);
    const rows = (await db.query(
      'select status, task_count, error from public.reminder_log where user_id = $1 and sent_on = $2', [user, day])).rows;
    await asService(db);
    return rows;
  };
  const said = (res, value) => res.ok && res.rows[0].ok === value;
  const show = res => res.ok ? `ответ ${res.rows[0].ok}` : `${res.code} ${res.message}`;

  await asService(db);
  r = await claim(USER_A, DAY);
  let rows = await logRows(USER_A, DAY);
  check('L1', 'Первый запуск бронирует день (статус sending)',
    said(r, true) && rows.length === 1 && rows[0].status === 'sending', show(r));

  r = await claim(USER_A, DAY);
  rows = await logRows(USER_A, DAY);
  check('L2', 'ЗАПРЕЩЕНО: параллельный запуск, пока письмо отправляется, — false, строка одна',
    said(r, false) && rows.length === 1, `${show(r)}; строк: ${rows.length}`);

  r = await finish(USER_A, DAY, true);
  rows = await logRows(USER_A, DAY);
  check('L3', 'Успех: sending → sent', said(r, true) && rows[0].status === 'sent', show(r));

  r = await claim(USER_A, DAY);
  rows = await logRows(USER_A, DAY);
  check('L4', 'ЗАПРЕЩЕНО: второй запуск в тот же день после sent — false, второго письма нет',
    said(r, false) && rows.length === 1 && rows[0].status === 'sent', `${show(r)}; строк: ${rows.length}`);

  r = await finish(USER_A, DAY, false, 'поздний сбой');
  rows = await logRows(USER_A, DAY);
  check('L5', 'ЗАПРЕЩЕНО: sent → failed через функцию', said(r, false) && rows[0].status === 'sent', show(r));

  await asAdmin(db);
  r = await attempt(db, "update public.reminder_log set status = 'failed' where user_id = $1 and sent_on = $2", [USER_A, DAY]);
  check('L6', 'ЗАПРЕЩЕНО: sent → failed прямым update (даже в SQL Editor) — триггер',
    !r.ok && r.code === '23514', r.ok ? 'изменение прошло' : r.code);

  r = await attempt(db, "insert into public.reminder_log (user_id, sent_on, task_count, status) values ($1, $2, 1, 'sending')", [USER_A, DAY]);
  check('L7', 'ЗАПРЕЩЕНО: вторая строка за тот же день прямым insert — 23505',
    !r.ok && r.code === '23505', r.ok ? 'вставка прошла' : r.code);

  await asService(db);
  r = await attempt(db, 'delete from public.reminder_log where user_id = $1 and sent_on = $2', [USER_A, DAY]);
  check('L8', 'ЗАПРЕЩЕНО: сервер удаляет строку, чтобы отправить заново, — 42501',
    !r.ok && r.code === '42501', r.ok ? 'удаление прошло' : r.code);
  r = await attempt(db, "insert into public.reminder_log (user_id, sent_on, task_count, status) values ($1, '2026-11-20', 1, 'sent')", [USER_A]);
  check('L9', 'ЗАПРЕЩЕНО: сервер пишет в журнал в обход функций — 42501',
    !r.ok && r.code === '42501', r.ok ? 'вставка прошла' : r.code);

  await claim(USER_B, DAY);
  r = await finish(USER_B, DAY, false, 'x'.repeat(500));
  rows = await logRows(USER_B, DAY);
  check('L10', 'Сбой: sending → failed, причина обрезана до 200 знаков',
    said(r, true) && rows[0].status === 'failed' && rows[0].error.length === 200, show(r));

  r = await claim(USER_B, DAY, 4);
  rows = await logRows(USER_B, DAY);
  check('L11', 'Повтор после failed разрешён: та же строка, снова sending',
    said(r, true) && rows.length === 1 && rows[0].status === 'sending' && rows[0].task_count === 4 && rows[0].error === null,
    `${show(r)}; строк: ${rows.length}`);

  const nextDay = await claim(USER_A, NEXT);
  const otherUser = await claim(USER_C, DAY);
  check('L12', 'Следующий день и другой пользователь не заблокированы',
    said(nextDay, true) && said(otherUser, true), `${show(nextDay)} / ${show(otherUser)}`);

  r = await finish(USER_C, DAY, null);
  rows = await logRows(USER_C, DAY);
  check('L13', 'ЗАПРЕЩЕНО: итог не указан — ошибка, статус не меняется',
    !r.ok && r.code === '22023' && rows[0].status === 'sending', show(r));

  r = await claim(USER_C, NEXT, 0);
  check('L14', 'ЗАПРЕЩЕНО: письмо без задач (task_count = 0)', !r.ok && r.code === '23514', show(r));

  await asUser(db, USER_A);
  const userRead = await attempt(db, 'select * from public.reminder_log');
  const userClaim = await claim(USER_B, NEXT);
  const userFinish = await finish(USER_C, DAY, false);
  check('L15', 'Пользователь не читает журнал и не вызывает функции — 42501',
    [userRead, userClaim, userFinish].every(x => !x.ok && x.code === '42501'),
    [userRead, userClaim, userFinish].map(x => x.ok ? 'прошло' : x.code).join(', '));

  await asAnon(db);
  const anonRead = await attempt(db, 'select * from public.reminder_log');
  const anonClaim = await claim(USER_B, NEXT);
  check('L16', 'Без входа: ни чтения, ни брони — 42501',
    [anonRead, anonClaim].every(x => !x.ok && x.code === '42501'),
    [anonRead, anonClaim].map(x => x.ok ? 'прошло' : x.code).join(', '));

  await asAdmin(db);
  r = await attempt(db, 'delete from auth.users where id = $1', [USER_A]);
  const left = await one(
    'select (select count(*) from public.reminder_log where user_id = $1)::int '
    + '+ (select count(*) from public.reminder_settings where user_id = $1)::int as n', [USER_A]);
  check('C1', 'Удаление пользователя убирает его настройки и журнал (в т. ч. sent)', r.ok && left.n === 0, r.message);
}

const EXPECTED_CASES = 27;

async function runVariant(name) {
  const patch = name === 'correct' ? null : JSON.parse(read(`broken/${name}.json`));
  const report = createReport('reminders', name);
  try {
    const db = await createDb(patch);
    await runChecks(db, report);
    await db.close();
  } catch (e) {
    report.check('SETUP', 'Подготовка тестовой базы и запуск', false, String(e && e.message || e));
  }
  const res = report.result();
  const expected = patch ? patch.expected_failures : [];
  const complete = res.total === EXPECTED_CASES;
  // correct: выполнены все проверки и все прошли; контрольная ошибка: ожидаемые проверки не прошли.
  const asExpected = patch
    ? complete && expected.every(id => res.failed.includes(id))
    : complete && res.failed.length === 0;
  return { name, patch, res, expected, asExpected };
}

const broken = readdirSync(new URL('broken/', here)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
const variants = process.argv.length > 2 ? process.argv.slice(2) : ['correct', ...broken];

let commit = '?';
try {
  commit = execFileSync('git', ['-C', fileURLToPath(here), 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
} catch { /* без git */ }

const lines = [`Запуск ${new Date().toISOString()}, коммит ${commit} + рабочие изменения`,
  'Команда: node tests/reminders/test_db.mjs ' + process.argv.slice(2).join(' '),
  'Среда: PGlite (PostgreSQL в WebAssembly) + имитация Supabase. Не рабочая база.', ''];
const results = [];
for (const name of variants) {
  const v = await runVariant(name);
  results.push(v);
  const outcome = v.res.failed.length ? 'FAIL' : 'PASS';
  lines.push(`${v.asExpected ? 'OK ' : '!! '} ${name.padEnd(28)} ${outcome}  проверок ${v.res.total}, не прошли: ${v.res.failed.join(', ') || '—'}`
    + (v.patch ? `  (ожидались: ${v.expected.join(', ')})` : ''));
  if (name === 'correct' || !v.asExpected) {
    for (const c of v.res.cases) {
      lines.push(`      ${c.pass ? 'PASS' : 'FAIL'}  ${c.id.padEnd(4)} ${c.name}${c.pass ? '' : '  [' + c.detail + ']'}`);
    }
  }
}
const allOk = results.every(v => v.asExpected);
lines.push('', 'Итог: ' + (allOk ? 'всё как ожидалось' : 'ЕСТЬ ОТКЛОНЕНИЯ'));
console.log(lines.join('\n'));
if (process.argv.length <= 2) {
  mkdirSync(new URL('results/', here), { recursive: true });
  writeFileSync(new URL('results/db.txt', here), lines.join('\n') + '\n', 'utf8');
}
process.exitCode = allOk ? 0 : 1;
