-- Migration date: 2026-12-12
-- migrate:no-transaction
-- Release B only. The operator must clear the duplicate report after all
-- release A writers are live. See docs/tabular-cell-rollout.md.
create unique index concurrently if not exists tabular_cells_position_uidx
  on public.tabular_cells (row_id, column_index);
