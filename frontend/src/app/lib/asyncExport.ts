// Client half of the durable export flow: schedule the build, poll it, then
// fetch the finished artifact. Used by every caller whose payload is too big
// to build inside a request — the History CSV and bulk document zips — so the
// export survives a slow build and a closed tab alike.

import { UserVisibleError } from "@mike/client";
import {
    downloadUserExport,
    getUserExportStatus,
    startUserExport,
    type UserExportType,
} from "@/app/lib/mikeApi";

// Tests drive the loop with fake-fast polling; 2s is the interactive rate.
const POLL_MS = process.env.NODE_ENV === "test" ? 10 : 2000;

export async function runUserExport(
    type: UserExportType,
    params?: Record<string, unknown>,
): Promise<{ blob: Blob; filename: string | null }> {
    const { export_id } = await startUserExport(type, params);
    let failures = 0;
    for (;;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        let status;
        try {
            status = await getUserExportStatus(export_id);
            failures = 0;
        } catch (error) {
            // A temporary status outage does not cancel the durable build.
            if (++failures >= 3) throw error;
            continue;
        }
        if (status.status === "failed") {
            throw new UserVisibleError(
                "Mike couldn't build the export. Try again, and contact support if it keeps happening.",
                { retryable: true },
            );
        }
        if (status.status === "done") {
            const { blob, filename } = await downloadUserExport(export_id);
            return { blob, filename: filename ?? status.filename };
        }
    }
}
