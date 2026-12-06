import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Ajv } from "ajv";

const ajv = new Ajv({ allErrors: true, strict: false });

type Permission = {
  id: string;
  kind: "permission";
  request: acp.RequestPermissionRequest;
};
type Form = {
  id: string;
  kind: "form";
  request: acp.CreateElicitationRequest;
};
type Interaction = Permission | Form;

export type SessionState = {
  revision: number;
  status: "idle" | "starting" | "ready" | "stopping" | "failed";
  cwd: string | null;
  sessionId: string | null;
  promptPending: boolean;
  foreground: string | null;
  error: string | null;
  transcript: Array<{ kind: "user" | "agent" | "tool"; text: string; toolCallId?: string }>;
  interactions: Interaction[];
  configOptions: acp.SessionConfigOption[];
  contextUsage: { used: number; size: number } | null;
  modes: acp.SessionModeState | null;
};

const initialState = (): SessionState => ({
  revision: 0,
  status: "idle",
  cwd: null,
  sessionId: null,
  promptPending: false,
  foreground: null,
  error: null,
  transcript: [],
  interactions: [],
  configOptions: [],
  contextUsage: null,
  modes: null,
});

export class SessionManager {
  private state = initialState();
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: acp.ClientConnection | null = null;
  private subscribers = new Set<(state: SessionState) => void>();
  private pending = new Map<string, { cancel: () => void; resolve: (value: unknown) => void }>();
  private toolCalls = new Map<string, Record<string, unknown>>();
  private generation = 0;
  private closeSupported = false;

  constructor(private readonly spawnAgent: () => ChildProcessWithoutNullStreams = () =>
    spawn("copilot", ["--acp"], { stdio: "pipe" })) {}

  snapshot(): SessionState {
    return structuredClone(this.state);
  }

  subscribe(listener: (state: SessionState) => void): () => void {
    this.subscribers.add(listener);
    listener(this.snapshot());
    return () => this.subscribers.delete(listener);
  }

  private publish(): void {
    this.state.revision++;
    const snapshot = this.snapshot();
    for (const listener of this.subscribers) listener(snapshot);
  }

  private requireSession(): { connection: acp.ClientConnection; sessionId: string } {
    if (this.state.status !== "ready" || !this.connection || !this.state.sessionId) {
      throw new Error("No active session");
    }
    return { connection: this.connection, sessionId: this.state.sessionId };
  }

