// TechReg Task Tracker — webhook WhatsApp (Twilio): логика без зависимостей.
//
// СТАТУС: проверена только локально (tests/webhook). НЕ развёрнута.
//
// Этот модуль не зависит от Deno и Supabase: он работает и в Deno
// (Supabase Edge Function, index.ts), и в браузере (локальные тесты).
// Внешние действия передаются параметрами (deps):
//   consume(sid, from, body)      — public.consume_whatsapp_code (шаг 1, база);
//   authLinkPhone(userId, phone)  — auth.admin.updateUserById(userId,
//                                   { phone, phone_confirm: true }) (шаг 2, Supabase Auth);
//   finish(sid, ok, error)        — public.finish_whatsapp_link (шаг 3, база);
//   log                           — журнал.
//
// Порядок проверки входящего запроса:
//   1. только POST, только application/x-www-form-urlencoded, тело не больше 16 КБ;
//   2. настройки заданы (Auth Token, публичный URL, Account SID), иначе 500;
//   3. подпись X-Twilio-Signature: HMAC-SHA1(публичный URL + отсортированные
//      пары «имя+значение» POST, ключ — Auth Token), Base64, сравнение без
//      утечки по времени. Неверная/отсутствующая подпись — 403, база не вызывается;
//   4. AccountSid = наш аккаунт (иначе 403);
//   5. только канал WhatsApp: From начинается с «whatsapp:» (иначе сообщение
//      игнорируется), To — наш номер WhatsApp, если он задан;
//   6. consume(MessageSid, From, Body) — код, номер отправителя, срок, повтор,
//      дубли (в том числе номер у другого аккаунта Supabase Auth) проверяет база;
//   6а. на верный код база отвечает "awaiting_consent": привязки нет, webhook
//      сообщает цель операции и частично скрытый email аккаунта и просит
//      ответить ДА или НЕТ отдельным сообщением;
//   7. только при ответе "verified" (получено «ДА»): номер записывается в Supabase Auth
//      пользователю user_id ИЗ ОТВЕТА БАЗЫ (поля запроса для этого не используются),
//      затем finish — база сама сверяет auth.users и только тогда создаёт привязку.
// Ответ — TwiML с коротким текстом для пользователя.

export const MAX_BODY_BYTES = 16 * 1024;

const encoder = new TextEncoder();

// Разбор тела application/x-www-form-urlencoded в список пар.
// Повторяющиеся имена отклоняются: у входящих сообщений WhatsApp их нет,
// а правило их сортировки для подписи в документации Twilio не описано.
export function parseForm(bodyText) {
  const pairs = [];
  const seen = new Set();
  for (const [name, value] of new URLSearchParams(bodyText)) {
    if (seen.has(name)) {
      return { ok: false, error: 'duplicate_param', name: name };
    }
    seen.add(name);
    pairs.push([name, value]);
  }
  return { ok: true, pairs: pairs, params: Object.fromEntries(pairs) };
}

// Строка для подписи: URL + имена и значения POST-параметров, отсортированных
// по имени (регистр учитывается, порядок кодов символов), без разделителей.
export function signatureBase(url, pairs) {
  const sorted = pairs.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let s = url;
  for (const [name, value] of sorted) {
    s += name + value;
  }
  return s;
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export async function computeSignature(authToken, url, pairs) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(authToken),
    { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(signatureBase(url, pairs)));
  return toBase64(mac);
}

