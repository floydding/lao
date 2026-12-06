import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { App } from "../src/App";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1:5173" });
Object.defineProperty(globalThis, "window", { value: dom.window });
Object.defineProperty(globalThis, "document", { value: dom.window.document });
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator });
dom.window.confirm = () => true;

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
globalThis.fetch = async (input, init) => {
  const url = String(input);
  requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
  return new Response(JSON.stringify(url.startsWith("/api/directories")
    ? { path: "/workspace", parent: "/", directories: [{ name: "project", path: "/workspace/project" }] }
    : { ok: true }), { status: 200 });
};

afterEach(() => {
  cleanup();
  requests.length = 0;
});

test("chooses a host directory and starts a session", async () => {
  const ui = render(<App />);
  await ui.findByText("/workspace");
  await act(() => FakeEventSource.current.onopen?.());
  fireEvent.click(ui.getByText("Start session here"));
  await waitFor(() => assert.ok(requests.some((entry) => entry.url === "/api/session" && entry.body === '{"cwd":"/workspace"}')));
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
