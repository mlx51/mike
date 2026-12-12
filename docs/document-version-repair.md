# Repair document version numbering

Use this runbook before approving the 2026-12-12 migrations numbered 15–18.
A version UUID is its identity. Its per-document number is a display label.
The database should reject a repeated non-null label within a document, even
for a deleted version. Historical unnumbered versions can remain null.

## Check before deploying

An operator should run this with a read-only connection and keep the output
in the release record. The second query reports aggregate counts only.

```sh
psql "$READ_ONLY_URL" -X -v ON_ERROR_STOP=1 -f docs/sql/document-version-preflight.sql
```

Check the actual constraints and indexes as well as the migration ledger.
An existing database can have a baseline entry even when it lacks the
unique index. Preserve any legacy display names and review mismatches
with the current filename before retiring old columns. Do not replay
historical migrations to fix these mismatches.

Check counts before upgrading. This is a targeted
repair for sparse duplicates. If there are many, first schedule a separate
batched repair with a verified backup and rerun the preflight. The repair
holds a parent lock for each affected document until that migration commits.
If a label has exhausted the integer range, stop for manual review.
Do not delete history to unblock the build.

## Deploy and verify

1. Migration 15 keeps the existing service-only RPC signature and allocates
   above the maximum label across all sources while holding the parent lock.
2. Migration 16 locks affected parents in UUID order. Within each collision,
   the earliest creation time wins the existing number, with UUID as a stable
   tie-breaker. Later copies get fresh numbers above the previous maximum.
   External references by display number alone may need clarification.
3. Migration 17 builds a unique index online outside the transaction.
   Migration 18 checks its shape and validity, then attaches it using a
   brief exclusive lock. A healthy installation reuses its existing index.
4. Repeat the preflight. Expect zero duplicates, the named unique constraint
   on `(document_id, version_number)` and its valid unique index. Keep the
   non-unique index until a separate workload review. A binary rollback does
   not undo the repair or require changing the RPC.

A failed concurrent build may leave an invalid index. Pause rollout, inspect
its definition and duplicate counts, and fix the source of any new conflicts.
For an invalid, unattached index with the exact intended definition, rebuild
it using `REINDEX INDEX CONCURRENTLY public.document_versions_doc_version_unique`
outside a transaction. Check validity before retrying the normal migration
runner. A conflicting definition needs independent review. Never mark a
failed migration as applied.
