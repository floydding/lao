import { Hono } from "hono";
import { canonicalDirectory, TaskError, TaskStore, type TaskStatus } from "./tasks.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TaskError(`${field} must be a nonblank string`, 400);
  return value;
}

function status(value: unknown): TaskStatus {
  if (value !== "open" && value !== "in-progress" && value !== "done") {
    throw new TaskError("Status must be open, in-progress, or done", 400);
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new TaskError("Invalid task ID", 400);
  }
  return value;
}

async function body(request: Request): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new TaskError("Invalid JSON", 400);
    throw error;
  }
  if (!isRecord(value)) throw new TaskError("Request body must be an object", 400);
  return value;
}

export function taskRoutes(store: TaskStore, isLocked: (directory: string) => boolean = () => false): Hono {
  const app = new Hono();
  function requireUnlocked(directory: string): void {
    if (isLocked(directory)) throw new TaskError("Tasks are locked while the queue is running", 409);
  }

  app.get("/", async (c) => c.json(store.list(await canonicalDirectory(c.req.query("directory")))));
  app.post("/", async (c) => {
    const data = await body(c.req.raw);
    const directory = await canonicalDirectory(data.directory);
    requireUnlocked(directory);
    return c.json(store.create(directory, text(data.name, "name"), text(data.prompt, "prompt"),
      "status" in data ? status(data.status) : undefined), 201);
  });
  app.put("/order", async (c) => {
    const data = await body(c.req.raw);
    const directory = await canonicalDirectory(data.directory);
    requireUnlocked(directory);
    if (!Array.isArray(data.ids)) throw new TaskError("ids must be an array", 400);
    return c.json(store.reorder(directory, data.ids.map(id)));
  });
  app.get("/:id", (c) => c.json(store.get(id(c.req.param("id")))));
  app.patch("/:id", async (c) => {
    const taskId = id(c.req.param("id"));
    const data = await body(c.req.raw);
    requireUnlocked(store.get(taskId).directory);
    if (Object.keys(data).some((key) => key !== "name" && key !== "prompt" && key !== "status") ||
        (!("name" in data) && !("prompt" in data) && !("status" in data))) {
      throw new TaskError("Provide name, prompt, and/or status only", 400);
    }
    const values: { name?: string; prompt?: string; status?: TaskStatus } = {};
    if ("name" in data) values.name = text(data.name, "name");
    if ("prompt" in data) values.prompt = text(data.prompt, "prompt");
    if ("status" in data) values.status = status(data.status);
    return c.json(store.update(taskId, values));
  });
  app.delete("/:id", (c) => {
    const taskId = id(c.req.param("id"));
    requireUnlocked(store.get(taskId).directory);
    store.delete(taskId);
    return c.body(null, 204);
  });

  return app;
}
