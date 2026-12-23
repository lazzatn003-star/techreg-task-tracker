// HARD №18 — Тест 1.
// Правило: импорт не перезаписывает уже заполненные поля;
// пустые поля (срок) могут заполняться; существующие значения сохраняются.
// Среда: PGlite (настоящий PostgreSQL) + имитация окружения Supabase.
// Проверяется серверная функция public.import_local_tasks из миграций.

import { asUser, asAnon, asAdmin, attempt, USER_A, USER_B } from './harness.js';

const importSql = 'select public.import_local_tasks($1::jsonb) as r';

export async function run(db, report) {
  const check = report.check;

  await asAdmin(db);
  await db.query('insert into auth.users (id, email) values ($1, $2), ($3, $4)',
    [USER_A, 'a@test.local', USER_B, 'b@test.local']);

  // Первый импорт: две задачи из localStorage (у второй срока нет)
  await asUser(db, USER_A);
  const first = [
    { id: 'local-1', title: 'Подготовить отчёт', priority: 'high', deadline: '2026-12-01', status: 'todo' },
    { id: 'local-2', title: 'Позвонить клиенту', priority: 'low', deadline: '', status: 'in_progress' }
  ];
  const r1 = await attempt(db, importSql, [JSON.stringify(first)]);
  check('T1.1', 'Первый импорт создаёт задачи',
    r1.ok && r1.rows[0].r.inserted === 2, r1.ok ? JSON.stringify(r1.rows[0].r) : r1.message);

  // Пользователь меняет задачу в приложении (как обычное редактирование)
  const edit = await attempt(db,
    "update public.tasks set title = 'Подготовить отчёт (исправлено)', priority = 'medium', status = 'done' where local_id = 'local-1'");
  check('T1.2', 'Пользователь может изменить свою перенесённую задачу', edit.ok, edit.message);

  // Повторный импорт тех же задач со СТАРЫМИ значениями и другими сроками
  const second = [
    { id: 'local-1', title: 'Подготовить отчёт', priority: 'high', deadline: '2027-01-01', status: 'todo' },
    { id: 'local-2', title: 'Позвонить клиенту', priority: 'low', deadline: '2026-12-15', status: 'in_progress' }
  ];
  const r2 = await attempt(db, importSql, [JSON.stringify(second)]);

  const t1 = await attempt(db, "select title, priority, status, deadline::text as deadline from public.tasks where local_id = 'local-1'");
  const t2 = await attempt(db, "select deadline::text as deadline from public.tasks where local_id = 'local-2'");
  const one = t1.ok && t1.rows[0];

  check('T1.3', 'Заполненные поля (название, приоритет, статус) не перезаписаны',
    one && one.title === 'Подготовить отчёт (исправлено)' && one.priority === 'medium' && one.status === 'done',
    JSON.stringify(one));
  check('T1.4', 'Заполненный срок не перезаписан',
    one && one.deadline === '2026-12-01', one && one.deadline);
  check('T1.5', 'Пустой срок заполнен значением из импорта',
    t2.ok && t2.rows[0].deadline === '2026-12-15', t2.ok && t2.rows[0].deadline);

  const count = await attempt(db, 'select count(*)::int as n from public.tasks');
  check('T1.6', 'Повторный импорт не создал дублей', count.ok && count.rows[0].n === 2, count.ok && count.rows[0].n);
  check('T1.7', 'Отчёт импорта: 0 новых, 1 заполненный срок, 1 без изменений',
    r2.ok && r2.rows[0].r.inserted === 0 && r2.rows[0].r.deadline_filled === 1 && r2.rows[0].r.duplicates === 1,
    r2.ok ? JSON.stringify(r2.rows[0].r) : r2.message);

  // Другой пользователь с теми же local_id не затрагивает задачи A
  await asUser(db, USER_B);
  const rb = await attempt(db, importSql, [JSON.stringify([{ id: 'local-1', title: 'Задача B', priority: 'low', deadline: '2026-10-10', status: 'todo' }])]);
  const bCount = await attempt(db, 'select count(*)::int as n from public.tasks');
  await asUser(db, USER_A);
  const aAfter = await attempt(db, "select title, deadline::text as deadline from public.tasks where local_id = 'local-1'");
  check('T1.8', 'Импорт другого пользователя создаёт только его задачи и не меняет задачи A',
    rb.ok && rb.rows[0].r.inserted === 1 && bCount.ok && bCount.rows[0].n === 1 &&
    aAfter.ok && aAfter.rows[0].title === 'Подготовить отчёт (исправлено)' && aAfter.rows[0].deadline === '2026-12-01',
    JSON.stringify(aAfter.rows));

  // Без входа импорт недоступен
  await asAnon(db);
  const anon = await attempt(db, importSql, ['[]']);
  check('T1.9', 'Без входа вызвать импорт нельзя (42501)', !anon.ok && anon.code === '42501', anon.code + ' ' + anon.message);
  await asAdmin(db);
}
