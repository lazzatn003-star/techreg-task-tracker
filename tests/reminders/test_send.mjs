// Напоминания о сроках: функция send-reminders (шаг 9 плана, спецификация 6Б, 8).
// НАСТОЯЩЕЕ: index.ts, handler.js, core.js и копия reminders.js; PostgreSQL (PGlite)
// с миграциями проекта, права service_role, claim_reminder и finish_reminder.
// ИМИТАЦИЯ: Deno, supabase-js (клиент поверх этой базы) и Resend (подмена fetch).
// Сеть, рабочая база и настоящие ключи не нужны; письма никуда не уходят.
// PGlite — одно соединение: запросы «одновременных» запусков идут по очереди,
// но сами запуски чередуются на каждом обращении к базе и почте.
//
//   python -I docs/hard18/fetch_pglite.py        # 1 раз
//   node tests/reminders/test_send.mjs           # правильный код и контрольные ошибки
//   node tests/reminders/test_send.mjs correct   # один вариант

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

// Контрольная ошибка — копия handler.js с одной намеренной поломкой.
const BROKEN = {
  no_secret_check: {
    title: 'секрет расписания не проверяется',
    expect: ['N01'],
    from: "if (!await sameSecret(request.headers.get(SECRET_HEADER) || '', config.secret)) {",
    to: 'if (false) {'
  },
  send_before_claim: {
    title: 'письмо отправляется до брони дня',
    expect: ['N06', 'N07', 'N08'],
    from: 'claimed = await deps.db.claim(userId, today, taskCount);',
    to: 'await deps.mail.send(message).catch(() => {}); claimed = await deps.db.claim(userId, today, taskCount);'
  },
  claim_ignored: {
    title: 'ответ брони не проверяется',
    expect: ['N07', 'N08', 'N09'],
    from: 'if (claimed !== true) {',
    to: 'if (false) {'
  },
  claim_error_ignored: {
    title: 'при ошибке брони письмо всё равно уходит',
    expect: ['N10'],
    from: 'summary.failed += 1;\n      continue;\n    }',
    to: 'claimed = true;\n    }'
  },
  no_idempotency_key: {
    title: 'нет заголовка Idempotency-Key',
    expect: ['N05', 'N14'],
    from: "'Idempotency-Key': idempotencyKey",
    to: "'X-No-Key': idempotencyKey"
  },
  failure_stops_all: {
    title: 'сбой одного письма прерывает рассылку',
    expect: ['N11', 'N12'],
    from: "reason = error.reason || 'send error';",
    to: 'throw error;'
  },
  failure_recorded_as_sent: {
    title: 'неудачная отправка записывается как sent',
    expect: ['N11', 'N13'],
    from: 'await deps.db.finish(userId, today, reason === null, reason)',
    to: 'await deps.db.finish(userId, today, true, null)'
  },
  no_tasks_grant: {
    title: 'не применена миграция с правом сервера читать задачи (как было в рабочей базе)',
    expect: ['N04'],
    skipMigration: '20261127090000_reminder_tasks_read'
  },
  no_stale_close: {
    title: 'зависшие отправки не закрываются при запуске',
    expect: ['N21'],
    from: 'summary.stale = await deps.db.closeStale();',
    to: 'summary.stale = 0;'
  },
  stale_failure_stops: {
    title: 'сбой закрытия зависших прерывает рассылку',
    expect: ['N23'],
    from: 'deps.log(`зависшие отправки не закрыты: ${error.message}`);',
    to: 'throw error;'
  },
  no_status_rules: {
    title: 'не применена миграция 20261128090000: база не смотрит на отказ от писем',
    expect: ['N21', 'N22'],
    skipMigration: '20261128090000_reminder_status_rules'
  },
  first_page_only: {
    title: 'читается только первая страница строк',
    expect: ['N16'],
    from: 'rows.push(...data);',
    to: 'return data;'
  }
};

const here = new URL('./', import.meta.url);
const functionDir = new URL('../../supabase/functions/send-reminders/', import.meta.url);
const read = (path) => readFileSync(new URL(path, here), 'utf8').replace(/\r\n/g, '\n');
const variantArg = process.argv[2];

