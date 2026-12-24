import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TargetRootLayout, resolveConfigDir as resolveRootConfigDir } from "./root-layout.js";
import { exactMode, fsyncDirectoryOf } from "./secure-metadata.js";
import { CURRENT_RUNTIME_MODELS, type RuntimeModels } from "../runtime/runtime-model-catalog.js";
import { fromUserRuntime, isAdapterRuntime, isUserRuntime, toUserRuntime } from "../runtime/user-runtime.js";
import processInspect from "./process-inspect.cjs";
import type { ReplyMode } from "./reply-mode.js";

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;
export type { RuntimeModels } from "../runtime/runtime-model-catalog.js";
export {
  RUNTIME_OPTIONS, fromUserRuntime, isAdapterRuntime, isUserRuntime, runtimeOptionOf, runtimeOptionTarget, toUserRuntime,
} from "../runtime/user-runtime.js";
export type MentionPolicy = "require" | "free";
export type MentionPolicyOverride = MentionPolicy | "inherit";
export type InboxAuditEnabledOverride = boolean | "inherit";
export type InboxAuditIntervalOverride = number | "inherit";
export interface InboxAuditSettings {
  enabled?: boolean;
  intervalMs?: number;
}
export interface InboxAuditResolved {
  enabled: boolean;
  intervalMs: number;
}

export const AGENT_SANDBOXES = ["workspace-write", "danger-full-access"] as const;
export type AgentSandbox = typeof AGENT_SANDBOXES[number];
export const DEFAULT_AGENT_SANDBOX: AgentSandbox = "danger-full-access";
function isAgentSandbox(value: unknown): value is AgentSandbox {
  return typeof value === "string" && (AGENT_SANDBOXES as readonly string[]).includes(value);
}

export const DEFAULT_INBOX_AUDIT_INTERVAL_MS = 15 * 60_000;
export const MIN_INBOX_AUDIT_INTERVAL_MS = 60_000;
export const MAX_INBOX_AUDIT_INTERVAL_MS = 24 * 60 * 60_000;

export interface StoredAgent {
  runtime: string;
  model: string;
  effort?: string;
  /** Codex sandbox. Absent means danger-full-access (the historical default). */
  sandbox?: AgentSandbox;
  /** Codex Fast service tier. Stored only when on; absent follows the user's own Codex config. */
  fastMode?: true;
  /** Who delivers this Agent's IM replies. Absent follows the global replyMode. */
  replyMode?: ReplyMode;
  mentionPolicy?: MentionPolicy;
  chatMentionPolicies?: Record<string, MentionPolicy>;
  inboxAudit?: InboxAuditSettings;
  /** Orca runtime binding: the Orca bot and the chat (its Orca session id) that Larkin wakes. */
  orca?: OrcaAgentSettings;
  /** Generic ACP runtime launch configuration: explicit executable + argv array (never shell-joined). */
  acp?: AcpAgentSettings;
  createdAt?: string;
}

/** `chat` is the bare Orca session id of the bot chat, as `orca bot chats` lists it. Neither field is a secret. */
export interface OrcaAgentSettings {
  bot: string;
  chat: string;
}

/** Generic ACP runtime launch settings: explicit command + argv array (never shell-interpolated). */
export interface AcpAgentSettings {
  command: string;
  args: string[];
}

export interface HydratedAgent extends StoredAgent {
  name: string;
  agentId: string;
  feishuAppId: string;
  feishuProfile: string;
  workspaceDir: string;
  stateDir: string;
  larkConfigDir: string;
  /** Compatibility projection for older status consumers. Never stored in v4. */
  noMentionChats?: string[];
  /** Effective reply mode (this Agent's own, else the global one) so Runtime agent snapshots carry it. */
  replyMode?: ReplyMode;
  /** This Agent's own stored reply mode; only this one is written back per Agent. */
  agentReplyMode?: ReplyMode;
  [key: string]: unknown;
}

export interface HydratedConfig {
  version: 4;
  serverId: string | null;
  mentionPolicy: MentionPolicy;
  inboxAudit?: InboxAuditResolved;
  /** Who delivers IM replies; absent means the Runtime process default (LARKIN_REPLY_MODE, else cli). */
  replyMode?: ReplyMode;
  configDir: string;
  larkinHome: string;
  larkConfigDir: string;
  activeAgent: string | null;
  agents: Record<string, HydratedAgent>;
  [key: string]: unknown;
}

export type ConfigMutation =
  | { kind: "set-global-mention"; value: MentionPolicy }
  | { kind: "set-agent-mention"; agentId: string; value: MentionPolicyOverride }
  | { kind: "set-chat-mention"; agentId: string; chatId: string; value: MentionPolicyOverride }
  | { kind: "set-global-inbox-audit"; enabled?: boolean; intervalMs?: number }
  | { kind: "set-agent-inbox-audit"; agentId: string; enabled?: InboxAuditEnabledOverride; intervalMs?: InboxAuditIntervalOverride }
  | { kind: "set-global-reply-mode"; value: ReplyMode }
  | { kind: "set-agent-reply-mode"; agentId: string; value: ReplyMode }
  | { kind: "set-agent-runtime"; agentId: string; runtime: string; model?: string }
  | { kind: "set-agent-model"; agentId: string; model: string }
  | { kind: "set-agent-effort"; agentId: string; effort: string | null }
  | { kind: "set-agent-sandbox"; agentId: string; value: AgentSandbox }
  | { kind: "set-agent-fast-mode"; agentId: string; value: boolean }
  | { kind: "set-agent-orca"; agentId: string; bot: string; chat: string }
  | { kind: "set-agent-acp"; agentId: string; command: string; args: string[] };

export type ConfigAuthority = { kind: "user" } | { kind: "agent"; agentId: string };
export interface ConfigMutationResult {
  revision: string;
  previousRevision: string;
  changedScope: "global" | "agent" | "chat";
  agentId?: string;
  persisted: true;
  applyState: "applied" | "saved_not_applied";
  config: HydratedConfig;
}

interface RuntimeApplyRecord { persistedSignature: string; appliedSignature: string | null }
interface ConfigApplyFile { version: 1; persistedRevision: string; agents: Record<string, RuntimeApplyRecord> }

const TOP_FIELDS_V3 = new Set(["version", "serverId", "activeAgent", "agents"]);
const TOP_FIELDS_V4 = new Set(["version", "serverId", "mentionPolicy", "activeAgent", "agents"]);
const OPTIONAL_TOP_FIELDS_V4 = new Set(["inboxAudit", "replyMode"]);
const AGENT_FIELDS_V3 = new Set(["runtime", "model", "effort", "noMentionChats", "createdAt"]);
const AGENT_FIELDS_V4 = new Set(["runtime", "model", "effort", "sandbox", "fastMode", "replyMode", "mentionPolicy", "chatMentionPolicies", "inboxAudit", "orca", "acp", "createdAt"]);
const ORCA_FIELDS = new Set(["bot", "chat"]);
const ACP_FIELDS = new Set(["command", "args"]);
const ORCA_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const ORCA_CARD_REPLY_REASON = "orca runtime 只支持 cli 回复模式（Orca bot 用 larkin im 命令回复，Larkin 无法把它的输出流进卡片）";
const LEGACY_AGENT_FIELDS = new Set(["piDistribution", "runtimeOption", "processingEye"]);
const INBOX_AUDIT_FIELDS = new Set(["enabled", "intervalMs"]);
const APP_ID = /^cli_[A-Za-z0-9]+$/;
const CHAT_ID = /^oc_[A-Za-z0-9_-]+$/;
const PI_EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const CODEX_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ANTIGRAVITY_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ACP_EFFORT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PI_MODEL = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._:@+-]+)?$/;
const CODEX_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,127}$/;
const CURSOR_MODEL = /^[A-Za-z0-9][A-Za-z0-9._\[\]=,-]{0,159}$/;
const ANTIGRAVITY_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ACP_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]=,@+-]{0,191}$/;
const CONFIG_LIMIT_BYTES = 1024 * 1024;
const PROFILE_MIGRATION_ROLLBACK_LIMIT_BYTES = 64 * 1024 * 1024;
const LOCK_RETRIES = 200;
const MALFORMED_LOCK_GRACE_MS = 5_000;
let runtimeModels: RuntimeModels | undefined;

interface ConfigLockRecord { pid: number; processStartToken: string; nonce: string; createdAt: string }

function isPlainObject(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function validateRuntimeModels(catalog: unknown): RuntimeModels {
  if (!isPlainObject(catalog) || Object.keys(catalog).length === 0) throw new Error("runtime 模型目录必须是非空 object");
  for (const [runtime, models] of Object.entries(catalog)) {
    if (!runtime || !Array.isArray(models) || models.length === 0) throw new Error(`runtime 模型目录 ${runtime || "<empty>"} 必须是非空数组`);
    for (const [index, model] of models.entries()) {
      if (!isPlainObject(model) || typeof model.id !== "string" || !model.id) throw new Error(`runtime 模型目录 ${runtime}[${index}].id 必须是非空字符串`);
    }
  }
  return catalog as RuntimeModels;
}

export function loadRuntimeModels(): RuntimeModels {
  if (runtimeModels !== undefined) return runtimeModels;
  runtimeModels = validateRuntimeModels(structuredClone(CURRENT_RUNTIME_MODELS));
  return runtimeModels;
}

export function defaultModelFor(runtime: string): string {
  const adapter = isUserRuntime(runtime) ? fromUserRuntime(runtime).runtime : runtime;
  const models = loadRuntimeModels()[adapter];
  if (!models) throw new Error(`runtime 模型目录不存在 runtime: ${runtime}`);
  return models[0].id;
}

export function resolveConfigDir(env: Env = process.env): string {
  return resolveRootConfigDir(env, os.homedir());
}

export function resolveLarkConfigDir(env: Env = process.env, configDir = resolveConfigDir(env)): string {
  return env.LARKSUITE_CLI_CONFIG_DIR || path.join(configDir, "lark-cli-config");
}

export function resolveRuntimeAuthority(env: Env = process.env): string | null {
  const primary = env.LARKIN_AGENT_ID || null;
  if (primary && !APP_ID.test(primary)) throw new Error("Runtime Agent 身份标记格式无效");
  return primary;
}

function assertAllowedFields(object: Obj, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(object)) if (!allowed.has(key)) throw new Error(`${label} 含不支持字段 ${key}`);
}

