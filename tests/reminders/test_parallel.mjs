// Два запуска рассылки ЦЕЛИКОМ и одновременно (CLAUDE.md, урок 5).
// НАСТОЯЩЕЕ: handler.js, core.js, reminders.js, PostgreSQL 17 (временный
// локальный сервер) и миграции проекта. У каждого запуска своё соединение.
// ИМИТАЦИЯ: supabase-js (клиент поверх psql) и Resend. Рабочая база, сеть и
// настоящие ключи не нужны; письма никуда не уходят.
//
// Как устроена гонка: когда оба запуска дошли до брони получателя, третье
// соединение запирает журнал на запись, оба запроса брони ждут замка
// (это видно в pg_stat_activity), затем замок снимается — брони идут разом.
//
//   python -I tests/status/fetch_postgres.py   # 1 раз
//   node tests/reminders/test_parallel.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startServer } from '../status/pg.mjs';
import { createDb, createMailer, handleRequest } from '../../supabase/functions/send-reminders/handler.js';

const ROUNDS = 20;
const SECRET = 'test-schedule-secret-0123456789';
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const rules = createRequire(import.meta.url)('../../reminders.js');
const q = (v) => (v === null ? 'null' : `'${String(v).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Контрольная ошибка: бронь «сначала посмотрел, потом записал»
const NAIVE_CLAIM = `
create or replace function public.claim_reminder(p_user_id uuid, p_sent_on date, p_task_count integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.reminder_log l where l.user_id = p_user_id and l.sent_on = p_sent_on) then
    return false;
  end if;
  insert into public.reminder_log (user_id, sent_on, task_count, status)
  values (p_user_id, p_sent_on, p_task_count, 'sending') on conflict (user_id, sent_on) do nothing;
  return true;
end $$;`;

async function createDatabase(server, root, name, extraSql) {
  await root.must(`create database ${name}`);
  const stub = read('../../docs/hard18/sql/000_supabase_test_stub.sql');
  const hasRoles = await root.value("select count(*) from pg_roles where rolname = 'anon'");
  server.run(name, hasRoles === '0' ? stub : stub.replace(/^create role .*$/gm, ''));
  server.run(name, `alter role service_role bypassrls;
    alter default privileges in schema public grant truncate, references, trigger on tables to anon, authenticated, service_role;`);
  for (const file of ['20261115120000_create_tasks', '20261115160000_restore_update_deadline_grant',
    '20261125090000_reminder_settings', '20261125090100_reminder_log', '20261127090000_reminder_tasks_read',
    '20261128090000_reminder_status_rules']) {
    server.run(name, read(`../../supabase/migrations/${file}.sql`));
  }
  if (extraSql) server.run(name, extraSql);
  server.run(name, `insert into auth.users (id, email) values (${q(USER_A)}, 'anna@test.local'), (${q(USER_B)}, 'boris@test.local');
    insert into public.tasks (user_id, title, deadline, status) values
      (${q(USER_A)}, 'Отчёт Анны', public.reminder_today(), 'todo'),
      (${q(USER_B)}, 'Обращение Бориса', public.reminder_today() - 2, 'todo');`);
}

// Клиент вместо supabase-js: те же запросы с правами service_role
function client(conn) {
  const run = async (sql, role) => {
    await conn.must(role ? `set role ${role}` : 'reset role');
    const result = await conn.query(sql);
    if (!result.ok) return { data: null, error: { code: result.code, message: result.message } };
    return { data: JSON.parse(result.rows[0][0] || 'null'), error: null };
  };
  const rows = (sql, role) => run(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) from (${sql}) t`, role);
  return {
    auth: {
      admin: {
        listUsers: async ({ page, perPage }) => {
          const out = await rows(`select id, email from auth.users order by id limit ${perPage} offset ${(page - 1) * perPage}`);
          return { data: { users: out.data }, error: out.error };
        }
      }
    },
    from(table) {
      const s = { columns: '*', where: [], order: '' };
      const builder = {
        select: (columns) => { s.columns = columns; return builder; },
        neq: (c, v) => { s.where.push(`${c} <> ${q(v)}`); return builder; },
        lte: (c, v) => { s.where.push(`${c} <= ${q(v)}`); return builder; },
        not: (c) => { s.where.push(`${c} is not null`); return builder; },
        order: (c) => { s.order = c; return builder; },
        range: (from, to) => rows(`select ${s.columns} from public.${table}` +
          (s.where.length ? ' where ' + s.where.join(' and ') : '') +
          ` order by ${s.order} limit ${to - from + 1} offset ${from}`, 'service_role')
      };
      return builder;
    },
    rpc: (name, args) => run(`select to_jsonb(public.${name}(${Object.entries(args)
      .map(([k, v]) => `${k} => ${q(v)}`).join(', ')}))`, 'service_role')
  };
}

