import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const APP = "cli_dashboardDirectoryA1";
const CONTROLLER = pathToFileURL(path.join(ROOT, "dist/dashboard/dashboard-config-controller.mjs")).href;
const CONFIG = pathToFileURL(path.join(ROOT, "dist/platform/config.mjs")).href;
const testManagedCli = (agent, env) => ({ command: { command: "/test/official-lark-cli", argsPrefix: [], version: "1.0.80" },
  env: { ...env, LARK_CHANNEL: "1", LARK_CHANNEL_CONFIG: path.join(agent.stateDir, "lark-channel-source", "config.json"),
    LARKSUITE_CLI_CONFIG_DIR: agent.larkConfigDir } });

function deferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-dashboard-directory-"));
  fs.chmodSync(root, 0o700);
  const env = { ...process.env, LARKIN_CONFIG_DIR: root };
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4,
    serverId: "server-dashboard-directory",
    mentionPolicy: "require",
    activeAgent: APP,
    agents: {
      [APP]: {
        runtime: "pi",
        model: "default",
        chatMentionPolicies: { oc_explicit: "free" },
        createdAt: "2026-07-24T00:00:00.000Z",
      },
    },
  })}\n`, { mode: 0o600 });
  const state = path.join(root, "state", "agents", APP);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, "feishu-map.json"), JSON.stringify({
    "#仅在本地出现的群": "oc_local_only",
  }), { mode: 0o600 });
  return { root, env };
}

function captureResponse() {
  let status = 0;
  let body = "";
  return {
    res: {
      writeHead(value) { status = value; },
      end(value = "") { body += String(value); },
    },
    value() { return { status, body: body ? JSON.parse(body) : null }; },
  };
}

async function get(controller, pathname, headers = { host: "localhost:9996", "x-larkin-csrf": "test" }) {
  const response = captureResponse();
  const handled = await controller.handle({ method: "GET", headers }, response.res, new URL(pathname, "http://localhost"));
  return { handled, ...response.value() };
}

async function patch(controller, body, pathname = "/api/config", headers = {}) {
  const request = Readable.from([JSON.stringify(body)]);
  request.method = "PATCH";
  request.headers = {
    host: "localhost:9996",
    origin: "http://localhost:9996",
    "content-type": "application/json",
    "x-larkin-csrf": "test",
    ...headers,
  };
  const response = captureResponse();
  const handled = await controller.handle(request, response.res, new URL(pathname, "http://localhost"));
  return { handled, ...response.value() };
}

test("dashboard config lists only explicit chat policies, resolves a missing local alias, and drops the row after inherit", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?explicit=${Date.now()}`);
  const { mutateConfig } = await import(CONFIG);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const resolutions = [];
  const chatDirectoryResolver = {
    async resolve(input) {
      resolutions.push(input);
      return { oc_explicit: "远端解析群名" };
    },
  };
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, chatDirectoryResolver });

  const before = await get(controller, `/api/config?agent=${APP}`);
  assert.equal(before.handled, true);
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.agents[0].knownChats.map(({ chatId, displayName }) => ({ chatId, displayName })), [
    { chatId: "oc_explicit", displayName: "远端解析群名" },
  ], "local conversation aliases are not configuration rows; the injected directory resolves the explicit row");
  assert.equal(resolutions.length, 1);
  assert.deepEqual(resolutions[0].chatIds, ["oc_explicit"]);

  mutateConfig(f.env, { kind: "set-chat-mention", agentId: APP, chatId: "oc_explicit", value: "inherit" }, { kind: "user" });
  const after = await get(controller, `/api/config?agent=${APP}`);
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.agents[0].knownChats, [], "inherit removes the persisted override and therefore the Dashboard row");
});

test("GET /api/config?chats=0 returns the global values without looking up any group name", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?nochats=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const resolutions = [];
  const chatDirectoryResolver = { async resolve(input) { resolutions.push(input); return {}; } };
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, chatDirectoryResolver });

  const response = await get(controller, "/api/config?chats=0");
  assert.equal(response.status, 200);
  assert.ok(response.body.mentionPolicy && response.body.agents.length > 0);
  assert.equal(response.body.agents[0].knownChats, undefined);
  assert.equal(resolutions.length, 0, "the global settings sheet must not wait on Feishu group lookups");
});

