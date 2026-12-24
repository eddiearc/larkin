/**
 * Orca runtime adapter: transport only.
 *
 * Instead of spawning an agent CLI, this adapter drives one chat of a local Orca
 * bot through `orca agent` (local; no Orca Cloud, no sender terminal, no secret).
 * Everything else — Inbox, delivery ledger, dedupe, turn-end redelivery, watchdog,
 * standing prompt and notice text — is the Runtime Host's, unchanged.
 *
 * - prompt():    `orca agent send` with the Host's own notice text (`input.text`).
 * - busyInput(): the same with `--now`; Orca injects it into the running turn at
 *   its next tool boundary (measured: it never interrupts a running command).
 * - turn-end:    `orca agent wait` on the newest request of the turn. Measured: a
 *   `--now` steer makes the earlier request's wait return `done`/`shared` at once,
 *   long before the turn ends, so only the newest request's wait counts.
 * - liveness:    `orca agent list` (chat `state`, `updatedAt`). `updatedAt` stands
 *   still during one long command, so the Host's tool-idle window is used.
 * - standing prompt: the Host's prompt, written verbatim into a marked section of
 *   the bot's SOUL.md. The one line above it is environment, not a rule: the bot's
 *   shell has no `LARKIN_AGENT_ID`, which native runtimes get from the Host's env.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  NormalizedRuntimeEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeInput,
  RuntimeInputResult,
  RuntimeLivenessProbe,
  RuntimeLivenessProbeContext,
  RuntimeSession,
  RuntimeSessionCreate,
  StandingPrompt,
} from "./runtime-contracts.js";
import type { RuntimeReadiness } from "./runtime-readiness.js";
import {
  resolveRuntimeExecutable,
  runtimeCommandFor,
  runtimeInstallNextAction,
  runtimeLoginNextAction,
  RuntimePrerequisiteError,
} from "./runtime-readiness.js";

export const ORCA_CAPABILITIES: RuntimeCapabilities = {
  standingPrompt: "append", sessionResume: false, busyInput: "direct", cancel: false,
};

const COMMAND_TIMEOUT_MS = 15_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 30_000;
const WAIT_SECONDS = 120;
const RETRY_DELAY_MS = 5_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const SOUL_BEGIN = /<!-- larkin:begin (\S+) (\S+) -->/g;
const SOUL_END = "<!-- larkin:end -->";
const ORCA_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ORCA_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]=,@+-]{0,191}$/;
const ORCA_EFFORT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ORCA_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export interface OrcaCommandResult { status: number | null; stdout: string; stderr: string }
export type OrcaCommandRunner = (command: string, args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<OrcaCommandResult>;

/** The Agent's stored `orca` binding: the bot (its SOUL.md) and the chat Larkin drives. */
export interface OrcaBinding { bot: string; chat: string }

export interface OrcaBotChatSummary {
  id: string;
  title: string;
  home: boolean;
  closed: boolean;
}

export interface OrcaBotSummary {
  id: string;
  name: string;
  agent: string;
  model: string | null;
  effort: string | null;
  /** False when Orca did not report launch/model/effort (e.g. `orca bot list`), so callers must not treat null as explicit "default". */
  settingsKnown?: boolean;
  paused: boolean;
  hasHomeChat: boolean;
  chatCount: number;
  chats: OrcaBotChatSummary[];
}

