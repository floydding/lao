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

Open http://127.0.0.1:6173, select a directory on the host in the workspace browser modal, and start a session. By default, both services listen on loopback only, and the dev frontend proxies API requests to the backend at http://127.0.0.1:6001. The proxy uses the backend's configured `PORT` and Tailscale address when set.

Choose **Use this workspace** to manage tasks before starting a session. In Tasks, create and edit tasks in a modal, delete or reorder them, and manually update task statuses. Done tasks are hidden from the list but remain stored and accessible through the API. Copy a task prompt into the session composer to review or edit it; copying does not send it.

For a Git workspace, **Import GitHub issues** lists all open issues from the GitHub repository selected by `gh` from the workspace's remotes. This requires `git` and an authenticated [GitHub CLI](https://cli.github.com/) (`gh auth login`) on the backend machine. Select issues to create open tasks: the issue title becomes the task name and its description becomes the prompt; an empty description uses the title. Each import creates new tasks, even for previously imported issues. It does not update tasks or GitHub issues, and is unavailable while the workspace queue is running. Missing remotes, authentication, and other GitHub errors are shown in the dialog.

The selected workspace path is saved in browser local storage and restored on reload. An active session or queue takes precedence over the saved selection.

The selected Session or Tasks view is saved in the URL as `?view=session` or `?view=tasks`, so it survives reloads and supports browser navigation.

Select **Start queue** in Tasks to run the workspace's open tasks in their saved order. Starting immediately switches to Session and stops and replaces any current session. Each task starts a fresh session with the Auto model and Plan mode, then sends its prompt. Interact with Copilot in Session to review and approve the plan, answer questions, and complete the work. Once satisfied, use **Complete task** while the session is idle; Lao marks it done and immediately starts the next task in a new session. The final session remains open. CLI permissions still require your attention; Lao does not automatically approve them.

The queue locks task editing in that workspace while running. **Stop queue** cancels the current task and closes its session; failures also stop the queue. An interrupted or failed task remains in progress: change its status back to open to retry it. Queue progress survives browser reloads but not a backend restart; no queue resumes automatically. In-progress and done tasks are skipped when starting a queue.

For a built app, run `pnpm build` and `pnpm --filter @lao/backend start`, then open http://127.0.0.1:6001. Run `pnpm typecheck` to check both packages and `pnpm -r test` to run their tests. To run one package's scripts, use `pnpm --filter @lao/frontend <script>` or `pnpm --filter @lao/backend <script>`.

Sessions start with the Copilot Auto model; you can choose another available model afterward. If Auto is unavailable or cannot be selected, session startup fails with an error. The interface streams Markdown-formatted messages and expandable tool activity, shows agent-provided permission requests and clarification forms, and offers model and mode choices when the CLI supports them. Always review tool requests and mode descriptions: some Copilot modes or existing CLI settings can reduce or disable approvals. Lao does not itself auto-approve requests. Agent activity can consume Copilot usage.

The Session view shows activity beside context usage while the agent is working, and indicates when it needs attention. Select **Enable alerts** to allow browser notifications and sound when an agent response finishes successfully, or when permission, an answer, or plan review is needed. A plan review produces one alert instead of a separate completion alert. Alerts also occur while Lao is focused; use **Disable alerts** to turn them off. Each open tab can alert independently.

Alerts are best-effort while the page is open and connected; events missed while disconnected or closed are not replayed. Notifications require browser and operating-system permission and a supported secure context. Loopback usually qualifies; use Tailscale Serve HTTPS for remote browser notifications. Browser permissions are per origin, so enable alerts again after changing URLs. Browser audio policies may require interaction with the page after reopening it, and device settings can mute sound.

One session can be active at a time. Reloading or disconnecting the browser leaves the session running and restores its in-memory state on reconnect. Stop the session in the UI when finished; stopping the backend ends it and its conversation cannot be restored in Lao. Copilot may manage its own session data separately.

The directory browser and agent run with the backend user's filesystem and process permissions; choosing a directory does not sandbox the agent. Lao has no user authentication. Do not expose it to untrusted networks or users.

## Tailscale HTTPS access

Enable MagicDNS and HTTPS certificates in your tailnet, then configure the built app to listen on loopback behind Tailscale Serve. Set this in `packages/backend/.env` and leave `TAILSCALE_IP` and `TAILSCALE_HOSTNAME` unset:

