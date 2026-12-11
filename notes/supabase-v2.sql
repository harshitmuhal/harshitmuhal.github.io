-- Stage 1: run this entire file in the Supabase SQL editor as postgres.
-- Safe to run again. Does NOT switch clients, copy notes, or alter the old vault.
-- The new client will call notes_initialize() once at cutover. At that point
-- the latest vault is copied transactionally and old-client writes are rejected.
begin;

do $$
begin
  if to_regclass('public.notes_v2_state') is not null
    or to_regclass('public.notes_v2_folders') is not null
    or to_regclass('public.notes_v2_notes') is not null then
    raise exception 'An earlier v2 preparation exists. Stop: rename that schema with a dedicated migration rather than creating duplicate storage.';
  end if;
  if to_regclass('public.note_sync_state') is null and (
    to_regclass('public.notes') is not null or to_regclass('public.note_folders') is not null
  ) then
    raise exception 'The notes or note_folders name is already in use. Stop and inspect the existing tables before preparing Notes storage.';
  end if;
end;
$$;

create schema if not exists notes_private;
revoke all on schema notes_private from public, anon, authenticated;

create table if not exists public.note_sync_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision bigint not null default 0 check (revision between 0 and 9007199254740991),
  initialized boolean not null default false,
  legacy_revision integer,
  initialized_at timestamptz
);

create table if not exists public.note_folders (
  user_id uuid not null references public.note_sync_state(user_id) on delete cascade,
  id text not null check (length(id) between 1 and 200),
  name text not null check (length(btrim(name)) > 0),
  sort_key bigint not null,
  revision bigint not null default 0,
  changed_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id),
  check (id <> 'inbox' or (name = 'Inbox' and deleted_at is null))
);

create table if not exists public.notes (
  user_id uuid not null references public.note_sync_state(user_id) on delete cascade,
  id text not null check (length(id) between 1 and 200),
  folder_id text not null,
  title text not null default '',
  body text not null default '',
  content jsonb,
  sort_key bigint,
  updated_at timestamptz not null default now(),
  revision bigint not null default 0,
  changed_at timestamptz not null default now(),
  deleted_at timestamptz,
  preview text generated always as (left(body, 100)) stored,
  character_count integer generated always as (char_length(body)) stored,
  primary key (user_id, id),
  foreign key (user_id, folder_id) references public.note_folders(user_id, id),
  check (content is null or jsonb_typeof(content -> 'ops') = 'array')
);

create index if not exists note_folders_changes
  on public.note_folders(user_id, revision);
create index if not exists notes_changes
  on public.notes(user_id, revision);
create index if not exists notes_folder_order
  on public.notes(user_id, folder_id, sort_key asc nulls first, updated_at desc, id)
  where deleted_at is null;
create index if not exists notes_order
  on public.notes(user_id, sort_key asc nulls first, updated_at desc, id)
  where deleted_at is null;

alter table public.note_sync_state enable row level security;
alter table public.note_folders enable row level security;
alter table public.notes enable row level security;
revoke all on public.note_sync_state, public.note_folders, public.notes
  from public, anon, authenticated;
grant select on public.note_sync_state, public.note_folders, public.notes
  to authenticated;

drop policy if exists "Read own note sync state" on public.note_sync_state;
create policy "Read own note sync state" on public.note_sync_state
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "Read own note folders" on public.note_folders;
create policy "Read own note folders" on public.note_folders
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "Read own notes" on public.notes;
create policy "Read own notes" on public.notes
  for select to authenticated using ((select auth.uid()) = user_id);

-- A per-owner row lock allocates revisions in commit order. A global sequence
-- alone could skip an earlier uncommitted edit during incremental polling.
create or replace function notes_private.stamp_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.note_sync_state set revision = revision + 1
    where user_id = new.user_id returning revision into new.revision;
  if not found then raise exception 'Missing Notes sync state'; end if;
  new.changed_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists note_folders_stamp on public.note_folders;
