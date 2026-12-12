-- Migration date: 2026-12-12
-- contract: Preserves existing service-only grants from release A.
-- A failed concurrent build can leave an invalid index. IF NOT EXISTS
-- accepts such a name on retry, so verify the actual conflict arbiter.
do $$
begin
  if not exists (
    select from pg_catalog.pg_index i
    join pg_catalog.pg_attribute r on r.attrelid = i.indrelid and r.attname = 'row_id'
    join pg_catalog.pg_attribute c on c.attrelid = i.indrelid and c.attname = 'column_index'
    where i.indexrelid = to_regclass('public.tabular_cells_position_uidx')
      and i.indrelid = 'public.tabular_cells'::regclass
      and i.indisvalid and i.indisready and i.indisunique and i.indimmediate
      and i.indpred is null and i.indnkeyatts = 2
      and i.indkey[0] = r.attnum and i.indkey[1] = c.attnum
  ) then
    raise exception 'Missing or invalid tabular_cells_position_uidx. See docs/tabular-cell-rollout.md before retrying.';
  end if;
end;
$$;

-- Lock before reading, then use the committed configuration. The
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

  delete from public.tabular_cells c
    where c.review_id = p_review_id and not (c.column_index = any(indexes));

  -- Skip known positions to avoid the insert trigger for unchanged cells.
  -- ON CONFLICT protects races with writers outside the advisory lock.
  insert into public.tabular_cells (review_id, row_id, document_id, column_index)
  select p_review_id, r.id, r.document_id, idx
  from public.tabular_review_rows r cross join unnest(indexes) idx
  where r.review_id = p_review_id
    and not exists (
      select from public.tabular_cells c
      where c.row_id = r.id and c.column_index = idx
    )
  on conflict (row_id, column_index) do nothing;
end;
$$;

revoke all on function public.sync_tabular_cells(uuid) from public, anon, authenticated;
grant execute on function public.sync_tabular_cells(uuid) to service_role;
