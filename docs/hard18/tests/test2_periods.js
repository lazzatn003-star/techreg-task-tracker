// HARD №18 — Тест 2.
// Правила: у пользователя не больше одного активного рабочего периода;
// период, на который ссылаются задачи, удалить нельзя.
// Среда: PGlite (настоящий PostgreSQL) + имитация окружения Supabase.
// Проверяются ограничения базы из тестовой миграции 2.

import { asUser, asAdmin, attempt, USER_A, USER_B } from './harness.js';

const insertPeriod = 'insert into public.work_periods (title, starts_on, is_active) values ($1, $2, $3) returning id';

export async function run(db, report) {
  const check = report.check;

  await asAdmin(db);
  await db.query('insert into auth.users (id, email) values ($1, $2), ($3, $4)',
    [USER_A, 'a@test.local', USER_B, 'b@test.local']);

  await asUser(db, USER_A);
  const p1 = await attempt(db, insertPeriod, ['Осень 2026', '2026-09-01', true]);
  check('T2.1', 'Первый активный период создаётся', p1.ok, p1.message);
  const p1id = p1.ok && p1.rows[0].id;

  const p2active = await attempt(db, insertPeriod, ['Зима 2026', '2026-12-01', true]);
  check('T2.2', 'Второй активный период того же пользователя отклонён (23505)',
    !p2active.ok && p2active.code === '23505', p2active.ok ? 'создан — ПРАВИЛО НАРУШЕНО' : p2active.code + ' ' + p2active.message);

  const p2 = await attempt(db, insertPeriod, ['Зима 2026 (план)', '2026-12-01', false]);
  const activate = p2.ok
    ? await attempt(db, 'update public.work_periods set is_active = true where id = $1', [p2.rows[0].id])
    : { ok: false, code: 'setup', message: p2.message };
  check('T2.3', 'Неактивный период создаётся, но сделать его вторым активным нельзя (23505)',
    p2.ok && !activate.ok && activate.code === '23505', activate.ok ? 'активирован — ПРАВИЛО НАРУШЕНО' : activate.code + ' ' + activate.message);
  const p2id = p2.ok && p2.rows[0].id;

  await asUser(db, USER_B);
  const pb = await attempt(db, insertPeriod, ['Период B', '2026-09-01', true]);
  check('T2.4', 'У другого пользователя может быть свой активный период', pb.ok, pb.message);

  await asUser(db, USER_A);
  const task = await attempt(db,
    "insert into public.tasks (title, period_id) values ('Задача в периоде', $1) returning id", [p1id]);
  check('T2.5', 'Задачу можно привязать к своему периоду', task.ok, task.message);

  const del = await attempt(db, 'delete from public.work_periods where id = $1', [p1id]);
  const left = await attempt(db,
    'select (select count(*)::int from public.work_periods where id = $1) as periods, (select count(*)::int from public.tasks where period_id = $1) as tasks', [p1id]);
  check('T2.6', 'Период с задачами удалить нельзя (23503), период и задача на месте',
    !del.ok && del.code === '23503' && left.ok && left.rows[0].periods === 1 && left.rows[0].tasks === 1,
    (del.ok ? 'удалён — ПРАВИЛО НАРУШЕНО; ' : del.code + '; ') + JSON.stringify(left.rows));

  const delEmpty = await attempt(db, 'delete from public.work_periods where id = $1 returning id', [p2id]);
  check('T2.7', 'Период без задач удаляется', delEmpty.ok && delEmpty.rows.length === 1, delEmpty.message);

  await asUser(db, USER_B);
  const foreign = await attempt(db,
    "insert into public.tasks (title, period_id) values ('Чужой период', $1)", [p1id]);
  check('T2.8', 'Нельзя привязать задачу к чужому периоду (23503)',
    !foreign.ok && foreign.code === '23503', foreign.ok ? 'привязана — ОШИБКА' : foreign.code + ' ' + foreign.message);
  const seen = await attempt(db, 'select count(*)::int as n from public.work_periods where id = $1', [p1id]);
  check('T2.9', 'Чужие периоды не видны (RLS)', seen.ok && seen.rows[0].n === 0, seen.ok && seen.rows[0].n);

  await asUser(db, USER_A);
  const plain = await attempt(db, "insert into public.tasks (title) values ('Задача без периода') returning period_id");
  check('T2.10', 'Задачи без периода работают как раньше (period_id = null)',
    plain.ok && plain.rows[0].period_id === null, plain.message);

  await asAdmin(db);
  const delUser = await attempt(db, 'delete from auth.users where id = $1', [USER_A]);
  const rest = await attempt(db,
    'select (select count(*)::int from public.tasks where user_id = $1) as tasks, (select count(*)::int from public.work_periods where user_id = $1) as periods', [USER_A]);
  check('T2.11', 'Удаление пользователя каскадом удаляет его задачи и периоды (без ошибки)',
    delUser.ok && rest.ok && rest.rows[0].tasks === 0 && rest.rows[0].periods === 0,
    (delUser.ok ? '' : delUser.code + ' ' + delUser.message + '; ') + JSON.stringify(rest.rows));
}