export interface OrcaInstalledAgent {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface OrcaAgentModelOption {
  id: string;
  label: string;
  isDefault?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

export interface OrcaBotSettingsUpdate {
  bot: string;
  agent?: string;
  model?: string;
  effort?: string;
}

export interface OrcaRuntimeDependencies {
  env?: NodeJS.ProcessEnv;
  runOrca?: OrcaCommandRunner;
  loadBinding?(agentId: string, env: NodeJS.ProcessEnv): OrcaBinding | Promise<OrcaBinding>;
  botsRoot?: string;
  now?(): number;
  waitSeconds?: number;
  retryDelayMs?: number;
}

const defaultRunOrca: OrcaCommandRunner = (command, args, options) => new Promise((resolve) => {
  let stdout = "";
  let stderr = "";
  const child = spawn(command, [...args], { env: options.env, stdio: ["ignore", "pipe", "pipe"], shell: false });
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
  timer.unref?.();
  child.stdout?.on("data", (chunk) => { if (stdout.length < MAX_OUTPUT) stdout += String(chunk); });
  child.stderr?.on("data", (chunk) => { if (stderr.length < MAX_OUTPUT) stderr += String(chunk); });
  child.once("error", (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr: error.message }); });
  child.once("close", (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
});

/** Parse an `orca … --json` envelope; failed commands still print `{ ok: false, error: { code, message } }`. */
function envelope(result: OrcaCommandResult): { ok: boolean; result: Record<string, unknown>; error: string; errorMessage: string | null } {
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    const ok = parsed.ok === true && Boolean(parsed.result) && typeof parsed.result === "object";
    const errorMessage = typeof parsed.error?.message === "string" && parsed.error.message.trim()
      ? parsed.error.message.trim()
      : null;
    return {
      ok,
      result: ok ? parsed.result as Record<string, unknown> : {},
      error: typeof parsed.error?.code === "string" ? parsed.error.code : `exit ${result.status ?? "signal"}`,
      errorMessage,
    };
  } catch {
    return {
      ok: false,
      result: {},
      error: `exit ${result.status ?? "signal"}: ${result.stderr.replace(/\s+/g, " ").trim().slice(0, 200)}`,
      errorMessage: null,
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nonDefaultString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed !== "default" ? trimmed : null;
}

export function assertValidOrcaBotName(bot: unknown): string {
  if (typeof bot !== "string" || !bot.trim() || bot.length > 128 || /[\u0000-\u001f\u007f]/.test(bot) || bot.startsWith("-")) {
    throw new Error("Orca bot 名格式无效（应为 1–128 个字符的单行名称且不能以 - 开头）");
  }
  return bot;
}

export function assertValidOrcaAgentId(agent: unknown): string {
  if (typeof agent !== "string" || !ORCA_AGENT_ID.test(agent)) {
    throw new Error(`Orca 智能体 ID 格式无效：${String(agent ?? "")}`);
  }
  return agent;
}

export function assertValidOrcaModelId(model: unknown): string {
  if (typeof model !== "string" || (model !== "default" && !ORCA_MODEL_ID.test(model))) {
    throw new Error(`Orca 模型 ID 格式无效：${String(model ?? "")}`);
  }
  return model;
}

export function assertValidOrcaEffort(effort: unknown): string {
  if (typeof effort !== "string" || (effort !== "default" && !ORCA_EFFORT_ID.test(effort))) {
    throw new Error(`Orca 思考档位格式无效：${String(effort ?? "")}`);
  }
  return effort;
}

function parseOrcaBotEntry(entry: Record<string, unknown>, chats: OrcaBotChatSummary[] = [], settingsKnown?: boolean): OrcaBotSummary | null {
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  if (!name) return null;
  const launch = asRecord(entry.launch);
  const launchOptions = asRecord(launch.options);
  const chatsMeta = asRecord(entry.chats);
  const openChats = chats.filter((chat) => !chat.closed).sort((left, right) => Number(right.home) - Number(left.home));
  const model = nonDefaultString(entry.model) ?? nonDefaultString(launch.model);
  const effort = nonDefaultString(entry.effort)
    ?? nonDefaultString(entry.reasoningEffort)
    ?? nonDefaultString(launch.effort)
    ?? nonDefaultString(launch.reasoningEffort)
    ?? nonDefaultString(launchOptions.effort)
    ?? nonDefaultString(launchOptions.reasoningEffort);
  const inferredKnown = settingsKnown ?? (
    Object.hasOwn(entry, "launch")
    || Object.hasOwn(entry, "model")
    || Object.hasOwn(entry, "effort")
    || Object.hasOwn(entry, "reasoningEffort")
  );
  return {
    id: typeof entry.id === "string" ? entry.id : name,
    name: entry.name as string,
    agent: typeof entry.agent === "string" ? entry.agent : "",
    model,
    effort,
    settingsKnown: inferredKnown,
    paused: entry.paused === true,
    hasHomeChat: openChats.some((chat) => chat.home) || chatsMeta.home === true,
    chatCount: openChats.length || (typeof chatsMeta.count === "number" ? chatsMeta.count : 0),
    chats: openChats,
  };
}

/** The chat's entry in `orca agent list --json`; null when Orca does not know it. */
export function findOrcaChat(result: Record<string, unknown>, chat: string): { state: string; updatedAt: number } | null {
  const agents = Array.isArray(result.agents) ? result.agents as Array<Record<string, unknown>> : [];
  const entry = agents.find((agent) => agent?.orcaSessionId === chat && agent.kind === "chat");
  return entry ? { state: String(entry.state), updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0 } : null;
}

/** Readiness handshake for `probeNativeRuntimeReadiness`: the local Orca runtime must answer `agent list`. */
export async function probeOrcaRuntime(input: { command: string; env: NodeJS.ProcessEnv; runOrca?: OrcaCommandRunner }): Promise<void> {
  const listed = envelope(await (input.runOrca ?? defaultRunOrca)(input.command, ["agent", "list", "--json"], { env: input.env, timeoutMs: COMMAND_TIMEOUT_MS }));
  if (!listed.ok) throw new Error(`orca agent list failed (${listed.error})`);
}

/** A bot's chats from `orca bot chats --bot <name> --json`, for binding. */
export async function listOrcaBotChats(input: { command: string; env: NodeJS.ProcessEnv; bot: string; runOrca?: OrcaCommandRunner }): Promise<OrcaBotChatSummary[]> {
  const bot = assertValidOrcaBotName(input.bot);
  const listed = envelope(await (input.runOrca ?? defaultRunOrca)(input.command, ["bot", "chats", "--bot", bot, "--json"], { env: input.env, timeoutMs: COMMAND_TIMEOUT_MS }));
  if (!listed.ok || !Array.isArray(listed.result.chats)) {
    throw new Error(`orca bot chats failed (${listed.errorMessage || listed.error})`);
  }
  return (listed.result.chats as Array<Record<string, unknown>>).flatMap((chat) =>
    typeof chat?.id === "string"
      ? [{
        id: chat.id,
        title: typeof chat.title === "string" ? chat.title : "",
        home: chat.home === true,
        closed: chat.closed === true,
      }]
      : []);
}

/** Resolve the open chat (default Home chat, or requested chat ID) to bind for a local Orca bot. */
export async function resolveOrcaBotChatForBinding(input: {
  command: string;
  env: NodeJS.ProcessEnv;
  bot: string;
  chat?: string;
  runOrca?: OrcaCommandRunner;
}): Promise<OrcaBotChatSummary> {
  const bot = assertValidOrcaBotName(input.bot);
  const wanted = input.chat ? input.chat.trim().replace(/^orca_session_id:/, "") : undefined;
  if (wanted !== undefined && !ORCA_CHAT_ID.test(wanted)) {
    throw new Error("Orca 对话 ID 格式无效（应为 orca bot chats 列出的对话 id）");
  }
  let chats: OrcaBotChatSummary[];
  try {
    chats = await listOrcaBotChats({ command: input.command, env: input.env, bot, runOrca: input.runOrca });
  } catch (error) {
    throw new Error(`无法读取 Orca bot ${bot} 的对话（确认 bot 名与 orca bot list 一致、Orca 已打开）：${error instanceof Error ? error.message : String(error)}`);
  }
  const matched = chats.find((candidate) => !candidate.closed && (wanted ? candidate.id === wanted : candidate.home));
  if (!matched) {
    throw new Error(wanted
      ? `bot ${bot} 没有打开的对话 ${wanted}；用 orca bot chats --bot "${bot}" 查看`
      : `bot ${bot} 没有打开的 Home 对话；请先在 Orca 中打开该 Bot 的对话或指定对话 ID`);
  }
  return matched;
}

/** List local Orca bots via `orca bot list --json` (excluding paired remote-server bots) and optionally their open chats. */
export async function listOrcaBots(input: {
  command: string;
  env: NodeJS.ProcessEnv;
  runOrca?: OrcaCommandRunner;
  includeChats?: boolean;
}): Promise<OrcaBotSummary[]> {
  const run = input.runOrca ?? defaultRunOrca;
  const listed = envelope(await run(input.command, ["bot", "list", "--json"], { env: input.env, timeoutMs: COMMAND_TIMEOUT_MS }));
  if (!listed.ok || !Array.isArray(listed.result.bots)) {
    throw new Error(`orca bot list failed (${listed.errorMessage || listed.error})`);
  }
  const localEntries = (listed.result.bots as Array<Record<string, unknown>>)
    .filter((entry) => entry && typeof entry === "object" && !entry.server && typeof entry.name === "string" && entry.name.trim());
  const includeChats = input.includeChats !== false;
  const resolved = await Promise.all(localEntries.map(async (entry) => {
    const botName = entry.name as string;
    let chats: OrcaBotChatSummary[] = [];
    if (includeChats && !botName.startsWith("-")) {
      try {
        chats = await listOrcaBotChats({ command: input.command, env: input.env, bot: botName, runOrca: run });
      } catch {
        chats = [];
      }
    }
    return parseOrcaBotEntry(entry, chats);
  }));
  return resolved.filter((item): item is OrcaBotSummary => item !== null);
}

/** List installed agent IDs known to local Orca via `orca agent installed --json`. */
export async function listOrcaInstalledAgents(input: {
  command: string;
  env: NodeJS.ProcessEnv;
  runOrca?: OrcaCommandRunner;
}): Promise<OrcaInstalledAgent[]> {
  const listed = envelope(await (input.runOrca ?? defaultRunOrca)(input.command, ["agent", "installed", "--json"], { env: input.env, timeoutMs: COMMAND_TIMEOUT_MS }));
  if (!listed.ok || !Array.isArray(listed.result.agents)) {
    throw new Error(`orca agent installed failed (${listed.errorMessage || listed.error})`);
  }
  const seen = new Set<string>();
  const agents: OrcaInstalledAgent[] = [];
  for (const raw of listed.result.agents as Array<Record<string, unknown>>) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!id || !ORCA_AGENT_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    agents.push({ id, name, isDefault: raw.default === true });
  }
  return agents;
}

/** List provider models and reasoning efforts for a specific Orca agent via `orca agent models --agent <agent> --json`. */
export async function listOrcaAgentModels(input: {
  command: string;
  env: NodeJS.ProcessEnv;
  agent: string;
  runOrca?: OrcaCommandRunner;
}): Promise<{ agent: string; origin: string | null; models: OrcaAgentModelOption[] }> {
  const agent = assertValidOrcaAgentId(input.agent);
  const listed = envelope(await (input.runOrca ?? defaultRunOrca)(
    input.command,
    ["agent", "models", "--agent", agent, "--json"],
    { env: input.env, timeoutMs: MODEL_DISCOVERY_TIMEOUT_MS },
  ));
  if (!listed.ok) {
    throw new Error(`orca agent models failed (${listed.errorMessage || listed.error})`);
  }
  const rawModels = Array.isArray(listed.result.models) ? listed.result.models as Array<Record<string, unknown>> : [];
  const parsedModels: OrcaAgentModelOption[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawModels) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!id || id === "default" || !ORCA_MODEL_ID.test(id) || seenIds.has(id)) continue;
    seenIds.add(id);
    const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : id;
    const rawEfforts = Array.isArray(raw.efforts) ? raw.efforts : [];
    const efforts: string[] = [];
    for (const item of rawEfforts) {
      const value = typeof item === "string"
        ? item.trim()
        : typeof (item as Record<string, unknown> | null)?.value === "string"
          ? String((item as Record<string, unknown>).value).trim()
          : "";
      if (value && ORCA_EFFORT_ID.test(value) && !efforts.includes(value)) efforts.push(value);
    }
    const defaultEffort = nonDefaultString(raw.defaultEffort) ?? nonDefaultString(raw.declaredDefaultEffort) ?? undefined;
    parsedModels.push({
      id,
      label,
      isDefault: raw.isDefault === true,
      ...(efforts.length ? { supportedReasoningEfforts: efforts } : {}),
      ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
    });
  }
  const defaultEntry = parsedModels.find((item) => item.isDefault) ?? parsedModels[0];
  const models: OrcaAgentModelOption[] = [
    {
      id: "default",
      label: defaultEntry ? `default: ${defaultEntry.label}` : "default · 跟随 Orca 默认",
      isDefault: true,
      ...(defaultEntry?.supportedReasoningEfforts?.length ? { supportedReasoningEfforts: defaultEntry.supportedReasoningEfforts } : {}),
      ...(defaultEntry?.defaultReasoningEffort ? { defaultReasoningEffort: defaultEntry.defaultReasoningEffort } : {}),
    },
    ...parsedModels,
  ];
  return {
    agent: typeof listed.result.agent === "string" && listed.result.agent.trim() ? listed.result.agent.trim() : agent,
    origin: typeof listed.result.origin === "string" ? listed.result.origin : null,
    models,
  };
}

