// HARD №18 — общий стенд для серверных тестов в PGlite.
// PGlite — настоящий PostgreSQL (WebAssembly), работает в памяти браузера.
// Каждый запуск создаёт НОВУЮ пустую базу: рабочая база Supabase
// не используется, сеть не нужна (PGlite загружается из docs/hard18/vendor).

const ROOT = '../../../'; // корень репозитория относительно docs/hard18/tests/

// Файлы, из которых собирается тестовая база
export const FILES = {
  stub: '../sql/000_supabase_test_stub.sql',                               // имитация окружения Supabase
  migration1: ROOT + 'supabase/migrations/20261115120000_create_tasks.sql', // настоящая миграция проекта
  migration1b: ROOT + 'supabase/migrations/20261115160000_restore_update_deadline_grant.sql', // право UPDATE (deadline)
  migration2: ROOT + 'supabase/migrations/20261116090000_work_periods_and_safe_import.sql', // миграция 2 проекта (тесты 1–2)
  migration3: '../sql/003_hard18_identities_and_codes.sql',               // тестовая миграция 3 (тесты 3–4)
  migration4: ROOT + 'supabase/migrations/20261116120000_whatsapp_reverse_verification.sql', // WhatsApp (тест 5)
  migration5: ROOT + 'supabase/migrations/20261118100000_roles_admin.sql', // роли user/admin (тест 7)
  migration6: ROOT + 'supabase/migrations/20261121090000_phone_signup_guard.sql', // хук Before User Created (тест 3)
  prodCheck: ROOT + 'tests/regression/prod_check.sql',     // проверка рабочей базы (только чтение)
  rolesCheck: ROOT + 'tests/regression/roles_check.sql'    // проверка ролей (только чтение)
};

export async function text(path) {
  // Путь — относительно этого модуля (стенд подключается и из других папок, например tests/webhook)
  const res = await fetch(new URL(path, import.meta.url), { cache: 'no-store' });
  if (!res.ok) {
    throw new Error('Не найден файл ' + path + ' (HTTP ' + res.status + ')');
  }
  // Git на Windows может хранить файлы с CRLF — приводим к LF
  return (await res.text()).replace(/\r\n/g, '\n');
}

// Применяет контрольную ошибку: точная замена фрагментов текста.
// Если фрагмент не найден — тест прерывается (заплатка не может «тихо» не сработать).
function applyBreak(sql, patch) {
  let out = sql;
  for (const r of patch.replace) {
    const from = r.from.replace(/\r\n/g, '\n');
    const count = out.split(from).length - 1;
    if (count !== 1) {
      throw new Error('Контрольная ошибка «' + patch.title + '»: фрагмент найден ' + count + ' раз(а), ожидался 1');
    }
    out = out.replace(from, r.to);
  }
  return out;
}

// Создаёт изолированную базу: имитация Supabase + все миграции проекта по порядку
// + тестовая миграция 3 + миграция WhatsApp (+ контрольная ошибка, если задана).
// options.prodLike: как рабочая база по проверке MCP 15–16.11.2026 — только
// 001 и 001b, без 002 и 003; поверх неё применяется миграция WhatsApp (004).
export async function createDb(brokenName, options) {
  const prodLike = Boolean(options && options.prodLike);
  // options.skip004: миграцию WhatsApp применяет сам тест (тест 6 — безопасность применения)
  // или она не нужна (тест 7 — роли). Миграцию ролей (005) тест 7 применяет сам.
  const skip004 = Boolean(options && options.skip004);
  const { PGlite } = await import('../vendor/pglite-0.5.13/dist/index.js');
  const db = new PGlite();
  await db.waitReady;

  const migrations = {
    '001': await text(FILES.migration1),
    '002': await text(FILES.migration2),
    '003': await text(FILES.migration3),
    '004': await text(FILES.migration4),
    '005': await text(FILES.migration5),
    '006': await text(FILES.migration6)
  };
  let patch = null;
  if (brokenName) {
    patch = JSON.parse(await text('../sql/broken/' + brokenName + '.json'));
    const file = patch.file || '002';
    migrations[file] = applyBreak(migrations[file], patch);
  }

  await db.exec(await text(FILES.stub));
  await db.exec(migrations['001']);
  await db.exec(await text(FILES.migration1b));
  if (!prodLike) {
    await db.exec(migrations['002']);
    await db.exec(migrations['003']);
    await db.exec(migrations['006']);
  }
  if (!skip004) {
    await db.exec(migrations['004']);
  }
  const version = (await db.query('select version() as v')).rows[0].v;
  return { db, patch, version, migrations };
}

// Действовать от имени пользователя (как запрос с его JWT в Supabase).
// session_id — id сессии в JWT (как в Supabase); по умолчанию равен id пользователя,
// строку в auth.sessions тест создаёт сам, если она нужна.
export async function asUser(db, userId, sessionId) {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated', session_id: sessionId || userId }).replace(/'/g, "''");
  await db.exec("reset role; select set_config('request.jwt.claims', '" + claims + "', false); set role authenticated;");
}

// Серверная функция (Edge Function с ключом service_role), без пользователя
export async function asService(db) {
  await db.exec("reset role; select set_config('request.jwt.claims', '', false); set role service_role;");
}

// Посетитель без входа (роль anon, без id пользователя)
export async function asAnon(db) {
  await db.exec("reset role; select set_config('request.jwt.claims', '', false); set role anon;");
}

// Администратор базы (как SQL Editor / сервис) — только для подготовки данных
export async function asAdmin(db) {
  await db.exec("reset role; select set_config('request.jwt.claims', '', false);");
}

// Выполняет запрос и возвращает { ok, rows, code, message }
export async function attempt(db, sql, params) {
  try {
    const res = await db.query(sql, params || []);
    return { ok: true, rows: res.rows };
  } catch (e) {
    return { ok: false, code: e && e.code, message: String(e && e.message || e) };
  }
}

// Сбор результатов проверок
export function createReport(suite, variant) {
  const cases = [];
  return {
    cases,
    check(id, name, pass, detail) {
      cases.push({ id: id, name: name, pass: Boolean(pass), detail: detail === undefined ? '' : String(detail) });
    },
    result(extra) {
      return Object.assign({
        suite: suite,
        variant: variant,
        total: cases.length,
        passed: cases.filter(c => c.pass).length,
        failed: cases.filter(c => !c.pass).map(c => c.id),
        cases: cases
      }, extra || {});
    }
  };
}

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';
export const USER_C = '33333333-3333-4333-8333-333333333333';
