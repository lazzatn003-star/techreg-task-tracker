-- =====================================================
-- TechReg Task Tracker — миграция 1: таблица задач
--
-- Каждая задача принадлежит одному пользователю (user_id).
-- Row Level Security: пользователь видит, создаёт, изменяет
-- и удаляет только собственные задачи.
--
-- Статус: подготовлена, в базе НЕ применена.
-- Применять: Supabase → SQL Editor (весь файл целиком).
-- Файл выполняется как одна транзакция: при любой ошибке
-- ничего не создаётся.
-- =====================================================

begin;

-- ----- 1. Таблица -----
create table public.tasks (
  id          uuid        primary key default gen_random_uuid(),

  -- Владелец задачи. По умолчанию — текущий пользователь.
  -- При удалении пользователя удаляются и его задачи.
  user_id     uuid        not null default auth.uid()
                          references auth.users (id) on delete cascade,

  -- Название: есть хотя бы один непробельный символ (пробелы, табуляция
  -- и переносы строк не считаются) и не длиннее 1000 символов
  title       text        not null
                          constraint tasks_title_not_blank check (title ~ '\S')
                          constraint tasks_title_max_length check (char_length(title) <= 1000),

  priority    text        not null default 'medium'
                          constraint tasks_priority_valid
                          check (priority in ('low', 'medium', 'high')),

  -- Пустой срок в приложении ('') хранится как null
  deadline    date,

  status      text        not null default 'todo'
                          constraint tasks_status_valid
                          check (status in ('todo', 'in_progress', 'done')),

  -- id задачи из localStorage. Нужен только для переноса старых задач:
  -- повторный перенос не создаст дублей (см. ограничение ниже).
  local_id    text,

  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  constraint tasks_user_local_id_key unique (user_id, local_id)
);

comment on table public.tasks is 'Задачи TechReg Task Tracker; доступ только владельцу (RLS)';
comment on column public.tasks.local_id is 'id задачи из localStorage браузера (для безопасного переноса)';

-- ----- 2. Индекс для списка «свои задачи, новые сверху» -----
create index tasks_user_id_created_at_idx
  on public.tasks (user_id, created_at desc);

-- ----- 3. Автоматическое обновление updated_at -----
create function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- Триггерную функцию никто не должен вызывать напрямую
revoke execute on function public.set_updated_at() from public, anon, authenticated;

create trigger tasks_set_updated_at
  before update on public.tasks
  for each row
  execute function public.set_updated_at();

-- ----- 4. Права ролей -----
-- Анонимный посетитель (без входа) не имеет доступа к таблице вообще.
revoke all on table public.tasks from anon;

-- Вошедший пользователь может читать, создавать и удалять задачи —
-- но только строки, которые разрешат политики RLS ниже.
revoke all on table public.tasks from authenticated;
grant select, insert, delete on table public.tasks to authenticated;

-- Изменять можно только содержательные поля задачи.
-- id, user_id, local_id и created_at после создания не меняются;
-- updated_at выставляет триггер.
grant update (title, priority, deadline, status) on table public.tasks to authenticated;

-- ----- 5. Row Level Security -----
alter table public.tasks enable row level security;

-- (select auth.uid()) вычисляется один раз на запрос — так быстрее
create policy "tasks_select_own"
  on public.tasks for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "tasks_insert_own"
  on public.tasks for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

-- using — какие строки можно менять; with check — какими они могут стать
create policy "tasks_update_own"
  on public.tasks for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "tasks_delete_own"
  on public.tasks for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- ----- 6. Безопасный перенос задач из localStorage -----
