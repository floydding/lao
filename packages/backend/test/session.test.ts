import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { get } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { SessionManager, type SessionState } from "../src/session.js";
import { createApp } from "../src/app.js";
import { networkConfig } from "../src/network.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const manager = (scenario?: string) => new SessionManager(() => spawn(process.execPath, scenario ? [fixture, scenario] : [fixture], { stdio: "pipe" }));

function waitFor(session: SessionManager, predicate: (state: SessionState) => boolean): Promise<SessionState> {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => { unsubscribe(); reject(new Error("Timed out waiting for state")); }, 5000);
    unsubscribe = session.subscribe((state) => {
      if (predicate(state)) {
        clearTimeout(timer);
        queueMicrotask(() => unsubscribe());
        resolve(state);
      }
    });
  });
}

test("streams, reconnects, changes config, and rejects concurrent prompts", async () => {
  const session = manager();
  try {
    await session.start(process.cwd());
    assert.equal(session.snapshot().configOptions[0].currentValue, "auto");
    await assert.rejects(session.start(process.cwd()), /already active/);
    await session.setConfig("model", "two");
    assert.equal(session.snapshot().configOptions[0].currentValue, "two");
    const prompt = session.prompt("wait");
    await waitFor(session, (state) => state.transcript.some((entry) => entry.text === "Hello "));
    await assert.rejects(session.prompt("another"), /already running/);
    const reconnected = await waitFor(session, (state) => state.promptPending);
    assert.equal(reconnected.transcript.at(-1)?.text, "Hello ");
    await session.cancel();
    await prompt;
    assert.equal(session.snapshot().promptPending, false);
    assert.equal(session.snapshot().completedPromptId, null);
    await session.prompt("hello");
    const completedId = session.snapshot().completedPromptId;
    assert.ok(completedId);
    assert.deepEqual(session.snapshot().contextUsage, { used: 12345, size: 128000 });
    await session.prompt("prompt-error");
    assert.equal(session.snapshot().completedPromptId, null);
    await session.prompt("hello");
    assert.notEqual(session.snapshot().completedPromptId, completedId);
  } finally {
    await session.stop();
  }
});

test("keeps an existing Auto model without resetting it", async () => {
  const session = manager("already-auto");
  try {
    await session.start(process.cwd());
    assert.equal(session.snapshot().configOptions[0].currentValue, "auto");
  } finally {
    await session.stop();
  }
});

test("reports when Auto is unavailable or rejected instead of starting with another model", async () => {
  for (const scenario of ["no-auto", "reject-auto"]) {
    const session = manager(scenario);
    try {
      await assert.rejects(session.start(process.cwd()), /Auto model/);
      assert.equal(session.snapshot().status, "failed");
      assert.match(session.snapshot().error ?? "", /Auto model/);
    } finally {
      await session.stop();
    }
  }
});
test("requires explicit permission and validates the selected option", async () => {
  const session = manager();
  try {
    await session.start(process.cwd());
    const prompt = session.prompt("permission");
    const state = await waitFor(session, (value) => value.interactions.length > 0);
    const interaction = state.interactions[0];
    assert.equal(interaction.kind, "permission");
    const tool = state.transcript.find((entry) => entry.toolCallId === "tool-1");
    assert.match(tool?.text ?? "", /echo hello/);
    assert.match(tool?.text ?? "", /in_progress/);
    assert.throws(() => session.respond(interaction.id, "invalid"), /Invalid permission/);
    session.respond(interaction.id, "allow");
    await prompt;
    assert.equal(session.snapshot().transcript.at(-1)?.text, "world");
  } finally {
    await session.stop();
  }
});

test("cancellation resolves pending permission and closes the turn", async () => {
  const session = manager();
  try {
    await session.start(process.cwd());
    const prompt = session.prompt("permission");
    await waitFor(session, (value) => value.interactions.length > 0);
    await session.cancel();
    await prompt;
    assert.equal(session.snapshot().interactions.length, 0);
    assert.equal(session.snapshot().promptPending, false);
  } finally {
    await session.stop();
  }
});

