import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { afterEach, test } from "bun:test";
import {
  AcpRuntimeModule,
  ANTIGRAVITY_ACP_PROFILE,
  CURSOR_ACP_PROFILE,
  GENERIC_ACP_PROFILE,
  assertValidAcpArgs,
  assertValidAcpCommand,
  createAcpRuntimeAdapter,
  discoverAcpModelCatalog,
  parseAcpArgsEnv,
  probeAcpRuntime,
} from "../../../dist/runtime/acp-runtime.mjs";
import { createNativeRuntimeAdapter } from "../../../dist/runtime/runtime-adapters.mjs";

const require = createRequire(import.meta.url);
const configApi = require("../../../dist/platform/config.cjs");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const tempDirs = [];
const activeSessions = [];
afterEach(async () => {
  for (const session of activeSessions.splice(0)) {
    try { await session.close("test cleanup"); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Real local mock ACP stdio JSON-RPC 2.0 server script.
 * Controlled via environment variables so tests exercise genuine child processes,
 * argv arrays (`shell: false`), NDJSON framing, timeouts, crashes, and cleanup.
 */
const MOCK_ACP_SERVER = String.raw`
const fs = require("node:fs");
const logFile = process.env.MOCK_ACP_LOG;
const log = (entry) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n"); };
const mode = process.env.MOCK_ACP_MODE || "normal";
const protocolVersion = process.env.MOCK_ACP_PROTOCOL_VERSION ? JSON.parse(process.env.MOCK_ACP_PROTOCOL_VERSION) : 1;
const args = process.argv.slice(2);
log({ event: "started", pid: process.pid, args, cwd: process.cwd() });

if (mode === "crash_on_start") {
  process.stderr.write("fatal: mock acp startup failure\n");
  process.exit(42);
}

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
let activeSessionId = "acp-sess-1";
let currentModel = "mock-model-a";
let currentEffort = process.env.MOCK_ACP_NO_DEFAULT_EFFORT === "1" ? undefined : "medium";
let activePromptId = null;
let promptTimer = null;
let promptCount = 0;
let buffer = "";

process.on("SIGTERM", () => {
  log({ event: "sigterm", pid: process.pid });
  process.exit(0);
});
process.stdin.on("end", () => {
  log({ event: "stdin_end", pid: process.pid });
  process.exit(0);
});

const defaultConfigOptions = [
  ...(mode === "config_model_only" ? [{
    id: "model",
    name: "Model",
    category: "model",
    currentValue: currentModel,
    options: [
      { value: "cfg-model-1", name: "Config Model 1" },
      { value: "cfg-model-2", name: "Config Model 2" },
    ],
  }] : []),
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    ...(currentEffort ? { currentValue: currentEffort } : {}),
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "ultra", name: "Ultra" },
    ],
  },
];

const availableModels = mode === "suffix_models"
  ? [
      { modelId: "spark-high", name: "Spark (High)" },
      { modelId: "spark-medium", name: "Spark (Medium)" },
      { modelId: "spark-low", name: "Spark (Low)" },
      { modelId: "solo-model", name: "Solo Model" },
    ]
  : mode === "config_model_only"
    ? []
    : [
        { modelId: "mock-model-a", name: "Mock Model A" },
        { modelId: "mock-model-b", name: "Mock Model B" },
      ];

const handleMessage = (msg) => {
  log({ event: "recv", msg });

  if (msg.method === "initialize") {
    if (mode === "hang_initialize") return;
    if (mode === "init_error") {
      send({ id: msg.id, error: { code: -32000, message: "handshake refused by server" } });
      return;
    }
    send({
      id: msg.id,
      result: {
        protocolVersion,
        agentInfo: { name: "mock-acp-agent", version: "1.2.3" },
        agentCapabilities: {
          loadSession: mode !== "no_resume",
          sessionCapabilities: mode === "resume_capable"
            ? { resume: {}, load: {} }
            : mode === "load_only"
              ? { load: {} }
              : {},
        },
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    if (mode === "resume_fail_load_ok" || process.env.MOCK_ACP_FAIL_RESUME === "1") {
      send({ id: msg.id, error: { code: -32603, message: "resume unsupported" } });
      return;
    }
    activeSessionId = msg.params.sessionId;
    send({
      id: msg.id,
      result: {
        models: { currentModelId: currentModel, availableModels },
        configOptions: mode === "suffix_models" ? [] : defaultConfigOptions,
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    if (process.env.MOCK_ACP_FAIL_LOAD === "1") {
      send({ id: msg.id, error: { code: -32603, message: "session not found" } });
      return;
    }
    const delayMs = Number(process.env.MOCK_ACP_LOAD_DELAY_MS || "0");
    const finishLoad = () => {
      activeSessionId = msg.params.sessionId;
      send({
        id: msg.id,
        result: {
          models: { currentModelId: currentModel, availableModels },
          configOptions: mode === "suffix_models" ? [] : defaultConfigOptions,
        },
      });
    };
    if (delayMs > 0) setTimeout(finishLoad, delayMs);
    else finishLoad();
    return;
  }

  if (msg.method === "session/new") {
    activeSessionId = "acp-fresh-1";
    const newResult = {
      sessionId: activeSessionId,
      ...(mode === "config_model_only"
        ? {}
        : {
            models: {
              currentModelId: mode === "suffix_models" ? "spark-medium" : currentModel,
              availableModels,
            },
          }),
      configOptions: mode === "suffix_models" ? [] : defaultConfigOptions,
    };
    send({ id: msg.id, result: newResult });
    send({
      method: "session/update",
      params: { sessionId: activeSessionId, update: { sessionUpdate: "usage_update", used: 512, size: 128000 } },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    if (msg.params?.modelId === "bad-model") {
      send({ id: msg.id, error: { code: -32602, message: "Unknown model: bad-model" } });
      return;
    }
    currentModel = msg.params.modelId;
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    else currentEffort = msg.params.value;
    const updated = defaultConfigOptions.map((opt) =>
      opt.id === msg.params.configId ? { ...opt, currentValue: msg.params.value } : opt,
    );
    send({ id: msg.id, result: { configOptions: updated } });
    return;
  }

  if (msg.method === "session/cancel") {
    if (promptTimer) { clearTimeout(promptTimer); promptTimer = null; }
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    promptCount += 1;
    const promptText = (msg.params?.prompt || []).map((block) => block.text || "").join("\n");
    if (mode === "fail_first_prompt" && promptCount === 1) {
      send({ id: msg.id, error: { code: -32000, message: "transient first turn error" } });
      return;
    }
    if (mode === "crash_mid_turn") {
      process.stderr.write("mock crash mid turn\n");
      process.exit(17);
    }
    if (mode === "slow_cancel") {
      activePromptId = msg.id;
      send({
        method: "session/update",
        params: { sessionId: activeSessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working..." } } },
      });
      promptTimer = setTimeout(() => {
        send({ id: msg.id, result: { stopReason: "end_turn" } });
        activePromptId = null;
      }, 5000);
      return;
    }
    if (mode === "request_permission") {
      activePromptId = msg.id;
      send({
        id: 700,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          options: [
            { optionId: "deny", kind: "reject_once" },
            { optionId: "once", kind: "allow_once" },
            { optionId: "always", kind: "allow_always" },
          ],
        },
      });
      return;
    }
    send({
      method: "session/update",
      params: { sessionId: activeSessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } } },
    });
    send({
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_1",
          name: "shell",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "ls -la" },
        },
      },
    });
    send({
      method: "session/update",
      params: { sessionId: activeSessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed" } },
    });
    send({
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + currentModel + ":" + currentEffort + ":" + promptText } },
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (msg.id === 700 && activePromptId !== null) {
    const id = activePromptId;
    activePromptId = null;
    send({
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm:" + JSON.stringify(msg.result) } },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  }
};

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    handleMessage(JSON.parse(line));
  }
});
`;

function createMockAcpServer(root, name = "mock-acp") {
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, name);
  fs.writeFileSync(script, `#!${process.execPath}\n${MOCK_ACP_SERVER}`, { mode: 0o755 });
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const log = path.join(root, `${name}.ndjson`);
  return { script, workspace, log };
}

function readNdjson(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("generic acp runtime fails closed when unconfigured and never executes an unknown binary", async () => {
  const root = makeTempDir("larkin-acp-unconfigured-");
  const env = { LARKIN_CONFIG_DIR: root, PATH: process.env.PATH };
  const readiness = await probeAcpRuntime({ agentId: "cli_unconfigured", cwd: root, env });
  assert.equal(readiness.runtime, "acp");
  assert.equal(readiness.state, "missing");
  assert.match(readiness.reason, /未配置 ACP Agent 命令/);
  assert.match(readiness.nextAction, /larkin config acp set/);

  let spawnCalled = false;
  const adapter = createAcpRuntimeAdapter(GENERIC_ACP_PROFILE, {
    env,
    spawn: () => { spawnCalled = true; throw new Error("must not spawn"); },
  });
  await assert.rejects(
    () => adapter.createSession({
      agentId: "cli_unconfigured",
      workspaceDir: root,
      standingPrompt: { version: "v1", content: "rules", hash: "h" },
      env,
    }),
    /未配置 ACP Agent 命令/,
  );
  assert.equal(spawnCalled, false);
});

test("AcpRuntimeModule executes custom argv array without shell interpolation and completes full session lifecycle", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-lifecycle-");
  const { script, workspace, log } = createMockAcpServer(root);
  const pwnedMarker = path.join(root, "shell-injected");
  const customArgs = ["--mode", "stdio", `; touch ${pwnedMarker}`, "$(echo nope)"];
  const env = { MOCK_ACP_LOG: log, PATH: process.env.PATH };

  const module = new AcpRuntimeModule({ env });
  const adapter = module.createAdapter("acp", {
    loadBinding: () => ({ command: script, args: customArgs }),
  });

  const readiness = await adapter.probe({ agentId: "cli_acp1", workspaceDir: workspace, env });
  assert.equal(readiness.state, "ready");
  assert.equal(readiness.executable, script);
  assert.equal(readiness.version, "mock-acp-agent 1.2.3");

  const session = await adapter.createSession({
    agentId: "cli_acp1",
    workspaceDir: workspace,
    stateDir: path.join(root, "state"),
    model: "mock-model-b",
    reasoningEffort: "high",
    standingPrompt: { version: "v1", content: "STANDING_PROMPT_BODY", hash: "h1" },
    env,
  });
  activeSessions.push(session);

  const events = [];
  session.subscribe((event) => events.push(event));
  await waitFor(() => session.sessionId !== null);

  assert.equal(session.sessionId, "acp-fresh-1");
  assert.equal(session.effectiveModel, "mock-model-b");
  assert.equal(session.effectiveReasoningEffort, "high");
  assert.deepEqual(await session.getContextUsage(), { tokens: 512, contextWindow: 128000 });
  assert.equal(fs.existsSync(pwnedMarker), false, "shell metacharacters in args must never execute via shell");

  // First turn prepends standing prompt once for generic ACP.
  assert.deepEqual(await session.prompt({ inputId: "i1", kind: "initial", text: "hello 1" }), { status: "accepted", inputId: "i1" });
  await waitFor(() => events.filter((e) => e.type === "turn-end").length === 1);
  const firstText = events.filter((e) => e.type === "text-delta").map((e) => e.text).join("");
  assert.equal(firstText, "echo:mock-model-b:high:STANDING_PROMPT_BODY\n\nhello 1");

  // Live updateSettings switches model and effort over ACP without restarting.
  assert.equal(session.updateSettings({ model: "mock-model-a", reasoningEffort: "low" }), true);
  assert.deepEqual(await session.prompt({ inputId: "i2", kind: "user", text: "hello 2" }), { status: "accepted", inputId: "i2" });
  await waitFor(() => events.filter((e) => e.type === "turn-end").length === 2);
  const secondDeltas = events.filter((e) => e.type === "text-delta").map((e) => e.text);
  assert.equal(secondDeltas.at(-1), "echo:mock-model-a:low:hello 2", "second turn must not duplicate standing prompt");

  // Verify tool call + tool result + thinking events were normalized.
  assert.ok(events.some((e) => e.type === "activity" && e.activity === "thinking" && e.text === "plan"));
  assert.ok(events.some((e) => e.type === "activity" && e.activity === "tool" && e.name === "shell" && e.text === "ls -la" && e.toolId === "tc_1"));
  assert.ok(events.some((e) => e.type === "tool-result" && e.ok === true && e.toolId === "tc_1"));

  const entries = readNdjson(log);
  const started = entries.filter((e) => e.event === "started").at(-1);
  assert.deepEqual(started.args, customArgs, "exact argv array must reach child process untouched");
  const childPid = started.pid;

  await session.close("done");
  await waitFor(() => !isPidAlive(childPid));
  assert.equal(isPidAlive(childPid), false, "closing session must cleanly terminate child process");
});

test("AcpRuntimeModule resumes via session/resume -> session/load -> session/new fallback without duplicating standing prompt", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-resume-");
  const { script, workspace, log } = createMockAcpServer(root);

  // Case 1: resume succeeds -> does not duplicate standing prompt on first turn.
  const envResume = { MOCK_ACP_LOG: log, MOCK_ACP_MODE: "resume_capable", PATH: process.env.PATH };
  const adapterResume = createNativeRuntimeAdapter("acp", {
    env: envResume,
    acpCommand: script,
  });
  const s1 = await adapterResume.createSession({
    agentId: "cli_acp_r1",
    workspaceDir: workspace,
    resumeSessionId: "prev-conv-99",
    standingPrompt: { version: "v1", content: "RULE_ONCE", hash: "h" },
    env: envResume,
  });
  activeSessions.push(s1);
  const ev1 = [];
  s1.subscribe((e) => ev1.push(e));
  await waitFor(() => s1.sessionId === "prev-conv-99");
  await s1.prompt({ inputId: "r1", kind: "resume", text: "continue" });
  await waitFor(() => ev1.some((e) => e.type === "turn-end"));
  assert.equal(ev1.find((e) => e.type === "text-delta").text, "echo:mock-model-a:medium:continue");
  await s1.close("done");

  // Case 2: resume fails -> falls back to session/load -> succeeds.
  const envLoad = { MOCK_ACP_LOG: log, MOCK_ACP_MODE: "resume_capable", MOCK_ACP_FAIL_RESUME: "1", PATH: process.env.PATH };
  const adapterLoad = createNativeRuntimeAdapter("acp", { env: envLoad, acpCommand: script });
  const s2 = await adapterLoad.createSession({
    agentId: "cli_acp_r2",
    workspaceDir: workspace,
    resumeSessionId: "prev-conv-100",
    standingPrompt: { version: "v1", content: "RULE_ONCE", hash: "h" },
    env: envLoad,
  });
  activeSessions.push(s2);
  await waitFor(() => s2.sessionId === "prev-conv-100");
  await s2.close("done");

  // Case 3: both resume and load fail -> falls back to session/new.
  const envFresh = {
    MOCK_ACP_LOG: log,
    MOCK_ACP_MODE: "resume_capable",
    MOCK_ACP_FAIL_RESUME: "1",
    MOCK_ACP_FAIL_LOAD: "1",
    PATH: process.env.PATH,
  };
  const adapterFresh = createNativeRuntimeAdapter("acp", { env: envFresh, acpCommand: script });
  const s3 = await adapterFresh.createSession({
    agentId: "cli_acp_r3",
    workspaceDir: workspace,
    resumeSessionId: "prev-conv-gone",
    standingPrompt: { version: "v1", content: "RULE_ONCE", hash: "h" },
    env: envFresh,
  });
  activeSessions.push(s3);
  await waitFor(() => s3.sessionId === "acp-fresh-1");
  await s3.close("done");
});

test("AcpRuntimeModule supports session/cancel and session/request_permission on real stdio server", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-cancel-perm-");
  const { script, workspace } = createMockAcpServer(root);

  // Cancel test
  const envCancel = { MOCK_ACP_MODE: "slow_cancel", PATH: process.env.PATH };
  const sCancel = await createAcpRuntimeAdapter("acp", { env: envCancel, commandOverride: script }).createSession({
    agentId: "cli_cancel",
    workspaceDir: workspace,
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: envCancel,
  });
  activeSessions.push(sCancel);
  const cancelEvents = [];
  sCancel.subscribe((e) => cancelEvents.push(e));
  await waitFor(() => sCancel.sessionId !== null);
  await sCancel.prompt({ inputId: "c1", kind: "initial", text: "slow" });
  await sCancel.cancel("user stop");
  await waitFor(() => cancelEvents.some((e) => e.type === "turn-end"));
  await sCancel.close("done");

  // Permission test
  const envPerm = { MOCK_ACP_MODE: "request_permission", PATH: process.env.PATH };
  const sPerm = await createAcpRuntimeAdapter("acp", { env: envPerm, commandOverride: script }).createSession({
    agentId: "cli_perm",
    workspaceDir: workspace,
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: envPerm,
  });
  activeSessions.push(sPerm);
  const permEvents = [];
  sPerm.subscribe((e) => permEvents.push(e));
  await waitFor(() => sPerm.sessionId !== null);
  await sPerm.prompt({ inputId: "p1", kind: "initial", text: "need perm" });
  await waitFor(() => permEvents.some((e) => e.type === "turn-end"));
  const delta = permEvents.find((e) => e.type === "text-delta").text;
  assert.match(delta, /"optionId":"always"/);
  await sPerm.close("done");
});

test("discoverAcpModelCatalog discovers models + configOptions effort and groups suffix families, cleaning up child process", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-catalog-");
  const { script, workspace, log } = createMockAcpServer(root);

  // ConfigOptions thought_level discovery
  const catalog = await discoverAcpModelCatalog({
    cwd: workspace,
    command: script,
    args: ["--discover"],
    env: { MOCK_ACP_LOG: log, PATH: process.env.PATH },
  });
  assert.equal(catalog.effectiveModel, "mock-model-a");
  assert.deepEqual(catalog.agentInfo, { name: "mock-acp-agent", version: "1.2.3" });
  assert.deepEqual(catalog.models, [
    { id: "mock-model-a", label: "Mock Model A", supportedReasoningEfforts: ["low", "medium", "high", "ultra"], defaultReasoningEffort: "medium" },
    { id: "mock-model-b", label: "Mock Model B", supportedReasoningEfforts: ["low", "medium", "high", "ultra"], defaultReasoningEffort: "medium" },
  ]);
  const pid = readNdjson(log).find((e) => e.event === "started").pid;
  await waitFor(() => !isPidAlive(pid));

  // Suffix-based effort family grouping when configOptions is absent
  const suffixCatalog = await discoverAcpModelCatalog({
    cwd: workspace,
    command: script,
    env: { MOCK_ACP_MODE: "suffix_models", PATH: process.env.PATH },
  });
  assert.equal(suffixCatalog.effectiveModel, "spark-medium");
  assert.deepEqual(suffixCatalog.models, [
    { id: "spark-medium", label: "Spark", supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
    { id: "solo-model", label: "Solo Model" },
  ]);
});

test("AcpRuntimeModule validates protocolVersion, handles initialize failure, handshake timeout, and crashes with clear Chinese errors", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-errors-");
  const { script, workspace } = createMockAcpServer(root);

  // 1. Incompatible protocolVersion -> incompatible readiness with Chinese message
  const badVerReadiness = await probeAcpRuntime({
    cwd: workspace,
    command: script,
    env: { MOCK_ACP_PROTOCOL_VERSION: "99", PATH: process.env.PATH },
  });
  assert.equal(badVerReadiness.state, "incompatible");
  assert.match(badVerReadiness.reason, /协议版本不兼容.*期望 protocolVersion=1.*99/);

  // 2. initialize JSON-RPC error -> unavailable with Chinese message
  const initErrReadiness = await probeAcpRuntime({
    cwd: workspace,
    command: script,
    env: { MOCK_ACP_MODE: "init_error", PATH: process.env.PATH },
  });
  assert.equal(initErrReadiness.state, "unavailable");
  assert.match(initErrReadiness.reason, /ACP initialize 失败.*handshake refused/);

  // 3. Process exits immediately on start -> captures stderr and reports exit code in Chinese
  const crashReadiness = await probeAcpRuntime({
    cwd: workspace,
    command: script,
    env: { MOCK_ACP_MODE: "crash_on_start", PATH: process.env.PATH },
  });
  assert.equal(crashReadiness.state, "unavailable");
  assert.match(crashReadiness.reason, /提前退出（code=42）.*mock acp startup failure/);

  // 4. Handshake timeout in session -> emits clear Chinese timeout error and terminates child
  const hangEnv = { MOCK_ACP_MODE: "hang_initialize", PATH: process.env.PATH };
  const hangAdapter = createAcpRuntimeAdapter("acp", {
    env: hangEnv,
    commandOverride: script,
    handshakeTimeoutMs: 150,
    killGraceMs: 100,
  });
  // Skip probe (which would also hang) by calling createSession with a custom spawn that spawns the real server.
  const { spawn } = await import("node:child_process");
  const hangSession = await createAcpRuntimeAdapter("acp", {
    env: hangEnv,
    commandOverride: script,
    handshakeTimeoutMs: 150,
    killGraceMs: 100,
    spawn: (cmd, args, opts) => spawn(cmd, [...args], { ...opts, shell: false }),
  }).createSession({
    agentId: "cli_hang",
    workspaceDir: workspace,
    standingPrompt: { version: "v1", content: "rules", hash: "h" },
    env: hangEnv,
  });
  activeSessions.push(hangSession);
  const hangEvents = [];
  hangSession.subscribe((e) => hangEvents.push(e));
  await waitFor(() => hangEvents.some((e) => e.type === "error") && hangEvents.some((e) => e.type === "closed"));
  assert.match(hangEvents.find((e) => e.type === "error").message, /ACP 初始化超时/);
  assert.ok(hangAdapter);

  // 5. Crash mid-turn -> emits input-error with exit code + stderr, turn-end, and closed
  const crashTurnEnv = { MOCK_ACP_MODE: "crash_mid_turn", PATH: process.env.PATH };
  const crashTurnSession = await createAcpRuntimeAdapter("acp", {
    env: crashTurnEnv,
    commandOverride: script,
  }).createSession({
    agentId: "cli_crash_turn",
    workspaceDir: workspace,
    standingPrompt: { version: "v1", content: "rules", hash: "h" },
    env: crashTurnEnv,
  });
  activeSessions.push(crashTurnSession);
  const crashTurnEvents = [];
  crashTurnSession.subscribe((e) => crashTurnEvents.push(e));
  await waitFor(() => crashTurnSession.sessionId !== null);
  await crashTurnSession.prompt({ inputId: "k1", kind: "initial", text: "boom" });
  await waitFor(() => crashTurnEvents.some((e) => e.type === "closed"));
  const inputErr = crashTurnEvents.find((e) => e.type === "input-error");
  assert.ok(inputErr);
  assert.match(inputErr.message, /异常退出（code=17）.*mock crash mid turn/);
  assert.equal(crashTurnEvents.at(-1).type, "closed");
});

