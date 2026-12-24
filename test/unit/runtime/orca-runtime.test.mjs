import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { createNativeRuntimeAdapter } from "../../../dist/runtime/runtime-adapters.mjs";
import {
  createOrcaRuntimeAdapter,
  listOrcaAgentModels,
  listOrcaBots,
  listOrcaInstalledAgents,
  orcaSoulSection,
  resolveOrcaBotDirectory,
  syncOrcaSoulSection,
  updateOrcaBotSettings,
} from "../../../dist/runtime/orca-runtime.mjs";

const AGENT = "cli_orcaUnitA1";
const CHAT = "00000000-1111-4222-8333-444444444444";
const prompt = { version: "larkin-standing-test", content: "standing rules\n", hash: "abc" };
const context = { waitingForTool: false, silentMs: 0, turnIdleTimeoutMs: 180_000, toolIdleTimeoutMs: 900_000 };
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function botsRoot(name = "HelperBot") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-orca-bots-"));
  roots.push(root);
  const dir = path.join(root, "helperbot");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "bot.json"), JSON.stringify({ id: "bot-id-1", name }));
  fs.writeFileSync(path.join(dir, "SOUL.md"), "# HelperBot\n\nOwner text stays.\n");
  return { root, soulFile: path.join(dir, "SOUL.md") };
}

const ok = (result) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

/** Fake `orca agent send|wait|list`: sends get r1, r2…; each wait blocks until the test settles it. */
function harness(options = {}) {
  const bots = botsRoot();
  const calls = [];
  const waits = [];
  let clock = 1_000_000;
  const chat = { state: "working", updatedAt: clock, present: true, listFails: false, sendResult: null };
  const adapter = createOrcaRuntimeAdapter({
    env: { HOME: bots.root },
    botsRoot: bots.root,
    loadBinding: options.loadBinding ?? (() => ({ bot: "HelperBot", chat: CHAT })),
    runOrca: async (command, args) => {
      calls.push([...args]);
      if (args[1] === "send") return chat.sendResult ?? ok({ status: "accepted", receipt: { requestId: `r${calls.filter((c) => c[1] === "send").length}` } });
      if (args[1] === "wait") {
        const requestId = args[args.indexOf("--request-id") + 1];
        return new Promise((resolve) => waits.push({ requestId, settle: (result) => resolve(ok({ requestId, ...result })) }));
      }
      if (chat.listFails) return { status: 1, stdout: "", stderr: "orca not running" };
      return ok({ agents: chat.present ? [{ orcaSessionId: CHAT, kind: "chat", state: chat.state, updatedAt: chat.updatedAt }] : [] });
    },
    now: () => clock,
    retryDelayMs: 1,
  });
  return {
    adapter, calls, chat, bots,
    advance(ms) { clock += ms; },
    get clock() { return clock; },
    sends: () => calls.filter((args) => args[1] === "send"),
    async nextWait() {
      for (let i = 0; i < 500 && !waits.length; i += 1) await tick();
      assert.ok(waits.length, "an agent wait is pending");
      return waits.shift();
    },
  };
}

async function open(h, env = { LARKIN_REPLY_MODE: "cli" }) {
  const session = await h.adapter.createSession({ agentId: AGENT, workspaceDir: "/tmp/w", stateDir: "/tmp/s", standingPrompt: prompt, env });
  const events = [];
  session.subscribe((event) => events.push(event));
  return { session, events };
}

async function until(events, type) {
  for (let i = 0; i < 500 && events.at(-1)?.type !== type; i += 1) await tick();
}

const notice = (id, kind = "wake") => ({ inputId: id, deliveryId: id, kind, text: `HOST NOTICE ${id}`, attempt: 0 });
const arg = (args, flag) => args[args.indexOf(flag) + 1];

test("orca adapter is routed through the native factory with direct busy input and no cancel", () => {
  const adapter = createNativeRuntimeAdapter("orca", { orca: { loadBinding: () => ({ bot: "b", chat: CHAT }) } });
  assert.equal(adapter.id, "orca");
  assert.deepEqual(adapter.capabilities, { standingPrompt: "append", sessionResume: false, busyInput: "direct", cancel: false });
});