test("group names resolved once are saved and answer later reads without waiting on Feishu", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?saved-names=${Date.now()}`);
  const { mutateConfig } = await import(CONFIG);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const namesFile = path.join(f.root, "state", "agents", APP, "chat-names.json");
  let next = () => Promise.resolve({ oc_explicit: "第一次查到的群名" });
  const calls = [];
  const chatDirectoryResolver = { resolve(input) { calls.push(input.chatIds); return next(); } };
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, chatDirectoryResolver });
  const names = (response) => Object.fromEntries(response.body.agents[0].knownChats.map(({ chatId, displayName }) => [chatId, displayName]));

  assert.deepEqual(names(await get(controller, `/api/config?agent=${APP}`)), { oc_explicit: "第一次查到的群名" });
  assert.deepEqual(JSON.parse(fs.readFileSync(namesFile, "utf8")), { oc_explicit: "第一次查到的群名" });
  assert.equal((fs.statSync(namesFile).mode & 0o777), 0o600);

  const refresh = deferred();
  next = () => refresh.promise;
  assert.deepEqual(names(await get(controller, `/api/config?agent=${APP}`)), { oc_explicit: "第一次查到的群名" },
    "a saved name answers while the Feishu refresh is still pending");
  refresh.resolve({ oc_explicit: "改名后的群名" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(fs.readFileSync(namesFile, "utf8")), { oc_explicit: "改名后的群名" }, "the background refresh updates the saved name");

  mutateConfig(f.env, { kind: "set-chat-mention", agentId: APP, chatId: "oc_new", value: "require" }, { kind: "user" });
  next = () => Promise.resolve({ oc_explicit: "改名后的群名", oc_new: "新群" });
  assert.deepEqual(names(await get(controller, `/api/config?agent=${APP}`)), { oc_explicit: "改名后的群名", oc_new: "新群" },
    "a group never resolved before waits for Feishu once");
  assert.equal(calls.length, 3);
});

test("dashboard chat lookup reuses the managed Agent environment that scrubs foreign CLI homes", async () => {
  const workspace = await import(pathToFileURL(path.join(ROOT, "dist/app/agent-lark-cli-workspace.mjs")).href);
  const agent = { agentId: APP, stateDir: "/safe/state", larkConfigDir: "/safe/lark-cli" };
  const env = workspace.managedLarkCliEnv(agent, { OPENCLAW_HOME: "/foreign/openclaw", HERMES_HOME: "/foreign/hermes" });
  assert.equal(Object.hasOwn(env, "OPENCLAW_HOME"), false);
  assert.equal(Object.hasOwn(env, "HERMES_HOME"), false);
  assert.equal(env.LARK_CHANNEL_CONFIG, "/safe/state/lark-channel-source/config.json");
  const source = fs.readFileSync(path.join(ROOT, "src/dashboard/dashboard-config-controller.ts"), "utf8");
  assert.match(source, /managedOfficialLarkCli/);
  assert.doesNotMatch(source, /env:\s*\{\s*\.\.\.process\.env,\s*LARK_CHANNEL/);
});

test("chat directory resolver uses list then get fallback with five-minute TTL and concurrent request dedupe", async () => {
  const module = await import(`${CONTROLLER}?chat-cache=${Date.now()}`);
  assert.equal(typeof module.createChatDirectoryResolver, "function", "dashboard controller must export the injectable chat directory resolver factory");
  let now = 1_000;
  const calls = [];
  const resolver = module.createChatDirectoryResolver({
    managedCli: testManagedCli,
    now: () => now,
    ttlMs: 5 * 60_000,
    async runLarkJson(call) {
      calls.push(call);
      await Promise.resolve();
      if (call.args.includes("+chat-list")) return { ok: true, data: { chats: [{ chat_id: "oc_listed", name: "  列表\u0000群名  " }] } };
      return { ok: true, data: { chat_id: "oc_fallback", name: "  单群\n回退名  " } };
    },
  });
  const input = { agentId: APP, profile: APP, configDir: "/canonical/lark-cli", chatIds: ["oc_listed", "oc_fallback"] };

  const [first, concurrent] = await Promise.all([resolver.resolve(input), resolver.resolve(input)]);
  assert.deepEqual(first, { oc_listed: "列表群名", oc_fallback: "单群 回退名" });
  assert.deepEqual(concurrent, first);
  assert.equal(calls.length, 2, "one list and one missing-id get serve concurrent callers");
  assert.deepEqual(calls[0].args, ["im", "+chat-list", "--as", "bot", "--page-size", "100", "--json"]);
  assert.deepEqual(calls[1].args, ["im", "chats", "get", "--chat-id", "oc_fallback", "--as", "bot", "--json"]);
  for (const call of calls) {
    assert.equal(call.env.LARKSUITE_CLI_CONFIG_DIR, input.configDir, "resolver pins the canonical profile config directory");
    assert.equal(call.env.LARK_CHANNEL, "1");
    assert.equal(call.env.LARK_CHANNEL_CONFIG, "/canonical/lark-channel-source/config.json");
    assert.equal(call.timeout, 15_000);
    assert.ok(call.maxBuffer >= 256 * 1024 && call.maxBuffer <= 4 * 1024 * 1024, "resolver bounds lark-cli output");
  }

  now += 5 * 60_000 - 1;
  assert.deepEqual(await resolver.resolve(input), first);
  assert.equal(calls.length, 2, "cache remains valid immediately before five minutes");
  now += 2;
  assert.deepEqual(await resolver.resolve(input), first);
  assert.equal(calls.length, 4, "expired directory data is refreshed through list + get fallback");

  await resolver.resolve({ ...input, agentId: "cli_dashboardDirectoryB2", profile: "cli_dashboardDirectoryB2" });
  assert.equal(calls.length, 6, "cache entries are isolated by Agent/profile even for identical chat ids");
});

test("chat directory clears rejected in-flight work, retries, and bounds stale fallback", async () => {
  const module = await import(`${CONTROLLER}?chat-failure=${Date.now()}`);
  assert.equal(typeof module.createChatDirectoryResolver, "function");
  let now = 10_000;
  let mode = "success";
  let calls = 0;
  const resolver = module.createChatDirectoryResolver({
    managedCli: testManagedCli,
    now: () => now,
    ttlMs: 5 * 60_000,
    maxStaleMs: 60_000,
    async runLarkJson(call) {
      calls += 1;
      if (mode === "failure") throw new Error("directory unavailable");
      if (call.args.includes("+chat-list")) return { ok: true, data: { chats: [{ chat_id: "oc_retry", name: "可重试群" }] } };
      return { ok: false };
    },
  });
  const input = { agentId: APP, profile: APP, configDir: "/canonical/lark-cli", chatIds: ["oc_retry"] };
  assert.deepEqual(await resolver.resolve(input), { oc_retry: "可重试群" });
  assert.equal(calls, 1);

  now += 5 * 60_000 + 1;
  mode = "failure";
  assert.deepEqual(await resolver.resolve(input), { oc_retry: "可重试群" }, "a refresh failure may use bounded stale data");
  const afterFirstFailure = calls;
  mode = "success";
  assert.deepEqual(await resolver.resolve(input), { oc_retry: "可重试群" }, "rejected in-flight state is cleared so the next call retries");
  assert.ok(calls > afterFirstFailure);

  now += 5 * 60_000 + 60_001;
  mode = "failure";
  await assert.rejects(() => resolver.resolve(input), /directory unavailable/, "stale names are not served past maxStaleMs");
});

test("chat directory preserves successful names when another explicit group is deleted or inaccessible", async () => {
  const module = await import(`${CONTROLLER}?chat-partial=${Date.now()}`);
  const resolver = module.createChatDirectoryResolver({
    managedCli: testManagedCli,
    async runLarkJson(call) {
      if (call.args.includes("+chat-list")) return { data: { chats: [{ chat_id: "oc_valid", name: "有效群" }] } };
      if (call.args.includes("oc_deleted")) throw new Error("not found");
      return { data: { name: "回退群" } };
    },
  });
  assert.deepEqual(await resolver.resolve({
    agentId: APP,
    profile: APP,
    configDir: "/canonical/lark-cli",
    chatIds: ["oc_valid", "oc_deleted"],
  }), { oc_valid: "有效群" });
});

test("chat directory treats exit-zero ok:false envelopes as failures and preserves bounded stale names", async () => {
  const module = await import(`${CONTROLLER}?chat-envelope=${Date.now()}`);
  let now = 5_000;
  let failedEnvelope = false;
  const resolver = module.createChatDirectoryResolver({
    managedCli: testManagedCli,
    now: () => now,
    async runLarkJson(call) {
      if (failedEnvelope) return { ok: false, error: { message: "not authorized" } };
      return call.args.includes("+chat-list")
        ? { ok: true, data: { chats: [{ chat_id: "oc_valid", name: "有效群" }] } }
        : { ok: true, data: { name: "有效群" } };
    },
  });
  const input = { agentId: APP, profile: APP, configDir: "/canonical/lark-cli", chatIds: ["oc_valid"] };
  assert.deepEqual(await resolver.resolve(input), { oc_valid: "有效群" });
  now += 5 * 60_000 + 1;
  failedEnvelope = true;
  assert.deepEqual(await resolver.resolve(input), { oc_valid: "有效群" }, "ok:false refreshes must use bounded stale data instead of caching an empty result");
  failedEnvelope = false;
  assert.deepEqual(await resolver.resolve(input), { oc_valid: "有效群" }, "the next request retries after the failed envelope");
});

test("chat directory falls back to isolated per-group reads when chat-list is unavailable", async () => {
  const module = await import(`${CONTROLLER}?chat-list-fallback=${Date.now()}`);
  const resolver = module.createChatDirectoryResolver({
    managedCli: testManagedCli,
    async runLarkJson(call) {
      if (call.args.includes("+chat-list")) throw new Error("list unavailable");
      if (call.args.includes("oc_one")) return { data: { name: "单群回退" } };
      throw new Error("not found");
    },
  });
  assert.deepEqual(await resolver.resolve({
    agentId: APP,
    profile: APP,
    configDir: "/canonical/lark-cli",
    chatIds: ["oc_one", "oc_deleted"],
  }), { oc_one: "单群回退" });
});

test("chat directory bounds expired or superseded cache keys instead of retaining them indefinitely", async () => {
  const module = await import(`${CONTROLLER}?chat-bound=${Date.now()}`);
  let calls = 0;
  const resolver = module.createChatDirectoryResolver({
    managedCli: testManagedCli,
    ttlMs: 60 * 60_000,
    async runLarkJson(call) {
      calls += 1;
      const chatId = call.args.at(-2);
      return call.args.includes("+chat-list")
        ? { data: { chats: [{ chat_id: `oc_${calls}`, name: `群 ${calls}` }] } }
        : { data: { chat_id: chatId, name: `群 ${calls}` } };
    },
  });
  const input = (index) => ({ agentId: `cli_cache${index}`, profile: `cli_cache${index}`, configDir: "/canonical/lark-cli", chatIds: [`oc_${index}`] });
  for (let index = 1; index <= 129; index += 1) await resolver.resolve(input(index));
  const before = calls;
  await resolver.resolve(input(1));
  assert.ok(calls > before, "the oldest cache key is evicted once the bounded cache is full");
});

test("explicit groups survive directory failure with a null display name", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?chat-fallback=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    chatDirectoryResolver: { async resolve() { throw new Error("directory unavailable"); } },
  });
  const response = await get(controller, `/api/config?agent=${APP}`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.agents[0].knownChats.map(({ chatId, displayName }) => ({ chatId, displayName })), [
    { chatId: "oc_explicit", displayName: null },
  ]);
});

test("Pi model directory reuses discoverPiModelCatalog and caches default plus authenticated models for five minutes", async () => {
  const module = await import(`${CONTROLLER}?pi-cache=${Date.now()}`);
  assert.equal(typeof module.createPiModelDirectoryResolver, "function", "dashboard controller must export the Pi model directory resolver factory");
  let now = 2_000;
  const calls = [];
  const discoverPiModelCatalog = async (options) => {
    calls.push(options);
    await Promise.resolve();
    return {
      models: [{
        id: "anthropic/claude-sonnet-4-5",
        label: "Claude Sonnet 4.5 · anthropic",
        contextWindow: 200_000,
        supportedReasoningEfforts: ["off", "low", "high"],
        verified: "launchable",
      }],
      effectiveModel: "anthropic/claude-sonnet-4-5",
      effectiveThinkingLevel: "high",
      defaultSource: "settings",
      diagnostics: [],
      services: {},
    };
  };
  const resolver = module.createPiModelDirectoryResolver({ discoverPiModelCatalog, now: () => now, ttlMs: 5 * 60_000 });
  const input = { agentId: APP, cwd: "/tmp/pi-workspace" };

  const [first, concurrent] = await Promise.all([resolver.resolve(input), resolver.resolve(input)]);
  assert.deepEqual(first.map(({ id }) => id), ["default", "anthropic/claude-sonnet-4-5"]);
  assert.equal(first[0].label, "default: anthropic/claude-sonnet-4-5");
  assert.equal(first[1].contextWindow, 200_000);
  assert.equal(Object.hasOwn(first[0], "supportedReasoningEfforts"), false);
  assert.equal(Object.hasOwn(first[0], "defaultReasoningEffort"), false);
  assert.deepEqual(concurrent, first);
  assert.equal(calls.length, 1, "concurrent Pi model requests share one official discovery");
  assert.deepEqual(calls[0], { cwd: input.cwd });

  now += 5 * 60_000 - 1;
  await resolver.resolve(input);
  assert.equal(calls.length, 1);
  now += 2;
  await resolver.resolve(input);
  assert.equal(calls.length, 2, "Pi catalog refreshes after the five-minute TTL");
});

test("Pi model directory negative-caches discovery failures and retries after the short TTL", async () => {
  const module = await import(`${CONTROLLER}?pi-negative-cache=${Date.now()}`);
  let now = 5_000;
  let calls = 0;
  const resolver = module.createPiModelDirectoryResolver({
    async discoverPiModelCatalog() {
      calls += 1;
      throw new Error("fixture auth detail must stay internal");
    },
    now: () => now,
    negativeTtlMs: 30_000,
  });
  const input = { agentId: APP, cwd: "/tmp/pi-negative" };

  await assert.rejects(resolver.resolve(input), /fixture auth detail/);
  await assert.rejects(resolver.resolve(input), /Pi model catalog unavailable/);
  assert.equal(calls, 1, "3s status polling must not repeat failed discovery within the negative TTL");

  now += 30_001;
  await assert.rejects(resolver.resolve(input), /fixture auth detail/);
  assert.equal(calls, 2, "catalog discovery retries after the bounded negative TTL");
});

test("GET /api/models/pi returns default plus authenticated models through the injected resolver", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?pi-endpoint=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const calls = [];
  const models = [
    { id: "default", label: "default: openai/gpt-5.2" },
    { id: "openai/gpt-5.2", label: "GPT-5.2 · openai", supportedReasoningEfforts: ["off", "high"] },
  ];
  const piModelDirectoryResolver = { async resolve(input) { calls.push(input); return models; } };
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, piModelDirectoryResolver });

  const response = await get(controller, `/api/models/pi?agent=${APP}`);
  assert.equal(response.handled, true);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.models, models);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentId, APP);
  assert.equal(calls[0].agentDir, undefined);
  assert.equal(calls[0].command, process.env.LARKIN_PI_COMMAND || "pi");
  assert.deepEqual(calls[0].commandArgs, []);
  assert.equal(calls[0].commandArgs?.includes("pi-rpc") ?? false, false);
});

function writePiAgents(root, agents) {
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4,
    serverId: "server-dashboard-directory",
    mentionPolicy: "require",
    activeAgent: Object.keys(agents)[0],
    agents,
  })}\n`, { mode: 0o600 });
}

