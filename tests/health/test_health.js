// Проверка api/health.js. Настоящие: обработчик и HTTP. ИМИТАЦИЯ: база Supabase —
// локальный сервер, который отвечает как PostgREST и который можно выключить.
// В сеть тест не выходит, рабочая база не используется.
//
// usage: node tests/health/test_health.js

const assert = require('assert');
const http = require('http');
const handler = require('../../api/health.js');
const { checkDatabase } = handler;

const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(done => { server.closeAllConnections(); server.close(done); });

let reply = null; // [статус, тело] или null — не отвечать совсем
const database = http.createServer((req, res) => {
  if (reply) {
    res.writeHead(reply[0], { 'Content-Type': 'application/json' });
    res.end(reply[1]);
  }
});

const CASES = [
  ['H1', 'База отвечает отказом гостю (42501) — здорова', [401, '{"code":"42501"}'], true],
  ['H2', 'База отвечает 200 — здорова', [200, '[]'], true],
  ['H3', 'PostgREST не достучался до базы (503 PGRST002)', [503, '{"code":"PGRST002"}'], false],
  ['H4', 'Неверный публичный ключ (401 без кода Postgres)', [401, '{"message":"Invalid API key"}'], false],
  ['H5', 'Вместо JSON — страница ошибки шлюза', [502, '<html>Bad gateway</html>'], false],
  ['H6', 'База не отвечает вовсе (превышено время)', null, false],
  ['H9', 'Страница-заглушка с кодом 200 — не ответ базы', [200, '<html>Maintenance</html>'], false]
];

(async () => {
  const url = await listen(database);
  const config = { supabaseUrl: url, supabasePublishableKey: 'sb_publishable_TEST' };
  let failed = 0;
  const check = (id, name, actual, expected) => {
    const pass = actual === expected;
    if (!pass) failed += 1;
    console.log((pass ? 'PASS ' : 'FAIL ') + id + ' ' + name);
  };

  for (const [id, name, answer, expected] of CASES) {
    reply = answer;
    check(id, name, await checkDatabase(config, fetch, 300), expected);
  }

  // Обработчик целиком: статус и тело меняются, когда базу выключают
  process.env.SUPABASE_URL = config.supabaseUrl;
  process.env.SUPABASE_PUBLISHABLE_KEY = config.supabasePublishableKey;
  const app = http.createServer(handler);
  const appUrl = await listen(app);
  const get = async () => {
    const response = await fetch(appUrl + '/api/health');
    return [response.status, (await response.json()).status].join(' ');
  };
  reply = [401, '{"code":"42501"}'];
  check('H7', 'GET /api/health при работающей базе — 200 ok', await get(), '200 ok');
  await close(database);
  check('H8', 'Базу выключили — тот же адрес отвечает 503 error', await get(), '503 error');
  await close(app);

  console.log('Итог: ' + (9 - failed) + ' из 9 PASS');
  assert.strictEqual(failed, 0);
})();