```dotenv
TAILSCALE_SERVE_HOSTNAME=my-server.example-tailnet.ts.net
```

Use the server's full MagicDNS name. Run `pnpm build` and `pnpm --filter @lao/backend start`, then in a separate terminal run:

```sh
tailscale serve 6001
```

Substitute the configured backend `PORT` if it differs. This command runs in the foreground; consult `tailscale serve --help` for background operation. Check `tailscale serve status` and open the displayed `https://my-server.example-tailnet.ts.net` URL on an authorized tailnet device. Select **Enable alerts** and allow notifications in the browser and operating system. Tailscale must be connected on both devices. The development frontend remains loopback-only.

Tailscale Serve handles HTTPS and proxies to Lao on `127.0.0.1`; Lao does not terminate TLS itself. Restrict access using Tailscale access controls: Lao has no user authentication, and anyone who can reach it can operate the agent with the backend user's permissions. Use Serve, not Tailscale Funnel, which exposes services publicly.

## Direct Tailscale HTTP access

The built app can optionally listen on the server's Tailscale IPv4 address. With MagicDNS enabled, add both values to `packages/backend/.env`:

```dotenv
TAILSCALE_IP=100.x.y.z
TAILSCALE_HOSTNAME=my-server.example-tailnet.ts.net
```

Use the address shown by `tailscale ip -4` and the server's actual MagicDNS name. Run `pnpm build` and `pnpm --filter @lao/backend start`, then open `http://my-server.example-tailnet.ts.net:6001` from an authorized tailnet device (substitute `PORT` if changed). Tailscale must be connected on the server and client. In this mode the backend listens only on that Tailscale address, not loopback; the development frontend remains loopback-only and is not supported for remote access.

Unset both variables to return to the default local development setup. The configured IPv4 address must be in Tailscale's `100.64.0.0/10` range. Do not combine these variables with `TAILSCALE_SERVE_HOSTNAME`.

Restrict tailnet access to trusted devices and users. Anyone able to reach Lao can operate the agent with the backend user's permissions. Tailscale protects traffic between devices, but Lao itself provides neither authentication nor HTTPS. Host and origin checks remain enabled; use the configured hostname rather than the IP address.

## Backend configuration

Copy `packages/backend/.env.example` to `packages/backend/.env` and set `DATABASE_URL` to the SQLite database file path. Relative paths are resolved from the backend package directory when using its pnpm scripts. `PORT` defaults to 6001; avoid browser-blocked ports such as 6000. `TAILSCALE_IP` and `TAILSCALE_HOSTNAME` are optional and must be set together for direct HTTP; alternatively, set `TAILSCALE_SERVE_HOSTNAME` for HTTPS via Serve. With neither mode, the backend listens on loopback. The backend can start without a database; `DATABASE_URL` is required when opening the database or running Drizzle Kit.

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

## GitHub issue import API

`GET /api/github/repository?directory=<path>` reports whether the canonical directory is in a Git repository. `GET /api/github/issues?directory=<path>` resolves the GitHub CLI's default repository and returns its identity and all open issues (excluding pull requests). `POST /api/github/import` accepts `{"directory":"/absolute/path","repository":{"host":"github.com","name":"owner/repo"},"numbers":[1,2]}`. It rechecks the repository and selected open issues, then atomically appends tasks in selection order. A changed repository, unavailable issue, or queue lock rejects the import; repeat imports create new tasks. The POST requires the same origin and JSON protections as task mutations.

## Queue API

`POST /api/queue` with `{"directory":"/absolute/path"}` starts the queue and returns 202. `GET /api/queue` returns its current state, also delivered as `queue` events on `/api/events`. `POST /api/queue/complete` marks the current task done when its session is idle; `DELETE /api/queue` stops the queue and closes the session. A running queue rejects conflicting session operations and task mutations in its workspace with 409. Queue mutations use the same origin and JSON protections as other API mutations.

## Troubleshooting

- If a session cannot start, confirm `copilot --version` works and run `copilot login` in a terminal. ACP errors appear in the UI; diagnostic stderr is written to the backend terminal.
- If the connection drops, the UI reconnects automatically while the backend remains running. If the backend exits, start a new session.