test("ACP config mutation enforces command/args validation, user-only authority, and CLI larkin config acp set", () => {
  const root = makeTempDir("larkin-acp-config-");
  const { script } = createMockAcpServer(root);
  const APP = "cli_acpConfig01";
  fs.mkdirSync(path.join(root, "agents", APP), { recursive: true });
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-acp", mentionPolicy: "require", activeAgent: APP,
    agents: { [APP]: { runtime: "codex", model: "default" } },
  }, null, 2)}\n`, { mode: 0o600 });
  const env = { LARKIN_CONFIG_DIR: root, PATH: process.env.PATH };

  // Validation helpers reject unsafe/invalid inputs.
  assert.throws(() => assertValidAcpCommand(""), /格式无效/);
  assert.throws(() => assertValidAcpCommand("-flag"), /格式无效/);
  assert.throws(() => assertValidAcpCommand("cmd\nnewline"), /格式无效/);
  assert.throws(() => assertValidAcpArgs("not-an-array"), /字符串数组/);
  assert.throws(() => assertValidAcpArgs(["ok", "bad\0arg"]), /控制字符/);

  // Cannot switch runtime to acp before configuring acp command.
  assert.throws(
    () => configApi.mutateConfig(env, { kind: "set-agent-runtime", agentId: APP, runtime: "acp" }, { kind: "user" }),
    /需要先配置 ACP Agent 命令/,
  );

  // Agent cannot modify its own ACP executable (privilege boundary).
  assert.throws(
    () => configApi.mutateConfig(env, { kind: "set-agent-acp", agentId: APP, command: script, args: ["acp"] }, { kind: "agent", agentId: APP }),
    /Agent 不能自己改/,
  );

  // CLI: `larkin config acp set <command> -- <args...> --agent <App ID>` works end-to-end.
  const cli = path.join(ROOT, "dist", "app", "agent-config.mjs");
  const runCli = (cliArgs, extraEnv = {}) => spawnSync(process.execPath, [cli, ...cliArgs], {
    env: { ...process.env, ...env, ...extraEnv },
    encoding: "utf8",
  });

  const denied = runCli(["config", "acp", "set", script, "--agent", APP], { LARKIN_AGENT_ID: APP });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Agent 不能自己改/);

  const setResult = runCli(["config", "acp", "set", "--agent", APP, script, "--", "--stdio", "--flag=1"]);
  assert.equal(setResult.status, 0, setResult.stderr);
  const parsedSet = JSON.parse(setResult.stdout);
  assert.deepEqual(parsedSet.acp, { command: script, args: ["--stdio", "--flag=1"] });

  const beforeSig = configApi.runtimeConfigSignature(configApi.loadConfig(env).config, APP);
  const switched = runCli(["runtime", "acp", "--agent", APP]);
  assert.equal(switched.status, 0, switched.stderr);
  const stored = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
  assert.deepEqual(stored.agents[APP], {
    runtime: "acp",
    model: "default",
    acp: { command: script, args: ["--stdio", "--flag=1"] },
  });

  // Changing ACP args updates runtimeConfigSignature so daemon knows to re-apply.
  configApi.mutateConfig(env, { kind: "set-agent-acp", agentId: APP, command: script, args: ["--stdio", "--flag=2"] }, { kind: "user" });
  const afterSig = configApi.runtimeConfigSignature(configApi.loadConfig(env).config, APP);
  assert.notEqual(afterSig, beforeSig);

  // Built-in profiles expose thin declarative seams on AcpRuntimeModule.
  assert.equal(ANTIGRAVITY_ACP_PROFILE.standingPromptMode, "meta");
  assert.equal(CURSOR_ACP_PROFILE.standingPromptMode, "workspace");
  assert.equal(GENERIC_ACP_PROFILE.standingPromptMode, "first-prompt");
  assert.equal(GENERIC_ACP_PROFILE.busyInput, "gated");
});

test("P1-1: generic acp retains standing prompt across zero-turn restart/resume and first-prompt errors until a turn succeeds", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-standing-");
  const { script, workspace } = createMockAcpServer(root);
  const stateDir = path.join(root, "state");

  // Scenario A: zero-turn session created on startup, then restarted/resumed before first user message.
  const envResume = { MOCK_ACP_MODE: "resume_capable", PATH: process.env.PATH };
  const adapter = createAcpRuntimeAdapter("acp", { env: envResume, commandOverride: script });
  const startupSession = await adapter.createSession({
    agentId: "cli_sp1",
    workspaceDir: workspace,
    stateDir,
    standingPrompt: { version: "v1", content: "MUST_SURVIVE_RESTART", hash: "hash-v1" },
    env: envResume,
  });
  activeSessions.push(startupSession);
  await waitFor(() => startupSession.sessionId === "acp-fresh-1");
  await startupSession.close("simulated daemon restart before first turn");

  const resumedAfterZeroTurns = await adapter.createSession({
    agentId: "cli_sp1",
    workspaceDir: workspace,
    stateDir,
    resumeSessionId: "acp-fresh-1",
    standingPrompt: { version: "v1", content: "MUST_SURVIVE_RESTART", hash: "hash-v1" },
    env: envResume,
  });
  activeSessions.push(resumedAfterZeroTurns);
  const evA = [];
  resumedAfterZeroTurns.subscribe((e) => evA.push(e));
  await waitFor(() => resumedAfterZeroTurns.sessionId === "acp-fresh-1");
  await resumedAfterZeroTurns.prompt({ inputId: "m1", kind: "initial", text: "first real message" });
  await waitFor(() => evA.some((e) => e.type === "turn-end"));
  assert.match(evA.find((e) => e.type === "text-delta").text, /MUST_SURVIVE_RESTART\n\nfirst real message$/);
  await resumedAfterZeroTurns.close("done after 1 turn");

  // After a successful turn, resuming the same session with the same standing prompt hash must not duplicate it.
  const resumedAfterSuccess = await adapter.createSession({
    agentId: "cli_sp1",
    workspaceDir: workspace,
    stateDir,
    resumeSessionId: "acp-fresh-1",
    standingPrompt: { version: "v1", content: "MUST_SURVIVE_RESTART", hash: "hash-v1" },
    env: envResume,
  });
  activeSessions.push(resumedAfterSuccess);
  const evA2 = [];
  resumedAfterSuccess.subscribe((e) => evA2.push(e));
  await waitFor(() => resumedAfterSuccess.sessionId === "acp-fresh-1");
  await resumedAfterSuccess.prompt({ inputId: "m2", kind: "user", text: "second message" });
  await waitFor(() => evA2.some((e) => e.type === "turn-end"));
  assert.equal(evA2.find((e) => e.type === "text-delta").text, "echo:mock-model-a:medium:second message");
  await resumedAfterSuccess.close("done");

  // Scenario B: first prompt returns a JSON-RPC error -> retry MUST still carry standing prompt; next turn does not.
  const envFailFirst = { MOCK_ACP_MODE: "fail_first_prompt", PATH: process.env.PATH };
  const stateDirB = path.join(root, "state-b");
  const sessionB = await createAcpRuntimeAdapter("acp", { env: envFailFirst, commandOverride: script }).createSession({
    agentId: "cli_sp2",
    workspaceDir: workspace,
    stateDir: stateDirB,
    standingPrompt: { version: "v1", content: "RETRY_CARRIES_RULES", hash: "hash-b" },
    env: envFailFirst,
  });
  activeSessions.push(sessionB);
  const evB = [];
  sessionB.subscribe((e) => evB.push(e));
  await waitFor(() => sessionB.sessionId !== null);

  await sessionB.prompt({ inputId: "f1", kind: "initial", text: "attempt 1" });
  await waitFor(() => evB.filter((e) => e.type === "turn-end").length === 1);
  assert.ok(evB.some((e) => e.type === "input-error" && e.inputId === "f1"));

  await sessionB.prompt({ inputId: "f2", kind: "initial", text: "attempt 2" });
  await waitFor(() => evB.filter((e) => e.type === "turn-end").length === 2);
  assert.match(evB.filter((e) => e.type === "text-delta").at(-1).text, /RETRY_CARRIES_RULES\n\nattempt 2$/);

  await sessionB.prompt({ inputId: "f3", kind: "user", text: "attempt 3" });
  await waitFor(() => evB.filter((e) => e.type === "turn-end").length === 3);
  assert.equal(evB.filter((e) => e.type === "text-delta").at(-1).text, "echo:mock-model-a:medium:attempt 3");
  await sessionB.close("done");
});

test("P1-2: slow session/load exceeding initialize timeout still restores cleanly without timing out", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-slow-load-");
  const { script, workspace } = createMockAcpServer(root);
  const env = { MOCK_ACP_MODE: "load_only", MOCK_ACP_LOAD_DELAY_MS: "350", PATH: process.env.PATH };
  const session = await createAcpRuntimeAdapter("acp", {
    env,
    commandOverride: script,
    handshakeTimeoutMs: 120,
  }).createSession({
    agentId: "cli_slowload",
    workspaceDir: workspace,
    resumeSessionId: "slow-conv-1",
    standingPrompt: { version: "v1", content: "rules", hash: "h" },
    env,
  });
  activeSessions.push(session);
  const events = [];
  session.subscribe((e) => events.push(e));
  await waitFor(() => session.sessionId === "slow-conv-1");
  assert.equal(events.some((e) => e.type === "error"), false, "slow session/load must not be killed by initialize timeout");
  await session.close("done");
});

test("P1-3 & P2-1: generic acp applies suffix-based effort and clears effort cleanly via updateSettings", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-effort-");
  const { script, workspace } = createMockAcpServer(root);

  // Suffix-based effort family (`spark-medium` + `high` -> `spark-high`, live switch to `low` -> `spark-low`, clear -> `spark-medium`).
  const suffixEnv = { MOCK_ACP_MODE: "suffix_models", PATH: process.env.PATH };
  const suffixSession = await createAcpRuntimeAdapter("acp", { env: suffixEnv, commandOverride: script }).createSession({
    agentId: "cli_suffix",
    workspaceDir: workspace,
    model: "spark-medium",
    reasoningEffort: "high",
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: suffixEnv,
  });
  activeSessions.push(suffixSession);
  const suffixEvents = [];
  suffixSession.subscribe((e) => suffixEvents.push(e));
  await waitFor(() => suffixSession.sessionId !== null);
  assert.equal(suffixSession.effectiveModel, "spark-high");

  assert.equal(suffixSession.updateSettings({ model: "spark-medium", reasoningEffort: "low" }), true);
  assert.equal(suffixSession.effectiveModel, "spark-low");
  await suffixSession.prompt({ inputId: "s1", kind: "initial", text: "ping1" });
  await waitFor(() => suffixEvents.filter((e) => e.type === "turn-end").length === 1);
  assert.match(suffixEvents.filter((e) => e.type === "text-delta").at(-1).text, /^echo:spark-low:/);

  // Clearing effort reverts to base model `spark-medium`.
  assert.equal(suffixSession.updateSettings({ model: "spark-medium", reasoningEffort: null }), true);
  assert.equal(suffixSession.effectiveModel, "spark-medium");
  await suffixSession.prompt({ inputId: "s2", kind: "user", text: "ping2" });
  await waitFor(() => suffixEvents.filter((e) => e.type === "turn-end").length === 2);
  assert.match(suffixEvents.filter((e) => e.type === "text-delta").at(-1).text, /^echo:spark-medium:/);
  await suffixSession.close("done");

  // configOptions effort clearing restores server's initial default (`medium`), and returns false if no default exists.
  const cfgEnv = { PATH: process.env.PATH };
  const cfgSession = await createAcpRuntimeAdapter("acp", { env: cfgEnv, commandOverride: script }).createSession({
    agentId: "cli_cfgeff",
    workspaceDir: workspace,
    model: "mock-model-a",
    reasoningEffort: "high",
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: cfgEnv,
  });
  activeSessions.push(cfgSession);
  const cfgEvents = [];
  cfgSession.subscribe((e) => cfgEvents.push(e));
  await waitFor(() => cfgSession.sessionId !== null);
  assert.equal(cfgSession.effectiveReasoningEffort, "high");
  assert.equal(cfgSession.updateSettings({ model: "mock-model-a", reasoningEffort: null }), true);
  assert.equal(cfgSession.effectiveReasoningEffort, "medium");
  await cfgSession.prompt({ inputId: "c1", kind: "initial", text: "after-clear" });
  await waitFor(() => cfgEvents.some((e) => e.type === "turn-end"));
  assert.match(cfgEvents.find((e) => e.type === "text-delta").text, /^echo:mock-model-a:medium:/);
  await cfgSession.close("done");

  const noDefEnv = { MOCK_ACP_NO_DEFAULT_EFFORT: "1", PATH: process.env.PATH };
  const noDefSession = await createAcpRuntimeAdapter("acp", { env: noDefEnv, commandOverride: script }).createSession({
    agentId: "cli_nodef",
    workspaceDir: workspace,
    model: "mock-model-a",
    reasoningEffort: "high",
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: noDefEnv,
  });
  activeSessions.push(noDefSession);
  await waitFor(() => noDefSession.sessionId !== null);
  assert.equal(noDefSession.updateSettings({ model: "mock-model-a", reasoningEffort: null }), false,
    "clearing effort without a known server default must return false so Host restarts cleanly");
  await noDefSession.close("done");
});

test("P2-2 & P2-3: generic acp gates busyInput while in-turn and supports configOptions category=model", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-p22-p23-");
  const { script, workspace, log } = createMockAcpServer(root);

  // P2-2: gated busyInput defers without firing a concurrent session/prompt
  const slowEnv = { MOCK_ACP_MODE: "slow_cancel", MOCK_ACP_LOG: log, PATH: process.env.PATH };
  const gatedAdapter = createAcpRuntimeAdapter("acp", { env: slowEnv, commandOverride: script });
  assert.equal(gatedAdapter.capabilities.busyInput, "gated");
  const gatedSession = await gatedAdapter.createSession({
    agentId: "cli_gated",
    workspaceDir: workspace,
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: slowEnv,
  });
  activeSessions.push(gatedSession);
  const gatedEvents = [];
  gatedSession.subscribe((e) => gatedEvents.push(e));
  await waitFor(() => gatedSession.sessionId !== null);
  assert.equal((await gatedSession.prompt({ inputId: "g1", kind: "initial", text: "turn1" })).status, "accepted");
  await waitFor(() => readNdjson(log).some((e) => e.event === "recv" && e.msg?.method === "session/prompt"));
  const busyRes = await gatedSession.busyInput({ inputId: "g2", kind: "inbox_update", text: "turn2" });
  assert.equal(busyRes.status, "deferred");
  await gatedSession.cancel("stop");
  await waitFor(() => gatedEvents.some((e) => e.type === "turn-end"));
  await gatedSession.close("done");
  const sentPrompts = readNdjson(log).filter((e) => e.event === "recv" && e.msg?.method === "session/prompt");
  assert.equal(sentPrompts.length, 1, "gated generic acp must never send concurrent session/prompt");

  // P2-3: configOptions category=model discovery and session/set_config_option selection
  const cfgModelEnv = { MOCK_ACP_MODE: "config_model_only", PATH: process.env.PATH };
  const catalog = await discoverAcpModelCatalog({ cwd: workspace, command: script, env: cfgModelEnv });
  assert.deepEqual(catalog.models.map((m) => m.id), ["cfg-model-1", "cfg-model-2"]);

  const cfgModelSession = await createAcpRuntimeAdapter("acp", { env: cfgModelEnv, commandOverride: script }).createSession({
    agentId: "cli_cfgmodel",
    workspaceDir: workspace,
    model: "cfg-model-2",
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env: cfgModelEnv,
  });
  activeSessions.push(cfgModelSession);
  const ev = [];
  cfgModelSession.subscribe((e) => ev.push(e));
  await waitFor(() => cfgModelSession.sessionId !== null);
  assert.equal(cfgModelSession.effectiveModel, "cfg-model-2");
  await cfgModelSession.prompt({ inputId: "cm1", kind: "initial", text: "hi" });
  await waitFor(() => ev.some((e) => e.type === "turn-end"));
  assert.match(ev.find((e) => e.type === "text-delta").text, /^echo:cfg-model-2:/);
  await cfgModelSession.close("done");
});

test("P2-4, P2-5, P2-6, P2-7, P2-8: redaction, command-change reset, LARKIN_ACP_ARGS, ultra effort, and relative path rules", () => {
  const root = makeTempDir("larkin-acp-p2-config-");
  const { script } = createMockAcpServer(root, "mock-acp-a");
  const { script: scriptB } = createMockAcpServer(root, "mock-acp-b");
  const APP = "cli_acpP201";
  fs.mkdirSync(path.join(root, "agents", APP), { recursive: true });
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-p2", mentionPolicy: "require", activeAgent: APP,
    agents: { [APP]: { runtime: "codex", model: "default" } },
  }, null, 2)}\n`, { mode: 0o600 });
  const env = { LARKIN_CONFIG_DIR: root, PATH: process.env.PATH };

  // P2-8: relative paths with separators are rejected in config/validation, canonicalized in CLI.
  assert.throws(() => assertValidAcpCommand("./mock-acp-a"), /不能使用相对路径/);
  assert.throws(
    () => configApi.mutateConfig(env, { kind: "set-agent-acp", agentId: APP, command: "./bin/mock-acp-a", args: [] }, { kind: "user" }),
    /不能使用相对路径/,
  );
  const cli = path.join(ROOT, "dist", "app", "agent-config.mjs");
  const relCli = spawnSync(process.execPath, [cli, "config", "acp", "set", "--agent", APP, "./bin/mock-acp-a", "--", "--token", "super-secret-xyz"], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  assert.equal(relCli.status, 0, relCli.stderr);
  const canonicalScript = fs.realpathSync(script);
  assert.equal(fs.realpathSync(JSON.parse(relCli.stdout).acp.command), canonicalScript);

  // P2-4: safeConfigView redacts raw acp.args for Agent authority while keeping full args for user/Dashboard.
  const cfg1 = configApi.loadConfig(env).config;
  const userView = configApi.safeConfigView(cfg1, APP);
  assert.equal(fs.realpathSync(userView.agents[0].acp.command), canonicalScript);
  assert.deepEqual(userView.agents[0].acp.args, ["--token", "super-secret-xyz"]);
  const agentView = configApi.safeConfigView(cfg1, APP, undefined, undefined, { redactAcpArgs: true });
  assert.equal(fs.realpathSync(agentView.agents[0].acp.command), canonicalScript);
  assert.equal(agentView.agents[0].acp.argCount, 2);
  assert.equal(agentView.agents[0].acp.args, undefined);
  assert.doesNotMatch(JSON.stringify(agentView), /super-secret-xyz/);

  // P2-7: ultra and other safe agent-reported effort values are accepted.
  configApi.mutateConfig(env, { kind: "set-agent-runtime", agentId: APP, runtime: "acp", model: "mock-model-a" }, { kind: "user" });
  configApi.mutateConfig(env, { kind: "set-agent-effort", agentId: APP, effort: "ultra" }, { kind: "user" });
  assert.equal(configApi.loadConfig(env).config.agents[APP].effort, "ultra");

  // P2-5: switching acp.command resets stale model and effort to default.
  configApi.mutateConfig(env, { kind: "set-agent-acp", agentId: APP, command: scriptB, args: [] }, { kind: "user" });
  const afterSwitch = configApi.loadConfig(env).config.agents[APP];
  assert.equal(afterSwitch.model, "default");
  assert.equal(afterSwitch.effort, undefined);

  // P2-6: LARKIN_ACP_ARGS parses strict JSON array and rejects shell strings; setup --runtime acp gives clear first-setup guidance.
  assert.deepEqual(parseAcpArgsEnv('["acp", "--stdio"]'), ["acp", "--stdio"]);
  assert.throws(() => parseAcpArgsEnv("acp --stdio"), /JSON 字符串数组/);
  const setupRes = spawnSync(process.execPath, [path.join(ROOT, "dist", "app", "setup.mjs"), "--runtime", "acp"], {
    env: { ...process.env, LARKIN_CONFIG_DIR: root, LARKIN_ACP_COMMAND: "" },
    encoding: "utf8",
  });
  assert.notEqual(setupRes.status, 0);
  assert.match(setupRes.stderr, /LARKIN_ACP_COMMAND/);
});