create trigger note_folders_stamp before insert or update on public.note_folders
  for each row execute function notes_private.stamp_change();
drop trigger if exists notes_stamp on public.notes;
create trigger notes_stamp before insert or update on public.notes
  for each row execute function notes_private.stamp_change();

-- Every mutation locks the same owner state BEFORE locking individual records.
create or replace function notes_private.lock_owner()
returns uuid language plpgsql security definer set search_path = '' as $$
declare owner_id uuid := auth.uid();
begin
  if owner_id is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  perform 1 from public.note_sync_state
    where user_id = owner_id and initialized for update;
  if not found then raise exception 'Initialize Notes storage first'; end if;
  return owner_id;
end;
$$;

create or replace function notes_private.guard_legacy_write()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.note_sync_state
    where user_id = new.user_id and initialized) then
    raise exception 'Notes storage was upgraded. Copy any unsaved text, then refresh this page.'
      using errcode = '55000';
  end if;
  return new;
end;
$$;
drop trigger if exists notes_legacy_guard on public.notes_vaults;
create trigger notes_legacy_guard before insert or update on public.notes_vaults
  for each row execute function notes_private.guard_legacy_write();

create or replace function public.notes_initialize()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  old_data jsonb;
  old_revision integer;
  source_note jsonb;
  task_content jsonb;
  task_body text;
  task_id text;
  result jsonb;
begin
  if owner_id is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  -- Fast idempotent path, including a retry after the first response was lost.
  select jsonb_build_object('revision', revision, 'legacyRevision', legacy_revision)
    into result from public.note_sync_state where user_id = owner_id and initialized;
  if found then return result; end if;

  -- Lock the legacy row before state, in the same order as legacy writes.
  -- New accounts receive an empty legacy row, also retained for rollback.
  insert into public.notes_vaults(user_id, data, revision)
    values (owner_id, '{"categories":[{"id":"inbox","name":"Inbox"}],"notes":[],"tasks":[]}', 1)
    on conflict (user_id) do nothing;
  select data, revision into old_data, old_revision from public.notes_vaults
    where user_id = owner_id for update;
  insert into public.note_sync_state(user_id) values (owner_id) on conflict do nothing;
  select jsonb_build_object('revision', revision, 'legacyRevision', legacy_revision)
    into result from public.note_sync_state where user_id = owner_id and initialized for update;
  if found then return result; end if;
  if jsonb_typeof(old_data -> 'categories') is distinct from 'array'
    or jsonb_typeof(old_data -> 'notes') is distinct from 'array'
    or jsonb_typeof(old_data -> 'tasks') is distinct from 'array' then
    raise exception 'Invalid legacy vault; nothing migrated';
  end if;

  insert into public.note_folders(user_id, id, name, sort_key)
    select owner_id, item ->> 'id', item ->> 'name', ordinality * 1024
    from jsonb_array_elements(old_data -> 'categories') with ordinality as folders(item, ordinality);

  for source_note in select value from jsonb_array_elements(old_data -> 'notes') loop
    insert into public.notes(user_id, id, folder_id, title, body, content, sort_key, updated_at)
      values (owner_id, source_note ->> 'id', source_note ->> 'categoryId',
        source_note ->> 'title', source_note ->> 'body', nullif(source_note -> 'content', 'null'::jsonb),
        (select ordinality * 1024 from jsonb_array_elements_text(
          coalesce(old_data -> 'noteOrder', '[]'::jsonb)) with ordinality as ranks(id, ordinality)
          where id = source_note ->> 'id'),
        (source_note ->> 'updatedAt')::timestamptz);
  end loop;

  if jsonb_array_length(old_data -> 'tasks') > 0 then
    task_id := 'migrated-tasks-' || gen_random_uuid()::text;
    select jsonb_build_object('ops',
      '[{"insert":"Things to do"},{"insert":"\n","attributes":{"header":1}},{"insert":"\n"}]'::jsonb
      || jsonb_agg(op order by task_index, op_index)),
      'Things to do' || E'\n\n' || string_agg(case when op_index = 1 then op ->> 'insert' end, E'\n' order by task_index)
      into task_content, task_body
      from jsonb_array_elements(old_data -> 'tasks') with ordinality as tasks(item, task_index)
      cross join lateral (values
        (1, jsonb_build_object('insert', item ->> 'text')),
        (2, jsonb_build_object('insert', E'\n', 'attributes', jsonb_build_object('list',
          case when (item ->> 'done')::boolean then 'checked' else 'unchecked' end)))
      ) as ops(op_index, op);
    insert into public.notes(user_id, id, folder_id, title, body, content)
      values(owner_id, task_id, 'inbox', 'Things to do', task_body, task_content);
  end if;

  update public.note_sync_state set initialized = true, legacy_revision = old_revision,
    initialized_at = clock_timestamp() where user_id = owner_id
    returning jsonb_build_object('revision', revision, 'legacyRevision', legacy_revision) into result;
  return result;
