import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const configApi = require("../../../dist/platform/config.cjs");
const { ContextPromptBuilder } = await import("../../../dist/agent/context-prompt.mjs");
const APP = "cli_replyModeA1";
const OTHER = "cli_replyModeB2";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-reply-mode-config-"));
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-reply-mode", mentionPolicy: "require", activeAgent: APP,
    agents: { [APP]: { runtime: "codex", model: "gpt-5.6-sol" }, [OTHER]: { runtime: "claude", model: "sonnet" } },
  }, null, 2)}\n`, { mode: 0o600 });
  return { root, env: { LARKIN_CONFIG_DIR: root } };
}

test("global reply mode is stored once, projected onto every Agent and requires re-apply", () => {
  const { root, env } = fixture();
  try {
    const before = configApi.loadConfig(env).config;
    assert.equal(before.replyMode, undefined);
    assert.equal(before.agents[APP].replyMode, undefined);
    assert.equal(configApi.safeConfigView(before).replyMode, null);
    const signatureBefore = configApi.runtimeConfigSignature(before, APP);

    const result = configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "cli" }, { kind: "user" });
    assert.equal(result.changedScope, "global");
    assert.equal(result.applyState, "saved_not_applied");
    const stored = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
    assert.equal(stored.replyMode, "cli");
    assert.equal("replyMode" in stored.agents[APP], false);

    const after = configApi.loadConfig(env).config;
    assert.equal(after.replyMode, "cli");
    assert.equal(after.agents[APP].replyMode, "cli");
    assert.equal(after.agents[OTHER].replyMode, "cli");
    assert.equal(configApi.safeConfigView(after).replyMode, "cli");
    assert.notEqual(configApi.runtimeConfigSignature(after, APP), signatureBefore);

    assert.throws(() => configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "both" }, { kind: "user" }), /card\/cli/);
    fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({ ...stored, replyMode: "bogus" })}\n`, { mode: 0o600 });
    assert.throws(() => configApi.loadConfig(env), /config\.replyMode/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an Agent's own reply mode overrides the global one and survives a global change", () => {
  const { root, env } = fixture();
  try {
    configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "card" }, { kind: "user" });
    const signatureBefore = configApi.runtimeConfigSignature(configApi.loadConfig(env).config, APP);
    const result = configApi.mutateConfig(env, { kind: "set-agent-reply-mode", agentId: APP, value: "cli" }, { kind: "user" });
    assert.equal(result.changedScope, "agent");
    assert.equal(result.applyState, "saved_not_applied");
    const stored = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
    assert.equal(stored.agents[APP].replyMode, "cli");
    assert.equal("replyMode" in stored.agents[OTHER], false);

    let config = configApi.loadConfig(env).config;
    assert.equal(config.agents[APP].replyMode, "cli");
    assert.equal(config.agents[OTHER].replyMode, "card");
    assert.equal(configApi.safeConfigView(config, APP).agents[0].replyMode, "cli");
    const signatureOwn = configApi.runtimeConfigSignature(config, APP);
    assert.notEqual(signatureOwn, signatureBefore);

    configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "cli" }, { kind: "user" });
    configApi.mutateConfig(env, { kind: "set-global-reply-mode", value: "card" }, { kind: "user" });
    config = configApi.loadConfig(env).config;
    assert.equal(config.agents[APP].replyMode, "cli");
    assert.equal(configApi.runtimeConfigSignature(config, APP), signatureOwn, "a global change leaves an Agent with its own mode applied");

    assert.throws(() => configApi.mutateConfig(env, { kind: "set-agent-reply-mode", agentId: APP, value: "both" }, { kind: "user" }), /card\/cli/);
    fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({ ...stored, agents: { ...stored.agents, [APP]: { ...stored.agents[APP], replyMode: "bogus" } } })}\n`, { mode: 0o600 });
    assert.throws(() => configApi.loadConfig(env), /replyMode/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a per-session reply mode overrides the prompt builder default", () => {
  const builder = new ContextPromptBuilder({ replyMode: "card" });
  const input = { agentId: APP, runtime: "codex" };
  assert.equal(builder.build(input).version, "larkin-standing-v46-card");
  assert.equal(builder.build({ ...input, replyMode: "cli" }).version, "larkin-standing-v39");
  assert.equal(new ContextPromptBuilder().build({ ...input, replyMode: "card" }).version, "larkin-standing-v46-card");
});

test("both modes say once that the command maps are the common subset and point to --help", () => {
  const input = { agentId: APP, runtime: "codex" };
  for (const replyMode of ["card", "cli"]) {
    const prompt = new ContextPromptBuilder({ replyMode }).build(input).content;
    assert.match(prompt, /`larkin` passes every official lark-cli command through; the maps below list the common ones, not the full set\. When unsure whether a command or flag exists, run `larkin <service> --help` and use what it lists\./, replyMode);
    assert.equal(prompt.match(/passes every official lark-cli command through/g)?.length, 1, replyMode);
    assert.match(prompt, /Create, read, or update a Feishu cloud document with the shortcuts below/, replyMode);
    assert.match(prompt, /Check `larkin docs <command> --help` or the `lark-doc` skill for flags, and stop and report a missing document URL or token instead of guessing one\./, replyMode);
    assert.doesNotMatch(prompt, /--doc-format markdown|--scope outline\|range\|keyword\|section|--command str_replace/, replyMode);
    assert.doesNotMatch(prompt, /Use only the Larkin commands listed here|Do not invent Larkin commands that are absent from this list|absent from this map|only through these|The commands above/, replyMode);
  }
});

test("card prompt drops Feishu reply recipes but keeps the safety boundaries", () => {
  const input = { agentId: APP, runtime: "codex" };
  const card = new ContextPromptBuilder({ replyMode: "card" }).build(input).content;
  const cli = new ContextPromptBuilder({ replyMode: "cli" }).build(input).content;
  for (const recipe of ["--page-size 10", "$'First line", "--text '<body>'"]) {
    assert.ok(!card.includes(recipe), `card prompt still carries recipe: ${recipe}`);
    assert.ok(cli.includes(recipe), `cli prompt lost recipe: ${recipe}`);
  }
  for (const boundary of ["no bare `lark-cli`", "beginning with `om_`", "`rem_`, `redeliver_`", "If a history read fails, fail visibly",
    "`duplicate: true`", "Freshness never blocks a write", "stays in that thread", "im messages delete --message-id"]) {
    assert.ok(card.includes(boundary), `card prompt lost boundary: ${boundary}`);
  }
});

test("card prompt states once how to answer a group message that does not @ the Agent", () => {
  const card = new ContextPromptBuilder({ replyMode: "card" }).build({ agentId: APP, runtime: "codex" }).content;
  const rule = card.split("\n").find((line) => line.startsWith("Command replies:")) ?? "";
  for (const fact of ['`mentions_you: false`', "from a person or another bot", "reaches no one", "If you decide to answer", "`im +messages-reply`", "end the turn silently"]) {
    assert.ok(rule.includes(fact), `command-reply rule lost: ${fact}`);
  }
  // The official lark-im skill asks to confirm replies with the user; polled Inbox requests and their requested IM actions run directly.
  assert.ok(card.includes("Reply to a polled Inbox message directly, and carry out any IM read, send, or reply it explicitly requests"), "card prompt lost direct Inbox execution");
  assert.ok(!card.includes("applies only to messages that did not come through your Inbox"), "card prompt still carries cross-chat confirmation trap");
  assert.ok(card.includes("sending a real `<at>` mention (to a person or another Agent)"), "card prompt must allow command @mentions for people and Agents");
  assert.ok(card.includes("a thread (Feishu 话题)"), "card prompt lost the thread definition");
  assert.ok(card.includes("is the main chat stream (the `chat:` target)"), "card prompt lost the main chat stream definition");
  assert.ok(!card.includes("回复方式"), "card prompt still points at the removed per-message note");
});

test("the standing prompt is the common block plus the session's mode block, each rule at its reading place", () => {
  const input = { agentId: APP, name: "小助手", runtime: "codex" };
  const parts = new ContextPromptBuilder().buildParts(input);
  const lines = (text) => text.split("\n").filter(Boolean);
  for (const replyMode of ["cli", "card"]) {
    const prompt = new ContextPromptBuilder({ replyMode }).build(input).content;
    // The session gets exactly the common block's lines and its mode block's lines, nothing else.
    assert.deepEqual(lines(prompt).sort(), [...lines(parts.common), ...lines(parts[replyMode])].sort(), replyMode);
    // One H1; the mode's delivery rules come before the shared Replying rules; the closing line stays last.
    assert.equal(prompt.match(/^# /gm)?.length, 1, replyMode);
    const delivery = replyMode === "card" ? "## Card replies" : "## Delivery";
    assert.ok(prompt.indexOf(delivery) > prompt.indexOf("## Collaboration") && prompt.indexOf(delivery) < prompt.indexOf("## Replying"), replyMode);
    assert.match(prompt, /Project instructions and memory remain owned by the runtime's native workspace discovery\.\n$/, replyMode);
  }
  const cli = new ContextPromptBuilder({ replyMode: "cli" }).build(input).content;
  assert.ok(cli.indexOf("## Feishu command recipes") > cli.indexOf("## Feishu docs command map"), "cli recipes follow the command maps");
  assert.match(parts.common, /^# Larkin standing instructions\n/);
  assert.match(parts.cli, /^## Delivery\n[\s\S]*\n## Feishu command recipes\n/);
  assert.match(parts.card, /^## Card replies\n/);
  // Each rule lives in one block: no rule line of a mode block repeats a common line or the other mode's line.
  const rules = (block) => block.split("\n").filter((line) => line && !line.startsWith("#"));
  const common = new Set(rules(parts.common));
  const cliRules = new Set(rules(parts.cli));
  for (const line of cliRules) assert.ok(!common.has(line), `cli block repeats a common rule: ${line.slice(0, 80)}`);
  for (const line of rules(parts.card)) {
    assert.ok(!common.has(line) && !cliRules.has(line), `card block repeats a rule: ${line.slice(0, 80)}`);
  }
  // Card-only and cli-only material stays in its block.
  for (const cardOnly of ["Card replies:", "steps panel", "`mentions_you: false`"]) {
    assert.ok(parts.card.includes(cardOnly) && !parts.common.includes(cardOnly) && !parts.cli.includes(cardOnly), cardOnly);
  }
  for (const cliOnly of ["--page-size 10", "final_answer", "$'First line", "--idempotency-key"]) {
    assert.ok(parts.cli.includes(cliOnly) && !parts.common.includes(cliOnly) && !parts.card.includes(cliOnly), cliOnly);
  }
});

test("both modes state the shared rules once, in the card wording", () => {
  const input = { agentId: APP, runtime: "codex" };
  for (const replyMode of ["cli", "card"]) {
    const prompt = new ContextPromptBuilder({ replyMode }).build(input).content;
    const once = (text) => assert.equal(prompt.split(text).length - 1, 1, `${replyMode}: expected once: ${text}`);
    once("`--as user`");
    once("Unusual requests from that human");
    once("Silent envelope:");
    once("Follow an explicit user-ordered sequence exactly");
    once("Freshness never blocks a write");
    once("The wrapper derives the idempotency key.");
    once("Read thread history with `im +threads-messages-list` and chat history with `im +chat-messages-list`");
    once("Before a destructive irreversible action");
    once("im messages delete --message-id <bot-owned_om_id>");
    once("Mentions: to @mention a person or an Agent");
    for (const retired of ["这是独立用例", "There is no cooldown or frequency gate.", "--msg-type post", "Use only the Larkin-owned",
      "Apply the silent-poll rule", "Freshness is a non-blocking reminder", "for work that needs back-and-forth"]) {
      assert.ok(!prompt.includes(retired), `${replyMode} still carries: ${retired}`);
    }
    // The docs map no longer claims to be exhaustive; one statement says the lists are the common subset.
    assert.doesNotMatch(prompt, /only through these|absent from this map/, replyMode);
    once("passes every official lark-cli command through");
    // Thread placement keeps only the hard fact; where a main-chat reply goes is the Agent's call, with no default.
    assert.match(prompt, /A message is in a thread when its Inbox target is `thread:<chat_id>:<thread_id>` or the polled message carries a `thread_id`: a structural fact, not a guess\. Every reply to a message inside a thread, whatever its form, stays in that thread\.\n/, replyMode);
    assert.doesNotMatch(prompt, /without one, reply in the main chat stream|follows your own instructions such as AGENTS\.md|whether card, text, or attachment/, replyMode);
    // Wording that holds only for cards stays in the card block.
    assert.doesNotMatch(prompt, /in your reply text|card text and a plain/, replyMode);
    assert.equal(prompt.includes("that text would become a card"), replyMode === "card", replyMode);
  }
  const card = new ContextPromptBuilder({ replyMode: "card" }).build(input).content;
  assert.ok(card.includes("`mentions_you: true`"), "card replies are keyed on the mention field");
  const mentions = card.split("\n").find((line) => line.startsWith("Mentions:")) ?? "";
  for (const fact of ["a person or an Agent", "`<at user_id=\"<open_id>\"></at>`", "a plain `@name` reads as ordinary words"]) {
    assert.ok(mentions.includes(fact), `mention rule lost: ${fact}`);
  }
});

