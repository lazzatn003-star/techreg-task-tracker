// Адрес здоровья: GET /api/health (функция Vercel).
//
// 200 {"status":"ok"} — только если отвечает и приложение, и база данных.
// 503 {"status":"error"} — база не ответила или ответила не так, как должна.
//
// Проверка базы: чтение tasks без входа, с публичным ключом из config.js.
// Прав у гостя нет, поэтому здоровая база отвечает отказом 42501 «permission
// denied» — это ответ самого PostgreSQL. Ни одна строка не читается и не меняется.
// Секретные ключи не нужны и не используются.

const TIMEOUT_MS = 5000;

// Тесты направляют проверку на локальный стенд переменными окружения;
// на Vercel они не заданы, и берутся публичные настройки из config.js
function readConfig() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_PUBLISHABLE_KEY) {
    return { supabaseUrl: process.env.SUPABASE_URL, supabasePublishableKey: process.env.SUPABASE_PUBLISHABLE_KEY };
  }
  // config.js написан для браузера и кладёт настройки в window
  global.window = global.window || {};
  // @ts-ignore: config.js не модуль, он только заполняет window
  require('../config.js');
  return global.window.TECHREG_CONFIG;
}

/**
 * @param {AppConfig} config
 * @param {typeof fetch} fetchImpl
 * @param {number} [timeoutMs]
 */
async function checkDatabase(config, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(config.supabaseUrl + '/rest/v1/tasks?select=id&limit=1', {
      headers: { apikey: config.supabasePublishableKey },
      signal: AbortSignal.timeout(timeoutMs || TIMEOUT_MS)
    });
    if (response.status === 200) {
      // Список строк — ответ базы; страница-заглушка с кодом 200 — нет
      return Array.isArray(await response.json());
    }
    const body = await response.json();
    return body.code === '42501';
  } catch (error) {
    // Нет связи, превышено время или ответ не JSON
    return false;
  }
}

async function handler(/** @type {any} */ req, /** @type {ServerResponse} */ res) {
  const started = Date.now();
  const ok = await checkDatabase(readConfig(), fetch);
  res.statusCode = ok ? 200 : 503;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({
    status: ok ? 'ok' : 'error',
    app: 'ok',
    database: ok ? 'ok' : 'unavailable',
    ms: Date.now() - started,
    checkedAt: new Date().toISOString()
  }));
}

module.exports = handler;
module.exports.checkDatabase = checkDatabase;