test("prompt sends the Host's notice text verbatim to the bound chat and opens a turn", async () => {
  const h = harness();
  const { session, events } = await open(h);
  assert.deepEqual(await session.prompt(notice("d1")), { status: "accepted", inputId: "d1" });
  const [send] = h.sends();
  assert.equal(arg(send, "--id"), `orca_session_id:${CHAT}`);
  assert.equal(arg(send, "--text"), "HOST NOTICE d1");
  assert.equal(send.includes("--now"), false);
  assert.deepEqual(events, [{ type: "turn-start" }]);
  await session.close("done");
});

test("busy input steers with --now and the turn ends only on the newest request's wait", async () => {
  const h = harness();
  const { session, events } = await open(h);
  await session.prompt(notice("d1"));
  const first = await h.nextWait();
  assert.equal(first.requestId, "r1");
  assert.equal((await session.busyInput(notice("d2", "inbox_update"))).status, "accepted");
  assert.equal(h.sends()[1].includes("--now"), true);
  assert.equal(events.filter((event) => event.type === "turn-start").length, 1, "the steer joins the open turn");

  // Measured Orca behaviour: the earlier request's wait returns done/shared as soon as the steer lands.
  first.settle({ status: "done", turn: "shared" });
  const second = await h.nextWait();
  assert.equal(second.requestId, "r2", "Larkin follows the newest request");
  second.settle({ status: "timed_out" });
  const again = await h.nextWait();
  assert.equal(again.requestId, "r2", "timed_out waits again");
  assert.equal(events.some((event) => event.type === "turn-end"), false);
  again.settle({ status: "done", turn: "own" });
  await until(events, "turn-end");
  assert.deepEqual(events.map((event) => event.type), ["turn-start", "turn-end"]);

  await session.busyInput(notice("d3"));
  assert.equal(h.sends()[2].includes("--now"), false, "with no open turn a busy notice is a plain send that opens one");
  assert.deepEqual(events.map((event) => event.type), ["turn-start", "turn-end", "turn-start"]);
  await session.close("done");
});

test("any final wait status ends the turn and leaves reconciliation to the Host", async () => {
  for (const status of ["unproven", "fenced", "refused"]) {
    const h = harness();
    const { session, events } = await open(h);
    await session.prompt(notice("d1"));
    (await h.nextWait()).settle({ status });
    await until(events, "turn-end");
    assert.deepEqual(events.map((event) => event.type), ["turn-start", "turn-end"], status);
    await session.close("done");
  }
});

test("a refused or broken send is deferred and opens no turn", async () => {
  const h = harness();
  const { session, events } = await open(h);
  h.chat.sendResult = { status: 1, stdout: JSON.stringify({ ok: false, error: { code: "agent_unknown" } }), stderr: "" };
  const gone = await session.prompt(notice("d1"));
  assert.equal(gone.status, "deferred");
  assert.match(gone.reason, new RegExp(`chat ${CHAT} failed \\(agent_unknown\\)`));
  h.chat.sendResult = { status: 1, stdout: "garbage", stderr: "boom" };
  assert.match((await session.prompt(notice("d2"))).reason, /exit 1: boom/);
  assert.deepEqual(events, []);
  await session.close("done");
});

test("liveness reads agent list against the Host's tool-idle window", async () => {
  const h = harness();
  const { session } = await open(h);
  await session.prompt(notice("d1"));
  h.advance(2_000_000);
  h.chat.updatedAt = h.clock - 300_000;
  assert.equal((await session.probeLiveness(context)).status, "alive", "a long command keeps updatedAt still for minutes");
  h.chat.updatedAt = h.clock - 900_000;
  assert.match((await session.probeLiveness(context)).detail, /not updated for 900s/);
  for (const state of ["blocked", "waiting"]) {
    h.chat.state = state;
    assert.equal((await session.probeLiveness(context)).status, "stalled", state);
  }
  h.chat.state = "done";
  assert.equal((await session.probeLiveness(context)).status, "alive", "agent wait reports a finished turn");
  h.chat.present = false;
  assert.equal((await session.probeLiveness(context)).status, "stalled");
  h.chat.listFails = true;
  assert.equal((await session.probeLiveness(context)).status, "unknown");
  await session.close("done");
});

