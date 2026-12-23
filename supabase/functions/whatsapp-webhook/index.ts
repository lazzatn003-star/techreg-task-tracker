// TechReg Task Tracker — Supabase Edge Function «whatsapp-webhook».
//
// СТАТУС: НЕ развёрнута. Проверена только локально: tests/webhook
// (браузер с имитацией Deno, REST API и Auth Admin API Supabase, база PGlite).
// Развёртывание — только по отдельному решению владельца, после применения
// миграции supabase/migrations/20261116120000_whatsapp_reverse_verification.sql.
//
// Адрес после развёртывания:
//   https://<project-ref>.supabase.co/functions/v1/whatsapp-webhook
// Twilio не отправляет JWT Supabase, поэтому для функции выключена проверка
// JWT (supabase/config.toml: verify_jwt = false). Вместо неё — подпись Twilio.
//
// Секреты задаются только в Supabase (Edge Functions -> Secrets), не в репозитории:
//   TWILIO_AUTH_TOKEN   — Auth Token аккаунта Twilio (ключ подписи);
//   TWILIO_ACCOUNT_SID  — SID аккаунта Twilio (AC…);
//   WEBHOOK_PUBLIC_URL  — ТОЧНО тот URL, что указан в Twilio (подпись
//                         считается от него; адрес внутри функции может отличаться);
//   TWILIO_WHATSAPP_NUMBER — необязательно: номер, на который пишут (whatsapp:+1415…).
// SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY Supabase передаёт функции сам.
// Ключ service_role используется только здесь, на сервере; в браузер он не попадает.
//
// Файл намеренно без аннотаций типов: тот же текст загружается в
// локальных тестах как обычный JavaScript (импорт supabase-js там подменяется
// той же версией 2.118.0 из tests/regression/vendor).

import { createClient } from 'npm:@supabase/supabase-js@2.118.0';
import { handleWebhook } from './core.js';

const env = (name) => Deno.env.get(name) || '';

// Клиент с ключом service_role: только на сервере, без сохранения сессии
function serviceClient() {
  return createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
}

function rpc(sb, name, args) {
  return sb.rpc(name, args).then(({ data, error }) => {
    if (error) {
      throw new Error('RPC ' + name + ': ' + (error.code || 'error'));
    }
    return data;
  });
}

function deps(getClient) {
  // Клиент создаётся при первом обращении к Supabase (после проверки подписи и настроек)
  let client = null;
  const sbLazy = () => client || (client = getClient());
  const sb = {
    rpc: (name, args) => sbLazy().rpc(name, args),
    auth: { admin: { updateUserById: (id, attrs) => sbLazy().auth.admin.updateUserById(id, attrs) } }
  };
  return {
    // Шаг 1: проверка сообщения в базе
    consume: (messageSid, from, body) =>
      rpc(sb, 'consume_whatsapp_code', { p_message_sid: messageSid, p_from: from, p_body: body }),
    // Шаг 2: номер — способ входа ТОГО ЖЕ пользователя Supabase Auth.
    // userId и phone приходят только из ответа базы (шаг 1), не из запроса Twilio.
    authLinkPhone: async (userId, phone) => {
      const { data, error } = await sb.auth.admin.updateUserById(userId, { phone: phone, phone_confirm: true });
      if (error) {
        const exists = error.code === 'phone_exists' || /already.*registered|phone.*exists/i.test(error.message || '');
        return { ok: false, error: exists ? 'phone_exists' : 'auth_error' };
      }
      const user = data && data.user;
      const digits = String(phone).replace(/^\+/, '');
      if (!user || user.id !== userId || String(user.phone || '').replace(/^\+/, '') !== digits) {
        return { ok: false, error: 'auth_error' };
      }
      return { ok: true };
    },
    // Шаг 3: база сама сверяет auth.users и только тогда создаёт привязку
    finish: (messageSid, ok, error) =>
      rpc(sb, 'finish_whatsapp_link', { p_message_sid: messageSid, p_auth_ok: ok, p_auth_error: error }),
    log: (m) => console.warn(m)
  };
}

Deno.serve(async (req) => {
  const out = await handleWebhook(
    { method: req.method, headers: req.headers, bodyText: req.method === 'POST' ? await req.text() : '' },
    {
      authToken: env('TWILIO_AUTH_TOKEN'),
      accountSid: env('TWILIO_ACCOUNT_SID'),
      publicUrl: env('WEBHOOK_PUBLIC_URL'),
      whatsappNumber: env('TWILIO_WHATSAPP_NUMBER')
    },
    deps(serviceClient)
  );
  // В журнал — только итог, без текста сообщения, номера и user_id
  console.log('whatsapp-webhook:', out.status, out.outcome);
  return new Response(out.body, { status: out.status, headers: out.headers });
});
