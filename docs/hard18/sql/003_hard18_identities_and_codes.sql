-- =====================================================
-- HARD №18 — тестовая миграция 3 (ИЗОЛИРОВАННАЯ), вариант «В».
--
-- Статус: проверяется только в локальной тестовой среде (PGlite).
-- К рабочей базе Supabase НЕ применялась.
--
-- ВАЖНО: это собственная серверная проверка в PostgreSQL, а НЕ
-- механизм Supabase Auth. В рабочем приложении вход по коду и
-- привязку способов входа выполняет Supabase Auth; здесь те же
-- правила реализованы и проверяются в базе. Отправка кодов (SMS,
-- письма) не реализована: коды попадают в закрытую таблицу
-- app_private.outbox, откуда их должна забирать серверная функция
-- отправки (в тестах её роль играет администратор базы).
--
-- Правила:
--   * код хранится только в виде хеша (SHA-256 с уникальной солью);
--   * код одноразовый, действует 10 минут, не больше 5 неверных попыток;
--   * частота запросов ограничена на сервере (ошибка PT429 = HTTP 429):
--     повторная отправка на тот же адрес — не раньше чем через 60 секунд,
--     не больше 10 запросов в час на пользователя и 5 в час на один адрес
--     (защита от расходов на SMS и от рассылки на чужой номер);
--   * код подтверждает только тот email/телефон и того пользователя,
--     для которых выдан; новый запрос делает прежний код недействительным;
--   * способ входа привязывается к пользователю только после
--     подтверждения (код, подтверждённая почта, подтверждённый Google);
--   * один email/телефон/аккаунт Google — только у одного пользователя;
--   * напрямую записать привязку из браузера нельзя (нет прав на таблицу).
-- =====================================================

begin;

-- Закрытая схема: не доступна ролям anon и authenticated
create schema app_private;
revoke all on schema app_private from public;

-- ----- 1. Привязанные (подтверждённые) способы входа -----
create table public.user_identities (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null references auth.users (id) on delete cascade,
  provider    text        not null
                          constraint user_identities_provider_valid
                          check (provider in ('email', 'phone', 'google')),
  identifier  text        not null,
  verified_at timestamptz not null,
  created_at  timestamptz not null default now(),
  -- email / телефон / аккаунт Google принадлежит только одному пользователю
  constraint user_identities_provider_identifier_key unique (provider, identifier)
);

alter table public.user_identities enable row level security;
revoke all on table public.user_identities from anon;
revoke all on table public.user_identities from authenticated;
-- Только чтение своих привязок; записывают только серверные функции ниже
grant select on table public.user_identities to authenticated;
create policy "user_identities_select_own" on public.user_identities for select
  to authenticated using ((select auth.uid()) = user_id);

-- ----- 2. Одноразовые коды (закрытая схема) -----
create table app_private.verification_codes (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null references auth.users (id) on delete cascade,
  channel     text        not null check (channel in ('email', 'phone')),
  target      text        not null,
  code_hash   text        not null,
  attempts    integer     not null default 0,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  created_at  timestamptz not null default clock_timestamp()
);
create index verification_codes_lookup_idx
  on app_private.verification_codes (user_id, channel, target, created_at desc);

-- Очередь отправки: коды забирает серверная функция отправки SMS/писем
-- (не реализована). Доступа из браузера нет.
create table app_private.outbox (
  id         uuid        primary key default gen_random_uuid(),
  channel    text        not null,
  target     text        not null,
  code       text        not null,
  created_at timestamptz not null default clock_timestamp()
);