end;
$$;

-- Metadata-only catch-up, including tombstones. Cursor is the last returned
-- revision, never the head of a partially consumed page. Retain tombstones.
create or replace function public.notes_get_changes(p_after bigint default 0, p_limit integer default 200)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  if p_after < 0 or p_after is null or p_limit is null or p_limit not between 1 and 500 then
    raise exception 'Invalid sync cursor or page size';
  end if;
  with changes as (
    select revision, jsonb_build_object('kind', 'folder', 'id', id, 'name', name,
      'sortKey', sort_key, 'revision', revision, 'deletedAt', deleted_at) as item
      from public.note_folders where user_id = auth.uid() and revision > p_after
    union all
    select revision, jsonb_build_object('kind', 'note', 'id', id, 'folderId', folder_id,
      'title', title, 'preview', preview, 'characterCount', character_count,
      'sortKey', sort_key, 'updatedAt', updated_at, 'revision', revision, 'deletedAt', deleted_at)
      from public.notes where user_id = auth.uid() and revision > p_after
  ), page as (select * from changes order by revision limit p_limit + 1),
  returned as (select * from page order by revision limit p_limit)
  select jsonb_build_object('changes', coalesce(jsonb_agg(item order by revision), '[]'::jsonb),
    'cursor', coalesce(max(revision), p_after), 'hasMore', (select count(*) > p_limit from page))
    into result from returned;
  return result;
end;
$$;

