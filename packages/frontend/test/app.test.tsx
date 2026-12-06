import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1:5173" });
Object.defineProperty(globalThis, "window", { value: dom.window });
Object.defineProperty(globalThis, "document", { value: dom.window.document });
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator });
dom.window.confirm = () => true;
const React = await import("react");
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { App } = await import("../src/App");

class FakeEventSource {
  static current: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private handler: ((event: { data: string }) => void) | null = null;
  constructor() { FakeEventSource.current = this; }
  addEventListener(_type: string, handler: (event: { data: string }) => void) { this.handler = handler; }
  close() {}
  state(value: unknown) { this.handler?.({ data: JSON.stringify(value) }); }
}
Object.defineProperty(globalThis, "EventSource", { value: FakeEventSource });

const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
let taskHandler: ((url: string, method: string, body: string | undefined) => Response) | null = null;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
  if (url.startsWith("/api/tasks") && taskHandler) return taskHandler(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined);
  return new Response(JSON.stringify(url.startsWith("/api/directories")
    ? { path: "/workspace", parent: "/", directories: [{ name: "project", path: "/workspace/project" }] }
    : url.startsWith("/api/tasks") ? []
    : { ok: true }), { status: 200 });
};

afterEach(() => {
  cleanup();
  requests.length = 0;
  taskHandler = null;
  dom.window.confirm = () => true;
});

test("manages task ordering and copies a prompt without sending it", async () => {
  let tasks = [
    { id: "one", directory: "/workspace", name: "First task", prompt: "Investigate the issue", order: 0, status: "open" },
    { id: "two", directory: "/workspace", name: "Second task", prompt: "Write tests", order: 1, status: "open" },
  ];
  taskHandler = (url, method, body) => {
    if (url === "/api/tasks/order" && method === "PUT") {
      const { ids } = JSON.parse(body!);
      tasks = ids.map((id: string, order: number) => ({ ...tasks.find((task) => task.id === id)!, order }));
    }
    return new Response(JSON.stringify(tasks), { status: 200 });
  };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("First task");
  fireEvent.click(ui.getByRole("button", { name: "Move Second task up" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/tasks/order" && entry.body === '{"directory":"/workspace","ids":["two","one"]}')));
  await waitFor(() => assert.equal(ui.getAllByRole("listitem")[0].textContent?.includes("Second task"), true));
  fireEvent.click(ui.getAllByText("Copy prompt to session")[0]);
  fireEvent.click(ui.getByRole("button", { name: "Start session" }));
  await act(() => FakeEventSource.current.state({
    status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
    transcript: [], configOptions: [], modes: null, interactions: [],
  }));
  assert.equal((ui.getByLabelText("Message Copilot") as HTMLTextAreaElement).value, "Write tests");
  assert.equal(requests.some((entry) => entry.url === "/api/prompt"), false);
});

test("creates and deletes tasks and surfaces database errors", async () => {
  let tasks: Array<{ id: string; directory: string; name: string; prompt: string; order: number; status: string }> = [];
  taskHandler = (url, method, body) => {
    if (method === "POST") tasks = [{ id: "one", order: 0, ...JSON.parse(body!) }];
    if (method === "PATCH") tasks = [{ ...tasks[0], ...JSON.parse(body!) }];
    if (method === "DELETE") { tasks = []; return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify(tasks), { status: 200 });
  };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("No tasks yet");
  fireEvent.click(ui.getByText("New task"));
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Fix bug" } });
  fireEvent.change(ui.getByLabelText("Prompt"), { target: { value: "Find the cause" } });
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByText("Fix bug");
  fireEvent.click(ui.getByRole("button", { name: "Edit Fix bug" }));
  fireEvent.change(ui.getByLabelText("Status"), { target: { value: "done" } });
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByText("Done");
  assert.ok(requests.some((entry) => entry.method === "PATCH" && entry.body?.includes('"status":"done"')));
  fireEvent.click(ui.getByRole("button", { name: "Delete Fix bug" }));
  await ui.findByText("No tasks yet");
  taskHandler = () => new Response(JSON.stringify({ error: "Task database is unavailable" }), { status: 503 });
  fireEvent.click(ui.getByText("New task"));
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Retry" } });
  fireEvent.change(ui.getByLabelText("Prompt"), { target: { value: "Try again" } });
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByRole("alert");
  assert.match(ui.getByRole("alert").textContent ?? "", /Task database is unavailable/);
});

test("renders agent markdown safely and exposes tool details", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.state({
    status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
    transcript: [{ kind: "agent", text: "**Important**\n\n<script>alert(1)</script>" }, { kind: "tool", text: JSON.stringify({ title: "Read file", status: "completed", rawInput: { path: "src/app.ts" } }) }],
    configOptions: [], modes: null, interactions: [],
  }));
  assert.equal(ui.getByText("Important").tagName, "STRONG");
  assert.equal(ui.container.querySelector("script"), null);
  fireEvent.click(ui.getByText("Read file"));
  assert.ok(ui.getByText(/src\/app.ts/));
});

test("chooses a host directory and starts a session", async () => {
  let confirmations = 0;
  dom.window.confirm = () => { confirmations++; return false; };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Start session here"));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/session" && entry.body === '{"cwd":"/workspace"}')));
  assert.equal(confirmations, 0);
});

