// TechReg Task Tracker — Supabase Edge Function «send-reminders»:
// ежедневное письмо-сводка о сроках.
//
// СТАТУС: развёрнута 27.11.2026; пробный запуск в рабочем проекте прошёл.
// Локальные тесты: tests/reminders/test_send.mjs. Развёртывание — только по
// решению владельца, после миграций 20261125090000, 20261125090100 и
// 20261127090000.
//
// Запуск: POST https://<project-ref>.supabase.co/functions/v1/send-reminders
// с заголовком x-cron-secret. Проверка JWT выключена (supabase/config.toml):
// вместо неё — секрет расписания.
//
// Секреты задаются только в Supabase (Edge Functions -> Secrets), не в репозитории:
//   REMINDERS_CRON_SECRET — секрет расписания, случайная строка не короче 16 символов;
//   RESEND_API_KEY        — ключ почтового сервиса Resend;
//   REMINDERS_FROM        — необязательно: отправитель; без своего домена — тестовый
//                           адрес Resend, письма доходят только владельцу аккаунта Resend;
//   SITE_URL              — необязательно: адрес сайта для ссылок в письме.
// SUPABASE_URL и серверный ключ Supabase передаёт функции сам. Серверный ключ
// используется только здесь; в браузер он не попадает.
//
// Письма собирает core.js, порядок рассылки — handler.js. reminders.js — точная
// копия файла из корня проекта (те же правила, что на странице).
//
// Файл намеренно без аннотаций типов, как whatsapp-webhook.

import { createClient } from 'npm:@supabase/supabase-js@2.118.0';
import './reminders.js';
import { createDb, createMailer, handleRequest } from './handler.js';

const env = (name) => Deno.env.get(name) || '';

// Новый секретный ключ проекта, иначе прежний service_role
function serverKey() {
  try {
    const keys = JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}');
    if (keys.default) return keys.default;
  } catch (error) {
    console.warn('send-reminders: SUPABASE_SECRET_KEYS не читается');
  }
  return env('SUPABASE_SERVICE_ROLE_KEY');
}

Deno.serve(async (req) => {
  const config = {
    secret: env('REMINDERS_CRON_SECRET'),
    resendApiKey: env('RESEND_API_KEY'),
    from: env('REMINDERS_FROM') || 'TechReg <onboarding@resend.dev>',
    siteUrl: env('SITE_URL') || 'https://techreg-task-tracker.vercel.app/'
  };
  const out = await handleRequest({ method: req.method, headers: req.headers }, config, {
    db: createDb(() => createClient(env('SUPABASE_URL'), serverKey(), {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    })),
    mail: createMailer(config.resendApiKey, fetch),
    rules: globalThis.TechRegReminders,
    now: () => new Date(),
    pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.warn('send-reminders:', message)
  });
  // В журнал — только итог: числа и дата
  console.log('send-reminders:', out.status, JSON.stringify(out.body));
  return new Response(JSON.stringify(out.body), {
    status: out.status,
    headers: { 'Content-Type': 'application/json' }
  });
});