// ---------- Запуск всех вариантов: каждый в отдельном процессе ----------
if (!variantArg) {
  const report = [];
  let success = true;
  for (const variant of ['correct', ...Object.keys(BROKEN)]) {
    let output;
    try {
      output = execFileSync(process.execPath, [fileURLToPath(import.meta.url), variant], { encoding: 'utf8' });
    } catch (error) {
      output = String(error.stdout || '') || `ошибка запуска: ${error.message}\n`;
    }
    const failed = output.split('\n').filter((l) => l.startsWith('FAIL ')).map((l) => l.split(' ')[1]);
    const complete = output.includes('\nИтого: ');
    const title = variant === 'correct' ? 'правильный код' : `контрольная ошибка: ${BROKEN[variant].title}`;
    report.push(`=== ${variant}: ${title} ===`, output.trimEnd(), '');
    const ok = complete && (variant === 'correct'
      ? failed.length === 0
      : BROKEN[variant].expect.every((id) => failed.includes(id)));
    if (!ok) success = false;
  }
  report.push(success
    ? 'ИТОГ: УСПЕХ (правильный код без FAIL, каждая контрольная ошибка даёт ожидаемые FAIL)'
    : 'ИТОГ: НЕУДАЧА');
  const text = report.join('\n') + '\n';
  process.stdout.write(text);
  const results = new URL('./results/', import.meta.url);
  mkdirSync(results, { recursive: true });
  writeFileSync(new URL('send.txt', results), text);
  process.exit(success ? 0 : 1);
}

// ---------- Один вариант ----------
const patch = variantArg === 'correct' ? null : BROKEN[variantArg];
if (variantArg !== 'correct' && !patch) throw new Error(`Неизвестный вариант: ${variantArg}`);

// Имитация Deno: «npm:…» подменяется заглушкой, reminders.js загружается как
// модуль (без module.exports), handler.js — с контрольной ошибкой.
const SUPABASE_STUB = 'data:text/javascript,export const createClient = (...a) => globalThis.__createClient(...a);';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'npm:@supabase/supabase-js@2.118.0') return { url: SUPABASE_STUB, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(functionDir.href)) return next(url, context);
    let source = readFileSync(new URL(url), 'utf8').replace(/\r\n/g, '\n');
    if (patch && patch.from && url.endsWith('/handler.js')) {
      const count = source.split(patch.from).length - 1;
      if (count !== 1) {
        throw new Error(`Контрольная ошибка «${patch.title}»: фрагмент найден ${count} раз(а), ожидался 1`);
      }
      source = source.replace(patch.from, () => patch.to);
    }
    return { format: url.endsWith('.ts') ? 'module-typescript' : 'module', source, shortCircuit: true };
  }
});

const { PGlite } = await import('../../docs/hard18/vendor/pglite-0.5.13/dist/index.js');
const { asService, asAdmin, USER_A, USER_B, USER_C } = await import('../../docs/hard18/tests/harness.js');

// ---------- База ----------
const db = new PGlite();
await db.waitReady;
await db.exec(read('../../docs/hard18/sql/000_supabase_test_stub.sql'));
// Права по умолчанию — как в рабочей базе (проверено 27.11.2026): новые таблицы
// НЕ дают ролям API чтение и запись, всё выдают сами миграции.
await db.exec(`
  alter role service_role bypassrls;
  alter default privileges in schema public grant truncate, references, trigger on tables to anon, authenticated, service_role;
`);
const migration = (file) => read(`../../supabase/migrations/${file}.sql`);
const TASKS_GRANT = '20261127090000_reminder_tasks_read';
const STATUS_RULES = '20261128090000_reminder_status_rules';
for (const file of ['20261115120000_create_tasks', '20261115160000_restore_update_deadline_grant',
  '20261125090000_reminder_settings', '20261125090100_reminder_log', TASKS_GRANT, STATUS_RULES]) {
  if (patch && patch.skipMigration === file) continue;
  await db.exec(migration(file));
}
const EMAIL = { [USER_A]: 'anna@test.local', [USER_B]: 'boris@test.local', [USER_C]: 'vera@test.local' };
await asAdmin(db);
for (const [id, email] of Object.entries(EMAIL)) {
  await db.query('insert into auth.users (id, email) values ($1, $2)', [id, email]);
}