function assertPolicy(value: unknown, label: string): asserts value is MentionPolicy {
  if (value !== "require" && value !== "free") throw new Error(`${label} 只允许 require/free`);
}

function assertReplyMode(value: unknown, label: string): asserts value is ReplyMode {
  if (value !== "card" && value !== "cli") throw new Error(`${label} 只允许 card/cli`);
}

/**
 * The single write-time card guard (setup and every mutation, whichever one changed
 * runtime or reply mode): an orca Agent must reply through cli. Loading stays lenient.
 */
function assertOrcaAgentsUseCliReplyMode(config: HydratedConfig): void {
  const offenders = Object.entries(config.agents).filter(([, agent]) => agent.runtime === "orca" && agent.replyMode === "card");
  if (offenders.length) throw new Error(`${ORCA_CARD_REPLY_REASON}；回复模式会是 card 的 orca Agent：${offenders.map(([agentId]) => agentId).join(", ")}，先把它们设为 cli 或换 runtime`);
}

function parseStoredOrca(value: unknown, label: string): OrcaAgentSettings {
  if (!isPlainObject(value)) throw new Error(`${label} 必须是普通 object`);
  assertAllowedFields(value, ORCA_FIELDS, label);
  if (typeof value.bot !== "string" || !value.bot.trim() || value.bot.length > 128 || /[\u0000-\u001f\u007f]/.test(value.bot)) {
    throw new Error(`${label}.bot 必须是 1–128 个字符的单行 Orca bot 名`);
  }
  if (typeof value.chat !== "string" || !ORCA_CHAT_ID.test(value.chat)) {
    throw new Error(`${label}.chat 格式无效（应为 orca bot chats 列出的对话 id）`);
  }
  return { bot: value.bot, chat: value.chat };
}

function parseStoredAcp(value: unknown, label: string): AcpAgentSettings {
  if (!isPlainObject(value)) throw new Error(`${label} 必须是普通 object`);
  assertAllowedFields(value, ACP_FIELDS, label);
  if (typeof value.command !== "string") throw new Error(`${label}.command 必须是字符串`);
  const command = value.command.trim();
  if (!command || command.length > 512 || /[\u0000-\u001f\u007f]/.test(command) || command.startsWith("-")) {
    throw new Error(`${label}.command 格式无效（必须是 1–512 个字符的单行可执行命令或路径，且不能以 - 开头）`);
  }
  if ((command.includes("/") || command.includes("\\")) && !path.isAbsolute(command)) {
    throw new Error(`${label}.command 不能使用相对路径，请填写 PATH 中的命令名或绝对路径`);
  }
  let args: string[] = [];
  if (Object.hasOwn(value, "args")) {
    if (!Array.isArray(value.args) || value.args.length > 64) {
      throw new Error(`${label}.args 必须是最多 64 项的字符串数组`);
    }
    args = value.args.map((entry, index) => {
      if (typeof entry !== "string" || entry.length > 1024 || /[\u0000-\u001f\u007f]/.test(entry)) {
        throw new Error(`${label}.args[${index}] 必须是长度不超过 1024 且不含控制字符的字符串`);
      }
      return entry;
    });
  }
  return { command, args };
}

export function assertInboxAuditInterval(value: unknown, label = "inbox-audit interval"): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_INBOX_AUDIT_INTERVAL_MS || value > MAX_INBOX_AUDIT_INTERVAL_MS) {
    throw new Error(`${label} 必须是 ${MIN_INBOX_AUDIT_INTERVAL_MS}–${MAX_INBOX_AUDIT_INTERVAL_MS} 毫秒`);
  }
}

export function parseInboxAuditInterval(value: string): number {
  if (typeof value !== "string" || !value) throw new Error("inbox-audit interval 不能为空");
  let milliseconds: number;
  if (/^[1-9]\d*$/.test(value)) milliseconds = Number(value);
  else {
    const match = /^([1-9]\d*)(m|h)$/.exec(value);
    if (!match) throw new Error("inbox-audit interval 只允许 15m/1h 或 60000–86400000 毫秒");
    milliseconds = Number(match[1]) * (match[2] === "h" ? 3_600_000 : 60_000);
  }
  assertInboxAuditInterval(milliseconds);
  return milliseconds;
}

export function formatInboxAuditInterval(intervalMs: number): string {
  if (intervalMs % 3_600_000 === 0) return `${intervalMs / 3_600_000}h`;
  if (intervalMs % 60_000 === 0) return `${intervalMs / 60_000}m`;
  return `${intervalMs}ms`;
}

function parseStoredInboxAudit(value: unknown, label: string): InboxAuditSettings {
  if (!isPlainObject(value)) throw new Error(`${label} 必须是普通 object`);
  assertAllowedFields(value, INBOX_AUDIT_FIELDS, label);
  const settings: InboxAuditSettings = {};
  if (Object.hasOwn(value, "enabled")) {
    if (typeof value.enabled !== "boolean") throw new Error(`${label}.enabled 必须是 boolean`);
    settings.enabled = value.enabled;
  }
  if (Object.hasOwn(value, "intervalMs")) {
    assertInboxAuditInterval(value.intervalMs, `${label}.intervalMs`);
    settings.intervalMs = value.intervalMs;
  }
  return settings;
}

function resolvedInboxAudit(settings: InboxAuditSettings | undefined): InboxAuditResolved {
  return {
    enabled: settings?.enabled ?? false,
    intervalMs: settings?.intervalMs ?? DEFAULT_INBOX_AUDIT_INTERVAL_MS,
  };
}

function dropRetiredProcessingEye(raw: Obj): void {
  delete raw.processingEye;
  if (!isPlainObject(raw.agents)) return;
  for (const agent of Object.values(raw.agents)) {
    if (isPlainObject(agent)) delete agent.processingEye;
  }
}

export function inboxAuditMutationFromCli(input: {
  scope: string;
  enabled: string | undefined;
  interval: string | undefined;
  agentId: string;
}): ConfigMutation {
  if (input.scope === "global") {
    if (input.enabled !== "on" && input.enabled !== "off") {
      throw new Error("用法: larkin config inbox-audit global <on|off> [--interval <15m|1h>]");
    }
    const mutation: Extract<ConfigMutation, { kind: "set-global-inbox-audit" }> = {
      kind: "set-global-inbox-audit", enabled: input.enabled === "on",
    };
    if (input.interval !== undefined) {
      if (input.interval === "inherit") throw new Error("全局 inbox-audit 不支持 interval=inherit");
      mutation.intervalMs = parseInboxAuditInterval(input.interval);
    }
    return mutation;
  }
  if (input.scope === "agent") {
    if (input.enabled !== "on" && input.enabled !== "off" && input.enabled !== "inherit") {
      throw new Error("用法: larkin config inbox-audit agent <inherit|on|off> [--agent <App ID>] [--interval <15m|inherit>]");
    }
    const mutation: Extract<ConfigMutation, { kind: "set-agent-inbox-audit" }> = {
      kind: "set-agent-inbox-audit", agentId: input.agentId,
      enabled: input.enabled === "inherit" ? "inherit" : input.enabled === "on",
    };
    if (input.interval !== undefined) {
      mutation.intervalMs = input.interval === "inherit" ? "inherit" : parseInboxAuditInterval(input.interval);
    }
    return mutation;
  }
  throw new Error("inbox-audit scope 只支持 global/agent");
}

function assertModel(runtime: string, model: string): void {
  if (model === "default") return;
  const safe = runtime === "pi" ? PI_MODEL.test(model)
    : runtime === "codex" ? CODEX_MODEL.test(model)
      : runtime === "claude" ? CLAUDE_MODEL.test(model)
        : runtime === "cursor" ? CURSOR_MODEL.test(model)
          : runtime === "antigravity" ? ANTIGRAVITY_MODEL.test(model)
            : runtime === "acp" ? ACP_MODEL.test(model) : false;
  if (!safe) throw new Error(`${runtime} model 格式不安全：${model}`);
}

function runtimeSupportsEffort(runtime: string, effort: string): boolean {
  return runtime === "pi" ? PI_EFFORTS.has(effort)
    : runtime === "codex" ? CODEX_EFFORTS.has(effort)
      : runtime === "claude" ? CLAUDE_EFFORTS.has(effort)
        : runtime === "antigravity" ? ANTIGRAVITY_EFFORTS.has(effort)
          : runtime === "acp" ? ACP_EFFORT.test(effort) : false;
}

function takeLegacyAgentFields(agent: Obj): Obj {
  const cleaned: Obj = {};
  for (const [field, value] of Object.entries(agent)) {
    if (!LEGACY_AGENT_FIELDS.has(field)) cleaned[field] = value;
  }
  return cleaned;
}

function isLegacyBuiltinAgentRecord(agent: unknown): boolean {
  if (!isPlainObject(agent)) return false;
  return agent.piDistribution === "builtin" || agent.runtime === "builtin-pi" || agent.runtimeOption === "builtin-pi";
}

function canonicalizeLegacyStoredAgent(key: string, agent: Obj): Obj {
  const cleaned = takeLegacyAgentFields(agent);
  if (cleaned.runtime === "builtin-pi" || isLegacyBuiltinAgentRecord(agent)) cleaned.runtime = "pi";
  if (typeof cleaned.runtime !== "string" || !cleaned.runtime) throw new Error(`Agent ${key}.runtime 必须是非空字符串`);
  return cleaned;
}

