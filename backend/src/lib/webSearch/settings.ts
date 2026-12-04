import { isDesktopBackend, usesDesktopPi } from "../llm/desktopMode";

export const KEYED_WEB_SEARCH_BACKENDS = ["brave", "tavily", "deepseek"] as const;

export type KeyedWebSearchBackend = (typeof KEYED_WEB_SEARCH_BACKENDS)[number];
export type WebSearchBackend = KeyedWebSearchBackend | "duckduckgo";

export const isKeyedWebSearchBackend = (value: string): value is KeyedWebSearchBackend =>
    (KEYED_WEB_SEARCH_BACKENDS as readonly string[]).includes(value);

export const WEB_SEARCH_FAMILY_CHOICES = {
    claude: ["provider", "duckduckgo", ...KEYED_WEB_SEARCH_BACKENDS, "off"],
    openai: ["provider", "duckduckgo", ...KEYED_WEB_SEARCH_BACKENDS, "off"],
    other: ["duckduckgo", ...KEYED_WEB_SEARCH_BACKENDS, "off"],
} as const;

export type WebSearchFamily = keyof typeof WEB_SEARCH_FAMILY_CHOICES;

export type WebSearchSettings = {
    enabled: boolean;
    /** Runtime capability returned to settings clients, never stored. */
    desktopSearch?: "pi" | "ai-sdk";
} & {
    [F in WebSearchFamily]: (typeof WEB_SEARCH_FAMILY_CHOICES)[F][number];
};

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
    enabled: false,
    claude: "provider",
    openai: "provider",
    other: "off",
};

export function defaultWebSearchSettings(): WebSearchSettings {
    if (!isDesktopBackend()) return DEFAULT_WEB_SEARCH_SETTINGS;
    const pi = usesDesktopPi();
    return {
        enabled: true,
        desktopSearch: pi ? "pi" : "ai-sdk",
        claude: pi ? "duckduckgo" : "provider",
        openai: pi ? "duckduckgo" : "provider",
        other: "duckduckgo",
    };
}

const WEB_SEARCH_FAMILIES = Object.keys(
    WEB_SEARCH_FAMILY_CHOICES,
) as WebSearchFamily[];

/** Every field a web search update may name. */
export const WEB_SEARCH_FIELDS = ["enabled", ...WEB_SEARCH_FAMILIES] as const;

export type WebSearchField = (typeof WEB_SEARCH_FIELDS)[number];

function availableChoices(family: WebSearchFamily) {
    return WEB_SEARCH_FAMILY_CHOICES[family].filter(
        (choice) =>
            (choice !== "duckduckgo" || isDesktopBackend()) &&
            (choice !== "provider" || !usesDesktopPi()),
    );
}

export function isWebSearchChoice<F extends WebSearchFamily>(
    family: F,
    value: unknown,
): value is WebSearchSettings[F] {
    return (availableChoices(family) as readonly unknown[]).includes(value);
}

/**
 * Settings from a stored JSON value, which holds only the choices that differ
 * from the default (a person's in user_profiles.web_search, an
 * organization's in organizations.web_search). Anything missing or no longer
 * valid reads as its default.
 */
export function webSearchSettingsFromStored(stored: unknown): WebSearchSettings {
    const defaults = defaultWebSearchSettings();
    const record =
        stored && typeof stored === "object" && !Array.isArray(stored)
            ? (stored as Record<string, unknown>)
            : {};
    const choice = <F extends WebSearchFamily>(
        family: F,
    ): WebSearchSettings[F] => {
        const value = record[family];
        return isWebSearchChoice(family, value) ? value : defaults[family];
    };
    return {
        ...defaults,
        enabled:
            typeof record.enabled === "boolean"
                ? record.enabled
                : defaults.enabled,
        claude: choice("claude"),
        openai: choice("openai"),
        other: choice("other"),
    };
}

/** Update only the submitted fields. Other saved choices may belong to a different model layer. */
export function webSearchSettingsToStored(
    update: Partial<WebSearchSettings>,
    previous: unknown = {},
): Record<string, unknown> {
    const defaults = defaultWebSearchSettings();
    const stored: Record<string, unknown> =
        previous && typeof previous === "object" && !Array.isArray(previous)
            ? { ...previous }
            : {};
    for (const field of WEB_SEARCH_FIELDS) {
        const value = update[field];
        if (value === undefined) continue;
        if (value === defaults[field]) delete stored[field];
        else stored[field] = value;
    }
    return stored;
}

/**
 * Validate a partial update: a JSON object naming at least one field, each
 * with an allowed value.
 */
export function parseWebSearchUpdate(
    body: unknown,
):
    | { ok: true; update: Partial<WebSearchSettings> }
    | { ok: false; detail: string } {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { ok: false, detail: "Expected a JSON object" };
    }
    const raw = body as Record<string, unknown>;
    const unsupported = Object.keys(raw).find(
        (key) => !(WEB_SEARCH_FIELDS as readonly string[]).includes(key),
    );
    if (unsupported) {
        return {
            ok: false,
            detail: `Unsupported web search field: ${unsupported}`,
        };
    }
    if (WEB_SEARCH_FIELDS.every((field) => raw[field] === undefined)) {
        return {
            ok: false,
            detail: `Expected one of: ${WEB_SEARCH_FIELDS.join(", ")}`,
        };
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        return { ok: false, detail: "enabled must be a boolean" };
    }
    const update: Partial<WebSearchSettings> =
        raw.enabled !== undefined ? { enabled: raw.enabled } : {};
    for (const family of WEB_SEARCH_FAMILIES) {
        const value = raw[family];
        if (value === undefined) continue;
        if (!isWebSearchChoice(family, value)) {
            return {
                ok: false,
                detail: `${family} must be one of: ${availableChoices(family).join(", ")}`,
            };
        }
        Object.assign(update, { [family]: value });
    }
    return { ok: true, update };
}
