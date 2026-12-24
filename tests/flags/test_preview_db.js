// Превью не подключается к рабочей базе, рабочий сайт и локальный запуск — подключаются.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = fs.readFileSync(path.join(__dirname, '../../config.js'), 'utf8');

function connected(hostname) {
  const context = { window: {} };
  if (hostname !== undefined) context.location = { hostname };
  vm.runInNewContext(code, context);
  const config = context.window.TECHREG_CONFIG;
  return Boolean(config.supabaseUrl && config.supabasePublishableKey);
}

assert.strictEqual(connected('techreg-task-tracker.vercel.app'), true, 'рабочий сайт');
assert.strictEqual(connected('localhost'), true, 'локально');
assert.strictEqual(connected(undefined), true, 'сервер /api/health');
assert.strictEqual(connected('techreg-task-tracker-git-feature-x-lazzatn003-9984.vercel.app'), false, 'превью ветки');
assert.strictEqual(connected('techreg-task-tracker-abc123-lazzatn003-9984.vercel.app'), false, 'превью сборки');
console.log('Превью без рабочей базы: 5 из 5 PASS');
