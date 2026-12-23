-- =====================================================
-- TechReg Task Tracker — обратная проверка телефона через WhatsApp
--
-- СТАТУС: НЕ ПРИМЕНЕНА к рабочей базе (проект gxqpululgxyvisccxilp).
-- Проверена только локально: PGlite + имитация окружения Supabase
-- (docs/hard18/tests/test5_whatsapp.js). Применять только после
-- отдельного решения владельца. Webhook (Supabase Edge Function) в
-- этой миграции НЕ создаётся.
--
-- Схема («обратная» проверка — пользователь сам пишет в WhatsApp):
--   1. Пользователь вошёл в аккаунт и указал номер. Приложение
--      вызывает request_whatsapp_code(номер) и получает код вида
--      TR-XXXX-XXXX. В базе хранится только хеш кода.
--   2. Пользователь отправляет код в WhatsApp на номер Twilio.
--   3. Webhook проверяет подпись Twilio (X-Twilio-Signature) и
--      вызывает consume_whatsapp_code(MessageSid, From, Body) ролью
--      service_role. Браузер вызвать эту функцию не может.
--   4. consume_whatsapp_code (сообщение с кодом) проверяет: номер
--      отправителя = номер, для которого выдан код; код верный, не истёк,
--      не использован, не заменён новым; не исчерпаны попытки; сессия, в
--      которой запрошен код, действует; номер не принадлежит другому
--      аккаунту (whatsapp_links и auth.users). Код помечается использованным.
--      ПРИВЯЗКИ НЕТ: создаётся запрос согласия (5 минут), ответ webhook —
--      цель операции и частично скрытый email аккаунта ("awaiting_consent").
--   4а. Владелец номера ОТДЕЛЬНЫМ сообщением отвечает «ДА» (или «НЕТ» —
--      операция отменяется). Только на «ДА» с того же номера, пока запрос
--      согласия действует и сессия жива, после повторной проверки
--      конфликтов возвращается "verified" с user_id и номером ИЗ БАЗЫ.
--   5. Webhook вызывает auth.admin.updateUserById(user_id из базы,
--      { phone, phone_confirm: true }) — номер становится способом входа
--      того же пользователя Supabase Auth.
--   6. finish_whatsapp_link(MessageSid, успех, ошибка) — запись в
--      whatsapp_links появляется только если в auth.users у ЭТОГО
--      пользователя действительно подтверждён этот номер (база не верит
--      webhook на слово). При ошибке Auth привязки нет.
--
-- Правила:
--   * код одноразовый, действует 10 минут, 5 неверных попыток на номер
--     отправителя, новый запрос делает прежний код недействительным;
--   * повторная доставка того же сообщения (тот же MessageSid) не
--     выполняет действие второй раз, возвращает прежний результат;
--   * номер принадлежит только одному пользователю (unique), у
--     пользователя один номер WhatsApp (primary key user_id);
--   * миграция не изменяет auth.users; номер в Supabase Auth записывает
--     только webhook через Admin API, и только существующему пользователю,
--     которому выдан код; новые пользователи не создаются; если у
--     пользователя в Auth уже другой номер — он не заменяется молча;
--   * частота запросов кода: 60 с между запросами, 10 в час на
--     пользователя, 5 в час на номер (ошибка PT429 = HTTP 429);
--   * код выдаётся только в действующей сессии (session_id из JWT есть в
--     auth.sessions и не истёк); после выхода из аккаунта подтверждение
--     не проходит;
--   * отвязка: unlink_whatsapp() — только сам пользователь в действующей
--     сессии; одной транзакцией удаляет привязку и номер как способ входа в
--     Supabase Auth (auth.users.phone, identity «phone»); отказ, если номер —
--     единственный способ входа (нет подтверждённого email);
--   * срок хранения: коды и запросы согласия — 24 часа, журнал сообщений
--     (номера отправителей) — 7 дней; очистка выполняется автоматически
--     при каждом вызове функций (whatsapp_private.purge_expired), по
--     желанию — ещё и по расписанию pg_cron (см. docs/whatsapp-deployment-plan.md).
--
-- ОСТАТОЧНЫЙ РИСК: согласие защищает от привязки «по одному коду», но не
-- от социальной инженерии — владельца номера можно уговорить ответить
-- «ДА». Ответ WhatsApp называет цель и аккаунт, это снижает, но не
-- исключает риск.
--
-- Зависит только от auth.users, auth.identities, auth.sessions и auth.jwt()
-- (есть в Supabase; у роли postgres есть UPDATE auth.users и DELETE
-- auth.identities — проверено через MCP 16.11.2026). Не зависит от
-- миграции 20261116090000 и от тестовой миграции HARD №18 003.
-- Существующие таблицы и данные не меняются.
-- =====================================================

