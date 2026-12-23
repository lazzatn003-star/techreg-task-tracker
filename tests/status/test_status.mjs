// Статусы ежедневной сводки: тест на каждый переход, запрещённые переходы и
// «только один раз» (задание 24). Таблица статусов — docs/status-table.md.
//
// Среда: настоящий PostgreSQL 17 (временный локальный сервер), настоящие
// миграции проекта и ИМИТАЦИЯ окружения Supabase (роли, auth.users, auth.uid).
// Два одновременных запроса — это два разных соединения: второй действительно
// ждёт блокировку первого. Рабочая база не используется, сеть не нужна.
//
//   python -I tests/status/fetch_postgres.py   # 1 раз
//   node tests/status/test_status.mjs          # правильный код и все поломки
//   node tests/status/test_status.mjs correct  # один вариант
//   node tests/status/test_status.mjs before --short  # кратко, для окна терминала

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './pg.mjs';

const here = new URL('./', import.meta.url);
const read = (path) => readFileSync(new URL(path, here), 'utf8').replace(/\r\n/g, '\n');
const MIGRATION_DIR = '../../supabase/migrations/';
const MIGRATIONS = {
  tasks: '20261115120000_create_tasks',
  grant: '20261115160000_restore_update_deadline_grant',
  settings: '20261125090000_reminder_settings',
  log: '20261125090100_reminder_log',
  tasks_read: '20261127090000_reminder_tasks_read',
  rules: '20261128090000_reminder_status_rules'
};

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '99999999-9999-4999-8999-999999999999';
const NONE = 'нет записи';
const STATUSES = ['sending', 'sent', 'failed', 'unknown'];
const STATES = [NONE, ...STATUSES];

