import readline from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const result = (id, value) => send({ id, result: value });
const notify = (method, params) => send({ method, params });
const scenario = process.argv[2];
const configOptions = [{
  type: "select", id: "model", name: "Model", category: "model",
  currentValue: scenario === "already-auto" ? "auto" : "one",
  options: [
    { value: "one", name: "One" }, { value: "two", name: "Two" },
    ...(scenario === "no-auto" ? [] : [{ group: "Automatic", name: "Automatic", options: [{ value: "auto", name: "Auto" }] }]),
  ],
}];
let promptId;
let requestId = 100;
let pending;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    result(message.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
  } else if (message.method === "session/new") {
    result(message.id, { sessionId: "test-session", configOptions });
  } else if (message.method === "session/set_config_option") {
    if (message.params.value === "auto" && (scenario === "reject-auto" || scenario === "already-auto")) {
      send({ id: message.id, error: { code: -32602, message: "Auto model rejected" } });
      return;
    }
    configOptions[0].currentValue = message.params.value;
    result(message.id, { configOptions });
  } else if (message.method === "session/prompt") {
    promptId = message.id;
    const text = message.params.prompt[0].text;
    notify("session/update", { sessionId: "test-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } });
    if (text === "permission") {
      notify("session/update", { sessionId: "test-session", update: {
        sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Run command", status: "pending", rawInput: { command: "echo hello" },
      } });
      notify("session/update", { sessionId: "test-session", update: {
        sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress",
      } });
      pending = ++requestId;
      send({ id: pending, method: "session/request_permission", params: {
        sessionId: "test-session",
        toolCall: { toolCallId: "tool-1", title: "Run command" },
        options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
      } });
    } else if (text === "form") {
      pending = ++requestId;
      send({ id: pending, method: "elicitation/create", params: {
        sessionId: "test-session", mode: "form", message: "Choose",
        requestedSchema: { type: "object", properties: { answer: { type: "string", enum: ["yes", "no"] } }, required: ["answer"] },
      } });
    } else if (text === "crash") {
      process.exit(1);
    } else if (text !== "wait") {
      finish();
    }
  } else if (message.method === "session/cancel") {
    if (promptId !== undefined) {
      result(promptId, { stopReason: "cancelled" });
      promptId = undefined;
    }
  } else if (message.method === "session/close") {
    result(message.id, {});
  } else if (message.id === pending && message.result) {
    pending = undefined;
    if (promptId !== undefined && message.result.outcome?.outcome !== "cancelled" && message.result.action !== "cancel") finish();
  }
});

function finish() {
  notify("session/update", { sessionId: "test-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } });
  result(promptId, { stopReason: "end_turn" });
  promptId = undefined;
}