// Роль и запрос не должны перемешиваться между «одновременными» обращениями
let chain = Promise.resolve();
const locked = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
const admin = (sql, params) => locked(async () => { await asAdmin(db); return (await db.query(sql, params || [])).rows; });

// ---------- Имитация supabase-js: те же запросы с правами service_role ----------
const world = { maxRows: 1000, calls: 0, clients: [] };
const ident = (name) => { if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error('bad identifier ' + name); return name; };
function service(sql, params) {
  return locked(async () => {
    world.calls++;
    await asService(db);
    try {
      const result = await db.query(sql, params, { parsers: { 1082: (v) => v } });
      return { data: result.rows, error: null };
    } catch (error) {
      return { data: null, error: { code: error.code, message: error.message } };
    } finally {
      await asAdmin(db);
    }
  });
}
globalThis.__createClient = (url, key) => {
  world.clients.push({ url, key });
  return {
    auth: {
      admin: {
        // Администратор Auth: читает auth.users, не больше maxRows за страницу
        listUsers: async ({ page, perPage }) => {
          world.calls++;
          const size = Math.min(perPage, world.maxRows);
          const rows = await admin('select id, email from auth.users order by id limit $1 offset $2', [size, (page - 1) * size]);
          return { data: { users: rows }, error: null };
        }
      }
    },
    from(table) {
      const q = { columns: '', where: [], args: [], order: '' };
      const add = (column, op, value) => { q.args.push(value); q.where.push(`${ident(column)} ${op} $${q.args.length}`); };
      const builder = {
        select: (columns) => { q.columns = columns.split(',').map((c) => ident(c.trim())).join(', '); return builder; },
        neq: (c, v) => { add(c, '<>', v); return builder; },
        lte: (c, v) => { add(c, '<=', v); return builder; },
        not: (c, op, v) => { if (op !== 'is' || v !== null) throw new Error('not: unsupported'); q.where.push(`${ident(c)} is not null`); return builder; },
        order: (c) => { q.order = ident(c); return builder; },
        range: (from, to) => service(`select ${q.columns} from public.${ident(table)}` +
          (q.where.length ? ' where ' + q.where.join(' and ') : '') + ` order by ${q.order}` +
          ` limit ${Math.min(to - from + 1, world.maxRows)} offset ${Number(from)}`, q.args)
      };
      return builder;
    },
    rpc: async (name, args) => {
      const keys = Object.keys(args);
      const result = await service(`select public.${ident(name)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(', ')}) as r`,
        keys.map((k) => args[k]));
      return result.error ? result : { data: result.data[0].r, error: null };
    }
  };
};

// ---------- Имитация Resend ----------
const mail = { requests: [], delivered: [], keys: new Map(), behaviour: {}, onSend: null };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (url, init) => {
  const headers = new Headers(init.headers);
  const body = JSON.parse(init.body);
  const request = { url: String(url), method: init.method, headers, body, to: body.to[0] };
  mail.requests.push(request);
  if (mail.onSend) await mail.onSend(request);
  const mode = mail.behaviour[request.to];
  if (mode === 'http500') return json(500, { name: 'internal_server_error', message: `cannot send to ${request.to}` });
  if (mode === 'http403') return json(403, { name: 'validation_error', message: `You can only send testing emails to your own address, not ${request.to}` });
  if (mode === 'network') throw new TypeError(`fetch failed for ${request.to}`);
  // Правило Resend: тот же ключ и то же письмо — тот же ответ без повторной отправки
  const key = headers.get('idempotency-key');
  if (key && mail.keys.has(key)) {
    return mail.keys.get(key) === init.body ? json(200, { id: 'same' }) : json(409, { name: 'invalid_idempotent_request' });
  }
  if (key) mail.keys.set(key, init.body);
  mail.delivered.push(request);
  if (mode === 'lost') throw new TypeError('connection reset'); // письмо принято, ответ потерян
  return json(200, { id: 'mail-' + mail.delivered.length });
};