test("reports agent exit without leaving an active session", async () => {
  const session = manager();
  try {
    await session.start(process.cwd());
    await session.prompt("crash");
    const state = await waitFor(session, (value) => value.status === "failed");
    assert.match(state.error ?? "", /Copilot/);
    assert.equal(state.promptPending, false);
  } finally {
    await session.stop();
  }
});

test("reports a missing CLI executable", async () => {
  const session = new SessionManager(() => spawn("/nonexistent/lao-test-agent", [], { stdio: "pipe" }));
  try {
    await assert.rejects(session.start(process.cwd()));
    assert.equal(session.snapshot().status, "failed");
    assert.match(session.snapshot().error ?? "", /Could not start Copilot CLI/);
  } finally {
    await session.stop();
  }
});

test("stopping an active session cancels pending interactions", async () => {
  const session = manager();
  await session.start(process.cwd());
  const prompt = session.prompt("permission");
  await waitFor(session, (value) => value.interactions.length > 0);
  const revision = session.snapshot().revision;
  await session.stop();
  await prompt;
  assert.equal(session.snapshot().status, "idle");
  assert.equal(session.snapshot().interactions.length, 0);
  assert.equal(session.snapshot().completedPromptId, null);
  assert.ok(session.snapshot().revision > revision);
});

test("validates clarification answers and keeps requests until answered", async () => {
  const session = manager();
  try {
    await session.start(process.cwd());
    const prompt = session.prompt("form");
    const state = await waitFor(session, (value) => value.interactions.length > 0);
    const interaction = state.interactions[0];
    assert.equal(interaction.kind, "form");
    assert.throws(() => session.respond(interaction.id, { action: "accept", content: { answer: "invalid" } }), /Invalid form content/);
    assert.throws(() => session.respond(interaction.id, { action: "accept", content: { answer: "other" }, freeTextFields: ["missing"] }), /Invalid free-text field/);
    assert.equal(session.snapshot().interactions.length, 1);
    session.respond(interaction.id, { action: "accept", content: { answer: "other" }, freeTextFields: ["answer"] });
    await prompt;
    assert.equal(session.snapshot().interactions.length, 0);

    const arrayPrompt = session.prompt("form-array");
    const arrayState = await waitFor(session, (value) => value.interactions.length > 0);
    const arrayInteraction = arrayState.interactions[0];
    assert.equal(arrayInteraction.kind, "form");
    session.respond(arrayInteraction.id, { action: "accept", content: { answers: ["yes", "custom"] }, freeTextFields: ["answers"] });
    await arrayPrompt;
    assert.equal(session.snapshot().interactions.length, 0);
  } finally {
    await session.stop();
  }
});

test("shows a saved plan after Plan-mode responses and executes each selected mode once", async () => {
  for (const [scenario, selection, expected] of [
    ["acp-mode", "autopilot", "https://agentclientprotocol.com/protocol/session-modes#autopilot"],
    ["acp-mode", "interactive", "https://agentclientprotocol.com/protocol/session-modes#agent"],
    ["legacy-mode", "autopilot", "autopilot"],
  ] as const) {
    const session = new SessionManager(
      () => spawn(process.execPath, [fixture, scenario], { stdio: "pipe" }),
      async () => "# Saved plan\nImplement the feature.",
    );
    try {
      await session.start(process.cwd());
      await session.setConfig(scenario === "legacy-mode" ? "legacy-mode" : "mode",
        scenario === "acp-mode" ? "https://agentclientprotocol.com/protocol/session-modes#plan" : "plan");
      await session.prompt("make a plan");
      const review = session.snapshot().planReview;
      assert.equal(review?.plan, "# Saved plan\nImplement the feature.");
      assert.equal(review?.summary, "Hello world");
      const execution = session.executePlan(review!.id, selection);
      await assert.rejects(session.executePlan(review!.id, selection), /no longer available/);
      const { prompt } = await execution;
      assert.equal(await prompt, "completed");
      assert.equal(session.snapshot().planReview, null);
      assert.equal(scenario === "legacy-mode" ? session.snapshot().modes?.currentModeId
        : session.snapshot().configOptions.find((option) => option.id === "mode")?.currentValue, expected);
      assert.equal(session.snapshot().transcript.filter((entry) => entry.kind === "user" && entry.text.startsWith("Implement the following approved plan:")).length, 1);
    } finally { await session.stop(); }
  }
});

