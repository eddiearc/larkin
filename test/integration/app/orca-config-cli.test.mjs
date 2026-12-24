import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

// End-to-end through the public `larkin` entry with a fake `orca` on PATH; real config.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PUBLIC_ENTRY = path.join(ROOT, "dist", "app", "cli.mjs");
const APP = "cli_orcaCliA1";
const HOME_CHAT = "00000000-1111-4222-8333-444444444444";
const OTHER_CHAT = "11111111-2222-4333-8444-555555555555";
const CLOSED_CHAT = "99999999-2222-4333-8444-555555555555";
const posixTest = process.platform === "win32" ? test.skip : test;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-orca-cli-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const chats = JSON.stringify({ ok: true, result: { bot: "HelperBot", chats: [
    { id: HOME_CHAT, title: "Home", home: true, closed: false },
    { id: OTHER_CHAT, title: "Larkin", home: false, closed: false },
    { id: CLOSED_CHAT, title: "Old", home: false, closed: true },
  ] } });
  fs.writeFileSync(path.join(bin, "orca"), `#!/bin/sh
if [ "$1 $2 $3 $4 $5" = "bot chats --bot HelperBot --json" ]; then echo '${chats}'; exit 0; fi
if [ "$1 $2" = "bot chats" ]; then echo '{"ok":false,"error":{"code":"bot_unknown","message":"no such bot"}}'; exit 1; fi
exit 3
`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-orca-cli", mentionPolicy: "require", activeAgent: APP,
    agents: { [APP]: { runtime: "codex", model: "default" } },
  })}\n`, { mode: 0o600 });
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [PUBLIC_ENTRY, ...args], {
    cwd: ROOT, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH || ""}`, LARKIN_CONFIG_DIR: root, LARKIN_AGENT_ID: "", ...extraEnv },
  });
  const stored = () => JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8")).agents[APP];
  return { root, run, stored };
}

posixTest("config orca bot binds the bot's Home chat, then runtime orca switches the Agent", () => {
  const { root, run, stored } = fixture();
  try {
    const unknown = run(["config", "orca", "bot", "Nobody", "--agent", APP]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /无法读取 Orca bot Nobody 的对话/);

    const bound = run(["config", "orca", "bot", "HelperBot", "--agent", APP]);
    assert.equal(bound.status, 0, bound.stderr);
    assert.equal(JSON.parse(bound.stdout).chat, HOME_CHAT);

    const shown = run(["config", "show", "--agent", APP, "--json"]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.deepEqual(JSON.parse(shown.stdout).agents[0].orca, { bot: "HelperBot", chat: HOME_CHAT }, "the shared config view shows the binding");

    const switched = run(["config", "runtime", "orca", "--agent", APP]);
    assert.equal(switched.status, 0, switched.stderr);
    assert.deepEqual(stored(), { runtime: "orca", model: "default", orca: { bot: "HelperBot", chat: HOME_CHAT } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

posixTest("--orca-chat picks another open chat of the bot and refuses unknown or closed chats", () => {
  const { root, run, stored } = fixture();
  try {
    const other = run(["config", "orca", "bot", "HelperBot", "--orca-chat", `orca_session_id:${OTHER_CHAT}`, "--agent", APP]);
    assert.equal(other.status, 0, other.stderr);
    assert.deepEqual(stored().orca, { bot: "HelperBot", chat: OTHER_CHAT });

    const closed = run(["config", "orca", "bot", "HelperBot", "--orca-chat", CLOSED_CHAT, "--agent", APP]);
    assert.notEqual(closed.status, 0);
    assert.match(closed.stderr, /没有打开的对话/);
    const missing = run(["config", "orca", "bot", "HelperBot", "--orca-chat", "abcdefab-0000-4000-8000-000000000000", "--agent", APP]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /没有打开的对话/);
    assert.deepEqual(stored().orca, { bot: "HelperBot", chat: OTHER_CHAT }, "refused binds leave the config unchanged");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

posixTest("inside a Runtime the Agent cannot rebind its Orca chat", () => {
  const { root, run, stored } = fixture();
  try {
    const result = run(["config", "orca", "bot", "HelperBot", "--agent", APP], { LARKIN_AGENT_ID: APP });
    assert.notEqual(result.status, 0);
    assert.equal(stored().orca, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
