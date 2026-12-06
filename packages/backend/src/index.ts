import "dotenv/config";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { SessionManager } from "./session.js";
import { TaskStore } from "./tasks.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}

const manager = new SessionManager();
const tasks = new TaskStore();
const app = createApp(manager, port, tasks);
const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  console.log(`Lao listening on http://127.0.0.1:${info.port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void manager.stop().finally(() => {
      server.close();
      if ("closeAllConnections" in server) server.closeAllConnections();
      tasks.close();
    });
  });
}