// Замок на журнал держится, пока оба запроса брони не встанут в очередь
function createGate(locker, watcher, stats) {
  const waiting = new Map();
  return (userId) => new Promise((resolve) => {
    const first = waiting.get(userId);
    if (!first) { waiting.set(userId, resolve); return; }
    waiting.delete(userId);
    (async () => {
      await locker.must('begin');
      await locker.must('lock table public.reminder_log in exclusive mode');
      first(); resolve();
      let blocked = 0;
      for (let i = 0; i < 200 && blocked < 2; i++) {
        await sleep(10);
        blocked = Number(await watcher.value(`select count(*) from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query like '%claim_reminder%'
          and pid <> pg_backend_pid()`));
      }
      stats.blocked.push(blocked);
      await locker.must('commit');
    })();
  });
}

async function round(server, database) {
  const admin = await server.connect(database);
  const locker = await server.connect(database);
  await admin.must('delete from public.reminder_log');
  const stats = { blocked: [] };
  const gate = createGate(locker, admin, stats);
  const delivered = [];
  const fetchStub = async (url, init) => {
    delivered.push(JSON.parse(init.body).to[0]);
    return new Response('{"id":"x"}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const launch = async () => {
    const conn = await server.connect(database);
    const db = createDb(() => client(conn));
    const claim = db.claim;
    db.claim = async (userId, ...rest) => { await gate(userId); return claim(userId, ...rest); };
    const out = await handleRequest(
      { method: 'POST', headers: new Headers({ 'x-cron-secret': SECRET }) },
      { secret: SECRET, resendApiKey: 'test-mail-key', from: 'TechReg <t@test.local>', siteUrl: 'https://example.test/' },
      // Resend здесь не отсеивает повторы по Idempotency-Key: защита только в базе
      { db, mail: createMailer('test-mail-key', fetchStub), rules, now: () => new Date(), pause: sleep, log: () => {} });
    conn.close();
    return out.body;
  };
  const [one, two] = await Promise.all([launch(), launch()]);
  const journal = await admin.value("select string_agg(status, ' ' order by user_id) from public.reminder_log");
  admin.close(); locker.close();
  return { one, two, delivered: delivered.sort(), blocked: stats.blocked, journal };
}

const lines = [];
let success = true;
const server = await startServer();
try {
  const root = await server.connect();
  for (const [name, title, extra] of [['correct', 'правильный код', null],
    ['naive', 'контрольная ошибка: бронь «посмотрел, потом записал»', NAIVE_CLAIM]]) {
    await createDatabase(server, root, name, extra);
    let single = 0, double = 0, raced = 0, journalOk = 0, example = null;
    for (let i = 0; i < ROUNDS; i++) {
      const r = await round(server, name);
      example = r;
      if (r.delivered.join(' ') === 'anna@test.local boris@test.local') single++;
      if (r.delivered.length === 4) double++;
      if (r.blocked.join() === '2,2') raced++;
      if (r.journal === 'sent sent' && r.one.sent + r.two.sent === 2 && r.one.skipped + r.two.skipped === 2) journalOk++;
    }
    const ok = name === 'correct' ? single === ROUNDS && journalOk === ROUNDS && raced === ROUNDS
      : double === ROUNDS && raced === ROUNDS;
    if (!ok) success = false;
    lines.push(`=== ${title} ===`,
      `кругов: ${ROUNDS}; обе брони ждали замка одновременно: ${raced}`,
      `ровно по одному письму каждому получателю: ${single}; по два письма: ${double}`,
      name === 'correct' ? `в журнале sent sent, отправил один запуск, второй получил отказ: ${journalOk}` : '',
      `последний круг: ${JSON.stringify({ запуск1: example.one, запуск2: example.two })}`, '');
  }
} finally {
  server.stop();
}
lines.push(success ? 'ИТОГ: УСПЕХ (два одновременных запуска — одно письмо; контрольная ошибка даёт два)' : 'ИТОГ: НЕУДАЧА');
const text = lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n') + '\n';
process.stdout.write(text);
mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
writeFileSync(new URL('./results/parallel.txt', import.meta.url), text);
process.exit(success ? 0 : 1);
