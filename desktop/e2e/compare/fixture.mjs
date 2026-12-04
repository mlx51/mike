import { createServer } from "node:http";
import { once } from "node:events";
import { CLAUSE, COURT, codeAt } from "./session.mjs";

function scripted(body, scenario) {
  const results = body.messages.filter((m) => m.role === "tool");
  const result = results.at(-1);
  const call = (name, args) => ({
    tool_calls: [
      {
        index: 0,
        id: "call_" + (results.length + 1),
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  switch (scenario) {
    case "short":
      return { content: "PINEAPPLE" };
    case "long":
      return { content: "Maintain a clear index and record every revision. ".repeat(100).trim() };
    case "reasoning":
      return { reasoning_content: "23 times 10 plus 23 times 7.", content: "391" };
    case "one tool":
      return result
        ? { content: JSON.parse(result.content).code }
        : call("lookup_code", { slot: 1 });
    case "multi-step":
      return results.length < 3
        ? call("lookup_code", { slot: results.length + 1 })
        : { content: codeAt(3).code };
    case "document citation":
      if (!result) return call("read_document", {});
      if (results.length === 1) return call("cite_source", { quote: CLAUSE });
      return { content: CLAUSE + " [1]" };
    case "web search":
      return result
        ? { content: "Official court website: " + COURT }
        : call("web_search", { query: "UK Supreme Court official site" });
    case "20 turns":
      return { content: String(body.messages.filter((m) => m.role === "user").length) };
    default:
      throw new Error("Unknown fixture scenario");
  }
}

export async function startFixture() {
  const server = createServer(async (req, res) => {
    if (req.url === "/rest/v1/rpc/document_lifecycle_version") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end("2");
    }
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const scenario = /Benchmark scenario: ([^.]+)\./.exec(JSON.stringify(body.messages))?.[1];
      const delta = scripted(body, scenario);
      const frame = (part, finish, usage) =>
        "data: " +
        JSON.stringify({
          id: "turn",
          object: "chat.completion.chunk",
          model: body.model,
          created: 1,
          choices: [{ index: 0, delta: part, finish_reason: finish }],
          ...(usage && { usage }),
        }) +
        "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (delta.reasoning_content)
        res.write(frame({ reasoning_content: delta.reasoning_content }, null));
      if (delta.tool_calls)
        res.write(frame({ role: "assistant", tool_calls: delta.tool_calls }, null));
      // Both clients parse exactly the same sequence of chunks.
      for (const chunk of delta.content?.match(/[\s\S]{1,64}/g) ?? [])
        res.write(frame({ content: chunk }, null));
      const input = Math.ceil(JSON.stringify(body.messages).length / 4);
      const cached =
        scenario === "20 turns" && body.messages.filter((m) => m.role === "user").length > 1
          ? Math.floor(input * 0.8)
          : 0;
      const output = Math.ceil(JSON.stringify(delta).length / 4);
      res.write(
        frame({}, delta.tool_calls ? "tool_calls" : "stop", {
          prompt_tokens: input,
          completion_tokens: output,
          total_tokens: input + output,
          prompt_tokens_details: { cached_tokens: cached },
        }),
      );
      res.end("data: [DONE]\n\n");
    } catch {
      res.writeHead(500).end("Unexpected fixture request");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
