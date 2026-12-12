# One answer per review row and column

Before upgrading an existing database, check for duplicate positions.
Migrations 10, 11 and 12 ship together. On installations with old writers,
stage the rollout as described below and pause before migration 11.
Back up the database before changing existing rows.

## Release A

Deploy the synchronization RPC and the backend that calls it. Wait until old API instances, workers and in-flight requests have drained. A client running the old read/diff/insert sequence can still create duplicates. The RPC uses a transaction-scoped advisory lock per review and reads the review configuration under a row lock. All backend paths that create cells go through it.

A human with database access runs the read-only inventory from the repo root against the intended deployment.

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f docs/sql/report-tabular-duplicates.sql
```

Each result identifies a duplicate position. The total number of extra cells is repeated on each result. An empty result means zero duplicates. Do not put answer text or citations in issue trackers or build logs.

* For an **identical** position, verify the deployment has a recoverable backup, then run the command below once per approved position using the three values from the report. The command repeats the comparison under lock and retains the oldest copy. A concurrent edit, active generation or metadata mismatch prevents deletion. A second invocation is a no-op.
* For **review** positions, keep the entire group intact. Compare the alternatives in an authorized environment and agree on a resolution with the data owner. Never choose the latest answer automatically. Rerun the inventory after resolution.

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  -v review_id="$REVIEW_ID" -v row_id="$ROW_ID" -v column_index="$COLUMN_INDEX" \
  -f docs/sql/collapse-identical-tabular-cells.sql
```

## Release B gate

Only schedule the separate unique index migration once the inventory returns no rows. Re-run the report if any old version has been restored since the check. Keep the release A backend available as the rollback target.

## Release B deployment and recovery

The first migration creates `public.tabular_cells_position_uidx` concurrently. The following transaction verifies the exact table, keys, uniqueness, readiness, validity and absence of a predicate before switching the RPC to `ON CONFLICT (row_id, column_index) DO NOTHING`. Its signature stays unchanged, so a rollback to the release A backend can keep using the same RPC.

If the build fails, keep release A running. Run the duplicate report again and check the index before retrying.

```sql
select i.indisvalid, i.indisready, i.indisunique, pg_get_indexdef(i.indexrelid)
from pg_index i
where i.indexrelid = to_regclass('public.tabular_cells_position_uidx');
```

A failed concurrent build can leave an **invalid** index that still occupies the name. After confirming it is the failed build on the correct table, resolve any duplicate groups under the procedure above. Have the database operator remove only that invalid artifact with `drop index concurrently public.tabular_cells_position_uidx` outside a transaction. If the creation file is already recorded in the migration ledger, run that same creation file explicitly to rebuild it. Retry the deployment. A name collision with another definition needs separate investigation. Never drop a valid index as part of this recovery.

Verify all three booleans are true, the indexed columns are `(row_id, column_index)` with no predicate, and the duplicate report is empty. Confirm the current function definition with `select pg_get_functiondef('public.sync_tabular_cells(uuid)'::regprocedure)` and check for the conflict clause.
