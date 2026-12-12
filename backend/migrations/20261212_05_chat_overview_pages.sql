-- Migration date: 2026-12-12

create or replace function public.get_chats_overview(
  p_user_id text,
  p_user_email text,
  p_limit integer default null,
  p_offset integer default 0,
  p_before_updated_at timestamptz default null,
  p_before_id uuid default null,
  p_workspace text default null
)
returns table (
  id uuid,
  project_id uuid,
  user_id text,
  title text,
  model text,
  created_at timestamptz,
  updated_at timestamptz,
  project_name text,
  is_owner boolean,
  access_role text
)
language sql
stable
set search_path = public
as $$
-- Who is asking. The API passes the account id as text and the ladder only
-- ever compares it as text, so a value that is not a uuid matches no creator;
-- grants are stored lowercased.
with actor as materialized (
  select
    case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         then p_user_id::uuid end as id,
    case when coalesce(p_user_email, '') <> '' then lower(p_user_email) end as email
),
-- The caller's organizations, plus the one derived fact the private-content
-- fallback needs (can_access_org_private_content, inlined).
membership as materialized (
  select m.org_id, m.role,
         (o.kind = 'team' and o.deleted_at is null
          and (m.role = 'owner' or (m.role = 'admin' and m.can_access_private_content))) as opens_private
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.user_id = (select id from actor)
),
-- Projects worth a verdict. Each indexed lookup is a superset of one branch
-- of project_access_role, so no reachable project is missed; the verdict
-- below removes the rest.
project_candidates as materialized (
  select p.id from public.projects p where p.user_id = (select id from actor)
  union
  select p.id from public.projects p join membership m on m.org_id = p.org_id
  union
  select g.project_id from public.project_access_grants g where g.email = (select email from actor)
  union
  select x.item_id from public.org_private_content_access x
    where x.user_id = (select id from actor) and x.kind = 'project'
),
-- project_access_role, set-based: the same branches in the same order, one
-- row per candidate. The coalesce is its org_private_access_role fallback
-- (a private project the caller opened as an owner or permitted admin).
reachable_projects as materialized (
  select p.id, p.name,
    coalesce(
      case
        when p.org_id is not null and (o.id is null or o.deleted_at is not null) then null
        when p.archived_at is not null then null
        when p.org_id is not null then
          case
            when m.org_id is null then null
            when p.user_id = (select id from actor) then 'owner'
            when m.role = 'owner' and (p.visibility = 'organization'
                 or public.project_is_ownerless(p.id, p.user_id, p.org_id)) then 'owner'
            when ov.role = 'deny' then null
            when ov.role in ('owner', 'editor', 'viewer') then ov.role
            when p.visibility = 'organization' then 'editor'
          end
        when p.user_id = (select id from actor) then 'owner'
        else g.role
      end,
      case when x.item_id is not null and m.opens_private
                and p.archived_at is null and p.visibility = 'private' then 'viewer' end
    ) as role
  from project_candidates c
  join public.projects p on p.id = c.id
  left join public.organizations o on o.id = p.org_id
  left join membership m on m.org_id = p.org_id
  left join public.project_org_access_overrides ov
    on ov.project_id = p.id and ov.org_id = p.org_id and ov.user_id = (select id from actor)
  left join public.project_access_grants g on g.project_id = p.id and g.email = (select email from actor)
  left join public.org_private_content_access x
    on x.org_id = p.org_id and x.user_id = (select id from actor) and x.kind = 'project' and x.item_id = p.id
),
-- Direct chat grants and opened private chats for the caller; both tiny.
granted_chats as materialized (
  select g.chat_id, g.role from public.chat_access_grants g where g.email = (select email from actor)
),
opened_chats as materialized (
  select x.org_id, x.item_id from public.org_private_content_access x
  where x.user_id = (select id from actor) and x.kind = 'chat'
),
-- Each source only needs enough visible rows to fill the requested page,
-- including any skipped offset. An unbounded request still returns all rows.
page as (
  select case when p_limit is not null then
    greatest(1, least(p_limit, 100)) + greatest(coalesce(p_offset, 0), 0)::bigint
  end as wanted
),
-- Keep each scope's index condition next to the cursor, without collecting
-- all chats. Only standalone chats require active team membership here.
-- The project verdict already includes membership and private access.
eligible as not materialized (
  select c.id, c.project_id, c.user_id, c.title, c.model, c.created_at, c.updated_at,
         c.org_id, m.opens_private
  from public.chats c
  left join public.organizations o on o.id = c.org_id
  left join membership m on m.org_id = c.org_id
  where c.archived_at is null
    and public.workspace_matches(p_workspace, c.org_id)
    and (c.org_id is null or (o.id is not null and o.deleted_at is null))
    and (c.project_id is not null or o.kind is distinct from 'team' or m.org_id is not null)
    and c.updated_at <= coalesce(p_before_updated_at, 'infinity'::timestamptz)
    and (p_before_updated_at is null or c.updated_at < p_before_updated_at or c.id > p_before_id)
),
-- The three branches are disjoint. Project chats use the project verdict
-- even for their author. A direct grant outranks opened private access.
candidates as (
  (select c.*, null::text as project_name, 'owner'::text as access_role
   from eligible c
   where c.project_id is null and c.user_id = (select id from actor)
   order by c.updated_at desc, c.id
   limit (select wanted from page))
  union all
  select c.*, rp.name, rp.role
  from reachable_projects rp
  cross join lateral (
    select * from eligible c
    where c.project_id = rp.id
    order by c.updated_at desc, c.id
    limit (select wanted from page)
  ) c
  where rp.role is not null
  union all
  select c.*, null::text, coalesce(g.role, 'viewer')
  from (select chat_id from granted_chats union select item_id from opened_chats) shared
  join eligible c on c.id = shared.chat_id
  left join granted_chats g on g.chat_id = c.id
  left join opened_chats x on x.item_id = c.id and x.org_id = c.org_id
  where c.project_id is null
    and (c.user_id = (select id from actor)) is not true
    and (g.role is not null or (x.item_id is not null and c.opens_private))
)
select c.id, c.project_id, c.user_id::text, c.title, c.model, c.created_at, c.updated_at,
       c.project_name, coalesce(c.user_id = (select id from actor), false), c.access_role
from candidates c
order by c.updated_at desc, c.id
limit case when p_limit is null then null else greatest(1, least(p_limit, 100)) end
offset greatest(coalesce(p_offset, 0), 0);
$$;