// ----- Таблица статусов, с которой сверяется база -----
// Разрешённые переходы строки журнала (даже прямой записью)
const ALLOWED = [`${NONE}→sending`, 'sending→sent', 'sending→failed', 'sending→unknown', 'failed→sending'];
// Что даёт каждое действие в каждом состоянии: «ответ → новое состояние»
const ACTIONS = ['бронь', 'итог: ушло', 'итог: сбой', 'закрытие зависших'];
const EXPECTED_ACTIONS = {
  [NONE]: ['t → sending', `f → ${NONE}`, `f → ${NONE}`, `0 → ${NONE}`],
  sending: ['f → sending', 't → sent', 't → failed', '1 → unknown'],
  sent: ['f → sent', 'f → sent', 'f → sent', '0 → sent'],
  failed: ['t → sending', 'f → failed', 'f → failed', '0 → failed'],
  unknown: ['f → unknown', 'f → unknown', 'f → unknown', '0 → unknown']
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const q = (value) => `'${String(value).replace(/'/g, "''")}'`;

// ---------- База одного варианта ----------
function sources(patch) {
  const out = {};
  for (const [key, file] of Object.entries(MIGRATIONS)) out[key] = read(`${MIGRATION_DIR}${file}.sql`);
  for (const r of (patch && patch.replace) || []) {
    const from = r.from.replace(/\r\n/g, '\n');
    const count = out[r.file].split(from).length - 1;
    // Поломка не может «тихо» не примениться
    if (count !== 1) throw new Error(`Поломка «${patch.title}»: фрагмент найден ${count} раз(а), ожидался 1`);
    out[r.file] = out[r.file].replace(from, () => r.to);
  }
  return out;
}

async function createDatabase(server, root, name, patch) {
  const database = `v_${name}`;
  await root.must(`create database ${database}`);
  const stub = read('../../docs/hard18/sql/000_supabase_test_stub.sql');
  // Роли общие для всего сервера: создаются один раз
  const hasRoles = await root.value("select count(*) from pg_roles where rolname = 'anon'");
  server.run(database, hasRoles === '0' ? stub : stub.replace(/^create role .*$/gm, ''));
  // Строгий вариант: новые объекты сразу доступны ролям API, права отбирают миграции
  server.run(database, `
    alter role service_role bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  const sql = sources(patch);
  for (const key of Object.keys(MIGRATIONS)) {
    if (patch && patch.skip === key) continue;
    server.run(database, sql[key]);
  }
  server.run(database, `insert into auth.users (id, email) values (${q(USER_A)}, 'a@test.local'), (${q(USER_B)}, 'b@test.local');`);
  return database;
}

// ---------- Проверки ----------
async function runChecks(server, database) {
  const db = await server.connect(database);       // подготовка и чтение
  const one = await server.connect(database);      // первый участник
  const two = await server.connect(database);      // второй участник
  const results = [];

  const TODAY = await db.value("select ((now() at time zone 'UTC') + interval '5 hours')::date");
  const day = (n) => new Date(Date.parse(TODAY) + n * 86400000).toISOString().slice(0, 10);

  async function as(conn, role, user) {
    await conn.must('reset role');
    const claims = user ? JSON.stringify({ sub: user, role }) : '';
    await conn.must(`select set_config('request.jwt.claims', ${q(claims)}, false)`);
    if (role !== 'admin') await conn.must(`set role ${role}`);
    return conn;
  }

  async function reset() {
    for (const conn of [db, one, two]) {
      await conn.query('rollback');
      await as(conn, 'admin');
    }
    await db.must('set session_replication_role = replica');
    for (const table of ['reminder_log', 'reminder_settings', 'tasks']) await db.must(`delete from public.${table}`);
    await db.must('set session_replication_role = origin');
  }

  // Строка журнала в нужном состоянии — в обход триггеров, только для подготовки
  async function fixture(status, options) {
    const o = { user: USER_A, date: TODAY, age: 0, count: 2, error: null, ...options };
    await as(db, 'admin');
    await db.must('set session_replication_role = replica');
    const result = await db.query(
      `insert into public.reminder_log (user_id, sent_on, task_count, status, error, updated_at) values (${q(o.user)}, ${q(o.date)}, ` +
      `${o.count}, ${q(status)}, ${o.error === null ? 'null' : q(o.error)}, now() - interval '${o.age} minutes')`);
    await db.must('set session_replication_role = origin');
    if (!result.ok) throw new Error(`строку «${status}» создать нельзя: ${result.code} ${result.message}`);
  }

  async function rows(user = USER_A, date = TODAY) {
    await as(db, 'admin');
    const result = await db.must('select status, task_count, coalesce(error, \'\'), updated_at from public.reminder_log ' +
      `where user_id = ${q(user)} and sent_on = ${q(date)} order by status`);
    return result.rows.map(([status, count, error, updated]) => ({ status, count: Number(count), error, updated }));
  }
  const state = async (user, date) => (await rows(user, date)).map((r) => r.status).join('+') || NONE;

  const claimSql = (user = USER_A, date = TODAY, count = 2) =>
    `select public.claim_reminder(${q(user)}, ${q(date)}, ${count})`;
  const finishSql = (ok, user = USER_A, date = TODAY, error = null) =>
    `select public.finish_reminder(${q(user)}, ${q(date)}, ${ok}, ${error === null ? 'null' : q(error)})`;
  const STALE_SQL = 'select public.close_stale_reminders()';
  // Ответ функции или код ошибки: 't', 'f', '1', '42501'
  const answer = (result) => result.ok ? result.rows[0][0] : result.code;
  const call = async (sql) => answer(await (await as(one, 'service_role')).query(sql));
  const outcome = (result) => result.ok ? 'выполнено' : `отказ ${result.code}`;
  async function adminTry(sql) {
    await as(db, 'admin');
    return db.query(sql);
  }
  const update = (set, user = USER_A, date = TODAY) =>
    adminTry(`update public.reminder_log set ${set} where user_id = ${q(user)} and sent_on = ${q(date)}`);

  // Два одновременных запроса: первый выполнен, но не зафиксирован; второй уже отправлен
  async function race(firstSql, secondSql) {
    await one.must('begin');
    const first = await one.query(firstSql);
    const pending = two.query(secondSql);
    let done = false;
    pending.then(() => { done = true; }, () => { done = true; });
    let blocked = false;
    for (let i = 0; i < 200 && !done && !blocked; i++) {
      blocked = await db.value(`select coalesce(wait_event_type, '') from pg_stat_activity where pid = ${two.pid}`) === 'Lock';
      if (!blocked) await sleep(25);
    }
    await one.must('commit');
    return { first, second: await pending, blocked };
  }
  const raceText = (r, show) => `запрос 1: ${show(r.first)}; запрос 2 отправлен до фиксации первого, ` +
    `${r.blocked ? 'ждал блокировку' : 'НЕ ждал блокировку'}, ответ: ${show(r.second)}`;

  async function check(id, group, name, body) {
    let pass = false;
    let facts;
    try {
      await reset();
      [pass, facts] = await body();
    } catch (error) {
      facts = `ошибка: ${error.message}`;
    }
    results.push({ id, group, name, pass: pass === true, facts });
  }

  // ===== Разрешённые переходы =====
  const MOVE = 'Переходы';
  await check('T1', MOVE, 'нет записи → sending: бронь на сегодня', async () => {
    const got = await call(claimSql());
    const r = await rows();
    return [got === 't' && r.length === 1 && r[0].status === 'sending' && r[0].count === 2,
      `бронь: ${got}; строк: ${r.length}, статус: ${await state()}`];
  });
  await check('T2', MOVE, 'sending → sent: письмо ушло', async () => {
    await fixture('sending');
    const got = await call(finishSql(true));
    const r = await rows();
    return [got === 't' && r[0].status === 'sent' && r[0].error === '', `итог «ушло»: ${got}; статус: ${await state()}`];
  });
  await check('T3', MOVE, 'sending → failed: сбой, причина не длиннее 200 знаков', async () => {
    await fixture('sending');
    const got = await call(finishSql(false, USER_A, TODAY, 'x'.repeat(500)));
    const r = await rows();
    return [got === 't' && r[0].status === 'failed' && r[0].error.length === 200,
      `итог «сбой»: ${got}; статус: ${await state()}; длина причины: ${r[0].error.length}`];
  });
  await check('T4', MOVE, 'failed → sending: повтор в тот же день, та же строка', async () => {
    await fixture('failed', { error: 'resend 500' });
    const got = await call(claimSql(USER_A, TODAY, 4));
    const r = await rows();
    return [got === 't' && r.length === 1 && r[0].status === 'sending' && r[0].count === 4 && r[0].error === '',
      `повторная бронь: ${got}; строк: ${r.length}, статус: ${await state()}, задач: ${r[0].count}`];
  });
  await check('T5', MOVE, 'sending → unknown: зависшая 16 минут закрывается, повтора нет', async () => {
    await fixture('sending', { age: 16 });
    const closed = await call(STALE_SQL);
    const retry = await call(claimSql());
    const r = await rows();
    return [closed === '1' && retry === 'f' && r[0].status === 'unknown' && r[0].error !== '',
      `закрыто строк: ${closed}; статус: ${await state()}; повторная бронь: ${retry}`];
  });
  await check('T6', MOVE, 'свежая sending (14 минут) остаётся sending: отправка ещё может идти', async () => {
    await fixture('sending', { age: 14 });
    const closed = await call(STALE_SQL);
    return [closed === '0' && await state() === 'sending', `закрыто строк: ${closed}; статус: ${await state()}`];
  });

  // ===== Запрещённые переходы =====
  const NO = 'Запрещено';
  await check('F1', NO, 'sending: вторая бронь отклонена, строка не меняется', async () => {
    await fixture('sending', { age: 1 });
    const before = JSON.stringify(await rows());
    const got = await call(claimSql(USER_A, TODAY, 9));
    const same = JSON.stringify(await rows()) === before;
    return [got === 'f' && same, `вторая бронь: ${got}; строка ${same ? 'не изменилась' : 'ИЗМЕНИЛАСЬ'}`];
  });

  // Конечный статус: ни функция, ни прямой запрос не выводят из него
  async function terminal(status, others) {
    await fixture(status, { age: 20 });
    const before = JSON.stringify(await rows());
    const claim = await call(claimSql());
    const ok = await call(finishSql(true));
    const bad = await call(finishSql(false));
    const closed = await call(STALE_SQL);
    const direct = [];
    for (const target of others) direct.push(`${target}: ${outcome(await update(`status = ${q(target)}`))}`);
    const same = JSON.stringify(await rows()) === before;
    return [claim === 'f' && ok === 'f' && bad === 'f' && closed === '0' && same &&
      direct.every((line) => line.endsWith('отказ 23514')),
    `бронь: ${claim}; итог «ушло»: ${ok}; итог «сбой»: ${bad}; закрыто: ${closed}; прямой update — ${direct.join(', ')}; ` +
    `статус: ${await state()}, строка ${same ? 'не изменилась' : 'ИЗМЕНИЛАСЬ'}`];
  }
  await check('F2', NO, 'из конечного sent никуда', () => terminal('sent', ['sending', 'failed', 'unknown']));
  await check('F3', NO, 'из конечного unknown никуда', () => terminal('unknown', ['sending', 'sent', 'failed']));

  await check('F4', NO, 'failed → sent или unknown без новой брони', async () => {
    await fixture('failed');
    const viaFunction = await call(finishSql(true));
    const direct = [];
    for (const target of ['sent', 'unknown']) direct.push(`${target}: ${outcome(await update(`status = ${q(target)}`))}`);
    return [viaFunction === 'f' && direct.every((line) => line.endsWith('отказ 23514')) && await state() === 'failed',
      `итог «ушло»: ${viaFunction}; прямой update — ${direct.join(', ')}; статус: ${await state()}`];
  });
  await check('F5', NO, 'запись нельзя создать сразу как sent, failed или unknown', async () => {
    const got = [];
    for (const status of ['sent', 'failed', 'unknown']) {
      got.push(`${status}: ${outcome(await adminTry('insert into public.reminder_log (user_id, sent_on, task_count, status) ' +
        `values (${q(USER_A)}, ${q(TODAY)}, 1, ${q(status)})`))}`);
      await db.query('set session_replication_role = replica');
      await db.query('delete from public.reminder_log');
      await db.query('set session_replication_role = origin');
    }
    return [got.every((line) => line.endsWith('отказ 23514')), `прямой insert — ${got.join(', ')}`];
  });
  await check('F6', NO, 'вчерашняя failed не повторяется; брони на вчера и на завтра нет', async () => {
    await fixture('failed', { date: day(-1) });
    const retry = await call(claimSql(USER_A, day(-1)));
    const past = await call(claimSql(USER_B, day(-1)));
    const future = await call(claimSql(USER_B, day(1)));
    const states = [await state(USER_A, day(-1)), await state(USER_B, day(-1)), await state(USER_B, day(1))];
    return [retry === 'f' && past === 'f' && future === 'f' && states.join() === `failed,${NONE},${NONE}`,
      `повтор вчерашней: ${retry}; новая на вчера: ${past}; на завтра: ${future}; состояния: ${states.join(', ')}`];
  });
  await check('F7', NO, 'получателя и дату строки менять нельзя (вчерашнюю failed не сделать сегодняшней)', async () => {
    await fixture('failed', { date: day(-1) });
    const moveDay = await update(`status = 'sending', sent_on = ${q(TODAY)}`, USER_A, day(-1));
    await reset();
    await fixture('failed', { date: day(-1) });
    const moveUser = await update(`status = 'sending', user_id = ${q(USER_B)}`, USER_A, day(-1));
    return [moveDay.code === '23514' && moveUser.code === '23514' && await state(USER_A, day(-1)) === 'failed',
      `смена даты: ${outcome(moveDay)}; смена получателя: ${outcome(moveUser)}`];
  });

  // ===== Отказавшийся не возвращается =====
  const OUT = 'Отказ от писем';
  const optOut = async () => {
    await as(two, 'authenticated', USER_A);
    await two.must('insert into public.reminder_settings (email) values (false)');
  };
  const emailFlag = async () => {
    await as(db, 'admin');
    return db.value(`select email from public.reminder_settings where user_id = ${q(USER_A)}`);
  };
  await check('R1', OUT, 'письма выключены → бронь отклонена, записи нет', async () => {
    await optOut();
    const got = await call(claimSql());
    return [got === 'f' && await state() === NONE, `бронь отказавшегося: ${got}; состояние: ${await state()}`];
  });
  await check('R2', OUT, 'отказался после неудачной отправки → повтор отклонён', async () => {
    await fixture('failed');
    await optOut();
    const got = await call(claimSql());
    return [got === 'f' && await state() === 'failed', `повторная бронь: ${got}; статус: ${await state()}`];
  });
  await check('R3', OUT, 'вернуть в получатели может только сам пользователь', async () => {
    await optOut();
    const set = 'update public.reminder_settings set email = true returning user_id';
    const server = await (await as(one, 'service_role')).query(set);
    const other = await (await as(one, 'authenticated', USER_B)).query(set);
    const guest = await (await as(one, 'anon')).query(set);
    const still = await emailFlag();
    const own = await (await as(one, 'authenticated', USER_A)).query(set);
    const after = await call(claimSql());
    const text = (r) => r.ok ? `изменено строк: ${r.rows.length}` : `отказ ${r.code}`;
    return [server.code === '42501' && other.ok && other.rows.length === 0 && guest.code === '42501' && still === 'f' &&
      own.ok && own.rows.length === 1 && after === 't',
    `сервер: ${text(server)}; другой пользователь: ${text(other)}; гость: ${text(guest)}; письма: ${still}; ` +
    `сам пользователь: ${text(own)}, после этого бронь: ${after}`];
  });

  // ===== Кто может делать переходы =====
  await check('P1', 'Права', 'переходы делает только сервер и только функциями', async () => {
    await fixture('sending', { age: 20 });
    const got = [];
    for (const [who, user] of [['authenticated', USER_A], ['anon', null]]) {
      await as(one, who, user);
      for (const sql of [claimSql(), finishSql(true), STALE_SQL]) got.push(answer(await one.query(sql)));
    }
    await as(one, 'service_role');
    for (const sql of [
      `insert into public.reminder_log (user_id, sent_on, task_count, status) values (${q(USER_B)}, ${q(TODAY)}, 1, 'sending')`,
      "update public.reminder_log set status = 'sent'", 'delete from public.reminder_log']) {
      got.push((await one.query(sql)).code || 'выполнено');
    }
    return [got.every((code) => code === '42501') && await state() === 'sending',
      `пользователь и гость (бронь, итог, закрытие) и сервер напрямую (insert, update, delete): ${got.join(' ')}; статус: ${await state()}`];
  });

  // ===== Все пары сразу =====
  const ALL = 'Вся таблица';
  await check('M1', ALL, 'прямая запись: из 20 пар «из → в» проходят только 5 разрешённых', async () => {
    const lines = [`${'из \\ в'.padEnd(12)}${STATUSES.map((s) => s.padEnd(10)).join('')}`];
    let wrong = 0;
    for (const from of STATES) {
      let line = from.padEnd(12);
      for (const to of STATUSES) {
        await reset();
        if (from !== NONE) await fixture(from);
        const result = from === NONE
          ? await adminTry(`insert into public.reminder_log (user_id, sent_on, task_count, status) values (${q(USER_A)}, ${q(TODAY)}, 1, ${q(to)})`)
          : await update(`status = ${q(to)}`);
        const passed = result.ok && await state() === to;
        const expected = ALLOWED.includes(`${from}→${to}`);
        if (passed !== expected) wrong++;
        line += ((passed ? 'да' : '—') + (passed === expected ? '' : ' !')).padEnd(10);
      }
      lines.push(line);
    }
    lines.push(`расхождений с таблицей: ${wrong}`);
    return [wrong === 0, lines.join('\n')];
  });
  await check('M2', ALL, 'действия: 5 состояний × 4 действия дают результат из таблицы', async () => {
    const sql = [claimSql(), finishSql(true), finishSql(false), STALE_SQL];
    const lines = [`${'состояние'.padEnd(12)}${ACTIONS.map((a) => a.padEnd(19)).join('')}`];
    let wrong = 0;
    for (const from of STATES) {
      let line = from.padEnd(12);
      for (let i = 0; i < sql.length; i++) {
        await reset();
        let cell;
        try {
          if (from !== NONE) await fixture(from, { age: ACTIONS[i] === 'закрытие зависших' ? 20 : 0 });
          cell = `${await call(sql[i])} → ${await state()}`;
        } catch (error) {
          cell = 'нет строки';
        }
        const ok = cell === EXPECTED_ACTIONS[from][i];
        if (!ok) wrong++;
        line += (cell + (ok ? '' : ' !')).padEnd(19);
      }
      lines.push(line);
    }
    lines.push(`расхождений с таблицей: ${wrong}`);
    return [wrong === 0, lines.join('\n')];
  });

  // ===== Только один раз: два соединения одновременно =====
  const ONCE = 'Только один раз';
  const count = async (table) => { await as(db, 'admin'); return db.value(`select count(*) from public.${table}`); };
  const both = async (role, user) => { await as(one, role, user); await as(two, role, user); };

  await check('U1', ONCE, 'два запуска рассылки одновременно: бронь получает один', async () => {
    await both('service_role');
    const r = await race(claimSql(), claimSql());
    const n = await count('reminder_log');
    return [answer(r.first) === 't' && r.blocked && answer(r.second) === 'f' && n === '1',
      `${raceText(r, answer)}; строк в журнале: ${n}`];
  });
  await check('U2', ONCE, 'два повтора неудавшегося письма одновременно: бронь получает один', async () => {
    await fixture('failed');
    await both('service_role');
    const r = await race(claimSql(), claimSql());
    const n = await count('reminder_log');
    return [answer(r.first) === 't' && r.blocked && answer(r.second) === 'f' && n === '1',
      `${raceText(r, answer)}; строк: ${n}, статус: ${await state()}`];
  });
  await check('U3', ONCE, 'два итога одновременно («ушло» и «сбой»): записан только первый', async () => {
    await fixture('sending');
    await both('service_role');
    const r = await race(finishSql(true), finishSql(false, USER_A, TODAY, 'поздний сбой'));
    return [answer(r.first) === 't' && r.blocked && answer(r.second) === 'f' && await state() === 'sent',
      `${raceText(r, answer)}; статус: ${await state()}`];
  });
  await check('U4', ONCE, 'закрытие зависшей и запоздавший итог одновременно: побеждает один', async () => {
    await fixture('sending', { age: 20 });
    await both('service_role');
    const r = await race(STALE_SQL, finishSql(true));
    return [answer(r.first) === '1' && r.blocked && answer(r.second) === 'f' && await state() === 'unknown',
      `${raceText(r, answer)}; статус: ${await state()}`];
  });
  await check('U5', ONCE, 'две вкладки одновременно «Сохранить» впервые: строка настроек одна', async () => {
    await both('authenticated', USER_A);
    const r = await race('insert into public.reminder_settings (email) values (false)',
      'insert into public.reminder_settings (email) values (true)');
    const n = await count('reminder_settings');
    return [r.first.ok && r.blocked && r.second.code === '23505' && n === '1' && await emailFlag() === 'f',
      `${raceText(r, outcome)}; строк настроек: ${n}`];
  });
  await check('U6', ONCE, 'два одновременных «Добавить» одной задачи: задача одна', async () => {
    await both('authenticated', USER_A);
    const insert = `insert into public.tasks (id, title) values (${q(TASK_ID)}, 'Отчёт')`;
    const r = await race(insert, insert);
    const n = await count('tasks');
    return [r.first.ok && r.blocked && r.second.code === '23505' && n === '1', `${raceText(r, outcome)}; задач: ${n}`];
  });

  // ===== Проверочный запрос для рабочей базы =====
  await check('K1', 'Рабочая база', 'запрос reminders_status_check.sql: 5 строк PASS', async () => {
    await as(db, 'admin');
    const r = await db.must(read('../regression/reminders_status_check.sql').replace(/^--.*$/gm, ''));
    const verdicts = r.rows.map((row) => `${row[0]} ${row[2]}`);
    return [r.rows.length === 5 && r.rows.every((row) => row[2] === 'PASS'), verdicts.join(', ')];
  });

  for (const conn of [db, one, two]) conn.close();
  return results;
}

// ---------- Запуск ----------
const broken = readdirSync(new URL('broken/', here)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
// --short — по строке на проверку, чтобы весь прогон помещался в окне терминала
const short = process.argv.includes('--short');
const named = process.argv.slice(2).filter((a) => a !== '--short');
const variants = named.length ? named : short ? ['correct'] : ['correct', ...broken];

// Цветной вывод короткого режима
function printShort() {
  const paint = (pass, text) => `\x1b[${pass ? '42' : '41'};97;1m ${text} \x1b[0m`;
  console.log(`Команда: ${report.command}`);
  console.log(`Среда: ${report.postgres.split(',')[0]} — локальный временный сервер, не рабочая база`);
  console.log(`Запуск: ${new Date(report.started).toLocaleString('ru-RU')}, коммит ${report.commit}`);
  for (const v of report.variants) {
    console.log(`\nВариант ${v.name}: ${v.patch ? v.patch.title : 'правильный код'}`);
    for (const c of v.cases) console.log(`${paint(c.pass, c.pass ? 'PASS' : 'FAIL')} ${c.id.padEnd(3)} ${c.name}`);
    const verdict = v.patch
      ? (v.asExpected ? 'поломка поймана' : 'поломка НЕ поймана')
      : (v.failed.length ? 'есть ошибки' : 'все проверки прошли');
    console.log(paint(v.failed.length === 0, `PASS ${v.cases.length - v.failed.length}, FAIL ${v.failed.length} — ${verdict}`));
  }
}

let commit = '?';
try {
  commit = execFileSync('git', ['-C', fileURLToPath(here), 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
} catch { /* без git */ }

const report = { started: new Date().toISOString(), commit, command: ('node tests/status/test_status.mjs ' + process.argv.slice(2).join(' ')).trim(), variants: [] };
const server = await startServer();
try {
  const root = await server.connect();
  report.postgres = await root.value('select version()');
  for (const name of variants) {
    const patch = name === 'correct' ? null : JSON.parse(read(`broken/${name}.json`));
    const database = await createDatabase(server, root, name, patch);
    const cases = await runChecks(server, database);
    const failed = cases.filter((c) => !c.pass).map((c) => c.id);
    const asExpected = patch ? patch.expected_failures.every((id) => failed.includes(id)) : failed.length === 0;
    report.variants.push({ name, patch, cases, failed, asExpected });
  }
} finally {
  server.stop();
}

const lines = [`Запуск ${report.started}, коммит ${report.commit} + рабочие изменения`, `Команда: ${report.command}`,
  `Среда: ${report.postgres}`, 'Локальный временный сервер и имитация Supabase. Не рабочая база.', ''];
for (const v of report.variants) {
  const title = v.patch ? v.patch.title : 'правильный код';
  lines.push(`${v.asExpected ? 'OK ' : '!! '}${v.name}: ${title}`);
  lines.push(`   проверок ${v.cases.length}, FAIL: ${v.failed.join(', ') || '—'}` +
    (v.patch ? `  (обязаны упасть: ${v.patch.expected_failures.join(', ')})` : ''));
  for (const c of v.cases) {
    if (v.name !== 'correct' && v.asExpected && !v.patch.expected_failures.includes(c.id)) continue;
    lines.push(`   ${c.pass ? 'PASS' : 'FAIL'} ${c.id.padEnd(3)} [${c.group}] ${c.name}`);
    for (const fact of String(c.facts).split('\n')) lines.push(`            ${fact}`);
  }
  lines.push('');
}
// Каждая проверка обязана падать хотя бы на одной поломке
const full = process.argv.length <= 2;
const ids = report.variants[0].cases.map((c) => c.id);
const uncovered = full ? ids.filter((id) => !report.variants.some((v) => v.patch && v.patch.expected_failures.includes(id) && v.failed.includes(id))) : [];
const success = report.variants.every((v) => v.asExpected) && uncovered.length === 0;
if (full) lines.push(`Проверок: ${ids.length}. Без поломки, на которой они падают: ${uncovered.join(', ') || 'нет'}.`);
lines.push('ИТОГ: ' + (success ? 'УСПЕХ' : 'НЕУДАЧА'));
if (short) printShort();
else console.log(lines.join('\n'));
if (full) {
  mkdirSync(new URL('results/', here), { recursive: true });
  writeFileSync(new URL('results/status.txt', here), lines.join('\n') + '\n', 'utf8');
  writeFileSync(new URL('results/status.json', here), JSON.stringify(report, null, 1) + '\n', 'utf8');
}
process.exitCode = success ? 0 : 1;
