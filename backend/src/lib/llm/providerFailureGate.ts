import type { ProviderKeySource } from "./providerErrors";
import type { UsageContext } from "./types";

const STALL_LIMIT = 3;
const COOLDOWN_MS = 30_000;
const MAX_SCOPES = 4096;
type State = { stalls: number; retryAt: number; probing: boolean };
const failures = new Map<string, State>();

export function providerScope(
  provider: string, source: ProviderKeySource | undefined, usage?: UsageContext,
) {
  // Never let one customer's private endpoint disable another customer's key.
  const owner = source === "deployment" ? "shared"
    : source === "org" && usage?.orgId ? usage.orgId : usage?.userId;
  return JSON.stringify([provider, source, owner]);
}

/** Local admission only. A completed call is evidence that this route works.
 * Only a provider timer expiry is a stall. A caller abort is neutral. */
export function admitProvider(scope: string) {
  const state = failures.get(scope);
  const probe = !!state?.retryAt;
  if (probe) {
    if (state.probing || performance.now() < state.retryAt) {
      throw new Error("Provider temporarily unavailable after repeated timeouts. Try again shortly.");
    }
    state.probing = true;
  }

  let settled = false;
  return (outcome: "stall" | "success" | "cancelled") => {
    if (settled) return;
    settled = true;
    const current = failures.get(scope);
    // A slow pre-outage request must not release a later probe.
    if (current?.retryAt && (!probe || current !== state)) return;
    if (outcome === "cancelled") {
      if (probe && current === state) state.probing = false;
      return;
    }
    failures.delete(scope);
    if (outcome === "success") return;
    const stalls = (current?.stalls ?? 0) + 1;
    if (failures.size >= MAX_SCOPES) failures.delete(failures.keys().next().value!);
    failures.set(scope, {
      stalls,
      retryAt: stalls >= STALL_LIMIT ? performance.now() + COOLDOWN_MS : 0,
      probing: false,
    });
  };
}
