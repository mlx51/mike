-- Migration date: 2026-12-12
-- contract: No prior release could call this new function. Limit access at creation.
-- A document's active pointer and the bytes beneath that pointer can change
-- independently. Lock parent then source, matching publish_playbook_review.
-- The authorized backend has already uploaded to a new, unique storage key.
create or replace function public.publish_document_edits(
  p_document_id uuid,
  p_expected_version_id uuid,
  p_expected_storage_path text,
  p_expected_sha256 text,
  p_reuse boolean,
  p_version jsonb,
  p_edits jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_current uuid;
  v_version_id uuid;
  v_number integer;
  v_filename text;
  v_created jsonb;
  v_path text := p_version->>'storage_path';
  v_hash text := p_version->>'content_sha256';
  v_size integer := (p_version->>'size_bytes')::integer;
begin
  if p_reuse is null or p_expected_version_id is null or p_expected_storage_path is null
     or nullif(v_path, '') is null or v_path = p_expected_storage_path
     or v_hash is null or v_hash !~ '^[a-f0-9]{64}$' or v_size is null or v_size <= 0
     or jsonb_typeof(p_edits) is distinct from 'array'
     or (not p_reuse and jsonb_array_length(p_edits) = 0) then
    raise exception 'invalid_document_publication' using errcode = '22023';
  end if;

  select current_version_id into v_current from public.documents
    where id = p_document_id for update;
  if not found or v_current is distinct from p_expected_version_id then
    return jsonb_build_object('disposition', 'source_changed');
  end if;
  -- Autosave updates this row directly. Its row lock makes us wait for an
  -- in-flight save and recheck the predicate against its committed result.
  -- Legacy versions may have no hash, so the immutable path matters too.
  select version_number, filename into v_number, v_filename
    from public.document_versions
    where id = v_current and document_id = p_document_id and deleted_at is null
      and storage_path = p_expected_storage_path
      and content_sha256 is not distinct from p_expected_sha256
    for update;
  if not found then
    return jsonb_build_object('disposition', 'source_changed');
  end if;

  if p_reuse then
    -- Later edits in one turn rewrite the current version, keeping its
    -- identity. Its cleanup and text-revision triggers still run.
    v_version_id := v_current;
    update public.document_versions set
      storage_path = v_path, content_sha256 = v_hash, size_bytes = v_size,
      file_type = 'docx', pdf_storage_path = null, page_count = null
      where id = v_version_id;
  else
    -- Inherit the locked active version's name even after a restore or rename.
    v_filename := coalesce(nullif(btrim(v_filename), ''), 'Untitled document');
    v_created := public.create_document_version(p_document_id, jsonb_build_object(
      'source', 'assistant_edit', 'storage_path', v_path, 'content_sha256', v_hash,
      'file_type', 'docx', 'size_bytes', v_size, 'filename', v_filename
    ), false);
    v_version_id := (v_created->>'id')::uuid;
    v_number := (v_created->>'version_number')::integer;
  end if;

  insert into public.document_edits(
    id, document_id, version_id, change_id, del_w_id, ins_w_id,
    deleted_text, inserted_text, context_before, context_after
  )
  select e.id, p_document_id, v_version_id, e.change_id, e.del_w_id, e.ins_w_id,
    e.deleted_text, e.inserted_text, e.context_before, e.context_after
  from jsonb_to_recordset(p_edits) as e(
    id uuid, change_id text, del_w_id text, ins_w_id text,
    deleted_text text, inserted_text text, context_before text, context_after text
  );

  if not p_reuse and not public.activate_document_version(p_document_id, v_version_id) then
    raise exception 'document_activation_failed' using errcode = 'P0002';
  end if;
  return jsonb_build_object('disposition', 'published', 'version_id', v_version_id,
    'version_number', v_number, 'filename', v_filename);
end;
$$;
revoke all on function public.publish_document_edits(uuid, uuid, text, text, boolean, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.publish_document_edits(uuid, uuid, text, text, boolean, jsonb, jsonb)
  to service_role;
