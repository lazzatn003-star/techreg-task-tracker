// Проверка скриптов для рабочей базы (задание 24) до того, как их запустит
// владелец: запреты и разрешённые переходы с откатом и две вкладки.
//
// Среда: настоящий PostgreSQL 17 (временный локальный сервер), миграции
// проекта и ИМИТАЦИЯ окружения Supabase. Поломки — из broken/*.json.
// Рабочая база не используется.
//
//   node tests/status/test_owner_checks.mjs

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { startServer } from './pg.mjs';

const here = new URL('./', import.meta.url);
const read = (path) => readFileSync(new URL(path, here), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = {
  tasks: '20261115120000_create_tasks',
  grant: '20261115160000_restore_update_deadline_grant',
  settings: '20261125090000_reminder_settings',
  log: '20261125090100_reminder_log',
  tasks_read: '20261127090000_reminder_tasks_read',
  rules: '20261128090000_reminder_status_rules'
};
// A получил письмо сегодня, B — нет (сбой), C без строк: на нём идут проверки запретов
const [A, B, C] = ['1', '2', '3'].map((d) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`);
const TODAY = "((now() at time zone 'UTC') + interval '5 hours')::date";
const SLEEP = 'perform pg_sleep(40);';

const forbidden = read('../regression/reminders_forbidden_all_check.sql');
const tab1 = read('../regression/reminders_parallel_tab1.sql');
const tab2 = read('../regression/reminders_parallel_tab2.sql');
const restore = read('../regression/reminders_parallel_restore.sql');
if (tab1.split(SLEEP).length !== 2) throw new Error('В tab1 не найдена пауза');
const tab1Short = tab1.replace(SLEEP, 'perform pg_sleep(3);');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sources(patch) {
  const out = {};
  for (const [key, file] of Object.entries(MIGRATIONS)) out[key] = read(`../../supabase/migrations/${file}.sql`);
  for (const r of (patch && patch.replace) || []) {
    const from = r.from.replace(/\r\n/g, '\n');
    // Настройки и т. п. меняются так же, как в test_status.mjs: фрагмент ровно один
    if (out[r.file].split(from).length !== 2) throw new Error(`Поломка «${patch.title}»: фрагмент не найден`);
    out[r.file] = out[r.file].replace(from, () => r.to);
  }
  return out;
}

async function createDatabase(server, root, name, patch) {
  const database = `o_${name}`;
  await root.must(`create database ${database}`);
  const stub = read('../../docs/hard18/sql/000_supabase_test_stub.sql');
  const hasRoles = await root.value("select count(*) from pg_roles where rolname = 'anon'");
  server.run(database, hasRoles === '0' ? stub : stub.replace(/^create role .*$/gm, ''));
  server.run(database, `
    alter role service_role bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  const sql = sources(patch);
  for (const key of Object.keys(MIGRATIONS)) {
    if (patch && patch.skip === key) continue;
    server.run(database, sql[key]);
  }
  // Как в рабочей базе: строки за два дня, у B сегодня и вчера один и тот же сбой.
  // Подготовка в обход триггеров, чтобы работать и на сломанных вариантах
  server.run(database, `
    insert into auth.users (id, email) values ('${A}', 'a@test.local'), ('${B}', 'b@test.local'), ('${C}', 'c@test.local');
    insert into public.reminder_settings (user_id) values ('${A}');
    set session_replication_role = replica;
    insert into public.reminder_log (user_id, sent_on, task_count, status, error, updated_at)
    select u::uuid, ${TODAY} - d, 2, s, e, now() - interval '1 hour'
    from (values ('${A}', 0, 'sent', null), ('${B}', 0, 'failed', 'почта: отказ 403'),
                 ('${A}', 1, 'sent', null), ('${B}', 1, 'failed', 'почта: отказ 403')) v(u, d, s, e);`);
  return database;
}

const snapshot = (db, withTime = true) => db.value(
  `select coalesce(string_agg(concat_ws('|', user_id, sent_on, task_count, status, error${withTime ? ', updated_at' : ''}), ';' ` +
  'order by user_id, sent_on), \'\') from public.reminder_log');
const settings = (db) => db.value("select coalesce(string_agg(s::text, ';' order by s::text), '') from public.reminder_settings s");

async function forbiddenRun(server, database) {
  const db = await server.connect(database);
  const runner = await server.connect(database);
  const before = await snapshot(db) + await settings(db);
  const result = await runner.query(forbidden.replace(/^--.*$/gm, ''));
  const unchanged = before === await snapshot(db) + await settings(db);
  runner.close();
  db.close();
  return { result, unchanged };
}

// secondDelay: false — вторая вкладка во время первой; true — после неё
async function parallelRun(server, database, after) {
  const db = await server.connect(database);
  const one = await server.connect(database);
  const two = await server.connect(database);
  const before = await snapshot(db, false);
  const strip = (sql) => sql.replace(/^--.*$/gm, '');
  const first = one.query(strip(tab1Short));
  let sleeping = false;
  for (let i = 0; i < 200 && !sleeping; i++) {
    sleeping = await db.value(`select coalesce(wait_event, '') from pg_stat_activity where pid = ${one.pid}`) === 'PgSleep';
    if (!sleeping) await sleep(25);
  }
  if (!sleeping) throw new Error('Первая вкладка не дошла до паузы: ' + JSON.stringify(await first));
  if (after) await first;
  const second = await two.query(strip(tab2));
  const one_ = await first;
  const during = await snapshot(db, false);
  const restored = await db.query(strip(restore));
  const same = before === await snapshot(db, false);
  for (const conn of [db, one, two]) conn.close();
  return { first: one_, second, restored, same, during };
}

const lines = [];
const log = (text) => { lines.push(text); console.log(text); };
let wrong = 0;
const expect = (ok, text) => { if (!ok) wrong++; log(`${ok ? 'OK  ' : 'БЕДА'} ${text}`); };

const server = await startServer();
try {
  const root = await server.connect();
  log(`PostgreSQL ${await root.value('show server_version')}, локальный временный сервер; ${new Date().toISOString()}`);

  log('\n=== Запреты и переходы с откатом: правильный код ===');
  const good = await forbiddenRun(server, await createDatabase(server, root, 'correct'));
  if (!good.result.ok) throw new Error(`${good.result.code} ${good.result.message}`);
  for (const row of good.result.rows) log(`  ${row[1]} ${row[0]} ${row[2]} — ${row[3]}`);
  expect(good.result.rows.length === 16 && good.result.rows.every((r) => r[1] === 'PASS'), 'все строки PASS');
  expect(good.unchanged, 'журнал и настройки не изменились');

  log('\n=== Те же запреты на сломанных правилах ===');
  const caught = new Set();
  const broken = readdirSync(new URL('broken/', here)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  for (const name of broken) {
    const patch = JSON.parse(read(`broken/${name}.json`));
    const run = await forbiddenRun(server, await createDatabase(server, root, name, patch));
    const failed = run.result.ok ? run.result.rows.filter((r) => r[1] === 'FAIL' && r[0] !== 'ИТОГ').map((r) => r[0]) : [];
    failed.forEach((id) => caught.add(id));
    const shown = run.result.ok ? (failed.join('; ') || 'нет') : `запуск прерван ${run.result.code}`;
    log(`  ${name}: FAIL — ${shown}; данные ${run.unchanged ? 'не изменились' : 'ИЗМЕНИЛИСЬ'}  (${patch.title})`);
    if (!run.unchanged) wrong++;
  }
  const all = good.result.rows.map((r) => r[0]).filter((id) => id !== 'Z' && id !== 'ИТОГ');
  const missed = all.filter((id) => !caught.has(id));
  expect(missed.length === 0, `каждая из ${all.length} проверок хотя бы раз дала FAIL${missed.length ? '; не дали: ' + missed.join(', ') : ''}`);

  log('\n=== Две вкладки ===');
  const show = (r) => r.result ?? (r.ok ? r.rows.map((row) => row.join(' | ')).join(' // ') : `ошибка ${r.code} ${r.message}`);
  const cases = [
    ['correct', null, false, (p) => p.second.ok && p.second.rows[0][2] === 'нет' && p.second.rows[0][6].startsWith('PASS')],
    ['late', null, true, (p) => p.second.ok && p.second.rows[0][6].startsWith('ПОВТОРИТЬ')],
    ['claim_check_then_insert', 'claim_check_then_insert', false, (p) => p.second.ok && p.second.rows[0][6].startsWith('FAIL')],
    ['claim_ignores_status', 'claim_ignores_status', false, (p) => p.second.ok && p.second.rows[0][6].startsWith('FAIL')]
  ];
  for (const [name, file, after, judge] of cases) {
    const patch = file ? JSON.parse(read(`broken/${file}.json`)) : null;
    const p = await parallelRun(server, await createDatabase(server, root, `p_${name}`, patch), after);
    log(`  [${name}]`);
    log(`    вкладка 1: ${show(p.first)}`);
    log(`    вкладка 2: ${show(p.second)}`);
    log(`    восстановление: ${show(p.restored)}; строки как до проверки: ${p.same ? 'да' : 'нет'}`);
    if (judge) expect(judge(p), `${name}: вердикт вкладки 2 ожидаемый`);
    if (name === 'correct' || name === 'late') {
      expect(p.first.ok && p.first.rows[0][2] === 'да' && p.first.rows[0][1] !== p.second.rows[0][1], `${name}: первая получила бронь, соединения разные`);
      expect(p.same && p.restored.ok, `${name}: восстановление вернуло статус, число задач и текст ошибки`);
    }
  }
} finally {
  server.stop();
}
log(`\nИТОГ: ${wrong ? 'есть неожиданные результаты: ' + wrong : 'неожиданных результатов нет'}`);
mkdirSync(new URL('results/', here), { recursive: true });
writeFileSync(new URL('results/owner_checks.txt', here), lines.join('\n') + '\n');
process.exit(wrong ? 1 : 0);
