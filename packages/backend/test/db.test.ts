import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { sql } from "drizzle-orm";
import { createDb } from "../src/db/index.js";

const originalUrl = process.env.DATABASE_URL;

afterEach(() => {
  if (originalUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalUrl;
  }
});

test("requires a database URL", () => {
  delete process.env.DATABASE_URL;
  assert.throws(() => createDb(), /DATABASE_URL is required/);
});

test("reads and writes through Drizzle and SQLite", () => {
  process.env.DATABASE_URL = ":memory:";
  const { db, sqlite } = createDb();
  try {
    db.run(sql`CREATE TABLE items (name TEXT NOT NULL)`);
    db.run(sql`INSERT INTO items (name) VALUES ('example')`);
    assert.deepEqual(db.all(sql`SELECT name FROM items`), [{ name: "example" }]);
  } finally {
    sqlite.close();
  }
});
