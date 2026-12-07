import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { GitHubIssues, githubRoutes } from "../src/github.js";
import { TaskError, TaskStore } from "../src/tasks.js";
import { Hono } from "hono";

const headers = { origin: "http://127.0.0.1:3000", "content-type": "application/json" };
const issue = (number: number, body: string | null = "Description") => ({
  number, title: `Issue ${number}`, body, html_url: `https://github.example/org/repo/issues/${number}`, state: "open",
});

function setup(execute: ConstructorParameters<typeof GitHubIssues>[0], isLocked = () => false) {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  const store = new TaskStore(() => ({ sqlite, db }));
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof TaskError ? error.status : 500));
  app.route("/api/github", githubRoutes(store, isLocked, new GitHubIssues(execute)));
  const request = (path: string, method = "GET", data?: unknown) => app.request(path, {
    method, headers, ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { store, request };
}

test("detects Git repositories and subdirectories without requiring GitHub or a database", async () => {
  const root = await mkdtemp(join(tmpdir(), "lao-git-"));
  try {
    const project = join(root, "project");
    const nested = join(project, "nested");
    await mkdir(nested, { recursive: true });
    execFileSync("git", ["init", "-q", project]);
    const github = new GitHubIssues();
    assert.equal(await github.isRepository(root), false);
    assert.equal(await github.isRepository(project), true);
    assert.equal(await github.isRepository(nested), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lists paginated issues and atomically imports selected issues including duplicates and empty bodies", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const { store, request } = setup(async (command, args) => {
    calls.push({ command, args });
    if (command === "git") return ".git";
    if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "org/repo", url: "https://github.example/org/repo" });
    return JSON.stringify([[issue(1, "  **body**\n"), { ...issue(99), pull_request: {} }], [issue(2, null)]]);
  });
  const directory = process.cwd();
  const repository = { name: "org/repo", host: "github.example" };
  try {
    const list = await request(`/api/github/issues?directory=${encodeURIComponent(directory)}`);
    assert.equal(list.status, 200);
    const data = await list.json();
    assert.deepEqual(data.issues.map((item: { number: number }) => item.number), [1, 2]);
    assert.deepEqual(data.repository, repository);
    assert.ok(calls.some(({ args }) => args.includes("--paginate") && args.includes("--slurp") && args.includes("github.example")));
    const selection = { directory, repository, numbers: [2, 1] };
    const first = await request("/api/github/import", "POST", selection);
    assert.equal(first.status, 201);
    const tasks = await first.json();
    assert.deepEqual(tasks.map((task: { name: string; prompt: string; order: number; status: string }) =>
      [task.name, task.prompt, task.order, task.status]), [
      ["Issue 2", "Issue 2", 0, "open"], ["Issue 1", "  **body**\n", 1, "open"],
    ]);
    assert.equal((await request("/api/github/import", "POST", selection)).status, 201);
    assert.deepEqual(store.list(directory).map((task) => task.order), [0, 1, 2, 3]);
    assert.equal((await request("/api/github/import", "POST", { ...selection, numbers: [1, 3] })).status, 409);
    assert.equal((await request("/api/github/import", "POST", { ...selection, numbers: [1, 1] })).status, 400);
    assert.equal((await request("/api/github/import", "POST", { ...selection, repository: { ...repository, name: "org/other" } })).status, 409);
    assert.equal(store.list(directory).length, 4);
  } finally {
    store.close();
  }
});

test("rejects a queue lock acquired during GitHub lookup and reports GitHub errors", async () => {
  let locked = false;
  const { store, request } = setup(async (command, args) => {
    if (command === "git") return ".git";
    if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "org/repo", url: "https://github.example/org/repo" });
    locked = true;
    return JSON.stringify([[issue(1)]]);
  }, () => locked);
  try {
    const response = await request("/api/github/import", "POST", {
      directory: process.cwd(), repository: { name: "org/repo", host: "github.example" }, numbers: [1],
    });
    assert.equal(response.status, 409);
    assert.deepEqual(store.list(process.cwd()), []);
  } finally {
    store.close();
  }
  const failing = setup(async (command) => {
    if (command === "git") return ".git";
    throw new TaskError("Sign in with gh auth login", 503);
  });
  try {
    const response = await failing.request(`/api/github/issues?directory=${encodeURIComponent(process.cwd())}`);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /gh auth login/);
  } finally {
    failing.store.close();
  }
});