test("GET /api/config lists four runtimes and /api/models/builtin-pi is unhandled", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?pi-owned=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const first = "cli_dashboardPiA1";
  const second = "cli_dashboardPiB2";
  writePiAgents(f.root, {
    [first]: { runtime: "pi", model: "default", createdAt: "2026-07-24T00:00:00.000Z" },
    [second]: { runtime: "pi", model: "default", createdAt: "2026-07-24T00:00:00.000Z" },
  });
  const decoy = path.join(f.root, "decoy-host-pi");
  const calls = [];
  const models = [
    { id: "default", label: "default: owned/model" },
    { id: "owned/model", label: "Owned", supportedReasoningEfforts: ["off"] },
  ];
  const piModelDirectoryResolver = { async resolve(input) { calls.push(input); return models; } };

  for (const decoyDir of [decoy, undefined]) {
    const env = { ...f.env };
    if (decoyDir) env.PI_CODING_AGENT_DIR = decoyDir;
    else delete env.PI_CODING_AGENT_DIR;
    const controller = createDashboardConfigController({ csrfCapability: "test", env, piModelDirectoryResolver });
    const projected = await get(controller, `/api/config?agent=${first}`);
    assert.equal(projected.status, 200);
    assert.equal(projected.body.agents[0].runtime, "pi");
    assert.equal(projected.body.agents[0].runtimeOption, "pi");
    assert.deepEqual(projected.body.runtimeOptions, ["codex", "claude", "pi", "cursor", "antigravity", "orca", "acp"]);
    assert.equal(Object.hasOwn(projected.body.runtimeModels, "builtin-pi"), false);
    assert.ok(Object.hasOwn(projected.body.runtimeModels, "pi"));
    calls.length = 0;
    const listed = await get(controller, `/api/models/pi?agent=${first}`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.handled, true);
    assert.equal(calls[0].agentDir, undefined);
    assert.notEqual(calls[0].agentDir, decoy);
    assert.equal(calls[0].commandArgs.includes("pi-rpc"), false, "pi catalog must use the external pi executable");

    calls.length = 0;
    const removed = await get(controller, `/api/models/builtin-pi?agent=${first}`);
    assert.equal(removed.handled, false, "builtin-pi model directory must be an unknown route");
    assert.equal(calls.length, 0);

    calls.length = 0;
    const saved = await patch(controller, { operation: "set-agent-model", agentId: second, model: "owned/model" });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(calls[0].agentDir, undefined);

    const rejected = await patch(controller, { operation: "set-agent-model", agentId: second, model: "host-only/decoy" });
    assert.equal(rejected.status, 400);
  }
});

