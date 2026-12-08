import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1:6173" });
Object.defineProperty(globalThis, "window", { value: dom.window });
Object.defineProperty(globalThis, "document", { value: dom.window.document });
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator });
Object.defineProperty(globalThis, "HTMLAnchorElement", { value: dom.window.HTMLAnchorElement });
Object.defineProperty(globalThis, "getComputedStyle", { value: dom.window.getComputedStyle.bind(dom.window) });
Object.defineProperty(globalThis, "requestAnimationFrame", { value: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) });
dom.window.document.elementFromPoint = () => null;
dom.window.Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect();
dom.window.confirm = () => true;
dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
let mobile = false;
dom.window.matchMedia = () => ({ matches: mobile }) as MediaQueryList;
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
};
const React = await import("react");
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { default: userEvent } = await import("@testing-library/user-event");
const { App } = await import("../src/App");

class FakeEventSource {
  static current: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private handlers = new Map<string, (event: { data: string }) => void>();
  constructor() { FakeEventSource.current = this; }
  addEventListener(type: string, handler: (event: { data: string }) => void) { this.handlers.set(type, handler); }
  close() {}
  state(value: unknown) { this.handlers.get("state")?.({ data: JSON.stringify(value) }); }
  queue(value: unknown) { this.handlers.get("queue")?.({ data: JSON.stringify(value) }); }
}
Object.defineProperty(globalThis, "EventSource", { value: FakeEventSource });

const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
let taskHandler: ((url: string, method: string, body: string | undefined) => Response) | null = null;
let directoryHandler: ((url: string) => Response) | null = null;
let queueHandler: (() => Response | Promise<Response>) | null = null;
let githubHandler: ((url: string, method: string, body: string | undefined) => Response | Promise<Response>) | null = null;
let sessionHandler: ((method: string) => Response | Promise<Response>) | null = null;
let promptHandler: (() => Response | Promise<Response>) | null = null;
let configHandler: (() => Response | Promise<Response>) | null = null;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
  if (url === "/api/session" && sessionHandler) return sessionHandler(init?.method ?? "GET");
  if (url === "/api/prompt" && promptHandler) return promptHandler();
  if (url === "/api/config" && configHandler) return configHandler();
  if (url === "/api/queue" && init?.method === "POST" && queueHandler) return queueHandler();
  if (url.startsWith("/api/github") && githubHandler) return githubHandler(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined);
  if (url.startsWith("/api/tasks") && taskHandler) return taskHandler(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : undefined);
  if (url.startsWith("/api/directories") && directoryHandler) return directoryHandler(url);
  return new Response(JSON.stringify(url.startsWith("/api/directories")
    ? { path: "/workspace", parent: "/", directories: [{ name: "project", path: "/workspace/project" }] }
    : url.startsWith("/api/tasks") ? []
    : { ok: true }), { status: 200 });
};

afterEach(() => {
  cleanup();
  requests.length = 0;
  taskHandler = null;
  directoryHandler = null;
  queueHandler = null;
  githubHandler = null;
  sessionHandler = null;
  promptHandler = null;
  configHandler = null;
  dom.window.localStorage.clear();
  dom.window.history.replaceState(null, "", "/");
  dom.window.confirm = () => true;
  mobile = false;
});

test("persists the selected view in the URL and follows browser navigation", async () => {
  dom.window.history.replaceState(null, "", "/?other=value#section");
  dom.window.localStorage.setItem("lao.workspace", "/workspace");
  const first = render(<App />);
  fireEvent.click(first.getByRole("button", { name: "Tasks" }));
  assert.equal(dom.window.location.search, "?other=value&view=tasks");
  assert.equal(dom.window.location.hash, "#section");
  first.unmount();

  const restored = render(<App />);
  assert.ok(restored.getByRole("heading", { name: "Tasks", level: 2 }));
  await act(() => FakeEventSource.current.queue({
    revision: 1, status: "running", directory: "/workspace", current: null, phase: "waiting", completed: 0, total: 1, error: null,
  }));
  assert.ok(restored.getByRole("heading", { name: "Tasks", level: 2 }));
  fireEvent.click(restored.getByRole("button", { name: "Session" }));
  assert.equal(new URLSearchParams(dom.window.location.search).get("view"), "session");
  dom.window.history.replaceState(null, "", "/?view=tasks");
  fireEvent.popState(dom.window);
  assert.ok(restored.getByRole("heading", { name: "Tasks", level: 2 }));
  dom.window.history.replaceState(null, "", "/?view=invalid");
  fireEvent.popState(dom.window);
  assert.ok(restored.getByRole("heading", { name: "Session", level: 2 }));
});

test("imports selected GitHub issues into the current workspace and refreshes tasks", async () => {
  const repository = { name: "org/repo", host: "github.com" };
  githubHandler = (url) => new Response(JSON.stringify(url.includes("/repository")
    ? { isRepository: true }
    : url.includes("/issues") ? { repository, issues: [
      { number: 1, title: "First issue", body: "Description", url: "https://github.com/org/repo/issues/1" },
      { number: 2, title: "Second issue", body: null, url: "https://github.com/org/repo/issues/2" },
    ] } : []), { status: 200 });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
  fireEvent.click(await ui.findByRole("button", { name: "Import GitHub issues" }));
  assert.ok(await ui.findByText("github.com/org/repo"));
  const submit = ui.getByRole("button", { name: "Import selected" }) as HTMLButtonElement;
  assert.equal(submit.disabled, true);
  fireEvent.click(ui.getByRole("checkbox", { name: "#2 Second issue" }));
  fireEvent.click(submit);
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/github/import" &&
    entry.body === JSON.stringify({ directory: "/workspace", repository, numbers: [2] }))));
  await waitFor(() => assert.equal(ui.queryByRole("dialog", { name: "Import GitHub issues" }), null));
  await waitFor(() => assert.ok(requests.filter((entry) => entry.url.startsWith("/api/tasks?")).length >= 2));
});

test("handles issue errors, retries, empty lists, and queue locking", async () => {
  let fails = true;
  githubHandler = (url) => {
    if (url.includes("/repository")) return new Response(JSON.stringify({ isRepository: true }));
    return fails ? new Response(JSON.stringify({ error: "GitHub unavailable" }), { status: 503 })
      : new Response(JSON.stringify({ repository: { name: "org/repo", host: "github.com" }, issues: [] }));
  };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
  fireEvent.click(await ui.findByRole("button", { name: "Import GitHub issues" }));
  assert.match((await ui.findByRole("alert")).textContent ?? "", /GitHub unavailable/);
  fails = false;
  fireEvent.click(ui.getByRole("button", { name: "Retry" }));
  await ui.findByText("No open issues.");
  fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
  await act(() => FakeEventSource.current.queue({
    revision: 1, status: "running", directory: "/workspace", current: null, phase: "starting", completed: 0, total: 1, error: null,
  }));
  fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
  assert.equal((await ui.findByRole("button", { name: "Import GitHub issues" }) as HTMLButtonElement).disabled, true);
});

