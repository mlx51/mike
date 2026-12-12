-- Read-only. Reports keys and counts only, never answers or citations.
-- No output rows means the unique index can be built after old writers drain.
select r.review_id, c.row_id, c.column_index, count(*) as copies,
       sum(count(*) - 1) over () as total_extra_cells,
       case when count(distinct (c.document_id, c.content, c.citations, c.status)) = 1
             and bool_and(c.review_id = r.review_id and c.generation_id is null
                          and c.status <> 'generating')
            then 'identical' else 'review' end as disposition
from public.tabular_cells c join public.tabular_review_rows r on r.id = c.row_id
group by r.review_id, c.row_id, c.column_index
having count(*) > 1
order by r.review_id, c.row_id, c.column_index;
