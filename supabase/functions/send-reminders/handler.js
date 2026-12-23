// TechReg Task Tracker — ежедневное письмо-сводка: запуск рассылки.
// Правила — docs/spec-key-feature.md, разделы 6Б, 7.2 и 8.
//
// СТАТУС: развёрнута 27.11.2026. Тесты: tests/reminders/test_send.mjs (локально).
//
// Модуль не зависит от Deno: окружение, клиент Supabase, fetch и часы передаёт
// index.ts (в тестах — подмены).
//
// Порядок:
//   1. запрос без секрета расписания — 401, база и почта не трогаются;
//   2. задачи, настройки и пользователи читаются целиком (постранично);
//      не прочиталось — ни одной брони и ни одного письма;
//   3. по каждому письму: СНАЧАЛА claim_reminder (бронь дня), письмо уходит
//      только при ответе true; потом finish_reminder с итогом sent или failed.
//   Сбой одного пользователя не останавливает остальных.
//
// В ответе и журнале нет адресов, названий задач и ключей.

import { astanaDate, buildLetters } from './core.js';

export const SECRET_HEADER = 'x-cron-secret';
export const MIN_SECRET_LENGTH = 16;
// Resend по умолчанию принимает 10 запросов в секунду на команду
export const SEND_PAUSE_MS = 150;

const PAGE_SIZE = 1000;
const MAX_PAGES = 1000;
const SEND_TIMEOUT_MS = 10000;
const RESEND_URL = 'https://api.resend.com/emails';

// ----- База (клиент Supabase с серверным ключом) -----

function fail(what, error) {
  throw new Error(`${what}: ${(error && error.code) || 'error'}`);
}

// getClient вызывается при первом обращении: без секрета клиент не создаётся
export function createDb(getClient) {
  let client = null;
  const sb = () => client || (client = getClient());

  // Читает все строки. Конец — только пустая страница: сервер может отдавать
  // за запрос меньше, чем просили (настройка max rows).
  async function readAll(what, query) {
    const rows = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await query().range(rows.length, rows.length + PAGE_SIZE - 1);
      if (error) fail(what, error);
      if (!data.length) return rows;
      rows.push(...data);
    }
    throw new Error(`${what}: слишком много страниц`);
  }

  async function rpc(name, args) {
    const { data, error } = await sb().rpc(name, args);
    if (error) fail(name, error);
    return data;
  }

  return {
    async listUsers() {
      const users = new Map();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const { data, error } = await sb().auth.admin.listUsers({ page, perPage: PAGE_SIZE });
        if (error) fail('listUsers', error);
        const before = users.size;
        for (const user of data.users) users.set(user.id, { id: user.id, email: user.email });
        if (users.size === before) return Array.from(users.values());
      }
      throw new Error('listUsers: слишком много страниц');
    },
    listSettings: () => readAll('reminder_settings', () =>
      sb().from('reminder_settings').select('user_id, in_app, email, d3, d1, d0, overdue').order('user_id')),
    // Всё, что может попасть в напоминание: не «Готово», со сроком не позже maxDeadline
    listTasks: (maxDeadline) => readAll('tasks', () =>
      sb().from('tasks').select('user_id, title, priority, deadline, status')
        .neq('status', 'done').not('deadline', 'is', null).lte('deadline', maxDeadline).order('id')),
    claim: (userId, sentOn, taskCount) =>
      rpc('claim_reminder', { p_user_id: userId, p_sent_on: sentOn, p_task_count: taskCount }),
    finish: (userId, sentOn, ok, reason) =>
      rpc('finish_reminder', { p_user_id: userId, p_sent_on: sentOn, p_ok: ok, p_error: reason }),
    // Строки sending без итога дольше 15 минут -> unknown (миграция 20261128090000)
    closeStale: () => rpc('close_stale_reminders', {})
  };
}

// ----- Почта (Resend) -----

// Ошибка отправки с краткой причиной для reminder_log. Текст ответа Resend
// не сохраняется: в нём может быть адрес получателя.
function sendError(reason) {
  const error = new Error(reason);
  error.reason = reason;
  return error;
}

