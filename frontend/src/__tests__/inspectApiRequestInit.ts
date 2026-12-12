import { beforeEach, vi } from "vitest";
import * as transport from "@/app/lib/browserRequest";

const prepare = transport.prepareBrowserRequest;

/** Endpoint suites inspect their URL and body arguments. Still use native Request validation. */
export function inspectApiRequestInit() {
    beforeEach(() => {
        const spy = vi.spyOn(transport, "prepareBrowserRequest").mockImplementation((input, init) => ({
            ...prepare(input, init),
            send: () => globalThis.fetch(input, init),
        }));
        return () => spy.mockRestore();
    });
}
