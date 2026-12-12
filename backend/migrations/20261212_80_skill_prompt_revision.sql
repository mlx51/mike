-- Migration date: 2026-12-12
-- contract: The new trigger function has no prior callers. Only the backend can execute it directly.
-- Add the default separately to avoid rewriting existing rows. NULL is the
-- initial guard for an existing row until its first prompt change.
alter table public.skills add column if not exists prompt_revision_id uuid;
alter table public.skills alter column prompt_revision_id set default gen_random_uuid();

-- Older writers also invalidate in-flight saves. Metadata-only updates and
-- identical prompt writes leave other editors' guards valid.
create or replace function public.rotate_skill_prompt_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.prompt_md is distinct from new.prompt_md then
    new.prompt_revision_id := gen_random_uuid();
  else
    new.prompt_revision_id := old.prompt_revision_id;
  end if;
  return new;
end;
$$;

revoke all on function public.rotate_skill_prompt_revision() from public, anon, authenticated;
grant execute on function public.rotate_skill_prompt_revision() to service_role;

drop trigger if exists skill_prompt_revision on public.skills;
create trigger skill_prompt_revision
  before update of prompt_md, prompt_revision_id on public.skills
  for each row execute function public.rotate_skill_prompt_revision();
