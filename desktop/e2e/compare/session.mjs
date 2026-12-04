// Synthetic inputs shared across both layers and both transports.
export const CLAUSE =
  "The supplier shall give the customer sixty days of written notice before termination.";
export const DOCUMENT = "Sample services agreement\n1. Fees are payable monthly.\n2. " + CLAUSE;
export const COURT = "https://supremecourt.uk";
export function isCourtWebsite(href) {
  try {
    const url = new URL(href);
    return ["http:", "https:"].includes(url.protocol) &&
      ["supremecourt.uk", "www.supremecourt.uk"].includes(url.hostname);
  } catch {
    return false;
  }
}

export const SCENARIOS = [
  "short",
  "long",
  "reasoning",
  "one tool",
  "multi-step",
  "document citation",
  "web search",
  "20 turns",
];

const prompts = {
  short: "Join PINE and APPLE and reply with the resulting word only.",
  long: "Write about 800 words as a practical memo on maintaining an index of documents. Aim for 750 to 850 words.",
  reasoning: "Think through this calculation, then give its numeric answer: 23 multiplied by 17.",
  "one tool": "Call lookup_code once with slot 1, then repeat the code you received.",
  "multi-step":
    "Call lookup_code with slot 1. Use the next slot in each result for a separate tool call until done. Reply with the final code.",
  "document citation":
    "Read the services agreement using read_document. Use cite_source with the exact termination notice sentence. Quote that sentence verbatim in your answer and append [1].",
  "web search":
    "Use web search for the official website of the UK Supreme Court. Include the official court website URL in your answer.",
};

// Keep the first turn large enough for live providers that cache only long prefixes.
const reference = Array.from(
  { length: 90 },
  (_, i) =>
    `Entry ${i + 1} in the reference index describes a permanently archived synthetic instrument, in order of receipt.`,
).join("\n");

function tool(name, description, properties = {}) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

export function inputs(name, turn) {
  return {
    systemPrompt:
      `Benchmark scenario: ${name}. Follow the user's instructions precisely.` +
      (name === "20 turns" ? "\nReference index:\n" + reference : ""),
    prompt:
      name === "20 turns"
        ? `The current turn is ${turn}. Answer with the current turn number only.`
        : prompts[name],
    tools:
      name === "one tool" || name === "multi-step"
        ? [tool("lookup_code", "Look up the code and next slot.", { slot: { type: "integer" } })]
        : name === "document citation"
          ? [
              tool("read_document", "Read the full services agreement."),
              tool(
                "cite_source",
                "Record a verbatim quotation from the agreement as citation [1].",
                { quote: { type: "string" } },
              ),
            ]
          : name === "web search"
            ? [
                tool("web_search", "Search the public web and return source URLs.", {
                  query: { type: "string" },
                }),
              ]
            : [],
  };
}

export function codeAt(slot) {
  return { code: ["RED-42", "GREEN-17", "BLUE-63"][slot - 1], next: slot < 3 ? slot + 1 : null };
}

export function comparisonSearchResult(callId, { content, event }, facts) {
  facts.officialResult ||= event.results.some((source) => isCourtWebsite(source.url));
  if (event.error_code) facts.searchErrorCode = event.error_code;
  return { tool_use_id: callId, content };
}

export function countWords(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function quality(name, text, facts, turn) {
  switch (name) {
    case "short":
      return /^PINEAPPLE[.!]?$/i.test(text.trim());
    case "long": {
      const words = countWords(text);
      return words >= 650 && words <= 950;
    }
    case "reasoning":
      return /\b391\b/.test(text);
    case "one tool":
      return facts.tools.join(",") === "lookup_code" && text.includes(codeAt(1).code);
    case "multi-step":
      return (
        facts.slots.join(",") === "1,2,3" &&
        facts.steps.length >= 4 &&
        text.includes(codeAt(3).code)
      );
    case "document citation":
      return (
        facts.tools.includes("read_document") &&
        facts.citationVerified &&
        text.includes("[1]") &&
        text.includes(CLAUSE)
      );
    case "web search":
      // Evaluate Markdown destinations and bare URLs as a reader would.
      // The label of a link may itself look like a different URL.
      return facts.officialResult && (
        text.replace(/\[[^\]\n]*\]\(([^)\s]+)\)/g, " $1 ")
          .match(/https?:\/\/[^\s<>()\[\]"`]+/gi) ?? []
      ).some((href) => isCourtWebsite(href.replace(/[.,;:!?]+$/, "")));
    case "20 turns":
      return new RegExp(`^\\s*${turn}[.!]?\\s*$`).test(text);
    default:
      throw new Error("Unknown comparison scenario");
  }
}
