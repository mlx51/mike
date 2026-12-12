-- Migration date: 2026-12-12
-- contract: No prior release used these new RPCs. Restrict grants at creation.
-- Member departure locks the organization, then reviews and documents.
-- A document moved out of a project can be locked before its review. Take
-- KEY SHARE on the organization first so neither the org trigger nor a
-- document FK check can wait on a departure while holding the review.
-- Other editors can share this lock. Lock both ends of a move in UUID order.
create or replace function public.lock_tabular_write(p_review_id uuid, p_patch jsonb)
returns uuid language plpgsql security invoker set search_path = pg_catalog as $$
declare
  prior_org uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('tabular_cells:' || p_review_id, 0));
  select r.org_id into prior_org from public.tabular_reviews r where r.id=p_review_id;
  perform o.id from public.organizations o
    where o.id in (prior_org, (p_patch->>'org_id')::uuid,
      (select p.org_id from public.projects p where p.id=(p_patch->>'project_id')::uuid))
    order by o.id for key share;
  -- The first read was unlocked. Each caller rechecks it under its row lock.
  return prior_org;
end;
$$;
revoke all on function public.lock_tabular_write(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.lock_tabular_write(uuid,jsonb) to service_role;

-- Release A. Lock before reading, then use the committed configuration. The
-- HTTP request's snapshot can already be stale by the time it gets the lock.
create or replace function public.sync_tabular_cells(p_review_id uuid)
returns void language plpgsql security invoker set search_path = pg_catalog as $$
declare
  config jsonb;
  indexes integer[];
  prior_org uuid;
  locked_org uuid;
begin
  prior_org := public.lock_tabular_write(p_review_id, null);
  select columns_config, org_id into strict config, locked_org from public.tabular_reviews
    where id = p_review_id for no key update;
  if locked_org is distinct from prior_org then
    raise exception 'Review changed while editing' using errcode = 'PT409';
  end if;

  select coalesce(array_agg(distinct (col->>'index')::integer), '{}'::integer[])
    into indexes from jsonb_array_elements(config) as col;
  -- A malformed legacy configuration must never mean "delete everything".
  if config is null or cardinality(indexes) <> jsonb_array_length(config)
     or array_position(indexes, null) is not null then
    raise exception 'Invalid review column indexes' using errcode = '22023';
  end if;

  -- Deliberate column removals delete ordinary cells as before. Preserve
  -- historical duplicate groups intact until an operator has reviewed them.
  delete from public.tabular_cells c
    where c.review_id = p_review_id and not (c.column_index = any(indexes))
      and not exists (
        select from public.tabular_cells other
        where other.row_id = c.row_id and other.column_index = c.column_index
          and other.id <> c.id
      );

  insert into public.tabular_cells (review_id, row_id, document_id, column_index)
  select p_review_id, r.id, r.document_id, idx
  from public.tabular_review_rows r cross join unnest(indexes) idx
  where r.review_id = p_review_id
    and not exists (
      select from public.tabular_cells c
      where c.row_id = r.id and c.column_index = idx
    );
end;
$$;

revoke all on function public.sync_tabular_cells(uuid) from public, anon, authenticated;
grant execute on function public.sync_tabular_cells(uuid) to service_role;

-- A generation that spotted a hole must use the same writer. A stale
-- snapshot cannot reclaim a completed answer or a different generation.
-- Return one JSON value so PostgREST max_rows cannot truncate the claim.
-- A stale plan requires fresh input. PT409 tells PostgREST to return a conflict without retrying.
create or replace function public.claim_missing_tabular_cells(
  p_review_id uuid, p_generation_id uuid, p_cells jsonb, p_generating boolean
)
returns jsonb language plpgsql security invoker set search_path = pg_catalog as $$
declare
  claimed jsonb;
begin
  perform public.sync_tabular_cells(p_review_id);
  if not exists (
    select from public.tabular_reviews
    where id = p_review_id and active_generation_id is not distinct from p_generation_id
  ) then
    raise exception 'Review generation changed' using errcode = 'PT409';
  end if;

  with stamped as (
    update public.tabular_cells c
       set generation_id = p_generation_id,
           status = case when p_generating then 'generating' else 'pending' end
      from jsonb_to_recordset(p_cells) as target(row_id uuid, column_index integer)
     where c.review_id = p_review_id and c.row_id = target.row_id
       and c.column_index = target.column_index and c.status = 'pending'
       and c.generation_id is null and c.content is null and c.citations is null
    returning c.id, c.row_id, c.column_index, c.status, c.generation_id
  )
  select coalesce(jsonb_agg(stamped), '[]'::jsonb) into claimed from stamped;
  if jsonb_array_length(claimed) <> jsonb_array_length(p_cells) then
    raise exception 'Review cells changed' using errcode = 'PT409';
  end if;
  return claimed;
end;
$$;

revoke all on function public.claim_missing_tabular_cells(uuid, uuid, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.claim_missing_tabular_cells(uuid, uuid, jsonb, boolean)
  to service_role;
