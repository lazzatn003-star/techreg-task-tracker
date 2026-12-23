// Тест 6 — безопасность ПРИМЕНЕНИЯ миграции WhatsApp
// (supabase/migrations/20261116120000_whatsapp_reverse_verification.sql) к базе
// в состоянии рабочей.
//
// Что проверяется:
//   * миграция не меняет существующие задачи, пользователей и способы входа;
//   * не меняет права, политики RLS и функции существующих объектов;
//   * при правах Supabase ПО УМОЛЧАНИЮ (новые таблицы и функции в public
//     получают права anon/authenticated/service_role — так в рабочем проекте,
//     pg_default_acl по MCP 16.11.2026) у браузера нет лишних прав;
//   * повторный запуск ничего не портит; откат из конца файла работает.
// Среда: PGlite + ИМИТАЦИЯ окружения Supabase. База — 001 и 001b (как рабочая),
// данные — тестовые, по объёму как в рабочей (2 пользователя, 3 задачи).

import { asAdmin, USER_A, USER_B } from './harness.js';

const SNAP = {
  tasks: "select count(*)::int n, md5(coalesce(string_agg(t::text, '|' order by t.id), '')) h from public.tasks t",
  users: "select count(*)::int n, md5(coalesce(string_agg(u::text, '|' order by u.id), '')) h from auth.users u",
  identities: "select count(*)::int n, md5(coalesce(string_agg(i::text, '|' order by i.id), '')) h from auth.identities i",
  rights: `select md5(string_agg(r || ':' || p || ':' || has_table_privilege(r, 'public.tasks', p)::text, ',' order by r, p)) h
             from unnest(array['anon','authenticated','service_role']) r,
                  unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
  columns: `select md5(string_agg(r || ':' || c.column_name || ':' || has_column_privilege(r, 'public.tasks', c.column_name, 'UPDATE')::text, ',' order by r, c.column_name)) h
              from unnest(array['anon','authenticated']) r, information_schema.columns c
             where c.table_schema = 'public' and c.table_name = 'tasks'`,
  policies: `select count(*)::int n, md5(string_agg(policyname || cmd || coalesce(qual, '') || coalesce(with_check, '') || array_to_string(roles, ','), '|' order by policyname)) h
               from pg_policies where schemaname = 'public' and tablename = 'tasks'`,
  functions: `select md5(string_agg(p.proname || md5(p.prosrc) || coalesce(array_to_string(p.proacl, ' '), ''), '|' order by p.proname)) h
                from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('import_local_tasks', 'set_updated_at')`,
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

export async function run(db, report) {
  const check = report.check;
  const migration = db.__migrations['004'];

  // --- Окружение как в рабочем проекте ---
  await asAdmin(db);
  // Права Supabase по умолчанию (худший случай из pg_default_acl рабочего проекта:
  // все права на новые таблицы, последовательности и функции в public)
  await db.exec(`
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  // Данные (тестовые): 2 пользователя с email, способы входа, 3 задачи
  await db.query("insert into auth.users (id, email, email_confirmed_at) values ($1, 'a@test.local', now()), ($2, 'b@test.local', now())", [USER_A, USER_B]);
  await db.query("insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1::uuid, 'email', $1::text, '{\"email_verified\": true}'), ($2::uuid, 'email', $2::text, '{\"email_verified\": true}')", [USER_A, USER_B]);
  await db.query(`insert into public.tasks (user_id, title, priority, deadline, status) values
    ($1, 'Задача A1', 'high', '2026-12-01', 'todo'), ($1, 'Задача A2', 'low', null, 'done'), ($2, 'Задача B1', 'medium', '2026-11-30', 'in_progress')`, [USER_A, USER_B]);
  const before = await snapshot(db);

  // T6.1 — применение
  const applied = await tryExec(db, migration);
  await asAdmin(db);
  const objs = (await db.query(`select to_regnamespace('whatsapp_private') s, to_regclass('public.whatsapp_links') l,
    to_regprocedure('public.request_whatsapp_code(text)') f1, to_regprocedure('public.consume_whatsapp_code(text,text,text)') f2,
    to_regprocedure('public.finish_whatsapp_link(text,boolean,text)') f3`)).rows[0];
  check('T6.1', 'Миграция применяется одной командой без ошибок, созданы схема, таблица и 3 функции API',
    applied.ok && objs.s && objs.l && objs.f1 && objs.f2 && objs.f3, applied.ok ? JSON.stringify(objs) : applied.message);

  // T6.2 — данные
  const after = await snapshot(db);
  check('T6.2', 'Задачи, пользователи и способы входа не изменены (количество и содержимое совпадают построчно)',
    same(before, after, ['tasks', 'users', 'identities']) && after.tasks.startsWith('3/') && after.users.startsWith('2/'),
    'tasks ' + after.tasks + ', users ' + after.users + ', identities ' + after.identities + '; отличия: ' + diff(before, after));

  // T6.3 — права и политики существующих объектов
  check('T6.3', 'Права на tasks (таблица и столбцы), политики RLS, функции import_local_tasks и set_updated_at не изменены',
    same(before, after, ['rights', 'columns', 'policies', 'functions', 'rls']), 'отличия: ' + diff(before, after));

  // T6.4 — права на новую таблицу при правах Supabase по умолчанию
  const tablePriv = (await db.query(`select r, p, has_table_privilege(r, 'public.whatsapp_links', p) g
      from unnest(array['anon','authenticated']) r,
           unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`)).rows;
  const granted = tablePriv.filter(x => x.g).map(x => x.r + ':' + x.p);
  const pol = (await db.query(`select policyname, cmd, roles::text roles, qual from pg_policies where tablename = 'whatsapp_links'`)).rows;
  const rls = (await db.query(`select relrowsecurity r from pg_class where oid = 'public.whatsapp_links'::regclass`)).rows[0].r;
  check('T6.4', 'whatsapp_links при правах Supabase по умолчанию: anon — ничего, authenticated — только SELECT; RLS включён, одна политика «своя строка»',
    granted.join() === 'authenticated:SELECT' && rls === true && pol.length === 1 && pol[0].cmd === 'SELECT' && /auth\.uid\(\)/.test(pol[0].qual),
    'права: ' + (granted.join() || 'нет') + '; политики: ' + JSON.stringify(pol));

  // T6.5 — функции и закрытая схема
  const fn = (await db.query(`select
      has_function_privilege('anon', 'public.request_whatsapp_code(text)', 'EXECUTE') a_req,
      has_function_privilege('authenticated', 'public.request_whatsapp_code(text)', 'EXECUTE') u_req,
      has_function_privilege('anon', 'public.consume_whatsapp_code(text,text,text)', 'EXECUTE') a_con,
      has_function_privilege('authenticated', 'public.consume_whatsapp_code(text,text,text)', 'EXECUTE') u_con,
      has_function_privilege('service_role', 'public.consume_whatsapp_code(text,text,text)', 'EXECUTE') s_con,
      has_function_privilege('anon', 'public.finish_whatsapp_link(text,boolean,text)', 'EXECUTE') a_fin,
      has_function_privilege('authenticated', 'public.finish_whatsapp_link(text,boolean,text)', 'EXECUTE') u_fin,
      has_function_privilege('service_role', 'public.finish_whatsapp_link(text,boolean,text)', 'EXECUTE') s_fin,
      has_function_privilege('anon', 'public.unlink_whatsapp()', 'EXECUTE') a_unl,
      has_function_privilege('authenticated', 'public.unlink_whatsapp()', 'EXECUTE') u_unl,
      has_schema_privilege('anon', 'whatsapp_private', 'USAGE') a_s,
      has_schema_privilege('authenticated', 'whatsapp_private', 'USAGE') u_s,
      has_schema_privilege('service_role', 'whatsapp_private', 'USAGE') s_s,
      (select bool_and(p.prosecdef and array_to_string(p.proconfig, ',') = 'search_path=""') from pg_proc p
        where p.oid in ('public.request_whatsapp_code(text)'::regprocedure, 'public.consume_whatsapp_code(text,text,text)'::regprocedure,
                        'public.finish_whatsapp_link(text,boolean,text)'::regprocedure, 'public.unlink_whatsapp()'::regprocedure)) secdef`)).rows[0];
  check('T6.5', 'Функции: код запрашивает только authenticated, сообщение обрабатывает и привязку завершает только service_role; закрытая схема недоступна ролям API; security definer с пустым search_path',
    !fn.a_req && fn.u_req && !fn.a_con && !fn.u_con && fn.s_con && !fn.a_fin && !fn.u_fin && fn.s_fin && !fn.a_unl && fn.u_unl && !fn.a_s && !fn.u_s && !fn.s_s && fn.secdef, JSON.stringify(fn));

  // T6.6 — повторный запуск
  const again = await tryExec(db, migration);
  const afterAgain = await snapshot(db);
  await asAdmin(db);
  const stillThere = (await db.query("select to_regclass('public.whatsapp_links') l")).rows[0].l;
  check('T6.6', 'Повторный запуск миграции: ошибка «already exists», транзакция откатывается, данные и объекты не изменены',
    !again.ok && /already exists/.test(again.message) && same(before, afterAgain, Object.keys(before)) && stillThere,
    (again.ok ? 'повтор выполнен без ошибки' : again.message) + '; отличия: ' + diff(before, afterAgain));

  // T6.7 — откат из конца файла миграции
  const lines = migration.split('\n');
  const start = lines.findIndex(l => l.startsWith('-- Откат'));
  const rollbackSql = lines.slice(start + 1).filter(l => l.startsWith('--   ')).map(l => l.slice(5)).join('\n');
  const rb = await tryExec(db, rollbackSql);
  const afterRollback = await snapshot(db);
  await asAdmin(db);
  const gone = (await db.query(`select to_regnamespace('whatsapp_private') s, to_regclass('public.whatsapp_links') l,
    to_regprocedure('public.request_whatsapp_code(text)') f1, to_regprocedure('public.consume_whatsapp_code(text,text,text)') f2,
    to_regprocedure('public.finish_whatsapp_link(text,boolean,text)') f3, to_regprocedure('public.unlink_whatsapp()') f4`)).rows[0];
  check('T6.7', 'Откат из конца файла: объекты WhatsApp удалены, задачи, пользователи, права и политики как до миграции',
    start > 0 && /drop schema if exists whatsapp_private cascade/.test(rollbackSql) && rb.ok &&
    !gone.s && !gone.l && !gone.f1 && !gone.f2 && !gone.f3 && !gone.f4 && same(before, afterRollback, Object.keys(before)),
    (rb.ok ? 'откат выполнен' : rb.message) + '; осталось: ' + JSON.stringify(gone) + '; отличия: ' + diff(before, afterRollback));
}