test("Pi model directory cache key isolates distinct catalog command specs", async () => {
  const module = await import(`${CONTROLLER}?pi-engine-cache=${Date.now()}`);
  const calls = [];
  const resolver = module.createPiModelDirectoryResolver({
    async discoverPiModelCatalog(options) {
      calls.push(options);
      return {
        models: [{ id: "owned/model", label: "Owned", supportedReasoningEfforts: ["off"], verified: "launchable" }],
        effectiveModel: "owned/model",
        effectiveThinkingLevel: "off",
        defaultSource: "settings",
        diagnostics: [],
      };
    },
  });
  const shared = { agentId: APP, cwd: "/tmp/pi-workspace" };
  await resolver.resolve({ ...shared, command: "/bin/bun", commandArgs: ["entry", "__internal", "pi-rpc"] });
  await resolver.resolve({ ...shared, command: "pi", commandArgs: [] });
  assert.equal(calls.length, 2, "distinct catalog commands must not share a cache entry");
  assert.deepEqual(calls[0].commandArgs, ["entry", "__internal", "pi-rpc"]);
  assert.deepEqual(calls[1].commandArgs, []);
});

test("Codex model directory reuses app-server model/list with five-minute caching and dedupe", async () => {
  const module = await import(`${CONTROLLER}?codex-cache=${Date.now()}`);
  assert.equal(typeof module.createCodexModelDirectoryResolver, "function");
  let now = 4_000;
  const calls = [];
  const discoverCodexModelCatalog = async (options) => {
    calls.push(options);
    await Promise.resolve();
    return { effectiveModel: "gpt-5.4-mini", models: [{ id: "gpt-5.4-mini", label: "GPT-5.4-Mini", supportedReasoningEfforts: ["low", "medium"], defaultReasoningEffort: "medium", supportsFast: true }] };
  };
  const resolver = module.createCodexModelDirectoryResolver({ discoverCodexModelCatalog, now: () => now, ttlMs: 5 * 60_000 });
  const input = { agentId: APP, cwd: "/tmp/codex-workspace", env: { CODEX_HOME: "/tmp/codex-home" } };

  const [first, concurrent] = await Promise.all([resolver.resolve(input), resolver.resolve(input)]);
  assert.deepEqual(first.map(({ id }) => id), ["default", "gpt-5.4-mini"]);
  assert.deepEqual(first.map(({ supportsFast }) => supportsFast), [true, true], "default inherits the effective model's Fast support");
  assert.equal(first[0].label, "default: gpt-5.4-mini");
  assert.equal(Object.hasOwn(first[0], "supportedReasoningEfforts"), false);
  assert.equal(Object.hasOwn(first[0], "defaultReasoningEffort"), false);
  assert.deepEqual(concurrent, first);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { cwd: input.cwd, env: input.env });
  now += 5 * 60_000 - 1;
  await resolver.resolve(input);
  assert.equal(calls.length, 1);
  now += 2;
  await resolver.resolve(input);
  assert.equal(calls.length, 2);
});

