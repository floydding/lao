import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { createApp } from "../src/app.js";
import { TaskQueue, type QueueState } from "../src/queue.js";
import { SessionManager } from "../src/session.js";
import { TaskStore } from "../src/tasks.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const headers = { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" };

function setup(scenario?: string, readPlan?: (sessionId: string) => Promise<string>) {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder });
  const store = new TaskStore(() => ({ sqlite, db }));
  let spawnCount = 0;
  const session = new SessionManager(() => {
    spawnCount++;
    return spawn(process.execPath, scenario ? [fixture, scenario] : [fixture], { stdio: "pipe" });
  }, readPlan);
  const queue = new TaskQueue(session, store);
  const app = createApp(session, 3000, store, queue);
  const request = (path: string, method = "GET", data: unknown = {}) =>
    app.request(path, { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(data) }) });
  return { store, session, queue, request, getSpawnCount: () => spawnCount, close: async () => {
    if (queue.isActive()) await queue.stop();
    else await session.stop();
    store.close();
  } };
}

test("executes a queued plan and reports execution failures without completing the task", async () => {
  const { store, session, queue, request, close } = setup("execution-fails", async () => "# Plan");
  try {
    const task = store.create(process.cwd(), "task", "plan");
    await queue.start(process.cwd());
    await waitFor(queue, (state) => state.phase === "waiting");
    const id = session.snapshot().planReview!.id;
    assert.equal((await request("/api/plan", "POST", { id, action: "autopilot" })).status, 200);
    await waitFor(queue, (state) => state.status === "failed");
    assert.match(queue.snapshot().error ?? "", /Prompt failed/);
    assert.equal(store.get(task.id).status, "in-progress");
    assert.equal(queue.snapshot().completed, 0);
    assert.equal((await request("/api/plan", "POST", { id, action: "autopilot" })).status, 400);
  } finally { await close(); }
});

function waitFor(queue: TaskQueue, predicate: (state: QueueState) => boolean): Promise<QueueState> {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => { unsubscribe(); reject(new Error("Timed out waiting for queue")); }, 5000);
    unsubscribe = queue.subscribe((state) => {
      if (predicate(state)) {
        clearTimeout(timer);
        queueMicrotask(() => unsubscribe());
        resolve(state);
      }
    });
  });
}

test("runs open tasks in order with fresh Plan and Auto sessions and explicit completion", async () => {
  const { store, session, queue, request, getSpawnCount, close } = setup();
  try {
    const directory = process.cwd();
    const first = store.create(directory, "first", "first prompt");
    const skipped = store.create(directory, "skipped", "skip", "done");
    const secondPrompt = "## Second prompt\n\n- **Important** item";
    const second = store.create(directory, "second", secondPrompt);
    store.reorder(directory, [second.id, skipped.id, first.id]);
    await session.start(directory);
    await session.prompt("old conversation");
    assert.equal((await request("/api/queue", "POST", { directory })).status, 202);
    await waitFor(queue, (state) => state.current?.id === second.id && state.phase === "waiting");
    assert.deepEqual(store.list(directory).map((task) => task.status), ["in-progress", "done", "open"]);
    assert.equal(session.snapshot().configOptions.find((option) => option.id === "model")?.currentValue, "auto");
    assert.equal(session.snapshot().configOptions.find((option) => option.id === "mode")?.currentValue, "plan");
    assert.equal(session.snapshot().transcript[0].text, secondPrompt);
    assert.equal(queue.snapshot().completed, 0);
    assert.equal((await request("/api/queue/complete", "POST")).status, 200);
    assert.equal(store.get(second.id).status, "done");
    assert.equal(queue.snapshot().current?.id, first.id);
    assert.equal(queue.snapshot().phase, "starting");
    assert.equal(store.get(first.id).status, "in-progress");
    assert.equal((await request("/api/queue/complete", "POST")).status, 409);
    await waitFor(queue, (state) => state.current?.id === first.id && state.phase === "waiting");
    assert.equal(getSpawnCount(), 3);
    assert.equal(session.snapshot().transcript[0].text, "first prompt");
    assert.equal(session.snapshot().transcript.some((entry) => entry.text === secondPrompt), false);
    assert.equal((await request("/api/queue/complete", "POST")).status, 200);
    assert.equal(queue.snapshot().status, "completed");
    assert.equal(session.snapshot().status, "ready");
    assert.deepEqual(store.list(directory).map((task) => task.status), ["done", "done", "done"]);
  } finally { await close(); }
});