  async start(cwd: string): Promise<void> {
    if (this.state.status !== "idle" && this.state.status !== "failed") {
      throw new Error("A session is already active");
    }
    if (!isAbsolute(cwd)) throw new Error("Directory must be an absolute path");
    const revision = this.state.revision;
    this.state = { ...initialState(), revision };
    this.toolCalls.clear();
    this.state.status = "starting";
    this.state.cwd = cwd;
    const generation = ++this.generation;
    this.publish();
    try {
      const directory = await realpath(cwd);
      if (!(await stat(directory)).isDirectory()) throw new Error("Path is not a directory");
      if (generation !== this.generation) return;
      this.state.cwd = directory;
      const child = this.spawnAgent();
      this.child = child;
      child.stderr.on("data", (chunk: Buffer) => {
        console.error("Copilot ACP stderr:", chunk.toString());
      });
      child.once("error", (error) => this.fail(generation, `Could not start Copilot CLI: ${error.message}`));
      child.once("exit", (code, signal) => this.fail(generation, `Copilot CLI exited (${signal ?? code ?? "unknown"}).`));

      const app = acp.client({ name: "lao" })
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          if (generation === this.generation) this.onUpdate(params);
        })
        .onNotification("*", ({ method, params }) => {
          if (generation !== this.generation || method !== "github.com/copilot/sessionEvent") return;
          if (typeof params === "object" && params !== null && "type" in params && typeof params.type === "string" && !("agentId" in params && params.agentId)) {
            this.state.foreground = params.type;
            this.publish();
          }
        })
        .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) =>
          this.waitForPermission(params, signal))
        .onRequest(acp.methods.client.elicitation.create, ({ params, signal }) =>
          this.waitForForm(params, signal));
      const connection = app.connect(acp.ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ));
      this.connection = connection;
      void connection.closed.then(() => this.fail(generation, "Copilot ACP connection closed unexpectedly."));
      const init = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "lao", version: "0.1.0" },
        clientCapabilities: {
          elicitation: { form: {} },
          _meta: { "github.com/copilot": { interactive: true, events: ["assistant.turn_start", "assistant.idle", "session.idle"] } },
        },
      }, { cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true });
      if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error(`Unsupported ACP protocol version ${init.protocolVersion}`);
      this.closeSupported = !!init.agentCapabilities?.sessionCapabilities?.close;
      const session = await connection.agent.request(acp.methods.agent.session.new, { cwd: directory, mcpServers: [] }, {
        cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true,
      });
      if (generation !== this.generation) return;
      this.state.sessionId = session.sessionId;
      this.state.configOptions = session.configOptions ?? [];
      this.state.modes = session.modes ?? null;
      const model = this.state.configOptions.find((option) => option.type === "select" && option.category === "model");
      if (!model || model.type !== "select") throw new Error("Auto model is unavailable: the agent did not provide model selection");
      if (model.currentValue !== "auto") {
        const values = model.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
        if (!values.some((entry) => entry.value === "auto")) throw new Error("Auto model is unavailable for this agent");
        const response = await connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId, configId: model.id, value: "auto",
        }, { cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true });
        if (generation !== this.generation) return;
        const updatedModel = response.configOptions.find((option) => option.id === model.id);
        if (!updatedModel || updatedModel.type !== "select" || updatedModel.currentValue !== "auto") {
          throw new Error("Agent did not select the Auto model");
        }
        this.state.configOptions = response.configOptions;
      }
      this.state.status = "ready";
      this.publish();
    } catch (error) {
      if (generation === this.generation) {
        this.fail(generation, `Unable to start session: ${error instanceof Error ? error.message : String(error)}. Check that Copilot CLI is installed and run copilot login.`);
        throw error;
      }
    }
  }

  private fail(generation: number, message: string): void {
    if (generation !== this.generation || this.state.status === "idle" || this.state.status === "failed") return;
    this.state.status = "failed";
    this.state.error = message;
    this.state.promptPending = false;
    this.cancelInteractions();
    this.connection?.close();
    this.connection = null;
    this.child?.kill();
    this.child = null;
    this.publish();
  }

  private onUpdate({ sessionId, update }: acp.SessionNotification): void {
    if (this.state.sessionId && sessionId !== this.state.sessionId) return;
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      const last = this.state.transcript.at(-1);
      if (last?.kind === "agent") last.text += update.content.text;
      else this.state.transcript.push({ kind: "agent", text: update.content.text });
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const entry = this.state.transcript.find((item) => item.toolCallId === update.toolCallId);
      const previous = this.toolCalls.get(update.toolCallId) ?? {};
      const current = { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined)) };
      this.toolCalls.set(update.toolCallId, current);
      const text = JSON.stringify(current, null, 2);
      if (entry) entry.text = text;
      else this.state.transcript.push({ kind: "tool", text, toolCallId: update.toolCallId });
    } else if (update.sessionUpdate === "config_option_update") {
      this.state.configOptions = update.configOptions;
    } else if (update.sessionUpdate === "usage_update") {
      this.state.contextUsage = { used: update.used, size: update.size };
    } else if (update.sessionUpdate === "current_mode_update" && this.state.modes) {
      this.state.modes.currentModeId = update.currentModeId;
    }
    this.publish();
  }

  async prompt(text: string): Promise<"completed" | "cancelled" | "failed"> {
    const { connection, sessionId } = this.requireSession();
    if (this.state.promptPending) throw new Error("A prompt is already running");
    if (!text.trim()) throw new Error("Prompt cannot be empty");
    const generation = this.generation;
    this.state.promptPending = true;
    this.state.error = null;
    this.state.transcript.push({ kind: "user", text });
    this.publish();
    let outcome: "completed" | "cancelled" | "failed" = "failed";
    try {
      const result = await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId, prompt: [{ type: "text", text }],
      });
      if (generation === this.generation) {
        this.state.foreground = result.stopReason;
        outcome = result.stopReason === "end_turn" ? "completed" : result.stopReason === "cancelled" ? "cancelled" : "failed";
        if (outcome === "failed") this.state.error = `Prompt ended: ${result.stopReason}`;
      }
    } catch (error) {
      if (generation === this.generation && this.state.status !== "failed") {
        this.state.error = `Prompt failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      if (generation === this.generation) {
        this.state.promptPending = false;
        this.cancelInteractions();
        this.publish();
      }
    }
    return outcome;
  }

  async cancel(): Promise<void> {
    const { connection, sessionId } = this.requireSession();
    if (!this.state.promptPending) throw new Error("No prompt is running");
    this.cancelInteractions();
    await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    this.publish();
  }

  async setConfig(id: string, value: string): Promise<void> {
    const { connection, sessionId } = this.requireSession();
    const generation = this.generation;
    const option = this.state.configOptions.find((entry) => entry.id === id);
    if (option?.type === "select" && (option.category === "model" || option.category === "mode")) {
      const values = option.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
      if (!values.some((entry) => entry.value === value)) throw new Error("Invalid configuration value");
      const response = await connection.agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: id, value });
      if (generation !== this.generation) return;
      this.state.configOptions = response.configOptions;
    } else if (id === "legacy-mode" && this.state.modes?.availableModes.some((mode) => mode.id === value)) {
      await connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: value });
      if (generation !== this.generation) return;
      this.state.modes.currentModeId = value;
    } else {
      throw new Error("Configuration option is unavailable");
    }
    this.publish();
  }

  private waitForPermission(request: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    if (signal.aborted) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    return new Promise((resolve) => {
      const id = randomUUID();
      const cancel = () => resolve({ outcome: { outcome: "cancelled" } });
      this.pending.set(id, { cancel, resolve: (value) => resolve({ outcome: { outcome: "selected", optionId: String(value) } }) });
      this.state.interactions.push({ id, kind: "permission", request });
      signal.addEventListener("abort", () => this.cancelInteraction(id), { once: true });
      this.publish();
    });
  }

  private waitForForm(request: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse> {
    if (signal.aborted) return Promise.resolve({ action: "cancel" });
    if (request.mode !== "form") return Promise.resolve({ action: "decline" });
    return new Promise((resolve) => {
      const id = randomUUID();
      const cancel = () => resolve({ action: "cancel" });
      this.pending.set(id, { cancel, resolve: (value) => resolve(value as acp.CreateElicitationResponse) });
      this.state.interactions.push({ id, kind: "form", request });
      signal.addEventListener("abort", () => this.cancelInteraction(id), { once: true });
      this.publish();
    });
  }

  respond(id: string, value: unknown): void {
    const interaction = this.state.interactions.find((entry) => entry.id === id);
    const pending = this.pending.get(id);
    if (!interaction || !pending) throw new Error("Interaction is no longer pending");
    if (interaction.kind === "permission") {
      if (typeof value !== "string" || !interaction.request.options.some((option) => option.optionId === value)) throw new Error("Invalid permission option");
    } else {
      if (!value || typeof value !== "object" || !("action" in value) || !["accept", "decline", "cancel"].includes(String(value.action))) throw new Error("Invalid form response");
      if (value.action === "accept" && (!("content" in value) || typeof value.content !== "object" || value.content === null || Array.isArray(value.content))) throw new Error("Invalid form content");
      if (value.action === "accept") {
        if (!("requestedSchema" in interaction.request) || typeof interaction.request.requestedSchema !== "object" || interaction.request.requestedSchema === null) {
          throw new Error("Invalid form schema");
        }
        const validate = ajv.compile(interaction.request.requestedSchema);
        if (!("content" in value) || !validate(value.content)) throw new Error(`Invalid form content: ${ajv.errorsText(validate.errors)}`);
      }
    }
    this.pending.delete(id);
    this.state.interactions = this.state.interactions.filter((entry) => entry.id !== id);
    pending.resolve(value);
    this.publish();
  }

  private cancelInteraction(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.state.interactions = this.state.interactions.filter((entry) => entry.id !== id);
    pending.cancel();
    this.publish();
  }

  private cancelInteractions(): void {
    for (const id of this.pending.keys()) this.cancelInteraction(id);
  }

  async stop(): Promise<void> {
    if (this.state.status === "stopping") throw new Error("Session is already stopping");
    const connection = this.connection;
    const sessionId = this.state.sessionId;
    const shouldClose = this.closeSupported;
    const promptPending = this.state.promptPending;
    ++this.generation;
    this.cancelInteractions();
    this.connection = null;
    const child = this.child;
    this.child = null;
    this.state.status = "stopping";
    this.state.promptPending = false;
    this.publish();
    if (connection && sessionId && promptPending && !shouldClose) {
      try {
        await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });
      } catch (error) {
        console.error("Could not cancel ACP session:", error);
      }
    }
    if (connection && sessionId && shouldClose) {
      try {
        await connection.agent.request(acp.methods.agent.session.close, { sessionId }, {
          cancellationSignal: AbortSignal.timeout(1000), stopWaitingOnCancel: true,
        });
      } catch (error) {
        console.error("Could not close ACP session:", error);
      }
    }
    connection?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        if (!child.kill()) { clearTimeout(timer); resolve(); }
      });
    }
    this.state = { ...initialState(), revision: this.state.revision };
    this.toolCalls.clear();
    this.publish();
  }
}