test("does not show GitHub import outside a Git repository", async () => {
  githubHandler = () => new Response(JSON.stringify({ isRepository: false }));
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url.startsWith("/api/github/repository"))));
  assert.equal(ui.queryByRole("button", { name: "Import GitHub issues" }), null);
});

test("keeps the selection on import failure", async () => {
  githubHandler = (url) => new Response(JSON.stringify(url.includes("/repository")
    ? { isRepository: true }
    : url.includes("/issues") ? { repository: { name: "org/repo", host: "github.com" }, issues: [
      { number: 1, title: "First issue", body: "Description", url: "https://github.com/org/repo/issues/1" },
    ] } : { error: "Import failed" }), { status: url.includes("/import") ? 503 : 200 });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
  fireEvent.click(await ui.findByRole("button", { name: "Import GitHub issues" }));
  fireEvent.click(await ui.findByRole("checkbox", { name: "#1 First issue" }));
  fireEvent.click(ui.getByRole("button", { name: "Import selected" }));
  assert.match((await ui.findByRole("alert")).textContent ?? "", /Import failed/);
  assert.equal((ui.getByRole("checkbox", { name: "#1 First issue" }) as HTMLInputElement).checked, true);
});

test("ignores an issue response after switching workspaces", async () => {
  let resolveIssues: (response: Response) => void = () => {};
  githubHandler = (url) => url.includes("/repository")
    ? new Response(JSON.stringify({ isRepository: !url.includes("project") }))
    : new Promise<Response>((resolve) => { resolveIssues = resolve; });
  directoryHandler = (url) => new Response(JSON.stringify(url.includes("path=")
    ? { path: "/workspace/project", parent: "/workspace", directories: [] }
    : { path: "/workspace", parent: "/", directories: [{ name: "project", path: "/workspace/project" }] }));
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
  fireEvent.click(await ui.findByRole("button", { name: "Import GitHub issues" }));
  await ui.findByText("Loading issues…");
  fireEvent.click(ui.getByRole("button", { name: "Browse directories" }));
  fireEvent.click(await ui.findByText("project"));
  await ui.findByText("/workspace/project");
  fireEvent.click(ui.getByText("Use this workspace"));
  await act(() => resolveIssues(new Response(JSON.stringify({
    repository: { name: "org/repo", host: "github.com" },
    issues: [{ number: 1, title: "Old issue", body: "old", url: "https://github.com/org/repo/issues/1" }],
  }))));
  assert.equal(ui.queryByText("Old issue"), null);
  assert.equal(ui.queryByRole("dialog", { name: "Import GitHub issues" }), null);
});

test("persists a selected workspace and restores it after reload", async () => {
  const first = render(<App />);
  await first.findByText("/workspace");
  fireEvent.click(first.getByText("Use this workspace"));
  await waitFor(() => assert.equal(dom.window.localStorage.getItem("lao.workspace"), "/workspace"));
  first.unmount();
  const restored = render(<App />);
  assert.ok(restored.getByText("/workspace"));
  assert.ok(restored.getByRole("button", { name: "Start session" }));
  assert.equal(restored.queryByText("Use this workspace"), null);
});

test("opens and dismisses the directory browser as a modal", async () => {
  const ui = render(<App />);
  const dialog = ui.getByRole("dialog", { name: "Choose a workspace" });
  assert.equal(dialog.hasAttribute("open"), true);
  await ui.findByText("/workspace");
  fireEvent(dialog, new dom.window.Event("cancel", { bubbles: true, cancelable: true }));
  assert.equal(ui.queryByRole("dialog"), null);
  fireEvent.click(ui.getByRole("button", { name: "Browse directories" }));
  assert.ok(ui.getByRole("dialog", { name: "Choose a workspace" }));
  fireEvent.click(ui.getByRole("button", { name: "Close" }));
  assert.equal(ui.queryByRole("dialog"), null);
});

test("shows directory errors in the modal and retries the failed path", async () => {
  let fail = true;
  directoryHandler = (url) => {
    if (url.includes("path=") && fail) return new Response(JSON.stringify({ error: "Cannot browse directory" }), { status: 400 });
    return new Response(JSON.stringify(url.includes("path=")
      ? { path: "/workspace/project", parent: "/workspace", directories: [] }
      : { path: "/workspace", parent: "/", directories: [{ name: "project", path: "/workspace/project" }] }), { status: 200 });
  };
  const ui = render(<App />);
  await ui.findByText("project");
  fireEvent.click(ui.getByText("project"));
  assert.match((await ui.findByRole("alert")).textContent ?? "", /Cannot browse directory/);
  fail = false;
  fireEvent.click(ui.getByRole("button", { name: "Retry" }));
  await ui.findByText("/workspace/project");
  assert.equal(ui.queryByRole("alert"), null);
});

test("an active session replaces the saved workspace", async () => {
  dom.window.localStorage.setItem("lao.workspace", "/old");
  const ui = render(<App />);
  assert.ok(ui.getByText("/old"));
  await act(() => FakeEventSource.current.state({
    status: "ready", cwd: "/active", error: null, promptPending: false, foreground: null,
    transcript: [], configOptions: [], modes: null, interactions: [],
  }));
  assert.ok(ui.getByText("/active"));
  await waitFor(() => assert.equal(dom.window.localStorage.getItem("lao.workspace"), "/active"));
});

test("replaces a session in its current workspace after confirmation and clears the draft", async () => {
  let resolveStop!: (response: Response) => void;
  let resolveStart!: (response: Response) => void;
  sessionHandler = (method) => new Promise<Response>((resolve) => {
    if (method === "DELETE") resolveStop = resolve;
    else resolveStart = resolve;
  });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  const state = {
    status: "ready", cwd: "/active", error: null, promptPending: false, foreground: null,
    transcript: [], configOptions: [], modes: null, interactions: [],
  };
  await act(() => { FakeEventSource.current.onopen?.(); FakeEventSource.current.state(state); });
  const input = ui.getByLabelText("Message Copilot") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "unsent draft" } });
  dom.window.confirm = () => false;
  fireEvent.click(ui.getByRole("button", { name: "New session" }));
  assert.equal(requests.filter((entry) => entry.url === "/api/session").length, 0);
  assert.equal(input.value, "unsent draft");

  dom.window.confirm = () => true;
  await act(() => FakeEventSource.current.state({ ...state, promptPending: true, interactions: [{
    id: "request-1", kind: "permission", request: { toolCall: {}, options: [] },
  }] }));
  fireEvent.click(ui.getByRole("button", { name: "New session" }));
  fireEvent.click(ui.getByRole("button", { name: "New session" }));
  assert.deepEqual(requests.filter((entry) => entry.url === "/api/session").map((entry) => entry.method), ["DELETE"]);
  assert.equal((ui.getByRole("button", { name: "New session" }) as HTMLButtonElement).disabled, true);
  await act(() => resolveStop(new Response(JSON.stringify({ ok: true }), { status: 200 })));
  await waitFor(() => assert.deepEqual(requests.filter((entry) => entry.url === "/api/session").map((entry) => [entry.method, entry.body]), [
    ["DELETE", "{}"], ["POST", '{"cwd":"/active"}'],
  ]));
  assert.equal(input.value, "");
  await act(() => FakeEventSource.current.state({ ...state, status: "starting" }));
  assert.equal((ui.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled, true);
  await act(() => resolveStart(new Response(JSON.stringify({ ok: true }), { status: 201 })));
});

