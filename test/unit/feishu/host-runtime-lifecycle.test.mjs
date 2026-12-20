import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createHostShell } from "../../../dist/feishu/host-shell.mjs";
import { createAgentStateStore } from "../../../dist/agent/agent-state-store.mjs";
import { createRuntimeHost } from "../../../dist/runtime/runtime-host.mjs";
import { ContextPromptBuilder } from "../../../dist/agent/context-prompt.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const testManagedCli = () => ({ command: { command: "/test/official-lark-cli", argsPrefix: [], version: "1.0.80" }, env: {} });

test("production channel disconnect and RuntimeHost use one idempotent ordered shutdown", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-lifecycle-"));
  const agentId = "cli_lifecycleA1";
  const order = [];
  let releaseDisconnect;
  let channelCreated = false;
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() { order.push("runtime-start"); },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() { order.push("runtime-shutdown"); },
  };
  const channelPackage = {
    createLarkChannel() {
      channelCreated = true;
      return {
        botIdentity: { openId: "ou_lifecycle", name: "Lifecycle" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() { order.push("channel-connect"); },
        async disconnect() {
          order.push("channel-disconnect-start");
          await new Promise((resolve) => { releaseDisconnect = resolve; });
          order.push("channel-disconnect-end");
        },
      };
    },
  };
  const agent = { agentId, name: agentId, runtime: "codex", model: "gpt", feishuAppId: agentId,
    feishuAppSecret: "fixture-secret", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir: path.join(root, "state", "agents", agentId) };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-lifecycle",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    host.start();
    const deadline = Date.now() + 2_000;
    while (!channelCreated && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(channelCreated, true);
    const first = host.shutdown("test signal");
    const second = host.shutdown("duplicate signal");
    assert.equal(first, second, "concurrent shutdown callers share one lifecycle promise");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order.slice(-1), ["channel-disconnect-start"]);
    assert.equal(order.includes("runtime-shutdown"), false, "RuntimeHost waits for channel disconnect");
    releaseDisconnect();
    await first;
    assert.deepEqual(order.slice(-2), ["channel-disconnect-end", "runtime-shutdown"]);
    assert.equal(order.filter((entry) => entry === "runtime-shutdown").length, 1);
  } finally {
    if (releaseDisconnect) releaseDisconnect();
    await host.shutdown("cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell recovery lifecycle persists the new session but exposes only sanitized aggregate state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-context-recovery-"));
  const agentId = "cli_hostContextA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  for (let index = 0; index < 4; index += 1) store.appendNdjson("inbox", { message_id: `om_host_context_${index}`, chat_id: "oc_host_context", content: "synthetic" });
  let channelCreated = false;
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() {},
    async recoverSession() { return { generationChanged: true, sessionChanged: true, turns: 0, runtimeReady: true,
      pendingCount: 4, rearmedCount: 4, replayStatus: "pending", sessionId: "private-session-not-output" }; },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "model", feishuAppId: agentId, feishuAppSecret: "fixture",
    feishuProfile: agentId, feishuDomain: "https://open.feishu.cn", workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-context-recovery",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { channelCreated = true; return {
    botIdentity: { openId: "ou_context", name: "Context" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    await host.start();
    const deadline = Date.now() + 1_000;
    while (!channelCreated && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(channelCreated, true);
    const result = await host.recoverSession(agentId, "context-overflow", 0);
    assert.equal(result.recoveryCommitted, true);
    assert.equal(result.rearmedCount, 4);
    assert.equal(result.remainingPendingCount, 4);
    assert.doesNotMatch(JSON.stringify(result), /private-session-not-output|stateDir|fixture/);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "agent-state.json"), "utf8"));
    assert.equal(state.sessions.pi, "private-session-not-output", "private session identity is persisted internally, not returned to the operator");
  } finally {
    await host.shutdown("context recovery lifecycle test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell recovery refusal preserves the prior Runtime readiness", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-context-recovery-refused-"));
  const agentId = "cli_hostContextRefusedA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  let channelCreated = false;
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() {},
    async recoverSession() { throw Object.assign(new Error("context-window recovery has no retained Inbox backlog"), { code: "recovery_refused" }); },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "model", feishuAppId: agentId, feishuAppSecret: "fixture",
    feishuProfile: agentId, feishuDomain: "https://open.feishu.cn", workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-context-recovery-refused",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { channelCreated = true; return {
    botIdentity: { openId: "ou_context_refused", name: "Context Refused" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    await host.start();
    const deadline = Date.now() + 1_000;
    while (!channelCreated && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(channelCreated, true);
    const observedAt = new Date().toISOString();
    const status = store.readJson("status", {});
    const priorReadiness = { runtime: "pi", state: "ready", observedAt };
    store.writeJson("status", {
      ...status,
      session: { runtime: "pi", id: "existing-session", launchId: "existing-launch", startedAt: observedAt, lastSeenAt: observedAt, lastTurnAt: null, turns: 0 },
      runtimeReadiness: priorReadiness,
    });

    await assert.rejects(host.recoverSession(agentId, "context-overflow", 0), (error) => error.code === "recovery_refused");
    assert.deepEqual(store.readJson("status", {}).runtimeReadiness, priorReadiness);
  } finally {
    await host.shutdown("context recovery refusal test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell reset publishes a current readiness observation and rejects stale ready during transition", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-reset-freshness-"));
  const agentId = "cli_hostResetFreshA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  let channelCreated = false;
  let releaseReset;
  let resetStarted;
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() {},
    async resetSession() {
      resetStarted?.();
      return await new Promise((resolve) => { releaseReset = () => resolve({ generationChanged: true, sessionChanged: true, turns: 0, runtimeReady: true, pendingCount: 0, sessionId: null }); });
    },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "model", feishuAppId: agentId, feishuAppSecret: "fixture",
    feishuProfile: agentId, feishuDomain: "https://open.feishu.cn", workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-reset-freshness",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { channelCreated = true; return {
    botIdentity: { openId: "ou_reset_fresh", name: "Reset Fresh" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    await host.start();
    const statusFile = path.join(stateDir, "status.json");
    const deadline = Date.now() + 1_000;
    while ((!channelCreated || !fs.existsSync(statusFile) || JSON.parse(fs.readFileSync(statusFile, "utf8")).connectedVia !== "channel") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(channelCreated, true);
    let markStarted;
    resetStarted = () => markStarted?.();
    const resetStartedPromise = new Promise((resolve) => { markStarted = resolve; });
    const resetPromise = host.resetSession(agentId, 0);
    await resetStartedPromise;
    const transitioning = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    assert.equal(transitioning.runtimeReadiness.state, "unavailable");
    releaseReset();
    const result = await resetPromise;
    assert.equal(result.runtimeReady, true);
    const final = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    const transitionObservedAt = Date.parse(transitioning.runtimeReadiness.observedAt);
    assert.equal(final.runtimeReadiness.state, "ready");
    assert.equal(Date.parse(final.runtimeReadiness.observedAt) >= transitionObservedAt, true);
    assert.equal(Date.parse(final.session.startedAt) >= transitionObservedAt, true);
  } finally {
    releaseReset?.();
    await host.shutdown("reset freshness test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell keeps durable missing-key auth across ready status and reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-missing-key-persist-"));
  const agentId = "cli_hostMissingKeyA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  store.writeJson("agentState", { sessions: {}, authFailureProvider: "zai-coding-cn" });
  store.writeJson("runtimeDeliveries", { version: 1, records: [{
    deliveryId: "d-missing-key", messageId: "om_host_missing_key", status: "error", retryable: false,
    errorCategory: "auth", authProvider: "zai-coding-cn",
    reason: "Provider zai-coding-cn is missing from this Agent's official credential store.",
    input: { inputId: "i-missing-key", deliveryId: "d-missing-key", kind: "wake", text: "redacted", attempt: 0 },
    updatedAt: "2026-09-04T00:00:00.000Z",
  }] });
  let listener = () => {};
  let channelCreated = false;
  const runtimeHost = {
    subscribe(next) { listener = next; return () => {}; },
    async start() {
      listener({ type: "agent-status", agentId, status: "active", readiness: { runtime: "pi", state: "ready" } });
    },
    async resetSession() {
      return { generationChanged: true, sessionChanged: true, turns: 0, runtimeReady: true, pendingCount: 0, sessionId: "fresh-session" };
    },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "zai-coding-cn/glm-5.2",
    feishuAppId: agentId, feishuAppSecret: "fixture", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-missing-key-persist",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { channelCreated = true; return {
    botIdentity: { openId: "ou_missing_key", name: "Missing Key" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0, stateStoreForImpl: () => store });
  try {
    await host.start();
    const statusFile = path.join(stateDir, "status.json");
    const deadline = Date.now() + 1_000;
    while ((!channelCreated || !fs.existsSync(statusFile) || JSON.parse(fs.readFileSync(statusFile, "utf8")).connectedVia !== "channel")
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "unauthenticated");
    assert.match(store.readJson("status", {}).runtimeReadiness.nextAction, /external `pi` CLI/);
    assert.match(store.readJson("status", {}).runtimeReadiness.nextAction, /zai-coding-cn/);
    assert.doesNotMatch(store.readJson("status", {}).runtimeReadiness.nextAction, /pi-auth|Provider Credentials/);
    listener({ type: "agent-status", agentId, status: "error", error: "provider request failed with HTTP 403", readiness: { runtime: "pi", state: "ready" } });
    const terminal = store.readJson("status", {}).runtimeReadiness;
    assert.equal(terminal.state, "unauthenticated", "a scoped persisted auth failure must not fall back to generic availability");
    assert.match(terminal.nextAction, /zai-coding-cn/);
    assert.match(JSON.stringify(store.readJson("status", {}).recentErrors), /HTTP 403/);
    const reset = await host.resetSession(agentId, 0);
    assert.equal(reset.resetCommitted, true);
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "unauthenticated");
    assert.doesNotMatch(JSON.stringify(store.readJson("status", {}).runtimeReadiness), /larkin setup|profile import|import-external-profile/);
    assert.match(store.readJson("status", {}).runtimeReadiness.nextAction, /zai-coding-cn/);
  } finally {
    await host.shutdown("missing-key persist test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell does not rehydrate missing-key auth from historical delivery rows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-ledger-auth-stale-"));
  const agentId = "cli_hostLedgerAuthA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  store.writeJson("agentState", { sessions: {} });
  store.writeJson("runtimeDeliveries", { version: 1, records: [{
    deliveryId: "d-stale-missing", messageId: "om_host_stale_missing", status: "error", retryable: false,
    errorCategory: "auth", authProvider: "zai-coding-cn",
    reason: "Provider zai-coding-cn is missing from this Agent's official credential store.",
    input: { inputId: "i-stale-missing", deliveryId: "d-stale-missing", kind: "wake", text: "redacted", attempt: 0 },
    updatedAt: "2026-09-04T00:00:00.000Z",
  }] });
  let listener = () => {};
  const runtimeHost = {
    subscribe(next) { listener = next; return () => {}; },
    async start() {
      listener({ type: "agent-status", agentId, status: "active", readiness: { runtime: "pi", state: "ready" } });
    },
    async resetSession() {
      return { generationChanged: true, sessionChanged: true, turns: 0, runtimeReady: true, pendingCount: 0, sessionId: "fresh-session" };
    },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "zai-coding-cn/glm-5.2",
    feishuAppId: agentId, feishuAppSecret: "fixture", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-ledger-auth-stale",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { return {
    botIdentity: { openId: "ou_ledger_stale", name: "Ledger Stale" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0, stateStoreForImpl: () => store });
  try {
    await host.start();
    const statusFile = path.join(stateDir, "status.json");
    const deadline = Date.now() + 1_000;
    while ((!fs.existsSync(statusFile) || JSON.parse(fs.readFileSync(statusFile, "utf8")).connectedVia !== "channel")
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "ready");
    await host.resetSession(agentId, 0);
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "ready");
  } finally {
    await host.shutdown("ledger auth stale test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell keeps a newer generic auth over historical missing-key rows across ready and reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-generic-supersede-"));
  const agentId = "cli_hostGenericAuthA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  store.writeJson("agentState", {
    sessions: {},
    authFailure: { kind: "generic", runtime: "pi", provider: "zai-coding-cn" },
  });
  store.writeJson("runtimeDeliveries", { version: 1, records: [{
    deliveryId: "d-old-missing", messageId: "om_host_old_missing", status: "error", retryable: false,
    errorCategory: "auth", authProvider: "zai-coding-cn",
    reason: "Provider zai-coding-cn is missing from this Agent's official credential store.",
    input: { inputId: "i-old-missing", deliveryId: "d-old-missing", kind: "wake", text: "redacted", attempt: 0 },
    updatedAt: "2026-09-04T00:00:00.000Z",
  }] });
  let listener = () => {};
  const runtimeHost = {
    subscribe(next) { listener = next; return () => {}; },
    async start() {
      listener({ type: "agent-status", agentId, status: "active", readiness: { runtime: "pi", state: "ready" } });
    },
    async resetSession() {
      return { generationChanged: true, sessionChanged: true, turns: 0, runtimeReady: true, pendingCount: 0, sessionId: "fresh-session" };
    },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "zai-coding-cn/glm-5.2",
    feishuAppId: agentId, feishuAppSecret: "fixture", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-generic-supersede",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { return {
    botIdentity: { openId: "ou_generic_auth", name: "Generic Auth" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0, stateStoreForImpl: () => store });
  try {
    await host.start();
    const statusFile = path.join(stateDir, "status.json");
    const deadline = Date.now() + 1_000;
    while ((!fs.existsSync(statusFile) || JSON.parse(fs.readFileSync(statusFile, "utf8")).connectedVia !== "channel")
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const started = store.readJson("status", {}).runtimeReadiness;
    assert.equal(started.state, "unauthenticated");
    assert.match(started.nextAction, /external `pi` CLI/);
    assert.doesNotMatch(JSON.stringify(started), /official store/);
    await host.resetSession(agentId, 0);
    const reset = store.readJson("status", {}).runtimeReadiness;
    assert.equal(reset.state, "unauthenticated");
    assert.match(reset.nextAction, /external `pi` CLI/);
    assert.doesNotMatch(JSON.stringify(reset), /official store/);
  } finally {
    await host.shutdown("generic supersede test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell does not keep generic provider A auth after a builtin model switch to B", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-generic-provider-switch-"));
  const agentId = "cli_hostGenericSwitchA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  store.writeJson("agentState", {
    sessions: {},
    authFailure: { kind: "generic", runtime: "pi", provider: "zai-coding-cn" },
  });
  store.writeJson("runtimeDeliveries", { version: 1, records: [{
    deliveryId: "d-generic-a", messageId: "om_host_generic_a", status: "error", retryable: false,
    errorCategory: "auth",
    reason: "Provider zai-coding-cn API-key authentication failed during a Runtime turn.",
    input: { inputId: "i-generic-a", deliveryId: "d-generic-a", kind: "wake", text: "redacted", attempt: 0 },
    updatedAt: "2026-09-04T00:00:00.000Z",
  }] });
  let listener = () => {};
  const runtimeHost = {
    subscribe(next) { listener = next; return () => {}; },
    async start() {
      listener({ type: "agent-status", agentId, status: "active", readiness: { runtime: "pi", state: "ready" } });
    },
    async resetSession() {
      return { generationChanged: true, sessionChanged: true, turns: 0, runtimeReady: true, pendingCount: 0, sessionId: "fresh-session" };
    },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "openai-codex/gpt-5",
    feishuAppId: agentId, feishuAppSecret: "fixture", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-generic-provider-switch",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { return {
    botIdentity: { openId: "ou_generic_switch", name: "Generic Switch" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0, stateStoreForImpl: () => store });
  try {
    await host.start();
    const statusFile = path.join(stateDir, "status.json");
    const deadline = Date.now() + 1_000;
    while ((!fs.existsSync(statusFile) || JSON.parse(fs.readFileSync(statusFile, "utf8")).connectedVia !== "channel")
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "ready");
    await host.resetSession(agentId, 0);
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "ready");
  } finally {
    await host.shutdown("generic provider switch test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("assembled HostShell recovery compensates persisted session/status after a later Runtime listener throws", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-context-listener-failure-"));
  const agentId = "cli_hostListenerA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  const messageId = "om_host_listener_context";
  store.appendNdjson("inbox", { message_id: messageId, chat_id: "oc_host_listener", content: "synthetic" });
  store.writeJson("runtimeDeliveries", { version: 1, records: [{ deliveryId: "d-host-listener", messageId, status: "error", retryable: false,
    reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window",
    input: { inputId: "i-host-listener", deliveryId: "d-host-listener", kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before" }] });
  const sessions = [];
  class Session {
    constructor(sessionId) { this.sessionId = sessionId; this.listeners = new Set(); this.closes = []; this.prompts = []; }
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    async prompt(input) { this.prompts.push(input); return { status: "accepted", inputId: input.inputId }; }
    async close(reason) { this.closes.push(reason); }
  }
  const adapter = { id: "pi", capabilities: {}, async createSession() {
    const session = new Session(sessions.length === 0 ? "old-host-listener" : "fresh-host-listener");
    sessions.push(session);
    return session;
  } };
  const runtimeHost = createRuntimeHost({ adapterFor: () => adapter, promptBuilder: new ContextPromptBuilder(), stateStoreFor: () => store });
  const agent = { agentId, name: agentId, runtime: "pi", model: "model", feishuAppId: agentId, feishuAppSecret: "fixture",
    feishuProfile: agentId, feishuDomain: "https://open.feishu.cn", workspaceDir: path.join(root, "agents", agentId), stateDir };
  let channelCreated = false;
  const channelPackage = { createLarkChannel() { channelCreated = true; return {
    botIdentity: { openId: "ou_host_listener", name: "Listener" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-host-listener",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    await host.start();
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      const status = store.readJson("status", {});
      if (channelCreated && status.connectedAt) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(channelCreated, true);
    const oldLaunchId = store.readJson("status", {}).session.launchId;
    assert.equal(typeof oldLaunchId, "string");
    runtimeHost.subscribe((event) => {
      if (event.type === "session" && event.sessionId === "fresh-host-listener") throw new Error("later listener failure");
    });
    await assert.rejects(host.recoverSession(agentId, "context-overflow", 0), /later listener failure|not committed/);
    assert.deepEqual(sessions[0].closes, []);
    assert.deepEqual(sessions[1].closes, ["context-window recovery not committed"]);
    assert.equal(store.readJson("agentState", {}).sessions.pi, "old-host-listener");
    const status = store.readJson("status", {});
    assert.equal(status.session.id, "old-host-listener");
    assert.equal(status.session.launchId, oldLaunchId);
    assert.equal(store.readJson("runtimeDeliveries", { records: [] }).records[0].status, "error");
  } finally {
    await host.shutdown("assembled listener failure test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("assembled HostShell recovery restores a null old session projection after a later Runtime listener throws", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-context-null-listener-"));
  const agentId = "cli_hostNullListenerA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  const messageId = "om_host_null_listener_context";
  store.appendNdjson("inbox", { message_id: messageId, chat_id: "oc_host_null_listener", content: "synthetic" });
  store.writeJson("runtimeDeliveries", { version: 1, records: [{ deliveryId: "d-host-null-listener", messageId, status: "error", retryable: false,
    reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window",
    input: { inputId: "i-host-null-listener", deliveryId: "d-host-null-listener", kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before" }] });
  const sessions = [];
  class Session {
    constructor(sessionId) { this.sessionId = sessionId; this.listeners = new Set(); this.closes = []; }
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    async prompt() { return { status: "accepted" }; }
    async close(reason) { this.closes.push(reason); }
  }
  const adapter = { id: "pi", capabilities: {}, async createSession() {
    const session = new Session(sessions.length === 0 ? null : "fresh-host-null-listener");
    sessions.push(session);
    return session;
  } };
  const runtimeHost = createRuntimeHost({ adapterFor: () => adapter, promptBuilder: new ContextPromptBuilder(), stateStoreFor: () => store });
  let oldLaunchId = null;
  const captureOld = runtimeHost.subscribe((event) => {
    if (event.type === "session" && event.sessionId === null) oldLaunchId = event.launchId;
  });
  const agent = { agentId, name: agentId, runtime: "pi", model: "model", feishuAppId: agentId, feishuAppSecret: "fixture",
    feishuProfile: agentId, feishuDomain: "https://open.feishu.cn", workspaceDir: path.join(root, "agents", agentId), stateDir };
  let channelCreated = false;
  const channelPackage = { createLarkChannel() { channelCreated = true; return {
    botIdentity: { openId: "ou_host_null_listener", name: "Null Listener" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-host-null-listener",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    await host.start();
    const channelDeadline = Date.now() + 1_000;
    while (!channelCreated && Date.now() < channelDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(channelCreated, true);
    runtimeHost.subscribe((event) => {
      if (event.type === "session" && event.sessionId === "fresh-host-null-listener") throw new Error("later null-session listener failure");
    });
    await assert.rejects(host.recoverSession(agentId, "context-overflow", 0), /later null-session listener failure|not committed/);
    assert.equal(typeof oldLaunchId, "string");
    assert.deepEqual(sessions[0].closes, []);
    assert.deepEqual(sessions[1].closes, ["context-window recovery not committed"]);
    assert.equal(store.readJson("agentState", {}).sessions.pi, undefined);
    const status = store.readJson("status", {});
    assert.equal(status.session.id, null);
    assert.equal(status.session.launchId, oldLaunchId);
    assert.equal(store.readJson("runtimeDeliveries", { records: [] }).records[0].status, "error");
  } finally {
    captureOld();
    await host.shutdown("assembled null-session listener failure test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const disconnectMode of ["pending", "reject"]) {
  test(`final HostShell shutdown settles within its bound and reports ${disconnectMode} channel disconnect without logging success`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `larkin-host-final-disconnect-${disconnectMode}-`));
    const agentId = `cli_final${disconnectMode === "pending" ? "Pending" : "Reject"}A1`;
    const logs = [];
    let channelCreated = false;
    let disconnectCalls = 0;
    let runtimeShutdownCalls = 0;
    const runtimeHost = {
      subscribe() { return () => {}; },
      async start() {},
      async deliver() { throw new Error("not used"); },
      async stop() {},
      async shutdown() { runtimeShutdownCalls += 1; },
    };
    const channelPackage = {
      createLarkChannel() {
        channelCreated = true;
        return {
          botIdentity: { openId: "ou_final", name: "Final" },
          rawClient: null,
          dispatcher: { register() {} },
          on() {},
          async connect() {},
          disconnect() {
            disconnectCalls += 1;
            return disconnectMode === "pending"
              ? new Promise(() => {})
              : Promise.reject(new Error("disconnect rejection canary"));
          },
        };
      },
    };
    const agent = {
      agentId, name: agentId, runtime: "codex", model: "gpt", feishuAppId: agentId,
      feishuAppSecret: "fixture-secret", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
      workspaceDir: path.join(root, "agents", agentId), stateDir: path.join(root, "state", "agents", agentId),
    };
    const env = {
      LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-final-disconnect",
      LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0",
    };
    const host = createHostShell({
      env,
      runtimeHost,
      channelPackage,
      eventSourceStartDelayMs: 0,
      channelDisconnectTimeoutMs: 25,
      logImpl: (...parts) => logs.push(parts.join(" ")),
    });
    try {
      host.start();
      const readyDeadline = Date.now() + 500;
      while (!channelCreated && Date.now() < readyDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(channelCreated, true);

      const startedAt = Date.now();
      await Promise.race([
        host.shutdown("direct final shutdown test"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("shutdown leaked past bound")), 500)),
      ]);
      assert.ok(Date.now() - startedAt < 500, "final shutdown must settle within the configured disconnect bound");
      assert.equal(runtimeShutdownCalls, 1, "RuntimeHost shutdown must continue after channel close failure");
      assert.equal(disconnectCalls, 1, "final shutdown must not retry or leak a second channel disconnect");
      await host.shutdown("duplicate final shutdown");
      assert.equal(disconnectCalls, 1, "idempotent shutdown must share the settled lifecycle");

      const output = logs.join("\n");
      const expectedOutcome = disconnectMode === "pending" ? "超时" : "失败";
      assert.match(output, new RegExp(`channel disconnect ${expectedOutcome} agent=${agentId}`));
      assert.match(output, /事件连接关闭完成：成功 0，失败 1/);
      assert.doesNotMatch(output, /已断开事件连接/, "failed disconnect must not be logged as success");
      const status = JSON.parse(fs.readFileSync(path.join(agent.stateDir, "status.json"), "utf8"));
      assert.match(JSON.stringify(status.recentErrors), new RegExp(`channel disconnect ${expectedOutcome}`));
    } finally {
      await host.shutdown("cleanup");
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("HostShell signal path does not call process.exit ahead of ordered shutdown", () => {
  const source = fs.readFileSync(path.join(ROOT, "src/feishu/host-shell.ts"), "utf8");
  assert.doesNotMatch(source, /process\.exit\s*\(/);
  assert.match(source, /await Promise\.resolve\(eventSourceStop\(\)\)[\s\S]*await runtimeHost\.shutdown\(reason\)/);
});

test("failed durable Inbox append does not burn same-process event redelivery", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-inbox-redelivery-"));
  const agentId = "cli_inboxRetryA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const inboxFile = path.join(stateDir, "feishu-inbox.ndjson");
  const outside = path.join(root, "unsafe-inbox-target");
  let deliveries = 0;
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() {},
    async deliver() { deliveries += 1; return { status: "accepted", deliveryId: "delivery-retry" }; },
    async stop() {},
    async shutdown() {},
  };
  const agent = {
    agentId, name: agentId, runtime: "codex", model: "gpt", feishuAppId: agentId,
    feishuProfile: agentId, workspaceDir: path.join(root, "agents", agentId), stateDir,
    larkConfigDir: path.join(stateDir, "lark-cli-config"),
  };
  const eventFile = path.join(root, "events.ndjson");
  const env = {
    LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-inbox-retry",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_FEISHU_DRYRUN: "1", LARKIN_FEISHU_EVENT_FILE: eventFile,
  };
  const logs = [];
  const host = createHostShell({
    env, runtimeHost, eventSourceStartDelayMs: 60_000, logImpl: (...parts) => logs.push(parts.join(" ")),
    managedCliForAgent: testManagedCli,
    execFileImpl(_command, _args, _options, callback) {
      callback(null, JSON.stringify({ ok: true, data: { items: [{ member_id: "ou_sender", name: "Sender" }] } }), "");
      return {};
    },
  });
  const event = {
    chat_id: "oc_retry", chat_type: "group", sender_id: "ou_sender", message_id: "om_retry",
    event_id: "evt_retry", content: "retry me", thread_id: null, _mentioned_bot: true,
    _mention_all: false, _sender_is_bot: true,
  };
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(outside, "must remain unchanged");
    fs.symlinkSync(outside, inboxFile);
    await host.ingest(agentId, event);
    assert.equal(deliveries, 0);
    assert.match(logs.join("\n"), /inbox 写失败/);
    assert.equal(fs.readFileSync(outside, "utf8"), "must remain unchanged");

    fs.unlinkSync(inboxFile);
    await host.ingest(agentId, event);
    assert.equal(deliveries, 1, "the same event_id must be retried after a failed durable append");
    const rows = fs.readFileSync(inboxFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(rows.map((row) => row.message_id), ["om_retry"]);
    await host.ingest(agentId, event);
    assert.equal(deliveries, 1, "a durably appended event remains deduplicated");
  } finally {
    await host.shutdown("inbox retry test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("production HostShell clears eyes on inactive/error and ignores heartbeat activity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-eye-terminal-"));
  const agentId = "cli_eyehostA1";
  const eventFile = path.join(root, "events.ndjson");
  let listener = () => {};
  let reactionId = 0;
  const apiCalls = [];
  const runtimeHost = {
    subscribe(next) { listener = next; return () => {}; },
    async start() {},
    async deliver(_agentId, envelope) { return { status: "accepted", deliveryId: `delivery-${envelope.message_id}` }; },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "pi", model: "model", feishuAppId: agentId,
    feishuProfile: agentId, workspaceDir: path.join(root, "agents", agentId),
    stateDir: path.join(root, "state", "agents", agentId),
    larkConfigDir: path.join(root, "state", "agents", agentId, "lark-cli-config") };
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-eye-host", mentionPolicy: "require",
    activeAgent: agentId,
    agents: { [agentId]: { runtime: "pi", model: "default" } },
  }, null, 2)}\n`, { mode: 0o600 });
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-eye-host",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_FEISHU_DRYRUN: "1", LARKIN_FEISHU_EVENT_FILE: eventFile };
  const host = createHostShell({
    env, runtimeHost, eventSourceStartDelayMs: 60_000,
    managedCliForAgent: testManagedCli,
    execFileImpl(_command, args, _options, callback) {
      apiCalls.push(args);
      if (args.includes("POST")) callback(null, JSON.stringify({ data: { reaction_id: `react_${++reactionId}` } }), "");
      else if (args.includes("DELETE")) callback(null, JSON.stringify({ ok: true }), "");
      else if (args.includes("/open-apis/contact/v3/users/ou_sender?user_id_type=open_id")) {
        callback(null, JSON.stringify({ ok: true, data: { user: { name: "Sender" } } }), "");
      } else callback(null, JSON.stringify({ ok: true, data: { items: [{ member_id: "ou_sender", name: "Sender" }] } }), "");
      return {};
    },
  });
  const deletes = () => apiCalls.filter((args) => args.includes("DELETE"));
  const ingest = (suffix) => host.ingest(agentId, {
    chat_id: "oc_eye_host", chat_type: "p2p", sender_id: "ou_sender", message_id: `om_${suffix}`,
    event_id: `evt_${suffix}`, content: suffix, thread_id: null,
    _mentioned_bot: false, _mention_all: false, _sender_is_bot: false,
  });
  try {
    host.start();
    await new Promise((resolve) => setImmediate(resolve));

    listener({ type: "agent-status", agentId, status: "active" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(agent.stateDir, "status.json"), "utf8")).runtimeReadiness.state, "ready");

    await ingest("inactive");
    listener({ type: "agent-status", agentId, status: "inactive", readiness: { runtime: "pi", state: "ready" } });
    assert.equal(deletes().length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(agent.stateDir, "status.json"), "utf8")).runtimeReadiness.state, "missing");

    await ingest("error");
    listener({ type: "agent-status", agentId, status: "active" });
    listener({ type: "agent-status", agentId, status: "error", error: "provider request failed with HTTP 403", readiness: { runtime: "pi", state: "ready" } });
    assert.equal(deletes().length, 2);
    const runtimeFailure = JSON.parse(fs.readFileSync(path.join(agent.stateDir, "status.json"), "utf8")).runtimeReadiness;
    assert.equal(runtimeFailure.state, "unavailable");
    assert.match(runtimeFailure.reason, /HTTP 403/);
    assert.match(runtimeFailure.nextAction, /inspect.*retry/i);

    for (const readiness of [
      { runtime: "pi", state: "missing", reason: "pi executable is absent", nextAction: "Install pi." },
      { runtime: "pi", state: "unauthenticated", reason: "provider login expired", nextAction: "Log in again." },
      { runtime: "pi", state: "incompatible", reason: "pi version is unsupported", nextAction: "Upgrade pi." },
    ]) {
      listener({ type: "agent-status", agentId, status: "error", error: "generic terminal error", readiness });
      const explicit = JSON.parse(fs.readFileSync(path.join(agent.stateDir, "status.json"), "utf8")).runtimeReadiness;
      assert.equal(explicit.state, readiness.state);
      assert.equal(explicit.reason, readiness.reason);
      assert.equal(explicit.nextAction, readiness.nextAction);
    }

    const statusPath = path.join(agent.stateDir, "status.json");
    const staleStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    staleStatus.runtimeReadiness = { runtime: "pi", state: "unauthenticated", reason: "stale provider login", observedAt: "2000-01-01T00:00:00.000Z" };
    fs.writeFileSync(statusPath, JSON.stringify(staleStatus));
    listener({ type: "agent-status", agentId, status: "error", error: "current Runtime failure", readiness: { runtime: "pi", state: "ready" } });
    const currentFallback = JSON.parse(fs.readFileSync(statusPath, "utf8")).runtimeReadiness;
    assert.equal(currentFallback.state, "unavailable");
    assert.equal(currentFallback.reason, "current Runtime failure");

    await ingest("heartbeat");
    listener({ type: "activity", agentId, activity: "idle", activityKind: "idle", isHeartbeat: true });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(deletes().length, 2, "heartbeat idle must not schedule processing-eye completion");
    listener({ type: "agent-status", agentId, status: "inactive" });
    assert.equal(deletes().length, 3);
  } finally {
    await host.shutdown("eye terminal test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("channel options disable inbound message merging (issue #88)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-no-merge-"));
  const agentId = "cli_nomergeA1";
  let capturedOptions = null;
  let channelCreated = false;
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() {},
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const channelPackage = {
    createLarkChannel(options) {
      capturedOptions = options;
      channelCreated = true;
      return {
        botIdentity: { openId: "ou_nomerge", name: "NoMerge" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {},
        async disconnect() {},
      };
    },
  };
  const agent = { agentId, name: agentId, runtime: "codex", model: "gpt", feishuAppId: agentId,
    feishuAppSecret: "fixture-secret", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir: path.join(root, "state", "agents", agentId) };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-nomerge",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    host.start();
    const deadline = Date.now() + 2_000;
    while (!channelCreated && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(channelCreated, true);
    assert.equal(capturedOptions.batch, undefined,
      "顶层 batch 会被 @larksuite/channel 静默忽略，禁止再传顶层 batch");
    assert.deepEqual(capturedOptions.safety, {
      batch: { text: { delayMs: 0 }, media: { delayMs: 0 } },
      chatQueue: { mergeWhileBusy: false },
    },
      "必须通过 safety.batch/chatQueue 关闭 SDK 防抖批量合并，逐条投递以保持身份与内容同源（#88/#66）");
    assert.equal(typeof capturedOptions.cache?.get, "function",
      "必须为每个 channel 传入独立 cache 实例，避免同进程多 bot 共用 node-sdk internalCache");
    assert.equal(typeof capturedOptions.cache?.set, "function",
      "必须为每个 channel 传入独立 cache 实例，避免同进程多 bot 共用 node-sdk internalCache");
  } finally {
    await host.shutdown("issue88 test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("drought reconnect scans accepted inbox_update deliveries as a second fallback", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-drought-inbox-scan-"));
  const agentId = "cli_droughtScanA1";
  const scans = [];
  const runtimeHost = {
    subscribe() { return () => {}; },
    async start() {},
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
    async scanPendingInboxUpdates(id) { scans.push(id ?? null); },
  };
  let disconnects = 0;
  const channelPackage = {
    createLarkChannel() {
      return {
        botIdentity: { openId: "ou_drought_scan", name: "DroughtScan" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {},
        async disconnect() { disconnects += 1; },
      };
    },
  };
  const agent = { agentId, name: agentId, runtime: "codex", model: "gpt", feishuAppId: agentId,
    feishuAppSecret: "fixture-secret", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir: path.join(root, "state", "agents", agentId) };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-drought-scan",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "1" };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0 });
  try {
    await host.start();
    const deadline = Date.now() + 4_000;
    while (scans.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(scans, [agentId], "preventive reconnect must scan pending inbox_update deliveries");
    assert.ok(disconnects >= 1, "drought fallback must disconnect the silent channel before scanning");
  } finally {
    await host.shutdown("drought inbox scan test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell keeps the prior readiness when the Runtime refuses a session reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-reset-refused-"));
  const agentId = "cli_hostResetRefusedA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  store.writeJson("agentState", { sessions: {} });
  // Kept for context only: a group message without the required @ never wakes the Agent.
  store.appendNdjson("inbox", { message_id: "om_quiet_refused", chat_id: "oc_quiet_refused", content: "no @" });
  let listener = () => {};
  let forceSeen;
  const runtimeHost = {
    subscribe(next) { listener = next; return () => {}; },
    async start() {
      listener({ type: "agent-status", agentId, status: "active", readiness: { runtime: "codex", state: "ready" } });
    },
    async resetSession(_agentId, options) {
      forceSeen = options?.force;
      throw Object.assign(new Error(`Agent ${agentId} is not idle`), { code: "agent_busy" });
    },
    async deliver() { throw new Error("not used"); },
    async stop() {},
    async shutdown() {},
  };
  const agent = { agentId, name: agentId, runtime: "codex", model: "gpt-5.6",
    feishuAppId: agentId, feishuAppSecret: "fixture", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-reset-refused",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { return {
    botIdentity: { openId: "ou_reset_refused", name: "Reset Refused" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({ env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0, stateStoreForImpl: () => store });
  try {
    await host.start();
    const deadline = Date.now() + 1_000;
    while (store.readJson("status", {}).connectedVia !== "channel" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(store.readJson("status", {}).runtimeReadiness.state, "ready");
    await assert.rejects(host.resetSession(agentId, 0, { force: true }), (error) => error.code === "agent_busy" && error.pendingCount === 0);
    assert.equal(forceSeen, true);
    const readiness = store.readJson("status", {}).runtimeReadiness;
    assert.equal(readiness.state, "ready", "a refused reset leaves no 'reset in progress' readiness behind");
    assert.doesNotMatch(JSON.stringify(readiness), /reset in progress/);
  } finally {
    await host.shutdown("reset refused test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HostShell session reset succeeds without --force when a consumed waking row remains in the store", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-host-reset-consumed-"));
  const agentId = "cli_hostResetConsumedA1";
  const stateDir = path.join(root, "state", "agents", agentId);
  const store = createAgentStateStore(root, agentId);
  store.writeJson("agentState", { sessions: {} });
  const consumedRow = { message_id: "om_host_consumed_retained", chat_id: "oc_host_consumed", content: "handled", wake: true };
  store.appendNdjson("inbox", consumedRow);
  let sessionCount = 0;
  const sessions = [];
  const runtimeHost = createRuntimeHost({
    adapterFor: () => ({
      id: "codex",
      capabilities: {},
      async createSession() {
        const id = `consumed-session-${++sessionCount}`;
        const listeners = new Set();
        const session = {
          sessionId: id,
          subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
          emit(event) { for (const listener of listeners) listener(event); },
          async prompt(input) { return { status: "accepted", inputId: input.inputId }; },
          async busyInput(input) { return { status: "accepted", inputId: input.inputId }; },
          async cancel() {},
          async close() {},
        };
        sessions.push(session);
        return session;
      },
    }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    assertOfficialCliReady: () => {},
  });
  const agent = { agentId, name: agentId, runtime: "codex", model: "gpt-5.6",
    feishuAppId: agentId, feishuAppSecret: "fixture", feishuProfile: agentId, feishuDomain: "https://open.feishu.cn",
    workspaceDir: path.join(root, "agents", agentId), stateDir };
  const env = { LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-reset-consumed",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]), LARKIN_INBOUND_DROUGHT_SEC: "0" };
  const channelPackage = { createLarkChannel() { return {
    botIdentity: { openId: "ou_reset_consumed", name: "Reset Consumed" }, rawClient: null, dispatcher: { register() {} }, on() {},
    async connect() {}, async disconnect() {},
  }; } };
  const host = createHostShell({
    env, runtimeHost, channelPackage, eventSourceStartDelayMs: 0, redeliveryDelayMs: 60_000,
    managedCliForAgent: testManagedCli, stateStoreForImpl: () => store, logImpl: () => {},
  });
  try {
    await host.start();
    const deadline = Date.now() + 1_000;
    while (store.readJson("status", {}).connectedVia !== "channel" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await runtimeHost.deliver(agentId, consumedRow);
    // Mark the delivery consumed on disk while retaining the Inbox row in inbox.ndjson.
    const ledger = store.readJson("runtimeDeliveries", { version: 1, records: [] });
    store.writeJson("runtimeDeliveries", {
      ...ledger,
      records: ledger.records.map((record) => record.messageId === consumedRow.message_id
        ? { ...record, status: "consumed" } : record),
    });
    sessions[0].emit({ type: "turn-start", turnId: "host-consumed-turn" });
    sessions[0].emit({ type: "turn-end", turnId: "host-consumed-turn" });
    const result = await host.resetSession(agentId, 500);
    assert.equal(result.resetCommitted, true);
    assert.equal(result.generationChanged, true);
    assert.equal(result.sessionChanged, true);
    assert.equal(result.pendingCount, 0);
    assert.equal(result.rearmedCount, 0);
    assert.equal(result.backlogReplayed, false);
    assert.equal(result.readyForFreshScenario, true);
  } finally {
    await host.shutdown("reset consumed retained test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
