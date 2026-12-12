// The PUBLIC schema of a fresh installation already has this constraint.
// Remove it ONLY in the throwaway database we create here to simulate drift.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const container = process.env.MIKE_TEST_POSTGRES_CONTAINER;
const db = `version_repair_${process.pid}_${Date.now()}`;
const sql = (input: string) => execFileSync("docker", [
    "exec", "-i", container!, "psql", "-U", "postgres", "-d", db, "-XqAt", "-v", "ON_ERROR_STOP=1",
], { input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }).trim();
const file = (path: string) => readFileSync(path, "utf8");
const migrations = [
    "15_allocate_document_version_numbers",
    "16_repair_duplicate_version_numbers",
    "17_index_document_version_numbers",
    "18_enforce_document_version_numbers",
].map(name => file(`migrations/20261212_${name}.sql`));
const key = "document_versions_doc_version_unique";
const removeKey = `alter table public.document_versions drop constraint ${key};`;
const doc = "'00000000-0000-4000-8000-000000000001'";
const duplicate = `insert into public.document_versions(document_id, version_number) values (${doc}, 1);`;

describe.skipIf(!container)("document version number reconciliation", () => {
    let baseline: string;
    beforeAll(() => {
        execFileSync("docker", ["exec", container!, "createdb", "-U", "postgres", db]);
        sql("create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb default '{}',created_at timestamptz default now());");
        sql(file("schema.sql"));
        baseline = sql(file("scripts/schema-fingerprint.sql"));
    }, 60_000);
    afterAll(() => {
        execFileSync("docker", ["exec", container!, "dropdb", "-U", "postgres", db]);
    });

    it("rejects an invalid index, renumbers only later copies, and converges to the fresh catalogue", () => {
        sql(`${removeKey}
            insert into public.documents(id) values (${doc});
            insert into public.document_versions(id, document_id, version_number, source, storage_path, created_at)
            select ('00000000-0000-4000-8000-00000000000'||i)::uuid, ${doc}, n, source,
                'test/'||i, timestamptz '2026-01-01' + hours * interval '1 hour'
            from (values (1,1,'upload',1), (2,1,'generated',1), (3,7,'assistant_edit',2),
                         (4,7,'sandbox_output',4), (5,1,'generated',3),
                         (6,null,'user_accept',1), (7,null,'user_reject',1)) as v(i,n,source,hours);
            insert into public.document_edits(document_id,version_id,change_id)
                select document_id,id,'edit' from public.document_versions;
            update public.documents set current_version_id =
                (select id from public.document_versions where storage_path='test/5');`);
        const identity = `select v.id,v.storage_path,e.id,d.current_version_id from public.document_versions v
            join public.document_edits e on e.version_id=v.id join public.documents d on v.document_id=d.id order by v.id`;
        const before = sql(identity);
        expect(sql(file("scripts/document-version-preflight.sql"))).toContain("2|3");
        // A failed concurrent build leaves its name occupied. IF NOT EXISTS
        // must not let the following migration report success.
        expect(() => sql(migrations[2])).toThrow(/could not create unique index/);
        expect(() => sql(migrations[3])).toThrow(/Invalid document version index/);
        sql(`drop index concurrently public.${key};`);
        for (let pass = 0; pass < 2; pass++) {
            for (const migration of migrations) sql(migration);
            expect(sql("select coalesce(version_number::text,'-') from public.document_versions order by id"))
                .toBe("1\n8\n7\n10\n9\n-\n-");
            expect(sql(identity)).toEqual(before);
            expect(sql(file("scripts/schema-fingerprint.sql"))).toEqual(baseline);
        }
        expect(() => sql(duplicate)).toThrow(/duplicate key/);
        expect(sql(`select public.create_document_version(${doc},'{"source":"assistant_edit"}')->>'version_number'`)).toBe("11");
        for (const role of ["anon", "authenticated"]) {
            expect(sql(`select has_function_privilege('${role}', 'public.create_document_version(uuid,jsonb,boolean)', 'execute')`)).toBe("f");
        }
    }, 60_000);
});