-- ----- 3. Вспомогательные функции -----
create function app_private.normalize_target(p_channel text, p_target text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text;
begin
  if p_channel = 'email' then
    v := lower(btrim(coalesce(p_target, '')));
    if v !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      raise exception 'Некорректный email' using errcode = '22023';
    end if;
    return v;
  elsif p_channel = 'phone' then
    v := regexp_replace(coalesce(p_target, ''), '[\s()-]', '', 'g');
    if v !~ '^\+[1-9][0-9]{7,14}$' then
      raise exception 'Некорректный номер телефона (нужен формат +79991234567)' using errcode = '22023';
    end if;
    return v;
  end if;
  raise exception 'Неизвестный способ подтверждения' using errcode = '22023';
end;
$$;

create function app_private.hash_code(p_code text, p_salt uuid)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(coalesce(p_code, '') || ':' || p_salt::text, 'UTF8')), 'hex')
$$;

-- 6-значный код из криптографически стойкого генератора (gen_random_uuid)
create function app_private.new_code()
returns text
language sql
volatile
set search_path = ''
as $$
  select lpad((abs(('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))::bit(32)::bigint) % 1000000)::text, 6, '0')
$$;

-- ----- 4. Запрос кода -----
-- Возвращает только id запроса; сам код в ответ НЕ попадает.
-- Превышение лимита частоты — исключение с кодом PT429 (PostgREST отдаёт HTTP 429),
-- в hint — какой лимит сработал: resend_cooldown, user_hourly_limit, target_hourly_limit.
create function public.request_contact_code(p_channel text, p_target text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_target  text;
  v_code    text;
  v_id      uuid := gen_random_uuid();
  v_last    timestamptz;
begin
  if v_user_id is null then
    raise exception 'Нужен вход в аккаунт' using errcode = '42501';
  end if;
  v_target := app_private.normalize_target(p_channel, p_target);

  -- Ограничение частоты запросов. Блокировки сериализуют параллельные
  -- запросы одного пользователя и одного адреса (порядок всегда
  -- пользователь -> адрес, поэтому взаимной блокировки нет).
  perform pg_advisory_xact_lock(hashtextextended('code-user:' || v_user_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('code-target:' || p_channel || ':' || v_target, 0));

  select max(c.created_at) into v_last
    from app_private.verification_codes c
   where c.user_id = v_user_id and c.channel = p_channel and c.target = v_target;
  if v_last is not null and v_last > clock_timestamp() - interval '60 seconds' then
    raise exception 'Повторно запросить код можно через % с',
      ceil(extract(epoch from (v_last + interval '60 seconds' - clock_timestamp())))::int
      using errcode = 'PT429', hint = 'resend_cooldown';
  end if;

  if (select count(*) from app_private.verification_codes c
       where c.user_id = v_user_id
         and c.created_at > clock_timestamp() - interval '1 hour') >= 10 then
    raise exception 'Слишком много запросов кода: не больше 10 в час'
      using errcode = 'PT429', hint = 'user_hourly_limit';
  end if;

  if (select count(*) from app_private.verification_codes c
       where c.channel = p_channel and c.target = v_target
         and c.created_at > clock_timestamp() - interval '1 hour') >= 5 then
    raise exception 'Слишком много запросов кода для этого адреса: не больше 5 в час'
      using errcode = 'PT429', hint = 'target_hourly_limit';
  end if;
  -- (конец ограничения частоты)

  v_code := app_private.new_code();

  insert into app_private.verification_codes (id, user_id, channel, target, code_hash, expires_at)
  values (v_id, v_user_id, p_channel, v_target, app_private.hash_code(v_code, v_id),
          now() + interval '10 minutes');

  insert into app_private.outbox (channel, target, code) values (p_channel, v_target, v_code);

  -- (способ входа НЕ привязывается до подтверждения кода)
  return v_id;
end;
$$;

-- ----- 5. Проверка кода и привязка -----
-- Возвращает {"status": ...}:
--   verified — код верный, способ входа привязан к пользователю;
--   invalid — неверный код / нет запроса для этого адреса и пользователя;
--   used — код уже использован; expired — срок истёк;
--   too_many_attempts — исчерпаны попытки; taken — адрес уже у другого пользователя.
create function public.verify_contact_code(p_channel text, p_target text, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_target  text;
  v_row     app_private.verification_codes%rowtype;
  v_rows    integer;
  v_owner   uuid;
begin
  if v_user_id is null then
    raise exception 'Нужен вход в аккаунт' using errcode = '42501';
  end if;
  v_target := app_private.normalize_target(p_channel, p_target);

  -- Последний выданный код именно этому пользователю и именно для этого адреса
  select * into v_row
    from app_private.verification_codes c
   where c.user_id = v_user_id
     and c.channel = p_channel
     and c.target = v_target
   order by c.created_at desc
   limit 1
   for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_row.consumed_at is not null then
    return jsonb_build_object('status', 'used');
  end if;

  if now() >= v_row.expires_at then
    return jsonb_build_object('status', 'expired');
  end if;

  if v_row.attempts >= 5 then
    return jsonb_build_object('status', 'too_many_attempts');
  end if;

  if v_row.code_hash <> app_private.hash_code(p_code, v_row.id) then
    update app_private.verification_codes set attempts = attempts + 1 where id = v_row.id;
    return jsonb_build_object('status', 'invalid', 'attempts_left', greatest(0, 4 - v_row.attempts));
  end if;

  update app_private.verification_codes set consumed_at = now() where id = v_row.id;

  insert into public.user_identities (user_id, provider, identifier, verified_at)
  values (v_user_id, p_channel, v_target, now())
  on conflict (provider, identifier) do nothing;
  get diagnostics v_rows = row_count;

  if v_rows = 0 then
    select ui.user_id into v_owner from public.user_identities ui
     where ui.provider = p_channel and ui.identifier = v_target;
    if v_owner is distinct from v_user_id then
      return jsonb_build_object('status', 'taken');
    end if;
  end if;
  return jsonb_build_object('status', 'verified');
end;
$$;

-- ----- 6. Привязка способов, подтверждённых Supabase Auth -----
-- Email — только если почта подтверждена (email_confirmed_at);
-- Google — только если провайдер подтвердил почту (email_verified = true).
create function public.sync_verified_identities()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_linked  integer := 0;
  v_rows    integer;
begin
  if v_user_id is null then
    raise exception 'Нужен вход в аккаунт' using errcode = '42501';
  end if;

  insert into public.user_identities (user_id, provider, identifier, verified_at)
  select u.id, 'email', lower(u.email), u.email_confirmed_at
    from auth.users u
   where u.id = v_user_id
     and u.email is not null
     and u.email_confirmed_at is not null
  on conflict (provider, identifier) do nothing;
  get diagnostics v_rows = row_count;
  v_linked := v_linked + v_rows;

  insert into public.user_identities (user_id, provider, identifier, verified_at)
  select i.user_id, 'google', i.provider_id, now()
    from auth.identities i
   where i.user_id = v_user_id
     and i.provider = 'google'
     and (i.identity_data ->> 'email_verified')::boolean is true
  on conflict (provider, identifier) do nothing;
  get diagnostics v_rows = row_count;
  v_linked := v_linked + v_rows;

  return jsonb_build_object('linked', v_linked);
end;
$$;

revoke execute on function public.request_contact_code(text, text) from public, anon;
revoke execute on function public.verify_contact_code(text, text, text) from public, anon;
revoke execute on function public.sync_verified_identities() from public, anon;
grant execute on function public.request_contact_code(text, text) to authenticated;
grant execute on function public.verify_contact_code(text, text, text) to authenticated;
grant execute on function public.sync_verified_identities() to authenticated;

commit;

-- =====================================================
-- Откат (вручную):
--   begin;
--   drop function if exists public.sync_verified_identities();
--   drop function if exists public.verify_contact_code(text, text, text);
--   drop function if exists public.request_contact_code(text, text);
--   drop table if exists public.user_identities;
--   drop schema if exists app_private cascade;
--   commit;
-- =====================================================
