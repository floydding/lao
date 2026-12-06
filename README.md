# Lao

Lao is a local agent orchestrator. Its first interface runs one GitHub Copilot CLI session using the Agent Client Protocol (ACP).

## Requirements

- Node.js 22.13 or newer
- pnpm 11.4 (see `packageManager` in `package.json`)
- Python and a C++ build toolchain for the native SQLite driver
- [GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli), installed as `copilot` on `PATH` and signed in with `copilot login`

## Getting started

```sh
pnpm install
pnpm dev
```

Open http://127.0.0.1:5173, select a directory on the host, and start a session. The dev frontend proxies API requests to the backend at http://127.0.0.1:3000. Both services listen on loopback only.

Choose **Use this workspace** to manage tasks before starting a session. In Tasks, create, edit, delete, reorder, and manually update task statuses. Copy a task prompt into the session composer to review or edit it; copying does not send it. Task execution and queue sessions are not implemented.

For a built app, run `pnpm build` and `pnpm --filter @lao/backend start`, then open http://127.0.0.1:3000. Run `pnpm typecheck` to check both packages and `pnpm -r test` to run their tests. To run one package's scripts, use `pnpm --filter @lao/frontend <script>` or `pnpm --filter @lao/backend <script>`.

Sessions start with the Copilot Auto model; you can choose another available model afterward. If Auto is unavailable or cannot be selected, session startup fails with an error. The interface streams Markdown-formatted messages and expandable tool activity, shows agent-provided permission requests and clarification forms, and offers model and mode choices when the CLI supports them. Always review tool requests and mode descriptions: some Copilot modes or existing CLI settings can reduce or disable approvals. Lao does not itself auto-approve requests. Agent activity can consume Copilot usage.

One session can be active at a time. Reloading or disconnecting the browser leaves the session running and restores its in-memory state on reconnect. Stop the session in the UI when finished; stopping the backend ends it and its conversation cannot be restored in Lao. Copilot may manage its own session data separately.

The directory browser and agent run with the backend user's filesystem and process permissions; choosing a directory does not sandbox the agent. This version has no remote access or multi-user authentication. Do not expose the service or its development server to the network.

## Backend configuration

Copy `packages/backend/.env.example` to `packages/backend/.env` and set `DATABASE_URL` to the SQLite database file path. Relative paths are resolved from the backend package directory when using its pnpm scripts. `PORT` defaults to 3000. The backend can start without a database; `DATABASE_URL` is required when opening the database or running Drizzle Kit.

Define tables in `packages/backend/src/db/schema.ts`, then run `pnpm --filter @lao/backend db:generate` to generate migrations and `pnpm --filter @lao/backend db:migrate` to apply them. SQLite creates the database file when it is first opened.

## Tasks API

Set `DATABASE_URL` and run `pnpm --filter @lao/backend db:migrate` before using tasks. The server still starts without a configured database; task requests return 503 when the database cannot be opened or the task migration has not been applied.

Tasks belong to an existing absolute directory, resolved to its real path. Each response contains `id`, `directory`, `name`, `prompt`, zero-based `order`, and `status` (`open`, `in-progress`, or `done`). Name and prompt must be nonblank strings. Status defaults to `open`. Create appends to the directory's list, while deletion compacts its order.

| Method and path | Request | Result |
| --- | --- | --- |
| `GET /api/tasks?directory=<path>` | URL-encoded directory | Tasks in order |
| `POST /api/tasks` | `{"directory":"/absolute/path","name":"Name","prompt":"Instructions","status":"open"}` (status optional) | New task (201) |
| `GET /api/tasks/:id` | | Task |
| `PATCH /api/tasks/:id` | `{"name":"Name","prompt":"Instructions","status":"done"}` (one or more fields) | Updated task |
| `DELETE /api/tasks/:id` | | No content (204) |
| `PUT /api/tasks/order` | `{"directory":"/absolute/path","ids":["task-id-1","task-id-2"]}` | Reordered tasks |

Reordering requires every task ID in that directory exactly once; invalid lists leave the order unchanged. Missing tasks return 404 and invalid inputs return 400. JSON mutations require a same-origin `Origin` header and `Content-Type: application/json`. If a directory is removed, its tasks can still be accessed by ID, but directory-based requests require it to exist.

## Troubleshooting

- If a session cannot start, confirm `copilot --version` works and run `copilot login` in a terminal. ACP errors appear in the UI; diagnostic stderr is written to the backend terminal.
- If the connection drops, the UI reconnects automatically while the backend remains running. If the backend exits, start a new session.
