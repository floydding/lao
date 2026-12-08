import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { SessionManager } from "./session.js";
import { taskRoutes } from "./task-routes.js";
import { TaskError, TaskStore } from "./tasks.js";
import { TaskQueue } from "./queue.js";
import { githubRoutes } from "./github.js";

const frontend = fileURLToPath(new URL("../../frontend/dist/", import.meta.url));

export function createApp(manager: SessionManager, port: number, taskStore = new TaskStore(), queue = new TaskQueue(manager, taskStore), hostname?: string, serveHostname?: string): Hono {
  const app = new Hono();
  const allowedOrigins = new Map([
    [`127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
    ["127.0.0.1:6173", "http://127.0.0.1:6173"],
  ]);
  if (hostname) {
    allowedOrigins.set(`${hostname}:${port}`, `http://${hostname}:${port}`);
    if (port === 80) allowedOrigins.set(hostname, `http://${hostname}`);
  }
  if (serveHostname) {
    allowedOrigins.set(serveHostname, `https://${serveHostname}`);
    allowedOrigins.set(`${serveHostname}:443`, `https://${serveHostname}`);
  }

  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const origin = c.req.header("origin");
    if (!host || !allowedOrigins.has(host) || (origin && origin !== allowedOrigins.get(host))) {
      return c.json({ error: "Untrusted host or origin" }, 403);
    }
    if (c.req.path.startsWith("/api/") && c.req.method !== "GET") {
      if (!origin || !c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
        return c.json({ error: "Same-origin JSON request required" }, 403);
      }
    }
    await next();
  });

  app.onError((error, c) => {
    console.error("Request failed:", error);
    if (error instanceof TaskError) return c.json({ error: error.message }, error.status);
    const cause = error.cause instanceof Error ? error.cause : error;
    if ((c.req.path.startsWith("/api/tasks") || c.req.path.startsWith("/api/queue") || c.req.path === "/api/github/import") &&
        cause.message.includes("no such table: tasks")) {
      return c.json({ error: "Task database is not migrated; run db:migrate" }, 503);
    }
    if (c.req.path.startsWith("/api/tasks") || c.req.path === "/api/github/import") {
      return c.json({ error: "Task database request failed" }, 500);
    }
    return c.json({ error: error.message }, 400);
  });

  app.get("/api/directories", async (c) => {
    const path = c.req.query("path") ?? homedir();
    if (!isAbsolute(path)) throw new Error("Directory must be an absolute path");
    const directory = await realpath(path);
    if (!(await stat(directory)).isDirectory()) throw new Error("Path is not a directory");
    const entries = await readdir(directory, { withFileTypes: true });
    const directories = entries.filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, path: join(directory, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return c.json({ path: directory, parent: dirname(directory), directories });
  });

  app.get("/api/events", (c) => streamSSE(c, async (stream) => {
    let unsubscribe = () => {};
    let unsubscribeQueue = () => {};
    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    let writes = Promise.resolve();
    stream.onAbort(() => { unsubscribe(); unsubscribeQueue(); resolveClosed(); });
    unsubscribe = manager.subscribe((state) => {
      writes = writes.then(() => stream.writeSSE({ event: "state", data: JSON.stringify(state), id: String(state.revision) }))
        .catch(() => { unsubscribe(); unsubscribeQueue(); resolveClosed(); });
    });
    unsubscribeQueue = queue.subscribe((state) => {
      writes = writes.then(() => stream.writeSSE({ event: "queue", data: JSON.stringify(state) }))
        .catch(() => { unsubscribe(); unsubscribeQueue(); resolveClosed(); });
    });
    await closed;
    unsubscribe();
    unsubscribeQueue();
  }));

  app.get("/api/state", (c) => c.json(manager.snapshot()));
  app.get("/api/queue", (c) => c.json(queue.snapshot()));
  app.post("/api/queue", async (c) => {
    const body: unknown = await c.req.json();
    if (!isRecord(body)) throw new TaskError("A directory is required", 400);
    const taskId = body.taskId;
    if (taskId !== undefined && typeof taskId !== "string") throw new TaskError("Task ID must be a string", 400);
    await queue.start(body.directory, taskId);
    return c.json(queue.snapshot(), 202);
  });
  app.post("/api/queue/complete", (c) => {
    queue.complete();
    return c.json(queue.snapshot());
  });
  app.delete("/api/queue", async (c) => {
    await queue.stop();
    return c.json(queue.snapshot());
  });
  app.route("/api/tasks", taskRoutes(taskStore, (directory) => queue.isLocked(directory)));
  app.route("/api/github", githubRoutes(taskStore, (directory) => queue.isLocked(directory)));
  app.post("/api/session", async (c) => {
    const body: unknown = await c.req.json();
    if (!isRecord(body) || typeof body.cwd !== "string") throw new Error("A directory is required");
    if (queue.isActive()) throw new TaskError("A task queue is running", 409);
    await manager.start(body.cwd);
    return c.json(manager.snapshot(), 201);
  });
  app.delete("/api/session", async (c) => {
    if (queue.isActive()) throw new TaskError("Stop the task queue instead", 409);
    await manager.stop();
    return c.json({ ok: true });
  });
  app.post("/api/prompt", async (c) => {
    const body: unknown = await c.req.json();
    if (!isRecord(body) || typeof body.text !== "string" || !body.text.trim()) throw new Error("Prompt cannot be empty");
    const state = manager.snapshot();
    if (state.status !== "ready" || state.promptPending || state.planActionPending) throw new Error("Session is not ready for a prompt");
    if (queue.isActive() && queue.snapshot().phase !== "waiting") throw new TaskError("Task session is not ready for another prompt", 409);
    const prompt = manager.prompt(body.text);
    if (queue.isActive()) queue.observePrompt(prompt);
    else void prompt.catch((error: unknown) => console.error("Prompt failed:", error));
    return c.json({ ok: true }, 202);
  });
  app.post("/api/cancel", async (c) => {
    if (queue.isActive()) throw new TaskError("Stop the task queue instead", 409);
    await manager.cancel();
    return c.json({ ok: true });
  });
  app.post("/api/config", async (c) => {
    if (queue.isActive() && queue.snapshot().phase === "starting") throw new TaskError("Task session is starting", 409);
    const body: unknown = await c.req.json();
    if (!isRecord(body) || typeof body.id !== "string" || typeof body.value !== "string") throw new Error("Invalid configuration");
    if (queue.isActive()) await queue.configure(body.id, body.value);
    else await manager.setConfig(body.id, body.value);
    return c.json({ ok: true });
  });
  app.post("/api/plan", async (c) => {
    const body: unknown = await c.req.json();
    if (!isRecord(body) || typeof body.id !== "string" ||
        (body.action !== "dismiss" && body.action !== "interactive" && body.action !== "autopilot")) {
      throw new Error("Invalid plan action");
    }
    if (queue.isActive() && queue.snapshot().phase !== "waiting") throw new TaskError("Task session is not ready for a plan action", 409);
    if (body.action === "dismiss") manager.dismissPlan(body.id);
    else if (queue.isActive()) await queue.executePlan(body.id, body.action);
    else {
      const { prompt } = await manager.executePlan(body.id, body.action);
      void prompt.catch((error: unknown) => console.error("Plan execution failed:", error));
    }
    return c.json({ ok: true });
  });
  app.post("/api/interaction", async (c) => {
    const body: unknown = await c.req.json();
    if (!isRecord(body) || typeof body.id !== "string") throw new Error("Invalid interaction");
    manager.respond(body.id, body.value);
    return c.json({ ok: true });
  });

  app.use("/*", serveStatic({ root: frontend }));
  app.get("/", serveStatic({ path: join(frontend, "index.html") }));
  return app;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
