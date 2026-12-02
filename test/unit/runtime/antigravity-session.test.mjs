import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, test } from "bun:test";
import {
  createNativeRuntimeAdapter,
  resolveAntigravityModelId,
} from "../../../dist/runtime/runtime-adapters.mjs";

const children = new Set();
afterEach(() => {
  for (const child of children) { child.stdin.destroyed = true; child.stdout.destroy(); child.stderr.destroy(); }
  children.clear();
});

class FakeAcpProcess extends EventEmitter {
  constructor() { super(); children.add(this); }
  stdout = new PassThrough();
  stderr = new PassThrough();
  writes = [];
  killed = [];
  ended = false;
  stdin = {
    destroyed: false,
    write: (data, callback) => { this.writes.push(JSON.parse(data)); callback?.(); return true; },
    end: () => { this.ended = true; },
  };
  kill(signal) { this.killed.push(signal); return true; }
  send(message) { this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
  request(method) { return this.writes.filter((write) => write.method === method).at(-1); }
  requests(method) { return this.writes.filter((write) => write.method === method); }
  respond(method, result) { this.send({ id: this.request(method).id, result }); }
  fail(method, error) { this.send({ id: this.request(method).id, error }); }
  update(sessionId, update) { this.send({ method: "session/update", params: { sessionId, update } }); }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const create = (overrides = {}) => ({
  agentId: "cli_agy",
  workspaceDir: "/tmp/agy-workspace",
  stateDir: "/tmp/agy-state",
  standingPrompt: { version: "v1", content: "standing rules", hash: "abc" },
  ...overrides,
});

async function startSession(overrides = {}, options = {}) {
  const child = new FakeAcpProcess();
  const launches = [];
  const files = [];
  const adapter = createNativeRuntimeAdapter("antigravity", {
    spawn: (command, args, spawnOptions) => { launches.push({ command, args, cwd: spawnOptions.cwd }); return child; },
    mkdir: () => {},
    writeFile: (file, content) => files.push({ file, content }),
    ...options,
  });
  const session = await adapter.createSession(create(overrides));
  const events = [];
  session.subscribe((event) => events.push(event));
  await flush();
  return { adapter, child, launches, files, session, events };
}

async function ready(child, { sessionId = "conv-1", model = "gemini-4-neon-high", setModel = false } = {}) {
  child.respond("initialize", {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {}, load: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
  });
  await flush();
  child.respond("session/new", { sessionId, models: { currentModelId: model, availableModels: [] } });
  await flush();
  if (setModel) {
    child.respond("session/set_model", {});
    await flush();
  }
}

test("Antigravity launches ACP mode with --dangerously-skip-permissions, native systemPrompt.append, and direct busyInput", async () => {
  const { adapter, child, launches, files, session, events } = await startSession({ model: "default" });
  assert.equal(adapter.capabilities.busyInput, "direct");
  assert.deepEqual(launches, [{
    command: "agy",
    args: ["acp", "--dangerously-skip-permissions"],
    cwd: "/tmp/agy-workspace",
  }]);
  assert.deepEqual(files, [], "Antigravity ACP injects standing prompt via protocol _meta instead of writing workspace rule files");

  await ready(child, { sessionId: "conv-1", model: "gemini-4-neon-high" });
  assert.deepEqual(child.request("session/new").params, {
    cwd: "/tmp/agy-workspace",
    mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: "standing rules" } } },
  });
  assert.equal(session.sessionId, "conv-1");
  assert.equal(session.effectiveModel, "gemini-4-neon-high");
  assert.deepEqual(events, [{ type: "session-init", sessionId: "conv-1", model: "gemini-4-neon-high" }]);

  assert.equal(resolveAntigravityModelId("gemini-4-neon-medium", "high"), "gemini-4-neon-high");
  assert.equal(resolveAntigravityModelId("gemini-pro-orchestrator-neon", null), "gemini-pro-orchestrator-neon");
  assert.equal(resolveAntigravityModelId("default", null), undefined);
});

test("Antigravity applies pinned model and effort via session/set_model and supports live updateSettings", async () => {
  const { child, session, events } = await startSession({ model: "gemini-4-neon-medium", reasoningEffort: "low" });
  await ready(child, { sessionId: "conv-2", model: "gemini-4-neon-high", setModel: true });
  assert.deepEqual(child.request("session/set_model").params, {
    sessionId: "conv-2",
    modelId: "gemini-4-neon-low",
  });
  assert.equal(session.effectiveModel, "gemini-4-neon-low");
  assert.deepEqual(events, [{ type: "session-init", sessionId: "conv-2", model: "gemini-4-neon-low" }]);

  assert.equal(session.updateSettings({ model: "gemini-pro-orchestrator-neon", reasoningEffort: null }), true);
  assert.deepEqual(child.request("session/set_model").params, {
    sessionId: "conv-2",
    modelId: "gemini-pro-orchestrator-neon",
  });
  assert.equal(session.updateSettings({ model: "default", reasoningEffort: null }), false, "clearing pinned model falls back to restart");
});