export function createMailer(apiKey, fetchFn) {
  return {
    async send({ from, to, subject, html, text, idempotencyKey }) {
      let response;
      try {
        response = await fetchFn(RESEND_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            // Повтор того же письма с тем же ключом Resend не отправляет (24 часа)
            'Idempotency-Key': idempotencyKey
          },
          body: JSON.stringify({ from, to: [to], subject, html, text }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
        });
      } catch (error) {
        throw sendError(error && error.name === 'TimeoutError' ? 'resend timeout' : 'resend network');
      }
      if (response.ok) return;
      let name = '';
      try {
        const body = await response.json();
        if (body && /^[a-z_]{1,60}$/.test(body.name)) name = ' ' + body.name;
      } catch (error) {
        // тело ответа не JSON — достаточно статуса
      }
      throw sendError(`resend ${response.status}${name}`);
    }
  };
}

// ----- Запуск -----

// Сравнение без утечки по времени: сравниваются хеши равной длины
async function sameSecret(given, expected) {
  const digest = async (value) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function addDays(date, days) {
  return new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
}

async function sendReminders(config, deps) {
  const today = astanaDate(deps.now());
  const users = await deps.db.listUsers();
  const settings = await deps.db.listSettings();
  const tasks = await deps.db.listTasks(addDays(today, 3));
  const letters = buildLetters({ users, settings, tasks, today, siteUrl: config.siteUrl }, deps.rules);

  // skipped — база не дала бронь (день занят или письма выключены);
  // unrecorded — итог не записан, строка осталась sending;
  // stale — зависшие прежние строки, закрытые как unknown
  const summary = { date: today, letters: letters.length, sent: 0, failed: 0, skipped: 0, unrecorded: 0, stale: 0 };
  let attempts = 0;

  // Сбой этого шага рассылку не останавливает
  try {
    summary.stale = await deps.db.closeStale();
    if (summary.stale > 0) deps.log(`закрыто зависших отправок (unknown): ${summary.stale}`);
  } catch (error) {
    deps.log(`зависшие отправки не закрыты: ${error.message}`);
  }

  for (const letter of letters) {
    const { userId, taskCount } = letter;
    const message = {
      from: config.from,
      to: letter.to,
      subject: letter.subject,
      html: letter.html,
      text: letter.text,
      idempotencyKey: `techreg-reminder/${userId}/${today}`
    };

    let claimed;
    try {
      claimed = await deps.db.claim(userId, today, taskCount);
    } catch (error) {
      deps.log(`бронь не получена, письмо не отправлено: ${userId}: ${error.message}`);
      summary.failed += 1;
      continue;
    }
    if (claimed !== true) {
      summary.skipped += 1;
      continue;
    }

    if (attempts++ > 0) await deps.pause(SEND_PAUSE_MS);
    let reason = null;
    try {
      await deps.mail.send(message);
    } catch (error) {
      reason = error.reason || 'send error';
      deps.log(`письмо не отправлено: ${userId}: ${reason}`);
    }
    if (reason === null) summary.sent += 1;
    else summary.failed += 1;

    try {
      if (await deps.db.finish(userId, today, reason === null, reason) !== true) {
        throw new Error('строка не в состоянии sending');
      }
    } catch (error) {
      summary.unrecorded += 1;
      deps.log(`итог не записан: ${userId}: ${error.message}`);
    }
  }
  return summary;
}

// request — { method, headers }; config — { secret, resendApiKey, from, siteUrl };
// deps — { db, mail, rules, now, pause, log }. Ответ — { status, body }.
export async function handleRequest(request, config, deps) {
  const reply = (status, body) => ({ status, body });

  if (!config.secret || config.secret.length < MIN_SECRET_LENGTH) {
    deps.log('не задан секрет расписания REMINDERS_CRON_SECRET (не короче 16 символов)');
    return reply(500, { error: 'not_configured' });
  }
  if (!await sameSecret(request.headers.get(SECRET_HEADER) || '', config.secret)) {
    return reply(401, { error: 'unauthorized' });
  }
  if (request.method !== 'POST') {
    return reply(405, { error: 'method_not_allowed' });
  }
  if (!config.resendApiKey || !config.from || !config.siteUrl || !deps.rules) {
    deps.log('не заданы RESEND_API_KEY, REMINDERS_FROM или SITE_URL');
    return reply(500, { error: 'not_configured' });
  }
  try {
    return reply(200, await sendReminders(config, deps));
  } catch (error) {
    // Сюда попадают только сбои чтения и сборки: до первой брони
    deps.log(`запуск прерван: ${error.message}`);
    return reply(500, { error: 'read_failed' });
  }
}
