-- Run this entire file in Supabase SQL Editor as postgres.
-- Changes only the five Notes mutation helpers' application-conflict SQLSTATE.
-- No note data, revisions, RLS policies, grants or receipts are changed.
-- Existing PostgREST retry loops must then be stopped separately (see SETUP.md).
begin;

do $$
declare
  signature text;
  function_oid regprocedure;
  definition text;
begin
  foreach signature in array array[
    'public.notes_save(text,bigint,text,text,text,jsonb)',
    'public.notes_delete(text,bigint)',
    'public.note_folders_save(text,bigint,text,bigint)',
    'public.note_folders_delete(text,bigint)',
    'public.notes_reorder(text,jsonb)'
  ] loop
    function_oid := to_regprocedure(signature);
    if function_oid is null then
      raise exception 'Expected Notes function is missing: %. No hotfix changes committed.', signature;
    end if;
    definition := pg_get_functiondef(function_oid);
    -- Preserve the deployed function's entire definition except this SQLSTATE.
    if position('''40001''' in definition) > 0 then
      execute replace(definition, '''40001''', '''PT409''');
    elsif position('''PT409''' in definition) = 0 then
      raise exception 'Unrecognized Notes conflict handler in %. No hotfix changes committed.', signature;
    end if;
  end loop;
end;
$$;

notify pgrst, 'reload schema';
commit;

-- Each of the five rows must report false, true respectively.
select p.oid::regprocedure as function_name,
  position('''40001''' in pg_get_functiondef(p.oid)) > 0 as unsafe_serialization_error,
  position('''PT409''' in pg_get_functiondef(p.oid)) > 0 as http_conflict_error
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('notes_save', 'notes_delete', 'note_folders_save', 'note_folders_delete', 'notes_reorder')
order by p.oid::regprocedure::text;
