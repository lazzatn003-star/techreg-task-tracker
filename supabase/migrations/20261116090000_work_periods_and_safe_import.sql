-- =====================================================
-- TechReg Task Tracker — рабочие периоды и импорт без перезаписи
--
-- Статус: проверена в локальной тестовой среде (PGlite, тесты HARD №18
-- 1 и 2, tests/e2e). В рабочей базе НЕ найдена (проверка Supabase MCP 15.11.2026) —
-- применять только после подтверждения владельца. Приложение работает и без неё: блок «Рабочие периоды»
-- появляется, только когда таблица есть.
--
-- Что добавляет (минимально):
--   1. Рабочие периоды (сезоны): не больше одного активного
--      периода на пользователя — правило в базе (частичный
--      уникальный индекс).
--   2. Задача может ссылаться на период; период, на который
--      ссылаются задачи, удалить нельзя (внешний ключ).
--      Ссылка возможна только на СВОЙ период (составной ключ).
--   3. Импорт из localStorage: существующие значения задачи не
--      перезаписываются; пустой срок может быть заполнен.
--
-- Существующие задачи не меняются: у них period_id = null.
-- =====================================================

begin;

-- ----- 1. Рабочие периоды -----
create table public.work_periods (
  id         uuid        primary key default gen_random_uuid(),
  user_id    uuid        not null default auth.uid()
                         references auth.users (id) on delete cascade,
  title      text        not null
                         constraint work_periods_title_not_blank check (title ~ '\S')
                         constraint work_periods_title_max_length check (char_length(title) <= 200),
  starts_on  date        not null,
  ends_on    date,
  is_active  boolean     not null default false,
  created_at timestamptz not null default now(),

  constraint work_periods_dates_valid check (ends_on is null or ends_on >= starts_on),
  -- нужен для составного внешнего ключа из tasks (только свой период)
  constraint work_periods_id_user_key unique (id, user_id)
);

-- Правило: у пользователя не больше одного активного периода
create unique index work_periods_one_active_per_user
  on public.work_periods (user_id)
  where is_active;

alter table public.work_periods enable row level security;

revoke all on table public.work_periods from anon;
revoke all on table public.work_periods from authenticated;
grant select, insert, delete on table public.work_periods to authenticated;
grant update (title, starts_on, ends_on, is_active) on table public.work_periods to authenticated;

create policy "work_periods_select_own" on public.work_periods for select
  to authenticated using ((select auth.uid()) = user_id);
create policy "work_periods_insert_own" on public.work_periods for insert
  to authenticated with check ((select auth.uid()) = user_id);
create policy "work_periods_update_own" on public.work_periods for update
  to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "work_periods_delete_own" on public.work_periods for delete
  to authenticated using ((select auth.uid()) = user_id);

-- ----- 2. Связь задачи с периодом -----
alter table public.tasks add column period_id uuid;

-- (period_id, user_id) -> (id, user_id): задача может ссылаться только
-- на период того же пользователя. NO ACTION: период с задачами удалить
-- нельзя, но удаление пользователя каскадом по-прежнему работает
-- (проверка выполняется в конце оператора).
alter table public.tasks
  add constraint tasks_period_same_owner_fkey
  foreign key (period_id, user_id)
  references public.work_periods (id, user_id)
  on delete no action;

create index tasks_period_id_idx on public.tasks (period_id) where period_id is not null;

grant update (period_id) on table public.tasks to authenticated;

-- ----- 3. Импорт без перезаписи существующих значений -----
-- Отличие от миграции 1: если задача уже перенесена (тот же local_id),
-- её поля НЕ меняются; заполняется только пустой срок (deadline is null).
-- Остальные правила нормализации — как в миграции 1.
create or replace function public.import_local_tasks(p_tasks jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_user_id          uuid := auth.uid();
  v_started_at       timestamptz := now();
  v_item             jsonb;
  v_position         bigint;
  v_local_id         text;
  v_title            text;
  v_raw_deadline     text;
  v_deadline         date;
  v_priority         text;
  v_status           text;
  v_exists           boolean;
  v_existing_deadline date;
  v_rows             integer;
  v_inserted         integer := 0;
  v_duplicates       integer := 0;
  v_filled           integer := 0;
  v_invalid          integer := 0;
  v_deadline_reset   integer := 0;
  v_title_cut        integer := 0;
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
    if jsonb_typeof(v_item) <> 'object'
       or jsonb_typeof(v_item -> 'id') is distinct from 'string'
       or jsonb_typeof(v_item -> 'title') is distinct from 'string' then
      v_invalid := v_invalid + 1;
      continue;
    end if;
    v_local_id := v_item ->> 'id';

    v_title := regexp_replace(v_item ->> 'title', '^\s+|\s+$', '', 'g');
    if v_title !~ '\S' then
      v_invalid := v_invalid + 1;
      continue;
    end if;
    if char_length(v_title) > 1000 then
      v_title := left(v_title, 1000);
      v_title_cut := v_title_cut + 1;
    end if;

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

    -- Задача уже перенесена раньше?
    select true, t.deadline
      into v_exists, v_existing_deadline
      from public.tasks t
     where t.user_id = v_user_id and t.local_id = v_local_id;

    if v_exists then
      -- Существующие значения не трогаем. Заполняем только пустой срок.
      if v_existing_deadline is null and v_deadline is not null then
        update public.tasks t
           set deadline = v_deadline
         where t.user_id = v_user_id and t.local_id = v_local_id
           and t.deadline is null;
        get diagnostics v_rows = row_count;
        if v_rows = 1 then
          v_filled := v_filled + 1;
        else
          v_duplicates := v_duplicates + 1;
        end if;
      else
        v_duplicates := v_duplicates + 1;
      end if;
    else
      insert into public.tasks
        (user_id, title, priority, deadline, status, local_id, created_at)
      values
        (v_user_id, v_title, v_priority, v_deadline, v_status,
         v_local_id, v_started_at - v_position * interval '1 millisecond')
      on conflict (user_id, local_id) do nothing;
      get diagnostics v_rows = row_count;
      if v_rows = 1 then
        v_inserted := v_inserted + 1;
      else
        v_duplicates := v_duplicates + 1;
      end if;
    end if;

    v_exists := false;
    v_existing_deadline := null;
  end loop;

  return jsonb_build_object(
    'total',           jsonb_array_length(p_tasks),
    'inserted',        v_inserted,
    'duplicates',      v_duplicates,
    'deadline_filled', v_filled,
    'invalid',         v_invalid,
    'deadline_reset',  v_deadline_reset,
    'title_truncated', v_title_cut
  );
end;
$$;

revoke execute on function public.import_local_tasks(jsonb) from public, anon;
grant execute on function public.import_local_tasks(jsonb) to authenticated;

commit;

-- =====================================================
-- Откат (вручную, только при необходимости):
--   begin;
--   alter table public.tasks drop constraint if exists tasks_period_same_owner_fkey;
--   drop index if exists public.tasks_period_id_idx;
--   alter table public.tasks drop column if exists period_id;
--   drop table if exists public.work_periods;
--   -- функцию import_local_tasks вернуть из миграции 1
--   commit;
-- =====================================================