// ---------- Имитация Deno ----------
const SECRET = 'test-schedule-secret-0123456789';
const BASE_ENV = {
  SUPABASE_URL: 'https://abcd1234.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-server-key',
  REMINDERS_CRON_SECRET: SECRET,
  RESEND_API_KEY: 'test-mail-key'
};
let env = { ...BASE_ENV };
let serve = null;
const logs = [];
console.log = ((write) => (...a) => { logs.push(a.join(' ')); return write; })(console.log);
console.warn = (...a) => { logs.push(a.join(' ')); };
globalThis.Deno = { env: { get: (name) => env[name] }, serve: (handler) => { serve = handler; } };
await import(new URL('index.ts', functionDir).href);
const { astanaDate } = await import(new URL('core.js', functionDir).href);

const TODAY = astanaDate(new Date());
const day = (n) => new Date(Date.parse(TODAY) + n * 86400000).toISOString().slice(0, 10);

async function call(options) {
  const o = options || {};
  const headers = 'headers' in o ? o.headers : { 'x-cron-secret': SECRET };
  const response = await serve(new Request('https://abcd1234.supabase.co/functions/v1/send-reminders',
    { method: o.method || 'POST', headers }));
  return { status: response.status, body: await response.json() };
}

// Исходное состояние перед каждой проверкой
async function reset() {
  env = { ...BASE_ENV };
  mail.requests.length = 0; mail.delivered.length = 0; mail.keys.clear(); mail.behaviour = {}; mail.onSend = null;
  world.maxRows = 1000; world.calls = 0; world.clients.length = 0; logs.length = 0;
  // Вернуть право, отобранное проверкой N18, — той же миграцией проекта
  if (!(patch && patch.skipMigration === TASKS_GRANT)) {
    await locked(async () => { await asAdmin(db); await db.exec(migration(TASKS_GRANT)); });
  }
  await admin('grant execute on function public.claim_reminder(uuid, date, integer) to service_role');
  await admin('grant execute on function public.finish_reminder(uuid, date, boolean, text) to service_role');
  if (!(patch && patch.skipMigration === STATUS_RULES)) {
    await admin('grant execute on function public.close_stale_reminders() to service_role');
  }
  await admin('delete from public.reminder_log');
  await admin('delete from public.reminder_settings');
  await admin('delete from public.tasks');
  const add = (user, title, deadline, status) => admin(
    'insert into public.tasks (user_id, title, deadline, status) values ($1, $2, $3, $4)', [user, title, deadline, status || 'todo']);
  await add(USER_A, 'Отчёт Анны', day(0));
  await add(USER_A, 'Приказ Анны', day(1));
  await add(USER_B, 'Обращение Бориса', day(-2));
  await add(USER_C, 'Закрытая задача Веры', day(0), 'done');
  await add(USER_C, 'Дальняя задача Веры', day(10));
}

const journal = async () => (await admin('select user_id, sent_on::text as sent_on, task_count, status, error from public.reminder_log order by user_id'))
  .map((r) => ({ who: EMAIL[r.user_id].split('@')[0], sent_on: r.sent_on, count: r.task_count, status: r.status, error: r.error }));
const statuses = async () => (await journal()).map((r) => `${r.who}:${r.status}`).join(' ');
const recipients = (list) => list.map((r) => r.to.split('@')[0]).sort().join(' ');

