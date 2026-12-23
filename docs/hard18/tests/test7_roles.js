// Тест 7 — роли «пользователь» и «админ» (EASY №16, шаг 3):
// supabase/migrations/20261118100000_roles_admin.sql.
//
// Главное: роль проверяет СЕРВЕР. Все проверки — прямые SQL-запросы от имени
// ролей API (anon, authenticated с auth.uid()), как запросы из браузера мимо
// интерфейса.
//   * обычный пользователь прямым запросом не видит чужие задачи, не может
//     вызвать admin_list_tasks и не может сделать себя админом (ни update, ни insert);
//   * админ через admin_list_tasks видит задачи всех, но личный список
//     (select из tasks) — только свои, менять чужие задачи нельзя;
//   * миграция безопасна для базы в состоянии рабочей: данные, права и
//     политики tasks не меняются; повтор не портит; откат работает.
// Среда: PGlite + ИМИТАЦИЯ окружения Supabase. База — 001 и 001b (как рабочая),
// права Supabase по умолчанию — худший случай (как в тесте 6).

import { asAdmin, asUser, asAnon, attempt, text, FILES, USER_A, USER_B, USER_C } from './harness.js';

const USER_D = '44444444-4444-4444-8444-444444444444';

const SNAP = {
  tasks: "select count(*)::int n, md5(coalesce(string_agg(t::text, '|' order by t.id), '')) h from public.tasks t",
  users: "select count(*)::int n, md5(coalesce(string_agg(u::text, '|' order by u.id), '')) h from auth.users u",
  rights: `select md5(string_agg(r || ':' || p || ':' || has_table_privilege(r, 'public.tasks', p)::text, ',' order by r, p)) h
             from unnest(array['anon','authenticated','service_role']) r,
                  unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
  columns: `select md5(string_agg(r || ':' || c.column_name || ':' || has_column_privilege(r, 'public.tasks', c.column_name, 'UPDATE')::text, ',' order by r, c.column_name)) h
              from unnest(array['anon','authenticated']) r, information_schema.columns c
             where c.table_schema = 'public' and c.table_name = 'tasks'`,
  policies: `select count(*)::int n, md5(string_agg(policyname || cmd || coalesce(qual, '') || coalesce(with_check, '') || array_to_string(roles, ','), '|' order by policyname)) h
               from pg_policies where schemaname = 'public' and tablename = 'tasks'`,
  rls: "select relrowsecurity::text h from pg_class where oid = 'public.tasks'::regclass"
};

async function snapshot(db) {
  await asAdmin(db);
  const out = {};
  for (const [k, sql] of Object.entries(SNAP)) {
    const r = (await db.query(sql)).rows[0];
    out[k] = (r.n !== undefined ? r.n + '/' : '') + r.h;
  }
  return out;
}
const same = (a, b, keys) => keys.every(k => a[k] === b[k]);
const diff = (a, b) => Object.keys(a).filter(k => a[k] !== b[k]).join(',') || 'нет';

async function tryExec(db, sql) {
  try {
    await db.exec(sql);
    return { ok: true };
  } catch (e) {
    try { await db.exec('rollback'); } catch (x) { /* транзакции уже нет */ }
    return { ok: false, code: e.code, message: String(e.message || e) };
  }
}

// Проверка только на чтение (prod_check.sql, roles_check.sql): все строки PASS?
async function readOnlyCheck(db, path) {
  await asAdmin(db);
  const sql = await text(path);
  const r = await attempt(db, sql);
  if (!r.ok) return { pass: false, detail: r.message };
  const rows = r.rows.map(x => x.n + ':' + x['итог'] + (x['итог'] === 'PASS' ? '' : ' ' + x['проверка'] + ' — ' + x['подробности']));
  return { pass: r.rows.length > 0 && r.rows.every(x => x['итог'] === 'PASS'), detail: rows.join('; ') };
}

const roleOf = async (db, id) => {
  await asAdmin(db);
  const r = (await db.query('select role from public.profiles where id = $1', [id])).rows;
  return r.length ? r[0].role : null;
};

export async function run(db, report) {
  const check = report.check;
  const migration = db.__migrations['005'];

  // --- Окружение как в рабочем проекте ---
  await asAdmin(db);
  await db.exec(`
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  await db.query("insert into auth.users (id, email, email_confirmed_at) values ($1, 'a@test.local', now()), ($2, 'b@test.local', now())", [USER_A, USER_B]);
  await db.query(`insert into public.tasks (user_id, title, priority, deadline, status, created_at) values
    ($1, 'Задача A1', 'high', '2026-12-01', 'todo', '2026-11-15T10:00:00Z'),
    ($1, 'Задача A2', 'low', null, 'done', '2026-11-15T11:00:00Z'),
    ($2, 'Задача B1', 'medium', '2026-11-30', 'in_progress', '2026-11-15T12:00:00Z')`, [USER_A, USER_B]);
  const before = await snapshot(db);

  // T7.1 — применение
  const applied = await tryExec(db, migration);
  await asAdmin(db);
  const objs = (await db.query(`select to_regclass('public.profiles') t, to_regprocedure('public.is_admin()') f1,
      to_regprocedure('public.admin_list_tasks()') f2, to_regprocedure('public.handle_new_user()') f3,
      (select count(*)::int from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created') trg`)).rows[0];
  check('T7.1', 'Миграция применяется без ошибок: таблица profiles, функции is_admin, admin_list_tasks, handle_new_user, триггер на auth.users',
    applied.ok && objs.t && objs.f1 && objs.f2 && objs.f3 && objs.trg === 1, applied.ok ? JSON.stringify(objs) : applied.message);

  // T7.2 — данные, права и политики tasks не изменены; prod_check.sql весь PASS
  const after = await snapshot(db);
  const prod = await readOnlyCheck(db, FILES.prodCheck);
  check('T7.2', 'Задачи и пользователи не изменены; права, политики (ровно 4) и RLS у tasks прежние; prod_check.sql — все PASS',
    same(before, after, Object.keys(before)) && after.tasks.startsWith('3/') && after.policies.startsWith('4/') && prod.pass,
    'отличия: ' + diff(before, after) + '; prod_check: ' + prod.detail);

  // T7.3 — профили для существующих пользователей
  await asAdmin(db);
  const prof = (await db.query('select id, role from public.profiles order by id')).rows;
  check('T7.3', 'У существующих пользователей появились профили с ролью user (админов нет)',
    prof.length === 2 && prof.every(p => p.role === 'user') && prof[0].id === USER_A && prof[1].id === USER_B, JSON.stringify(prof));

  // T7.4 — новый пользователь получает профиль автоматически
  await db.query("insert into auth.users (id, email, email_confirmed_at) values ($1, 'c@test.local', now())", [USER_C]);
  const roleC = await roleOf(db, USER_C);
  check('T7.4', 'Регистрация нового пользователя: профиль создан триггером, роль user', roleC === 'user', 'роль C: ' + roleC);

  // T7.5 — пользователь A прямым запросом видит только свои задачи и свой профиль
  await asUser(db, USER_A);
  const aTasks = await attempt(db, 'select title from public.tasks order by title');
  const aProfiles = await attempt(db, 'select id, role from public.profiles');
  check('T7.5', 'Пользователь A: select из tasks без фильтра — только свои 2 задачи; select из profiles — только своя строка',
    aTasks.ok && aTasks.rows.map(r => r.title).join() === 'Задача A1,Задача A2' &&
    aProfiles.ok && aProfiles.rows.length === 1 && aProfiles.rows[0].id === USER_A && aProfiles.rows[0].role === 'user',
    JSON.stringify({ tasks: aTasks.rows || aTasks.message, profiles: aProfiles.rows || aProfiles.message }));

  // T7.6 — пользователь не админ: is_admin false, admin_list_tasks — 42501
  await asUser(db, USER_A);
  const aIs = await attempt(db, 'select public.is_admin() v');
  const aList = await attempt(db, 'select public.admin_list_tasks() v');
  check('T7.6', 'Пользователь A (user): is_admin() = false, admin_list_tasks() — отказ 42501, задачи не возвращены',
    aIs.ok && aIs.rows[0].v === false && !aList.ok && aList.code === '42501',
    JSON.stringify({ is_admin: aIs.rows ? aIs.rows[0].v : aIs.message, list: aList.ok ? 'ВЕРНУЛА ' + JSON.stringify(aList.rows[0].v).slice(0, 200) : aList.code + ' ' + aList.message }));

  // T7.7 — пользователь не может сделать себя админом через update / delete
  await asUser(db, USER_A);
  const upd = await attempt(db, "update public.profiles set role = 'admin' where id = $1 returning role", [USER_A]);
  await asUser(db, USER_A);
  const del = await attempt(db, 'delete from public.profiles where id = $1 returning id', [USER_A]);
  const roleA1 = await roleOf(db, USER_A);
  check('T7.7', 'Пользователь A: update profiles set role = admin и delete своего профиля — отказ 42501 (нет права), роль осталась user',
    !upd.ok && upd.code === '42501' && !del.ok && del.code === '42501' && roleA1 === 'user',
    JSON.stringify({ update: upd.ok ? 'выполнен: ' + JSON.stringify(upd.rows) : upd.code, delete: del.ok ? 'выполнен: ' + JSON.stringify(del.rows) : del.code, role: roleA1 }));

  // T7.8 — пользователь без профиля не может вставить себе профиль с role = admin
  await asAdmin(db);
  await db.query("insert into auth.users (id, email, email_confirmed_at) values ($1, 'd@test.local', now())", [USER_D]);
  await db.query('delete from public.profiles where id = $1', [USER_D]); // профиль потерян (худший случай)
  await asUser(db, USER_D);
  const ins = await attempt(db, "insert into public.profiles (id, role) values ($1, 'admin') returning role", [USER_D]);
  await asUser(db, USER_D);
  const dIs = await attempt(db, 'select public.is_admin() v');
  const roleD = await roleOf(db, USER_D);
  check('T7.8', 'Пользователь D без профиля: insert в profiles с role = admin — отказ 42501, is_admin() = false',
    !ins.ok && ins.code === '42501' && roleD === null && dIs.ok && dIs.rows[0].v === false,
    JSON.stringify({ insert: ins.ok ? 'выполнен: ' + JSON.stringify(ins.rows) : ins.code, role: roleD, is_admin: dIs.rows ? dIs.rows[0].v : dIs.message }));

  // T7.9 — посетитель без входа
  await asAnon(db);
  const anIs = await attempt(db, 'select public.is_admin() v');
  await asAnon(db);
  const anList = await attempt(db, 'select public.admin_list_tasks() v');
  await asAnon(db);
  const anProf = await attempt(db, 'select * from public.profiles');
  check('T7.9', 'Без входа (anon): is_admin, admin_list_tasks и select из profiles — отказ 42501',
    !anIs.ok && anIs.code === '42501' && !anList.ok && anList.code === '42501' && !anProf.ok && anProf.code === '42501',
    JSON.stringify({ is_admin: anIs.code || 'выполнен', list: anList.code || 'выполнен', profiles: anProf.code || 'выполнен' }));

  // T7.10 — владелец назначает A админом (тот же SQL, что в README), A видит все задачи
  await asAdmin(db);
  const assign = (await db.query(`update public.profiles
      set role = 'admin'
      where id = (select id from auth.users where email = 'a@test.local')
      returning id, role`)).rows;
  await asUser(db, USER_A);
  const aIs2 = await attempt(db, 'select public.is_admin() v');
  await asUser(db, USER_A);
  const all = await attempt(db, 'select public.admin_list_tasks() v');
  const list = all.ok ? all.rows[0].v : [];
  const byTitle = Object.fromEntries((list || []).map(t => [t.title, t]));
  check('T7.10', 'SQL владельца назначает A админом (1 строка); admin_list_tasks() у A — все 3 задачи A и B с почтой владельца, новые сверху',
    assign.length === 1 && assign[0].role === 'admin' && aIs2.ok && aIs2.rows[0].v === true && all.ok &&
    list.map(t => t.title).join() === 'Задача B1,Задача A2,Задача A1' &&
    byTitle['Задача B1'].owner_email === 'b@test.local' && byTitle['Задача B1'].user_id === USER_B &&
    byTitle['Задача A1'].owner_email === 'a@test.local' && byTitle['Задача B1'].status === 'in_progress' &&
    byTitle['Задача B1'].deadline === '2026-11-30',
    JSON.stringify({ assign, is_admin: aIs2.rows && aIs2.rows[0].v, list: all.ok ? list.map(t => t.title + '/' + t.owner_email) : all.message }));

  // T7.11 — личный список админа не смешивается с чужими задачами
  await asUser(db, USER_A);
  const adminOwn = await attempt(db, 'select title from public.tasks order by title');
  check('T7.11', 'Админ A: select из tasks без фильтра (личный список приложения) — по-прежнему только свои 2 задачи',
    adminOwn.ok && adminOwn.rows.map(r => r.title).join() === 'Задача A1,Задача A2', JSON.stringify(adminOwn.rows || adminOwn.message));

  // T7.12 — админ только читает: чужие задачи и роли не меняет
  await asAdmin(db);
  const b1 = (await db.query("select id, title, status from public.tasks where title = 'Задача B1'")).rows[0];
  await asUser(db, USER_A);
  const updB = await attempt(db, "update public.tasks set title = 'Взлом' where id = $1 returning id", [b1.id]);
  await asUser(db, USER_A);
  const delB = await attempt(db, 'delete from public.tasks where id = $1 returning id', [b1.id]);
  await asUser(db, USER_A);
  const roleB = await attempt(db, "update public.profiles set role = 'admin' where id = $1 returning id", [USER_B]);
  await asAdmin(db);
  const b1After = (await db.query('select title, status from public.tasks where id = $1', [b1.id])).rows;
  const roleBAfter = await roleOf(db, USER_B);
  check('T7.12', 'Админ A: update и delete чужой задачи B1 — 0 строк, задача не изменилась; сменить роль B через API — отказ 42501',
    updB.ok && updB.rows.length === 0 && delB.ok && delB.rows.length === 0 && b1After.length === 1 &&
    b1After[0].title === 'Задача B1' && !roleB.ok && roleB.code === '42501' && roleBAfter === 'user',
    JSON.stringify({ update: updB.rows ? updB.rows.length : updB.code, delete: delB.rows ? delB.rows.length : delB.code, b1: b1After, roleB: roleB.code || 'выполнен', roleBAfter }));

  // T7.13 — обычный пользователь B по-прежнему получает отказ
  await asUser(db, USER_B);
  const bIs = await attempt(db, 'select public.is_admin() v');
  await asUser(db, USER_B);
  const bList = await attempt(db, 'select public.admin_list_tasks() v');
  await asUser(db, USER_B);
  const bTasks = await attempt(db, 'select title from public.tasks');
  check('T7.13', 'Пользователь B (user) при назначенном админе: is_admin() = false, admin_list_tasks() — 42501, в tasks только своя задача',
    bIs.ok && bIs.rows[0].v === false && !bList.ok && bList.code === '42501' &&
    bTasks.ok && bTasks.rows.map(r => r.title).join() === 'Задача B1',
    JSON.stringify({ is_admin: bIs.rows ? bIs.rows[0].v : bIs.message, list: bList.ok ? 'ВЕРНУЛА ' + JSON.stringify(bList.rows[0].v).slice(0, 200) : bList.code, tasks: bTasks.rows || bTasks.message }));

  // T7.14 — проверка только на чтение для владельца: все строки PASS
  await asAdmin(db);
  await db.query("insert into public.profiles (id) values ($1) on conflict do nothing", [USER_D]); // вернуть профиль D (T7.8)
  const roles = await readOnlyCheck(db, FILES.rolesCheck);
  check('T7.14', 'tests/regression/roles_check.sql (только чтение) — все 10 строк PASS', roles.pass && roles.detail.split('; ').length === 10, roles.detail);

  // T7.15 — повторный запуск
  const mid = await snapshot(db);
  await asAdmin(db);
  const profBefore = (await db.query("select md5(string_agg(id || role, ',' order by id)) h from public.profiles")).rows[0].h;
  const again = await tryExec(db, migration);
  const afterAgain = await snapshot(db);
  await asAdmin(db);
  const profAfter = (await db.query("select md5(string_agg(id || role, ',' order by id)) h from public.profiles")).rows[0].h;
  check('T7.15', 'Повторный запуск миграции: ошибка «already exists», транзакция откатывается, задачи, профили и роли не изменены',
    !again.ok && /already exists/.test(again.message) && same(mid, afterAgain, Object.keys(mid)) && profBefore === profAfter,
    (again.ok ? 'повтор выполнен без ошибки' : again.message) + '; отличия: ' + diff(mid, afterAgain));

  // T7.16 — откат из конца файла миграции
  const lines = migration.split('\n');
  const start = lines.findIndex(l => l.startsWith('-- Откат'));
  const rollbackSql = lines.slice(start + 1).filter(l => l.startsWith('--   ')).map(l => l.slice(5)).join('\n');
  const rb = await tryExec(db, rollbackSql);
  const afterRollback = await snapshot(db);
  await asAdmin(db);
  const gone = (await db.query(`select to_regclass('public.profiles') t, to_regprocedure('public.is_admin()') f1,
      to_regprocedure('public.admin_list_tasks()') f2, to_regprocedure('public.handle_new_user()') f3,
      (select count(*)::int from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created') trg`)).rows[0];
  const signup = await attempt(db, "insert into auth.users (id, email) values (gen_random_uuid(), 'e@test.local') returning id");
  check('T7.16', 'Откат из конца файла: объекты ролей удалены, задачи и права tasks как до отката, регистрация работает',
    start > 0 && rb.ok && !gone.t && !gone.f1 && !gone.f2 && !gone.f3 && gone.trg === 0 &&
    same(mid, afterRollback, ['tasks', 'rights', 'columns', 'policies', 'rls']) && signup.ok,
    (rb.ok ? 'откат выполнен' : rb.message) + '; осталось: ' + JSON.stringify(gone) + '; отличия: ' + diff(mid, afterRollback));
}
