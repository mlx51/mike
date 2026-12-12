import type { Event, StackFrame } from "@sentry/nextjs";

type Origin = "app" | "extension" | "cross-origin" | "unknown";
type Location = { origin: Origin; path?: string };
type BrowserEvent = Event & { stacktrace?: { frames?: StackFrame[] } };

// The web app serves its own JS from Next's static chunk directory. The Word
// add-in and the Node server have different asset layouts and never use this.
function sourceLocation(value: string): Location {
    if (/^(?:chrome-extension|moz-extension|safari(?:-web)?-extension|ms-browser-extension|webkit-masked-url):\/\//i.test(value)) {
        return { origin: "extension" };
    }
    if (!/^https?:\/\//i.test(value) || !globalThis.location?.origin) return { origin: "unknown" };
    try {
        const url = new URL(value);
        if (url.origin !== globalThis.location.origin) return { origin: "cross-origin" };
        if (/^\/_next\/static\/chunks\/[\w@./()[\]~-]+\.[cm]?js$/.test(url.pathname)) {
            return { origin: "app", path: `app://${url.pathname}` };
        }
    } catch { /* Malformed or synthetic locations have no proven owner. */ }
    return { origin: "unknown" };
}

/** Classify raw locations before Next replaces URL origins, keeping each event. */
export const browserFrameAttribution = {
    name: "MikeBrowserFrameAttribution",
    processEvent(event: BrowserEvent): BrowserEvent {
        if (event.type) return event;
        const origins = new Set<Origin>();
        const ownedFrames = (frames?: StackFrame[]) => {
            if (!frames?.length) origins.add("unknown");
            return (frames ?? []).flatMap(frame => {
                const urls = [frame.filename, frame.abs_path].filter((url): url is string => Boolean(url));
                const locations = urls.map(sourceLocation);
                const first = locations[0];
                // An inconsistent filename/abs_path is one ambiguous frame.
                if (!first || locations.some(location => location.origin !== first.origin || location.path !== first.path)) {
                    origins.add("unknown");
                    return [];
                }
                origins.add(first.origin);
                const path = first.path;
                if (!path) return [];
                return [{ ...frame, filename: path, ...(frame.abs_path ? { abs_path: path } : {}) }];
            });
        };
        // Copy rather than edit the defaults' input: Dedupe remembers its
        // previous event and compares its original stack to the next one's.
        const result = { ...event };
        if (event.exception?.values) {
            result.exception = { ...event.exception, values: event.exception.values.map(value => {
                const frames = ownedFrames(value.stacktrace?.frames);
                return { ...value, stacktrace: frames.length ? { ...value.stacktrace, frames } : undefined };
            }) };
        }
        if (event.stacktrace) result.stacktrace = { frames: ownedFrames(event.stacktrace.frames) };
        if (event.debug_meta?.images) {
            result.debug_meta = { images: event.debug_meta.images.flatMap(image => {
                const path = image.code_file && sourceLocation(image.code_file).path;
                return image.type === "sourcemap" && path ? [{ ...image, code_file: path }] : [];
            }) };
        }
        if (origins.size) result.tags = { ...event.tags, script_origin: origins.size === 1 ? [...origins][0] : "mixed" };
        return result;
    },
};
