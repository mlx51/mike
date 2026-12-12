-- Operator only, one approved key at a time. Bind review_id, row_id and
-- column_index in psql. Repeat the comparison under row locks so an edit
-- made since the report can never silently disappear.
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '5s';
select pg_advisory_xact_lock(hashtextextended('tabular_cells:' || :'review_id'::uuid, 0));
with locked as materialized (
  select c.* from public.tabular_cells c
  join public.tabular_review_rows r on r.id = c.row_id
  join public.tabular_reviews v on v.id = r.review_id
  where v.id = :'review_id'::uuid and r.id = :'row_id'::uuid
    and c.column_index = :'column_index'::integer and v.active_generation_id is null
  order by c.id
  for update of c, v
), identical as (
  select (array_agg(id order by created_at, id))[1] as keep_id
  from locked
  having count(*) > 1 and count(distinct (document_id, content, citations, status)) = 1
    and bool_and(review_id = :'review_id'::uuid and generation_id is null and status <> 'generating')
)
delete from public.tabular_cells c using locked l, identical i
where c.id = l.id and l.id <> i.keep_id
returning c.id as removed_id, i.keep_id;
commit;
