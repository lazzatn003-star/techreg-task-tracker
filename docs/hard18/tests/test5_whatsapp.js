// Тест 5 — обратная проверка телефона через WhatsApp
// (миграция supabase/migrations/20261116120000_whatsapp_reverse_verification.sql).
//
// Правило: номер привязывается к существующему user_id только после ДВУХ
// сообщений владельца номера: одноразовый код, затем отдельный ответ «ДА» на
// запрос согласия (цель + частично скрытый email). Сообщения должны прийти с
// того номера, для которого код выдан; код и запрос согласия ограничены по
// сроку; сессия, в которой запрошен код, должна действовать. Повторная доставка
// не выполняет действие второй раз. Номер не может принадлежать двум
// пользователям; новые пользователи не создаются. Коды, согласия и журнал
// очищаются автоматически.
//
// Среда: PGlite (настоящий PostgreSQL) + ИМИТАЦИЯ окружения Supabase. База
// собрана как рабочая по проверке MCP 15–16.11.2026: миграции 001 и 001b,
// без 002 и 003; поверх применяется миграция WhatsApp.
// Webhook и подпись Twilio здесь НЕ проверяются: вызов consume_whatsapp_code
// ролью service_role имитирует webhook, который уже проверил подпись.
// Ход времени имитируется: администратор сдвигает created_at/expires_at в прошлое.

import { asUser, asAnon, asAdmin, asService, attempt, USER_A, USER_B, USER_C } from './harness.js';

const USER_D = '44444444-4444-4444-8444-444444444444';
const USER_E = '55555555-5555-4555-8555-555555555555'; // вход только по телефону P_E (уже в Supabase Auth)
const USER_F = '66666666-6666-4666-8666-666666666666';
const USER_G = '77777777-7777-4777-8777-777777777777';
const USER_H = '88888888-8888-4888-8888-888888888888'; // в Auth уже другой номер P_H
const USER_J = '99999999-9999-4999-8999-999999999999';
const USER_K = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_L = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // без email: вход только по номеру
const P14 = '+79990000014';
const P9 = '+79990000009', P10 = '+79990000010', P11 = '+79990000011', P12 = '+79990000012', P13 = '+79990000013';
const P6 = '+79990000006', P7 = '+79990000007', P8 = '+79990000008', P_E = '+79995550001', P_H = '+79998880001';
const P1 = '+79990000001', P2 = '+79990000002', P3 = '+79990000003', P4 = '+79990000004', P5 = '+79990000005';
const CODE_RE = /^TR-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

let sidCounter = 0;
const nextSid = () => 'SM' + (++sidCounter).toString(16).padStart(32, '0');
const statusOf = r => (r.ok ? r.rows[0].r.status : 'ERROR ' + r.code + ' ' + r.message);
const show = r => (r.ok ? 'принят' : r.code + ' ' + r.message);
const limited = r => !r.ok && r.code === 'PT429';

// Запрос кода от имени пользователя; затем имитация паузы 61 с (чтобы следующий
// запрос не упёрся в ограничение «раз в 60 с», которое проверяется отдельно в T5.13)
async function request(db, user, phone, keepFresh) {
  await asUser(db, user);
  const r = await attempt(db, 'select public.request_whatsapp_code($1) as r', [phone]);
  if (!keepFresh) {
    await asAdmin(db);
    await db.query("update whatsapp_private.codes set created_at = created_at - interval '61 seconds' where user_id = $1", [user]);
  }
  return r;
}
const codeOf = r => (r.ok ? r.rows[0].r.code : null);

// Сообщение из WhatsApp, уже прошедшее проверку подписи в webhook: шаг 1 (база)
async function consumeRaw(db, from, body, sid) {
  await asService(db);
  return attempt(db, 'select public.consume_whatsapp_code($1, $2, $3) as r', [sid || nextSid(), from, body]);
}
// Шаг 3 (база): завершение привязки после Supabase Auth
async function finishRaw(db, sid, ok, error) {
  await asService(db);
  return attempt(db, 'select public.finish_whatsapp_link($1, $2, $3) as r', [sid, ok, error]);
}
// Шаг 2: ИМИТАЦИЯ auth.admin.updateUserById(user_id, { phone, phone_confirm: true }) —
// как Supabase: номер хранится без «+», уникален (users_phone_key)
async function adminSetPhone(db, userId, phone) {
  await asAdmin(db);
  try {
    await db.query('update auth.users set phone = $2, phone_confirmed_at = now() where id = $1', [userId, phone.slice(1)]);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.code === '23505' ? 'phone_exists' : 'auth_error' };
  }
}
// Ответ владельца номера на запрос согласия и, если «verified», шаги Auth и finish
// для user_id ИЗ БАЗЫ (как webhook)
async function consent(db, from, answer, sid) {
  const id = sid || nextSid();
  last.consent = id;
  const r = await consumeRaw(db, from, answer, id);
  if (!r.ok || r.rows[0].r.status !== 'verified') {
    return r;
  }
  const v = r.rows[0].r;
  const auth = await adminSetPhone(db, v.user_id, v.phone);
  return finishRaw(db, id, auth.ok, auth.error || null);
}
// Полный путь владельца номера: сообщение с кодом -> (awaiting_consent) «ДА» -> Auth -> finish
const last = { code: null, consent: null };
async function inbound(db, from, body, sid) {
  const id = sid || nextSid();
  last.code = id;
  const first = await consumeRaw(db, from, body, id);
  if (!first.ok || first.rows[0].r.status !== 'awaiting_consent') {
    return first;
  }
  return consent(db, from, 'ДА');
}
async function authPhone(db, user) {
  await asAdmin(db);
  const r = await db.query('select phone from auth.users where id = $1', [user]);
  return r.rows.length ? r.rows[0].phone : 'нет пользователя';
}