function validateStoredAgent(key: string, agent: unknown, version: 3 | 4): asserts agent is Obj {
  if (!APP_ID.test(key)) throw new Error(`Agent key 必须是安全的飞书 App ID（cli_ + ASCII 字母数字）：${key}`);
  if (!isPlainObject(agent)) throw new Error(`Agent ${key} 必须是普通 object`);
  const canonical = canonicalizeLegacyStoredAgent(key, agent);
  assertAllowedFields(canonical, version === 3 ? AGENT_FIELDS_V3 : AGENT_FIELDS_V4, `Agent ${key}`);
  if (typeof canonical.runtime !== "string" || !canonical.runtime) throw new Error(`Agent ${key}.runtime 必须是非空字符串`);
  if (!isAdapterRuntime(canonical.runtime)) throw new Error(`Agent ${key}.runtime 未知：${canonical.runtime}`);
  if (typeof canonical.model !== "string" || !canonical.model) throw new Error(`Agent ${key}.model 必须是非空字符串`);
  assertModel(canonical.runtime, canonical.model);
  Object.assign(agent, canonical);
  for (const field of LEGACY_AGENT_FIELDS) delete agent[field];

  if (Object.hasOwn(agent, "effort") && (typeof agent.effort !== "string" || !agent.effort)) throw new Error(`Agent ${key}.effort 必须是非空字符串`);
  if (agent.model === "default" && Object.hasOwn(agent, "effort")) throw new Error(`Agent ${key}.model=default 时不能保存 effort`);
  if (typeof agent.effort === "string") {
    if (!runtimeSupportsEffort(canonical.runtime, agent.effort)) throw new Error(`Agent ${key}.effort=${agent.effort} 不在 ${canonical.runtime} 安全档位中`);
  }
  if (version === 4 && Object.hasOwn(agent, "sandbox") && !isAgentSandbox(agent.sandbox)) throw new Error(`Agent ${key}.sandbox 必须是 ${AGENT_SANDBOXES.join(" / ")}`);
  if (version === 4 && Object.hasOwn(agent, "fastMode")) {
    if (agent.fastMode !== true) throw new Error(`Agent ${key}.fastMode 只能是 true（关闭时不保存）`);
    if (canonical.runtime !== "codex") throw new Error(`Agent ${key}.fastMode 只适用于 codex`);
  }
  if (version === 3 && Object.hasOwn(agent, "noMentionChats")) {
    if (!Array.isArray(agent.noMentionChats) || agent.noMentionChats.some((chat) => typeof chat !== "string" || !CHAT_ID.test(chat))) {
      throw new Error(`Agent ${key}.noMentionChats 必须是安全的群 ID 字符串数组`);
    }
  }
  if (version === 4 && Object.hasOwn(agent, "replyMode")) assertReplyMode(agent.replyMode, `Agent ${key}.replyMode`);
  if (version === 4 && Object.hasOwn(agent, "mentionPolicy")) assertPolicy(agent.mentionPolicy, `Agent ${key}.mentionPolicy`);
  if (version === 4 && Object.hasOwn(agent, "inboxAudit")) parseStoredInboxAudit(agent.inboxAudit, `Agent ${key}.inboxAudit`);
  if (version === 4 && Object.hasOwn(agent, "orca")) parseStoredOrca(agent.orca, `Agent ${key}.orca`);
  if (version === 4 && Object.hasOwn(agent, "acp")) parseStoredAcp(agent.acp, `Agent ${key}.acp`);
  if (version === 4 && Object.hasOwn(agent, "chatMentionPolicies")) {
    if (!isPlainObject(agent.chatMentionPolicies)) throw new Error(`Agent ${key}.chatMentionPolicies 必须是普通 object`);
    for (const [chatId, policy] of Object.entries(agent.chatMentionPolicies)) {
      if (!CHAT_ID.test(chatId)) throw new Error(`Agent ${key}.chatMentionPolicies 群 ID 不安全：${chatId}`);
      assertPolicy(policy, `Agent ${key}.chatMentionPolicies.${chatId}`);
    }
  }
  if (Object.hasOwn(agent, "createdAt") && (typeof agent.createdAt !== "string" || !agent.createdAt || !Number.isFinite(Date.parse(agent.createdAt)))) {
    throw new Error(`Agent ${key}.createdAt 格式无效`);
  }
}

function hydratedStoredAgent(key: string, agent: Obj, version: 3 | 4): StoredAgent & { noMentionChats?: string[] } {
  const chatMentionPolicies: Record<string, MentionPolicy> = {};
  if (version === 3) {
    for (const chatId of (agent.noMentionChats as string[] | undefined) || []) chatMentionPolicies[chatId] = "free";
  } else if (isPlainObject(agent.chatMentionPolicies)) {
    for (const [chatId, policy] of Object.entries(agent.chatMentionPolicies)) chatMentionPolicies[chatId] = policy as MentionPolicy;
  }
  return {
    runtime: agent.runtime as string,
    model: agent.model as string,
    ...(typeof agent.effort === "string" ? { effort: agent.effort } : {}),
    ...(version === 4 && isAgentSandbox(agent.sandbox) ? { sandbox: agent.sandbox } : {}),
    ...(version === 4 && agent.fastMode === true ? { fastMode: true as const } : {}),
    ...(version === 4 && (agent.replyMode === "card" || agent.replyMode === "cli") ? { replyMode: agent.replyMode } : {}),
    ...(version === 4 && (agent.mentionPolicy === "require" || agent.mentionPolicy === "free") ? { mentionPolicy: agent.mentionPolicy } : {}),
    ...(version === 4 && Object.hasOwn(agent, "inboxAudit") ? { inboxAudit: parseStoredInboxAudit(agent.inboxAudit, `Agent ${key}.inboxAudit`) } : {}),
    ...(version === 4 && Object.hasOwn(agent, "orca") ? { orca: parseStoredOrca(agent.orca, `Agent ${key}.orca`) } : {}),
    ...(version === 4 && Object.hasOwn(agent, "acp") ? { acp: parseStoredAcp(agent.acp, `Agent ${key}.acp`) } : {}),
    ...(Object.keys(chatMentionPolicies).length ? { chatMentionPolicies, noMentionChats: Object.entries(chatMentionPolicies).filter(([, policy]) => policy === "free").map(([chatId]) => chatId) } : {}),
    ...(typeof agent.createdAt === "string" ? { createdAt: agent.createdAt } : {}),
  };
}

export function hydrateAgent(key: string, agent: StoredAgent & { noMentionChats?: string[] }, configDir: string): HydratedAgent {
  const layout = TargetRootLayout.fromConfigDir(configDir);
  return {
    name: key, agentId: key, feishuAppId: key, feishuProfile: key,
    runtime: agent.runtime, model: agent.model,
    workspaceDir: layout.workspaceDir(key), stateDir: layout.agentStateDir(key),
    larkConfigDir: path.join(layout.agentStateDir(key), "lark-cli-config"),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.sandbox ? { sandbox: agent.sandbox } : {}),
    ...(agent.fastMode ? { fastMode: true as const } : {}),
    ...(agent.replyMode ? { replyMode: agent.replyMode, agentReplyMode: agent.replyMode } : {}),
    ...(agent.mentionPolicy ? { mentionPolicy: agent.mentionPolicy } : {}),
    ...(agent.inboxAudit ? { inboxAudit: { ...agent.inboxAudit } } : {}),
    ...(agent.orca ? { orca: { ...agent.orca } } : {}),
    ...(agent.acp ? { acp: { command: agent.acp.command, args: [...agent.acp.args] } } : {}),
    ...(agent.chatMentionPolicies ? { chatMentionPolicies: { ...agent.chatMentionPolicies } } : {}),
    ...(agent.noMentionChats ? { noMentionChats: [...agent.noMentionChats] } : {}),
    ...(agent.createdAt ? { createdAt: agent.createdAt } : {}),
  };
}

export function normalizeConfig(raw: unknown, configDir: string, { mint }: { mint?: () => string } = {}): HydratedConfig {
  const layout = TargetRootLayout.fromConfigDir(configDir);
  if (raw === null) return {
    version: 4, serverId: typeof mint === "function" ? mint() : null, mentionPolicy: "require",
    configDir: layout.configDir, larkinHome: layout.larkinHome, larkConfigDir: resolveLarkConfigDir({}, layout.root), activeAgent: null, agents: {},
  };
  if (!isPlainObject(raw)) throw new Error("config 必须是普通 object");
  dropRetiredProcessingEye(raw);
  const version = raw.version;
  if (version !== 3 && version !== 4) throw new Error("不支持该配置格式：larkin 只接受 version=3/4");
  const topFields = version === 3 ? TOP_FIELDS_V3 : TOP_FIELDS_V4;
  assertAllowedFields(raw, version === 4 ? new Set([...TOP_FIELDS_V4, ...OPTIONAL_TOP_FIELDS_V4]) : topFields, "config");
  for (const field of topFields) if (!Object.hasOwn(raw, field)) throw new Error(`config 缺少必需字段 ${field}`);
  if (typeof raw.serverId !== "string" || !raw.serverId) throw new Error("config.serverId 必须是非空字符串");
  if (version === 4) assertPolicy(raw.mentionPolicy, "config.mentionPolicy");
  if (version === 4 && Object.hasOwn(raw, "replyMode")) assertReplyMode(raw.replyMode, "config.replyMode");
  if (raw.activeAgent !== null && typeof raw.activeAgent !== "string") throw new Error("config.activeAgent 必须是字符串或 null");
  if (!isPlainObject(raw.agents)) throw new Error("config.agents 必须是普通 object");
  for (const [key, agent] of Object.entries(raw.agents)) validateStoredAgent(key, agent, version);
  if (raw.activeAgent !== null && !Object.hasOwn(raw.agents, raw.activeAgent)) throw new Error(`config.activeAgent 指向不存在的 Agent：${raw.activeAgent}`);
  const replyMode = version === 4 && Object.hasOwn(raw, "replyMode") ? raw.replyMode as ReplyMode : undefined;
  const agents: Record<string, HydratedAgent> = {};
  for (const [key, agent] of Object.entries(raw.agents)) {
    agents[key] = hydrateAgent(key, hydratedStoredAgent(key, agent as Obj, version), layout.root);
    if (replyMode && !agents[key].agentReplyMode) agents[key].replyMode = replyMode;
  }
  const inboxAudit = version === 4 && Object.hasOwn(raw, "inboxAudit")
    ? resolvedInboxAudit(parseStoredInboxAudit(raw.inboxAudit, "config.inboxAudit"))
    : undefined;
  return {
    version: 4, serverId: raw.serverId, mentionPolicy: version === 4 ? raw.mentionPolicy as MentionPolicy : "require",
    ...(inboxAudit ? { inboxAudit } : {}),
    ...(replyMode ? { replyMode } : {}),
    configDir: layout.configDir, larkinHome: layout.larkinHome, larkConfigDir: resolveLarkConfigDir({}, layout.root), activeAgent: raw.activeAgent as string | null, agents,
  };
}

