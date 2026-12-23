// HARD №18 — Тест 4 (вариант «В»: собственная серверная проверка в PostgreSQL).
// Правило: одноразовый код нельзя использовать повторно, нельзя использовать
// после истечения срока, и он подтверждает только тот телефон/email
// (и того пользователя), для которого выдан. Повторная отправка и частота
// запросов ограничены на сервере (T4.11–T4.14).
// Среда: PGlite (настоящий PostgreSQL) + ИМИТАЦИЯ окружения Supabase.
// Истечение срока имитируется: администратор переводит expires_at в прошлое.

import { asUser, asAdmin, attempt, USER_A, USER_B, USER_C } from './harness.js';
import { receiveCode } from './test3_identities.js';

const verify = 'select public.verify_contact_code($1, $2, $3) as r';
const status = res => (res.ok ? res.rows[0].r.status : 'ERROR ' + res.code + ' ' + res.message);

async function linked(db, provider, identifier) {
  await asAdmin(db);
  const r = await db.query('select user_id from public.user_identities where provider = $1 and identifier = $2', [provider, identifier]);
  return r.rows.length ? r.rows[0].user_id : null;
}

export async function run(db, report) {
  const check = report.check;

  await asAdmin(db);
  await db.query(
    'insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now()), ($3, $4, now())',
    [USER_A, 'a@test.local', USER_B, 'b@test.local']);

  // T4.1 / T4.2 — одноразовость
  await asUser(db, USER_A);
  const req1 = await attempt(db, 'select public.request_contact_code($1, $2) as id', ['phone', '+79990000001']);
  const code1 = await receiveCode(db, 'phone', '+79990000001');
  check('T4.10', 'Запрос кода не возвращает сам код (только id запроса)',
    req1.ok && code1 && String(req1.rows[0].id) !== code1 && !String(req1.rows[0].id).includes(code1), req1.ok ? 'id=' + req1.rows[0].id : req1.message);
  await asUser(db, USER_A);
  const first = await attempt(db, verify, ['phone', '+79990000001', code1]);
  check('T4.1', 'Верный код принимается один раз (verified)', status(first) === 'verified', status(first));
  const again = await attempt(db, verify, ['phone', '+79990000001', code1]);
  check('T4.2', 'Повторное использование того же кода отклонено (used)', status(again) === 'used', status(again));

  // T4.3 — срок действия
  await asUser(db, USER_A);
  await attempt(db, 'select public.request_contact_code($1, $2)', ['email', 'new@test.local']);
  const code2 = await receiveCode(db, 'email', 'new@test.local');
  await db.query("update app_private.verification_codes set expires_at = now() - interval '1 second' where target = 'new@test.local'");
  await asUser(db, USER_A);
  const expired = await attempt(db, verify, ['email', 'new@test.local', code2]);
  const expiredLinked = await linked(db, 'email', 'new@test.local');
  check('T4.3', 'Код после истечения срока отклонён (expired), email не привязан',
    status(expired) === 'expired' && expiredLinked === null, status(expired) + ', привязан к: ' + expiredLinked);

  // T4.4 — код для одного телефона не подтверждает другой
  await asUser(db, USER_A);
  await attempt(db, 'select public.request_contact_code($1, $2)', ['phone', '+79990000002']);
  const code3 = await receiveCode(db, 'phone', '+79990000002');
  await asUser(db, USER_A);
  const otherPhone = await attempt(db, verify, ['phone', '+79990000003', code3]);
  const wrongLinked = await linked(db, 'phone', '+79990000003');
  check('T4.4', 'Код для телефона X не подтверждает телефон Y (invalid, Y не привязан)',
    status(otherPhone) === 'invalid' && wrongLinked === null, status(otherPhone) + ', Y привязан к: ' + wrongLinked);

  // T4.5 — то же для email
  await asUser(db, USER_A);
  await attempt(db, 'select public.request_contact_code($1, $2)', ['email', 'x1@test.local']);
  const code4 = await receiveCode(db, 'email', 'x1@test.local');
  await asUser(db, USER_A);
  const otherEmail = await attempt(db, verify, ['email', 'x2@test.local', code4]);
  const x2 = await linked(db, 'email', 'x2@test.local');
  check('T4.5', 'Код для email X не подтверждает email Y', status(otherEmail) === 'invalid' && x2 === null, status(otherEmail));

  // T4.6 — код пользователя A не работает у пользователя B
  await asUser(db, USER_B);
  const byB = await attempt(db, verify, ['phone', '+79990000002', code3]);
  const p2 = await linked(db, 'phone', '+79990000002');
  check('T4.6', 'Код, выданный пользователю A, не подтверждает адрес для пользователя B',
    status(byB) === 'invalid' && p2 === null, status(byB) + ', привязан к: ' + p2);

  // T4.7 — ограничение попыток
  await asUser(db, USER_A);
  const tries = [];
  for (let i = 0; i < 5; i++) {
    tries.push(status(await attempt(db, verify, ['phone', '+79990000002', '999999' === code3 ? '888888' : '999999'])));
  }
  const afterLimit = await attempt(db, verify, ['phone', '+79990000002', code3]);
  check('T4.7', 'После 5 неверных попыток даже верный код отклонён (too_many_attempts)',
    tries.every(s => s === 'invalid') && status(afterLimit) === 'too_many_attempts', tries.join(',') + ' -> ' + status(afterLimit));

  // T4.8 — код не хранится открыто и недоступен из браузера
  await asAdmin(db);
  const stored = await db.query('select code_hash from app_private.verification_codes');
  const leaks = stored.rows.filter(r => [code1, code2, code3, code4].includes(r.code_hash));
  await asUser(db, USER_A);
  const read = await attempt(db, 'select * from app_private.verification_codes');
  const readOutbox = await attempt(db, 'select * from app_private.outbox');
  check('T4.8', 'Коды хранятся только как хеш; таблицы кодов и отправки недоступны пользователю (42501)',
    stored.rows.length > 0 && stored.rows.every(r => /^[0-9a-f]{64}$/.test(r.code_hash)) && leaks.length === 0 &&
    !read.ok && read.code === '42501' && !readOutbox.ok && readOutbox.code === '42501',
    'хешей: ' + stored.rows.length + '; чтение: ' + read.code + ', очередь: ' + readOutbox.code);

  // T4.9 — новый запрос делает прежний код недействительным
  await asUser(db, USER_A);
  await attempt(db, 'select public.request_contact_code($1, $2)', ['phone', '+79990000004']);
  const oldCode = await receiveCode(db, 'phone', '+79990000004');
  // Если новый код случайно совпал со старым (вероятность 1e-6), запрашиваем ещё раз:
  // проверка не должна проходить без реальной проверки правила.
  let newCode = oldCode;
  for (let i = 0; i < 5 && newCode === oldCode; i++) {
    await ageRequests(db, "target = '+79990000004'", '61 seconds'); // пауза перед повторной отправкой
    await asUser(db, USER_A);
    await attempt(db, 'select public.request_contact_code($1, $2)', ['phone', '+79990000004']);
    newCode = await receiveCode(db, 'phone', '+79990000004');
  }
  await asUser(db, USER_A);
  const useOld = await attempt(db, verify, ['phone', '+79990000004', oldCode]);
  const useNew = await attempt(db, verify, ['phone', '+79990000004', newCode]);
  check('T4.9', 'Новый запрос делает прежний код недействительным (старый invalid, новый verified)',
    oldCode !== newCode && status(useOld) === 'invalid' && status(useNew) === 'verified',
    status(useOld) + ' / ' + status(useNew));

  // ----- Повторная отправка и ограничение частоты (сервер) -----
  // ИМИТАЦИЯ хода времени: администратор сдвигает created_at запросов в прошлое.
  const outboxCount = async (target) => {
    await asAdmin(db);
    return Number((await db.query('select count(*) n from app_private.outbox where target = $1', [target])).rows[0].n);
  };
  const req = (channel, target) => attempt(db, 'select public.request_contact_code($1, $2) as id', [channel, target]);
  const limited = r => !r.ok && r.code === 'PT429';
  const show = r => (r.ok ? 'принят' : r.code + ' ' + r.message);

  // T4.11 — повторная отправка раньше чем через 60 с отклонена, прежний код действует
  await asUser(db, USER_A);
  const r1 = await req('phone', '+79990000005');
  const r2 = await req('phone', '+79990000005');
  const sent5 = await outboxCount('+79990000005');
  const code5 = await receiveCode(db, 'phone', '+79990000005');
  await asUser(db, USER_A);
  const use5 = await attempt(db, verify, ['phone', '+79990000005', code5]);
  check('T4.11', 'Повторный запрос кода раньше чем через 60 с отклонён (PT429), новый код не отправлен, прежний действует',
    r1.ok && limited(r2) && sent5 === 1 && status(use5) === 'verified',
    'второй запрос: ' + show(r2) + '; отправлено: ' + sent5 + '; прежний код: ' + status(use5));

  // T4.12 — после паузы 60 с повторная отправка разрешена
  await ageRequests(db, "target = '+79990000005'", '61 seconds');
  await asUser(db, USER_A);
  const r3 = await req('phone', '+79990000005');
  const sent5b = await outboxCount('+79990000005');
  check('T4.12', 'После паузы 60 с повторная отправка разрешена (новый код отправлен)',
    r3.ok && sent5b === 2, show(r3) + '; отправлено: ' + sent5b);

  // T4.13 — не больше 10 запросов в час на пользователя
  await asAdmin(db);
  await db.query('insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now())', [USER_C, 'c@test.local']);
  await asUser(db, USER_C);
  const burst = [];
  for (let i = 0; i < 10; i++) {
    burst.push((await req('phone', '+7999100' + String(i).padStart(4, '0'))).ok);
  }
  const over = await req('phone', '+79991009999');
  const overSent = await outboxCount('+79991009999');
  await ageRequests(db, "user_id = '" + USER_C + "'", '61 minutes');
  await asUser(db, USER_C);
  const afterHour = await req('phone', '+79991009999');
  check('T4.13', 'Не больше 10 запросов кода в час на пользователя: 11-й отклонён (PT429), через час снова можно',
    burst.every(Boolean) && limited(over) && overSent === 0 && afterHour.ok,
    burst.filter(Boolean).length + '/10 приняты; 11-й: ' + show(over) + '; через час: ' + show(afterHour));

  // T4.14 — не больше 5 запросов в час на один адрес, даже от разных пользователей
  const victim = '+79997770000';
  const fromB = [];
  for (let i = 0; i < 5; i++) {
    await asUser(db, USER_B);
    fromB.push((await req('phone', victim)).ok);
    await ageRequests(db, "target = '" + victim + "'", '61 seconds');
  }
  await asUser(db, USER_C);
  const sixth = await req('phone', victim);
  const victimSent = await outboxCount(victim);
  check('T4.14', 'Не больше 5 запросов кода в час на один адрес: 6-й (от другого пользователя) отклонён (PT429)',
    fromB.every(Boolean) && limited(sixth) && victimSent === 5,
    fromB.filter(Boolean).length + '/5 приняты; 6-й: ' + show(sixth) + '; отправлено: ' + victimSent);
  await asAdmin(db);
}

// ИМИТАЦИЯ хода времени для лимитов: сдвиг времени запросов в прошлое
async function ageRequests(db, where, interval) {
  await asAdmin(db);
  await db.query("update app_private.verification_codes set created_at = created_at - interval '" + interval + "' where " + where);
}