-- Принимает массив задач в формате localStorage (как в app.js) и
-- переносит их в аккаунт текущего пользователя. Ни одна задача не
-- теряется из-за формата данных:
--   * срок не в формате ГГГГ-ММ-ДД или несуществующая дата -> null;
--   * название длиннее 1000 символов -> обрезается до 1000;
--   * неизвестный приоритет -> 'medium'; неизвестный статус ->
--     'done' для старого формата с done = true, иначе 'todo';
--   * уже перенесённая задача (тот же local_id) пропускается.
-- Пропускаются только записи без строкового id или с пустым названием
-- (их не загружает и само приложение).
-- Возвращает отчёт: сколько перенесено, пропущено и исправлено.
--
-- security invoker: функция работает с правами пользователя,
-- поэтому действуют все политики RLS выше.
-- Данные в localStorage функция не видит и не изменяет.
create function public.import_local_tasks(p_tasks jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_user_id        uuid := auth.uid();
  v_started_at     timestamptz := now();
  v_item           jsonb;
  v_position       bigint;
  v_title          text;
  v_raw_deadline   text;
  v_deadline       date;
  v_priority       text;
  v_status         text;
  v_rows           integer;
  v_inserted       integer := 0;
  v_duplicates     integer := 0;
  v_invalid        integer := 0;
  v_deadline_reset integer := 0;
  v_title_cut      integer := 0;
begin
  if v_user_id is null then
    raise exception 'Перенос доступен только после входа в аккаунт'
      using errcode = '42501';
  end if;

  if p_tasks is null or jsonb_typeof(p_tasks) <> 'array' then
    raise exception 'Ожидается JSON-массив задач'
      using errcode = '22023';
  end if;

  for v_item, v_position in
    select e.value, e.ordinality
    from jsonb_array_elements(p_tasks) with ordinality as e(value, ordinality)
  loop
    -- Запись без строкового id или без названия-строки не переносится
    if jsonb_typeof(v_item) <> 'object'
       or jsonb_typeof(v_item -> 'id') is distinct from 'string'
       or jsonb_typeof(v_item -> 'title') is distinct from 'string' then
      v_invalid := v_invalid + 1;
      continue;
    end if;

    -- Название: убираем пробельные символы по краям, как trim() в app.js
    v_title := regexp_replace(v_item ->> 'title', '^\s+|\s+$', '', 'g');
    if v_title !~ '\S' then
      v_invalid := v_invalid + 1;
      continue;
    end if;
    if char_length(v_title) > 1000 then
      v_title := left(v_title, 1000);
      v_title_cut := v_title_cut + 1;
    end if;

    -- Срок: только корректная дата ГГГГ-ММ-ДД, иначе null
    v_deadline := null;
    v_raw_deadline := case
      when jsonb_typeof(v_item -> 'deadline') = 'string' then v_item ->> 'deadline'
    end;
    if v_raw_deadline is not null and v_raw_deadline <> '' then
      if v_raw_deadline ~ '^\d{4}-\d{2}-\d{2}$' then
        begin
          v_deadline := v_raw_deadline::date;
        exception when others then
          v_deadline := null;
        end;
      end if;
      if v_deadline is null then
        v_deadline_reset := v_deadline_reset + 1;
      end if;
    end if;

    -- Приоритет и статус: те же правила, что в loadTasks() из app.js
    v_priority := v_item ->> 'priority';
    if v_priority is null or v_priority not in ('low', 'medium', 'high') then
      v_priority := 'medium';
    end if;

    v_status := v_item ->> 'status';
    if v_status is null or v_status not in ('todo', 'in_progress', 'done') then
      v_status := case
        when (v_item -> 'done') = 'true'::jsonb then 'done'
        else 'todo'
      end;
    end if;

    -- Порядок списка сохраняется: первая задача массива — самая новая
    insert into public.tasks
      (user_id, title, priority, deadline, status, local_id, created_at)
    values
      (v_user_id, v_title, v_priority, v_deadline, v_status,
       v_item ->> 'id', v_started_at - v_position * interval '1 millisecond')
    on conflict (user_id, local_id) do nothing;

    get diagnostics v_rows = row_count;
    if v_rows = 1 then
      v_inserted := v_inserted + 1;
    else
      v_duplicates := v_duplicates + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'total',          jsonb_array_length(p_tasks),
    'inserted',       v_inserted,
    'duplicates',     v_duplicates,
    'invalid',        v_invalid,
    'deadline_reset', v_deadline_reset,
    'title_truncated', v_title_cut
  );
end;
$$;

comment on function public.import_local_tasks(jsonb) is
  'Перенос задач из localStorage в аккаунт текущего пользователя; повторный вызов не создаёт дублей';

-- Вызывать перенос может только вошедший пользователь
revoke execute on function public.import_local_tasks(jsonb) from public, anon;
grant execute on function public.import_local_tasks(jsonb) to authenticated;

commit;

-- =====================================================
-- Откат (выполнять вручную только при необходимости;
-- удаляет таблицу ВМЕСТЕ С ДАННЫМИ):
--
--   begin;
--   drop function if exists public.import_local_tasks(jsonb);
--   drop table if exists public.tasks;
--   drop function if exists public.set_updated_at();
--   commit;
-- =====================================================