test("starts a selected workspace without confirmation", async () => {
  let confirmations = 0;
  dom.window.confirm = () => { confirmations++; return false; };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Start session" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/session" && entry.body === '{"cwd":"/workspace"}')));
  assert.equal(confirmations, 0);
});

test("changes modern and legacy modes without confirmation", async () => {
  let confirmations = 0;
  dom.window.confirm = () => { confirmations++; return false; };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  const base = { status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null, transcript: [], interactions: [] };
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      ...base, modes: null, configOptions: [{ id: "mode", type: "select", category: "mode", name: "Mode", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "plan", name: "Plan" }] }],
    });
  });
  fireEvent.change(ui.getByLabelText("Mode"), { target: { value: "plan" } });
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/config" && entry.body === '{"id":"mode","value":"plan"}')));
  await act(() => FakeEventSource.current.state({
    ...base, configOptions: [], modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "plan", name: "Plan" }] },
  }));
  fireEvent.change(ui.getByLabelText("Mode"), { target: { value: "plan" } });
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/config" && entry.body === '{"id":"legacy-mode","value":"plan"}')));
  assert.equal(confirmations, 0);
});

test("restores pending permission and submits the selected option", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: true, foreground: null,
      transcript: [{ kind: "agent", text: "Working" }], configOptions: [], modes: null,
      interactions: [{ id: "request-1", kind: "permission", request: {
        toolCall: { title: "Run command", rawInput: { command: "echo hello" } },
        options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
      } }],
    });
  });
  assert.ok(ui.getByText("Working"));
  assert.ok(ui.getByText(/echo hello/));
  fireEvent.click(ui.getByText("Allow once (allow_once)"));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/interaction" && entry.body === '{"id":"request-1","value":"allow"}')));
});

test("renders clarification fields and submits their values", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: true, foreground: null,
      transcript: [], configOptions: [], modes: null,
      interactions: [{ id: "form-1", kind: "form", request: {
        message: "Choose an option",
        requestedSchema: { type: "object", properties: {
          choice: { type: "string", title: "Choice", enum: ["one", "two"], default: "one" },
          approved: { type: "boolean", title: "Approved" },
        }, required: ["choice", "approved"] },
      } }],
    });
  });
  fireEvent.change(ui.getByLabelText("Approved"), { target: { value: "false" } });
  fireEvent.click(ui.getByText("Submit"));
  await waitFor(() => assert.ok(requests.some((entry) =>
    entry.url === "/api/interaction" && entry.body === '{"id":"form-1","value":{"action":"accept","content":{"choice":"one","approved":false}}}')));
});
