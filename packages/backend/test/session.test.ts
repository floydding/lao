import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
    await session.prompt("hello");
    assert.deepEqual(session.snapshot().contextUsage, { used: 12345, size: 128000 });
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
    assert.equal(session.snapshot().interactions.length, 1);
    session.respond(interaction.id, { action: "accept", content: { answer: "yes" } });
    await prompt;
    assert.equal(session.snapshot().interactions.length, 0);
  } finally {
    await session.stop();
  }
});

test("validates API origin, host, and directory paths", async () => {
  const app = createApp(manager(), 3000);
  const headers = { host: "127.0.0.1:3000" };
  assert.equal((await app.request("/api/state", { headers })).status, 200);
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
