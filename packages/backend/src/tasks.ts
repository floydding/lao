import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { createDb } from "./db/index.js";
import { tasks } from "./db/schema.js";

type Connection = ReturnType<typeof createDb>;
export type TaskStatus = typeof tasks.$inferSelect.status;

export class TaskError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

export async function canonicalDirectory(value: unknown): Promise<string> {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new TaskError("Directory must be an absolute path", 400);
  }
  try {
    const directory = await realpath(value);
    if (!(await stat(directory)).isDirectory()) {
      throw new TaskError("Path is not a directory", 400);
    }
    return directory;
  } catch (error) {
    if (error instanceof TaskError) throw error;
    if (error instanceof Error && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES")) {
      throw new TaskError("Directory cannot be accessed", 400);
    }
    throw error;
  }
}

export class TaskStore {
  private connection: Connection | undefined;

  constructor(private readonly open: () => Connection = createDb) {}

  private database(): Connection["db"] {
    if (!this.connection) {
      try {
        this.connection = this.open();
      } catch (error) {
        console.error("Could not open task database:", error);
        throw new TaskError("Task database is unavailable; check DATABASE_URL", 503);
      }
    }
    return this.connection.db;
  }

  close(): void {
    this.connection?.sqlite.close();
    this.connection = undefined;
  }

  list(directory: string) {
    return this.database().select().from(tasks).where(eq(tasks.directory, directory)).orderBy(asc(tasks.order)).all();
  }

  get(id: string) {
    const task = this.database().select().from(tasks).where(eq(tasks.id, id)).get();
    if (!task) throw new TaskError("Task not found", 404);
    return task;
  }

  create(directory: string, name: string, prompt: string, status: TaskStatus = "open") {
    return this.database().transaction((tx) => {
      const current = tx.select().from(tasks).where(eq(tasks.directory, directory)).all();
      const task = { id: randomUUID(), directory, name, prompt, order: current.length, status };
      tx.insert(tasks).values(task).run();
      return task;
    });
  }

  createMany(directory: string, entries: Array<{ name: string; prompt: string }>) {
    return this.database().transaction((tx) => {
      const current = tx.select().from(tasks).where(eq(tasks.directory, directory)).all();
      const created = entries.map((entry, index) => ({
        id: randomUUID(), directory, ...entry, order: current.length + index, status: "open" as const,
      }));
      for (const task of created) tx.insert(tasks).values(task).run();
      return created;
    });
  }

  update(id: string, values: { name?: string; prompt?: string; status?: TaskStatus }) {
    return this.database().transaction((tx) => {
      const result = tx.update(tasks).set(values).where(eq(tasks.id, id)).returning().get();
      if (!result) throw new TaskError("Task not found", 404);
      return result;
    });
  }

  delete(id: string): void {
    this.database().transaction((tx) => {
      const removed = tx.delete(tasks).where(eq(tasks.id, id)).returning().get();
      if (!removed) throw new TaskError("Task not found", 404);
      const remaining = tx.select().from(tasks).where(eq(tasks.directory, removed.directory)).orderBy(asc(tasks.order)).all();
      tx.update(tasks).set({ order: sql`-${tasks.order} - 1` }).where(eq(tasks.directory, removed.directory)).run();
      remaining.forEach((task, order) => {
        tx.update(tasks).set({ order }).where(eq(tasks.id, task.id)).run();
      });
    });
  }

  reorder(directory: string, ids: string[]) {
    return this.database().transaction((tx) => {
      const current = tx.select().from(tasks).where(eq(tasks.directory, directory)).all();
      const currentIds = new Set(current.map((task) => task.id));
      if (ids.length !== current.length || new Set(ids).size !== ids.length ||
          ids.some((id) => !currentIds.has(id))) {
        throw new TaskError("Order must contain every task ID in the directory exactly once", 400);
      }
      tx.update(tasks).set({ order: sql`-${tasks.order} - 1` }).where(eq(tasks.directory, directory)).run();
      ids.forEach((id, order) => {
        tx.update(tasks).set({ order }).where(eq(tasks.id, id)).run();
      });
      return tx.select().from(tasks).where(eq(tasks.directory, directory)).orderBy(asc(tasks.order)).all();
    });
  }
}
