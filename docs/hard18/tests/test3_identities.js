// HARD №18 — Тест 3 (вариант «В»: собственная серверная проверка в PostgreSQL).
// Правило: неподтверждённый дополнительный способ входа не привязывается
// к существующему пользователю; Google, email и подтверждённый телефон
// при защищённой привязке указывают на одну запись пользователя;
// другой пользователь не получает доступ к чужим задачам (T3.12–T3.14, RLS).
// Среда: PGlite (настоящий PostgreSQL) + ИМИТАЦИЯ Supabase Auth
// (auth.users, auth.identities). Это НЕ проверка самого Supabase Auth.
// T3.15–T3.17 — настоящая миграция supabase/migrations/20261121090000_phone_signup_guard.sql:
// хук Supabase Auth «Before User Created» не даёт создать второй аккаунт только по телефону.
// Как ведёт себя сам Supabase Auth с настоящим SMS — tests/live/auth-check.html (A6–A12).

import { asUser, asAnon, asAdmin, attempt, USER_A, USER_B } from './harness.js';

// ИМИТАЦИЯ доставки кода: в рабочей схеме код из app_private.outbox
// отправляет серверная функция (SMS/письмо). Здесь его читает администратор базы.
export async function receiveCode(db, channel, target) {
  await asAdmin(db);
  const r = await db.query(
    'select code from app_private.outbox where channel = $1 and target = $2 order by created_at desc limit 1',
    [channel, target]);
  return r.rows.length ? r.rows[0].code : null;
}

const identitiesOf = 'select provider, identifier, user_id from public.user_identities order by provider';