begin;

-- Закрытая схема: нет доступа у anon и authenticated
create schema whatsapp_private;
revoke all on schema whatsapp_private from public;

-- ----- 1. Выданные коды -----
create table whatsapp_private.codes (
  id            uuid        primary key default gen_random_uuid(),
  user_id       uuid        not null references auth.users (id) on delete cascade,
  phone         text        not null,          -- ожидаемый номер отправителя, формат +79991234567
  code_hash     text        not null,          -- sha256(код:id), сам код не хранится
  attempts      integer     not null default 0,
  expires_at    timestamptz not null,
  consumed_at   timestamptz,
  superseded_at timestamptz,                   -- заменён более новым запросом
  session_id    uuid        not null,          -- сессия Supabase Auth, в которой запрошен код
  created_at    timestamptz not null default clock_timestamp()
);
create index whatsapp_codes_phone_idx on whatsapp_private.codes (phone, created_at desc);
create index whatsapp_codes_user_idx on whatsapp_private.codes (user_id, created_at desc);

-- ----- 1а. Запросы согласия владельца номера -----
-- Создаётся после верного кода; привязка возможна только после ответа «ДА».
create table whatsapp_private.consents (
  id            uuid        primary key default gen_random_uuid(),
  code_id       uuid        not null references whatsapp_private.codes (id) on delete cascade,
  user_id       uuid        not null references auth.users (id) on delete cascade,
  phone         text        not null,
  session_id    uuid        not null,
  email_masked  text,
  expires_at    timestamptz not null,
  decided_at    timestamptz,
  decision      text        check (decision in ('accepted', 'declined', 'expired', 'superseded', 'rejected', 'session_expired')),
  created_at    timestamptz not null default clock_timestamp()
);
create index whatsapp_consents_phone_idx on whatsapp_private.consents (phone, created_at desc);

-- ----- 2. Полученные сообщения (защита от повторной доставки) -----
create table whatsapp_private.inbound_messages (
  message_sid text        primary key,
  from_phone  text,
  result      jsonb       not null,
  user_id     uuid,                            -- для незавершённой привязки (из кода, не из запроса)
  phone       text,
  finished_at timestamptz,                     -- null — привязка начата, ждёт Supabase Auth
  received_at timestamptz not null default clock_timestamp()
);
create index whatsapp_inbound_received_idx on whatsapp_private.inbound_messages (received_at);

-- ----- 3. Привязанные номера WhatsApp -----
create table public.whatsapp_links (
  user_id     uuid        primary key references auth.users (id) on delete cascade,
  phone       text        not null constraint whatsapp_links_phone_key unique,
  verified_at timestamptz not null,
  message_sid text        not null
);
comment on table public.whatsapp_links is 'Номера WhatsApp, подтверждённые сообщением с одноразовым кодом';

alter table public.whatsapp_links enable row level security;
revoke all on table public.whatsapp_links from anon;
revoke all on table public.whatsapp_links from authenticated;
-- Только чтение своей привязки; записывает только consume_whatsapp_code
grant select on table public.whatsapp_links to authenticated;
create policy "whatsapp_links_select_own" on public.whatsapp_links for select
  to authenticated using ((select auth.uid()) = user_id);

-- ----- 4. Вспомогательные функции -----
-- Номер в формате +79991234567; «whatsapp:» в начале (так его передаёт Twilio) отбрасывается.
-- Некорректный номер -> null.
create function whatsapp_private.normalize_phone(p text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text;
begin
  v := regexp_replace(coalesce(p, ''), '^\s*whatsapp:', '', 'i');
  v := regexp_replace(v, '[\s()-]', '', 'g');
  if v !~ '^\+[1-9][0-9]{7,14}$' then
    return null;
  end if;
  return v;
end;
$$;

create function whatsapp_private.hash_code(p_code text, p_salt uuid)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(upper(coalesce(p_code, '')) || ':' || p_salt::text, 'UTF8')), 'hex')
$$;