create or replace function public.notes_save(
  p_id text, p_expected_revision bigint, p_folder_id text, p_title text, p_body text, p_content jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare owner_id uuid; saved public.notes; derived_body text;
begin
  owner_id := notes_private.lock_owner();
  p_content := nullif(p_content, 'null'::jsonb);
  if p_content is not null then
    if jsonb_typeof(p_content -> 'ops') is distinct from 'array'
      or jsonb_array_length(p_content -> 'ops') = 0 then raise exception 'Invalid note content'; end if;
    if exists (select 1 from jsonb_array_elements(p_content -> 'ops') as ops(op)
      where jsonb_typeof(op -> 'insert') is distinct from 'string' or op ->> 'insert' = ''
        or op ? 'delete' or op ? 'retain') then raise exception 'Invalid text operation'; end if;
    select string_agg(op ->> 'insert', '' order by ordinality) into derived_body
      from jsonb_array_elements(p_content -> 'ops') with ordinality as ops(op, ordinality);
    if right(derived_body, 1) <> E'\n' then raise exception 'Note must end with a newline'; end if;
    derived_body := left(derived_body, length(derived_body) - 1);
    if derived_body is distinct from p_body then raise exception 'Note text and rich content differ'; end if;
  end if;
  perform 1 from public.note_folders where user_id = owner_id and id = p_folder_id and deleted_at is null;
  if not found then raise exception 'Folder no longer exists' using errcode = '23503'; end if;
  if p_expected_revision = 0 then
    insert into public.notes(user_id, id, folder_id, title, body, content)
      values(owner_id, p_id, p_folder_id, p_title, p_body, p_content)
      on conflict do nothing returning * into saved;
  else
    update public.notes set folder_id = p_folder_id, title = p_title, body = p_body,
      content = p_content, updated_at = clock_timestamp()
      where user_id = owner_id and id = p_id and revision = p_expected_revision and deleted_at is null
      returning * into saved;
  end if;
  if saved.id is null then raise exception 'Note changed on another device; reload before saving' using errcode = '40001'; end if;
  return jsonb_build_object('id', saved.id, 'revision', saved.revision, 'updatedAt', saved.updated_at);
end;
$$;

create or replace function public.notes_delete(p_id text, p_expected_revision bigint)
returns bigint language plpgsql security definer set search_path = '' as $$
declare owner_id uuid; new_revision bigint;
begin
  owner_id := notes_private.lock_owner();
  update public.notes set deleted_at = clock_timestamp()
    where user_id = owner_id and id = p_id and revision = p_expected_revision and deleted_at is null
    returning revision into new_revision;
  if not found then raise exception 'Note changed on another device; reload before deleting' using errcode = '40001'; end if;
  return new_revision;
end;
$$;

create or replace function public.note_folders_save(
  p_id text, p_expected_revision bigint, p_name text, p_sort_key bigint
)
returns bigint language plpgsql security definer set search_path = '' as $$
declare owner_id uuid; new_revision bigint;
begin
  owner_id := notes_private.lock_owner();
  if p_name is null or btrim(p_name) = '' or lower(btrim(p_name)) = 'all notes' then
    raise exception 'Enter a unique nonempty folder name'; end if;
  if exists(select 1 from public.note_folders where user_id = owner_id and id <> p_id
    and deleted_at is null and lower(name) = lower(btrim(p_name))) then raise exception 'Folder name already exists' using errcode = '23505'; end if;
  if p_expected_revision = 0 then
    insert into public.note_folders(user_id, id, name, sort_key)
      values(owner_id, p_id, btrim(p_name), p_sort_key) on conflict do nothing returning revision into new_revision;
  else
    update public.note_folders set name = btrim(p_name), sort_key = p_sort_key
      where user_id = owner_id and id = p_id and revision = p_expected_revision and deleted_at is null
      returning revision into new_revision;
  end if;
  if new_revision is null then raise exception 'Folder changed on another device; reload before saving' using errcode = '40001'; end if;
  return new_revision;
end;
$$;

create or replace function public.note_folders_delete(p_id text, p_expected_revision bigint)
returns bigint language plpgsql security definer set search_path = '' as $$
declare owner_id uuid; new_revision bigint;
begin
  owner_id := notes_private.lock_owner();
  if p_id = 'inbox' then raise exception 'Inbox cannot be deleted'; end if;
  update public.note_folders set deleted_at = clock_timestamp()
    where user_id = owner_id and id = p_id and revision = p_expected_revision and deleted_at is null
    returning revision into new_revision;
  if not found then raise exception 'Folder changed on another device; reload before deleting' using errcode = '40001'; end if;
  update public.notes set folder_id = 'inbox'
    where user_id = owner_id and folder_id = p_id and deleted_at is null;
  return new_revision;
end;
$$;

-- Reorder only changed rows, with per-row revision checks. NULL note sort keys
-- mean newest-first, ahead of explicitly positioned notes (legacy semantics).
create or replace function public.notes_reorder(p_kind text, p_items jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare owner_id uuid; item jsonb;
begin
  owner_id := notes_private.lock_owner();
  if p_kind not in ('note', 'folder') or p_kind is null
    or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 5000 then
    raise exception 'Invalid reorder request'; end if;
  for item in select value from jsonb_array_elements(p_items) loop
    if p_kind = 'note' then
      update public.notes set sort_key = (item ->> 'sortKey')::bigint
        where user_id = owner_id and id = item ->> 'id' and revision = (item ->> 'revision')::bigint and deleted_at is null;
    else
      update public.note_folders set sort_key = (item ->> 'sortKey')::bigint
        where user_id = owner_id and id = item ->> 'id' and revision = (item ->> 'revision')::bigint and deleted_at is null;
    end if;
    if not found then raise exception 'Order changed on another device; reload before moving' using errcode = '40001'; end if;
  end loop;
end;
$$;

-- PostgreSQL grants EXECUTE to PUBLIC by default; explicitly restrict every RPC.
revoke all on all functions in schema notes_private from public, anon, authenticated;
revoke all on function public.notes_initialize() from public, anon;
revoke all on function public.notes_get_changes(bigint, integer) from public, anon;
revoke all on function public.notes_save(text, bigint, text, text, text, jsonb) from public, anon;
revoke all on function public.notes_delete(text, bigint) from public, anon;
revoke all on function public.note_folders_save(text, bigint, text, bigint) from public, anon;
revoke all on function public.note_folders_delete(text, bigint) from public, anon;
revoke all on function public.notes_reorder(text, jsonb) from public, anon;
grant execute on function public.notes_initialize() to authenticated;
grant execute on function public.notes_get_changes(bigint, integer) to authenticated;
grant execute on function public.notes_save(text, bigint, text, text, text, jsonb) to authenticated;
grant execute on function public.notes_delete(text, bigint) to authenticated;
grant execute on function public.note_folders_save(text, bigint, text, bigint) to authenticated;
grant execute on function public.note_folders_delete(text, bigint) to authenticated;
grant execute on function public.notes_reorder(text, jsonb) to authenticated;

-- Every retried operation keeps the same UUID and payload. Receipts are small,
-- retained indefinitely; deleting them would require an explicit retry horizon.
create table if not exists public.note_operation_receipts (
  user_id uuid not null references public.note_sync_state(user_id) on delete cascade,
  operation_id uuid not null,
  request_hash text not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key(user_id, operation_id)
);
alter table public.note_operation_receipts enable row level security;
revoke all on public.note_operation_receipts from public, anon, authenticated;

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;
do $$
declare extension_schema text;
begin
  select n.nspname into extension_schema from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm';
  execute format('create index if not exists notes_substring_search on public.notes using gin (lower(title || E''\n'' || body) %I.gin_trgm_ops) where deleted_at is null', extension_schema);
end;
$$;

create or replace function public.notes_search(p_query text, p_limit integer default 50, p_offset integer default 0)
returns table(id text, folder_id text, title text, preview text, updated_at timestamptz, revision bigint)
language plpgsql stable security invoker set search_path = '' as $$
declare pattern text;
begin
  if auth.uid() is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  if p_query is null or length(p_query) > 500 or p_limit is null or p_limit not between 1 and 200
    or p_offset is null or p_offset < 0 then raise exception 'Invalid search request' using errcode = '22023'; end if;
  pattern := '%' || replace(replace(replace(lower(p_query), E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%';
  return query select n.id, n.folder_id, n.title, n.preview, n.updated_at, n.revision
    from public.notes n where n.user_id = auth.uid() and n.deleted_at is null
      and lower(n.title || E'\n' || n.body) like pattern escape E'\\'
    order by n.updated_at desc, n.id limit p_limit offset p_offset;
end;
$$;

create or replace function notes_private.note_metadata(n public.notes)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('kind', 'note', 'id', n.id, 'folderId', n.folder_id, 'title', n.title,
    'preview', n.preview, 'characterCount', n.character_count, 'sortKey', n.sort_key,
    'updatedAt', n.updated_at, 'revision', n.revision, 'deletedAt', n.deleted_at);
$$;

create or replace function notes_private.folder_metadata(f public.note_folders)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('kind', 'folder', 'id', f.id, 'name', f.name,
    'sortKey', f.sort_key, 'revision', f.revision, 'deletedAt', f.deleted_at);
$$;

create or replace function public.notes_apply(p_operation jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid;
  operation_uuid uuid := (p_operation ->> 'id')::uuid;
  operation_kind text := p_operation ->> 'kind';
  args jsonb := p_operation -> 'args';
  fingerprint text := encode(sha256(convert_to(p_operation::text, 'UTF8')), 'hex');
  receipt public.note_operation_receipts;
  affected_notes text[] := '{}';
  affected_folders text[] := '{}';
  response jsonb;
begin
  owner_id := notes_private.lock_owner();
  if operation_uuid is null or args is null or jsonb_typeof(args) <> 'object' then
    raise exception 'Invalid operation' using errcode = '22023'; end if;
  select * into receipt from public.note_operation_receipts r
    where r.user_id = owner_id and r.operation_id = operation_uuid;
  if found then
    if receipt.request_hash <> fingerprint then raise exception 'Operation ID was reused with a different payload' using errcode = '22023'; end if;
    return receipt.response;
  end if;
  case operation_kind
    when 'saveNote' then
      perform public.notes_save(args ->> 'id', (args ->> 'revision')::bigint, args ->> 'folderId',
        args ->> 'title', args ->> 'body', nullif(args -> 'content', 'null'::jsonb));
      affected_notes := array[args ->> 'id'];
    when 'deleteNote' then
      perform public.notes_delete(args ->> 'id', (args ->> 'revision')::bigint);
      affected_notes := array[args ->> 'id'];
    when 'saveFolder' then
      perform public.note_folders_save(args ->> 'id', (args ->> 'revision')::bigint, args ->> 'name', (args ->> 'sortKey')::bigint);
      affected_folders := array[args ->> 'id'];
    when 'deleteFolder' then
      select coalesce(array_agg(id), '{}') into affected_notes from public.notes
        where user_id = owner_id and folder_id = args ->> 'id' and deleted_at is null;
      perform public.note_folders_delete(args ->> 'id', (args ->> 'revision')::bigint);
      affected_folders := array[args ->> 'id'];
    when 'reorderNotes' then
      perform public.notes_reorder('note', args -> 'items');
      select array_agg(value ->> 'id') into affected_notes from jsonb_array_elements(args -> 'items');
    when 'reorderFolders' then
      perform public.notes_reorder('folder', args -> 'items');
      select array_agg(value ->> 'id') into affected_folders from jsonb_array_elements(args -> 'items');
    else raise exception 'Unknown operation' using errcode = '22023';
  end case;
  select jsonb_build_object('records', coalesce(jsonb_agg(item), '[]'::jsonb)) into response from (
    select notes_private.note_metadata(n) as item from public.notes n where n.user_id = owner_id and n.id = any(affected_notes)
    union all
    select notes_private.folder_metadata(f) from public.note_folders f where f.user_id = owner_id and f.id = any(affected_folders)
  ) results;
  insert into public.note_operation_receipts(user_id, operation_id, request_hash, response)
    values(owner_id, operation_uuid, fingerprint, response);
  return response;
end;
$$;

create or replace function public.notes_storage_status()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('apiVersion', 2, 'initialized', coalesce(
    (select initialized from public.note_sync_state where user_id = auth.uid()), false));
$$;

-- Public mutations go through the idempotent application endpoint only.
revoke execute on function public.notes_save(text, bigint, text, text, text, jsonb) from authenticated;
revoke execute on function public.notes_delete(text, bigint) from authenticated;
revoke execute on function public.note_folders_save(text, bigint, text, bigint) from authenticated;
revoke execute on function public.note_folders_delete(text, bigint) from authenticated;
revoke execute on function public.notes_reorder(text, jsonb) from authenticated;
revoke all on all functions in schema notes_private from public, anon, authenticated;
revoke all on function public.notes_apply(jsonb) from public, anon;
revoke all on function public.notes_storage_status() from public, anon;
revoke all on function public.notes_search(text, integer, integer) from public, anon;
grant execute on function public.notes_apply(jsonb), public.notes_storage_status(), public.notes_search(text, integer, integer) to authenticated;

notify pgrst, 'reload schema';
commit;
