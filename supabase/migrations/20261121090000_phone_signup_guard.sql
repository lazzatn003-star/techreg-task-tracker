-- =====================================================
-- TechReg Task Tracker — запрет отдельного аккаунта «только по телефону»
-- HARD №18, тест 3: телефон — дополнительный способ входа СУЩЕСТВУЮЩЕГО
-- пользователя, а не новый аккаунт.
--
-- Как телефон попадает в аккаунт (Supabase Auth, без собственных таблиц):
--   1. пользователь вошёл по email или Google;
--   2. updateUser({ phone }) — Supabase шлёт SMS, номер лежит в
--      auth.users.phone_change и способом входа НЕ является;
--   3. verifyOtp({ type: 'phone_change' }) с верным кодом — номер становится
--      auth.users.phone того же user.id, появляется identity «phone».
--   Вход по номеру: signInWithOtp({ phone, shouldCreateUser: false }).
--
-- Чего не хватало: shouldCreateUser: false задаёт только приложение.
-- Прямой запрос к /auth/v1/otp с create_user: true (publishable key виден
-- всем) создал бы второго пользователя с этим номером — дубликат человека
-- без его задач. Эта функция — хук Supabase Auth «Before User Created»:
-- сервер отклоняет создание пользователя без email (только телефон).
-- Регистрация по email (Magic Link) и через Google не меняется.
--
-- Включение (владелец, один раз): Authentication → Hooks → Before User Created
--   → Postgres function → public.hook_before_user_created.
-- Миграция не трогает существующие таблицы, пользователей и задачи.
-- =====================================================

begin;

create or replace function public.hook_before_user_created(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_email text := btrim(coalesce(event -> 'user' ->> 'email', ''));
begin
  if v_email = '' then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 403,
      'message', 'Регистрация только по номеру телефона запрещена. Войдите по email или Google и привяжите телефон в аккаунте.'
    ));
  end if;
  return '{}'::jsonb;
end;
$$;

comment on function public.hook_before_user_created(jsonb) is
  'TechReg: хук Supabase Auth Before User Created — новый пользователь только с email (Magic Link или Google); телефон привязывается к существующему аккаунту';

-- Вызывать может только Supabase Auth
revoke execute on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;

commit;

-- Откат:
--   1) Authentication → Hooks → Before User Created → выключить;
--   2) drop function if exists public.hook_before_user_created(jsonb);