test("GET /api/models/codex returns the current Codex CLI catalog through the protected model boundary", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?codex-endpoint=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const calls = [];
  const models = [{ id: "default", label: "default: gpt-5.4-mini" }, { id: "gpt-5.4-mini", label: "GPT-5.4-Mini" }];
  const codexModelDirectoryResolver = { async resolve(input) { calls.push(input); return models; } };
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, codexModelDirectoryResolver });

  const response = await get(controller, `/api/models/codex?agent=${APP}`);
  assert.equal(response.handled, true);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.models, models);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentId, APP);
});

test("Claude model directory reuses list_models control with five-minute caching and local default resolution", async () => {
  const module = await import(`${CONTROLLER}?claude-cache=${Date.now()}`);
  assert.equal(typeof module.createClaudeModelDirectoryResolver, "function");
  let now = 6_000;
  const calls = [];
  const discoverClaudeModelCatalog = async (options) => {
    calls.push(options);
    await Promise.resolve();
    return {
      effectiveModel: "claude-opus-4-8[1m]",
      defaultSupportedReasoningEfforts: ["low", "medium", "high"],
      models: [{ id: "opus[1m]", label: "Opus", supportedReasoningEfforts: ["low", "medium", "high"] }],
    };
  };
  const resolver = module.createClaudeModelDirectoryResolver({ discoverClaudeModelCatalog, now: () => now, ttlMs: 5 * 60_000 });
  const input = { agentId: APP, cwd: "/tmp/claude-workspace", env: { CLAUDE_CONFIG_DIR: "/tmp/claude-home" } };
  const [first, concurrent] = await Promise.all([resolver.resolve(input), resolver.resolve(input)]);
  assert.deepEqual(first.map(({ id }) => id), ["default", "opus[1m]"]);
  assert.equal(first[0].label, "default: claude-opus-4-8[1m]");
  assert.equal(Object.hasOwn(first[0], "supportedReasoningEfforts"), false);
  assert.deepEqual(concurrent, first);
  assert.equal(calls.length, 1);
  now += 5 * 60_000 + 1;
  await resolver.resolve(input);
  assert.equal(calls.length, 2);
});

test("GET /api/models/claude returns the current Claude control catalog", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?claude-endpoint=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const models = [{ id: "default", label: "default: claude-opus-4-8[1m]" }, { id: "sonnet", label: "Sonnet" }];
  const claudeModelDirectoryResolver = { async resolve() { return models; } };
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, claudeModelDirectoryResolver });
  const response = await get(controller, `/api/models/claude?agent=${APP}`);
  assert.equal(response.handled, true);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.models, models);
});

test("GET /api/models/cursor returns the current Cursor catalog and a listed model can be saved", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?cursor-endpoint=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const calls = [];
  const models = [{ id: "default", label: "default: auto" }, { id: "claude-opus-4-8[context=1m,effort=high]", label: "Claude Opus 4.8 1M High" }];
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    probeRuntimeReadiness: async ({ runtime }) => ({ runtime, state: "ready" }),
    cursorModelDirectoryResolver: { async resolve(input) { calls.push(input); return models; } },
  });
  const response = await get(controller, `/api/models/cursor?agent=${APP}`);
  assert.equal(response.handled, true);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.models, models);
  assert.equal(calls[0].agentId, APP);

  const saved = await patch(controller, { operation: "set-agent-runtime", agentId: APP, runtime: "cursor", model: models[1].id });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const reloaded = await get(controller, `/api/config?agent=${APP}`);
  assert.deepEqual(
    { runtime: reloaded.body.agents[0].runtimeOption, model: reloaded.body.agents[0].model },
    { runtime: "cursor", model: models[1].id },
  );
});

test("every runtime the Dashboard offers has a model directory endpoint", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?every-endpoint=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const resolver = (runtime) => ({ async resolve() { return [{ id: "default", label: `default: ${runtime}` }]; } });
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    piModelDirectoryResolver: resolver("pi"),
    codexModelDirectoryResolver: resolver("codex"),
    claudeModelDirectoryResolver: resolver("claude"),
    cursorModelDirectoryResolver: resolver("cursor"),
    antigravityModelDirectoryResolver: resolver("antigravity"),
    acpModelDirectoryResolver: resolver("acp"),
  });
  const { runtimeOptions } = (await get(controller, `/api/config?agent=${APP}`)).body;
  for (const runtime of runtimeOptions) {
    const response = await get(controller, `/api/models/${runtime}?agent=${APP}`);
    assert.equal(response.handled, true, runtime);
    // Orca has no local catalog to discover: the bot chooses its model inside Orca.
    assert.deepEqual(response.body.models, runtime === "orca"
      ? [{ id: "default", label: "default (Orca bot setting)", verified: "dynamic" }]
      : [{ id: "default", label: `default: ${runtime}` }]);
  }
});