test("probe reports card mode, an unbound Agent, a missing chat, and an unreachable Orca", async () => {
  const h = harness();
  const probe = (adapter, env = {}) => adapter.probe({ agentId: AGENT, workspaceDir: "/tmp/w", env });
  assert.equal((await probe(h.adapter)).state, "ready");
  const card = await probe(h.adapter, { LARKIN_REPLY_MODE: "card" });
  assert.equal(card.state, "incompatible");
  assert.match(card.reason, /only the cli reply mode/);

  h.chat.present = false;
  const gone = await probe(h.adapter);
  assert.equal(gone.state, "unavailable");
  assert.match(gone.reason, new RegExp(`Orca has no chat ${CHAT}`));
  assert.match(gone.nextAction, /larkin config orca bot/);

  const unbound = harness({ loadBinding: () => { throw new Error(`Agent ${AGENT} 还没有绑定 Orca bot 对话`); } });
  const readiness = await probe(unbound.adapter);
  assert.match(readiness.reason, /还没有绑定/);
  assert.match(readiness.nextAction, /larkin config orca bot/);
  await assert.rejects(() => open(unbound), (error) => error.name === "RuntimePrerequisiteError");

  h.chat.listFails = true;
  assert.match((await probe(h.adapter)).reason, /not reachable/);
  assert.equal(h.sends().length, 0);
});

test("session creation writes the Host's standing prompt verbatim into SOUL.md's marked section", async () => {
  const h = harness();
  const { session } = await open(h);
  const soul = fs.readFileSync(h.bots.soulFile, "utf8");
  const section = orcaSoulSection(AGENT, prompt);
  assert.equal(soul, `# HelperBot\n\nOwner text stays.\n\n<!-- larkin:begin ${prompt.version} ${section.hash} -->\n${section.content.trimEnd()}\n<!-- larkin:end -->\n`);
  assert.ok(section.content.endsWith("\n\nstanding rules\n"), "the standing prompt is copied unchanged");
  assert.match(section.content, new RegExp(`^This bot serves Larkin Agent \`${AGENT}\`.*LARKIN_AGENT_ID=${AGENT} larkin`));
  await session.close("done");
});

test("SOUL.md section is replaced only on version or hash change; text outside the markers is untouched", () => {
  const { soulFile } = botsRoot();
  const after = "\n## Owner notes after\n\nKeep me exactly.  \n";
  fs.writeFileSync(soulFile, "# Bot\n\nOwner intro.\n");
  const v1 = orcaSoulSection(AGENT, prompt);
  assert.equal(syncOrcaSoulSection(soulFile, v1), "appended");
  fs.appendFileSync(soulFile, after);
  const written = fs.readFileSync(soulFile, "utf8");
  const mtime = fs.statSync(soulFile).mtimeMs;
  assert.equal(syncOrcaSoulSection(soulFile, v1), "unchanged");
  assert.equal(fs.statSync(soulFile).mtimeMs, mtime, "an unchanged section does not rewrite the file");

  const v2 = orcaSoulSection(AGENT, { ...prompt, content: "new standing rules\n" });
  assert.equal(syncOrcaSoulSection(soulFile, v2), "replaced");
  const replaced = fs.readFileSync(soulFile, "utf8");
  const head = (text) => text.slice(0, text.indexOf("<!-- larkin:begin"));
  const tail = (text) => text.slice(text.indexOf("<!-- larkin:end -->") + "<!-- larkin:end -->".length);
  assert.equal(head(replaced), head(written));
  assert.equal(tail(replaced), tail(written));
  assert.doesNotMatch(replaced, /\nstanding rules/);
  assert.equal(syncOrcaSoulSection(soulFile, orcaSoulSection(AGENT, { ...prompt, version: "next", content: "new standing rules\n" })), "replaced");
  assert.match(fs.readFileSync(soulFile, "utf8"), /<!-- larkin:begin next /);
});

test("SOUL.md with broken markers fails closed and is left untouched; a missing file is created", () => {
  const { soulFile } = botsRoot();
  for (const broken of [
    "intro\n<!-- larkin:begin v1 abc -->\nno end\n",
    "intro\n<!-- larkin:end -->\n<!-- larkin:begin v1 abc -->\n",
    "<!-- larkin:begin v1 a -->\nx\n<!-- larkin:end -->\n<!-- larkin:begin v1 b -->\ny\n<!-- larkin:end -->\n",
  ]) {
    fs.writeFileSync(soulFile, broken);
    assert.throws(() => syncOrcaSoulSection(soulFile, orcaSoulSection(AGENT, prompt)), /未修改/);
    assert.equal(fs.readFileSync(soulFile, "utf8"), broken);
  }
  fs.rmSync(soulFile);
  assert.equal(syncOrcaSoulSection(soulFile, orcaSoulSection(AGENT, prompt)), "appended");
  assert.match(fs.readFileSync(soulFile, "utf8"), /^<!-- larkin:begin /);
});

