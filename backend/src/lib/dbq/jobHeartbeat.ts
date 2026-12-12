import { reportError } from "../observability/sentry";
import type { Db, DbJob } from "./types";

/**
 * A long handler opts into periodic renewal. Only one renewal may be in
 * flight, including while the handler is returning or throwing. A lost
 * acknowledgement could mean the database already rotated the token. Stop
 * renewing in that case and leave recovery to the stale-claim sweep.
 */
export function createJobHeartbeat(db: Db, job: DbJob) {
    let token = job.claimed_at;
    let timer: ReturnType<typeof setInterval> | undefined;
    let pending: Promise<void> | undefined;
    let lost = false;
    let closed = false;

    async function renew() {
        try {
            const { data, error } = await db.rpc("renew_db_job", {
                p_id: job.id,
                p_attempts: job.attempts,
                p_claimed_at: token,
            }).abortSignal(AbortSignal.timeout(15_000));
            if (error) throw error;
            if (typeof data !== "string" || !data) {
                lost = true;
                return;
            }
            // A JS Date would discard PostgreSQL microseconds, breaking CAS.
            token = data;
        } catch (error) {
            lost = true;
            reportError(error, {
                level: "warning",
                tags: { component: "dbq", stage: "heartbeat", job_kind: job.kind },
                extra: { job_id: job.id },
            });
        } finally {
            if (lost) clearInterval(timer);
        }
    }

    return {
        get token() { return token; },
        get lost() { return lost; },
        heartbeat() {
            if (timer || closed) return;
            timer = setInterval(() => {
                if (pending || lost || closed) return;
                pending = renew().finally(() => { pending = undefined; });
            }, 60_000);
            timer.unref?.();
        },
        async close() {
            closed = true;
            clearInterval(timer);
            await pending;
        },
    };
}