-- Код TR-XXXX-XXXX: 8 знаков из 32 (без 0/O, 1/I), 40 бит случайности.
-- Источник — gen_random_uuid() (криптографически стойкий генератор);
-- берутся только полностью случайные байты UUID v4 (0–5, 10–11).
create function whatsapp_private.new_code()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes    bytea := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
  v_pos      constant int[] := array[0, 1, 2, 3, 4, 5, 10, 11];
  v_out      text := '';
  i          int;
begin
  foreach i in array v_pos loop
    v_out := v_out || substr(v_alphabet, get_byte(v_bytes, i) % 32 + 1, 1);
  end loop;
  return 'TR-' || substr(v_out, 1, 4) || '-' || substr(v_out, 5, 4);
end;
$$;

-- Конфликт номера: 'taken' — номер у другого пользователя (привязка WhatsApp
-- или способ входа Supabase Auth); 'auth_phone_differs' — у этого пользователя
-- в Auth уже другой номер (молча не заменяем); null — конфликта нет.
create function whatsapp_private.conflict_status(p_user uuid, p_phone text)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_digits text := substr(p_phone, 2);  -- Supabase Auth хранит номер без «+»
  v_owner  uuid;
  v_auth   text;
begin
  select l.user_id into v_owner from public.whatsapp_links l where l.phone = p_phone;
  if v_owner is not null and v_owner <> p_user then
    return 'taken';
  end if;
  if exists (select 1 from auth.users u where u.id <> p_user and u.phone in (v_digits, p_phone)) then
    -- Номер — способ входа другого аккаунта Supabase Auth
    return 'taken';
  end if;
  select u.phone into v_auth from auth.users u where u.id = p_user;
  if coalesce(v_auth, '') not in ('', v_digits, p_phone) then
    return 'auth_phone_differs';
  end if;
  return null;
end;
$$;