test("bot folder is resolved by bot.json name or id, and anything but one match fails", () => {
  const { root } = botsRoot("HelperBot");
  assert.equal(resolveOrcaBotDirectory(root, "HelperBot"), path.join(root, "helperbot"));
  assert.equal(resolveOrcaBotDirectory(root, "bot-id-1"), path.join(root, "helperbot"));
  assert.throws(() => resolveOrcaBotDirectory(root, "Other"), /找到 0 个/);
  fs.mkdirSync(path.join(root, "helperbot-2"));
  fs.writeFileSync(path.join(root, "helperbot-2", "bot.json"), JSON.stringify({ id: "x", name: "HelperBot" }));
  assert.throws(() => resolveOrcaBotDirectory(root, "HelperBot"), /找到 2 个/);
});

test("listOrcaBots parses local bots and open chats, reads launch model/effort, and excludes remote paired bots", async () => {
  const calls = [];
  const runOrca = async (_command, args) => {
    calls.push([...args]);
    if (args[0] === "bot" && args[1] === "list") {
      return ok({
        bots: [
          {
            id: "bot-local-1",
            name: "HelperBot",
            agent: "antigravity",
            paused: false,
            launch: { model: "gemini-4-neon", options: { effort: "high" } },
            chats: { count: 2, home: true },
          },
          {
            id: "bot-remote-1",
            name: "RemoteBot",
            agent: "codex",
            paused: false,
            server: { name: "remote-host", on: "remote-host" },
          },
        ],
      });
    }
    if (args[0] === "bot" && args[1] === "chats") {
      return ok({
        bot: "HelperBot",
        chats: [
          { id: "22222222-3333-4444-8555-666666666666", title: "Secondary", home: false, closed: false },
          { id: CHAT, title: "Home", home: true, closed: false },
          { id: "99999999-3333-4444-8555-666666666666", title: "Archived", home: false, closed: true },
        ],
      });
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const bots = await listOrcaBots({ command: "orca", env: {}, runOrca });
  assert.equal(bots.length, 1, "remote paired-server bots are excluded");
  assert.deepEqual(bots[0], {
    id: "bot-local-1",
    name: "HelperBot",
    agent: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    settingsKnown: true,
    paused: false,
    hasHomeChat: true,
    chatCount: 2,
    chats: [
      { id: CHAT, title: "Home", home: true, closed: false },
      { id: "22222222-3333-4444-8555-666666666666", title: "Secondary", home: false, closed: false },
    ],
  });
  assert.deepEqual(calls, [
    ["bot", "list", "--json"],
    ["bot", "chats", "--bot", "HelperBot", "--json"],
  ]);
});

test("listOrcaInstalledAgents and listOrcaAgentModels parse Orca CLI JSON and validate agent ids", async () => {
  const calls = [];
  const runOrca = async (_command, args) => {
    calls.push([...args]);
    if (args[1] === "installed") {
      return ok({
        agents: [
          { id: "antigravity", name: "Antigravity", default: false },
          { id: "codex", name: "Codex", default: true },
          { id: "--bad", name: "Bad" },
        ],
      });
    }
    if (args[1] === "models") {
      return ok({
        agent: "codex",
        origin: "probe",
        models: [
          {
            id: "gpt-6-astra",
            label: "GPT-6 Astra",
            isDefault: true,
            efforts: [{ value: "low", label: "Low" }, { value: "high", label: "High" }],
            defaultEffort: "high",
          },
          { id: "gpt-6-mini", label: "GPT-6 Mini", isDefault: false, efforts: [] },
        ],
      });
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const installed = await listOrcaInstalledAgents({ command: "orca", env: {}, runOrca });
  assert.deepEqual(installed, [
    { id: "antigravity", name: "Antigravity", isDefault: false },
    { id: "codex", name: "Codex", isDefault: true },
  ]);
  const catalog = await listOrcaAgentModels({ command: "orca", env: {}, agent: "codex", runOrca });
  assert.equal(catalog.agent, "codex");
  assert.equal(catalog.origin, "probe");
  assert.deepEqual(catalog.models, [
    { id: "default", label: "default: GPT-6 Astra", isDefault: true, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { id: "gpt-6-astra", label: "GPT-6 Astra", isDefault: true, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { id: "gpt-6-mini", label: "GPT-6 Mini", isDefault: false },
  ]);
  await assert.rejects(() => listOrcaAgentModels({ command: "orca", env: {}, agent: "--inject", runOrca }), /智能体 ID 格式无效/);
  assert.deepEqual(calls, [
    ["agent", "installed", "--json"],
    ["agent", "models", "--agent", "codex", "--json"],
  ]);
});

test("updateOrcaBotSettings passes strict argv to orca bot set, parses updated launch settings, and validates inputs", async () => {
  const calls = [];
  const runOrca = async (_command, args) => {
    calls.push([...args]);
    if (args.includes("missing-model")) {
      return { status: 1, stdout: JSON.stringify({ ok: false, error: { code: "invalid_argument", message: "Unknown model missing-model" } }), stderr: "" };
    }
    return ok({
      bot: {
        id: "bot-local-1",
        name: "HelperBot",
        agent: "codex",
        paused: false,
        launch: { model: "gpt-6-astra", options: { effort: "high" } },
      },
    });
  };
  const updated = await updateOrcaBotSettings({
    command: "orca",
    env: {},
    settings: { bot: "HelperBot", agent: "codex", model: "gpt-6-astra", effort: "high" },
    runOrca,
  });
  assert.deepEqual(calls[0], ["bot", "set", "--bot", "HelperBot", "--agent", "codex", "--model", "gpt-6-astra", "--effort", "high", "--json"]);
  assert.equal(updated.agent, "codex");
  assert.equal(updated.model, "gpt-6-astra");
  assert.equal(updated.effort, "high");

  await assert.rejects(
    () => updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "HelperBot", model: "missing-model" }, runOrca }),
    /更新 Orca Bot 设置失败：Unknown model missing-model/,
  );
  await assert.rejects(
    () => updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "HelperBot" }, runOrca }),
    /至少需要修改/,
  );
  await assert.rejects(
    () => updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "--evil", agent: "codex" }, runOrca }),
    /bot 名格式无效/,
  );
  await assert.rejects(
    () => updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "HelperBot", model: "bad model; rm -rf /" }, runOrca }),
    /模型 ID 格式无效/,
  );
  await assert.rejects(
    () => updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "HelperBot", effort: "--high" }, runOrca }),
    /思考档位格式无效/,
  );
});