test("reads the plan from the session directory under COPILOT_HOME", async () => {
  const home = await mkdtemp(join(tmpdir(), "lao-plan-test-"));
  const previous = process.env.COPILOT_HOME;
  const session = manager();
  try {
    process.env.COPILOT_HOME = home;
    await mkdir(join(home, "session-state", "test-session"), { recursive: true });
    await writeFile(join(home, "session-state", "test-session", "plan.md"), "# Real saved plan");
    await session.start(process.cwd());
    await session.setConfig("mode", "plan");
    await session.prompt("plan");
    assert.equal(session.snapshot().planReview?.plan, "# Real saved plan");
  } finally {
    await session.stop();
    if (previous === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("asks Copilot for a summary only during Plan-mode turns", async () => {
  const session = new SessionManager(() => spawn(process.execPath, [fixture, "summary-instruction"], { stdio: "pipe" }), async () => "# Plan");
  try {
    await session.start(process.cwd());
    await session.prompt("normal prompt");
    assert.doesNotMatch(session.snapshot().transcript.at(-1)?.text ?? "", /Summary requested/);
    await session.setConfig("mode", "plan");
    await session.prompt("plan");
    assert.match(session.snapshot().planReview?.summary ?? "", /Summary requested/);
  } finally { await session.stop(); }
});

test("requires renewed review if the saved plan changes before execution", async () => {
  let plan = "# Original plan";
  const session = new SessionManager(() => spawn(process.execPath, [fixture], { stdio: "pipe" }), async () => plan);
  try {
    await session.start(process.cwd());
    await session.setConfig("mode", "plan");
    await session.prompt("plan");
    const id = session.snapshot().planReview!.id;
    plan = "# Changed plan";
    await assert.rejects(session.executePlan(id, "autopilot"), /plan changed/i);
    assert.equal(session.snapshot().planReview?.plan, plan);
    assert.notEqual(session.snapshot().planReview?.id, id);
    assert.equal(session.snapshot().configOptions.find((option) => option.id === "mode")?.currentValue, "plan");
  } finally { await session.stop(); }
});

test("dismisses or revises plan review without executing and surfaces missing plans", async () => {
  let plan: string | null = "# Original plan";
  const session = new SessionManager(() => spawn(process.execPath, [fixture], { stdio: "pipe" }), async () => {
    if (plan === null) throw Object.assign(new Error("not found"), { code: "ENOENT" });
    return plan;
  });
  try {
    await session.start(process.cwd());
    await session.setConfig("mode", "plan");
    await session.prompt("plan");
    const first = session.snapshot().planReview!;
    session.dismissPlan(first.id);
    assert.equal(session.snapshot().planReview, null);
    assert.throws(() => session.dismissPlan(first.id), /no longer available/);
    plan = "# Revised plan";
    await session.prompt("Change the plan");
    assert.equal(session.snapshot().planReview?.plan, "# Revised plan");
    plan = null;
    await session.prompt("Another plan");
    const missing = session.snapshot().planReview!;
    assert.match(missing.error ?? "", /No saved plan/);
    await assert.rejects(session.executePlan(missing.id, "interactive"), /no saved plan/);
    assert.equal(session.snapshot().configOptions.find((option) => option.id === "mode")?.currentValue, "plan");
  } finally { await session.stop(); }
});

test("keeps plan review available if execution mode selection fails", async () => {
  const session = new SessionManager(() => spawn(process.execPath, [fixture, "reject-execution"], { stdio: "pipe" }), async () => "# Plan");
  try {
    await session.start(process.cwd());
    await session.setConfig("mode", "plan");
    await session.prompt("plan");
    const id = session.snapshot().planReview!.id;
    await assert.rejects(session.executePlan(id, "autopilot"), /Autopilot rejected/);
    assert.equal(session.snapshot().planReview?.id, id);
    assert.equal(session.snapshot().planActionPending, false);
    assert.equal(session.snapshot().transcript.filter((entry) => entry.kind === "user").length, 1);
  } finally { await session.stop(); }
});

test("validates API origin, host, and directory paths", async () => {
  const app = createApp(manager(), 3000);
  const headers = { host: "127.0.0.1:3000" };
  assert.equal((await app.request("/api/state", { headers })).status, 200);
  const devHeaders = { host: "127.0.0.1:6173", origin: "http://127.0.0.1:6173" };
  assert.equal((await app.request("/api/state", { headers: devHeaders })).status, 200);
  assert.equal((await app.request("/api/state", { headers: { ...devHeaders, origin: "http://evil.example" } })).status, 403);
  assert.equal((await app.request("/api/state", { headers: { host: "evil.example:3000" } })).status, 403);
  assert.equal((await app.request("/api/state", { headers: { ...headers, origin: "http://evil.example" } })).status, 403);
  assert.equal((await app.request("/api/session", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" })).status, 403);
  const invalid = await app.request("/api/directories?path=relative", { headers });
  assert.equal(invalid.status, 400);
  const directories = await app.request(`/api/directories?path=${encodeURIComponent(process.cwd())}`, { headers });
  assert.equal(directories.status, 200);
});

test("enables only the configured Tailscale host and preserves origin protection", async () => {
  assert.deepEqual(networkConfig({}), { address: "127.0.0.1" });
  assert.throws(() => networkConfig({ TAILSCALE_IP: "100.64.0.1" }), /must both be set/);
  assert.throws(() => networkConfig({ TAILSCALE_IP: "0.0.0.0", TAILSCALE_HOSTNAME: "server.tail.ts.net" }), /Tailscale IPv4/);
  assert.throws(() => networkConfig({ TAILSCALE_IP: "100.64.0.1", TAILSCALE_HOSTNAME: "*.tail.ts.net" }), /DNS hostname/);
  const network = networkConfig({ TAILSCALE_IP: "100.64.0.1", TAILSCALE_HOSTNAME: "Server.Tail.ts.net" });
  assert.deepEqual(network, { address: "100.64.0.1", hostname: "server.tail.ts.net" });
  const app = createApp(manager(), 3000, undefined, undefined, network.hostname);
  const host = "server.tail.ts.net:3000";
  assert.equal((await app.request("/api/state", { headers: { host } })).status, 200);
  assert.equal((await createApp(manager(), 3000).request("/api/state", { headers: { host } })).status, 403);
  assert.equal((await app.request("/api/state", { headers: { host: "other.tail.ts.net:3000" } })).status, 403);
  assert.equal((await app.request("/api/state", { headers: { host, origin: "http://evil.example" } })).status, 403);
  const headers = { host, origin: `http://${host}`, "content-type": "application/json" };
  assert.equal((await app.request("/api/session", { method: "POST", headers, body: "{}" })).status, 400);
  assert.equal((await app.request("/api/session", { method: "POST", headers: { ...headers, origin: "" }, body: "{}" })).status, 403);
  assert.equal((await app.request("/api/session", { method: "POST", headers: { ...headers, origin: "http://evil.example" }, body: "{}" })).status, 403);
  const defaultPortApp = createApp(manager(), 80, undefined, undefined, network.hostname);
  assert.equal((await defaultPortApp.request("/api/state", { headers: { host: "server.tail.ts.net", origin: "http://server.tail.ts.net" } })).status, 200);
});

test("validates loopback-backed Tailscale Serve configuration", () => {
  assert.deepEqual(networkConfig({ TAILSCALE_SERVE_HOSTNAME: "Server.Tail.ts.net" }), {
    address: "127.0.0.1", serveHostname: "server.tail.ts.net",
  });
  for (const value of ["", "server", "tail.ts.net", "server.tail.ts.net:443", "*.tail.ts.net", "server.tail.example"]) {
    assert.throws(() => networkConfig({ TAILSCALE_SERVE_HOSTNAME: value }), /TAILSCALE_SERVE_HOSTNAME/);
  }
  assert.throws(() => networkConfig({ TAILSCALE_SERVE_HOSTNAME: "server.tail.ts.net", TAILSCALE_IP: "100.64.0.1" }), /cannot be combined/);
  assert.throws(() => networkConfig({ TAILSCALE_SERVE_HOSTNAME: "server.tail.ts.net", TAILSCALE_HOSTNAME: "server.tail.ts.net" }), /cannot be combined/);
});

test("accepts only configured Tailscale Serve HTTPS hosts and origins", async () => {
  const session = manager();
  const app = createApp(session, 3000, undefined, undefined, undefined, "server.tail.ts.net");
  const host = "server.tail.ts.net";
  const origin = `https://${host}`;
  assert.notEqual((await app.request("/", { headers: { host } })).status, 403);
  assert.equal((await app.request("/api/state", { headers: { host, origin } })).status, 200);
  assert.equal((await app.request("/api/state", { headers: { host: `${host}:443`, origin } })).status, 200);
  assert.equal((await app.request("/api/state", { headers: { host: "127.0.0.1:6173", origin: "http://127.0.0.1:6173" } })).status, 200);
  const headers = { host, origin, "content-type": "application/json" };
  assert.equal((await app.request("/api/session", { method: "POST", headers, body: "{}" })).status, 400);
  assert.equal((await app.request("/api/session", { method: "DELETE", headers, body: "{}" })).status, 200);
  for (const bad of [
    { host: "other.tail.ts.net", origin },
    { host: `${host}:3000`, origin },
    { host, origin: `http://${host}` },
    { host, origin: "https://evil.example" },
    { host, origin: `${origin}:444` },
    { host: "127.0.0.1:3000", origin },
    { host: "evil.example", origin, "x-forwarded-host": host, "x-forwarded-proto": "https" },
  ]) {
    assert.equal((await app.request("/api/state", { headers: bad })).status, 403);
  }
  assert.equal((await app.request("/api/session", { method: "POST", headers: { host, "content-type": "application/json", "x-forwarded-host": host, "x-forwarded-proto": "https" }, body: "{}" })).status, 403);
  assert.equal((await app.request("/api/session", { method: "POST", headers: { host, origin }, body: "{}" })).status, 403);
  assert.equal((await createApp(manager(), 3000).request("/api/state", { headers: { host, origin } })).status, 403);
  const response = await app.request("/api/events", { headers: { host, origin } });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: state/);
  await reader.cancel();
});

test("accepts Serve-shaped requests over a loopback HTTP listener", async () => {
  const app = createApp(manager(), 3000, undefined, undefined, undefined, "server.tail.ts.net");
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/state`;
    const request = (host: string) => new Promise<number | undefined>((resolve, reject) => {
      get(url, { headers: {
        host, origin: "https://server.tail.ts.net",
        "x-forwarded-host": "server.tail.ts.net", "x-forwarded-proto": "https",
      } }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode)); }).on("error", reject);
    });
    assert.equal(await request("server.tail.ts.net"), 200);
    assert.equal(await request("evil.example"), 403);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("event stream provides a fresh snapshot after reconnect", async () => {
  const session = manager();
  const app = createApp(session, 3000);
  const headers = { host: "127.0.0.1:3000" };
  try {
    await session.start(process.cwd());
    await session.prompt("hello");
    const response = await app.request("/api/events", { headers });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /event: state/);
    assert.match(text, /Hello world/);
    await reader.cancel();
  } finally {
    await session.stop();
  }
});