test("runs only the selected open task and completes without advancing the queue", async () => {
  const { store, session, queue, request, getSpawnCount, close } = setup();
  try {
    const directory = process.cwd();
    const other = store.create(directory, "other", "other prompt");
    const selected = store.create(directory, "selected", "selected prompt");
    const done = store.create(directory, "done", "done prompt", "done");
    const interrupted = store.create(directory, "interrupted", "interrupted prompt", "in-progress");
    await session.start(directory);
    await session.prompt("old conversation");
    const previousSession = session.snapshot();
    const previousTasks = store.list(directory);
    for (const [body, status] of [
      [{ directory, taskId: 123 }, 400],
      [{ directory, taskId: "" }, 404],
      [{ directory, taskId: "missing" }, 404],
      [{ directory, taskId: done.id }, 409],
      [{ directory, taskId: interrupted.id }, 409],
      [{ directory: "/", taskId: other.id }, 404],
    ] as const) {
      assert.equal((await request("/api/queue", "POST", body)).status, status);
      assert.deepEqual(session.snapshot(), previousSession);
      assert.deepEqual(store.list(directory), previousTasks);
      assert.equal(queue.snapshot().status, "idle");
    }
    const response = await request("/api/queue", "POST", { directory, taskId: selected.id });
    assert.equal(response.status, 202);
    await waitFor(queue, (state) => state.current?.id === selected.id && state.phase === "waiting");
    assert.equal(queue.snapshot().total, 1);
    assert.equal(session.snapshot().transcript[0].text, "selected prompt");
    assert.equal(session.snapshot().transcript.some((entry) => entry.text === "old conversation"), false);
    assert.equal(session.snapshot().configOptions.find((option) => option.id === "model")?.currentValue, "auto");
    assert.equal(session.snapshot().configOptions.find((option) => option.id === "mode")?.currentValue, "plan");
    assert.equal(getSpawnCount(), 2);
    assert.equal(store.get(selected.id).status, "in-progress");
    assert.equal(store.get(other.id).status, "open");
    assert.equal((await request("/api/queue", "POST", { directory, taskId: other.id })).status, 409);
    assert.equal((await request("/api/queue", "POST", { directory })).status, 409);
    assert.equal(queue.snapshot().current?.id, selected.id);
    assert.equal((await request(`/api/tasks/${other.id}`, "PATCH", { prompt: "changed" })).status, 409);
    assert.equal((await request("/api/queue/complete", "POST")).status, 200);
    assert.equal(queue.snapshot().status, "completed");
    assert.equal(session.snapshot().status, "ready");
    assert.equal(store.get(selected.id).status, "done");
    assert.equal(store.get(other.id).status, "open");
    assert.equal(store.get(done.id).status, "done");
    assert.equal(store.get(interrupted.id).status, "in-progress");
    assert.equal(getSpawnCount(), 2);
    assert.deepEqual(store.list(directory).map((task) => task.id), previousTasks.map((task) => task.id));

    assert.equal((await request("/api/queue", "POST", { directory, taskId: done.id })).status, 409);
    assert.equal((await request("/api/queue", "POST", { directory: "/", taskId: other.id })).status, 404);
  } finally { await close(); }
});

