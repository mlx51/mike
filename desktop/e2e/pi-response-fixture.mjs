// A complete, credential-free OpenAI Responses SSE exchange for the packaged app
// and runtime tests. This exercises pi-ai's real request and stream adapters.
export function replyWithText(response, text) {
  const item = {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item] } },
  ];
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of events) {
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

/** Both layers send the title prompt. Pi streams its one-shot response. */
export function answerTitleRequest(body, response, model, title) {
  if (!body.messages?.some(message => message.role === "user" &&
    typeof message.content === "string" && message.content.startsWith("Generate a concise title"))) return false;
  const assistant = { role: "assistant", content: title };
  if (body.stream) {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finish_reason] of [[assistant, null], [{}, "stop"]]) {
      response.write(`data: ${JSON.stringify({ id: "title", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  } else {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: "title", object: "chat.completion", created: 1, model,
      choices: [{ index: 0, message: assistant, finish_reason: "stop" }] }));
  }
  return true;
}