test.skipIf(process.platform === "win32")("P2-9: terminating an ACP wrapper script also terminates grandchildren that ignore stdin EOF", { timeout: 15_000 }, async () => {
  const root = makeTempDir("larkin-acp-pgroup-");
  const { script, workspace } = createMockAcpServer(root);
  const sleeperPidFile = path.join(root, "sleeper.pid");
  const wrapper = path.join(root, "bin", "wrapper-acp");
  fs.writeFileSync(wrapper, `#!/bin/sh
sleep 30 </dev/null >/dev/null 2>&1 &
echo $! > "${sleeperPidFile}"
exec "${script}" "$@"
`, { mode: 0o755 });

  const env = { PATH: process.env.PATH };
  const session = await createAcpRuntimeAdapter("acp", { env, commandOverride: wrapper, killGraceMs: 200 }).createSession({
    agentId: "cli_pgroup",
    workspaceDir: workspace,
    standingPrompt: { version: "v1", content: "", hash: "h" },
    env,
  });
  activeSessions.push(session);
  await waitFor(() => session.sessionId !== null && fs.existsSync(sleeperPidFile));
  const sleeperPid = Number(fs.readFileSync(sleeperPidFile, "utf8").trim());
  assert.ok(Number.isInteger(sleeperPid) && sleeperPid > 0);
  assert.equal(isPidAlive(sleeperPid), true);

  await session.close("cleanup");
  await waitFor(() => !isPidAlive(sleeperPid), 4_000);
  assert.equal(isPidAlive(sleeperPid), false, "process-group termination must clean up grandchild processes");
});