test("Antigravity maps ACP streaming chunks, CommandLine tool calls, usage_update, and mid-turn direct busyInput steer", async () => {
  const { child, session, events } = await startSession();
  assert.equal((await session.prompt({ inputId: "early", kind: "initial", text: "too early" })).status, "deferred");
  await ready(child, { sessionId: "conv-3" });

  child.update("conv-3", { sessionUpdate: "usage_update", used: 24065, size: 1048576 });
  assert.deepEqual(await session.getContextUsage(), { tokens: 24065, contextWindow: 1048576 });

  assert.deepEqual(await session.prompt({ inputId: "i1", kind: "initial", text: "first" }), { status: "accepted", inputId: "i1" });
  child.update("conv-3", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我先" } });
  child.update("conv-3", {
    sessionUpdate: "tool_call",
    toolCallId: "call_1",
    name: "run_command",
    kind: "execute",
    status: "in_progress",
    title: "echo hi",
    rawInput: { CommandLine: "echo hi" },
  });

  // Mid-turn steer sends a new session/prompt immediately while the tool is still running.
  assert.deepEqual(await session.busyInput({ inputId: "i2", kind: "inbox_update", text: "steer" }), { status: "accepted", inputId: "i2" });
  const [first, second] = child.requests("session/prompt");
  assert.deepEqual(second.params, { sessionId: "conv-3", prompt: [{ type: "text", text: "steer" }] });

  child.send({ id: first.id, result: { stopReason: "end_turn" } });
  await flush();
  assert.equal(events.filter((e) => e.type === "turn-end").length, 0, "superseded prompt must not close the active turn");

  child.update("conv-3", { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" });
  child.update("conv-3", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "完成" } });
  child.send({ id: second.id, result: { stopReason: "end_turn" } });
  await flush();

  assert.deepEqual(events.filter((e) => e.type !== "session-init"), [
    { type: "turn-start" },
    { type: "text-delta", text: "我先", newBlock: true },
    { type: "activity", activity: "text", text: "我先" },
    { type: "activity", activity: "tool", name: "run_command", text: "echo hi", toolId: "call_1" },
    { type: "tool-result", ok: true, toolId: "call_1" },
    { type: "text-delta", text: "完成", newBlock: true },
    { type: "activity", activity: "text", text: "完成" },
    { type: "turn-end", sessionId: "conv-3" },
  ]);
});

test("Antigravity prefers session/resume with fallback to session/load and session/new", async () => {
  const { child, session } = await startSession({ resumeSessionId: "conv-old" });
  child.respond("initialize", {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } },
  });
  await flush();
  assert.deepEqual(child.request("session/resume").params, {
    sessionId: "conv-old",
    cwd: "/tmp/agy-workspace",
    mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: "standing rules" } } },
  });
  child.fail("session/resume", { code: -32603, message: "resume unsupported" });
  await flush();
  assert.equal(child.request("session/load").params.sessionId, "conv-old");
  child.fail("session/load", { code: -32603, message: "session not found" });
  await flush();
  child.respond("session/new", { sessionId: "conv-fresh", models: { currentModelId: "gemini-4-neon-high" } });
  await flush();
  assert.equal(session.sessionId, "conv-fresh");
});

test("Antigravity classifies unknown model as configuration-error, auth errors, session/cancel, and close", async () => {
  const badModel = await startSession({ model: "nonexistent-model" });
  badModel.child.respond("initialize", { protocolVersion: 1, agentCapabilities: {} });
  await flush();
  badModel.child.respond("session/new", { sessionId: "conv-bad", models: { currentModelId: "gemini-4-neon-high" } });
  await flush();
  badModel.child.fail("session/set_model", { code: -32602, message: "Unknown model ID: nonexistent-model" });
  await flush();
  assert.equal(badModel.events.some((e) => e.type === "configuration-error"), true);

  const { child, session, events } = await startSession();
  await ready(child, { sessionId: "conv-auth" });
  await session.prompt({ inputId: "i1", kind: "initial", text: "go" });
  await session.cancel("stop");
  assert.deepEqual(child.request("session/cancel"), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "conv-auth" } });
  child.fail("session/prompt", { code: -32000, message: "authentication required" });
  await flush();
  const authErr = events.find((e) => e.type === "input-error");
  assert.equal(authErr.errorCategory, "auth");
  assert.equal(authErr.retryable, false);

  await session.close("done");
  assert.equal(child.ended, true);
  assert.equal(child.killed.at(-1), "SIGTERM");
  child.emit("exit", 0, null);
  assert.deepEqual(events.at(-1), { type: "closed", code: 0, signal: null });
});
