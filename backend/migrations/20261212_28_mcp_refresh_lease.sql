-- Migration date: 2026-12-12
-- contract: Neither RPC existed in a prior release. Restrict access at creation.
alter table public.user_mcp_oauth_tokens
  add column if not exists refresh_owner uuid,
  add column if not exists refresh_until timestamptz;

-- The UPDATE serializes contenders, then releases the row before network I/O.
create or replace function public.claim_mcp_refresh(
  p_connector uuid, p_grant uuid, p_previous text, p_owner uuid
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  update public.user_mcp_oauth_tokens
    set refresh_owner = p_owner, refresh_until = clock_timestamp() + interval '60 seconds'
    where connector_id = p_connector and grant_id = p_grant
      and encrypted_refresh_token = p_previous and p_owner is not null
      and (refresh_until is null or refresh_until <= clock_timestamp());
  return found;
end;
$$;

-- Null patch releases a failed attempt. A successful rotation always
-- re-encrypts even a retained refresh token, advancing the comparison value.
create or replace function public.finish_mcp_refresh(
  p_connector uuid, p_grant uuid, p_previous text, p_owner uuid, p_patch jsonb
) returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_patch is null then
    update public.user_mcp_oauth_tokens set refresh_owner = null, refresh_until = null
      where connector_id = p_connector and grant_id = p_grant and refresh_owner = p_owner;
    return found;
  end if;
  update public.user_mcp_oauth_tokens set
    encrypted_access_token = p_patch->>'encrypted_access_token',
    access_token_iv = p_patch->>'access_token_iv',
    access_token_tag = p_patch->>'access_token_tag',
    encrypted_refresh_token = p_patch->>'encrypted_refresh_token',
    refresh_token_iv = p_patch->>'refresh_token_iv',
    refresh_token_tag = p_patch->>'refresh_token_tag',
    token_type = p_patch->>'token_type',
    expires_at = (p_patch->>'expires_at')::timestamptz,
    scope = coalesce(p_patch->>'scope', scope),
    updated_at = clock_timestamp(),
    refresh_owner = null, refresh_until = null
    where connector_id = p_connector and grant_id = p_grant and refresh_owner = p_owner
      and encrypted_refresh_token = p_previous and refresh_until > clock_timestamp();
  return found;
end;
$$;
revoke all on function public.claim_mcp_refresh(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.finish_mcp_refresh(uuid, uuid, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.claim_mcp_refresh(uuid, uuid, text, uuid) to service_role;
grant execute on function public.finish_mcp_refresh(uuid, uuid, text, uuid, jsonb) to service_role;
