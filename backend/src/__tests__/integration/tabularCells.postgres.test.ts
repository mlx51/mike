import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const container = process.env.MIKE_TEST_POSTGRES_CONTAINER;
const database = `mike_tabular_cells_${process.pid}_${Date.now()}`;
const args = ["exec", "-i", container!, "psql", "-U", "postgres", "-d", database, "-XqAt", "-v", "ON_ERROR_STOP=1"];
const sql = (input: string) => execFileSync("docker", args, {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
}).trim();
const session = (input: string) => new Promise<void>((resolve, reject) => {
    const child = execFile("docker", args, (error, _, stderr) =>
        error ? reject(new Error(stderr || error.message)) : resolve());
    child.stdin!.end(input);
});
const file = (path: string) => readFileSync(path, "utf8");
const review = crypto.randomUUID();
const row = crypto.randomUUID();
const generation = crypto.randomUUID();
const sync = `select public.sync_tabular_cells('${review}');`;
const claim = (column: number) => `select public.claim_missing_tabular_cells(
    '${review}', '${generation}', '[{"row_id":"${row}","column_index":${column}}]', false);`;

const serializedWriter = () => file("migrations/20261212_10_sync_tabular_cells.sql");
const index = () => file("migrations/20261212_11_tabular_cell_positions.sql");
const upsert = () => file("migrations/20261212_12_upsert_tabular_cells.sql");
const isUpsert = () => sql(`select position('on conflict (row_id, column_index)' in
    pg_get_functiondef('public.sync_tabular_cells(uuid)'::regprocedure)) > 0`);