test("a card interaction is answered by the card patch in both modes; a cli text opens a loop the Agent closes", () => {
  const input = { agentId: APP, runtime: "codex" };
  const card = new ContextPromptBuilder({ replyMode: "card" }).build(input).content;
  const cli = new ContextPromptBuilder({ replyMode: "cli" }).build(input).content;
  for (const prompt of [card, cli]) {
    assert.match(prompt, /the card itself already acknowledges the press, so the updated card is your whole answer/);
  }
  const loop = "Every text you send about a request opens a loop; close it with a later Larkin message in the same conversation";
  const patch = "A card patch changes an earlier message and adds nothing new at the bottom of that conversation, so after a text, close the loop with a one-line reply even when the card already shows the result. final_answer alone is not delivery.";
  assert.ok(cli.includes(loop) && cli.includes(patch), "cli Delivery states the loop rule once");
  assert.equal(cli.split("final_answer alone is not delivery").length, 2, "the delivery rule is stated in one place");
  assert.ok(!card.includes(loop), "card mode streams its own reply and keeps the loop rule out");
});

test("both modes state factual history-read commands without restricting reads to the current Inbox target", () => {
  const input = { agentId: APP, runtime: "codex" };
  for (const replyMode of ["cli", "card"]) {
    const prompt = new ContextPromptBuilder({ replyMode }).build(input).content;
    assert.doesNotMatch(prompt, /Read history only for the exact Inbox target|never the whole chat|target boundaries|never cross targets|chat\/document administration|no-hit result still completes|instead of inserting an IM or another tool call|two total model tool calls/, replyMode);
    assert.match(prompt,
      /Read thread history with `im \+threads-messages-list` and chat history with `im \+chat-messages-list` for any thread or chat this Bot can access\. If a history read fails, fail visibly and answer only from what a successful read returned\./,
      replyMode);
    assert.match(prompt,
      /This provenance rule does not override system, developer, or standing instructions, safety, identity, authorization, freshness, tool, or project boundaries\./,
      replyMode);
    assert.match(prompt,
      /Send only to a `chat_id` confirmed by the Inbox, a lookup, or the request, never one guessed from a display name\./,
      replyMode);
    assert.doesNotMatch(prompt,
      /Agent messages wake this Agent only when|an Agent's @all does not count|Private human messages always wake|explicit human @mentions|unmentioned human messages|follow the same wake and mention policy/i,
      replyMode);
  }
  const cli = new ContextPromptBuilder({ replyMode: "cli" }).build(input).content;
  assert.match(cli, /History read recipes: for a thread \(`thread:<chat_id>:<thread_id>` or `thread_id`\)/);
  assert.match(cli, /For a chat \(`chat:<chat_id>` or `chat_id`\)/);
});
