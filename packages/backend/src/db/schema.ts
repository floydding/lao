import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  directory: text("directory").notNull(),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  order: integer("order").notNull(),
  status: text("status", { enum: ["open", "in-progress", "done"] }).notNull().default("open"),
}, (table) => [
  uniqueIndex("tasks_directory_order_unique").on(table.directory, table.order),
]);