async function links(db) {
  await asAdmin(db);
  return (await db.query('select user_id, phone from public.whatsapp_links order by phone')).rows;
}
const linkOf = (rows, user) => (rows.find(r => r.user_id === user) || {}).phone || null;
const ownerOf = (rows, phone) => (rows.find(r => r.phone === phone) || {}).user_id || null;
const fmt = rows => rows.map(r => r.user_id.slice(0, 4) + '→' + r.phone).join(', ') || 'нет';

export async function run(db, report) {
  const check = report.check;

  await asAdmin(db);
  await db.query(
    'insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now()), ($3, $4, now()), ($5, $6, now()), ($7, $8, now()), ($9, $10, now()), ($11, $12, now())',
    [USER_A, 'a@test.local', USER_B, 'b@test.local', USER_C, 'c@test.local', USER_D, 'd@test.local', USER_F, 'f@test.local', USER_G, 'g@test.local']);
  await db.query("insert into auth.users (id, email, email_confirmed_at) values ($1, 'j@test.local', now()), ($2, 'k@test.local', now())", [USER_J, USER_K]);
  // E — вход только по телефону; H — в Auth уже подтверждён другой номер
  await db.query('insert into auth.users (id, phone, phone_confirmed_at) values ($1, $2, now())', [USER_E, P_E.slice(1)]);
  await db.query('insert into auth.users (id, email, email_confirmed_at, phone, phone_confirmed_at) values ($1, $2, now(), $3, now())', [USER_H, 'h@test.local', P_H.slice(1)]);
  // Действующие сессии Supabase Auth (id сессии = id пользователя, как в asUser)
  await db.query('insert into auth.sessions (id, user_id) select id, id from auth.users where email is not null');
  await db.query('insert into auth.users (id) values ($1)', [USER_L]);
  await db.query('insert into auth.sessions (id, user_id) values ($1, $1)', [USER_L]);

  // T5.0 — миграция применяется к базе в состоянии рабочей (без 002 и 003)
  const env = (await db.query(
    "select to_regclass('public.work_periods') as wp, to_regnamespace('app_private') as ap, " +
    "to_regclass('public.whatsapp_links') as wl, to_regclass('whatsapp_private.codes') as wc, " +
    "(select count(*) from pg_policies where schemaname = 'public' and tablename = 'tasks') as task_policies")).rows[0];
  check('T5.0', 'Миграция применена к базе как рабочая (без work_periods и app_private), политики tasks не изменены',
    env.wp === null && env.ap === null && env.wl !== null && env.wc !== null && Number(env.task_policies) === 4,
    JSON.stringify(env));

  // T5.1 — без входа код не выдаётся
  await asAnon(db);
  const anonReq = await attempt(db, 'select public.request_whatsapp_code($1) as r', [P1]);
  check('T5.1', 'Без входа в аккаунт код не выдаётся (42501)', !anonReq.ok && anonReq.code === '42501', show(anonReq));

  // T5.2 — формат кода, хранится только хеш, таблица кодов закрыта
  const reqA = await request(db, USER_A, '+7 (999) 000-00-01');
  const codeA = codeOf(reqA);
  await asAdmin(db);
  const stored = (await db.query('select row_to_json(c)::text as t, code_hash, phone from whatsapp_private.codes c')).rows;
  await asUser(db, USER_A);
  const readCodes = await attempt(db, 'select * from whatsapp_private.codes');
  check('T5.2', 'Код TR-XXXX-XXXX выдан для нормализованного номера; в базе только хеш; таблица кодов недоступна пользователю (42501)',
    CODE_RE.test(codeA || '') && reqA.rows[0].r.phone === P1 && stored.length === 1 &&
    /^[0-9a-f]{64}$/.test(stored[0].code_hash) && !stored[0].t.includes(codeA) &&
    !readCodes.ok && readCodes.code === '42501',
    'код ' + (codeA ? 'выдан' : show(reqA)) + '; строк: ' + stored.length + '; чтение: ' + show(readCodes));

  // T5.3 — верный код с верного номера: номер привязан к тому же user_id, пользователь не создан
  const sid1 = nextSid();
  const ok1 = await inbound(db, 'whatsapp:' + P1, 'Мой код: ' + (codeA || '').toLowerCase(), sid1);
  let rows = await links(db);
  const users = (await db.query('select count(*) n, count(phone) p, count(phone_confirmed_at) pc from auth.users')).rows[0];
  const aPhone = await authPhone(db, USER_A);
  check('T5.3', 'Верный код с номера, для которого выдан: linked; номер — способ входа того же user_id в Auth (без «+»), новых пользователей нет',
    statusOf(ok1) === 'linked' && ok1.rows[0].r.user_id === USER_A && rows.length === 1 && linkOf(rows, USER_A) === P1 &&
    aPhone === P1.slice(1) && Number(users.n) === 11 && Number(users.p) === 3 && Number(users.pc) === 3,
    statusOf(ok1) + '; привязки: ' + fmt(rows) + '; Auth A: ' + aPhone + '; auth.users: ' + JSON.stringify(users));

  // T5.4 — тот же код в новом сообщении
  const reuse = await inbound(db, 'whatsapp:' + P1, codeA);
  rows = await links(db);
  check('T5.4', 'Повторный код (новое сообщение) отклонён: used, привязки не изменились',
    statusOf(reuse) === 'used' && rows.length === 1, statusOf(reuse) + '; привязки: ' + fmt(rows));

  // T5.5 — повторная доставка тех же сообщений (код и «ДА» из T5.3)
  const consentSid1 = last.consent;
  const redeliverCode = await consumeRaw(db, 'whatsapp:' + P1, 'Мой код: ' + codeA, sid1);
  const redelivery = await consumeRaw(db, 'whatsapp:' + P1, 'ДА', consentSid1);
  rows = await links(db);
  const logged = (await db.query('select count(*) n from whatsapp_private.inbound_messages where message_sid in ($1, $2)', [sid1, consentSid1])).rows[0];
  check('T5.5', 'Повторная доставка тех же сообщений: прежние результаты (awaiting_consent и linked, duplicate), второй раз ничего не выполняется',
    redeliverCode.ok && redeliverCode.rows[0].r.status === 'awaiting_consent' && redeliverCode.rows[0].r.duplicate === true &&
    redelivery.ok && redelivery.rows[0].r.status === 'linked' && redelivery.rows[0].r.duplicate === true &&
    rows.length === 1 && Number(logged.n) === 2,
    (redelivery.ok ? JSON.stringify(redelivery.rows[0].r) : show(redelivery)) + '; привязки: ' + fmt(rows));

  // T5.6 — истёкший код
  const codeB1 = codeOf(await request(db, USER_B, P2));
  await asAdmin(db);
  await db.query("update whatsapp_private.codes set expires_at = now() - interval '1 second' where user_id = $1", [USER_B]);
  const expired = await inbound(db, 'whatsapp:' + P2, codeB1);
  rows = await links(db);
  check('T5.6', 'Код после истечения 10 минут отклонён: expired, номер не привязан',
    statusOf(expired) === 'expired' && linkOf(rows, USER_B) === null && ownerOf(rows, P2) === null,
    statusOf(expired) + '; привязки: ' + fmt(rows));

  // T5.7 — код с чужого номера не подходит; с верного номера — подходит
  const codeB2 = codeOf(await request(db, USER_B, P2));
  const wrongSender = await inbound(db, 'whatsapp:' + P3, codeB2);
  const rowsAfterWrong = await links(db);
  const rightSender = await inbound(db, 'whatsapp:' + P2, codeB2);
  rows = await links(db);
  check('T5.7', 'Код, выданный для номера X, присланный с номера Y: invalid, Y не привязан; затем с X — linked',
    statusOf(wrongSender) === 'invalid' && ownerOf(rowsAfterWrong, P3) === null && linkOf(rowsAfterWrong, USER_B) === null &&
    statusOf(rightSender) === 'linked' && linkOf(rows, USER_B) === P2,
    'с Y: ' + statusOf(wrongSender) + ', с X: ' + statusOf(rightSender) + '; привязки: ' + fmt(rows));

  // T5.8 — номер уже у другого пользователя: дубля нет
  const codeC1 = codeOf(await request(db, USER_C, P1));
  const taken = await consumeRaw(db, 'whatsapp:' + P1, codeC1); // шаг 1: отказ до обращения к Auth
  rows = await links(db);
  check('T5.8', 'Номер уже привязан к A, код выдан C: taken, номер остаётся у A, у C привязки нет, дубля нет',
    statusOf(taken) === 'taken' && ownerOf(rows, P1) === USER_A && linkOf(rows, USER_C) === null &&
    rows.filter(r => r.phone === P1).length === 1,
    statusOf(taken) + '; привязки: ' + fmt(rows));

  // T5.9 — сообщение без кода (служебное «join …» WhatsApp Sandbox)
  const codeC4 = codeOf(await request(db, USER_C, P4));
  const join = await inbound(db, 'whatsapp:' + P4, 'join some-words');
  await asAdmin(db);
  const att0 = (await db.query('select attempts from whatsapp_private.codes where user_id = $1 and phone = $2', [USER_C, P4])).rows[0];
  rows = await links(db);
  check('T5.9', 'Сообщение без кода (join … в Sandbox): no_code, попытки не тратятся, привязок нет',
    statusOf(join) === 'no_code' && att0 && att0.attempts === 0 && linkOf(rows, USER_C) === null,
    statusOf(join) + '; попыток: ' + (att0 && att0.attempts));

  // T5.10 — ограничение попыток подбора
  const wrong = [];
  for (let i = 0; i < 5; i++) {
    const guess = codeC4 === 'TR-AAAA-AAA' + (i + 2) ? 'TR-BBBB-BBB' + (i + 2) : 'TR-AAAA-AAA' + (i + 2);
    wrong.push(statusOf(await inbound(db, 'whatsapp:' + P4, guess)));
  }
  const afterLimit = await inbound(db, 'whatsapp:' + P4, codeC4);
  rows = await links(db);
  check('T5.10', 'После 5 неверных кодов с номера даже верный код отклонён (too_many_attempts), номер не привязан',
    wrong.every(s => s === 'invalid') && statusOf(afterLimit) === 'too_many_attempts' && ownerOf(rows, P4) === null,
    wrong.join(',') + ' -> ' + statusOf(afterLimit));

  // T5.11 — новый запрос делает прежний код недействительным
  const oldC = codeOf(await request(db, USER_C, P5));
  const newC = codeOf(await request(db, USER_C, P5));
  const useOld = await inbound(db, 'whatsapp:' + P5, oldC);
  const useNew = await inbound(db, 'whatsapp:' + P5, newC);
  rows = await links(db);
  check('T5.11', 'Новый запрос заменяет прежний код: старый invalid, новый linked',
    oldC && newC && oldC !== newC && statusOf(useOld) === 'invalid' && statusOf(useNew) === 'linked' && linkOf(rows, USER_C) === P5,
    statusOf(useOld) + ' / ' + statusOf(useNew));

  // T5.12 — повторная привязка того же номера тем же пользователем
  const codeA2 = codeOf(await request(db, USER_A, P1));
  const relink = await inbound(db, 'whatsapp:' + P1, codeA2);
  rows = await links(db);
  check('T5.12', 'Тот же номер тем же пользователем: already_linked, одна запись, user_id прежний',
    statusOf(relink) === 'already_linked' && relink.rows[0].r.user_id === USER_A &&
    rows.filter(r => r.user_id === USER_A).length === 1 && rows.filter(r => r.phone === P1).length === 1,
    statusOf(relink) + '; привязки: ' + fmt(rows));

  // ===== Связь с Supabase Auth =====
  // T5.19 — номер уже является способом входа другого аккаунта Supabase Auth (E)
  const codeB9 = codeOf(await request(db, USER_B, P_E));
  const authTaken = await consumeRaw(db, 'whatsapp:' + P_E, codeB9);
  const eAfter = await authPhone(db, USER_E);
  const bAfter = await authPhone(db, USER_B);
  rows = await links(db);
  check('T5.19', 'Номер — способ входа другого аккаунта Supabase Auth: taken до обновления Auth, auth.users не изменена, привязки нет',
    statusOf(authTaken) === 'taken' && eAfter === P_E.slice(1) && bAfter === P2.slice(1) && ownerOf(rows, P_E) === null,
    statusOf(authTaken) + '; E: ' + eAfter + '; B: ' + bAfter);

  // T5.20 — webhook сообщил «Auth обновлён», но в auth.users номера нет: привязка не создаётся
  const codeF1 = codeOf(await request(db, USER_F, P6));
  const sidF1 = nextSid();
  await consumeRaw(db, 'whatsapp:' + P6, codeF1);
  const vF1 = await consumeRaw(db, 'whatsapp:' + P6, 'ДА', sidF1);
  const lie = await finishRaw(db, sidF1, true, null);
  const lieAgain = await consumeRaw(db, 'whatsapp:' + P6, 'ДА', sidF1);
  rows = await links(db);
  check('T5.20', 'База не верит webhook: «Auth обновлён» без номера в auth.users — auth_failed, в whatsapp_links записи нет; повтор сообщения не меняет итог',
    statusOf(vF1) === 'verified' && vF1.rows[0].r.user_id === USER_F && statusOf(lie) === 'auth_failed' &&
    linkOf(rows, USER_F) === null && lieAgain.ok && lieAgain.rows[0].r.status === 'auth_failed' && lieAgain.rows[0].r.duplicate === true,
    statusOf(vF1) + ' -> ' + statusOf(lie) + ' -> повтор ' + statusOf(lieAgain));

  // T5.21 — ошибка Supabase Auth: привязки нет
  const codeF2 = codeOf(await request(db, USER_F, P6));
  const sidF2 = nextSid();
  await consumeRaw(db, 'whatsapp:' + P6, codeF2);
  await consumeRaw(db, 'whatsapp:' + P6, 'ДА', sidF2);
  const exists = await finishRaw(db, sidF2, false, 'phone_exists');
  const codeF3 = codeOf(await request(db, USER_F, P6));
  const sidF3 = nextSid();
  await consumeRaw(db, 'whatsapp:' + P6, codeF3);
  await consumeRaw(db, 'whatsapp:' + P6, 'ДА', sidF3);
  const authErr = await finishRaw(db, sidF3, false, 'unexpected_failure');
  rows = await links(db);
  check('T5.21', 'Ошибка Supabase Auth: phone_exists — taken, другая ошибка — auth_failed; в whatsapp_links и auth.users номера нет',
    statusOf(exists) === 'taken' && statusOf(authErr) === 'auth_failed' && linkOf(rows, USER_F) === null &&
    (await authPhone(db, USER_F)) === null, statusOf(exists) + ' / ' + statusOf(authErr));

  // T5.22 — сбой webhook между шагами: повторная доставка продолжает ту же привязку
  const codeG = codeOf(await request(db, USER_G, P7));
  const sidG = nextSid();
  await consumeRaw(db, 'whatsapp:' + P7, codeG);                    // код -> запрос согласия
  const g1 = await consumeRaw(db, 'whatsapp:' + P7, 'ДА', sidG);
  const g2 = await consumeRaw(db, 'whatsapp:' + P7, 'ДА', sidG);    // повтор «ДА» до завершения
  const g3 = await consent(db, 'whatsapp:' + P7, 'ДА', sidG);       // webhook доводит до конца
  const g4 = await consumeRaw(db, 'whatsapp:' + P7, 'ДА', sidG);    // повтор после завершения
  rows = await links(db);
  check('T5.22', 'Повтор сообщения до завершения: снова verified для того же user_id; завершение — linked, номер в Auth у G; повтор после — duplicate',
    statusOf(g1) === 'verified' && g2.ok && g2.rows[0].r.status === 'verified' && g2.rows[0].r.resumed === true && g2.rows[0].r.user_id === USER_G &&
    statusOf(g3) === 'linked' && g4.ok && g4.rows[0].r.duplicate === true && linkOf(rows, USER_G) === P7 && (await authPhone(db, USER_G)) === P7.slice(1),
    [statusOf(g1), statusOf(g2), statusOf(g3), statusOf(g4)].join(' -> '));

  // T5.23 — у пользователя в Supabase Auth уже другой номер: не заменяем молча
  const codeH = codeOf(await request(db, USER_H, P8));
  const diff = await inbound(db, 'whatsapp:' + P8, codeH);
  rows = await links(db);
  check('T5.23', 'У пользователя в Auth уже другой номер: auth_phone_differs, номер в Auth прежний, привязки нет',
    statusOf(diff) === 'auth_phone_differs' && (await authPhone(db, USER_H)) === P_H.slice(1) && linkOf(rows, USER_H) === null,
    statusOf(diff));

  // ===== Явное согласие владельца номера, сессия, срок хранения =====
  // T5.24 — одного кода недостаточно: запрос согласия с целью и скрытым email, привязки нет
  const codeF9 = codeOf(await request(db, USER_F, P9));
  const step1 = await consumeRaw(db, 'whatsapp:' + P9, codeF9);
  const step1reuse = await consumeRaw(db, 'whatsapp:' + P9, codeF9);
  rows = await links(db);
  const r24 = step1.ok ? step1.rows[0].r : {};
  check('T5.24', 'Верный код БЕЗ ответа «ДА» не привязывает номер: awaiting_consent, email скрыт (f***@t***.local), номер скрыт; Auth не изменён; код одноразовый',
    r24.status === 'awaiting_consent' && r24.email_masked === 'f***@t***.local' && r24.phone_masked === '+7******0009' &&
    !JSON.stringify(r24).includes('f@test.local') && !('user_id' in r24) &&
    linkOf(rows, USER_F) === null && (await authPhone(db, USER_F)) === null && statusOf(step1reuse) === 'used',
    JSON.stringify(r24) + '; повтор кода: ' + statusOf(step1reuse));

  // T5.25 — отказ «НЕТ» отменяет операцию
  const no = await consumeRaw(db, 'whatsapp:' + P9, 'НЕТ');
  const yesAfterNo = await consumeRaw(db, 'whatsapp:' + P9, 'да');
  rows = await links(db);
  check('T5.25', 'Ответ «НЕТ»: declined; последующее «да» — no_pending; номер не привязан, Auth не изменён',
    statusOf(no) === 'declined' && statusOf(yesAfterNo) === 'no_pending' && linkOf(rows, USER_F) === null &&
    (await authPhone(db, USER_F)) === null, statusOf(no) + ' -> ' + statusOf(yesAfterNo));

  // T5.26 — согласие принимается только с того номера, для которого запрошено
  const codeF10 = codeOf(await request(db, USER_F, P10));
  await consumeRaw(db, 'whatsapp:' + P10, codeF10);
  const yesOther = await consumeRaw(db, 'whatsapp:' + P11, 'ДА');
  const yesRight = await consent(db, 'whatsapp:' + P10, 'Да!');
  rows = await links(db);
  check('T5.26', '«ДА» с другого номера — no_pending, тот номер не привязан; «Да!» с номера из запроса — linked у того же user_id (F)',
    statusOf(yesOther) === 'no_pending' && ownerOf(rows, P11) === null && statusOf(yesRight) === 'linked' &&
    yesRight.rows[0].r.user_id === USER_F && linkOf(rows, USER_F) === P10 && (await authPhone(db, USER_F)) === P10.slice(1),
    statusOf(yesOther) + ' / ' + statusOf(yesRight));

  // T5.27 — запрос согласия действует 5 минут
  const codeJ1 = codeOf(await request(db, USER_J, P12));
  await consumeRaw(db, 'whatsapp:' + P12, codeJ1);
  await asAdmin(db);
  await db.query("update whatsapp_private.consents set expires_at = now() - interval '1 second' where user_id = $1 and decided_at is null", [USER_J]);
  const late = await consent(db, 'whatsapp:' + P12, 'ДА');
  rows = await links(db);
  check('T5.27', '«ДА» после истечения запроса согласия (5 минут): consent_expired, привязки нет',
    statusOf(late) === 'consent_expired' && linkOf(rows, USER_J) === null && (await authPhone(db, USER_J)) === null, statusOf(late));

  // T5.28 — действующая сессия: выход из аккаунта отменяет подтверждение
  const codeJ2 = codeOf(await request(db, USER_J, P12));
  await consumeRaw(db, 'whatsapp:' + P12, codeJ2);
  await asAdmin(db);
  await db.query('delete from auth.sessions where user_id = $1', [USER_J]);   // пользователь вышел
  const afterLogout = await consent(db, 'whatsapp:' + P12, 'ДА');
  const reqNoSession = await request(db, USER_J, P12);
  await asUser(db, USER_K, '00000000-0000-4000-8000-000000000000');           // чужая/несуществующая сессия
  const reqForeignSession = await attempt(db, 'select public.request_whatsapp_code($1) as r', [P13]);
  rows = await links(db);
  check('T5.28', 'Выход из аккаунта между кодом и «ДА»: session_expired, привязки нет; без действующей сессии код не выдаётся (42501)',
    statusOf(afterLogout) === 'session_expired' && linkOf(rows, USER_J) === null && (await authPhone(db, USER_J)) === null &&
    !reqNoSession.ok && reqNoSession.code === '42501' && !reqForeignSession.ok && reqForeignSession.code === '42501',
    statusOf(afterLogout) + '; запрос без сессии: ' + show(reqNoSession) + '; с чужой сессией: ' + show(reqForeignSession));

  // T5.29 — конфликт, возникший между кодом и «ДА» (номер стал способом входа другого аккаунта)
  const codeK = codeOf(await request(db, USER_K, P13));
  await consumeRaw(db, 'whatsapp:' + P13, codeK);
  await asAdmin(db);
  await db.query('update auth.users set phone = $2, phone_confirmed_at = now() where id = $1', [USER_D, P13.slice(1)]);
  const raced = await consent(db, 'whatsapp:' + P13, 'ДА');
  const kAuth = await authPhone(db, USER_K), dAuth = await authPhone(db, USER_D);
  await asAdmin(db);
  await db.query('update auth.users set phone = null, phone_confirmed_at = null where id = $1', [USER_D]);
  rows = await links(db);
  check('T5.29', 'Номер стал способом входа другого аккаунта до ответа «ДА»: taken, Auth обоих не изменён webhook, привязки нет',
    statusOf(raced) === 'taken' && kAuth === null && dAuth === P13.slice(1) && linkOf(rows, USER_K) === null,
    statusOf(raced) + '; K ' + kAuth + ', D ' + dAuth);

  // T5.30 — повторное «ДА» после завершения ничего не делает
  const yesAgain = await consumeRaw(db, 'whatsapp:' + P10, 'ДА');
  rows = await links(db);
  check('T5.30', 'Повторное «ДА» после привязки: no_pending, привязка и Auth без изменений',
    statusOf(yesAgain) === 'no_pending' && linkOf(rows, USER_F) === P10 && rows.filter(r => r.user_id === USER_F).length === 1 &&
    (await authPhone(db, USER_F)) === P10.slice(1), statusOf(yesAgain));

  // T5.31 — срок хранения и автоматическая очистка (коды, согласия — 24 ч; журнал — 7 дней)
  await asAdmin(db);
  const oldCode = (await db.query(
    "insert into whatsapp_private.codes (user_id, phone, code_hash, expires_at, session_id, created_at) values ($1, '+79990000098', repeat('0', 64), now() - interval '25 hours', $1, now() - interval '25 hours') returning id",
    [USER_A])).rows[0].id;
  await db.query("insert into whatsapp_private.consents (code_id, user_id, phone, session_id, expires_at, created_at) values ($1, $2, '+79990000098', $2, now() - interval '25 hours', now() - interval '25 hours')", [oldCode, USER_A]);
  await db.query("insert into whatsapp_private.inbound_messages (message_sid, from_phone, result, finished_at, received_at) values ($1, '+79990000098', '{\"status\":\"no_code\"}', now() - interval '8 days', now() - interval '8 days')", [nextSid()]);
  const before31 = (await db.query(`select
      (select count(*) from whatsapp_private.inbound_messages where received_at > now() - interval '7 days')::int fresh_inbound,
      (select count(*) from whatsapp_private.codes where created_at > now() - interval '24 hours')::int fresh_codes,
      (select count(*) from public.whatsapp_links)::int links`)).rows[0];
  await consumeRaw(db, 'whatsapp:+79990000098', 'join some-words');            // любое входящее сообщение запускает очистку
  await asAdmin(db);
  const after31 = (await db.query(`select
      (select count(*) from whatsapp_private.codes where created_at < now() - interval '24 hours')::int old_codes,
      (select count(*) from whatsapp_private.consents where created_at < now() - interval '24 hours')::int old_consents,
      (select count(*) from whatsapp_private.inbound_messages where received_at < now() - interval '7 days')::int old_inbound,
      (select count(*) from whatsapp_private.inbound_messages where received_at > now() - interval '7 days')::int fresh_inbound,
      (select count(*) from whatsapp_private.codes where created_at > now() - interval '24 hours')::int fresh_codes,
      (select count(*) from public.whatsapp_links)::int links`)).rows[0];
  await asUser(db, USER_A);
  const userPurge = await attempt(db, 'select whatsapp_private.purge_expired()');
  check('T5.31', 'Автоочистка: коды и согласия старше 24 ч и журнал старше 7 дней удалены; свежие записи и привязки сохранены; пользователь не может вызвать очистку (42501)',
    after31.old_codes === 0 && after31.old_consents === 0 && after31.old_inbound === 0 &&
    after31.fresh_inbound === before31.fresh_inbound + 1 && after31.fresh_codes === before31.fresh_codes &&
    after31.links === before31.links && !userPurge.ok && userPurge.code === '42501',
    JSON.stringify({ before31, after31, userPurge: show(userPurge) }));

  // ===== Отвязка номера (unlink_whatsapp) =====
  // T5.32 — без входа и без действующей сессии отвязать нельзя
  await asAnon(db);
  const anonUnlink = await attempt(db, 'select public.unlink_whatsapp() as r');
  await asUser(db, USER_A, '00000000-0000-4000-8000-000000000001');            // сессия не существует
  const staleUnlink = await attempt(db, 'select public.unlink_whatsapp() as r');
  rows = await links(db);
  check('T5.32', 'Отвязка без входа и без действующей сессии отклонена (42501), привязка и номер в Auth на месте',
    !anonUnlink.ok && anonUnlink.code === '42501' && !staleUnlink.ok && staleUnlink.code === '42501' &&
    linkOf(rows, USER_A) === P1 && (await authPhone(db, USER_A)) === P1.slice(1),
    show(anonUnlink) + ' / ' + show(staleUnlink));

  // T5.33 — номер — единственный способ входа (нет email): отвязка запрещена
  const codeL = codeOf(await request(db, USER_L, P14));
  const lLinked = await inbound(db, 'whatsapp:' + P14, codeL);
  await asUser(db, USER_L);
  const lUnlink = await attempt(db, 'select public.unlink_whatsapp() as r');
  rows = await links(db);
  check('T5.33', 'Пользователь без email (номер — единственный вход): only_login_method, привязка и вход по номеру сохранены',
    statusOf(lLinked) === 'linked' && statusOf(lUnlink) === 'only_login_method' && linkOf(rows, USER_L) === P14 &&
    (await authPhone(db, USER_L)) === P14.slice(1), statusOf(lLinked) + ' / ' + statusOf(lUnlink));

  // T5.34 — B отвязывает свой номер: удаляются привязка, номер и identity «phone» B; A не затронут;
  // незавершённый код B перестаёт действовать
  await asAdmin(db);
  await db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'phone', $2), ($3, 'phone', $4)",
    [USER_B, P2.slice(1), USER_A, P1.slice(1)]);
  const codeBpending = codeOf(await request(db, USER_B, P3));
  await asUser(db, USER_B);
  const bUnlink = await attempt(db, 'select public.unlink_whatsapp() as r');
  rows = await links(db);
  await asAdmin(db);
  const phoneIdents = (await db.query("select user_id from auth.identities where provider = 'phone' order by user_id")).rows.map(r => r.user_id);
  const bPendingUse = await consumeRaw(db, 'whatsapp:' + P3, codeBpending);
  check('T5.34', 'Отвязка своего номера: unlinked (+7******0002); у B нет привязки, номера и identity «phone»; у A всё на месте; незавершённый код B недействителен',
    statusOf(bUnlink) === 'unlinked' && bUnlink.rows[0].r.phone_masked === '+7******0002' &&
    linkOf(rows, USER_B) === null && (await authPhone(db, USER_B)) === null &&
    phoneIdents.join() === USER_A && linkOf(rows, USER_A) === P1 && (await authPhone(db, USER_A)) === P1.slice(1) &&
    statusOf(bPendingUse) === 'invalid',
    statusOf(bUnlink) + '; identities phone: ' + phoneIdents.join() + '; код B: ' + statusOf(bPendingUse));

  // T5.35 — освобождённый номер привязывается заново без ложного конфликта
  const codeK2 = codeOf(await request(db, USER_K, P2));
  const kLinked = await inbound(db, 'whatsapp:' + P2, codeK2);
  rows = await links(db);
  check('T5.35', 'После отвязки номер свободен: привязка к другому аккаунту (K) проходит, у B номер не появляется',
    statusOf(kLinked) === 'linked' && ownerOf(rows, P2) === USER_K && (await authPhone(db, USER_K)) === P2.slice(1) &&
    (await authPhone(db, USER_B)) === null, statusOf(kLinked));

  // T5.36 — повторная отвязка
  await asUser(db, USER_B);
  const bAgain = await attempt(db, 'select public.unlink_whatsapp() as r');
  rows = await links(db);
  check('T5.36', 'Повторная отвязка: not_linked, чужие привязки не затронуты',
    statusOf(bAgain) === 'not_linked' && ownerOf(rows, P2) === USER_K && linkOf(rows, USER_A) === P1, statusOf(bAgain));

  // T5.13 — не чаще раза в 60 с
  const fast1 = await request(db, USER_B, P3, true);
  const fast2 = await request(db, USER_B, P3, true);
  check('T5.13', 'Повторный запрос кода раньше чем через 60 с отклонён (PT429)',
    fast1.ok && limited(fast2), 'первый: ' + show(fast1) + '; второй: ' + show(fast2));

  // T5.14 — не больше 5 запросов в час на один номер (от разных пользователей)
  const victim = '+79997770000';
  const perPhone = [];
  for (const u of [USER_A, USER_B, USER_C, USER_A, USER_B]) {
    await asAdmin(db);
    await db.query("update whatsapp_private.codes set created_at = created_at - interval '61 seconds' where user_id = $1", [u]);
    perPhone.push((await request(db, u, victim)).ok);
  }
  const sixth = await request(db, USER_C, victim);
  check('T5.14', 'Не больше 5 запросов кода в час на один номер: 6-й (другой пользователь) отклонён (PT429)',
    perPhone.every(Boolean) && limited(sixth), perPhone.filter(Boolean).length + '/5; 6-й: ' + show(sixth));

  // T5.15 — не больше 10 запросов в час на пользователя
  const perUser = [];
  for (let i = 0; i < 10; i++) {
    perUser.push((await request(db, USER_D, '+7999100' + String(i).padStart(4, '0'))).ok);
  }
  const eleventh = await request(db, USER_D, '+79991009999');
  check('T5.15', 'Не больше 10 запросов кода в час на пользователя: 11-й отклонён (PT429)',
    perUser.every(Boolean) && limited(eleventh), perUser.filter(Boolean).length + '/10; 11-й: ' + show(eleventh));

  // T5.16 — доступ из браузера
  const sidX = nextSid();
  await asAnon(db);
  const anonConsume = await attempt(db, 'select public.consume_whatsapp_code($1, $2, $3)', [sidX, 'whatsapp:' + P3, 'TR-AAAA-AAAA']);
  await asUser(db, USER_A);
  const userConsume = await attempt(db, 'select public.consume_whatsapp_code($1, $2, $3)', [sidX, 'whatsapp:' + P3, 'TR-AAAA-AAAA']);
  const ownRead = await attempt(db, 'select user_id, phone from public.whatsapp_links');
  const directInsert = await attempt(db, 'insert into public.whatsapp_links (user_id, phone, verified_at, message_sid) values ($1, $2, now(), $3)', [USER_A, '+79998887766', sidX]);
  const directUpdate = await attempt(db, 'update public.whatsapp_links set phone = $1', ['+79998887766']);
  const userFinish = await attempt(db, 'select public.finish_whatsapp_link($1, true, null)', [sidX]);
  await asAnon(db);
  const anonFinish = await attempt(db, 'select public.finish_whatsapp_link($1, true, null)', [sidX]);
  check('T5.16', 'Браузер (anon и вошедший пользователь) не может вызвать обработку сообщения и записать привязку; видит только свою',
    !anonConsume.ok && anonConsume.code === '42501' && !userConsume.ok && userConsume.code === '42501' &&
    ownRead.ok && ownRead.rows.length === 1 && ownRead.rows[0].user_id === USER_A &&
    !directInsert.ok && directInsert.code === '42501' && !directUpdate.ok && directUpdate.code === '42501' &&
    !userFinish.ok && userFinish.code === '42501' && !anonFinish.ok && anonFinish.code === '42501',
    'anon: ' + show(anonConsume) + '; user: ' + show(userConsume) + '; видит строк: ' + (ownRead.ok ? ownRead.rows.length : show(ownRead)) +
    '; insert: ' + show(directInsert) + '; update: ' + show(directUpdate) + '; finish: ' + show(userFinish) + ' / ' + show(anonFinish));

  // T5.17 — проверка входных данных
  const badSid = await inbound(db, 'whatsapp:' + P3, 'TR-AAAA-AAAA', 'not-a-sid');
  const badFrom = await inbound(db, 'whatsapp:12345', 'TR-AAAA-AAAA');
  check('T5.17', 'Некорректный MessageSid отклонён (22023); нераспознанный номер отправителя: bad_sender',
    !badSid.ok && badSid.code === '22023' && statusOf(badFrom) === 'bad_sender',
    'sid: ' + show(badSid) + '; from: ' + statusOf(badFrom));

  // T5.18 — итог: пользователи не созданы и не изменены, дублей нет
  rows = await links(db);
  await asAdmin(db);
  const finalUsers = (await db.query('select count(*) n, count(phone) p from auth.users')).rows[0];
  const authPhones = (await db.query('select id, phone from auth.users where phone is not null')).rows;
  const phones = rows.map(r => r.phone);
  const ids = rows.map(r => r.user_id);
  // У каждой привязки WhatsApp тот же номер — способ входа того же пользователя в Auth;
  // других номеров в Auth нет, кроме заранее созданных E и H
  const authMatches = rows.every(r => authPhones.some(u => u.id === r.user_id && u.phone === r.phone.slice(1))) &&
    authPhones.length === rows.length + 2;
  check('T5.18', 'Итог: 11 исходных пользователей, новых нет; номер каждой привязки — способ входа того же user_id в Auth; номер у одного пользователя, у пользователя один номер',
    Number(finalUsers.n) === 11 && authMatches &&
    new Set(phones).size === phones.length && new Set(ids).size === ids.length &&
    ownerOf(rows, P1) === USER_A && ownerOf(rows, P2) === USER_K && ownerOf(rows, P5) === USER_C,
    'auth.users: ' + JSON.stringify(finalUsers) + '; номеров в Auth: ' + authPhones.length + '; привязки: ' + fmt(rows));
  await asAdmin(db);
}
