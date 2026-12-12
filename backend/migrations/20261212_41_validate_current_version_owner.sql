-- Migration date: 2026-12-12
-- Separate transaction. Stop on inconsistent history rather than guessing
-- which version is authoritative or silently breaking a live pointer.
alter table public.documents validate constraint documents_current_version_owner_fk;