for (const runtimeCase of [
  { runtime: "codex", model: "gpt-evaluator-dynamic-1", effort: "high" },
  { runtime: "claude", model: "claude-evaluator-9", effort: "medium" },
  { runtime: "antigravity", model: "gemini-4-neon-medium", effort: "xhigh" },
]) {
  test(`dynamic ${runtimeCase.runtime} directory choices survive Dashboard PATCH and controller reload`, async () => {
    const { createDashboardConfigController } = await import(`${CONTROLLER}?dynamic-persist=${runtimeCase.runtime}-${Date.now()}`);
    const f = fixture();
    onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
    const models = [
      { id: "default", label: `default: ${runtimeCase.model}` },
      { id: runtimeCase.model, label: "Dynamic evaluator model", supportedReasoningEfforts: [runtimeCase.effort] },
    ];
    const options = {
      csrfCapability: "test",
      env: f.env,
      probeRuntimeReadiness: async ({ runtime }) => ({ runtime, state: "ready" }),
      codexModelDirectoryResolver: { async resolve() { return runtimeCase.runtime === "codex" ? models : []; } },
      claudeModelDirectoryResolver: { async resolve() { return runtimeCase.runtime === "claude" ? models : []; } },
      antigravityModelDirectoryResolver: { async resolve() { return runtimeCase.runtime === "antigravity" ? models : []; } },
    };
    const controller = createDashboardConfigController(options);
    const directory = await get(controller, `/api/models/${runtimeCase.runtime}?agent=${APP}`);
    assert.equal(directory.status, 200);
    assert.equal(directory.body.models[1].id, runtimeCase.model);

    const runtime = await patch(controller, { operation: "set-agent-runtime", agentId: APP, runtime: runtimeCase.runtime, model: runtimeCase.model });
    assert.equal(runtime.status, 200, JSON.stringify(runtime.body));
    const effort = await patch(controller, { operation: "set-agent-effort", agentId: APP, effort: runtimeCase.effort });
    assert.equal(effort.status, 200, JSON.stringify(effort.body));

    const reloadedController = createDashboardConfigController(options);
    const reloaded = await get(reloadedController, `/api/config?agent=${APP}`);
    assert.equal(reloaded.status, 200);
    assert.deepEqual(
      { model: reloaded.body.agents[0].model, effort: reloaded.body.agents[0].effort },
      { model: runtimeCase.model, effort: runtimeCase.effort },
    );
  });
}

test("dynamic directory GETs require loopback Host and the dashboard capability before resolver work", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?get-guard=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const calls = [];
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    chatDirectoryResolver: { async resolve() { calls.push("chat"); return {}; } },
    piModelDirectoryResolver: { async resolve() { calls.push("pi"); return []; } },
    codexModelDirectoryResolver: { async resolve() { calls.push("codex"); return []; } },
    claudeModelDirectoryResolver: { async resolve() { calls.push("claude"); return []; } },
    cursorModelDirectoryResolver: { async resolve() { calls.push("cursor"); return []; } },
    antigravityModelDirectoryResolver: { async resolve() { calls.push("antigravity"); return []; } },
    acpModelDirectoryResolver: { async resolve() { calls.push("acp"); return []; } },
  });

  const badHost = await get(controller, `/api/models/pi?agent=${APP}`, { host: "evil.example", "x-larkin-csrf": "test" });
  const missingCodexCapability = await get(controller, `/api/models/codex?agent=${APP}`, { host: "localhost:9996" });
  const missingClaudeCapability = await get(controller, `/api/models/claude?agent=${APP}`, { host: "localhost:9996" });
  const missingCursorCapability = await get(controller, `/api/models/cursor?agent=${APP}`, { host: "localhost:9996" });
  const missingAntigravityCapability = await get(controller, `/api/models/antigravity?agent=${APP}`, { host: "localhost:9996" });
  const missingAcpCapability = await get(controller, `/api/models/acp?agent=${APP}`, { host: "localhost:9996" });
  const missingCapability = await get(controller, `/api/config?agent=${APP}`, { host: "localhost:9996" });
  assert.equal(badHost.handled, true);
  assert.equal(missingCapability.handled, true);
  assert.deepEqual([badHost.status, missingCodexCapability.status, missingClaudeCapability.status, missingCursorCapability.status, missingAntigravityCapability.status, missingAcpCapability.status, missingCapability.status],
    [403, 403, 403, 403, 403, 403, 403]);
  assert.deepEqual(calls, [], "untrusted dynamic GETs never reach local credential-backed resolvers");
});

test("PATCH set-agent-runtime rejects a missing executable and does not write config", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?missing-runtime=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = fs.readFileSync(path.join(f.root, "config.json"), "utf8");
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: { ...f.env, LARKIN_CLAUDE_COMMAND: path.join(f.root, "missing-claude") },
    claudeModelDirectoryResolver: { async resolve() { return [{ id: "default", label: "default" }]; } },
  });
  const response = await patch(controller, { operation: "set-agent-runtime", agentId: APP, runtime: "claude", model: "default" });
  assert.equal(response.handled, true);
  assert.equal(response.status, 400, JSON.stringify(response.body));
  assert.match(response.body.error, /claude is not installed/);
  assert.equal(response.body.readiness.state, "missing");
  assert.match(response.body.readiness.nextAction, /claude/i);
  assert.equal(fs.readFileSync(path.join(f.root, "config.json"), "utf8"), before);
});

test("PATCH set-agent-runtime rejects builtin-pi as an unknown runtime", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?unknown-runtime=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = fs.readFileSync(path.join(f.root, "config.json"), "utf8");
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env });
  const response = await patch(controller, { operation: "set-agent-runtime", agentId: APP, runtime: "builtin-pi", model: "default" });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /未知 runtime/);
  assert.equal(fs.readFileSync(path.join(f.root, "config.json"), "utf8"), before);
});

