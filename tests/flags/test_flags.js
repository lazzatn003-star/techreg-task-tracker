// Флаг «сортировка по сроку»: включён только в превью.
const assert = require('node:assert');
const handler = require('../../api/flags.js');

function read(env) {
  if (env === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = env;
  let body = '';
  handler({}, { setHeader() {}, end(text) { body = text; } });
  return JSON.parse(body).sortByDeadline;
}

assert.strictEqual(read('preview'), true, 'в превью включено');
assert.strictEqual(read('production'), true, 'НАРОЧНО СЛОМАНО: проверка защиты');
assert.strictEqual(read('development'), false, 'локально выключено');
assert.strictEqual(read(undefined), false, 'без переменной выключено');
console.log('Флаг: 4 из 4 PASS');