/** Pass through bot agent/model/effort changes directly to `orca bot set` without duplicating them in Larkin config. */
export async function updateOrcaBotSettings(input: {
  command: string;
  env: NodeJS.ProcessEnv;
  settings: OrcaBotSettingsUpdate;
  runOrca?: OrcaCommandRunner;
}): Promise<OrcaBotSummary> {
  const bot = assertValidOrcaBotName(input.settings.bot);
  const agent = input.settings.agent !== undefined ? assertValidOrcaAgentId(input.settings.agent) : undefined;
  const model = input.settings.model !== undefined ? assertValidOrcaModelId(input.settings.model) : undefined;
  const effort = input.settings.effort !== undefined ? assertValidOrcaEffort(input.settings.effort) : undefined;
  if (agent === undefined && model === undefined && effort === undefined) {
    throw new Error("至少需要修改 Orca Bot 的智能体、模型或思考档位之一");
  }
  const args = ["bot", "set", "--bot", bot];
  if (agent !== undefined) args.push("--agent", agent);
  if (model !== undefined) args.push("--model", model);
  if (effort !== undefined) args.push("--effort", effort);
  args.push("--json");
  const updated = envelope(await (input.runOrca ?? defaultRunOrca)(input.command, args, { env: input.env, timeoutMs: MODEL_DISCOVERY_TIMEOUT_MS }));
  if (!updated.ok) {
    throw new Error(`更新 Orca Bot 设置失败：${updated.errorMessage || updated.error}`);
  }
  const botEntry = asRecord(updated.result.bot);
  const hasReturnedBot = Object.keys(botEntry).length > 0;
  const parsed = parseOrcaBotEntry(hasReturnedBot ? botEntry : {
    name: bot,
    agent: agent ?? "",
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }, [], hasReturnedBot ? true : false);
  if (!parsed) throw new Error("更新 Orca Bot 设置失败：Orca 返回的 bot 数据无效");
  return parsed;
}