test("PATCH set-agent-sandbox saves the Codex sandbox and GET projects it", async () => {
  const { createDashboardConfigController } = await import(`${CONTROLLER}?sandbox=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const controller = createDashboardConfigController({ csrfCapability: "test", env: f.env, chatDirectoryResolver: { async resolve() { return {}; } } });
  assert.equal((await get(controller, `/api/config?agent=${APP}`)).body.agents[0].sandbox, "danger-full-access");

  const saved = await patch(controller, { operation: "set-agent-sandbox", agentId: APP, value: "workspace-write" });
  assert.equal(saved.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, "config.json"), "utf8")).agents[APP].sandbox, "workspace-write");
  assert.equal((await get(controller, `/api/config?agent=${APP}`)).body.agents[0].sandbox, "workspace-write");

  const before = fs.readFileSync(path.join(f.root, "config.json"), "utf8");
  const rejected = await patch(controller, { operation: "set-agent-sandbox", agentId: APP, value: "read-only" });
  assert.equal(rejected.status, 400);
  assert.equal(fs.readFileSync(path.join(f.root, "config.json"), "utf8"), before);
});

test("a request from a page that predates the dashboard is told to reload, not given a generic rejection", async () => {
  const { createDashboardConfigController, dashboardError } = await import(`${CONTROLLER}?stale-page=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const controller = createDashboardConfigController({ csrfCapability: "current", env: f.env, chatDirectoryResolver: { async resolve() { return {}; } } });

  const read = await get(controller, `/api/config?agent=${APP}`, { host: "localhost:9996", "x-larkin-csrf": "from-before-restart" });
  assert.equal(read.status, 403);
  assert.match(read.body.error, /刷新页面/);
  const write = await patch(controller, { operation: "set-global-mention", value: "free" });
  assert.equal(write.status, 403, "the patch helper presents the old capability");
  assert.match(write.body.error, /刷新页面/);

  assert.deepEqual(dashboardError(new Error("unsupported operation"), "保存失败"),
    { status: 400, body: { error: "页面和正在运行的 larkin 版本不一致。刷新页面后再操作。" } });
  assert.equal(dashboardError(new Error("request too large"), "保存失败").status, 413);
  assert.deepEqual(dashboardError(new Error("没找到配置 /x/config.json，先跑 larkin setup"), "保存失败").body,
    { error: "没找到配置 /x/config.json，先跑 larkin setup" }, "a message written for people is shown as is");
  assert.deepEqual(dashboardError(new Error("EACCES: permission denied"), "保存失败").body,
    { error: "保存失败：EACCES: permission denied" }, "an unexpected failure keeps its reason");
});

test("Orca dashboard endpoints enforce CSRF/same-origin, list bots/models with caching, bind bot before runtime switch, and pass through bot set without writing config", async () => {
  const { createDashboardConfigController, createOrcaDirectoryResolver } = await import(`${CONTROLLER}?orca-dash=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const HOME_CHAT = "00000000-1111-4222-8333-444444444444";
  const OTHER_CHAT = "11111111-2222-4333-8444-555555555555";
  const calls = [];
  let now = 10_000;
  const okJson = (result) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
  const orcaDirectoryResolver = createOrcaDirectoryResolver({
    now: () => now,
    runOrca: async (_command, args) => {
      calls.push([...args]);
      if (args[0] === "bot" && args[1] === "list") {
        return okJson({
          bots: [
            { id: "b1", name: "HelperBot", agent: "antigravity", paused: false, launch: { options: { effort: "medium" } }, chats: { count: 2, home: true } },
          ],
        });
      }
      if (args[0] === "bot" && args[1] === "chats") {
        return okJson({
          bot: "HelperBot",
          chats: [
            { id: HOME_CHAT, title: "Home", home: true, closed: false },
            { id: OTHER_CHAT, title: "Ops", home: false, closed: false },
          ],
        });
      }
      if (args[0] === "agent" && args[1] === "installed") {
        return okJson({ agents: [{ id: "antigravity", name: "Antigravity", default: false }, { id: "codex", name: "Codex", default: true }] });
      }
      if (args[0] === "agent" && args[1] === "models") {
        const agent = args[args.indexOf("--agent") + 1];
        return okJson({
          agent,
          origin: "probe",
          models: [{ id: `${agent}-pro`, label: `${agent} Pro`, isDefault: true, efforts: [{ value: "low" }, { value: "high" }], defaultEffort: "high" }],
        });
      }
      if (args[0] === "bot" && args[1] === "set") {
        return okJson({
          bot: {
            id: "b1",
            name: "HelperBot",
            agent: "codex",
            paused: false,
            launch: { model: "codex-pro", options: { effort: "high" } },
          },
        });
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    },
  });
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    orcaDirectoryResolver,
    probeRuntimeReadiness: async ({ runtime }) => ({ runtime, state: "ready" }),
  });

  // Private-read & write CSRF/origin guards
  assert.equal((await get(controller, "/api/orca/bots", { host: "localhost:9996" })).status, 403);
  assert.equal((await get(controller, "/api/orca/models?agent=codex", { host: "evil.example", "x-larkin-csrf": "test" })).status, 403);
  assert.equal((await patch(controller, { bot: "HelperBot", agent: "codex" }, "/api/orca/bot", { origin: "https://evil.example" })).status, 403);
  assert.equal(calls.length, 0);

  // List bots + installed agents + open chats
  const botsResp = await get(controller, "/api/orca/bots");
  assert.equal(botsResp.status, 200);
  assert.equal(botsResp.body.available, true);
  assert.equal(botsResp.body.bots[0].name, "HelperBot");
  assert.equal(botsResp.body.bots[0].effort, "medium");
  assert.deepEqual(botsResp.body.bots[0].chats.map((c) => c.id), [HOME_CHAT, OTHER_CHAT]);
  assert.deepEqual(botsResp.body.agents.map((a) => a.id), ["antigravity", "codex"]);

  // Models endpoint caches for 5 minutes and rejects invalid agent ids
  assert.equal((await get(controller, "/api/orca/models?agent=--bad")).status, 400);
  const models1 = await get(controller, "/api/orca/models?agent=codex");
  const models2 = await get(controller, "/api/orca/models?agent=codex");
  assert.equal(models1.status, 200);
  assert.equal(models1.body.available, true);
  assert.deepEqual(models1.body.models.map((m) => m.id), ["default", "codex-pro"]);
  assert.deepEqual(models2.body, models1.body);
  assert.equal(calls.filter((c) => c[1] === "models").length, 1, "model catalog is cached within TTL");

  // Bind Orca bot before switching runtime to orca
  const bound = await patch(controller, { operation: "set-agent-orca", agentId: APP, bot: "HelperBot" });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual(bound.body.orca, { bot: "HelperBot", chat: HOME_CHAT });
  const switched = await patch(controller, { operation: "set-agent-runtime", agentId: APP, runtime: "orca", model: "default" });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  const storedAfterSwitch = JSON.parse(fs.readFileSync(path.join(f.root, "config.json"), "utf8"));
  assert.deepEqual(storedAfterSwitch.agents[APP].orca, { bot: "HelperBot", chat: HOME_CHAT });
  assert.equal(storedAfterSwitch.agents[APP].runtime, "orca");

  // Rebind to secondary chat with orca_session_id: prefix
  const rebound = await patch(controller, { operation: "set-agent-orca", agentId: APP, bot: "HelperBot", chat: `orca_session_id:${OTHER_CHAT}` });
  assert.equal(rebound.status, 200);
  assert.equal(rebound.body.orca.chat, OTHER_CHAT);

  // PATCH /api/orca/bot passes through to `orca bot set` without modifying config.json
  const configBeforeBotSet = fs.readFileSync(path.join(f.root, "config.json"), "utf8");
  const badKey = await patch(controller, { bot: "HelperBot", agent: "codex", extra: 1 }, "/api/orca/bot");
  assert.equal(badKey.status, 400);
  const updated = await patch(controller, { bot: "HelperBot", agent: "codex", model: "codex-pro", effort: "high" }, "/api/orca/bot");
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.ok, true);
  assert.equal(updated.body.bot.agent, "codex");
  assert.equal(updated.body.bot.model, "codex-pro");
  assert.equal(updated.body.bot.effort, "high");
  assert.equal(fs.readFileSync(path.join(f.root, "config.json"), "utf8"), configBeforeBotSet,
    "Orca bot agent/model/effort must not be duplicated into Larkin config.json");
  assert.deepEqual(calls.at(-1), ["bot", "set", "--bot", "HelperBot", "--agent", "codex", "--model", "codex-pro", "--effort", "high", "--json"]);
});

test("Orca dashboard endpoints degrade gracefully when Orca is not installed or not running", async () => {
  const { createDashboardConfigController, createOrcaDirectoryResolver } = await import(`${CONTROLLER}?orca-offline=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));

  const missingController = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    orcaDirectoryResolver: createOrcaDirectoryResolver({ resolveExecutable: () => null }),
  });
  const missingBots = await get(missingController, "/api/orca/bots");
  assert.equal(missingBots.status, 200);
  assert.equal(missingBots.body.available, false);
  assert.equal(missingBots.body.reason, "missing");
  assert.match(missingBots.body.message, /未安装 Orca/);
  const missingModels = await get(missingController, "/api/orca/models?agent=codex");
  assert.equal(missingModels.status, 200);
  assert.equal(missingModels.body.available, false);
  assert.equal(missingModels.body.reason, "missing");

  const offlineController = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    orcaDirectoryResolver: createOrcaDirectoryResolver({
      runOrca: async () => ({ status: 1, stdout: "", stderr: "connection refused" }),
    }),
  });
  const offlineBots = await get(offlineController, "/api/orca/bots");
  assert.equal(offlineBots.status, 200);
  assert.equal(offlineBots.body.available, false);
  assert.equal(offlineBots.body.reason, "unreachable");
  assert.match(offlineBots.body.message, /连不上本机 Orca/);
  const offlineModels = await get(offlineController, "/api/orca/models?agent=antigravity");
  assert.equal(offlineModels.status, 200);
  assert.equal(offlineModels.body.available, false);
  assert.equal(offlineModels.body.reason, "unavailable");
  assert.match(offlineModels.body.message, /暂时无法读取 Orca 智能体 antigravity 的模型列表/);
});