export function assertPrivateConfigMetadata(metadata: { regularFile: boolean; uid: number; mode: number }, label = "配置文件"): void {
  if (!metadata.regularFile) throw new Error(`${label} 必须是普通文件`);
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error(`${label} owner 不是当前用户`);
  if (!exactMode(metadata, 0o600)) throw new Error(`${label} 权限必须是 0600`);
}

function readBoundedPrivateFile(file: string, limit: number, label: string): Buffer {
  let fd: number | null = null;
  try {
    const initial = fs.lstatSync(file);
    if (initial.isSymbolicLink()) throw new Error(`${label} 不允许 symlink`);
    if (!initial.isFile()) throw new Error(`${label} 必须是普通文件`);
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd);
    assertPrivateConfigMetadata({ regularFile: before.isFile(), uid: before.uid, mode: before.mode }, label);
    if (before.nlink !== 1) throw new Error(`${label} 必须是未共享的普通文件`);
    if (before.size > limit) throw new Error(`${label} 超过 ${limit} bytes`);
    const bytes = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < before.size) {
      const read = fs.readSync(fd, bytes, offset, before.size - offset, null);
      if (read === 0) throw new Error(`${label} 读取期间发生变化`);
      offset += read;
    }
    const after = fs.fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.nlink !== before.nlink
        || after.uid !== before.uid || after.gid !== before.gid || after.mode !== before.mode) throw new Error(`${label} 读取期间发生变化`);
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${label} 不允许 symlink`);
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
function readPrivateFile(file: string, root: string, limit: number, label: string): Buffer | null {
  try {
    const rootReal = fs.realpathSync(root);
    const parentReal = fs.realpathSync(path.dirname(file));
    if (parentReal !== rootReal) throw new Error(`${label} 必须位于 canonical config root 内`);
    return readBoundedPrivateFile(file, limit, label);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readConfigFile(file: string, root = path.dirname(file)): { raw: unknown; bytes: Buffer } {
  try {
    const bytes = readPrivateFile(file, root, CONFIG_LIMIT_BYTES, "配置文件");
    if (bytes === null) return { raw: null, bytes: Buffer.alloc(0) };
    return { raw: JSON.parse(bytes.toString("utf8")), bytes };
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`配置文件无法解析 ${file}: ${error.message}`);
    throw error;
  }
}

function collectLegacyBuiltinAgentIds(raw: unknown): string[] {
  if (!isPlainObject(raw) || !isPlainObject(raw.agents)) return [];
  return Object.entries(raw.agents).filter(([, agent]) => isLegacyBuiltinAgentRecord(agent)).map(([agentId]) => agentId);
}

function ownedPiProviderDirectory(configDir: string, agentId: string): string {
  if (!APP_ID.test(agentId)) throw new Error(`Pi Agent ID 格式无效：${agentId}`);
  return path.join(path.resolve(configDir), "providers", "pi", agentId);
}

function userPiHome(env: Env): string {
  const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME : os.homedir();
  return path.resolve(home, ".pi");
}

function isInsideOrEqual(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function pathExists(target: string): boolean {
  try { fs.lstatSync(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function shouldSkipOwnedPiDeletion(configDir: string, expected: string, env: Env): string | null {
  let userPi: string;
  try { userPi = fs.realpathSync(userPiHome(env)); }
  catch { userPi = path.resolve(userPiHome(env)); }
  let configRoot: string;
  try { configRoot = fs.realpathSync(path.resolve(configDir)); }
  catch { configRoot = path.resolve(configDir); }
  let resolvedExpected: string;
  try { resolvedExpected = fs.realpathSync(path.resolve(expected)); }
  catch { resolvedExpected = path.resolve(expected); }
  if (isInsideOrEqual(configRoot, userPi)) return "config root is inside the user ~/.pi directory";
  if (isInsideOrEqual(resolvedExpected, userPi)) return "owned Pi directory is inside the user ~/.pi directory";
  return null;
}

function deleteOwnedPiProviderDirectory(configDir: string, agentId: string, env: Env = process.env): void {
  const expected = ownedPiProviderDirectory(configDir, agentId);
  const skip = shouldSkipOwnedPiDeletion(configDir, expected, env);
  if (skip) {
    process.stderr.write(`[larkin] skipped leftover builtin Pi directory for ${agentId}: ${skip}\n`);
    return;
  }
  const parent = path.dirname(expected);
  if (!pathExists(parent) || !pathExists(expected)) return;
  assertNoSymlinkAncestors(expected);
  const rootReal = fs.realpathSync(path.resolve(configDir));
  const parentReal = fs.realpathSync(parent);
  const relative = path.relative(rootReal, parentReal);
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("owned Pi provider directory escaped the config root");
  }
  if (path.basename(parent) !== "pi" || path.basename(path.dirname(parent)) !== "providers") {
    throw new Error("owned Pi provider directory is not providers/pi/<agentId>");
  }
  const stat = fs.lstatSync(expected);
  if (stat.isSymbolicLink()) throw new Error("owned Pi provider directory is a symlink");
  if (!stat.isDirectory()) throw new Error("owned Pi provider directory must be a directory");
  fs.rmSync(expected, { recursive: true, force: false });
}

function rewriteLegacyBuiltinAgents(raw: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(raw.agents)) return raw;
  const legacyIds = new Set(collectLegacyBuiltinAgentIds(raw));
  if (legacyIds.size === 0) return raw;
  const agents: Record<string, unknown> = {};
  for (const [agentId, agent] of Object.entries(raw.agents)) {
    if (!legacyIds.has(agentId) || !isPlainObject(agent)) {
      agents[agentId] = agent;
      continue;
    }
    const next = takeLegacyAgentFields(agent);
    if (next.runtime === "builtin-pi" || isLegacyBuiltinAgentRecord(agent)) next.runtime = "pi";
    agents[agentId] = next;
  }
  return { ...raw, agents };
}

function persistLegacyBuiltinMigration(layout: TargetRootLayout, opts: { mint?: () => string }, env: Env): { raw: unknown; bytes: Buffer } {
  const current = readConfigFile(layout.configFile, layout.root);
  const migratedIds = collectLegacyBuiltinAgentIds(current.raw);
  if (migratedIds.length === 0) return current;
  const rewritten = rewriteLegacyBuiltinAgents(current.raw);
  const config = normalizeConfig(structuredClone(rewritten), layout.root, opts);
  const bytes = atomicWriteConfig(layout.configFile, rewritten);
  for (const agentId of migratedIds) {
    const agent = config.agents[agentId];
    const model = typeof agent?.model === "string" ? agent.model : "unknown";
    process.stderr.write(`[larkin] migrated Agent ${agentId} from builtin-pi to pi (model=${model})\n`);
    try { deleteOwnedPiProviderDirectory(layout.root, agentId, env); }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[larkin] failed to delete leftover builtin Pi directory for ${agentId}: ${reason}\n`);
    }
  }
  return { raw: rewritten, bytes };
}

export function loadConfig(env: Env = process.env, opts: { mint?: () => string } = {}): { configDir: string; file: string; revision: string; config: HydratedConfig } {
  const layout = TargetRootLayout.fromConfigDir(resolveConfigDir(env));
  const initial = readConfigFile(layout.configFile, layout.root);
  const { raw, bytes } = collectLegacyBuiltinAgentIds(initial.raw).length
    ? withConfigLock(layout, () => persistLegacyBuiltinMigration(layout, opts, env))
    : initial;
  return { configDir: layout.configDir, file: layout.configFile, revision: revision(bytes), config: normalizeConfig(raw, layout.root, opts) };
}

export function selectAgent(config: HydratedConfig, env: Env = process.env): HydratedAgent {
  const agents = config.agents || {};
  const runtimeAgentId = resolveRuntimeAuthority(env);
  if (runtimeAgentId) {
    if (!agents[runtimeAgentId]) throw new Error(`Agent 不存在或未配置：${runtimeAgentId}`);
    return agents[runtimeAgentId];
  }
  if (!config.activeAgent) throw new Error("未配置 activeAgent，无法选择 Agent");
  if (!agents[config.activeAgent]) throw new Error(`activeAgent 指向不存在的 Agent：${config.activeAgent}`);
  return agents[config.activeAgent];
}

