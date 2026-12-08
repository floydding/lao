import "dotenv/config";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { SessionManager } from "./session.js";
import { TaskStore } from "./tasks.js";
import { TaskQueue } from "./queue.js";
import { networkConfig } from "./network.js";

const port = Number(process.env.PORT ?? 6001);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}

const manager = new SessionManager();
const tasks = new TaskStore();
const queue = new TaskQueue(manager, tasks);
const network = networkConfig(process.env);
const app = createApp(manager, port, tasks, queue, network.hostname, network.serveHostname);
const server = serve({ fetch: app.fetch, port, hostname: network.address }, (info) => {
  console.log(`Lao listening on http://${network.hostname ?? network.address}:${info.port}`);
  if (network.serveHostname) console.log(`Tailscale Serve HTTPS endpoint: https://${network.serveHostname} (configure Serve separately)`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void (queue.isActive() ? queue.stop() : manager.stop()).finally(() => {
      server.close();
      if ("closeAllConnections" in server) server.closeAllConnections();
      tasks.close();
    });
  });
}