-- Сессия Supabase Auth действует: есть в auth.sessions у этого пользователя и не истекла
create function whatsapp_private.session_active(p_session uuid, p_user uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_session is not null and exists (
    select 1 from auth.sessions s
     where s.id = p_session and s.user_id = p_user
       and (s.not_after is null or s.not_after > now()))
$$;

-- Частично скрытый email: user.name@example.com -> u***@e***.com
create function whatsapp_private.mask_email(p text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when p is null or position('@' in p) = 0 then null
    else left(split_part(p, '@', 1), 1) || '***@' || left(split_part(p, '@', 2), 1) || '***' ||
         coalesce(substring(split_part(p, '@', 2) from '(\.[^.]+)$'), '')
  end
$$;

-- Ответ «да»/«нет» без учёта регистра и знаков препинания (не зависит от локали базы)
create function whatsapp_private.answer_of(p text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case translate(regexp_replace(coalesce(p, ''), '[\s.,!?;:''"«»()-]', '', 'g'), 'ДАНЕТYESNO', 'данетyesno')
    when 'да' then 'yes' when 'yes' then 'yes'
    when 'нет' then 'no' when 'no' then 'no'
  end
$$;

-- Срок хранения: коды и запросы согласия — 24 часа, журнал сообщений — 7 дней.
-- Вызывается автоматически из request_whatsapp_code и consume_whatsapp_code.
create function whatsapp_private.purge_expired()
returns void
language sql
volatile
set search_path = ''
as $$
  delete from whatsapp_private.consents where created_at < now() - interval '24 hours';
  delete from whatsapp_private.codes where created_at < now() - interval '24 hours';
  delete from whatsapp_private.inbound_messages where received_at < now() - interval '7 days';
$$;
revoke execute on function whatsapp_private.purge_expired() from public;

-- ----- 5. Запрос кода (пользователь, вошедший в аккаунт) -----
-- Возвращает {"code", "phone", "expires_at"}: код показывается пользователю,
-- чтобы он сам отправил его в WhatsApp. В базе остаётся только хеш.
-- Занят ли номер другим аккаунтом, здесь не сообщается (защита от перебора
-- чужих номеров); это проверяется при получении сообщения.
create function public.request_whatsapp_code(p_phone text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_session uuid;
  v_phone   text;
  v_id      uuid := gen_random_uuid();
  v_code    text;
  v_last    timestamptz;
  v_expires timestamptz;
begin
  if v_user_id is null then
    raise exception 'Нужен вход в аккаунт' using errcode = '42501';
  end if;
  -- Код связан с действующей сессией: после выхода из аккаунта подтверждение не пройдёт
  v_session := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  if not whatsapp_private.session_active(v_session, v_user_id) then
    raise exception 'Нужна действующая сессия: войдите в аккаунт заново' using errcode = '42501';
  end if;
  v_phone := whatsapp_private.normalize_phone(p_phone);
  if v_phone is null then
    raise exception 'Некорректный номер телефона (нужен формат +79991234567)' using errcode = '22023';
  end if;
  perform whatsapp_private.purge_expired();

  -- Ограничение частоты. Порядок блокировок всегда пользователь -> номер.
  perform pg_advisory_xact_lock(hashtextextended('wa-user:' || v_user_id::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('wa-phone:' || v_phone, 0));

  select max(c.created_at) into v_last
    from whatsapp_private.codes c
   where c.user_id = v_user_id;
  if v_last is not null and v_last > clock_timestamp() - interval '60 seconds' then
    raise exception 'Новый код можно получить через % с',
      ceil(extract(epoch from (v_last + interval '60 seconds' - clock_timestamp())))::int
      using errcode = 'PT429', hint = 'resend_cooldown';
  end if;

  if (select count(*) from whatsapp_private.codes c
       where c.user_id = v_user_id
         and c.created_at > clock_timestamp() - interval '1 hour') >= 10 then
    raise exception 'Слишком много запросов кода: не больше 10 в час'
      using errcode = 'PT429', hint = 'user_hourly_limit';
  end if;

  if (select count(*) from whatsapp_private.codes c
       where c.phone = v_phone
         and c.created_at > clock_timestamp() - interval '1 hour') >= 5 then
    raise exception 'Слишком много запросов кода для этого номера: не больше 5 в час'
      using errcode = 'PT429', hint = 'phone_hourly_limit';
  end if;

  -- Действует только последний код пользователя
  update whatsapp_private.codes
     set superseded_at = clock_timestamp()
   where user_id = v_user_id and consumed_at is null and superseded_at is null;

  v_code := whatsapp_private.new_code();
  v_expires := now() + interval '10 minutes';
  insert into whatsapp_private.codes (id, user_id, phone, code_hash, expires_at, session_id)
  values (v_id, v_user_id, v_phone, whatsapp_private.hash_code(v_code, v_id), v_expires, v_session);

  return jsonb_build_object('code', v_code, 'phone', v_phone, 'expires_at', v_expires);
end;
$$;

-- ----- 6. Обработка входящего сообщения (только webhook, роль service_role) -----
-- Вызывается ПОСЛЕ проверки подписи Twilio в webhook.
-- Сообщение — код TR-XXXX-XXXX, ответ «ДА»/«НЕТ» или другое.
-- Возвращает {"status": ...}:
--   awaiting_consent — код верный, ПРИВЯЗКИ НЕТ: нужен отдельный ответ «ДА»
--     (в ответе email_masked и phone_masked — для текста в WhatsApp);
--   verified — получено «ДА» на действующий запрос согласия: webhook должен
--     записать номер в Supabase Auth пользователю user_id из ответа и вызвать
--     finish_whatsapp_link;
--   declined — «НЕТ»: операция отменена; no_pending — нет запроса согласия;
--   consent_expired — запрос согласия истёк (5 минут);
--   session_expired — сессия, в которой запрошен код, завершена;
--   taken — номер привязан к другому пользователю (whatsapp_links или Auth);
--   auth_phone_differs — у пользователя в Supabase Auth уже другой номер;
--   invalid — нет такого кода для этого номера отправителя (или заменён новым);
--   used — код уже использован; expired — срок истёк;
--   too_many_attempts — исчерпаны попытки для этого номера;
--   no_code — в сообщении нет кода (например, служебное «join …» Sandbox);
--   bad_sender — номер отправителя не распознан.
-- Повторная доставка того же MessageSid: прежний результат + "duplicate": true;
-- если привязка была начата и не завершена — снова "verified" (webhook продолжит).
create function public.consume_whatsapp_code(p_message_sid text, p_from text, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_phone    text;
  v_code     text;
  v_answer   text;
  v_msg      whatsapp_private.inbound_messages%rowtype;
  v_row      whatsapp_private.codes%rowtype;
  v_consent  whatsapp_private.consents%rowtype;
  v_found    boolean := false;
  v_conflict text;
  v_email    text;
  v_user     uuid;
  v_pending  boolean := false;
  v_result   jsonb;
begin
  if p_message_sid is null or p_message_sid !~ '^(SM|MM)[0-9a-fA-F]{32}$' then
    raise exception 'Некорректный MessageSid' using errcode = '22023';
  end if;

  -- Повторная доставка того же сообщения: ничего не делаем повторно
  perform pg_advisory_xact_lock(hashtextextended('wa-msg:' || p_message_sid, 0));
  select m.* into v_msg
    from whatsapp_private.inbound_messages m
   where m.message_sid = p_message_sid
     for update;
  if found and v_msg.finished_at is null then
    -- Привязка начата, но не завершена (сбой webhook): продолжить с того же места
    return jsonb_build_object('status', 'verified', 'user_id', v_msg.user_id, 'phone', v_msg.phone, 'resumed', true);
  end if;
  if found then
    return v_msg.result || jsonb_build_object('duplicate', true);
  end if;

  perform whatsapp_private.purge_expired();
  v_phone := whatsapp_private.normalize_phone(p_from);
  v_code := substring(upper(coalesce(p_body, '')) from '\mTR-[A-Z0-9]{4}-[A-Z0-9]{4}\M');
  v_answer := whatsapp_private.answer_of(p_body);

  if v_phone is null then
    v_result := jsonb_build_object('status', 'bad_sender');
  elsif v_code is null and v_answer is not null then
    -- Ответ на запрос согласия: только последний запрос для ЭТОГО номера
    perform pg_advisory_xact_lock(hashtextextended('wa-phone:' || v_phone, 0));
    select * into v_consent
      from whatsapp_private.consents c
     where c.phone = v_phone and c.decided_at is null
     order by c.created_at desc
     limit 1
       for update;
    if not found then
      v_result := jsonb_build_object('status', 'no_pending');
    elsif v_answer = 'no' then
      update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'declined' where id = v_consent.id;
      v_result := jsonb_build_object('status', 'declined');
    elsif now() >= v_consent.expires_at then
      update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'expired' where id = v_consent.id;
      v_result := jsonb_build_object('status', 'consent_expired');
    elsif not whatsapp_private.session_active(v_consent.session_id, v_consent.user_id) then
      update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'session_expired' where id = v_consent.id;
      v_result := jsonb_build_object('status', 'session_expired');
    else
      v_conflict := whatsapp_private.conflict_status(v_consent.user_id, v_phone);
      if v_conflict is not null then
        update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'rejected' where id = v_consent.id;
        v_result := jsonb_build_object('status', v_conflict);
      else
        update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'accepted' where id = v_consent.id;
        v_pending := true;
        v_user := v_consent.user_id;
        v_result := jsonb_build_object('status', 'verified', 'user_id', v_user, 'phone', v_phone);
      end if;
    end if;
  elsif v_code is null then
    v_result := jsonb_build_object('status', 'no_code');
  else
    perform pg_advisory_xact_lock(hashtextextended('wa-phone:' || v_phone, 0));

    -- Код ищется только среди кодов, выданных для ЭТОГО номера отправителя
    for v_row in
      select * from whatsapp_private.codes c
       where c.phone = v_phone
         and c.created_at > clock_timestamp() - interval '24 hours'
       order by c.created_at desc
       for update
    loop
      if v_row.code_hash = whatsapp_private.hash_code(v_code, v_row.id) then
        v_found := true;
        exit;
      end if;
    end loop;

    if not v_found then
      -- Неверный код: попытка засчитывается всем действующим кодам этого номера
      update whatsapp_private.codes
         set attempts = attempts + 1
       where phone = v_phone and consumed_at is null and superseded_at is null
         and expires_at > now();
      v_result := jsonb_build_object('status', 'invalid');
    elsif v_row.consumed_at is not null then
      v_result := jsonb_build_object('status', 'used');
    elsif v_row.superseded_at is not null then
      v_result := jsonb_build_object('status', 'invalid', 'reason', 'superseded');
    elsif now() >= v_row.expires_at then
      v_result := jsonb_build_object('status', 'expired');
    elsif v_row.attempts >= 5 then
      v_result := jsonb_build_object('status', 'too_many_attempts');
    else
      -- Код использован в любом случае (одноразовый)
      update whatsapp_private.codes set consumed_at = clock_timestamp() where id = v_row.id;
      v_conflict := whatsapp_private.conflict_status(v_row.user_id, v_phone);
      if v_conflict is not null then
        v_result := jsonb_build_object('status', v_conflict);
      elsif not whatsapp_private.session_active(v_row.session_id, v_row.user_id) then
        v_result := jsonb_build_object('status', 'session_expired');
      else
        -- Привязки НЕТ: нужен отдельный ответ «ДА» владельца номера.
        -- Прежние неотвеченные запросы для этого номера отменяются.
        update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'superseded'
         where phone = v_phone and decided_at is null;
        select whatsapp_private.mask_email(u.email) into v_email from auth.users u where u.id = v_row.user_id;
        insert into whatsapp_private.consents (code_id, user_id, phone, session_id, email_masked, expires_at)
        values (v_row.id, v_row.user_id, v_phone, v_row.session_id, v_email, now() + interval '5 minutes');
        v_result := jsonb_build_object('status', 'awaiting_consent', 'email_masked', v_email,
          'phone_masked', left(v_phone, 2) || repeat('*', greatest(length(v_phone) - 6, 0)) || right(v_phone, 4));
      end if;
    end if;
  end if;

  insert into whatsapp_private.inbound_messages (message_sid, from_phone, result, user_id, phone, finished_at)
  values (p_message_sid, v_phone, v_result,
          case when v_pending then v_user end,
          case when v_pending then v_phone end,
          case when v_pending then null else clock_timestamp() end);
  return v_result;
end;
$$;

-- ----- 7. Завершение привязки после Supabase Auth (только webhook, роль service_role) -----
-- p_auth_ok — webhook сообщает, что auth.admin.updateUserById выполнен;
-- p_auth_error — код ошибки Auth (phone_exists и др.), если не выполнен.
-- Сообщению webhook база НЕ верит: привязка создаётся, только если в auth.users
-- у пользователя, которому выдан код, этот номер есть и подтверждён.
-- Возвращает {"status": ...}: linked / already_linked (user_id в ответе);
-- taken; auth_failed (привязки нет). Повтор — прежний результат + "duplicate".
create function public.finish_whatsapp_link(p_message_sid text, p_auth_ok boolean, p_auth_error text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_msg       whatsapp_private.inbound_messages%rowtype;
  v_digits    text;
  v_confirmed boolean;
  v_holder    uuid;
  v_previous  text;
  v_result    jsonb;
begin
  select m.* into v_msg
    from whatsapp_private.inbound_messages m
   where m.message_sid = p_message_sid
     for update;
  if not found or v_msg.user_id is null then
    raise exception 'Нет начатой привязки для этого сообщения' using errcode = '22023';
  end if;
  if v_msg.finished_at is not null then
    return v_msg.result || jsonb_build_object('duplicate', true);
  end if;
  perform pg_advisory_xact_lock(hashtextextended('wa-phone:' || v_msg.phone, 0));
  v_digits := substr(v_msg.phone, 2);

  if p_auth_ok is not true then
    v_result := jsonb_build_object('status',
      case when p_auth_error = 'phone_exists' then 'taken' else 'auth_failed' end);
  else
    select (u.phone in (v_digits, v_msg.phone) and u.phone_confirmed_at is not null)
      into v_confirmed
      from auth.users u
     where u.id = v_msg.user_id;
    if v_confirmed is not true then
      v_result := jsonb_build_object('status', 'auth_failed', 'reason', 'auth_not_updated');
    else
      select l.user_id into v_holder from public.whatsapp_links l where l.phone = v_msg.phone;
      if v_holder is not null and v_holder <> v_msg.user_id then
        v_result := jsonb_build_object('status', 'taken');
      else
        select l.phone into v_previous from public.whatsapp_links l where l.user_id = v_msg.user_id;
        insert into public.whatsapp_links (user_id, phone, verified_at, message_sid)
        values (v_msg.user_id, v_msg.phone, now(), p_message_sid)
        on conflict (user_id) do update
          set phone = excluded.phone,
              verified_at = excluded.verified_at,
              message_sid = excluded.message_sid;
        v_result := jsonb_build_object(
          'status', case when v_previous = v_msg.phone then 'already_linked' else 'linked' end,
          'user_id', v_msg.user_id);
      end if;
    end if;
  end if;

  update whatsapp_private.inbound_messages
     set result = v_result, finished_at = clock_timestamp()
   where message_sid = p_message_sid;
  return v_result;
end;
$$;

-- ----- 7а. Отвязка номера (сам пользователь, действующая сессия) -----
-- Возвращает {"status": ...}:
--   unlinked — привязка удалена; номер больше не способ входа (если в Auth был он);
--   not_linked — номер не привязан;
--   only_login_method — нет подтверждённого email: отвязка лишила бы входа.
-- Одна транзакция: при любой ошибке не меняется ничего.
-- Владелец номера, который по ошибке подтвердил привязку к чужому аккаунту,
-- может войти по этому номеру и отвязать его.
create function public.unlink_whatsapp()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user     uuid := auth.uid();
  v_session  uuid;
  v_phone    text;
  v_email_ok boolean;
  v_auth     text;
begin
  if v_user is null then
    raise exception 'Нужен вход в аккаунт' using errcode = '42501';
  end if;
  v_session := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  if not whatsapp_private.session_active(v_session, v_user) then
    raise exception 'Нужна действующая сессия: войдите в аккаунт заново' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('wa-user:' || v_user::text, 0));

  select l.phone into v_phone from public.whatsapp_links l where l.user_id = v_user for update;
  if v_phone is null then
    return jsonb_build_object('status', 'not_linked');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('wa-phone:' || v_phone, 0));

  -- Не лишать пользователя входа: нужен другой способ — подтверждённый email
  select (u.email is not null and u.email <> '' and u.email_confirmed_at is not null), u.phone
    into v_email_ok, v_auth
    from auth.users u
   where u.id = v_user
     for update;
  if v_email_ok is not true then
    return jsonb_build_object('status', 'only_login_method');
  end if;

  delete from public.whatsapp_links where user_id = v_user;
  -- Номер перестаёт быть способом входа, только если в Auth это тот же номер
  if v_auth in (substr(v_phone, 2), v_phone) then
    update auth.users set phone = null, phone_confirmed_at = null where id = v_user;
    delete from auth.identities where user_id = v_user and provider = 'phone';
  end if;
  -- Незавершённые запросы этого пользователя больше не действуют
  update whatsapp_private.consents set decided_at = clock_timestamp(), decision = 'superseded'
   where user_id = v_user and decided_at is null;
  update whatsapp_private.codes set superseded_at = clock_timestamp()
   where user_id = v_user and consumed_at is null and superseded_at is null;

  return jsonb_build_object('status', 'unlinked',
    'phone_masked', left(v_phone, 2) || repeat('*', greatest(length(v_phone) - 6, 0)) || right(v_phone, 4));
end;
$$;

-- ----- 8. Права -----
revoke execute on function public.request_whatsapp_code(text) from public, anon;
grant execute on function public.request_whatsapp_code(text) to authenticated;

revoke execute on function public.consume_whatsapp_code(text, text, text) from public, anon, authenticated;
grant execute on function public.consume_whatsapp_code(text, text, text) to service_role;

revoke execute on function public.finish_whatsapp_link(text, boolean, text) from public, anon, authenticated;
grant execute on function public.finish_whatsapp_link(text, boolean, text) to service_role;

revoke execute on function public.unlink_whatsapp() from public, anon;
grant execute on function public.unlink_whatsapp() to authenticated;

commit;

-- =====================================================
-- Откат (вручную, только при необходимости):
--   begin;
--   drop function if exists public.unlink_whatsapp();
--   drop function if exists public.finish_whatsapp_link(text, boolean, text);
--   drop function if exists public.consume_whatsapp_code(text, text, text);
--   drop function if exists public.request_whatsapp_code(text);
--   drop table if exists public.whatsapp_links;
--   drop schema if exists whatsapp_private cascade;
--   commit;
-- =====================================================