const lines = [];
let failed = 0;
async function check(id, name, body) {
  let ok = false;
  let note = '';
  try {
    await reset();
    const result = await body();
    ok = result[0] === true;
    if (!ok) note = ` — получено ${JSON.stringify(result[1]).slice(0, 400)}`;
  } catch (error) {
    note = ` — ошибка: ${error.message}`;
  }
  if (!ok) failed++;
  lines.push(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${note}`);
}
// Ничего не прочитано, не отправлено и не записано
const untouched = async () => world.calls === 0 && world.clients.length === 0 && mail.requests.length === 0 && (await journal()).length === 0;

// ----- Доступ и настройки -----
await check('N01', 'без секрета, с неверным, с обрезанным и с секретом только в Authorization — 401; база и почта не трогаются', async () => {
  const got = [];
  for (const headers of [{}, { 'x-cron-secret': 'wrong-secret-0123456789abcdef' }, { 'x-cron-secret': SECRET.slice(0, -1) },
    { Authorization: `Bearer ${SECRET}` }]) {
    got.push((await call({ headers })).status);
  }
  got.push((await call({ method: 'GET', headers: {} })).status);
  return [got.join() === '401,401,401,401,401' && await untouched(), { got, calls: world.calls, sent: mail.requests.length }];
});
await check('N02', 'секрет не задан или короче 16 символов — 500 даже с совпадающим заголовком; ничего не происходит', async () => {
  const got = [];
  env.REMINDERS_CRON_SECRET = '';
  got.push((await call({ headers: { 'x-cron-secret': '' } })).status);
  env.REMINDERS_CRON_SECRET = 'short';
  got.push((await call({ headers: { 'x-cron-secret': 'short' } })).status);
  return [got.join() === '500,500' && await untouched(), got];
});
await check('N03', 'верный секрет, но GET — 405; нет ключа Resend — 500; брони и писем нет', async () => {
  const get = await call({ method: 'GET' });
  env.RESEND_API_KEY = '';
  const noKey = await call();
  return [get.status === 405 && noKey.status === 500 && noKey.body.error === 'not_configured' && await untouched(), { get, noKey }];
});

// ----- Обычный запуск -----
await check('N04', 'запуск: письма Анне и Борису, каждому только свои задачи; Вере писать не о чем; в журнале две строки sent', async () => {
  const out = await call();
  const rows = await journal();
  const anna = mail.delivered.find((r) => r.to === EMAIL[USER_A]);
  const boris = mail.delivered.find((r) => r.to === EMAIL[USER_B]);
  return [out.status === 200 && JSON.stringify(out.body) === JSON.stringify({ date: TODAY, letters: 2, sent: 2, failed: 0, skipped: 0, unrecorded: 0, stale: 0 }) &&
    recipients(mail.delivered) === 'anna boris' && anna.body.text.includes('Отчёт Анны') && anna.body.text.includes('Приказ Анны') &&
    !JSON.stringify(anna.body).includes('Бориса') && boris.body.text.includes('Обращение Бориса') && !JSON.stringify(boris.body).includes('Анны') &&
    JSON.stringify(rows) === JSON.stringify([
      { who: 'anna', sent_on: TODAY, count: 2, status: 'sent', error: null },
      { who: 'boris', sent_on: TODAY, count: 1, status: 'sent', error: null }]) &&
    world.clients[0].key === 'test-server-key', { out, rows, to: recipients(mail.delivered) }];
});
await check('N05', 'запрос к Resend: адрес, ключ, отправитель, один получатель, тема, текст и HTML, Idempotency-Key из user_id и даты', async () => {
  await call();
  const r = mail.requests.find((x) => x.to === EMAIL[USER_A]);
  return [r.url === 'https://api.resend.com/emails' && r.method === 'POST' && r.headers.get('authorization') === 'Bearer test-mail-key' &&
    r.headers.get('idempotency-key') === `techreg-reminder/${USER_A}/${TODAY}` && r.body.from === 'TechReg <onboarding@resend.dev>' &&
    r.body.to.length === 1 && r.body.subject === 'TechReg: 1 на сегодня, 1 скоро' && r.body.text.includes('#reminders') &&
    r.body.html.includes('https://techreg-task-tracker.vercel.app/#tasks'),
  { url: r.url, key: r.headers.get('idempotency-key'), from: r.body.from, subject: r.body.subject }];
});
await check('N06', 'день забронирован ДО отправки: в момент обращения к Resend строка получателя уже sending', async () => {
  const seen = [];
  mail.onSend = async (request) => {
    const who = request.to.split('@')[0];
    const row = (await journal()).find((r) => r.who === who);
    seen.push(`${who}:${row ? row.status : 'нет строки'}`);
  };
  await call();
  return [seen.sort().join(' ') === 'anna:sending boris:sending', seen];
});

// ----- Только один раз -----
await check('N07', 'повторный запуск в тот же день: второго письма нет, оба пропущены', async () => {
  await call();
  const second = await call();
  return [second.body.sent === 0 && second.body.skipped === 2 && mail.requests.length === 2 &&
    await statuses() === 'anna:sent boris:sent', { second: second.body, requests: mail.requests.length }];
});
await check('N08', 'два одновременных запуска: по одному обращению к Resend на получателя', async () => {
  const [one, two] = await Promise.all([call(), call()]);
  return [mail.requests.length === 2 && recipients(mail.requests) === 'anna boris' && one.body.sent + two.body.sent === 2 &&
    one.body.skipped + two.body.skipped === 2 && await statuses() === 'anna:sent boris:sent',
  { requests: recipients(mail.requests), one: one.body, two: two.body }];
});
await check('N09', 'бронь отвечает false (строка уже sending после падения) — письмо этому пользователю не отправляется', async () => {
  await admin("insert into public.reminder_log (user_id, sent_on, task_count, status) values ($1, $2, 2, 'sending')", [USER_A, TODAY]);
  const out = await call();
  return [recipients(mail.requests) === 'boris' && out.body.skipped === 1 && await statuses() === 'anna:sending boris:sent',
    { requests: recipients(mail.requests), out: out.body }];
});
await check('N10', 'бронь завершается ошибкой — не отправляется ни одно письмо', async () => {
  await admin('revoke execute on function public.claim_reminder(uuid, date, integer) from service_role');
  const out = await call();
  return [mail.requests.length === 0 && out.status === 200 && out.body.failed === 2 && out.body.sent === 0 &&
    (await journal()).length === 0, { requests: mail.requests.length, out }];
});

// ----- Сбои -----
await check('N11', 'Resend отвечает ошибкой для Анны: у неё failed с краткой причиной без адреса, Борис получает письмо', async () => {
  mail.behaviour[EMAIL[USER_A]] = 'http403';
  const out = await call();
  const rows = await journal();
  return [out.status === 200 && out.body.sent === 1 && out.body.failed === 1 && recipients(mail.delivered) === 'boris' &&
    await statuses() === 'anna:failed boris:sent' && rows[0].error === 'resend 403 validation_error', { out: out.body, rows }];
});
await check('N12', 'обрыв сети при отправке Анне: failed «resend network», Борис получает письмо', async () => {
  mail.behaviour[EMAIL[USER_A]] = 'network';
  const out = await call();
  const rows = await journal();
  return [out.body.sent === 1 && out.body.failed === 1 && await statuses() === 'anna:failed boris:sent' &&
    rows[0].error === 'resend network', { out: out.body, rows }];
});
await check('N13', 'ручной повторный запуск после failed: отправляется только неудавшееся, строка становится sent', async () => {
  mail.behaviour[EMAIL[USER_A]] = 'http500';
  await call();
  mail.behaviour = {};
  const again = await call();
  return [again.body.sent === 1 && again.body.skipped === 1 && recipients(mail.delivered) === 'anna boris' &&
    await statuses() === 'anna:sent boris:sent', { again: again.body, delivered: recipients(mail.delivered) }];
});
await check('N14', 'Resend принял письмо, а ответ потерялся: повтор с тем же ключом не отправляет второе', async () => {
  mail.behaviour[EMAIL[USER_A]] = 'lost';
  await call();
  const before = await statuses();
  mail.behaviour = {};
  await call();
  return [before === 'anna:failed boris:sent' && mail.delivered.filter((r) => r.to === EMAIL[USER_A]).length === 1 &&
    await statuses() === 'anna:sent boris:sent', { before, delivered: mail.delivered.map((r) => r.to) }];
});
await check('N15', 'итог не записался: письма ушли обоим, строки остаются sending, повторный запуск ничего не шлёт', async () => {
  await admin('revoke execute on function public.finish_reminder(uuid, date, boolean, text) from service_role');
  const out = await call();
  const again = await call();
  return [out.body.sent === 2 && out.body.unrecorded === 2 && again.body.skipped === 2 && mail.requests.length === 2 &&
    await statuses() === 'anna:sending boris:sending', { out: out.body, again: again.body }];
});

// ----- Чтение -----
await check('N16', 'сервер отдаёт по одной строке за запрос: все пользователи и все задачи прочитаны', async () => {
  world.maxRows = 1;
  await admin('insert into public.reminder_settings (user_id, email) values ($1, true), ($2, true), ($3, true)', [USER_A, USER_B, USER_C]);
  const out = await call();
  const rows = await journal();
  return [out.body.sent === 2 && rows.map((r) => `${r.who}:${r.count}`).join(' ') === 'anna:2 boris:1', { out: out.body, rows }];
});
await check('N17', 'письма выключены в настройках (строка в базе) — пользователь не получает письма', async () => {
  await admin('insert into public.reminder_settings (user_id, email) values ($1, false)', [USER_A]);
  const out = await call();
  return [recipients(mail.requests) === 'boris' && out.body.letters === 1 && await statuses() === 'boris:sent', { out: out.body }];
});
await check('N18', 'задачи не прочитались — 500, ни брони, ни писем', async () => {
  await admin('revoke select on public.tasks from service_role');
  const out = await call();
  return [out.status === 500 && out.body.error === 'read_failed' && mail.requests.length === 0 && (await journal()).length === 0, out];
});
await check('N19', 'в ответах и журнале функции нет адресов, названий задач и ключей', async () => {
  mail.behaviour[EMAIL[USER_A]] = 'http403';
  const out = await call();
  mail.behaviour[EMAIL[USER_A]] = 'network';
  const again = await call();
  const text = JSON.stringify([out.body, again.body]) + logs.join('\n');
  const leaks = [...Object.values(EMAIL), 'Анны', 'Бориса', SECRET, 'test-mail-key', 'test-server-key'].filter((s) => text.includes(s));
  return [logs.length > 0 && leaks.length === 0, leaks];
});
await check('N20', 'копия reminders.js рядом с функцией совпадает с файлом приложения', async () => [
  read('../../reminders.js') === read('../../supabase/functions/send-reminders/reminders.js'), 'файлы различаются']);


// ----- Переходы статусов (миграция 20261128090000) -----
await check('N21', 'зависшая sending (20 минут) при запуске становится unknown: письма этому пользователю нет, в итоге stale 1', async () => {
  await admin("insert into public.reminder_log (user_id, sent_on, task_count, status, updated_at) values ($1, $2, 1, 'sending', now() - interval '20 minutes')", [USER_B, TODAY]);
  const out = await call();
  return [out.body.stale === 1 && out.body.skipped === 1 && recipients(mail.requests) === 'anna' &&
    await statuses() === 'anna:sent boris:unknown' && logs.some((l) => l.includes('unknown')),
  { out: out.body, requests: recipients(mail.requests), statuses: await statuses() }];
});
await check('N22', 'Борис отказался от писем, пока уходило письмо Анне: база не даёт бронь, письма Борису нет', async () => {
  mail.onSend = async (request) => {
    if (request.to === EMAIL[USER_A]) await admin('insert into public.reminder_settings (user_id, email) values ($1, false)', [USER_B]);
  };
  const out = await call();
  return [recipients(mail.requests) === 'anna' && out.body.letters === 2 && out.body.skipped === 1 &&
    await statuses() === 'anna:sent', { out: out.body, requests: recipients(mail.requests), statuses: await statuses() }];
});
await check('N23', 'закрытие зависших не удалось: рассылка всё равно идёт, сбой записан в журнал функции', async () => {
  await admin('revoke execute on function public.close_stale_reminders() from service_role');
  const out = await call();
  return [out.status === 200 && out.body.sent === 2 && out.body.stale === 0 && logs.some((l) => l.includes('не закрыты')),
    { out: out.body, logs }];
});

lines.push(`Итого: ${lines.length - failed} PASS, ${failed} FAIL`);
process.stdout.write(lines.join('\n') + '\n');
process.exit(failed ? 1 : 0);