export function toStored(config: HydratedConfig): {
  version: 4; serverId: string | null; mentionPolicy: MentionPolicy; inboxAudit?: InboxAuditResolved; replyMode?: ReplyMode;
  activeAgent: string | null; agents: Record<string, StoredAgent>;
} {
  const out: ReturnType<typeof toStored> = {
    version: 4, serverId: config.serverId, mentionPolicy: config.mentionPolicy, activeAgent: config.activeAgent, agents: {},
  };
  if (config.inboxAudit) out.inboxAudit = { enabled: config.inboxAudit.enabled, intervalMs: config.inboxAudit.intervalMs };
  if (config.replyMode) out.replyMode = config.replyMode;
  for (const [key, agent] of Object.entries(config.agents || {})) {
    const stored: StoredAgent = { runtime: agent.runtime, model: agent.model };
    if (typeof agent.effort === "string" && agent.effort) stored.effort = agent.effort;
    if (agent.sandbox && agent.sandbox !== DEFAULT_AGENT_SANDBOX) stored.sandbox = agent.sandbox;
    if (agent.fastMode === true) stored.fastMode = true;
    if (agent.agentReplyMode) stored.replyMode = agent.agentReplyMode;
    if (agent.mentionPolicy) stored.mentionPolicy = agent.mentionPolicy;
    if (agent.chatMentionPolicies && Object.keys(agent.chatMentionPolicies).length) stored.chatMentionPolicies = { ...agent.chatMentionPolicies };
    if (agent.inboxAudit && (agent.inboxAudit.enabled !== undefined || agent.inboxAudit.intervalMs !== undefined)) {
      stored.inboxAudit = { ...agent.inboxAudit };
    }
    if (agent.orca) stored.orca = { bot: agent.orca.bot, chat: agent.orca.chat };
    if (agent.acp) stored.acp = { command: agent.acp.command, args: [...agent.acp.args] };
    if (typeof agent.createdAt === "string" && agent.createdAt) stored.createdAt = agent.createdAt;
    out.agents[key] = stored;
  }
  return out;
}

export function resolveMentionPolicy(config: HydratedConfig, agentId: string, chatId: string): { effective: MentionPolicy; source: "chat" | "agent" | "global" } {
  const agent = config.agents[agentId];
  if (!agent) throw new Error(`Agent 不存在：${agentId}`);
  const chat = agent.chatMentionPolicies?.[chatId];
  if (chat) return { effective: chat, source: "chat" };
  if (agent.mentionPolicy) return { effective: agent.mentionPolicy, source: "agent" };
  return { effective: config.mentionPolicy, source: "global" };
}

/** Resolve non-chat event policy. Deliberately has no chat-id input and never reads per-chat overrides. */
export function resolveAgentGlobalMentionPolicy(config: HydratedConfig, agentId: string): {
  effective: MentionPolicy;
  source: "agent" | "global";
} {
  const agent = config.agents[agentId];
  if (!agent) throw new Error(`Agent 不存在：${agentId}`);
  if (agent.mentionPolicy) return { effective: agent.mentionPolicy, source: "agent" };
  return { effective: config.mentionPolicy, source: "global" };
}

export function resolveInboxAuditSchedule(config: HydratedConfig, agentId: string): InboxAuditResolved & {
  enabledSource: "agent" | "global" | "default";
  intervalSource: "agent" | "global" | "default";
} {
  const agent = config.agents[agentId];
  if (!agent) throw new Error(`Agent 不存在：${agentId}`);
  const enabled = agent.inboxAudit?.enabled ?? config.inboxAudit?.enabled ?? false;
  const intervalMs = agent.inboxAudit?.intervalMs ?? config.inboxAudit?.intervalMs ?? DEFAULT_INBOX_AUDIT_INTERVAL_MS;
  assertInboxAuditInterval(intervalMs);
  return {
    enabled,
    intervalMs,
    enabledSource: agent.inboxAudit?.enabled !== undefined ? "agent" : config.inboxAudit ? "global" : "default",
    intervalSource: agent.inboxAudit?.intervalMs !== undefined ? "agent" : config.inboxAudit?.intervalMs !== undefined ? "global" : "default",
  };
}

