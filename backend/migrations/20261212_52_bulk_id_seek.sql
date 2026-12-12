-- Migration date: 2026-12-12
-- contract: The grants apply only to these new server-side RPCs. Keep all
-- offset signatures for running binaries and rollback.
-- Bulk selection consumes a set. UUID order is unique and immutable even
-- while documents are edited. Retain all access, workspace and search filters.

create or replace function public.get_project_ids_overview_after(
  p_user_id text,
  p_user_email text,
  p_scope text,
  p_search_term text,
  p_practice text,
  p_owner_user_id text,
  p_limit integer,
  p_after_id uuid,
  p_workspace text default null
)
returns table (
  id uuid,
  user_id text
)
language sql
stable
set search_path=public,pg_temp
as $$
  select p.id, p.user_id::text as user_id
  from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
  where true
    and public.workspace_matches(p_workspace, p.org_id)
    and (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'mine' and p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end))
      or (p_scope = 'shared' and (p.user_id is null or p.user_id::text <> p_user_id))
      or (
        p_scope = 'collaborative'
        and (
          p.user_id is null
          or p.user_id::text <> p_user_id
          or public.project_access_scope(p.id, p.org_id, p.visibility) <> 'private'
        )
      )
      or (
        p_scope = 'private'
        and p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
        and public.project_access_scope(p.id, p.org_id, p.visibility) = 'private'
      )
      -- The Public and Private tabs: public is open to the whole
      -- organization; everything else, shared with individuals or not, is
      -- private.
      or (
        p_scope = 'public'
        and public.project_access_scope(p.id, p.org_id, p.visibility) = 'organization'
      )
      or (
        p_scope = 'nonpublic'
        and public.project_access_scope(p.id, p.org_id, p.visibility) <> 'organization'
      )
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(coalesce(p.name, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      or lower(coalesce(p.cm_number, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      or lower(coalesce(p.practice, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or p.practice = p_practice)
    and (p_owner_user_id is null or p.user_id = (case when p_owner_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_owner_user_id::uuid end))
    and (p_after_id is null or p.id > p_after_id)
  order by p.id
  limit greatest(1,least(coalesce(p_limit,1000),1000));
$$;
revoke all on function public.get_project_ids_overview_after(text,text,text,text,text,text,integer,uuid,text) from public,anon,authenticated;
grant execute on function public.get_project_ids_overview_after(text,text,text,text,text,text,integer,uuid,text) to service_role;

create or replace function public.get_tabular_review_ids_overview_after(
  p_user_id text,
  p_user_email text,
  p_project_id text,
  p_scope text,
  p_search_term text,
  p_limit integer,
  p_after_id uuid,
  p_workspace text default null,
  p_owner_user_id text default null
)
returns table (
  id uuid,
  user_id text
)
language sql
stable
set search_path=public,pg_temp
as $$
  select tr.id, tr.user_id::text as user_id
  from public.review_list_access(p_user_id,p_user_email,p_project_id,p_workspace) access
    join public.tabular_reviews tr on tr.id=access.review_id
  where (p_project_id is null or tr.project_id = (case when p_project_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_project_id::uuid end))
    and public.workspace_matches(p_workspace, tr.org_id)
    and (p_owner_user_id is null or tr.user_id = (case when p_owner_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_owner_user_id::uuid end))
    and (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'in-project' and tr.project_id is not null)
      or (p_scope = 'standalone' and tr.project_id is null)
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(tr.title) like
        '%' ||
        replace(
          replace(
            replace(lower(p_search_term), '\', '\\'),
            '%',
            '\%'
          ),
          '_',
          '\_'
        ) ||
        '%'
        escape '\'
    )
    and (p_after_id is null or tr.id > p_after_id)
  order by tr.id
  limit greatest(1,least(coalesce(p_limit,1000),1000));
$$;
revoke all on function public.get_tabular_review_ids_overview_after(text,text,text,text,text,integer,uuid,text,text) from public,anon,authenticated;
grant execute on function public.get_tabular_review_ids_overview_after(text,text,text,text,text,integer,uuid,text,text) to service_role;

create or replace function public.get_library_document_ids_after(
  p_user_id text,
  p_library_kind text,
  p_search_term text,
  p_file_type text,
  p_limit integer,
  p_after_id uuid,
  p_workspace text default null
)
returns table (
  id uuid,
  user_id text
)
language sql
stable
set search_path=public,pg_temp
as $$
  select d.id, d.user_id::text as user_id
  from public.documents d
  left join public.document_versions v
    on v.id = d.current_version_id
   and v.deleted_at is null
  where d.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
    and (case when p_workspace is null then true when p_workspace='personal' then d.org_id is null else d.org_id=p_workspace::uuid end)
    and d.project_id is null
    and (
      (p_library_kind = 'file' and coalesce(d.library_kind, 'file') = 'file')
      or d.library_kind = p_library_kind
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(coalesce(v.filename, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (
      p_file_type is null
      or lower(coalesce(v.file_type, '')) = lower(p_file_type)
    )
    and (p_after_id is null or d.id > p_after_id)
  order by d.id
  limit greatest(1,least(coalesce(p_limit,1000),1000));
$$;
revoke all on function public.get_library_document_ids_after(text,text,text,text,integer,uuid,text) from public,anon,authenticated;
grant execute on function public.get_library_document_ids_after(text,text,text,text,integer,uuid,text) to service_role;

create or replace function public.get_skill_ids_overview_after(
  p_user_id text,
  p_user_email text,
  p_type text,
  p_scope text,
  p_search_term text,
  p_practice text,
  p_language text,
  p_jurisdiction text,
  p_limit integer,
  p_after_id uuid,
  p_workspace text default null
)
returns table (
  id uuid,
  user_id text
)
language sql
stable
set search_path=public,pg_temp
as $$
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
    where p_after_id is null or w.id>p_after_id
  ), owned as (
    select
      w.id, w.user_id::text as user_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select
      w.id, w.user_id::text as user_id, 'shared'::text as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    -- Same org-membership arm as get_skills_overview: the ids RPC must
    -- compute the same visible set, or "select all matching" silently
    -- omits org-shared rows the list view shows.
    select
      w.id, w.user_id::text as user_id, public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 2 as sort_bucket
    from accessible w
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select distinct vw.id, vw.user_id
  from visible_skills vw
  where (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'owned' and vw.sort_bucket = 0)
      or (p_scope = 'shared' and vw.sort_bucket in (1, 2))
      or (p_scope = 'private' and vw.access_scope = 'private')
      or (
        p_scope = 'collaborative'
        and vw.access_scope in ('shared', 'organization')
      )
      or (p_scope = 'public' and vw.access_scope = 'organization')
      or (p_scope = 'nonpublic' and vw.access_scope <> 'organization')
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(vw.title) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or vw.practice = p_practice)
    and (p_language is null or vw.language = p_language)
    and (p_jurisdiction is null or vw.jurisdictions @> array[p_jurisdiction])
  order by vw.id
  limit greatest(1,least(coalesce(p_limit,1000),1000));
$$;
revoke all on function public.get_skill_ids_overview_after(text,text,text,text,text,text,text,text,integer,uuid,text) from public,anon,authenticated;
grant execute on function public.get_skill_ids_overview_after(text,text,text,text,text,text,text,text,integer,uuid,text) to service_role;
