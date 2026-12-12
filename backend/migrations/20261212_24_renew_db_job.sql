-- Migration date: 2026-12-12
-- contract: No prior release used this new function. Restrict access at creation.
-- Keep the token opaque to the worker. A single UPDATE serializes renewal
-- with claim_db_jobs and claim_db_job and rechecks the old token after a wait.
create or replace function public.renew_db_job(
  p_id uuid, p_attempts integer, p_claimed_at timestamptz
)
returns timestamptz language sql security invoker set search_path = '' as $$
  update public.db_jobs
    set claimed_at = greatest(clock_timestamp(), claimed_at + interval '1 microsecond')
    where id = p_id and status = 'running'
      and attempts = p_attempts and claimed_at = p_claimed_at
      -- Same expiry as the runner's STALE_SECONDS. A paused process may
      -- not bring its expired lease back to life, even before a reclaim.
      and claimed_at >= clock_timestamp() - interval '600 seconds'
    returning claimed_at;
$$;
revoke all on function public.renew_db_job(uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function public.renew_db_job(uuid, integer, timestamptz)
  to service_role;