function revision(bytes: Buffer | string): string {
  return `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
}

function agentSignature(config: HydratedConfig, agentId: string): string {
  const agent = config.agents[agentId];
  if (!agent) throw new Error(`Agent 不存在：${agentId}`);
  const chats = Object.fromEntries(Object.entries(agent.chatMentionPolicies || {}).sort(([left], [right]) => left.localeCompare(right)));
  return revision(JSON.stringify({
    schema: 2,
    runtime: agent.runtime, model: agent.model, effort: agent.effort ?? null,
    globalMentionPolicy: config.mentionPolicy, agentMentionPolicy: agent.mentionPolicy ?? null, chatMentionPolicies: chats,
    globalInboxAudit: config.inboxAudit ?? null, agentInboxAudit: agent.inboxAudit ?? null,
    // 0.5.19 起不再有 processingEye 开关；固定 null 以免未配过该 key 的 Agent 升级后无意义 pending apply。
    globalProcessingEye: null, agentProcessingEye: null,
    // Only present once configured, so upgrading does not mark every Agent pending apply.
    // An Agent's own reply mode replaces the global one, so a global change leaves it applied.
    ...(agent.agentReplyMode ? { agentReplyMode: agent.agentReplyMode } : config.replyMode ? { globalReplyMode: config.replyMode } : {}),
    ...(agent.sandbox && agent.sandbox !== DEFAULT_AGENT_SANDBOX ? { sandbox: agent.sandbox } : {}),
    ...(agent.fastMode ? { fastMode: true } : {}),
    // The bot name decides which Orca bot a live session wakes and whose SOUL.md it owns.
    ...(agent.orca ? { orca: { bot: agent.orca.bot, chat: agent.orca.chat } } : {}),
    // The generic ACP launch command/args determine which ACP agent binary the session spawns.
    ...(agent.acp ? { acp: { command: agent.acp.command, args: [...agent.acp.args] } } : {}),
  }));
}

export function runtimeConfigSignature(config: HydratedConfig, agentId: string): string {
  return agentSignature(config, agentId);
}

function applyStateFile(configDir: string): string { return path.join(configDir, "config-apply-state.json"); }

function validateApplyState(value: unknown): ConfigApplyFile {
  if (!isPlainObject(value) || value.version !== 1 || typeof value.persistedRevision !== "string" || !isPlainObject(value.agents)) {
    throw new Error("config apply state 无效");
  }
  const agents: Record<string, RuntimeApplyRecord> = {};
  for (const [agentId, record] of Object.entries(value.agents)) {
    if (!APP_ID.test(agentId) || !isPlainObject(record) || typeof record.persistedSignature !== "string"
        || (record.appliedSignature !== null && typeof record.appliedSignature !== "string")) throw new Error("config apply state Agent 记录无效");
    agents[agentId] = { persistedSignature: record.persistedSignature, appliedSignature: record.appliedSignature as string | null };
  }
  return { version: 1, persistedRevision: value.persistedRevision, agents };
}

function readApplyFile(configDir: string): ConfigApplyFile {
  const file = applyStateFile(configDir);
  const bytes = readPrivateFile(file, configDir, 256 * 1024, "config apply state");
  if (bytes === null) return { version: 1, persistedRevision: "unknown", agents: {} };
  try { return validateApplyState(JSON.parse(bytes.toString("utf8"))); }
  catch (error) { throw error; }
}

function writeApplyFile(configDir: string, value: ConfigApplyFile): void {
  atomicWriteConfig(applyStateFile(configDir), value);
}

interface ConfigRollbackJournal {
  version: 1;
  targetAgentId: string;
  expectedAfterRevision: string;
  beforeRevision: string;
  beforeConfigBytes: string;
  beforeApplyState: ConfigApplyFile;
}

function rollbackJournalFile(root: string): string { return path.join(root, CONFIG_ROLLBACK_JOURNAL_FILE); }

function restoreTargetApplyState(root: string, targetAgentId: string, beforeRevision: string, before: ConfigApplyFile): void {
  const current = readApplyFile(root);
  const agents = { ...current.agents };
  if (before.agents[targetAgentId]) agents[targetAgentId] = { ...before.agents[targetAgentId] };
  else delete agents[targetAgentId];
  writeApplyFile(root, { version: 1, persistedRevision: beforeRevision, agents });
}

function recoverRollbackJournal(root: string): void {
  const file = rollbackJournalFile(root);
  let bytes: Buffer | null;
  try { bytes = readPrivateFile(file, root, PROFILE_MIGRATION_ROLLBACK_LIMIT_BYTES, "config rollback journal"); }
  catch (error) { throw error; }
  if (bytes === null) return;
  let journal: Partial<ConfigRollbackJournal>;
  try { journal = JSON.parse(bytes.toString("utf8")) as Partial<ConfigRollbackJournal>; }
  catch { throw new Error("config rollback journal is invalid"); }
  if (journal.version !== 1 || typeof journal.targetAgentId !== "string" || !APP_ID.test(journal.targetAgentId)
      || typeof journal.expectedAfterRevision !== "string" || typeof journal.beforeRevision !== "string"
      || typeof journal.beforeConfigBytes !== "string" || !isPlainObject(journal.beforeApplyState)) {
    throw new Error("config rollback journal is invalid");
  }
  const beforeBytes = Buffer.from(journal.beforeConfigBytes, "base64");
  if (beforeBytes.length === 0 || revision(beforeBytes) !== journal.beforeRevision) throw new Error("config rollback journal is invalid");
  const beforeRaw = JSON.parse(beforeBytes.toString("utf8"));
  normalizeConfig(beforeRaw, root);
  validateApplyState(journal.beforeApplyState);
  const current = readConfigFile(path.join(root, "config.json"), root);
  const currentRevision = revision(current.bytes);
  if (currentRevision === journal.expectedAfterRevision) {
    atomicWriteBytes(path.join(root, "config.json"), beforeBytes);
    restoreTargetApplyState(root, journal.targetAgentId, journal.beforeRevision, journal.beforeApplyState as ConfigApplyFile);
  } else if (currentRevision === journal.beforeRevision) {
    // The config replacement may have reached disk before apply-state restoration.
    // Finish that phase before deleting the journal so recovery is complete.
    restoreTargetApplyState(root, journal.targetAgentId, journal.beforeRevision, journal.beforeApplyState as ConfigApplyFile);
  } else {
    throw new Error("config rollback journal conflicts with the current configuration");
  }
  fs.unlinkSync(file);
  fsyncDirectoryOf(file);
}

export function configApplyState(env: Env, config: HydratedConfig): Record<string, unknown> {
  let state: ConfigApplyFile;
  try { state = readApplyFile(config.configDir); }
  catch { state = { version: 1, persistedRevision: "unknown", agents: {} }; }
  return {
    persistedRevision: state.persistedRevision,
    agents: Object.fromEntries(Object.entries(config.agents).map(([agentId]) => {
      const record = state.agents[agentId];
      const current = agentSignature(config, agentId);
      const applyState = !record ? "unknown" : record.persistedSignature === current && record.appliedSignature === current ? "applied" : "pending";
      return [agentId, { applyState, persistedSignature: current, appliedSignature: record?.appliedSignature ?? null }];
    })),
  };
}

export function markConfigApplied(env: Env, agentId: string, expectedSignature: string): void {
  const layout = TargetRootLayout.fromConfigDir(resolveConfigDir(env));
  withConfigLock(layout, () => {
    const current = readConfigFile(layout.configFile, layout.root);
    if (current.raw === null) throw new Error(`没找到配置 ${layout.configFile}`);
    const config = normalizeConfig(current.raw, layout.root);
    const signature = runtimeConfigSignature(config, agentId);
    if (signature !== expectedSignature) throw new Error("配置在 apply 期间发生变化；未把新配置误标为已应用");
    const state = readApplyFile(layout.root);
    state.persistedRevision = revision(current.bytes);
    state.agents[agentId] = { persistedSignature: signature, appliedSignature: signature };
    writeApplyFile(layout.root, state);
  });
}

function assertAuthority(authority: ConfigAuthority, mutation: ConfigMutation): void {
  if (authority.kind !== "user" && authority.kind !== "agent") throw new Error("配置 authority 无效");
  if (authority.kind === "agent" && !APP_ID.test(authority.agentId)) throw new Error("Runtime Agent authority 格式无效");
  // An Agent must not be able to loosen its own sandbox; only the user may change it.
  if (authority.kind === "agent" && mutation.kind === "set-agent-sandbox") throw new Error("沙箱只能由用户在 dashboard 或终端修改，Agent 不能自己改");
  // Rebinding which Orca bot chat receives this Agent's wakes is an owner decision.
  if (authority.kind === "agent" && mutation.kind === "set-agent-orca") throw new Error("Orca bot 绑定只能由用户在终端修改，Agent 不能自己改");
  // Configuring an arbitrary external ACP executable is a privileged user decision.
  if (authority.kind === "agent" && mutation.kind === "set-agent-acp") throw new Error("ACP Agent 命令只能由用户在终端或 dashboard 修改，Agent 不能自己改");
}

function applyMutation(config: HydratedConfig, mutation: ConfigMutation): { scope: "global" | "agent" | "chat"; agentId?: string; runtimeChange: boolean; affectedAgentIds: string[] } {
  if (mutation.kind === "set-global-mention") {
    assertPolicy(mutation.value, "全局 mention policy");
    config.mentionPolicy = mutation.value;
    return { scope: "global", runtimeChange: false, affectedAgentIds: Object.keys(config.agents) };
  }
  if (mutation.kind === "set-global-inbox-audit") {
    if (mutation.enabled === undefined && mutation.intervalMs === undefined) throw new Error("inbox-audit 全局变更必须包含 enabled 或 interval");
    const current = resolvedInboxAudit(config.inboxAudit);
    if (mutation.enabled !== undefined) current.enabled = mutation.enabled;
    if (mutation.intervalMs !== undefined) {
      assertInboxAuditInterval(mutation.intervalMs, "全局 inbox-audit interval");
      current.intervalMs = mutation.intervalMs;
    }
    config.inboxAudit = current;
    return { scope: "global", runtimeChange: false, affectedAgentIds: Object.keys(config.agents) };
  }
  if (mutation.kind === "set-global-reply-mode") {
    assertReplyMode(mutation.value, "全局 reply mode");
    config.replyMode = mutation.value;
    // Agents with their own reply mode keep it.
    const followers = Object.entries(config.agents).filter(([, agent]) => !agent.agentReplyMode);
    for (const [, agent] of followers) agent.replyMode = mutation.value;
    // The standing prompt and the lark-cli gate are fixed per Runtime session, so each Agent must re-apply.
    return { scope: "global", runtimeChange: true, affectedAgentIds: followers.map(([agentId]) => agentId) };
  }
  if (!APP_ID.test(mutation.agentId) || !config.agents[mutation.agentId]) throw new Error(`Agent 不存在：${mutation.agentId}`);
  const agent = config.agents[mutation.agentId];
  if (mutation.kind === "set-agent-mention") {
    if (mutation.value === "inherit") delete agent.mentionPolicy;
    else { assertPolicy(mutation.value, "Agent mention policy"); agent.mentionPolicy = mutation.value; }
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: false, affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-inbox-audit") {
    if (mutation.enabled === undefined && mutation.intervalMs === undefined) throw new Error("inbox-audit Agent 变更必须包含 enabled 或 interval");
    const current: InboxAuditSettings = { ...(agent.inboxAudit || {}) };
    if (mutation.enabled === "inherit") delete current.enabled;
    else if (mutation.enabled !== undefined) current.enabled = mutation.enabled;
    if (mutation.intervalMs === "inherit") delete current.intervalMs;
    else if (mutation.intervalMs !== undefined) {
      assertInboxAuditInterval(mutation.intervalMs, "Agent inbox-audit interval");
      current.intervalMs = mutation.intervalMs;
    }
    if (current.enabled === undefined && current.intervalMs === undefined) delete agent.inboxAudit;
    else agent.inboxAudit = current;
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: false, affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-chat-mention") {
    if (!CHAT_ID.test(mutation.chatId)) throw new Error(`群 ID 格式无效：${mutation.chatId}`);
    const policies = { ...(agent.chatMentionPolicies || {}) };
    if (mutation.value === "inherit") delete policies[mutation.chatId];
    else { assertPolicy(mutation.value, "群 mention policy"); policies[mutation.chatId] = mutation.value; }
    if (Object.keys(policies).length) agent.chatMentionPolicies = policies; else delete agent.chatMentionPolicies;
    agent.noMentionChats = Object.entries(policies).filter(([, value]) => value === "free").map(([chatId]) => chatId);
    return { scope: "chat", agentId: mutation.agentId, runtimeChange: false, affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-reply-mode") {
    assertReplyMode(mutation.value, "Agent reply mode");
    agent.agentReplyMode = mutation.value;
    agent.replyMode = mutation.value;
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: true, affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-sandbox") {
    if (!isAgentSandbox(mutation.value)) throw new Error(`sandbox 只能是 ${AGENT_SANDBOXES.join(" / ")}`);
    if (mutation.value === DEFAULT_AGENT_SANDBOX) delete agent.sandbox; else agent.sandbox = mutation.value;
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: true, affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-fast-mode") {
    if (typeof mutation.value !== "boolean") throw new Error("fast mode 只能是 true 或 false");
    if (mutation.value && agent.runtime !== "codex") throw new Error("Fast 模式只适用于 codex");
    if (mutation.value) agent.fastMode = true; else delete agent.fastMode;
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: true, affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-orca") {
    agent.orca = parseStoredOrca({ bot: mutation.bot, chat: mutation.chat }, "Orca 绑定");
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: agent.runtime === "orca", affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-acp") {
    const nextAcp = parseStoredAcp({ command: mutation.command, args: mutation.args }, "ACP 配置");
    const commandChanged = agent.acp?.command !== nextAcp.command;
    agent.acp = nextAcp;
    if (agent.runtime === "acp" && commandChanged) {
      agent.model = "default";
      delete agent.effort;
    }
    return { scope: "agent", agentId: mutation.agentId, runtimeChange: agent.runtime === "acp", affectedAgentIds: [mutation.agentId] };
  }
  if (mutation.kind === "set-agent-runtime") {
    if (!isUserRuntime(mutation.runtime)) throw new Error(`未知 runtime：${mutation.runtime}`);
    const stored = fromUserRuntime(mutation.runtime);
    assertModel(stored.runtime, mutation.model || "default");
    if (stored.runtime === "orca" && !agent.orca) throw new Error(`orca runtime 需要先绑定 Orca bot：larkin config orca bot <bot 名> --agent ${mutation.agentId}`);
    if (stored.runtime === "acp" && !agent.acp) throw new Error(`acp runtime 需要先配置 ACP Agent 命令：larkin config acp set <command> [args...] --agent ${mutation.agentId}`);
    agent.runtime = stored.runtime;
    agent.model = mutation.model || "default";
    delete agent.effort;
    if (agent.runtime !== "codex") delete agent.fastMode;
  } else if (mutation.kind === "set-agent-model") {
    if (!mutation.model.trim()) throw new Error("model 不能为空");
    assertModel(agent.runtime, mutation.model);
    const changedModel = mutation.model !== agent.model;
    agent.model = mutation.model;
    if (changedModel || mutation.model === "default") delete agent.effort;
  } else {
    if (mutation.effort === null) delete agent.effort;
    else {
      if (agent.model === "default") throw new Error("model=default 时不能设置 effort");
      if (!runtimeSupportsEffort(agent.runtime, mutation.effort)) throw new Error(`effort=${mutation.effort} 不在 ${agent.runtime} 安全档位中`);
      agent.effort = mutation.effort;
    }
  }
  return { scope: "agent", agentId: mutation.agentId, runtimeChange: true, affectedAgentIds: [mutation.agentId] };
}

function sleep(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function daemonHasConfiguredAgent(root: string, agentId: string): boolean {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(root, "daemon-status.json"), "utf8")) as { pid?: number; processStartToken?: string; commandToken?: string; agents?: string[] };
    const inspected = processInspect.inspectProcess(record.pid);
    return inspected.ok === true && typeof inspected.command === "string" && inspected.command.includes(record.commandToken || "app/runtime-process.mjs")
      && inspected.startToken === record.processStartToken && Array.isArray(record.agents) && record.agents.includes(agentId);
  } catch { return false; }
}

function currentLockRecord(): ConfigLockRecord {
  const inspected = processInspect.inspectProcess(process.pid);
  if (!inspected.ok || !inspected.startToken) throw new Error("无法取得 config lock 进程身份");
  return { pid: process.pid, processStartToken: inspected.startToken, nonce: crypto.randomUUID(), createdAt: new Date().toISOString() };
}

function readLockRecord(file: string): { record: ConfigLockRecord | null; ageMs: number; identity: string } | null {
  try {
    const stat = fs.lstatSync(file);
    const bytes = fs.readFileSync(file);
    let record: ConfigLockRecord | null = null;
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as Partial<ConfigLockRecord>;
      if (Number.isInteger(parsed.pid) && typeof parsed.processStartToken === "string" && typeof parsed.nonce === "string" && typeof parsed.createdAt === "string") {
        record = parsed as ConfigLockRecord;
      }
    } catch { /* malformed lock is reclaimed only after the grace window */ }
    return { record, ageMs: Date.now() - stat.mtimeMs, identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${record?.nonce || "malformed"}` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function lockIsStale(snapshot: NonNullable<ReturnType<typeof readLockRecord>>): boolean {
  if (!snapshot.record) return snapshot.ageMs >= MALFORMED_LOCK_GRACE_MS;
  const inspected = processInspect.inspectProcess(snapshot.record.pid);
  return inspected.dead === true || (inspected.ok === true && inspected.startToken !== snapshot.record.processStartToken);
}

function reclaimStaleLock(file: string, snapshot: NonNullable<ReturnType<typeof readLockRecord>>, owner: ConfigLockRecord): boolean {
  if (!lockIsStale(snapshot)) return false;
  const guard = `${file}.reclaim`;
  let guardFd: number | null = null;
  for (let attempt = 0; attempt < 2 && guardFd === null; attempt += 1) {
    try { guardFd = fs.openSync(guard, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const orphan = readLockRecord(guard);
      if (!orphan || !lockIsStale(orphan)) return false;
      const latest = readLockRecord(guard);
      if (!latest || latest.identity !== orphan.identity || !lockIsStale(latest)) return false;
      try { fs.unlinkSync(guard); } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
      }
    }
  }
  if (guardFd === null) return false;
  try {
    fs.writeFileSync(guardFd, `${JSON.stringify(owner)}\n`);
    fs.fsyncSync(guardFd);
    const latest = readLockRecord(file);
    if (latest && latest.identity === snapshot.identity && lockIsStale(latest)) fs.unlinkSync(file);
    return true;
  } finally {
    fs.closeSync(guardFd);
    const current = readLockRecord(guard);
    if (current?.record?.nonce === owner.nonce && current.record.pid === owner.pid) {
      try { fs.unlinkSync(guard); } catch { /* best effort owner-only release */ }
    }
  }
}

function isKnownSystemSymlink(current: string): boolean {
  return current === "/tmp" || current === "/var" || current === "/private/tmp" || current === "/private/var"
    || current === "/var/folders" || /^\/var\/folders\/[^/]+$/.test(current)
    || current === "/private/var/folders" || /^\/private\/var\/folders\/[^/]+$/.test(current);
}

function assertNoSymlinkAncestors(target: string): void {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  let current = root;
  for (const part of path.relative(root, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink() && !isKnownSystemSymlink(current)) throw new Error("config path contains a symlink ancestor");
    if (!stat.isDirectory() && !stat.isSymbolicLink()) throw new Error("config path ancestor is not a directory");
  }
}

function assertConfigRoot(root: string): void {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("config root is unsafe");
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) throw new Error("config root must be 0700");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("config root owner is unsafe");
}

