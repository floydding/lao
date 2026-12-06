# Repository instructions

- This is a pnpm workspace; keep packages under `packages/*` and use pnpm rather than npm or Yarn.
- `packages/frontend` is a Vite React application written in TypeScript.
- `packages/backend` is a Node.js TypeScript application using Hono, Drizzle ORM, SQLite, and dotenv.
- Use `pnpm dev` to run both development servers, `pnpm build` to build both packages, and `pnpm typecheck` to check their types. Use `pnpm --filter @lao/frontend <script>` or `pnpm --filter @lao/backend <script>` for package-specific commands.
- Define backend database tables in `packages/backend/src/db/schema.ts`. Use the backend's `db:generate` and `db:migrate` scripts for Drizzle migrations.
- Keep secrets out of version control. Document new environment variables in `packages/backend/.env.example` when applicable. The backend should be able to start without an active database unless that behavior is deliberately changed.
- Keep changes focused and run the relevant build and type-check commands after code changes.


## Documentation

All documentation are in this same directory. Below are all the relevant files and their purposes.
- `product.md` - Contains documentation related to the product, including features, usage, and other relevant information.

All documentation should be kept up to date and reflect the current state of the project. so make sure to update the relevant files whenever changes are made to the project.
