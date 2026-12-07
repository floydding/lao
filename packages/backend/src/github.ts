import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Hono } from "hono";
import { canonicalDirectory, TaskError, TaskStore } from "./tasks.js";

const exec = promisify(execFile);
type Runner = (command: string, args: string[], directory: string) => Promise<string>;
type Repository = { name: string; host: string };
type Issue = { number: number; title: string; body: string | null; url: string };

const run: Runner = async (command, args, directory) => {
  try {
    const result = await exec(command, args, {
      cwd: directory, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", LC_ALL: "C" },
    });
    return result.stdout;
  } catch (error) {
    if (command === "git" && error instanceof Error && "stderr" in error &&
        typeof error.stderr === "string" && error.stderr.includes("not a git repository")) return "";
    const detail = error instanceof Error && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr.trim() : error instanceof Error ? error.message : String(error);
    throw new TaskError(`${command} failed: ${detail || "unknown error"}`, 503);
  }
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new TaskError("GitHub CLI returned invalid JSON", 503);
  }
}

export class GitHubIssues {
  constructor(private readonly execute: Runner = run) {}

  async isRepository(directory: string): Promise<boolean> {
    return Boolean((await this.execute("git", ["rev-parse", "--git-dir"], directory)).trim());
  }

  async list(directory: string): Promise<{ repository: Repository; issues: Issue[] }> {
    if (!await this.isRepository(directory)) throw new TaskError("Workspace is not a Git repository", 400);
    const value = parse(await this.execute("gh", ["repo", "view", "--json", "nameWithOwner,url"], directory));
    if (!record(value) || typeof value.nameWithOwner !== "string" || !/^[^/]+\/[^/]+$/.test(value.nameWithOwner) ||
        typeof value.url !== "string") throw new TaskError("GitHub CLI returned an invalid repository", 503);
    let url: URL;
    try { url = new URL(value.url); } catch { throw new TaskError("GitHub CLI returned an invalid repository URL", 503); }
    if (url.protocol !== "https:" || !url.hostname) throw new TaskError("GitHub CLI returned an invalid repository URL", 503);
    const repository = { name: value.nameWithOwner, host: url.hostname };
    const [owner, name] = repository.name.split("/");
    const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?state=open&per_page=100`;
    const pages = parse(await this.execute("gh", ["api", "--hostname", repository.host, "--paginate", "--slurp", endpoint], directory));
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new TaskError("GitHub CLI returned an invalid issue list", 503);
    const issues: Issue[] = [];
    for (const page of pages) {
      for (const item of page as unknown[]) {
        if (!record(item)) throw new TaskError("GitHub CLI returned an invalid issue", 503);
        if ("pull_request" in item) continue;
        if (typeof item.number !== "number" || !Number.isSafeInteger(item.number) || item.number <= 0 ||
            typeof item.title !== "string" || !item.title.trim() ||
            !(typeof item.body === "string" || item.body === null) || typeof item.html_url !== "string" || item.state !== "open") {
          throw new TaskError("GitHub CLI returned an invalid issue", 503);
        }
        issues.push({ number: item.number, title: item.title, body: item.body, url: item.html_url });
      }
    }
    return { repository, issues };
  }
}

export function githubRoutes(store: TaskStore, isLocked: (directory: string) => boolean, github = new GitHubIssues()): Hono {
  const app = new Hono();
  app.get("/repository", async (c) => {
    const directory = await canonicalDirectory(c.req.query("directory"));
    return c.json({ isRepository: await github.isRepository(directory) });
  });
  app.get("/issues", async (c) => {
    const directory = await canonicalDirectory(c.req.query("directory"));
    return c.json(await github.list(directory));
  });
  app.post("/import", async (c) => {
    let data: unknown;
    try { data = await c.req.json(); } catch (error) {
      if (error instanceof SyntaxError) throw new TaskError("Invalid JSON", 400);
      throw error;
    }
    if (!record(data) || !record(data.repository) || typeof data.repository.name !== "string" ||
        typeof data.repository.host !== "string" || !Array.isArray(data.numbers) || data.numbers.length === 0 ||
        !data.numbers.every((n: unknown) => Number.isSafeInteger(n) && typeof n === "number" && n > 0) ||
        new Set(data.numbers).size !== data.numbers.length) throw new TaskError("Invalid issue selection", 400);
    const directory = await canonicalDirectory(data.directory);
    if (isLocked(directory)) throw new TaskError("Tasks are locked while the queue is running", 409);
    const result = await github.list(directory);
    if (result.repository.name !== data.repository.name || result.repository.host !== data.repository.host) {
      throw new TaskError("GitHub repository changed; reload issues and try again", 409);
    }
    const issues = new Map(result.issues.map((issue) => [issue.number, issue]));
    const entries = data.numbers.map((number: number) => {
      const issue = issues.get(number);
      if (!issue) throw new TaskError(`Issue #${number} is no longer open or available; reload issues`, 409);
      return { name: issue.title, prompt: issue.body?.trim() ? issue.body : issue.title };
    });
    if (isLocked(directory)) throw new TaskError("Tasks are locked while the queue is running", 409);
    return c.json(store.createMany(directory, entries), 201);
  });
  return app;
}
