import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const configApi = require("../../../dist/platform/config.cjs");
const APP = "cli_orcaConfigA1";
const OTHER = "cli_orcaConfigB2";
const CHAT = "00000000-1111-4222-8333-444444444444";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-orca-config-"));
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-orca", mentionPolicy: "require", activeAgent: APP,
    agents: { [APP]: { runtime: "codex", model: "default" }, [OTHER]: { runtime: "claude", model: "default" } },
  }, null, 2)}\n`, { mode: 0o600 });
  return { root, env: { LARKIN_CONFIG_DIR: root } };
}

const bind = (env, bot = "HelperBot", chat = CHAT, authority = { kind: "user" }) =>
  configApi.mutateConfig(env, { kind: "set-agent-orca", agentId: APP, bot, chat }, authority);

test("orca binding stores the bot and chat, round-trips, and rebinding needs re-apply", () => {
  const { root, env } = fixture();
  try {
    assert.throws(() => configApi.mutateConfig(env, { kind: "set-agent-runtime", agentId: APP, runtime: "orca" }, { kind: "user" }),
      /需要先绑定 Orca bot/);
    bind(env);
    const switched = configApi.mutateConfig(env, { kind: "set-agent-runtime", agentId: APP, runtime: "orca" }, { kind: "user" });
    assert.equal(switched.applyState, "saved_not_applied");
    const stored = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
    assert.deepEqual(stored.agents[APP], { runtime: "orca", model: "default", orca: { bot: "HelperBot", chat: CHAT } });

    const config = configApi.loadConfig(env).config;
    assert.deepEqual(config.agents[APP].orca, { bot: "HelperBot", chat: CHAT });
    assert.deepEqual(configApi.safeConfigView(config, APP).agents[0].orca, { bot: "HelperBot", chat: CHAT });
    const before = configApi.runtimeConfigSignature(config, APP);
    bind(env, "HelperBot", "11111111-2222-4333-8444-555555555555");
    assert.notEqual(configApi.runtimeConfigSignature(configApi.loadConfig(env).config, APP), before, "rebinding the chat needs re-apply");

    assert.throws(() => configApi.mutateConfig(env, { kind: "set-agent-model", agentId: APP, model: "gpt-5" }, { kind: "user" }), /orca model/);
    assert.throws(() => configApi.mutateConfig(env, { kind: "set-agent-effort", agentId: APP, effort: "high" }, { kind: "user" }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("orca binding validates the bot name and chat id, and loading rejects unknown fields", () => {
  const { root, env } = fixture();
  try {
    for (const bot of ["", "   ", "two\nlines", "x".repeat(129)]) assert.throws(() => bind(env, bot), /单行 Orca bot 名/);
    for (const chat of ["", "short", "orca_session_id:00000000", "x; rm -rf /"]) assert.throws(() => bind(env, "HelperBot", chat), /Orca 绑定\.chat 格式无效/);
    bind(env);
    const stored = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
    stored.agents[APP].orca = { bot: "HelperBot", chat: "bad id" };
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(stored), { mode: 0o600 });
    assert.throws(() => configApi.loadConfig(env), /orca\.chat 格式无效/);
    stored.agents[APP].orca = { bot: "HelperBot", chat: CHAT, webhookRef: "orca-webhook-x" };
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(stored), { mode: 0o600 });
    assert.throws(() => configApi.loadConfig(env), /不支持字段 webhookRef/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an Agent cannot rebind its own Orca bot chat", () => {
  const { root, env } = fixture();
  try {
    assert.throws(() => bind(env, "HelperBot", CHAT, { kind: "agent", agentId: APP }), /Agent 不能自己改/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("card reply mode is refused for orca Agents at every write path, with the reason", () => {
  const { root, env } = fixture();
  try {
    bind(env);
    configApi.mutateConfig(env, { kind: "set-agent-reply-mode", agentId: APP, value: "card" }, { kind: "user" });
    assert.throws(() => configApi.mutateConfig(env, { kind: "set-agent-runtime", agentId: APP, runtime: "orca" }, { kind: "user" }), /只支持 cli 回复模式/);
    configApi.mutateConfig(env, { kind: "set-agent-reply-mode", agentId: APP, value: "cli" }, { kind: "user" });
    configApi.mutateConfig(env, { kind: "set-agent-runtime", agentId: APP, runtime: "orca" }, { kind: "user" });
    assert.throws(() => configApi.mutateConfig(env, { kind: "set-agent-reply-mode", agentId: APP, value: "card" }, { kind: "user" }), /只支持 cli 回复模式/);

    // APP has its own cli mode, so a global card switch is fine; an orca follower would be refused.
    configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "card" }, { kind: "user" });
    assert.equal(configApi.loadConfig(env).config.agents[APP].replyMode, "cli");

    const stored = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
    delete stored.agents[APP].replyMode;
    delete stored.replyMode;
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(stored), { mode: 0o600 });
    assert.throws(() => configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "card" }, { kind: "user" }), new RegExp(`只支持 cli 回复模式.*${APP}`));

    const next = configApi.toStored(configApi.loadConfig(env).config);
    next.replyMode = "card";
    const revision = `sha256:${crypto.createHash("sha256").update(fs.readFileSync(path.join(root, "config.json"))).digest("hex")}`;
    assert.throws(() => configApi.commitSetupConfig(env, revision, next), /只支持 cli 回复模式/, "setup cannot write a card-mode orca Agent");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
