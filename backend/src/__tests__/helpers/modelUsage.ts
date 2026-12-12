import type { UsageContext } from "../../lib/llm/types";

/** The usage context tests pass where the code under test requires one. */
export const TEST_USAGE: UsageContext = {
    userId: "00000000-0000-4000-8000-000000000001",
    orgId: null,
    surface: "chat",
};