/** Find the bot's folder by the `name` (or `id`) in its `bot.json`; exactly one match is required. */
export function resolveOrcaBotDirectory(botsRoot: string, bot: string): string {
  let entries: string[] = [];
  try { entries = fs.readdirSync(botsRoot); } catch { /* reported below */ }
  const matches = entries.map((entry) => path.join(botsRoot, entry)).filter((directory) => {
    try {
      if (!fs.lstatSync(directory).isDirectory()) return false;
      const meta = JSON.parse(fs.readFileSync(path.join(directory, "bot.json"), "utf8")) as Record<string, unknown>;
      return meta.name === bot || meta.id === bot;
    } catch { return false; }
  });
  if (matches.length !== 1) throw new Error(`${botsRoot} 下按 bot.json 找到 ${matches.length} 个名为 ${bot} 的 Orca bot，需要恰好一个`);
  return matches[0];
}

/** The Host's standing prompt, verbatim, plus the identity line a native runtime gets from its env. */
export function orcaSoulSection(agentId: string, standingPrompt: StandingPrompt): { version: string; hash: string; content: string } {
  const content = `This bot serves Larkin Agent \`${agentId}\`. Its shell has no Larkin identity, so run every \`larkin\` command below as \`LARKIN_AGENT_ID=${agentId} larkin …\`.\n\n${standingPrompt.content.trim()}\n`;
  return { version: standingPrompt.version, hash: crypto.createHash("sha256").update(content).digest("hex").slice(0, 16), content };
}

