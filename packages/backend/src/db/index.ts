import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

export function createDb() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required to open the SQLite database");
  }

  const sqlite = new Database(url);
  return { db: drizzle(sqlite), sqlite };
}