test("reports replacement failures and only clears the draft after a successful stop", async () => {
  let failStop = true;
  sessionHandler = (method) => new Response(JSON.stringify({ error: method === "DELETE" ? "Stop failed" : "Start failed" }), {
    status: method === "DELETE" && !failStop ? 200 : 500,
  });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
      transcript: [], configOptions: [], modes: null, interactions: [],
    });
  });
  const input = ui.getByLabelText("Message Copilot") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "draft" } });
  fireEvent.click(ui.getByRole("button", { name: "New session" }));
  assert.match((await ui.findByRole("alert")).textContent ?? "", /Stop failed/);
  assert.equal(input.value, "draft");
  assert.deepEqual(requests.filter((entry) => entry.url === "/api/session").map((entry) => entry.method), ["DELETE"]);
  failStop = false;
  fireEvent.click(ui.getByRole("button", { name: "New session" }));
  await waitFor(() => assert.match(ui.getByRole("alert").textContent ?? "", /Start failed/));
  assert.equal(input.value, "");
});

test("keeps replacement locked when an earlier request finishes and hides it during task runs", async () => {
  let resolvePrompt!: (response: Response) => void;
  let resolveStop!: (response: Response) => void;
  promptHandler = () => new Promise<Response>((resolve) => { resolvePrompt = resolve; });
  sessionHandler = (method) => method === "DELETE"
    ? new Promise<Response>((resolve) => { resolveStop = resolve; })
    : new Response("{}", { status: 201 });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
      transcript: [], configOptions: [], modes: null, interactions: [],
    });
  });
  fireEvent.change(ui.getByLabelText("Message Copilot"), { target: { value: "work" } });
  fireEvent.click(ui.getByRole("button", { name: "Send" }));
  fireEvent.click(ui.getByRole("button", { name: "New session" }));
  await act(() => resolvePrompt(new Response("{}", { status: 202 })));
  assert.equal((ui.getByRole("button", { name: "Stop session" }) as HTMLButtonElement).disabled, true);
  assert.equal((ui.getByRole("button", { name: "New session" }) as HTMLButtonElement).disabled, true);
  await act(() => resolveStop(new Response("{}", { status: 200 })));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/session" && entry.method === "POST")));
  await act(() => FakeEventSource.current.queue({
    revision: 1, status: "running", directory: "/workspace", current: null, phase: "waiting", completed: 0, total: 1, error: null,
  }));
  assert.equal(ui.queryByRole("button", { name: "New session" }), null);
});

for (const control of ["mode selector", "legacy mode selector", "keyboard"] as const) {
  test(`keeps Stop session available during a mode change via ${control}`, async () => {
    let resolveConfig!: (response: Response) => void;
    let resolveStop!: (response: Response) => void;
    configHandler = () => new Promise<Response>((resolve) => { resolveConfig = resolve; });
    sessionHandler = () => new Promise<Response>((resolve) => { resolveStop = resolve; });
    const ui = render(<App />);
    await ui.findByText("/workspace");
    await act(() => {
      FakeEventSource.current.onopen?.();
      FakeEventSource.current.state({
        status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
        transcript: [], interactions: [],
        configOptions: control === "legacy mode selector" ? [] : [{
          id: "mode", type: "select", category: "mode", name: "Mode", currentValue: "plan",
          options: [{ value: "plan", name: "Plan" }, { value: "interactive", name: "Interactive" }],
        }],
        modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }, { id: "interactive", name: "Interactive" }] },
      });
    });
    const stop = ui.getByRole("button", { name: "Stop session" }) as HTMLButtonElement;
    if (control === "keyboard") fireEvent.keyDown(ui.getByLabelText("Message Copilot"), { key: "Tab" });
    else fireEvent.change(ui.getByRole("combobox", { name: "Mode" }), { target: { value: "interactive" } });
    assert.ok(requests.some((entry) => entry.url === "/api/config"));
    assert.equal((ui.getByRole("combobox", { name: "Mode" }) as HTMLSelectElement).disabled, true);
    assert.equal(stop.disabled, false);
    fireEvent.click(stop);
    assert.equal(stop.disabled, true);
    assert.ok(requests.some((entry) => entry.url === "/api/session" && entry.method === "DELETE"));
    await act(() => resolveConfig(new Response("{}")));
    assert.equal(stop.disabled, true);
    await act(() => resolveStop(new Response(JSON.stringify({ error: "Stop failed" }), { status: 500 })));
    assert.equal(stop.disabled, false);
    assert.match(ui.getByRole("alert").textContent ?? "", /Stop failed/);
  });
}

test("shows the selected model and reported context usage in the session", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.state({
    status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
    transcript: [], interactions: [], modes: null,
    configOptions: [{ id: "model", type: "select", category: "model", name: "Model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] }],
    contextUsage: { used: 12345, size: 128000 },
  }));
  assert.ok(ui.getByText("Model selected: Auto"));
  assert.ok(ui.getByText("12,345 / 128,000 tokens"));
  assert.equal((ui.getByLabelText("Context window usage") as HTMLProgressElement).value, 12345);
});

test("displays the plan and sends the selected action while preserving review feedback", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  const state = {
    status: "ready", cwd: "/workspace", error: null, promptPending: false, planActionPending: false,
    foreground: null, transcript: [], interactions: [], modes: null, configOptions: [],
    planReview: { id: "review-1", summary: "Short summary", plan: "# Saved plan\nAdd tests.", error: null },
  };
  await act(() => FakeEventSource.current.state(state));
  assert.ok(ui.getByText("Short summary"));
  assert.ok(ui.getByRole("heading", { name: "Saved plan" }));
  for (const [label, action] of [
    ["Execute in autopilot", "autopilot"],
    ["Execute interactively", "interactive"],
    ["Do nothing", "dismiss"],
  ] as const) {
    await waitFor(() => assert.equal((ui.getByRole("button", { name: label }) as HTMLButtonElement).disabled, false));
    fireEvent.click(ui.getByRole("button", { name: label }));
    await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/plan" && entry.body === JSON.stringify({ id: "review-1", action }))));
  }
  await waitFor(() => assert.equal((ui.getByRole("button", { name: "Review and change" }) as HTMLButtonElement).disabled, false));
  const actionCount = requests.filter((entry) => entry.url === "/api/plan").length;
  fireEvent.click(ui.getByRole("button", { name: "Review and change" }));
  await waitFor(() => assert.ok(document.activeElement === ui.getByLabelText("Message Copilot")));
  assert.equal(requests.filter((entry) => entry.url === "/api/plan").length, actionCount);
  assert.ok(ui.getByRole("heading", { name: "Saved plan" }));
  assert.equal(requests.some((entry) => entry.url === "/api/prompt" || entry.url === "/api/config"), false);
  await act(() => FakeEventSource.current.state({ ...state, planReview: { ...state.planReview, plan: null, error: "No saved plan was found." } }));
  assert.ok(ui.getByRole("alert").textContent?.includes("No saved plan"));
  assert.equal((ui.getByRole("button", { name: "Execute in autopilot" }) as HTMLButtonElement).disabled, true);
  assert.equal((ui.getByRole("button", { name: "Execute interactively" }) as HTMLButtonElement).disabled, true);
});

