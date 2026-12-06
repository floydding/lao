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

For a built app, run `pnpm build` and `pnpm --filter @lao/backend start`, then open http://127.0.0.1:3000. Run `pnpm typecheck` to check both packages and `pnpm -r test` to run their tests. To run one package's scripts, use `pnpm --filter @lao/frontend <script>` or `pnpm --filter @lao/backend <script>`.

The interface streams messages and tool activity, shows agent-provided permission requests and clarification forms, and offers model and mode choices when the CLI supports them. Always review tool requests and mode descriptions: some Copilot modes or existing CLI settings can reduce or disable approvals. Lao does not itself auto-approve requests. Agent activity can consume Copilot usage.

One session can be active at a time. Reloading or disconnecting the browser leaves the session running and restores its in-memory state on reconnect. Stop the session in the UI when finished; stopping the backend ends it and its conversation cannot be restored in Lao. Copilot may manage its own session data separately.

The directory browser and agent run with the backend user's filesystem and process permissions; choosing a directory does not sandbox the agent. This version has no remote access or multi-user authentication. Do not expose the service or its development server to the network.

## Backend configuration

Copy `packages/backend/.env.example` to `packages/backend/.env` and set `DATABASE_URL` to the SQLite database file path. Relative paths are resolved from the backend package directory when using its pnpm scripts. `PORT` defaults to 3000. The backend can start without a database; `DATABASE_URL` is required when opening the database or running Drizzle Kit.

Define tables in `packages/backend/src/db/schema.ts`, then run `pnpm --filter @lao/backend db:generate` to generate migrations and `pnpm --filter @lao/backend db:migrate` to apply them. SQLite creates the database file when it is first opened.

## Troubleshooting

- If a session cannot start, confirm `copilot --version` works and run `copilot login` in a terminal. ACP errors appear in the UI; diagnostic stderr is written to the backend terminal.
- If the connection drops, the UI reconnects automatically while the backend remains running. If the backend exits, start a new session.
