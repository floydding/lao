# Lao

This repository is a pnpm workspace containing a Vite React frontend and a Hono backend.

## Requirements

- Node.js 22.13 or newer
- pnpm 11.4 (see `packageManager` in `package.json`)
- Python and a C++ build toolchain for the native SQLite driver

## Getting started

```sh
pnpm install
pnpm dev
```

The frontend runs at http://localhost:5173 and the backend at http://localhost:3000. Run `pnpm build` to build both packages and `pnpm typecheck` to check their types. To run one package's scripts, use `pnpm --filter @lao/frontend <script>` or `pnpm --filter @lao/backend <script>`.

Run the backend database tests with `pnpm --filter @lao/backend test`.

## Backend configuration

Copy `packages/backend/.env.example` to `packages/backend/.env` and set `DATABASE_URL` to the SQLite database file path. Relative paths are resolved from the backend package directory when using its pnpm scripts. `PORT` defaults to 3000. The backend can start without a database; `DATABASE_URL` is required when opening the database or running Drizzle Kit.

Define tables in `packages/backend/src/db/schema.ts`, then run `pnpm --filter @lao/backend db:generate` to generate migrations and `pnpm --filter @lao/backend db:migrate` to apply them. SQLite creates the database file when it is first opened.