test("manages task ordering", async () => {
  let tasks = [
    { id: "one", directory: "/workspace", name: "First task", prompt: "Investigate the issue", order: 0, status: "open" },
    { id: "done", directory: "/workspace", name: "Completed task", prompt: "Finished", order: 1, status: "done" },
    { id: "two", directory: "/workspace", name: "Second task", prompt: "Write tests", order: 2, status: "open" },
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
  assert.equal(ui.queryByText("Completed task"), null);
  assert.equal((ui.getByRole("button", { name: "Move First task up" }) as HTMLButtonElement).disabled, true);
  assert.equal((ui.getByRole("button", { name: "Move Second task down" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(ui.getByRole("button", { name: "Move Second task up" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/tasks/order" && entry.body === '{"directory":"/workspace","ids":["two","done","one"]}')));
  await waitFor(() => assert.equal(ui.getAllByRole("listitem")[0].textContent?.includes("Second task"), true));
  assert.equal(ui.queryByRole("button", { name: "Copy prompt to session" }), null);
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
  const newDialog = ui.getByRole("dialog", { name: "New task" });
  assert.equal(newDialog.hasAttribute("open"), true);
  assert.equal(ui.queryByLabelText("Status"), null);
  assert.equal((ui.getByRole("button", { name: "Save task" }) as HTMLButtonElement).disabled, true);
  fireEvent(newDialog, new dom.window.Event("cancel", { bubbles: true, cancelable: true }));
  assert.equal(ui.queryByRole("dialog"), null);
  fireEvent.click(ui.getByText("New task"));
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Fix bug" } });
  await userEvent.type(ui.getByRole("textbox", { name: "Prompt" }), "Find the cause");
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByText("Fix bug");
  assert.ok(requests.some((entry) => entry.method === "POST" && entry.body === '{"directory":"/workspace","name":"Fix bug","prompt":"Find the cause","status":"open"}'));
  assert.equal(ui.queryByRole("dialog"), null);
  fireEvent.click(ui.getByRole("button", { name: "Delete Fix bug" }));
  await ui.findByText("No tasks yet");
  fireEvent.click(ui.getByText("New task"));
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Fix bug" } });
  await userEvent.type(ui.getByRole("textbox", { name: "Prompt" }), "Find the cause");
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByText("Fix bug");
  fireEvent.click(ui.getByRole("button", { name: "Edit Fix bug" }));
  assert.ok(ui.getByRole("dialog", { name: "Edit task" }));
  assert.equal((ui.getByLabelText("Name") as HTMLInputElement).value, "Fix bug");
  fireEvent.change(ui.getByLabelText("Status"), { target: { value: "done" } });
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByText("No active tasks");
  assert.equal(ui.queryByText("Fix bug"), null);
  assert.ok(requests.some((entry) => entry.method === "PATCH" && entry.body?.includes('"status":"done"')));
  taskHandler = () => new Response(JSON.stringify({ error: "Task database is unavailable" }), { status: 503 });
  fireEvent.click(ui.getByText("New task"));
  assert.equal(ui.queryByLabelText("Status"), null);
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Retry" } });
  await userEvent.type(ui.getByRole("textbox", { name: "Prompt" }), "Try again");
  fireEvent.click(ui.getByText("Save task"));
  await ui.findByRole("alert");
  assert.ok(ui.getByRole("dialog", { name: "New task" }).contains(ui.getByRole("alert")));
  assert.match(ui.getByRole("alert").textContent ?? "", /Task database is unavailable/);
});

test("formats a task prompt as Markdown and renders it", async () => {
  let task: { id: string; directory: string; name: string; prompt: string; order: number; status: string } | undefined;
  taskHandler = (_url, method, body) => {
    if (method === "POST") task = { id: "one", order: 0, ...JSON.parse(body!) };
    return new Response(JSON.stringify(task ? [task] : []), { status: 200 });
  };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("No tasks yet");
  fireEvent.click(ui.getByText("New task"));
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Formatted task" } });
  const editor = ui.getByRole("textbox", { name: "Prompt" });
  await userEvent.type(editor, "   ");
  assert.equal((ui.getByRole("button", { name: "Save task" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
  fireEvent.click(ui.getByText("New task"));
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Formatted task" } });
  const richEditor = ui.getByRole("textbox", { name: "Prompt" });
  await userEvent.type(richEditor, "Important work");
  const selection = dom.window.getSelection()!;
  const range = dom.window.document.createRange();
  range.selectNodeContents(richEditor.querySelector("p")!);
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(dom.window.document, new dom.window.Event("selectionchange"));
  fireEvent.click(ui.getByRole("button", { name: "Bold" }));
  fireEvent.click(ui.getByRole("button", { name: "Heading 2" }));
  assert.equal(ui.getByRole("button", { name: "Heading 2" }).getAttribute("aria-pressed"), "true");
  fireEvent.click(ui.getByRole("button", { name: "Bulleted list" }));
  assert.equal(ui.getByRole("button", { name: "Bulleted list" }).getAttribute("aria-pressed"), "true");
  fireEvent.click(ui.getByRole("button", { name: "Undo" }));
  assert.equal((ui.getByRole("button", { name: "Redo" }) as HTMLButtonElement).disabled, false);
  fireEvent.click(ui.getByRole("button", { name: "Redo" }));
  assert.equal(ui.getByRole("button", { name: "Bulleted list" }).getAttribute("aria-pressed"), "true");
  fireEvent.click(ui.getByRole("button", { name: "Bulleted list" }));
  fireEvent.click(ui.getByRole("button", { name: "Heading 2" }));
  fireEvent.click(ui.getByRole("button", { name: "Save task" }));
  await ui.findByText("Formatted task");
  assert.equal(task?.prompt.trim(), "## **Important work**");
  assert.equal(ui.getByRole("heading", { name: "Important work", level: 2 }).querySelector("strong")?.textContent, "Important work");
  fireEvent.click(ui.getByRole("button", { name: "Edit Formatted task" }));
  assert.ok(ui.getByRole("toolbar", { name: "Prompt formatting" }));
  fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
});

test("preserves unsupported Markdown and edits it in source mode", async () => {
  const original = "Before\n\n<!-- important note -->\n\nAfter  \n";
  let task = { id: "one", directory: "/workspace", name: "Legacy task", prompt: original, order: 0, status: "open" };
  taskHandler = (_url, method, body) => {
    if (method === "PATCH") task = { ...task, ...JSON.parse(body!) };
    return new Response(JSON.stringify([task]), { status: 200 });
  };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("Legacy task");
  fireEvent.click(ui.getByRole("button", { name: "Edit Legacy task" }));
  assert.ok(ui.getByText(/cannot be safely converted/));
  const source = ui.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
  assert.equal(source.value, original);
  fireEvent.change(ui.getByLabelText("Name"), { target: { value: "Renamed task" } });
  fireEvent.click(ui.getByRole("button", { name: "Save task" }));
  await ui.findByText("Renamed task");
  assert.equal(task.prompt, original);
  fireEvent.click(ui.getByRole("button", { name: "Edit Renamed task" }));
  const updated = `${original}Extra`;
  fireEvent.change(ui.getByRole("textbox", { name: "Prompt" }), { target: { value: updated } });
  fireEvent.click(ui.getByRole("button", { name: "Save task" }));
  await waitFor(() => assert.equal(task.prompt, updated));
  assert.equal(task.prompt, updated);
});

test("keeps existing prompt bytes when editing other task fields", async () => {
  const prompts = [
    "First line\nSecond line  \n",
    "Review [the guide](https://example.com) and `code`.",
    "```ts\nconst value = 1;\n```",
    "Use <literal> & special_characters",
  ];
  const tasks = prompts.map((prompt, index) => ({
    id: String(index), directory: "/workspace", name: `Task ${index}`, prompt, order: index, status: "open",
  }));
  taskHandler = (url, method, body) => {
    if (method === "PATCH") Object.assign(tasks[Number(url.split("/").at(-1))], JSON.parse(body!));
    return new Response(JSON.stringify(tasks), { status: 200 });
  };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("Task 0");
  for (let index = 0; index < prompts.length; index++) {
    fireEvent.click(ui.getByRole("button", { name: `Edit Task ${index}` }));
    fireEvent.change(ui.getByLabelText("Name"), { target: { value: `Updated ${index}` } });
    fireEvent.click(ui.getByRole("button", { name: "Save task" }));
    await ui.findByText(`Updated ${index}`);
    assert.equal(tasks[index].prompt, prompts[index]);
  }
});

test("starts and controls a queue while protecting task edits", async () => {
  const task = { id: "one", directory: "/workspace", name: "First task", prompt: "Do work", order: 0, status: "open" };
  taskHandler = () => new Response(JSON.stringify([task]), { status: 200 });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("First task");
  fireEvent.click(ui.getByRole("button", { name: "Start queue" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/queue" && entry.method === "POST")));
  const queue = { revision: 1, status: "running", directory: "/workspace", current: { id: "one", name: "First task" }, phase: "waiting", completed: 0, total: 2, error: null };
  await act(() => {
    FakeEventSource.current.state({ status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null, transcript: [], configOptions: [], modes: null, interactions: [] });
    FakeEventSource.current.queue(queue);
  });
  assert.ok(ui.getByLabelText("Message Copilot"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  assert.equal((await ui.findByRole("button", { name: "Edit First task" }) as HTMLButtonElement).disabled, true);
  assert.equal((ui.getByRole("button", { name: "Start queue" }) as HTMLButtonElement).disabled, true);
  assert.equal((ui.getByRole("button", { name: "Run First task" }) as HTMLButtonElement).disabled, true);
  await act(() => FakeEventSource.current.queue({ ...queue, revision: 2 }));
  assert.ok(ui.getByRole("heading", { name: "Tasks", level: 2 }));
  fireEvent.click(ui.getByRole("button", { name: "Complete task" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/queue/complete")));
  await act(() => FakeEventSource.current.queue({ ...queue, revision: 3, completed: 1, phase: "starting" }));
  assert.ok(ui.getByLabelText("Message Copilot"));
  assert.equal(new URLSearchParams(dom.window.location.search).get("view"), "session");
  fireEvent.click(ui.getByRole("button", { name: "Stop queue" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/queue" && entry.method === "DELETE")));
  await act(() => FakeEventSource.current.queue({ ...queue, status: "failed", error: "Agent failed" }));
  assert.match(ui.getByRole("alert").textContent ?? "", /Agent failed/);
});

test("runs an open task individually from its row", async () => {
  const tasks = [
    { id: "one", directory: "/workspace", name: "First task", prompt: "Do the first thing", order: 0, status: "open" },
    { id: "two", directory: "/workspace", name: "Second task", prompt: "Do the next thing", order: 1, status: "open" },
    { id: "done", directory: "/workspace", name: "Completed task", prompt: "Finished", order: 2, status: "done" },
    { id: "working", directory: "/workspace", name: "Interrupted task", prompt: "Retry later", order: 3, status: "in-progress" },
  ];
  taskHandler = () => new Response(JSON.stringify(tasks), { status: 200 });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  await ui.findByText("First task");
  assert.equal(ui.queryByRole("button", { name: "Run Completed task" }), null);
  assert.equal((ui.getByRole("button", { name: "Run First task" }) as HTMLButtonElement).disabled, true);
  await act(() => FakeEventSource.current.onopen?.());
  assert.equal((ui.getByRole("button", { name: "Run Interrupted task" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(ui.getByRole("button", { name: "Run First task" }));
  await waitFor(() => assert.ok(requests.some((entry) =>
    entry.url === "/api/queue" && entry.method === "POST" &&
    entry.body === '{"directory":"/workspace","taskId":"one"}')));
  const queue = { revision: 1, status: "running", directory: "/workspace", current: { id: "one", name: "First task" }, phase: "waiting", completed: 0, total: 1, error: null };
  await act(() => {
    FakeEventSource.current.state({ status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null, transcript: [], configOptions: [], modes: null, interactions: [] });
    FakeEventSource.current.queue(queue);
  });
  assert.ok(ui.getByRole("heading", { name: "Session", level: 2 }));
  fireEvent.click(ui.getByRole("button", { name: "Complete task" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/queue/complete")));
  tasks[0].status = "done";
  await act(() => FakeEventSource.current.queue({ ...queue, revision: 2, status: "completed", phase: null, completed: 1 }));
  assert.equal(ui.queryByRole("button", { name: "Complete task" }), null);
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  assert.equal((await ui.findByRole("button", { name: "Run Second task" }) as HTMLButtonElement).disabled, false);
  assert.equal(ui.queryByRole("button", { name: "Run First task" }), null);
});

test("blocks duplicate task runs while pending and surfaces execution errors", async () => {
  taskHandler = () => new Response(JSON.stringify([
    { id: "one", directory: "/workspace", name: "First task", prompt: "Work", order: 0, status: "open" },
  ]), { status: 200 });
  let finish!: (response: Response) => void;
  queueHandler = () => new Promise<Response>((resolve) => { finish = resolve; });
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Use this workspace"));
  fireEvent.click(ui.getByRole("button", { name: "Tasks" }));
  const run = await ui.findByRole("button", { name: "Run First task" }) as HTMLButtonElement;
  fireEvent.click(run);
  assert.equal(run.disabled, true);
  assert.equal((ui.getByRole("button", { name: "Start queue" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(run);
  assert.equal(requests.filter((entry) => entry.url === "/api/queue").length, 1);
  await act(() => finish(new Response(JSON.stringify({ error: "Task is not open" }), { status: 409 })));
  assert.match(ui.getByRole("alert").textContent ?? "", /Task is not open/);
  assert.equal(run.disabled, false);
  assert.ok(ui.getByRole("heading", { name: "Tasks", level: 2 }));
});

test("renders agent markdown safely and exposes tool details", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.state({
    status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
    transcript: [{ kind: "agent", text: "**Important**\n\n[Documentation](https://example.com \"Reference\")\n\n<script>alert(1)</script>" }, { kind: "tool", text: JSON.stringify({ title: "Read file", status: "completed", rawInput: { path: "src/app.ts" } }) }],
    configOptions: [], modes: null, interactions: [],
  }));
  assert.equal(ui.getByText("Important").tagName, "STRONG");
  assert.equal(ui.container.querySelector("script"), null);
  const link = ui.getByRole("link", { name: "Documentation" });
  assert.equal(link.getAttribute("href"), "https://example.com");
  assert.equal(link.getAttribute("title"), "Reference");
  assert.equal(link.getAttribute("target"), "_blank");
  assert.equal(link.getAttribute("rel"), "noopener noreferrer");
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

for (const legacy of [false, true]) {
  test(`updates the composer accent with ${legacy ? "legacy" : "modern"} agent mode changes`, async () => {
    const ui = render(<App />);
    const base = {
      status: "ready", cwd: "/workspace", error: null, promptPending: false,
      foreground: null, transcript: [], interactions: [],
    };
    const cases = [
      ["plan", "plan"],
      ["interactive", "interactive"],
      ["autopilot", "autopilot"],
      ["agent", "interactive"],
      ["ask", "interactive"],
      ["https://agentclientprotocol.com/protocol/session-modes#plan", "plan"],
      ["https://agentclientprotocol.com/protocol/session-modes#agent", "interactive"],
      ["https://agentclientprotocol.com/protocol/session-modes#autopilot", "autopilot"],
      ["unknown", null],
    ] as const;
    const modes = cases.map(([id]) => ({ id, name: id }));
    for (const [current, expected] of cases) {
      await act(() => FakeEventSource.current.state({
        ...base,
        modes: { currentModeId: legacy ? current : "ask", availableModes: modes },
        configOptions: legacy ? [] : [{
          id: "mode", name: "Mode", type: "select", category: "mode", currentValue: current,
          options: modes.map(({ id, name }) => ({ value: id, name })),
        }],
      }));
      const composer = ui.getByRole("textbox", { name: "Message Copilot" }).closest("form");
      assert.equal(composer?.getAttribute("data-mode"), expected);
    }
    await act(() => FakeEventSource.current.state({ ...base, configOptions: [], modes: null }));
    assert.equal(ui.getByRole("textbox", { name: "Message Copilot" }).closest("form")?.getAttribute("data-mode"), null);
  });
}

test("changes modern and legacy modes without confirmation", async () => {
  let confirmations = 0;
  dom.window.confirm = () => { confirmations++; return false; };
  const ui = render(<App />);
  await ui.findByText("/workspace");
  const base = { status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null, transcript: [], interactions: [] };
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      ...base, modes: null, configOptions: [
        { id: "mode", type: "select", category: "mode", name: "Mode", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "plan", name: "Plan" }] },
        { id: "model", type: "select", category: "model", name: "Model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
      ],
    });
  });
  const composer = ui.getByLabelText("Message Copilot").closest("form");
  assert.ok(composer?.contains(ui.getByLabelText("Mode")));
  assert.ok(composer?.contains(ui.getByLabelText("Model")));
  const footer = ui.getByRole("button", { name: "Send" }).closest(".composer-footer");
  assert.ok(footer?.contains(ui.getByLabelText("Mode")));
  assert.ok(footer?.contains(ui.getByLabelText("Model")));
  fireEvent.change(ui.getByLabelText("Mode"), { target: { value: "plan" } });
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/config" && entry.body === '{"id":"mode","value":"plan"}')));
  await act(() => FakeEventSource.current.state({
    ...base, configOptions: [], modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "plan", name: "Plan" }] },
  }));
  assert.ok(composer?.contains(ui.getByLabelText("Mode")));
  fireEvent.change(ui.getByLabelText("Mode"), { target: { value: "plan" } });
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/config" && entry.body === '{"id":"legacy-mode","value":"plan"}')));
  assert.equal(confirmations, 0);
});

test("inserts newlines on Enter and sends only on Shift+Enter", async () => {
  const ui = render(<App />);
  const user = userEvent.setup({ document: dom.window.document });
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
      transcript: [], interactions: [], modes: null, configOptions: [],
    });
  });
  const input = ui.getByLabelText("Message Copilot") as HTMLTextAreaElement;
  await user.click(input);
  await user.keyboard("{Shift>}{Enter}{/Shift}");
  assert.equal(requests.some((entry) => entry.url === "/api/prompt"), false);
  await user.keyboard("Hello{Enter}world");
  assert.equal(input.value, "Hello\nworld");
  assert.equal(requests.some((entry) => entry.url === "/api/prompt"), false);
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true, isComposing: true });
  assert.equal(requests.some((entry) => entry.url === "/api/prompt"), false);
  await user.keyboard("{Shift>}{Enter}{/Shift}");
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/prompt" && entry.body === '{"text":"Hello\\nworld"}')));
  await waitFor(() => assert.equal(input.value, ""));
});

for (const sendWithKeyboard of [true, false]) {
  test(`keeps composer focus through sending by ${sendWithKeyboard ? "keyboard" : "button"} and the pending response`, async () => {
    const ui = render(<App />);
    const user = userEvent.setup({ document: dom.window.document });
    await ui.findByText("/workspace");
    const state = {
      status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
      transcript: [], interactions: [], modes: null, configOptions: [],
    };
    await act(() => {
      FakeEventSource.current.onopen?.();
      FakeEventSource.current.state(state);
    });
    const input = ui.getByLabelText("Message Copilot") as HTMLTextAreaElement;
    await user.click(input);
    await user.keyboard("Hello");
    if (sendWithKeyboard) await user.keyboard("{Shift>}{Enter}{/Shift}");
    else await user.click(ui.getByRole("button", { name: "Send" }));
    await waitFor(() => assert.equal(input.value, ""));
    assert.equal(document.activeElement, input);
    await act(() => FakeEventSource.current.state({ ...state, promptPending: true }));
    assert.equal(input.disabled, false);
    assert.equal(input.readOnly, true);
    assert.equal(document.activeElement, input);
    await user.keyboard("not editable{Shift>}{Enter}{/Shift}");
    assert.equal(input.value, "");
    assert.equal(requests.filter((entry) => entry.url === "/api/prompt").length, 1);
    await act(() => FakeEventSource.current.state(state));
    assert.equal(document.activeElement, input);
    assert.equal(input.readOnly, false);
    await user.keyboard("Next prompt");
    assert.equal(input.value, "Next prompt");

    await act(() => FakeEventSource.current.state({ ...state, promptPending: true }));
    const tasks = ui.getByRole("button", { name: "Tasks" });
    tasks.focus();
    await act(() => FakeEventSource.current.state(state));
    assert.equal(document.activeElement, tasks);
  });
}

for (const legacy of [false, true]) {
  test(`cycles ${legacy ? "legacy" : "modern"} modes with Tab and Shift+Tab without losing focus`, async () => {
    const ui = render(<App />);
    const user = userEvent.setup({ document: dom.window.document });
    await ui.findByText("/workspace");
    const modes = [{ id: "ask", name: "Ask" }, { id: "plan", name: "Plan" }, { id: "auto", name: "Autopilot" }];
    const base = {
      status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null,
      transcript: [], interactions: [],
    };
    const modeState = (current: string) => legacy
      ? { modes: { currentModeId: current, availableModes: modes }, configOptions: [] }
      : { modes: null, configOptions: [{ id: "mode", type: "select", category: "mode", name: "Mode", currentValue: current,
        options: [{ group: "Modes", options: modes.map((mode) => ({ value: mode.id, name: mode.name })) }] }] };
    await act(() => {
      FakeEventSource.current.onopen?.();
      FakeEventSource.current.state({ ...base, ...modeState("ask") });
    });
    const input = ui.getByLabelText("Message Copilot") as HTMLTextAreaElement;
    await user.click(input);
    const originalFetch = globalThis.fetch;
    let finish!: (response: Response) => void;
    globalThis.fetch = async (url, init) => {
      if (String(url) === "/api/config") {
        requests.push({ url: String(url), method: init?.method ?? "GET", body: String(init?.body) });
        return new Promise<Response>((resolve) => { finish = resolve; });
      }
      return originalFetch(url, init);
    };
    try {
      await user.tab();
      assert.equal(document.activeElement, input);
      assert.equal(input.disabled, false);
      assert.equal(input.readOnly, true);
      assert.equal(requests.at(-1)?.body, JSON.stringify({ id: legacy ? "legacy-mode" : "mode", value: "plan" }));
      const requestCount = requests.length;
      await user.tab({ shift: true });
      assert.equal(document.activeElement, input);
      assert.equal(requests.length, requestCount);
      await act(async () => { finish(new Response('{"ok":true}')); });
    } finally {
      globalThis.fetch = originalFetch;
    }
    await act(() => FakeEventSource.current.state({ ...base, ...modeState("ask") }));
    await user.tab({ shift: true });
    await waitFor(() => assert.ok(requests.some((entry) => entry.body === JSON.stringify({ id: legacy ? "legacy-mode" : "mode", value: "auto" }))));
    assert.equal(document.activeElement, input);
  });
}

test("follows mobile conversation updates only while near the bottom", async () => {
  mobile = true;
  let scrolls = 0;
  const originalScrollTo = dom.window.scrollTo;
  dom.window.scrollTo = () => { scrolls++; };
  Object.defineProperty(dom.window.document.documentElement, "scrollHeight", { configurable: true, value: 2000 });
  Object.defineProperty(dom.window, "scrollY", { configurable: true, value: 0 });
  try {
    const ui = render(<App />);
    await ui.findByText("/workspace");
    const base = { status: "ready", cwd: "/workspace", error: null, promptPending: false, foreground: null, interactions: [], configOptions: [], modes: null };
    await act(() => FakeEventSource.current.state({ ...base, transcript: [] }));
    assert.ok(scrolls > 0);
    fireEvent.scroll(dom.window);
    const previous = scrolls;
    await act(() => FakeEventSource.current.state({ ...base, transcript: [{ kind: "agent", text: "First" }] }));
    assert.equal(scrolls, previous);
    Object.defineProperty(dom.window, "scrollY", { configurable: true, value: 2000 });
    fireEvent.scroll(dom.window);
    await act(() => FakeEventSource.current.state({ ...base, transcript: [{ kind: "agent", text: "Second" }] }));
    assert.ok(scrolls > previous);
  } finally {
    dom.window.scrollTo = originalScrollTo;
    Reflect.deleteProperty(dom.window.document.documentElement, "scrollHeight");
    Reflect.deleteProperty(dom.window, "scrollY");
  }
});

test("keeps running composer actions accessible", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: true, foreground: "Running a long operation",
      transcript: [], interactions: [], configOptions: [], modes: null,
    });
  });
  assert.equal(ui.getByText("Working: Running a long operation").getAttribute("role"), "status");
  assert.equal((ui.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(ui.getByRole("button", { name: "Cancel prompt" }));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/cancel")));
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

test("submits custom text for single- and multi-choice clarification fields", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => {
    FakeEventSource.current.onopen?.();
    FakeEventSource.current.state({
      status: "ready", cwd: "/workspace", error: null, promptPending: true, foreground: null,
      transcript: [], configOptions: [], modes: null,
      interactions: [{ id: "form-custom", kind: "form", request: {
        message: "Choose options",
        requestedSchema: { type: "object", properties: {
          choice: { type: "string", title: "Choice", enum: ["one", "two"] },
          tags: { type: "array", title: "Tags", items: { type: "string", enum: ["red", "blue"] } },
        }, required: ["choice", "tags"] },
      } }],
    });
  });
  fireEvent.change(ui.getByLabelText("Other answer for Choice"), { target: { value: "something else" } });
  await userEvent.selectOptions(ui.getByLabelText("Tags"), ["red"]);
  fireEvent.change(ui.getByLabelText("Other answer for Tags"), { target: { value: "amber" } });
  fireEvent.click(ui.getByText("Submit"));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/interaction")));
  const request = requests.find((entry) => entry.url === "/api/interaction");
  assert.deepEqual(JSON.parse(request?.body ?? "{}"), {
    id: "form-custom",
    value: { action: "accept", content: { choice: "something else", tags: ["red", "amber"] }, freeTextFields: ["choice", "tags"] },
  });
});

test("alerts once for input and completed responses, without replaying on reconnect", async () => {
  const notificationDescriptor = Object.getOwnPropertyDescriptor(dom.window, "Notification");
  const audioDescriptor = Object.getOwnPropertyDescriptor(dom.window, "AudioContext");
  const notifications: string[] = [];
  let sounds = 0;
  class FakeNotification {
    static permission = "granted";
    static async requestPermission() { return "granted"; }
    constructor(_title: string, options: { body: string }) { notifications.push(options.body); }
  }
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    createOscillator() {
      return { frequency: { value: 0 }, connect() {}, start() { sounds++; }, stop() {} };
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
    async close() {}
  }
  Object.defineProperty(dom.window, "Notification", { configurable: true, value: FakeNotification });
  Object.defineProperty(dom.window, "AudioContext", { configurable: true, value: FakeAudioContext });
  try {
    const ui = render(<App />);
    await ui.findByText("/workspace");
    const base = {
      revision: 1, sessionId: "session-1", status: "ready", cwd: "/workspace", error: null,
      promptPending: false, completedPromptId: null, foreground: null, transcript: [], interactions: [],
      configOptions: [], modes: null, planReview: null, planActionPending: false, contextUsage: null,
    };
    await act(() => {
      FakeEventSource.current.onopen?.();
      FakeEventSource.current.state(base);
    });
    fireEvent.click(ui.getByRole("button", { name: "Enable alerts" }));
    await ui.findByRole("button", { name: "Disable alerts" });
    const working = { ...base, promptPending: true };
    await act(() => FakeEventSource.current.state(working));
    assert.ok(ui.container.querySelector(".activity-spinner"));
    const permission = { id: "p1", kind: "permission", request: { toolCall: {}, options: [] } };
    const paused = { ...working, interactions: [permission] };
    await act(() => FakeEventSource.current.state(paused));
    assert.equal(ui.container.querySelector(".activity-spinner"), null);
    assert.ok(ui.getAllByText("Needs attention").length > 0);
    await act(() => FakeEventSource.current.state({ ...paused, revision: 2 }));
    const form = { id: "f1", kind: "form", request: { message: "Question", requestedSchema: { properties: {} } } };
    await act(() => FakeEventSource.current.state({ ...working, interactions: [form] }));
    const review = { id: "r1", summary: "", plan: "# Plan", error: null };
    await act(() => FakeEventSource.current.state({ ...working, planReview: review }));
    await act(() => FakeEventSource.current.state({ ...base, planReview: review, completedPromptId: "c1" }));
    await act(() => FakeEventSource.current.state({ ...base, planReview: review, completedPromptId: "c1", revision: 4 }));
    fireEvent.click(ui.getByRole("button", { name: /Tasks/ }));
    await act(() => FakeEventSource.current.state(working));
    await act(() => FakeEventSource.current.state({ ...base, completedPromptId: "c2" }));
    await act(() => FakeEventSource.current.state(working));
    await act(() => FakeEventSource.current.state(base));
    assert.deepEqual(notifications, ["Permission requested.", "Your answer is needed.", "A plan is ready for review.", "The agent finished its response."]);
    assert.equal(sounds, 4);
    await act(() => {
      FakeEventSource.current.onerror?.();
      FakeEventSource.current.onopen?.();
      FakeEventSource.current.state({ ...base, completedPromptId: "missed" });
    });
    assert.equal(notifications.length, 4);
    fireEvent.click(ui.getByRole("button", { name: "Disable alerts" }));
    await act(() => FakeEventSource.current.state(working));
    await act(() => FakeEventSource.current.state({ ...base, completedPromptId: "c3" }));
    assert.equal(notifications.length, 4);
  } finally {
    if (notificationDescriptor) Object.defineProperty(dom.window, "Notification", notificationDescriptor);
    else Reflect.deleteProperty(dom.window, "Notification");
    if (audioDescriptor) Object.defineProperty(dom.window, "AudioContext", audioDescriptor);
    else Reflect.deleteProperty(dom.window, "AudioContext");
  }
});

test("keeps sound enabled when notification permission is denied", async () => {
  const notificationDescriptor = Object.getOwnPropertyDescriptor(dom.window, "Notification");
  const audioDescriptor = Object.getOwnPropertyDescriptor(dom.window, "AudioContext");
  let sounds = 0;
  class DeniedNotification {
    static permission = "denied";
    static async requestPermission() { return "denied"; }
  }
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    createOscillator() { return { frequency: { value: 0 }, connect() {}, start() { sounds++; }, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    async close() {}
  }
  Object.defineProperty(dom.window, "Notification", { configurable: true, value: DeniedNotification });
  Object.defineProperty(dom.window, "AudioContext", { configurable: true, value: FakeAudioContext });
  try {
    const ui = render(<App />);
    fireEvent.click(ui.getByRole("button", { name: "Enable alerts" }));
    assert.ok(await ui.findByText("Browser notifications are not allowed."));
    assert.equal(dom.window.localStorage.getItem("lao.alerts"), "enabled");
    const base = {
      sessionId: "session-1", status: "ready", cwd: "/workspace", error: null,
      promptPending: true, completedPromptId: null, foreground: null, transcript: [], interactions: [],
      configOptions: [], modes: null, planReview: null, planActionPending: false,
    };
    await act(() => {
      FakeEventSource.current.onopen?.();
      FakeEventSource.current.state(base);
      FakeEventSource.current.state({ ...base, promptPending: false, completedPromptId: "done" });
    });
    assert.equal(sounds, 1);
    fireEvent.click(ui.getByRole("button", { name: "Disable alerts" }));
    assert.equal(dom.window.localStorage.getItem("lao.alerts"), null);
  } finally {
    if (notificationDescriptor) Object.defineProperty(dom.window, "Notification", notificationDescriptor);
    else Reflect.deleteProperty(dom.window, "Notification");
    if (audioDescriptor) Object.defineProperty(dom.window, "AudioContext", audioDescriptor);
    else Reflect.deleteProperty(dom.window, "AudioContext");
  }
});

test("reports when browser notifications and sound are unavailable", async () => {
  const notificationDescriptor = Object.getOwnPropertyDescriptor(dom.window, "Notification");
  const audioDescriptor = Object.getOwnPropertyDescriptor(dom.window, "AudioContext");
  Reflect.deleteProperty(dom.window, "Notification");
  Reflect.deleteProperty(dom.window, "AudioContext");
  try {
    const ui = render(<App />);
    fireEvent.click(ui.getByRole("button", { name: "Enable alerts" }));
    assert.ok(await ui.findByText("Browser notifications are unavailable. Sound is unavailable in this browser."));
    assert.ok(ui.getByRole("button", { name: "Disable alerts" }));
  } finally {
    if (notificationDescriptor) Object.defineProperty(dom.window, "Notification", notificationDescriptor);
    if (audioDescriptor) Object.defineProperty(dom.window, "AudioContext", audioDescriptor);
  }
});