function acquireConfigLock(layout: TargetRootLayout): { release: () => void } {
  assertNoSymlinkAncestors(layout.root);
  fs.mkdirSync(layout.root, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(layout.root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("config root is unsafe");
  if (typeof process.getuid === "function" && rootStat.uid !== process.getuid()) throw new Error("config root owner is unsafe");
  if (process.platform !== "win32" && (rootStat.mode & 0o777) !== 0o700) fs.chmodSync(layout.root, 0o700);
  assertConfigRoot(layout.root);
  const lock = `${layout.configFile}.lock`;
  const owner = currentLockRecord();
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt += 1) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      try { fs.writeFileSync(fd, `${JSON.stringify(owner)}\n`); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fsyncDirectoryOf(lock);
      acquired = true;
      break;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const snapshot = readLockRecord(lock);
      if (snapshot) reclaimStaleLock(lock, snapshot, owner);
      sleep(10);
    }
  }
  if (!acquired) throw new Error("配置正被其他进程修改，请稍后重试");
  return {
    release() {
      const current = readLockRecord(lock);
      if (current?.record?.nonce === owner.nonce && current.record.pid === owner.pid) {
        try { fs.unlinkSync(lock); fsyncDirectoryOf(lock); } catch { /* best effort */ }
      }
    },
  };
}

function withConfigLock<T>(layout: TargetRootLayout, action: () => T): T {
  const held = acquireConfigLock(layout);
  try {
    recoverRollbackJournal(layout.root);
    return action();
  } finally {
    held.release();
  }
}

export function withConfigMutationLock<T>(env: Env, action: () => T): T {
  return withConfigLock(TargetRootLayout.fromConfigDir(resolveConfigDir(env)), action);
}

export async function withConfigMutationLockAsync<T>(env: Env, action: () => Promise<T>): Promise<T> {
  const layout = TargetRootLayout.fromConfigDir(resolveConfigDir(env));
  const held = acquireConfigLock(layout);
  try {
    recoverRollbackJournal(layout.root);
    return await action();
  } finally {
    held.release();
  }
}

interface ConfigSnapshot {
  version: 2;
  targetAgentId: string;
  beforeRevision: string;
  afterRevision: string;
  afterSignature: string;
  beforeConfig: unknown;
  beforeConfigBytes: string;
  beforeApplyState: ConfigApplyFile;
}

const CONFIG_ROLLBACK_JOURNAL_FILE = ".config-rollback-journal.json";

function assertSnapshotPath(file: string, root: string, forbidden: readonly string[] = []): void {
  const resolvedRoot = path.resolve(root);
  const resolvedFile = path.resolve(file);
  if (forbidden.some((candidate) => resolvedFile === path.resolve(candidate))) throw new Error("config snapshot path is reserved");
  assertNoSymlinkAncestors(resolvedRoot);
  assertNoSymlinkAncestors(path.dirname(resolvedFile));
  const rootStat = fs.lstatSync(resolvedRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("config root is unsafe");
  if (process.platform !== "win32" && (rootStat.mode & 0o777) !== 0o700) throw new Error("config root must be 0700");
  if (typeof process.getuid === "function" && rootStat.uid !== process.getuid()) throw new Error("config root owner is unsafe");
  const parent = path.dirname(resolvedFile);
  const rootReal = fs.realpathSync(resolvedRoot);
  const parentReal = fs.realpathSync(parent);
  const relative = path.relative(rootReal, parentReal);
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("config snapshot parent must be inside the canonical config root");
  }
  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error("config snapshot parent is unsafe");
  if (process.platform !== "win32" && (parentStat.mode & 0o777) !== 0o700) throw new Error("config snapshot parent must be 0700");
  if (typeof process.getuid === "function" && parentStat.uid !== process.getuid()) throw new Error("config snapshot parent owner is unsafe");
  try {
    const stat = fs.lstatSync(resolvedFile);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error("config snapshot path is unsafe");
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) throw new Error("config snapshot must be 0600");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("config snapshot owner is unsafe");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function writeConfigSnapshot(file: string, root: string, snapshot: ConfigSnapshot): void {
  assertSnapshotPath(file, root, [path.join(root, CONFIG_ROLLBACK_JOURNAL_FILE), path.join(root, "config.json"), path.join(root, "config-apply-state.json")]);
  const bytes = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  if (bytes.length > PROFILE_MIGRATION_ROLLBACK_LIMIT_BYTES) throw new Error("config snapshot is too large");
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); fs.chmodSync(file, 0o600); fsyncDirectoryOf(file); }
  catch (error) { try { fs.unlinkSync(temporary); } catch { /* best effort */ } throw error; }
}

function readConfigSnapshot(file: string, root: string): ConfigSnapshot {
  assertSnapshotPath(file, root, [path.join(root, CONFIG_ROLLBACK_JOURNAL_FILE), path.join(root, "config.json"), path.join(root, "config-apply-state.json")]);
  const parsed = JSON.parse(readBoundedPrivateFile(file, PROFILE_MIGRATION_ROLLBACK_LIMIT_BYTES, "config snapshot").toString("utf8")) as Partial<ConfigSnapshot>;
  if (parsed.version !== 2 || typeof parsed.targetAgentId !== "string" || !APP_ID.test(parsed.targetAgentId)
      || typeof parsed.beforeRevision !== "string" || typeof parsed.afterRevision !== "string"
      || typeof parsed.afterSignature !== "string" || !parsed.beforeConfig || typeof parsed.beforeConfigBytes !== "string"
      || !isPlainObject(parsed.beforeApplyState)) {
    throw new Error("config snapshot is invalid");
  }
  const beforeBytes = Buffer.from(parsed.beforeConfigBytes, "base64");
  if (beforeBytes.length === 0 || revision(beforeBytes) !== parsed.beforeRevision) throw new Error("config snapshot before revision is invalid");
  let beforeRaw: unknown;
  try { beforeRaw = JSON.parse(beforeBytes.toString("utf8")); } catch { throw new Error("config snapshot before config is invalid"); }
  if (JSON.stringify(beforeRaw) !== JSON.stringify(parsed.beforeConfig)) throw new Error("config snapshot before config does not match bytes");
  validateApplyState(parsed.beforeApplyState);
  return parsed as ConfigSnapshot;
}

