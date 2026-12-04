// Import only Pi's protocol implementations. Model metadata is public and
// cached, while the key, endpoint, and transport belong to a single call.
import type { Model, KnownApi, ProviderStreams } from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};

const protocols = {
  "openai-responses": () => import("@earendil-works/pi-ai/api/openai-responses"),
  "azure-openai-responses": () => import("@earendil-works/pi-ai/api/azure-openai-responses"),
  "openai-completions": () => import("@earendil-works/pi-ai/api/openai-completions"),
  "anthropic-messages": () => import("@earendil-works/pi-ai/api/anthropic-messages"),
  "bedrock-converse-stream": () => import("@earendil-works/pi-ai/api/bedrock-converse-stream"),
  "google-generative-ai": () => import("@earendil-works/pi-ai/api/google-generative-ai"),
  "google-vertex": () => import("@earendil-works/pi-ai/api/google-vertex"),
  "mistral-conversations": () => import("@earendil-works/pi-ai/api/mistral-conversations"),
} satisfies Partial<Record<KnownApi, () => Promise<unknown>>>;

export type Protocol = keyof typeof protocols;

function importRuntime() {
  return Promise.all([
    import("@earendil-works/pi-ai/utils/transcript"),
    import("@earendil-works/pi-ai/providers/all"),
  ]);
}

let runtime: ReturnType<typeof importRuntime> | undefined;
function loadRuntime() {
  return (runtime ??= importRuntime().catch((error) => {
    runtime = undefined;
    throw error;
  }));
}

export function preloadPiProvider(): Promise<unknown> {
  return Promise.all([
    loadRuntime(),
    protocols["openai-responses"](),
    protocols["openai-completions"](),
  ]);
}

export async function piProtocol(api: Protocol, provider: string, id: string) {
  const [[{ normalizeContext }, catalog], implementation] = await Promise.all([
    loadRuntime(),
    protocols[api](),
  ]);
  const builtin = catalog.getBuiltinProviders().find((name) => name === provider);
  const entries: Model<Protocol>[] = builtin ? catalog.getBuiltinModels(builtin) : [];
  let model = entries.find(entry => entry.id === id);
  if (!model && provider === "anthropic" && /@\d{8}$/.test(id)) {
    // Vertex pins an Anthropic release with @YYYYMMDD. Older direct Claude
    // catalogs put the date after a dash, newer ones list the family id.
    const versioned = id.replace("@", "-");
    model = entries.find(entry => entry.id === versioned) ??
      entries.find(entry => entry.id === id.slice(0, -9));
  }
  if (!model && provider === "amazon-bedrock") {
    // Inference-profile ARNs and geographic prefixes select routing while the
    // underlying Claude model determines output limits and thinking budgets.
    const leaf = id.split("/").at(-1)!;
    const family = leaf.replace(/^(?:[a-z]+(?:-[a-z]+)*\.)?(?=anthropic\.claude-)/, "");
    if (family.startsWith("anthropic.claude-")) {
      model = entries.find(entry => entry.id === leaf) ??
        entries.find(entry => entry.id === family) ??
        entries.find(entry => entry.id.startsWith(family + "-") &&
          /^-\d{8}-v\d+:\d+$/.test(entry.id.slice(family.length)));
    }
  }
  // Each module's API is narrower than ProviderStreams. The caller pairs it
  // with a model whose api is the same key used above.
  return { model, normalizeContext, implementation: implementation as ProviderStreams };
}