// Сравнение строк за время, не зависящее от места первого расхождения
export function safeEqual(a, b) {
  const x = encoder.encode(String(a));
  const y = encoder.encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

export async function isValidSignature(authToken, url, pairs, signature) {
  if (!authToken || !url || !signature) {
    return false;
  }
  const expected = await computeSignature(authToken, url, pairs);
  return safeEqual(expected, signature);
}

// Ответы пользователю в WhatsApp
export const REPLIES = {
  linked: 'Номер подтверждён и привязан к вашему аккаунту TechReg.',
  already_linked: 'Этот номер уже привязан к вашему аккаунту TechReg.',
  taken: 'Этот номер уже привязан к другому аккаунту TechReg. Привязка не выполнена.',
  invalid: 'Код не подошёл. Запросите новый код в приложении и отправьте его с номера, указанного в приложении.',
  used: 'Этот код уже использован. Запросите новый код в приложении.',
  expired: 'Срок действия кода истёк. Запросите новый код в приложении.',
  too_many_attempts: 'Слишком много неверных кодов. Запросите новый код в приложении.',
  auth_phone_differs: 'К вашему аккаунту TechReg уже привязан другой номер для входа. Привязка не выполнена.',
  auth_failed: 'Не удалось завершить привязку номера. Запросите новый код в приложении и попробуйте позже.',
  declined: 'Привязка отменена. Номер не привязан. Если код вам прислал кто-то другой — никому не пересылайте коды TechReg.',
  no_pending: 'Нет запроса на привязку, ожидающего подтверждения. Чтобы привязать номер, получите код в приложении TechReg.',
  consent_expired: 'Время на подтверждение истекло, привязка отменена. Запросите новый код в приложении.',
  session_expired: 'Вход в приложение TechReg завершён, привязка отменена. Войдите снова и запросите новый код.',
  no_code: 'Чтобы привязать номер, отправьте код вида TR-XXXX-XXXX из приложения TechReg.',
  bad_sender: 'Не удалось определить номер отправителя.'
};

// Запрос согласия владельца номера: цель операции и частично скрытый email аккаунта
export function consentRequest(result) {
  const account = result.email_masked ? 'аккаунту TechReg ' + result.email_masked : 'аккаунту TechReg без email';
  return 'Запрос на привязку номера ' + (result.phone_masked || '') + ' к ' + account + '. ' +
    'После привязки по этому номеру можно будет входить в этот аккаунт. ' +
    'Если привязку запросили вы, ответьте ДА. Если нет — ответьте НЕТ: операция будет отменена. ' +
    'Никому не пересылайте коды TechReg.';
}

function xmlEscape(s) {
  return String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

export function twiml(message) {
  const body = message ? '<Message>' + xmlEscape(message) + '</Message>' : '';
  return '<?xml version="1.0" encoding="UTF-8"?><Response>' + body + '</Response>';
}

function reply(status, text, extra) {
  return Object.assign({
    status: status,
    headers: { 'Content-Type': status === 200 ? 'text/xml; charset=utf-8' : 'text/plain; charset=utf-8' },
    body: status === 200 ? twiml(text) : text
  }, extra || {});
}

function header(headers, name) {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const key = Object.keys(headers).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? null : headers[key];
}

const normalizeWa = v => String(v || '').replace(/^whatsapp:/i, '').replace(/[\s()-]/g, '');

// request: { method, headers, bodyText }
// config:  { authToken, publicUrl, accountSid, whatsappNumber? }
// deps:    { consume, authLinkPhone, finish, log? } — см. начало файла
// Возвращает { status, headers, body, outcome } — outcome для журнала и тестов.
export async function handleWebhook(request, config, deps) {
  const log = (deps && deps.log) || (() => {});

  if (request.method !== 'POST') {
    return reply(405, 'Method Not Allowed', { outcome: 'method_not_allowed' });
  }
  const type = String(header(request.headers, 'content-type') || '').toLowerCase();
  if (!type.startsWith('application/x-www-form-urlencoded')) {
    return reply(415, 'Unsupported Media Type', { outcome: 'unsupported_media_type' });
  }
  const bodyText = String(request.bodyText || '');
  if (encoder.encode(bodyText).length > MAX_BODY_BYTES) {
    return reply(413, 'Payload Too Large', { outcome: 'too_large' });
  }
  if (!config || !config.authToken || !config.publicUrl || !config.accountSid) {
    log('whatsapp-webhook: не заданы TWILIO_AUTH_TOKEN, WEBHOOK_PUBLIC_URL или TWILIO_ACCOUNT_SID');
    return reply(500, 'Webhook is not configured', { outcome: 'not_configured' });
  }

  const form = parseForm(bodyText);
  if (!form.ok) {
    return reply(400, 'Bad Request', { outcome: 'bad_form' });
  }

  const signature = header(request.headers, 'x-twilio-signature');
  if (!(await isValidSignature(config.authToken, config.publicUrl, form.pairs, signature))) {
    log('whatsapp-webhook: неверная подпись, запрос отклонён');
    return reply(403, 'Forbidden', { outcome: 'bad_signature' });
  }

  const p = form.params;
  if (p.AccountSid !== config.accountSid) {
    log('whatsapp-webhook: чужой AccountSid, запрос отклонён');
    return reply(403, 'Forbidden', { outcome: 'wrong_account' });
  }
  if (!/^whatsapp:/i.test(p.From || '')) {
    return reply(200, '', { outcome: 'not_whatsapp' });
  }
  if (config.whatsappNumber && normalizeWa(p.To) !== normalizeWa(config.whatsappNumber)) {
    return reply(200, '', { outcome: 'wrong_recipient' });
  }
  if (!p.MessageSid) {
    return reply(400, 'Bad Request', { outcome: 'no_message_sid' });
  }

  let result;
  try {
    result = await deps.consume(p.MessageSid, p.From, p.Body || '');
    if (result && result.status === 'verified') {
      // user_id и номер — только из ответа базы: код был выдан этому пользователю
      // для этого номера. Поля входящего запроса здесь не используются.
      let auth;
      try {
        auth = await deps.authLinkPhone(result.user_id, result.phone);
      } catch (e) {
        log('whatsapp-webhook: ошибка Supabase Auth');
        auth = { ok: false, error: 'auth_error' };
      }
      const authOk = Boolean(auth && auth.ok === true);
      result = await deps.finish(p.MessageSid, authOk, authOk ? null : String((auth && auth.error) || 'auth_error'));
    }
  } catch (e) {
    // Ошибка базы: текст ошибки пользователю не показываем
    log('whatsapp-webhook: ошибка базы: ' + (e && e.message || e));
    return reply(500, 'Internal Error', { outcome: 'db_error' });
  }
  const status = result && result.status;
  const text = status === 'awaiting_consent' ? consentRequest(result) : (REPLIES[status] || REPLIES.invalid);
  return reply(200, text, { outcome: 'consumed:' + status, result: result });
}
