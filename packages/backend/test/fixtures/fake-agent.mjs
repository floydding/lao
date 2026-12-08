import readline from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const result = (id, value) => send({ id, result: value });
const notify = (method, params) => send({ method, params });
const scenario = process.argv[2];
const planId = scenario === "acp-mode" || scenario === "legacy-acp-mode"
  ? "https://agentclientprotocol.com/protocol/session-modes#plan" : "plan";
const agentId = scenario === "acp-mode" || scenario === "legacy-acp-mode"
  ? "https://agentclientprotocol.com/protocol/session-modes#agent" : "ask";
const autopilotId = scenario === "acp-mode" || scenario === "legacy-acp-mode"
  ? "https://agentclientprotocol.com/protocol/session-modes#autopilot" : "autopilot";
const configOptions = [{
  type: "select", id: "model", name: "Model", category: "model",
  currentValue: scenario === "already-auto" ? "auto" : "one",
  options: [
    { value: "one", name: "One" }, { value: "two", name: "Two" },
    ...(scenario === "no-auto" ? [] : [{ group: "Automatic", name: "Automatic", options: [{ value: "auto", name: "Auto" }] }]),
  ],
}];
if (scenario !== "legacy-mode" && scenario !== "legacy-acp-mode") {
  configOptions.push({
    type: "select", id: "mode", name: "Mode", category: "mode", currentValue: agentId,
    options: [{ value: agentId, name: "Ask" }, { value: autopilotId, name: "Autopilot" }, ...(scenario === "no-plan" ? [] : [{ value: planId, name: "Plan" }])],
  });
}
let promptId;
let requestId = 100;
let pending;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    result(message.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
  } else if (message.method === "session/new") {
    result(message.id, { sessionId: "test-session", configOptions,
      ...(scenario === "legacy-mode" || scenario === "legacy-acp-mode" ? { modes: { currentModeId: agentId, availableModes: [{ id: agentId, name: "Ask" }, { id: autopilotId, name: "Autopilot" }, { id: planId, name: "Plan" }] } } : {}) });
  } else if (message.method === "session/set_config_option") {
    if (message.params.value === "auto" && (scenario === "reject-auto" || scenario === "already-auto")) {
      send({ id: message.id, error: { code: -32602, message: "Auto model rejected" } });
      return;
    }
    if (scenario === "reject-execution" && message.params.value === "autopilot") {
      send({ id: message.id, error: { code: -32602, message: "Autopilot rejected" } });
      return;
    }
    const option = configOptions.find((entry) => entry.id === message.params.configId);
    if (option) option.currentValue = message.params.value;
    result(message.id, { configOptions });
  } else if (message.method === "session/set_mode") {
    result(message.id, {});
  } else if (message.method === "session/prompt") {
    promptId = message.id;
    const text = message.params.prompt[0].text;
    notify("session/update", { sessionId: "test-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } });
    if (scenario === "summary-instruction" && message.params.prompt.some((part) => part.text?.includes("briefly summarize"))) {
      notify("session/update", { sessionId: "test-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Summary requested " } } });
    }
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
    } else if (text === "form" || text === "form-array") {
      pending = ++requestId;
      send({ id: pending, method: "elicitation/create", params: {
        sessionId: "test-session", mode: "form", message: "Choose",
        requestedSchema: text === "form"
          ? { type: "object", properties: { answer: { type: "string", enum: ["yes", "no"] } }, required: ["answer"] }
          : { type: "object", properties: { answers: { type: "array", items: { type: "string", enum: ["yes", "no"] }, minItems: 1 } }, required: ["answers"] },
      } });
    } else if (text === "prompt-error" || (scenario === "execution-fails" && text.startsWith("Implement the following approved plan:"))) {
      send({ id: promptId, error: { code: -32603, message: "Prompt failed" } });
      promptId = undefined;
    } else if (text === "limit") {
      result(promptId, { stopReason: "max_tokens" });
      promptId = undefined;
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
  notify("session/update", { sessionId: "test-session", update: { sessionUpdate: "usage_update", used: 12345, size: 128000 } });
  notify("session/update", { sessionId: "test-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } });
  result(promptId, { stopReason: "end_turn" });
  promptId = undefined;
}
