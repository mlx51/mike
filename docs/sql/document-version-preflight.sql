-- Read-only companion to docs/document-version-repair.md. No row content.
-- Compare the surviving effects of 20260606_oss_schema_diff.sql. Later
-- releases widened user_api_keys_provider_check, so show its current text.
with required(table_name, column_name, type_name) as (values
    ('user_profiles','title_model','text'), ('user_profiles','quote_model','text'),
    ('user_profiles','mfa_on_login','boolean'),
    ('document_versions','filename','text'), ('document_versions','file_type','text'),
    ('document_versions','size_bytes','integer'), ('document_versions','page_count','integer'),
    ('courtlistener_citation_index','id','bigint'), ('courtlistener_citation_index','volume','text'),
    ('courtlistener_citation_index','reporter','text'), ('courtlistener_citation_index','page','text'),
    ('courtlistener_citation_index','type','integer'), ('courtlistener_citation_index','cluster_id','bigint'),
    ('courtlistener_citation_index','date_created','timestamp with time zone'),
    ('courtlistener_citation_index','date_modified','timestamp with time zone'),
    ('courtlistener_opinion_cluster_index','id','bigint'), ('courtlistener_opinion_cluster_index','case_name','text'),
    ('courtlistener_opinion_cluster_index','case_name_short','text'),
    ('courtlistener_opinion_cluster_index','case_name_full','text'), ('courtlistener_opinion_cluster_index','slug','text'),
    ('courtlistener_opinion_cluster_index','date_filed','date'), ('courtlistener_opinion_cluster_index','citation_count','integer'),
    ('courtlistener_opinion_cluster_index','precedential_status','text'),
    ('courtlistener_opinion_cluster_index','filepath_pdf_harvard','text'),
    ('courtlistener_opinion_cluster_index','filepath_json_harvard','text'),
    ('courtlistener_opinion_cluster_index','docket_id','bigint')
)
select
  (select array_agg(r.table_name||'.'||r.column_name) from required r
    where not exists (select from information_schema.columns c where c.table_schema='public'
      and c.table_name=r.table_name and c.column_name=r.column_name and c.data_type=r.type_name)) as missing_or_wrong_type,
  (select array_agg(table_name||'.'||column_name) from information_schema.columns where table_schema='public'
    and ((table_name='document_versions' and column_name='display_name')
      or (table_name='documents' and column_name in ('filename','file_type','size_bytes','page_count','structure_tree')))) as legacy_columns,
  (select array_agg(tablename||'.'||policyname) from pg_policies where schemaname='public'
    and policyname in ('cl_citation_read','cl_cluster_read','user_api_keys_own')) as obsolete_policies,
  (select array_agg(relname) from pg_class where relnamespace='public'::regnamespace and not relrowsecurity
    and relname in ('courtlistener_citation_index','courtlistener_opinion_cluster_index','user_api_keys')) as missing_rls,
  (select array_agg(distinct table_name) from information_schema.table_privileges where table_schema='public'
    and grantee in ('anon','authenticated','PUBLIC')
    and table_name in ('courtlistener_citation_index','courtlistener_opinion_cluster_index')) as excess_grants,
  (select array_agg(conname||' '||pg_get_constraintdef(oid) order by conname) from pg_constraint where connamespace='public'::regnamespace
    and conname in ('document_versions_doc_version_unique','user_api_keys_provider_check',
      'courtlistener_citation_index_pkey','courtlistener_opinion_cluster_index_pkey')) as constraints,
  (select array_agg(pg_get_indexdef(indexrelid)||' valid='||indisvalid order by indexrelid::regclass::text)
    from pg_index where indexrelid in (to_regclass('public.document_versions_doc_version_unique'),
      to_regclass('public.document_versions_doc_vnum_idx'), to_regclass('public.courtlistener_citation_lookup_idx'),
      to_regclass('public.courtlistener_citation_cluster_idx'))) as indexes,
  (select exists(select from public.schema_migrations where filename='20260606_oss_schema_diff.sql')) as ledger_entry;

-- Run this aggregate separately when authorized to inspect production data.
select count(*) as duplicate_groups, coalesce(sum(copies - 1), 0) as numbers_to_change
from (
  select count(*) as copies from public.document_versions where version_number is not null
  group by document_id, version_number having count(*) > 1
) duplicate_numbers;