export async function run(db, report) {
  const check = report.check;
  const PHONE_INPUT = '+7 999 123-45-67';
  const PHONE = '+79991234567';

  await asAdmin(db);
  await db.query(
    'insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now()), ($3, $4, now())',
    [USER_A, 'a@test.local', USER_B, 'b@test.local']);
  // Google без подтверждённой почты (как его записал бы Supabase Auth)
  await db.query(
    "insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, 'google', 'google-unverified-1', $2::jsonb)",
    [USER_A, JSON.stringify({ email: 'a.other@gmail.com', email_verified: false })]);

  await asUser(db, USER_A);
  await attempt(db, 'select public.sync_verified_identities()');
  let mine = await attempt(db, identitiesOf);
  const providers = () => (mine.ok ? mine.rows.map(r => r.provider) : []);
  check('T3.1', 'Подтверждённый email привязан к пользователю',
    mine.ok && mine.rows.some(r => r.provider === 'email' && r.identifier === 'a@test.local'), JSON.stringify(mine.rows));
  check('T3.2', 'Google без подтверждённой почты НЕ привязан',
    mine.ok && !providers().includes('google'), JSON.stringify(providers()));

  await asAdmin(db);
  await db.query(
    "insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, 'google', 'google-verified-2', $2::jsonb)",
    [USER_A, JSON.stringify({ email: 'a@gmail.com', email_verified: true })]);
  await asUser(db, USER_A);
  await attempt(db, 'select public.sync_verified_identities()');
  mine = await attempt(db, identitiesOf);
  check('T3.3', 'Google с подтверждённой почтой привязан к тому же пользователю',
    mine.ok && mine.rows.some(r => r.provider === 'google' && r.identifier === 'google-verified-2' && r.user_id === USER_A),
    JSON.stringify(mine.rows));

  // Телефон: запрос кода — ещё НЕ подтверждение
  const req = await attempt(db, 'select public.request_contact_code($1, $2) as id', ['phone', PHONE_INPUT]);
  mine = await attempt(db, identitiesOf);
  check('T3.4', 'После запроса кода телефон ещё НЕ привязан',
    req.ok && mine.ok && !providers().includes('phone'), req.ok ? JSON.stringify(providers()) : req.message);

  const direct = await attempt(db,
    "insert into public.user_identities (user_id, provider, identifier, verified_at) values ($1, 'phone', '+79990009999', now())", [USER_A]);
  check('T3.5', 'Записать привязку напрямую (в обход проверки) нельзя (42501)',
    !direct.ok && direct.code === '42501', direct.ok ? 'записано — ОШИБКА' : direct.code + ' ' + direct.message);

  const wrong = await attempt(db, 'select public.verify_contact_code($1, $2, $3) as r', ['phone', PHONE_INPUT, '000000x']);
  mine = await attempt(db, identitiesOf);
  check('T3.6', 'Неверный код: статус invalid, телефон не привязан',
    wrong.ok && wrong.rows[0].r.status === 'invalid' && !providers().includes('phone'),
    wrong.ok ? JSON.stringify(wrong.rows[0].r) + ' ' + JSON.stringify(providers()) : wrong.message);

  const code = await receiveCode(db, 'phone', PHONE);
  await asUser(db, USER_A);
  const ok = await attempt(db, 'select public.verify_contact_code($1, $2, $3) as r', ['phone', PHONE_INPUT, code]);
  mine = await attempt(db, identitiesOf);
  check('T3.7', 'Верный код: телефон привязан (в нормализованном виде)',
    ok.ok && ok.rows[0].r.status === 'verified' && mine.rows.some(r => r.provider === 'phone' && r.identifier === PHONE),
    ok.ok ? JSON.stringify(ok.rows[0].r) : ok.message);

  const owners = new Set(mine.rows.map(r => r.user_id));
  check('T3.8', 'Email, Google и телефон указывают на одну запись пользователя (ровно 3 способа)',
    mine.rows.length === 3 && owners.size === 1 && owners.has(USER_A) &&
    ['email', 'google', 'phone'].every(p => providers().includes(p)), JSON.stringify(mine.rows));

  // Другой пользователь пытается привязать тот же телефон.
  // Сначала у B появляется своя привязка (подтверждённый email) —
  // чтобы проверка RLS (T3.10) шла на непустом списке.
  await asUser(db, USER_B);
  await attempt(db, 'select public.sync_verified_identities()');
  await attempt(db, 'select public.request_contact_code($1, $2)', ['phone', PHONE]);
  const codeB = await receiveCode(db, 'phone', PHONE);
  await asUser(db, USER_B);
  const taken = await attempt(db, 'select public.verify_contact_code($1, $2, $3) as r', ['phone', PHONE, codeB]);
  const bIds = await attempt(db, identitiesOf);
  await asAdmin(db);
  const phoneOwner = await attempt(db, "select user_id from public.user_identities where provider = 'phone' and identifier = $1", [PHONE]);
  check('T3.9', 'Чужой подтверждённый телефон не переходит к другому пользователю (taken)',
    taken.ok && taken.rows[0].r.status === 'taken' && phoneOwner.ok && phoneOwner.rows.length === 1 &&
    phoneOwner.rows[0].user_id === USER_A && bIds.ok && !bIds.rows.some(r => r.provider === 'phone'),
    taken.ok ? JSON.stringify(taken.rows[0].r) : taken.message);

  check('T3.10', 'Пользователь B видит только свой способ входа и не видит три способа пользователя A (RLS)',
    bIds.ok && bIds.rows.length === 1 && bIds.rows[0].user_id === USER_B &&
    bIds.rows[0].provider === 'email' && bIds.rows[0].identifier === 'b@test.local',
    JSON.stringify(bIds.rows));

  await asAnon(db);
  const anon = await attempt(db, 'select public.request_contact_code($1, $2)', ['phone', '+79990000000']);
  check('T3.11', 'Без входа запросить код нельзя (42501)', !anon.ok && anon.code === '42501', anon.code + ' ' + anon.message);

  // ----- Другой пользователь не получает доступ к чужим задачам (RLS таблицы tasks) -----
  await asAdmin(db);
  const t = await db.query("insert into public.tasks (user_id, title) values ($1, 'Задача пользователя A') returning id", [USER_A]);
  const taskA = t.rows[0].id;
  await asUser(db, USER_A);
  const seenByA = await attempt(db, 'select id from public.tasks');
  await asUser(db, USER_B);
  const seenByB = await attempt(db, 'select id, title from public.tasks');
  check('T3.12', 'Пользователь B не видит задачи пользователя A (A видит свою)',
    seenByA.ok && seenByA.rows.length === 1 && seenByB.ok && seenByB.rows.length === 0,
    JSON.stringify(seenByB.ok ? seenByB.rows : seenByB.message));

  const upd = await attempt(db, "update public.tasks set title = 'изменено B' where id = $1 returning id", [taskA]);
  const del = await attempt(db, 'delete from public.tasks where id = $1 returning id', [taskA]);
  // «Слепые» запросы без WHERE и RETURNING: для них PostgreSQL не применяет
  // политику SELECT, строки отбирает только политика UPDATE/DELETE.
  const blindUpd = await attempt(db, "update public.tasks set title = 'изменено B вслепую'");
  await asAdmin(db);
  const stillA = (await db.query('select user_id, title from public.tasks where id = $1', [taskA])).rows[0];
  check('T3.13', 'Пользователь B не может изменить или удалить задачу A — ни по id, ни запросом без фильтра; задача A не изменилась',
    upd.ok && upd.rows.length === 0 && del.ok && del.rows.length === 0 && blindUpd.ok && stillA &&
    stillA.title === 'Задача пользователя A' && stillA.user_id === USER_A,
    JSON.stringify({ update: upd.ok ? upd.rows : upd.message, del: del.ok ? del.rows : del.message, row: stillA }));
  await asUser(db, USER_B);
  await attempt(db, 'delete from public.tasks');
  await asAdmin(db);
  const afterBlindDelete = (await db.query('select count(*) n from public.tasks where id = $1', [taskA])).rows[0].n;
  check('T3.13b', 'Удаление без фильтра от имени B не удаляет задачу A',
    Number(afterBlindDelete) === 1, 'задач A осталось: ' + afterBlindDelete);

  await asUser(db, USER_B);
  const forged = await attempt(db, "insert into public.tasks (user_id, title) values ($1, 'Подброшена B')", [USER_A]);
  check('T3.14', 'Пользователь B не может создать задачу от имени A (42501)', !forged.ok && forged.code === '42501',
    forged.ok ? 'создана — ОШИБКА' : forged.code + ' ' + forged.message);
  await asAdmin(db);

  // ---------- Телефон не создаёт второй аккаунт (supabase/migrations/20261121090000_phone_signup_guard.sql) ----------
  // Хук Supabase Auth «Before User Created»: Supabase вызывает функцию от роли
  // supabase_auth_admin перед вставкой в auth.users. Событие — как в документации
  // Supabase (user.email, user.phone, app_metadata.provider). Ответ с error — отказ.
  const hookEvent = (email, phone, provider) => JSON.stringify({
    metadata: { name: 'before-user-created', uuid: '00000000-0000-4000-8000-000000000001' },
    user: { id: '99999999-9999-4999-8999-999999999999', aud: 'authenticated', email: email, phone: phone,
            app_metadata: { provider: provider, providers: [provider] }, user_metadata: {}, identities: [] }
  });
  const callHook = async (role, ev) => {
    await asAdmin(db);
    if (role) await db.exec('set role ' + role);
    const r = await attempt(db, 'select public.hook_before_user_created($1::jsonb) as res', [ev]);
    await asAdmin(db);
    return r;
  };
  const usersBefore = Number((await db.query('select count(*) n from auth.users')).rows[0].n);
  const phoneOnly = await callHook('supabase_auth_admin', hookEvent('', '77001234567', 'phone'));
  const phoneOnlyNull = await callHook('supabase_auth_admin', hookEvent(null, '79991234567', 'phone'));
  const rejected = r => r.ok && r.rows[0].res && r.rows[0].res.error && r.rows[0].res.error.http_code === 403;
  check('T3.15', 'Сервер (хук Before User Created) отклоняет создание нового пользователя только по телефону — 403, второй аккаунт не создаётся',
    rejected(phoneOnly) && rejected(phoneOnlyNull),
    JSON.stringify({ phone_only: phoneOnly.ok ? phoneOnly.rows[0].res : phoneOnly.message, email_null: phoneOnlyNull.ok ? phoneOnlyNull.rows[0].res : phoneOnlyNull.message }));

  const byEmail = await callHook('supabase_auth_admin', hookEvent('new.user@example.org', '', 'email'));
  const byGoogle = await callHook('supabase_auth_admin', hookEvent('new.user@gmail.com', '', 'google'));
  const allowed = r => r.ok && r.rows[0].res && Object.keys(r.rows[0].res).length === 0;
  check('T3.16', 'Регистрация по email (Magic Link) и через Google хуком разрешена ({})',
    allowed(byEmail) && allowed(byGoogle),
    JSON.stringify({ email: byEmail.ok ? byEmail.rows[0].res : byEmail.message, google: byGoogle.ok ? byGoogle.rows[0].res : byGoogle.message }));

  const asAnonHook = await callHook('anon', hookEvent('', '77001234567', 'phone'));
  const asUserHook = await callHook('authenticated', hookEvent('', '77001234567', 'phone'));
  const usersAfter = Number((await db.query('select count(*) n from auth.users')).rows[0].n);
  check('T3.17', 'Хук вызывает только Supabase Auth: anon и authenticated получают 42501; пользователей не прибавилось',
    !asAnonHook.ok && asAnonHook.code === '42501' && !asUserHook.ok && asUserHook.code === '42501' && usersAfter === usersBefore,
    'anon: ' + (asAnonHook.ok ? 'выполнено — ОШИБКА' : asAnonHook.code) + '; authenticated: ' + (asUserHook.ok ? 'выполнено — ОШИБКА' : asUserHook.code) +
    '; пользователей до/после: ' + usersBefore + '/' + usersAfter);
}