test("stopping or failing an individual run leaves other tasks untouched", async () => {
  for (const prompt of ["wait", "prompt-error"]) {
    const { store, queue, request, close } = setup();
    try {
      const directory = process.cwd();
      const other = store.create(directory, "other", "other prompt");
      const selected = store.create(directory, "selected", prompt);
      assert.equal((await request("/api/queue", "POST", { directory, taskId: selected.id })).status, 202);
      if (prompt === "wait") {
        await waitFor(queue, (state) => state.phase === "working");
        assert.equal((await request("/api/queue/complete", "POST")).status, 409);
        assert.equal((await request("/api/queue", "DELETE")).status, 200);
        assert.equal(queue.snapshot().status, "idle");
      } else {
        await waitFor(queue, (state) => state.status === "failed");
        assert.match(queue.snapshot().error ?? "", /Prompt failed/);
      }
      assert.equal(store.get(selected.id).status, "in-progress");
      assert.deepEqual(store.get(other.id), other);
      assert.equal(queue.snapshot().completed, 0);
    } finally { await close(); }
  }
});

test("locks mutations, waits for interaction, stops and leaves the current task in progress", async () => {
  const { store, session, queue, request, close } = setup();
  try {
    const directory = process.cwd();
    const task = store.create(directory, "permission", "permission");
    await queue.start(directory);
    await waitFor(queue, (state) => state.phase === "working");
    await new Promise<void>((resolve) => {
      const unsubscribe = session.subscribe((state) => {
        if (state.interactions.length) { queueMicrotask(() => unsubscribe()); resolve(); }
      });
    });
    assert.equal((await request("/api/queue/complete", "POST")).status, 409);
    assert.equal((await request("/api/queue", "POST", { directory })).status, 409);
    assert.equal((await request("/api/tasks", "POST", { directory, name: "x", prompt: "x" })).status, 409);
    assert.equal((await request(`/api/tasks/${task.id}`, "PATCH", { status: "done" })).status, 409);
    assert.equal((await request(`/api/tasks/${task.id}`, "DELETE")).status, 409);
    assert.equal((await request("/api/tasks/order", "PUT", { directory, ids: [task.id] })).status, 409);
    assert.equal((await request("/api/session", "DELETE")).status, 409);
    assert.equal((await request("/api/queue", "DELETE")).status, 200);
    assert.equal(queue.snapshot().status, "idle");
    assert.equal(session.snapshot().status, "idle");
    assert.equal(store.get(task.id).status, "in-progress");
    assert.equal((await request(`/api/tasks/${task.id}`, "PATCH", { status: "open" })).status, 200);
  } finally { await close(); }
});

test("does not replace a session for an empty queue, and supports legacy Plan mode", async () => {
  const { store, session, queue, close } = setup("legacy-mode");
  try {
    const directory = process.cwd();
    await session.start(directory);
    await session.prompt("old");
    await assert.rejects(queue.start(directory), /no open tasks/i);
    assert.equal(session.snapshot().transcript[0].text, "old");
    store.create(directory, "one", "hello");
    await queue.start(directory);
    await waitFor(queue, (state) => state.phase === "waiting");
    assert.equal(session.snapshot().modes?.currentModeId, "plan");
  } finally { await close(); }
});

test("selects the ACP Plan mode identifier in modern and legacy sessions", async () => {
  const plan = "https://agentclientprotocol.com/protocol/session-modes#plan";
  for (const scenario of ["acp-mode", "legacy-acp-mode"]) {
    const { store, session, queue, close } = setup(scenario);
    try {
      store.create(process.cwd(), "one", "hello");
      await queue.start(process.cwd());
      await waitFor(queue, (state) => state.phase === "waiting" || state.status === "failed");
      assert.equal(queue.snapshot().status, "running", queue.snapshot().error ?? undefined);
      const state = session.snapshot();
      assert.equal(scenario === "acp-mode"
        ? state.configOptions.find((option) => option.id === "mode")?.currentValue
        : state.modes?.currentModeId, plan);
      assert.equal(state.transcript[0]?.text, "hello");
    } finally { await close(); }
  }
});

