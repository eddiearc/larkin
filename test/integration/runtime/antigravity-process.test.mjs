import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { createNativeRuntimeAdapter } from "../../../dist/runtime/runtime-adapters.mjs";

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const FAKE_AGY = String.raw`
const fs = require("node:fs");
const log = (entry) => fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(entry) + "\n");
const args = process.argv.slice(2);
log({ args, cwd: process.cwd() });
if (args[0] === "--version") { console.log("agy 1.5.22-fake"); process.exit(0); }
if (args[0] === "models") {
  console.log([
    "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
    "gemini-4-neon-high             Gemini 4 Neon (High)",
    "gemini-4-neon-medium           Gemini 4 Neon (Medium) (default)",
    "gemini-4-neon-low              Gemini 4 Neon (Low)",
    "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
  ].join("\n"));
  process.exit(0);
}
if (args[0] !== "acp") process.exit(2);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const sessionId = "agy-acp-session-1";
let activePromptId = null;
let pendingTimer = null;
let buffer = "";
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    log({ received: message });
    if (message.method === "initialize") {
      send({
        id: message.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, load: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      });
    } else if (message.method === "session/new") {
      send({ id: message.id, result: { sessionId, models: { currentModelId: "gemini-4-neon-medium", availableModels: [] } } });
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 1024, size: 1048576 } } });
    } else if (message.method === "session/set_model") {
      send({ id: message.id, result: {} });
    } else if (message.method === "session/prompt") {
      const text = (message.params?.prompt || []).map((part) => part.text || "").join("");
      if (activePromptId !== null) {
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
        send({ id: activePromptId, result: { stopReason: "end_turn" } });
        activePromptId = message.id;
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" } } });
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "收到：" + text } } } });
        send({ id: message.id, result: { stopReason: "end_turn" } });
        activePromptId = null;
      } else {
        activePromptId = message.id;
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call_1", name: "run_command", kind: "execute", status: "in_progress", title: "echo ok", rawInput: { CommandLine: "echo ok" } } } });
        pendingTimer = setTimeout(() => {
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" } } });
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "收到：" + text } } } });
          send({ id: message.id, result: { stopReason: "end_turn" } });
          activePromptId = null;
        }, 500);
      }
    }
  }
});
`;

function fakeAgyInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-agy-"));
  roots.push(root);
  const bin = path.join(root, "bin", "agy");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!${process.execPath}\n${FAKE_AGY}`, { mode: 0o755 });
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  return { root, bin, workspace, log: path.join(root, "agy.log") };
}

const readLog = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("an Antigravity Agent probes, cleans legacy rules, selects model via ACP, and handles mid-turn busyInput", { timeout: 20_000 }, async () => {
  const { root, bin, workspace, log } = fakeAgyInstall();
  const legacyRule = path.join(workspace, ".agents", "rules", "larkin-standing-prompt.md");
  fs.mkdirSync(path.dirname(legacyRule), { recursive: true });
  fs.writeFileSync(legacyRule, "legacy rule", { mode: 0o600 });

  const env = { LARKIN_ANTIGRAVITY_COMMAND: bin, FAKE_AGY_LOG: log };
  const adapter = createNativeRuntimeAdapter("antigravity", { env });
  const readiness = await adapter.probe({ agentId: "cli_agy", workspaceDir: workspace, stateDir: path.join(root, "state"), env });
  assert.equal(readiness.state, "ready");
  assert.equal(readiness.executable, bin);
  assert.equal(readiness.version, "agy 1.5.22-fake");

  const session = await adapter.createSession({
    agentId: "cli_agy",
    workspaceDir: workspace,
    stateDir: path.join(root, "state"),
    env,
    standingPrompt: { version: "v-test", content: "Larkin standing prompt body", hash: "h" },
    model: "gemini-4-neon-medium",
    reasoningEffort: "high",
  });
  const events = [];
  let resolveTurnEnd;
  const turnEnded = new Promise((resolve) => { resolveTurnEnd = resolve; });
  session.subscribe((event) => {
    events.push(event);
    if (event.type === "turn-end") resolveTurnEnd();
  });

  while (!session.sessionId) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(legacyRule), false, "legacy stream-json standing prompt rule must be removed");
  assert.equal(session.effectiveModel, "gemini-4-neon-high");
  assert.deepEqual(await session.getContextUsage(), { tokens: 1024, contextWindow: 1048576 });

  assert.deepEqual(await session.prompt({ inputId: "i1", kind: "initial", text: "你好" }), { status: "accepted", inputId: "i1" });
  while (!events.some((event) => event.type === "activity" && event.activity === "tool")) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(await session.busyInput({ inputId: "i2", kind: "inbox_update", text: "补充一句" }), { status: "accepted", inputId: "i2" });
  await turnEnded;
  await session.close("test done");

  const entries = readLog(log);
  const launch = entries.find((entry) => entry.args?.[0] === "acp");
  assert.deepEqual(launch.args, ["acp", "--dangerously-skip-permissions"]);
  assert.equal(fs.realpathSync(launch.cwd), fs.realpathSync(workspace));
  const sessionNew = entries.find((entry) => entry.received?.method === "session/new")?.received;
  assert.equal(sessionNew.params._meta.antigravity.systemPrompt.append, "Larkin standing prompt body");
  const setModel = entries.find((entry) => entry.received?.method === "session/set_model")?.received;
  assert.deepEqual(setModel.params, { sessionId: "agy-acp-session-1", modelId: "gemini-4-neon-high" });

  assert.equal(session.sessionId, "agy-acp-session-1");
  assert.deepEqual(events.filter((event) => event.type === "text-delta").map((event) => event.text), ["收到：补充一句"]);
  assert.equal(events.filter((event) => event.type === "tool-result" && event.ok).length, 1);
});

test("a missing agy binary is reported as not installed with the install hint", async () => {
  const { root, workspace } = fakeAgyInstall();
  const env = { LARKIN_ANTIGRAVITY_COMMAND: path.join(root, "bin", "no-such-agy") };
  const readiness = await createNativeRuntimeAdapter("antigravity", { env }).probe({ agentId: "cli_agy", workspaceDir: workspace, env });
  assert.equal(readiness.state, "missing");
  assert.match(readiness.nextAction, /agy.*LARKIN_ANTIGRAVITY_COMMAND/);
});