test("listOrcaBots marks omitted model/effort as unknown (null, settingsKnown: false) and updateOrcaBotSettings passes only changed fields", async () => {
  const calls = [];
  const runOrca = async (_command, args) => {
    calls.push([...args]);
    if (args[0] === "bot" && args[1] === "list") {
      return ok({
        bots: [
          { id: "bot-real-1", name: "HelperBot", agent: "antigravity", paused: false, chats: { count: 1, home: true } },
        ],
      });
    }
    if (args[0] === "bot" && args[1] === "chats") {
      return ok({ bot: "HelperBot", chats: [{ id: CHAT, title: "Home", home: true, closed: false }] });
    }
    if (args[0] === "bot" && args[1] === "set") {
      return ok({
        bot: {
          id: "bot-real-1",
          name: "HelperBot",
          agent: "antigravity",
          paused: false,
          launch: { model: "gemini-4-carbon", options: { effort: "high" } },
        },
      });
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const [listed] = await listOrcaBots({ command: "orca", env: {}, runOrca });
  assert.equal(listed.model, null);
  assert.equal(listed.effort, null);
  assert.equal(listed.settingsKnown, false, "omitted model/effort in orca bot list must not be treated as explicit default");

  const effortOnly = await updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "HelperBot", effort: "high" }, runOrca });
  assert.deepEqual(calls.at(-1), ["bot", "set", "--bot", "HelperBot", "--effort", "high", "--json"]);
  assert.equal(effortOnly.settingsKnown, true);
  assert.equal(effortOnly.model, "gemini-4-carbon");
  assert.equal(effortOnly.effort, "high");

  await updateOrcaBotSettings({ command: "orca", env: {}, settings: { bot: "HelperBot", model: "gemini-4-carbon" }, runOrca });
  assert.deepEqual(calls.at(-1), ["bot", "set", "--bot", "HelperBot", "--model", "gemini-4-carbon", "--json"]);
});
