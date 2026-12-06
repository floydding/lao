import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { createApp } from "../src/app.js";
import { SessionManager } from "../src/session.js";
import { TaskStore } from "../src/tasks.js";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const headers = { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" };

function open(path: string) {
  const sqlite = new Database(path);
  return { sqlite, db: drizzle(sqlite) };
}

function client(store: TaskStore) {
  const app = createApp(new SessionManager(), 3000, store);
  return (path: string, method = "GET", data?: unknown, requestHeaders = headers) =>
    app.request(path, { method, headers: requestHeaders, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
}

test("tasks persist by canonical directory and support atomic CRUD and ordering", async () => {
  const root = await mkdtemp(join(tmpdir(), "lao-tasks-"));
  const directory = join(root, "project");
  const other = join(root, "other");
  const alias = join(root, "alias");
  const database = join(root, "tasks.sqlite");
  await mkdir(directory);
  await mkdir(other);
  await symlink(directory, alias);
  const initial = open(database);
  migrate(initial.db, { migrationsFolder });
  initial.sqlite.close();
  const store = new TaskStore(() => open(database));
  let reopened: TaskStore | undefined;
  const request = client(store);
  const listPath = (path: string) => `/api/tasks?directory=${encodeURIComponent(path)}`;
  const create = async (dir: string, name: string) => {
    const response = await request("/api/tasks", "POST", { directory: dir, name, prompt: `Prompt ${name}` });
    assert.equal(response.status, 201);
    return response.json();
  };
  try {
    const first = await create(alias, "first");
    const second = await create(directory, "second");
    const third = await create(directory, "third");
    const foreign = await create(other, "other");
    assert.equal(first.directory, await realpath(directory));
    assert.equal(first.status, "open");
    assert.deepEqual([first.order, second.order, third.order, foreign.order], [0, 1, 2, 0]);
    assert.deepEqual((await (await request(listPath(alias))).json()).map((task: typeof first) => task.id), [first.id, second.id, third.id]);

    const updated = await request(`/api/tasks/${second.id}`, "PATCH", { name: "updated", prompt: "new prompt" });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).name, "updated");
    assert.equal((await (await request(`/api/tasks/${second.id}`)).json()).prompt, "new prompt");
    for (const status of ["in-progress", "done", "open"]) {
      const response = await request(`/api/tasks/${second.id}`, "PATCH", { status });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, status);
    }
    assert.equal((await request(`/api/tasks/${second.id}`, "PATCH", { status: "done" })).status, 200);

    for (const ids of [[first.id, second.id], [first.id, first.id, third.id], [first.id, second.id, foreign.id], [first.id, second.id, "00000000-0000-4000-8000-000000000000"]]) {
      assert.equal((await request("/api/tasks/order", "PUT", { directory, ids })).status, 400);
    }
    assert.deepEqual((await (await request(listPath(directory))).json()).map((task: typeof first) => task.id), [first.id, second.id, third.id]);
    const reordered = await request("/api/tasks/order", "PUT", { directory, ids: [third.id, first.id, second.id] });
    assert.equal(reordered.status, 200);
    assert.deepEqual((await reordered.json()).map((task: typeof first) => [task.id, task.order]), [[third.id, 0], [first.id, 1], [second.id, 2]]);
    assert.equal((await request(`/api/tasks/${first.id}`, "DELETE")).status, 204);
    assert.deepEqual((await (await request(listPath(directory))).json()).map((task: typeof first) => [task.id, task.order]), [[third.id, 0], [second.id, 1]]);
    assert.equal((await create(directory, "fourth")).order, 2);
    assert.equal((await request(`/api/tasks/${first.id}`)).status, 404);
    assert.equal((await request(`/api/tasks/${first.id}`, "DELETE")).status, 404);
    assert.equal((await request(`/api/tasks/${first.id}`, "PATCH", { name: "missing" })).status, 404);
    assert.equal((await (await request(listPath(other))).json()).length, 1);
    store.close();
    reopened = new TaskStore(() => open(database));
    const afterRestart = client(reopened);
    const persisted = await (await afterRestart(listPath(directory))).json();
    assert.deepEqual(persisted.map((task: typeof first) => task.name), ["third", "updated", "fourth"]);
    assert.equal(persisted[1].status, "done");
  } finally {
    store.close();
    reopened?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("validates inputs and preserves existing request protections", async () => {
  const root = await mkdtemp(join(tmpdir(), "lao-tasks-validation-"));
  const notDirectory = join(root, "file");
  await writeFile(notDirectory, "file");
  const connection = open(":memory:");
  migrate(connection.db, { migrationsFolder });
  const store = new TaskStore(() => connection);
  const request = client(store);
  try {
    for (const directory of ["relative", join(root, "missing"), notDirectory]) {
      assert.equal((await request(`/api/tasks?directory=${encodeURIComponent(directory)}`)).status, 400);
    }
    for (const data of [{ directory: root, name: " ", prompt: "p" }, { directory: root, name: "n", prompt: "" }, []]) {
      assert.equal((await request("/api/tasks", "POST", data)).status, 400);
    }
    const created = await (await request("/api/tasks", "POST", { directory: root, name: "n", prompt: "p" })).json();
    const withStatus = await request("/api/tasks", "POST", { directory: root, name: "n", prompt: "p", status: "in-progress" });
    assert.equal(withStatus.status, 201);
    const second = await withStatus.json();
    assert.equal(second.status, "in-progress");
    for (const invalid of ["in_progress", "closed", "", null, 1]) {
      assert.equal((await request("/api/tasks", "POST", { directory: root, name: "n", prompt: "p", status: invalid })).status, 400);
      assert.equal((await request(`/api/tasks/${created.id}`, "PATCH", { name: "changed", status: invalid })).status, 400);
    }
    assert.equal((await (await request(`/api/tasks/${created.id}`)).json()).name, "n");
    assert.equal((await request(`/api/tasks/${created.id}`, "PATCH", {})).status, 400);
    assert.equal((await request(`/api/tasks/${created.id}`, "PATCH", { directory: root })).status, 400);
    assert.equal((await request("/api/tasks/not-an-id")).status, 400);
    assert.equal((await request("/api/tasks/order", "PUT", { directory: root, ids: ["invalid"] })).status, 400);
    assert.equal((await request("/api/tasks/order", "PUT", { directory: root, ids: "invalid" })).status, 400);
    assert.equal((await request("/api/tasks/order", "PUT", { directory: root, ids: [created.id, second.id] })).status, 200);
    assert.equal((await request(`/api/tasks/${created.id}`, "PATCH", { name: "" })).status, 400);
    const app = createApp(new SessionManager(), 3000, store);
    assert.equal((await app.request("/api/tasks", { method: "POST", headers, body: "{" })).status, 400);
    assert.equal((await request("/api/tasks", "POST", {}, { host: headers.host, "content-type": headers["content-type"], origin: "http://evil.example" })).status, 403);
    assert.equal((await request("/api/tasks", "POST", {}, { host: headers.host, "content-type": headers["content-type"], origin: "" })).status, 403);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("initial migration creates tasks with an open status by default", () => {
  const connection = open(":memory:");
  try {
    migrate(connection.db, { migrationsFolder });
    connection.sqlite.prepare('INSERT INTO tasks (id, directory, name, prompt, "order") VALUES (?, ?, ?, ?, ?)')
      .run("00000000-0000-4000-8000-000000000000", "/project", "task", "prompt", 0);
    assert.deepEqual(connection.sqlite.prepare("SELECT status FROM tasks").get(), { status: "open" });
  } finally {
    connection.sqlite.close();
  }
});

test("reports missing or unmigrated databases without breaking other routes", async () => {
  const originalUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  const unavailable = new TaskStore();
  try {
    const request = client(unavailable);
    assert.equal((await request("/api/state")).status, 200);
    assert.equal((await request(`/api/tasks?directory=${encodeURIComponent(process.cwd())}`)).status, 503);
  } finally {
    unavailable.close();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  }
  const unmigrated = new TaskStore(() => open(":memory:"));
  try {
    const response = await client(unmigrated)(`/api/tasks?directory=${encodeURIComponent(process.cwd())}`);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /migrat/i);
  } finally {
    unmigrated.close();
  }
});