test("stops on missing Plan or Auto and prompt errors without completing tasks", async () => {
  for (const [scenario, prompt, message] of [
    ["no-plan", "hello", /Plan mode/],
    ["no-auto", "hello", /Auto model/],
    [undefined, "prompt-error", /Prompt failed/],
    [undefined, "limit", /max_tokens/],
    [undefined, "crash", /Copilot/],
  ] as const) {
    const { store, queue, close } = setup(scenario);
    try {
      const task = store.create(process.cwd(), "one", prompt);
      await queue.start(process.cwd());
      const state = await waitFor(queue, (value) => value.status === "failed");
      assert.match(state.error ?? "", message);
      assert.equal(store.get(task.id).status, "in-progress");
    } finally { await close(); }
  }
});

test("allows a user to resolve a task interaction before completion", async () => {
  const { store, session, queue, request, close } = setup();
  try {
    const task = store.create(process.cwd(), "one", "permission");
    await queue.start(process.cwd());
    await new Promise<void>((resolve) => {
      const unsubscribe = session.subscribe((state) => {
        if (state.interactions.length) { queueMicrotask(() => unsubscribe()); resolve(); }
      });
    });
    const interaction = session.snapshot().interactions[0];
    assert.equal((await request("/api/interaction", "POST", { id: interaction.id, value: "allow" })).status, 200);
    await waitFor(queue, (state) => state.phase === "waiting");
    assert.equal((await request("/api/queue/complete", "POST")).status, 200);
    assert.equal(store.get(task.id).status, "done");
  } finally { await close(); }
});

test("stopping while replacing a session cannot start another task later", async () => {
  const { store, session, queue, close } = setup();
  try {
    const task = store.create(process.cwd(), "one", "hello");
    await session.start(process.cwd());
    void session.prompt("wait");
    await queue.start(process.cwd());
    await queue.stop();
    assert.equal(queue.snapshot().status, "idle");
    assert.equal(session.snapshot().status, "idle");
    assert.equal(store.get(task.id).status, "in-progress");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(session.snapshot().status, "idle");
  } finally { await close(); }
});

test("queue reconnect events report state and a new coordinator does not resume interrupted work", async () => {
  const { store, session, queue, request, close } = setup();
  try {
    const task = store.create(process.cwd(), "one", "wait");
    await queue.start(process.cwd());
    await waitFor(queue, (state) => state.phase === "working");
    const response = await request("/api/events");
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("event: queue")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      text += new TextDecoder().decode(chunk.value);
    }
    assert.match(text, /"status":"running"/);
    assert.match(text, new RegExp(task.id));
    await reader.cancel();
    await queue.stop();
    const restarted = new TaskQueue(session, store);
    assert.equal(restarted.snapshot().status, "idle");
    assert.equal(store.get(task.id).status, "in-progress");
    await assert.rejects(restarted.start(process.cwd()), /no open tasks/i);
  } finally { await close(); }
});

test("queue start reports an unmigrated database", async () => {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite);
  const store = new TaskStore(() => ({ sqlite, db }));
  const app = createApp(new SessionManager(), 3000, store);
  try {
    const response = await app.request("/api/queue", { method: "POST", headers, body: JSON.stringify({ directory: process.cwd() }) });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /migrat/i);
  } finally { store.close(); }
});

test("follow-up prompt failure stops the queue and queue state is available on reconnect", async () => {
  const { store, queue, request, close } = setup();
  try {
    const task = store.create(process.cwd(), "one", "hello");
    await queue.start(process.cwd());
    await waitFor(queue, (state) => state.phase === "waiting");
    const response = await request("/api/queue");
    assert.equal((await response.json()).current.id, task.id);
    assert.equal((await request("/api/prompt", "POST", { text: "prompt-error" })).status, 202);
    await waitFor(queue, (state) => state.status === "failed");
    assert.equal(store.get(task.id).status, "in-progress");
  } finally { await close(); }
});