/**
 * Put the section into SOUL.md. Only the marked block is ever replaced, and only when
 * its version or hash differs; the rest stays byte-for-byte. Broken markers fail closed.
 */
export function syncOrcaSoulSection(soulFile: string, section: { version: string; hash: string; content: string }): "unchanged" | "replaced" | "appended" {
  const block = `<!-- larkin:begin ${section.version} ${section.hash} -->\n${section.content.trimEnd()}\n${SOUL_END}`;
  let current = "";
  let mode = 0o644;
  try {
    const stat = fs.lstatSync(soulFile);
    if (!stat.isFile()) throw new Error("SOUL.md 不是普通文件；未修改");
    mode = stat.mode & 0o777;
    current = fs.readFileSync(soulFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const begins = [...current.matchAll(SOUL_BEGIN)];
  const end = current.indexOf(SOUL_END);
  let next: string;
  if (begins.length === 0 && end < 0) {
    next = `${current}${!current || current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n"}${block}\n`;
  } else {
    if (begins.length !== 1 || current.split(SOUL_END).length !== 2 || end < begins[0].index!) {
      throw new Error("SOUL.md 里的 larkin 标记不成对；未修改，请手工检查");
    }
    if (begins[0][1] === section.version && begins[0][2] === section.hash) return "unchanged";
    next = `${current.slice(0, begins[0].index!)}${block}${current.slice(end + SOUL_END.length)}`;
  }
  const temporary = path.join(path.dirname(soulFile), `.SOUL.md.${process.pid}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temporary, next, { mode });
  try { fs.renameSync(temporary, soulFile); } catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
  return begins.length ? "replaced" : "appended";
}

async function loadConfiguredBinding(agentId: string, env: NodeJS.ProcessEnv): Promise<OrcaBinding> {
  const { loadConfig } = await import("../platform/config.js");
  const binding = loadConfig(env).config.agents[agentId]?.orca as OrcaBinding | undefined;
  if (!binding) throw new Error(`Agent ${agentId} 还没有绑定 Orca bot 对话`);
  return binding;
}

const CARD_MODE: RuntimeReadiness = { runtime: "orca", state: "incompatible",
  reason: "Orca runtime supports only the cli reply mode: the bot replies with larkin im commands, and Larkin cannot stream its output into a card.",
  nextAction: "Set this Agent's reply mode to cli in the Larkin dashboard, then retry." };
const unbound = (agentId: string, reason: string, executable?: string): RuntimeReadiness => ({ runtime: "orca", state: "unavailable",
  ...(executable ? { executable } : {}), reason,
  nextAction: `Run \`larkin config orca bot <bot 名> --agent ${agentId}\`, then retry.` });

class OrcaSession implements RuntimeSession {
  readonly sessionId = null;
  private readonly listeners = new Set<(event: NormalizedRuntimeEvent) => void>();
  private turnStartedAt: number | null = null;
  /** Newest request of the open turn; only its wait can end the turn. */
  private latestRequest: string | null = null;
  private waiting = false;
  private closed = false;

  constructor(
    private readonly binding: OrcaBinding,
    private readonly orca: (args: readonly string[], timeoutMs?: number) => Promise<ReturnType<typeof envelope>>,
    private readonly options: { now(): number; waitSeconds: number; retryDelayMs: number },
  ) {}

  subscribe(listener: (event: NormalizedRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: NormalizedRuntimeEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  prompt(input: RuntimeInput): Promise<RuntimeInputResult> { return this.send(input, false); }
  busyInput(input: RuntimeInput): Promise<RuntimeInputResult> { return this.send(input, true); }

  private async send(input: RuntimeInput, now: boolean): Promise<RuntimeInputResult> {
    if (this.closed) return { status: "rejected", inputId: input.inputId, retryable: true, reason: "orca session closed" };
    const sent = await this.orca(["agent", "send", "--id", `orca_session_id:${this.binding.chat}`, "--text", input.text,
      ...(now && this.turnStartedAt !== null ? ["--now"] : []), "--json"]);
    const receipt = sent.result.receipt as { requestId?: unknown } | undefined;
    if (!sent.ok || sent.result.status !== "accepted" || typeof receipt?.requestId !== "string") {
      return { status: "deferred", inputId: input.inputId, reason: `orca agent send to chat ${this.binding.chat} failed (${sent.error})` };
    }
    this.latestRequest = receipt.requestId;
    if (this.turnStartedAt === null) {
      this.turnStartedAt = this.options.now();
      this.emit({ type: "turn-start" });
    }
    if (!this.waiting) void this.waitForTurnEnd();
    return { status: "accepted", inputId: input.inputId };
  }

  private async waitForTurnEnd(): Promise<void> {
    this.waiting = true;
    try {
      while (this.latestRequest && !this.closed) {
        const request = this.latestRequest;
        const waited = await this.orca(["agent", "wait", "--request-id", request, "--timeout", String(this.options.waitSeconds), "--json"],
          (this.options.waitSeconds + 30) * 1000);
        if (request !== this.latestRequest || this.closed) continue;
        const status = waited.ok ? waited.result.status : null;
        if (status === "timed_out") continue;
        if (status) { // done, unproven, fenced, refused: the Host reconciles the Inbox at turn-end
          this.latestRequest = null;
          this.turnStartedAt = null;
          this.emit({ type: "turn-end" });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, this.options.retryDelayMs).unref?.());
      }
    } finally {
      this.waiting = false;
    }
  }

  async probeLiveness(context: RuntimeLivenessProbeContext): Promise<RuntimeLivenessProbe> {
    const listed = await this.orca(["agent", "list", "--json"]);
    if (!listed.ok) return { status: "unknown", detail: `orca agent list failed (${listed.error})` };
    const chat = findOrcaChat(listed.result, this.binding.chat);
    if (!chat) return { status: "stalled", detail: `Orca chat ${this.binding.chat} is gone` };
    if (chat.state === "blocked" || chat.state === "waiting") return { status: "stalled", detail: `Orca bot ${this.binding.bot} is ${chat.state} on a person` };
    if (chat.state !== "working") return { status: "alive", detail: `Orca chat is ${chat.state}; agent wait reports the turn end` };
    const silentMs = this.options.now() - Math.max(chat.updatedAt, this.turnStartedAt ?? 0);
    return silentMs < context.toolIdleTimeoutMs
      ? { status: "alive", detail: `Orca bot ${this.binding.bot} updated ${Math.round(silentMs / 1000)}s ago` }
      : { status: "stalled", detail: `Orca bot ${this.binding.bot} has not updated for ${Math.round(silentMs / 1000)}s` };
  }

  /** An Orca turn cannot be stopped from Larkin; the Host's watchdog replaces the session instead. */
  async cancel(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
    this.latestRequest = null;
  }
}

export function createOrcaRuntimeAdapter(dependencies: OrcaRuntimeDependencies = {}): RuntimeAdapter {
  const runOrca = dependencies.runOrca ?? defaultRunOrca;
  const loadBinding = dependencies.loadBinding ?? loadConfiguredBinding;
  const envFor = (extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...process.env, ...dependencies.env, ...extra });
  const executableFor = (env: NodeJS.ProcessEnv): string | null => dependencies.runOrca
    ? "orca" : resolveRuntimeExecutable(runtimeCommandFor("orca", env), env);
  const orcaFor = (executable: string, env: NodeJS.ProcessEnv) =>
    async (args: readonly string[], timeoutMs = COMMAND_TIMEOUT_MS) => envelope(await runOrca(executable, args, { env, timeoutMs }));

  return {
    id: "orca",
    capabilities: ORCA_CAPABILITIES,
    async probe(input): Promise<RuntimeReadiness> {
      const env = envFor(input.env);
      if (env.LARKIN_REPLY_MODE === "card") return CARD_MODE;
      const executable = executableFor(env);
      if (!executable) return { runtime: "orca", state: "missing", reason: "orca is not installed", nextAction: runtimeInstallNextAction("orca") };
      let binding: OrcaBinding;
      try { binding = await loadBinding(input.agentId, env); }
      catch (error) { return unbound(input.agentId, error instanceof Error ? error.message : String(error), executable); }
      const listed = await orcaFor(executable, env)(["agent", "list", "--json"]);
      if (!listed.ok) {
        return { runtime: "orca", state: "unavailable", executable, reason: `Orca is not reachable: orca agent list failed (${listed.error})`,
          nextAction: runtimeLoginNextAction("orca") };
      }
      if (!findOrcaChat(listed.result, binding.chat)) {
        return unbound(input.agentId, `Orca has no chat ${binding.chat} (bound to bot ${binding.bot}); it was closed or lives on another host`, executable);
      }
      return { runtime: "orca", state: "ready", executable };
    },
    async createSession(input: RuntimeSessionCreate): Promise<RuntimeSession> {
      const env = envFor(input.env);
      const executable = executableFor(env);
      if (!executable) throw new RuntimePrerequisiteError({ runtime: "orca", state: "missing", reason: "orca is not installed", nextAction: runtimeInstallNextAction("orca") });
      let binding: OrcaBinding;
      try { binding = await loadBinding(input.agentId, env); }
      catch (error) { throw new RuntimePrerequisiteError(unbound(input.agentId, error instanceof Error ? error.message : String(error))); }
      try {
        const botsRoot = dependencies.botsRoot ?? path.join(env.HOME || os.homedir(), ".orca", "bots");
        syncOrcaSoulSection(path.join(resolveOrcaBotDirectory(botsRoot, binding.bot), "SOUL.md"), orcaSoulSection(input.agentId, input.standingPrompt));
      } catch (error) {
        throw new RuntimePrerequisiteError({ runtime: "orca", state: "unavailable",
          reason: `Orca bot SOUL.md sync failed: ${error instanceof Error ? error.message : String(error)}`,
          nextAction: "Check the bot folder under ~/.orca/bots and the larkin markers in its SOUL.md, then retry." });
      }
      return new OrcaSession(binding, orcaFor(executable, env), {
        now: dependencies.now ?? Date.now,
        waitSeconds: dependencies.waitSeconds ?? WAIT_SECONDS,
        retryDelayMs: dependencies.retryDelayMs ?? RETRY_DELAY_MS,
      });
    },
  };
}