function atomicWriteBytes(file: string, bytes: Buffer, limit = CONFIG_LIMIT_BYTES): Buffer {
  if (bytes.length > limit) throw new Error(`${limit === CONFIG_LIMIT_BYTES ? "配置文件" : "配置事务文件"}超过 ${limit} bytes`);
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
    fsyncDirectoryOf(file);
  } catch (error) { try { fs.unlinkSync(temporary); } catch { /* best effort */ } throw error; }
  return bytes;
}

function atomicWriteConfig(file: string, value: unknown, limit = CONFIG_LIMIT_BYTES): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  if (bytes.length > limit) throw new Error(`${limit === CONFIG_LIMIT_BYTES ? "配置文件" : "配置事务文件"}超过 ${limit} bytes`);
  return atomicWriteBytes(file, bytes, limit);
}

export function mutateConfig(env: Env, mutation: ConfigMutation, authority: ConfigAuthority, options: { snapshotFile?: string } = {}): ConfigMutationResult {
  assertAuthority(authority, mutation);
  const layout = TargetRootLayout.fromConfigDir(resolveConfigDir(env));
  return withConfigLock(layout, () => {
    const current = readConfigFile(layout.configFile, layout.root);
    if (current.raw === null) throw new Error(`没找到配置 ${layout.configFile}，先跑 larkin setup`);
    const config = normalizeConfig(current.raw, layout.root);
    const priorSignatures = Object.fromEntries(Object.keys(config.agents).map((agentId) => [agentId, agentSignature(config, agentId)]));
    const changed = applyMutation(config, mutation);
    assertOrcaAgentsUseCliReplyMode(config);
    const stored = toStored(config);
    normalizeConfig(stored, layout.root);
    const bytes = Buffer.from(`${JSON.stringify(stored, null, 2)}\n`, "utf8");
    const nextRevision = revision(bytes);
    const beforeApplyState = options.snapshotFile
      ? readApplyFile(layout.root)
      : (() => { try { return readApplyFile(layout.root); } catch { return { version: 1 as const, persistedRevision: "unknown", agents: {} }; } })();
    if (options.snapshotFile) {
      if (changed.affectedAgentIds.length !== 1 || !changed.agentId) throw new Error("config snapshot requires exactly one Agent mutation");
      writeConfigSnapshot(options.snapshotFile, layout.root, {
        version: 2, targetAgentId: changed.agentId, beforeRevision: revision(current.bytes), afterRevision: nextRevision,
        afterSignature: agentSignature(config, changed.agentId), beforeConfig: current.raw,
        beforeConfigBytes: current.bytes.toString("base64"), beforeApplyState,
      });
    }
    atomicWriteConfig(layout.configFile, stored);
    let fullyApplied = changed.affectedAgentIds.length === 0;
    try {
      const applyState = readApplyFile(layout.root);
      applyState.persistedRevision = nextRevision;
      fullyApplied = true;
      for (const agentId of changed.affectedAgentIds) {
        const nextSignature = agentSignature(config, agentId);
        const prior = applyState.agents[agentId];
        const daemonHasAgent = daemonHasConfiguredAgent(layout.root, agentId);
        const observedPrior = prior?.appliedSignature ?? (daemonHasAgent ? priorSignatures[agentId] : null);
        const appliedSignature = !changed.runtimeChange && daemonHasAgent && observedPrior === priorSignatures[agentId]
          ? nextSignature
          : observedPrior;
        applyState.agents[agentId] = { persistedSignature: nextSignature, appliedSignature };
        if (appliedSignature !== nextSignature) fullyApplied = false;
      }
      writeApplyFile(layout.root, applyState);
    } catch { fullyApplied = false; /* Config persistence remains authoritative. */ }
    return {
      revision: nextRevision, previousRevision: revision(current.bytes), changedScope: changed.scope,
      ...(changed.agentId ? { agentId: changed.agentId } : {}), persisted: true,
      applyState: fullyApplied ? "applied" : "saved_not_applied", config,
    };
  });
}

export function rollbackConfig(env: Env, snapshotFile: string): { revision: string; agentId: string } {
  const layout = TargetRootLayout.fromConfigDir(resolveConfigDir(env));
  return withConfigLock(layout, () => {
    const snapshot = readConfigSnapshot(snapshotFile, layout.root);
    const beforeBytes = Buffer.from(snapshot.beforeConfigBytes, "base64");
    const beforeRaw = JSON.parse(beforeBytes.toString("utf8"));
    normalizeConfig(beforeRaw, layout.root);
    const current = readConfigFile(layout.configFile, layout.root);
    const currentConfig = current.raw === null ? null : normalizeConfig(current.raw, layout.root);
    if (!currentConfig || revision(current.bytes) !== snapshot.afterRevision
        || agentSignature(currentConfig, snapshot.targetAgentId) !== snapshot.afterSignature) {
      throw new Error("config changed after the snapshot; refusing rollback");
    }
    const journal: ConfigRollbackJournal = {
      version: 1, targetAgentId: snapshot.targetAgentId, expectedAfterRevision: snapshot.afterRevision,
      beforeRevision: snapshot.beforeRevision, beforeConfigBytes: snapshot.beforeConfigBytes, beforeApplyState: snapshot.beforeApplyState,
    };
    atomicWriteConfig(rollbackJournalFile(layout.root), journal, PROFILE_MIGRATION_ROLLBACK_LIMIT_BYTES);
    const bytes = atomicWriteBytes(layout.configFile, beforeBytes);
    restoreTargetApplyState(layout.root, snapshot.targetAgentId, snapshot.beforeRevision, snapshot.beforeApplyState);
    fs.unlinkSync(rollbackJournalFile(layout.root));
    fsyncDirectoryOf(rollbackJournalFile(layout.root));
    return { revision: revision(bytes), agentId: snapshot.targetAgentId };
  });
}

export function commitSetupConfig(env: Env, expectedRevision: string, nextStored: unknown): { revision: string; config: HydratedConfig } {
  const layout = TargetRootLayout.fromConfigDir(resolveConfigDir(env));
  return withConfigLock(layout, () => {
    const current = readConfigFile(layout.configFile, layout.root);
    if (revision(current.bytes) !== expectedRevision) throw new Error("setup 期间配置已被其他命令修改；未覆盖并发更新，请重试 setup");
    const config = normalizeConfig(nextStored, layout.root);
    assertOrcaAgentsUseCliReplyMode(config);
    const bytes = atomicWriteConfig(layout.configFile, toStored(config));
    return { revision: revision(bytes), config };
  });
}

export function safeConfigView(
  config: HydratedConfig,
  onlyAgentId?: string,
  chatId?: string,
  applyState?: Record<string, unknown>,
  options: { redactAcpArgs?: boolean } = {},
): Record<string, unknown> {
  const entries = onlyAgentId ? [[onlyAgentId, config.agents[onlyAgentId]]] as const : Object.entries(config.agents);
  const agents = entries.filter((entry): entry is readonly [string, HydratedAgent] => Boolean(entry[1])).map(([agentId, agent]) => ({
    agentId, runtime: agent.runtime, runtimeOption: toUserRuntime(agent.runtime), model: agent.model, effort: agent.effort ?? null,
    sandbox: agent.sandbox ?? DEFAULT_AGENT_SANDBOX,
    fastMode: agent.fastMode === true,
    replyMode: agent.replyMode ?? null,
    orca: agent.orca ? { bot: agent.orca.bot, chat: agent.orca.chat } : null,
    acp: agent.acp
      ? (options.redactAcpArgs
        ? { command: agent.acp.command, argCount: agent.acp.args.length }
        : { command: agent.acp.command, args: [...agent.acp.args] })
      : null,
    mention: {
      override: agent.mentionPolicy ?? "inherit",
      effective: agent.mentionPolicy ?? config.mentionPolicy,
      source: agent.mentionPolicy ? "agent" : "global",
      ...(chatId ? { chat: { chatId, override: agent.chatMentionPolicies?.[chatId] ?? "inherit", ...resolveMentionPolicy(config, agentId, chatId) } } : {}),
    },
    inboxAudit: (() => {
      const resolved = resolveInboxAuditSchedule(config, agentId);
      return {
        override: {
          enabled: agent.inboxAudit?.enabled === undefined ? "inherit" : agent.inboxAudit.enabled ? "on" : "off",
          intervalMs: agent.inboxAudit?.intervalMs ?? "inherit",
        },
        effective: { enabled: resolved.enabled, intervalMs: resolved.intervalMs },
        source: { enabled: resolved.enabledSource, intervalMs: resolved.intervalSource },
      };
    })(),
    chatMentionPolicies: { ...(agent.chatMentionPolicies || {}) },
    apply: (applyState?.agents as Record<string, unknown> | undefined)?.[agentId] ?? { applyState: "unknown" },
  }));
  const inboxAudit = resolvedInboxAudit(config.inboxAudit);
  return {
    version: 4, mentionPolicy: config.mentionPolicy,
    inboxAudit: { enabled: inboxAudit.enabled, intervalMs: inboxAudit.intervalMs },
    replyMode: config.replyMode ?? null,
    persistedRevision: applyState?.persistedRevision ?? "unknown", agents,
  };
}