describe.skipIf(!container).each(["A", "B"])("tabular cell identity, release %s", (release) => {
    let created = false;
    beforeAll(() => {
        execFileSync("docker", ["exec", container!, "createdb", "-U", "postgres", database]);
        created = true;
        sql(`create schema auth;
            create table auth.users (id uuid primary key, email text,
                raw_user_meta_data jsonb default '{}', created_at timestamptz default now());`);
        sql(file("schema.sql"));
        expect(isUpsert()).toBe("t");
    }, 60_000);

    afterAll(() => {
        if (created) execFileSync("docker", ["exec", container!, "dropdb", "-U", "postgres", "--force", database]);
    });

    beforeEach(() => {
        if (release === "A") {
            sql("drop index if exists public.tabular_cells_position_uidx;");
            sql(serializedWriter());
        }
        sql(`delete from public.tabular_reviews;
            insert into public.tabular_reviews(id, columns_config)
            values ('${review}', '[{"index":0},{"index":1}]');
            insert into public.tabular_review_rows(id, review_id, label, row_type)
            values ('${row}', '${review}', 'Folder', 'folder');`);
    });

    it("keeps the lock helper and both writers backend-only across repeated upgrades", () => {
        const migration = release === "A" ? serializedWriter() : index() + upsert();
        for (const setup of ["", migration + migration]) {
            expect(sql(setup + `
                select bool_and(has_function_privilege('service_role', signature, 'execute')
                  and not has_function_privilege('anon', signature, 'execute')
                  and not has_function_privilege('authenticated', signature, 'execute'))
                from (values ('public.lock_tabular_write(uuid,jsonb)'),
                    ('public.sync_tabular_cells(uuid)'),
                    ('public.claim_missing_tabular_cells(uuid,uuid,jsonb,boolean)')) f(signature);`)).toBe("t");
        }
    });

    it("fills a grid past max_rows once across sessions and preserves saved answers", async () => {
        sql(`insert into public.tabular_review_rows(review_id, label, row_type)
            select '${review}', i::text, 'folder' from generate_series(1, 600) i;
            insert into public.tabular_cells(review_id, row_id, column_index, status, content, citations)
            values ('${review}', '${row}', 0, 'done', 'paid', '[1]');`);
        const before = sql("select cache_revision from public.tabular_cells");
        await Promise.all(Array.from({ length: 5 }, () => session(`begin; ${sync} select pg_sleep(0.1); commit;`)));
        expect(sql("select count(*), count(distinct (row_id,column_index)) from public.tabular_cells")).toBe("1202|1202");
        sql(`update public.tabular_reviews set columns_config = '[{"index":0},{"index":2}]'; ${sync}`);
        expect(sql("select count(*) from public.tabular_cells where column_index = 1")).toBe("0");
        expect(sql("select count(*) from public.tabular_cells where column_index = 2")).toBe("601");
        expect(sql("select content, citations, cache_revision from public.tabular_cells where status = 'done'"))
            .toBe(`paid|[1]|${before}`);
    });

    it("serializes generation with sync and rolls back a stale claim", async () => {
        sql(`update public.tabular_reviews set active_generation_id = '${generation}';`);
        await Promise.all([session(claim(1)), session(sync)]);
        expect(sql("select count(*), count(generation_id) from public.tabular_cells")).toBe("2|1");
        sql("update public.tabular_cells set status='done',content='paid',generation_id=null where column_index=0");
        expect(() => sql(claim(0))).toThrow();
        expect(sql("select content from public.tabular_cells where column_index=0")).toBe("paid");
        sql("update public.tabular_reviews set active_generation_id = null");
        expect(() => sql(claim(1))).toThrow();
    });

    if (release === "B") {
        it("rejects a second writer bypassing the RPC on a fresh install", () => {
            sql(sync);
            expect(() => sql(`insert into public.tabular_cells(review_id,row_id,column_index)
                values ('${review}','${row}',0)`)).toThrow(/tabular_cells_position_uidx/);
            expect(sql("select count(*) from public.tabular_cells")).toBe("2");
        });
        return;
    }

    it("keeps release A active through a failed concurrent build and reattempt", () => {
        const insert = `insert into public.tabular_cells(review_id,row_id,column_index)
            values ('${review}','${row}',0);`;
        sql(insert + insert);
        expect(() => sql(index())).toThrow(/could not create unique index/);
        expect(sql("select indisvalid from pg_index where indexrelid='public.tabular_cells_position_uidx'::regclass")).toBe("f");
        // IF NOT EXISTS by itself succeeds here, even though there is no usable arbiter.
        sql(index());
        expect(() => sql(upsert())).toThrow(/Missing or invalid/);
        expect(isUpsert()).toBe("f");
        expect(sql("select count(*) from public.tabular_cells")).toBe("2");
        sql(String.raw`\set review_id ${review}
\set row_id ${row}
\set column_index 0
` + file("scripts/collapse-identical-tabular-cells.sql"));
        sql("drop index concurrently public.tabular_cells_position_uidx;");
        sql(index());
        sql(upsert());
        expect(isUpsert()).toBe("t");
        sql(sync + sync);
        expect(sql("select count(*) from public.tabular_cells")).toBe("2");
        expect(() => sql(insert)).toThrow(/tabular_cells_position_uidx/);
    });

    it("reports conflicts without answer text and collapses only an unchanged, identical group", () => {
        sql(`insert into public.tabular_cells(review_id,row_id,column_index,content,citations,status)
            select '${review}', '${row}', col, answer, refs::jsonb, 'done'
            from (values (0,'private','[1]'),(0,'private','[1]'),
                         (1,'private','[1]'),(1,'private','[2]'),
                         (2,'private','[1]'),(2,'other','[1]'),
                         (3,null,null),(3,null,null)) fixtures(col,answer,refs);
            ${sync}`);
        const report = file("scripts/report-tabular-duplicates.sql");
        expect(sql(report).split("\n")).toEqual(["identical", "review", "review", "identical"]
            .map((action, column) => `${review}|${row}|${column}|2|4|${action}`));
        sql("update public.tabular_cells set content='edited' where id = (select id from public.tabular_cells where column_index=3 limit 1)");
        for (const col of [0, 0, 1, 2, 3]) {
            sql(`\\set review_id ${review}\n\\set row_id ${row}\n\\set column_index ${col}\n` +
                file("scripts/collapse-identical-tabular-cells.sql"));
        }
        expect(sql("select column_index,count(*) from public.tabular_cells group by 1 order by 1"))
            .toBe("0|1\n1|2\n2|2\n3|2");
        expect(sql(report)).not.toContain("private");
    });
});