test("Orca dashboard endpoints report omitted bot list model/effort as null/unknown and forward only provided fields to orca bot set", async () => {
  const { createDashboardConfigController, createOrcaDirectoryResolver } = await import(`${CONTROLLER}?orca-partial-set=${Date.now()}`);
  const f = fixture();
  onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const HOME_CHAT = "00000000-1111-4222-8333-444444444444";
  const calls = [];
  const okJson = (result) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
  const controller = createDashboardConfigController({
    csrfCapability: "test",
    env: f.env,
    orcaDirectoryResolver: createOrcaDirectoryResolver({
      runOrca: async (_command, args) => {
        calls.push([...args]);
        if (args[0] === "bot" && args[1] === "list") {
          return okJson({ bots: [{ id: "b1", name: "HelperBot", agent: "antigravity", paused: false, chats: { count: 1, home: true } }] });
        }
        if (args[0] === "bot" && args[1] === "chats") {
          return okJson({ bot: "HelperBot", chats: [{ id: HOME_CHAT, title: "Home", home: true, closed: false }] });
        }
        if (args[0] === "agent" && args[1] === "installed") {
          return okJson({ agents: [{ id: "antigravity", name: "Antigravity", default: false }] });
        }
        if (args[0] === "bot" && args[1] === "set") {
          return okJson({
            bot: {
              id: "b1",
              name: "HelperBot",
              agent: "antigravity",
              paused: false,
              launch: { model: "gemini-4-neon", options: { effort: "high" } },
            },
          });
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
    }),
  });

  const listed = await get(controller, "/api/orca/bots");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.bots[0].model, null);
  assert.equal(listed.body.bots[0].effort, null);
  assert.equal(listed.body.bots[0].settingsKnown, false);

  const effortOnly = await patch(controller, { bot: "HelperBot", effort: "high" }, "/api/orca/bot");
  assert.equal(effortOnly.status, 200);
  assert.deepEqual(calls.at(-1), ["bot", "set", "--bot", "HelperBot", "--effort", "high", "--json"]);
  assert.equal(effortOnly.body.bot.model, "gemini-4-neon");
  assert.equal(effortOnly.body.bot.effort, "high");
  assert.equal(effortOnly.body.bot.settingsKnown, true);

  const modelOnly = await patch(controller, { bot: "HelperBot", model: "gemini-4-carbon" }, "/api/orca/bot");
  assert.equal(modelOnly.status, 200);
  assert.deepEqual(calls.at(-1), ["bot", "set", "--bot", "HelperBot", "--model", "gemini-4-carbon", "--json"]);
});
