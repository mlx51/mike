import { completeWithProvider, streamWithProvider } from "./providers";
import type {
    StreamChatParams,
    StreamChatResult,
    UsageContext,
    CompleteProviderParams,
} from "./types";

export * from "./types";
export * from "./models";

/**
 * Who a call's tokens are recorded against is required here, the door every
 * caller uses, so a new call site cannot go unrecorded.
 */
export async function streamChatWithTools(
    params: StreamChatParams & { usage: UsageContext },
): Promise<StreamChatResult> {
    return streamWithProvider(params);
}

export async function completeText(
    params: Omit<CompleteProviderParams, "onUsage">,
): Promise<string> {
    return completeWithProvider(params);
}
