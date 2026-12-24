/**
 * Deep ACP (Agent Client Protocol) runtime module.
 *
 * Hides the entire ACP stdio JSON-RPC 2.0 lifecycle behind a narrow
 * `AcpProviderProfile` seam:
 *   - Process spawning with strict argv arrays (`shell: false`, never shell-joined)
 *   - NDJSON stdout framing, bounded stderr capture, timeouts, and clean teardown
 *   - `initialize` handshake with `protocolVersion` validation
 *   - `session/resume` -> `session/load` -> `session/new` fallback chain
 *   - `session/prompt`, direct `busyInput` superseding, `session/cancel`, and
 *     `session/request_permission` handling
 *   - `session/update` normalization (text deltas, thinking, tool steps, usage)
 *   - ACP-native model & reasoning-effort discovery (`models` & `configOptions`),
 *     `session/set_model`, and `session/set_config_option`
 *
 * Built-in profiles (`antigravity`, `cursor`, and generic user-configured `acp`)
 * sit on this single seam so protocol fixes land once and apply everywhere.
 */
import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import type {
  NormalizedRuntimeEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeInput,
  RuntimeInputResult,
  RuntimeSession,
  RuntimeSessionCreate,
  RuntimeTurnSettings,
} from "./runtime-contracts.js";
import { writePrivateAtomic } from "./pi-state-dir.js";
import {
  classifyRuntimePrerequisite,
  probeNativeRuntimeReadiness,
  resolveRuntimeExecutable,
  runtimeLoginNextAction,
  RuntimePrerequisiteError,
  type RuntimeReadiness,
} from "./runtime-readiness.js";

export type AcpRuntimeId = "antigravity" | "cursor" | "acp";

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_CAPABILITIES: RuntimeCapabilities = {
  standingPrompt: "append",
  sessionResume: true,
  busyInput: "direct",
  cancel: true,
};

export const GENERIC_ACP_CAPABILITIES: RuntimeCapabilities = {
  standingPrompt: "append",
  sessionResume: true,
  busyInput: "gated",
  cancel: true,
};

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const MAX_STDERR_CAPTURE = 4 * 1024;
const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const EFFORT_SUFFIX = /^(.+)-(low|medium|high|xhigh|max|ultra)$/;
const EFFORT_LABEL_SUFFIX = /\s*\((?:Low|Medium|High|Extra|XHigh|Max|Ultra)\)\s*$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const detachedProcesses = new WeakSet<AcpProcessLike>();

export interface AcpWritableLike {
  destroyed?: boolean;
  write(data: string, callback?: (error?: Error | null) => void): boolean;
  end?(): void;
}

export interface AcpProcessLike {
  readonly pid?: number;
  stdin: AcpWritableLike | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type AcpSpawnFn = (command: string, args: readonly string[], options: Record<string, unknown>) => AcpProcessLike;

export interface AcpBinding {
  command: string;
  args: string[];
}

export interface AcpLaunchSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export interface AcpWorkspaceContext {
  readonly input: RuntimeSessionCreate;
  readonly productionSpawn: boolean;
  readonly mkdir: typeof fs.mkdirSync;
  readonly writeFile?: typeof fs.writeFileSync;
}

export interface AcpLaunchResolveInput {
  readonly agentId: string;
  readonly workspaceDir: string;
  readonly model?: string;
  readonly reasoningEffort?: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly commandOverride?: string;
  readonly argsOverride?: readonly string[];
  readonly loadBinding?: (agentId: string, env: NodeJS.ProcessEnv) => AcpBinding | Promise<AcpBinding>;
}

/** Narrow seam that each ACP-backed runtime implements to plug into `AcpRuntimeModule`. */
export interface AcpProviderProfile {
  readonly id: AcpRuntimeId;
  readonly label: string;
  readonly standingPromptMode: "meta" | "workspace" | "first-prompt";
  readonly busyInput?: RuntimeCapabilities["busyInput"];
  readonly liveModelUpdates?: boolean;
  resolveLaunch(input: AcpLaunchResolveInput): Promise<AcpLaunchSpec> | AcpLaunchSpec;
  prepareWorkspace?(context: AcpWorkspaceContext): void;
  sessionMeta?(standingPrompt: string): Record<string, unknown> | undefined;
  resolveModelId?(settings: RuntimeTurnSettings): string | undefined;
  /** Optional provider-specific readiness probe; omitted profiles use ACP `initialize` handshake. */
  probeReadiness?(input: {
    agentId: string;
    workspaceDir: string;
    env: NodeJS.ProcessEnv;
    launch: AcpLaunchSpec;
  }): Promise<RuntimeReadiness>;
}

export interface AcpRuntimeDependencies {
  spawn?: AcpSpawnFn;
  mkdir?: typeof fs.mkdirSync;
  writeFile?: typeof fs.writeFileSync;
  env?: NodeJS.ProcessEnv;
  commandOverride?: string;
  argsOverride?: readonly string[];
  loadBinding?: (agentId: string, env: NodeJS.ProcessEnv) => AcpBinding | Promise<AcpBinding>;
  handshakeTimeoutMs?: number;
  discoveryTimeoutMs?: number;
  killGraceMs?: number;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  currentValue?: string;
  options: AcpConfigOptionValue[];
}

export interface AcpCatalogModel {
  id: string;
  label: string;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

export interface AcpModelCatalog {
  models: AcpCatalogModel[];
  effectiveModel: string;
  agentInfo?: { name?: string; version?: string };
  configOptions?: AcpConfigOption[];
}

export interface DiscoverAcpCatalogOptions {
  cwd: string;
  command: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  killGraceMs?: number;
  spawn?: AcpSpawnFn;
}

export interface ProbeAcpRuntimeOptions {
  agentId?: string;
  cwd: string;
  command?: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  killGraceMs?: number;
  spawn?: AcpSpawnFn;
  loadBinding?: (agentId: string, env: NodeJS.ProcessEnv) => AcpBinding | Promise<AcpBinding>;
}

export function assertValidAcpCommand(command: unknown, label = "ACP 命令"): string {
  if (typeof command !== "string") throw new Error(`${label}必须是字符串`);
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHARS.test(trimmed) || trimmed.startsWith("-")) {
    throw new Error(`${label}格式无效（必须是 1–512 个字符的单行可执行命令或路径，且不能以 - 开头）`);
  }
  if ((trimmed.includes("/") || trimmed.includes("\\")) && !path.isAbsolute(trimmed)) {
    throw new Error(`${label}不能使用相对路径，请填写 PATH 中的命令名或绝对路径`);
  }
  return trimmed;
}

export function assertValidAcpArgs(args: unknown, label = "ACP 参数"): string[] {
  if (args === undefined) return [];
  if (!Array.isArray(args)) throw new Error(`${label}必须是字符串数组`);
  if (args.length > 64) throw new Error(`${label}最多允许 64 项`);
  return args.map((item, index) => {
    if (typeof item !== "string" || item.length > 1024 || CONTROL_CHARS.test(item)) {
      throw new Error(`${label}[${index}] 必须是长度不超过 1024 且不含控制字符的字符串`);
    }
    return item;
  });
}

export function parseAcpArgsEnv(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("LARKIN_ACP_ARGS 必须是合法的 JSON 字符串数组（例如 '[\"acp\"]'）"); }
  return assertValidAcpArgs(parsed, "LARKIN_ACP_ARGS");
}

function configuredModel(model: string | undefined): string | undefined {
  const value = model?.trim();
  return value && value !== "default" ? value : undefined;
}

export function resolveAntigravityModelId(model: string | undefined, reasoningEffort: string | null | undefined): string | undefined {
  const pinned = configuredModel(model);
  if (!pinned) return undefined;
  const effort = reasoningEffort?.trim() || undefined;
  return effort && /-(?:low|medium|high|xhigh|max)$/.test(pinned)
    ? pinned.replace(/-(?:low|medium|high|xhigh|max)$/, `-${effort}`)
    : pinned;
}

function resolveSuffixEffortModelId(
  model: string | undefined,
  reasoningEffort: string | null | undefined,
  availableModelIds?: ReadonlySet<string>,
): string | undefined {
  const pinned = configuredModel(model);
  if (!pinned) return undefined;
  const effort = reasoningEffort?.trim() || undefined;
  if (!effort) return pinned;
  if (EFFORT_SUFFIX.test(pinned)) {
    const replaced = pinned.replace(EFFORT_SUFFIX, `$1-${effort}`);
    if (!availableModelIds?.size || availableModelIds.has(replaced)) return replaced;
  }
  const appended = `${pinned}-${effort}`;
  if (availableModelIds?.has(appended)) return appended;
  return pinned;
}

export function cursorStandingPromptRule(content: string): string {
  return `---\ndescription: Larkin standing prompt\nalwaysApply: true\n---\n${content.endsWith("\n") ? content : `${content}\n`}`;
}

function defaultSpawn(command: string, args: readonly string[], options: Record<string, unknown>): AcpProcessLike {
  const detach = process.platform !== "win32";
  const child = nodeSpawn(command, [...args], { ...options, ...(detach ? { detached: true } : {}), shell: false }) as unknown as AcpProcessLike;
  if (detach && typeof child.pid === "number" && child.pid > 0) detachedProcesses.add(child);
  return child;
}

function signalProcessTree(proc: AcpProcessLike, signal: NodeJS.Signals): boolean {
  if (detachedProcesses.has(proc) && typeof proc.pid === "number" && proc.pid > 0) {
    try { process.kill(-proc.pid, signal); return true; } catch { /* fall back to direct child kill */ }
  }
  try { return proc.kill(signal); } catch { return false; }
}

function terminateChildProcess(proc: AcpProcessLike, graceMs = DEFAULT_KILL_GRACE_MS): void {
  try { proc.stdin?.end?.(); } catch { /* ignore already-closed stdin */ }
  signalProcessTree(proc, "SIGTERM");
  const timer = setTimeout(() => {
    signalProcessTree(proc, "SIGKILL");
  }, graceMs);
  timer.unref?.();
  const clear = (): void => { clearTimeout(timer); };
  proc.once("exit", clear);
  proc.once("error", clear);
}

function writeJsonLine(stdin: AcpWritableLike | null, payload: unknown, inputId: string): Promise<RuntimeInputResult> {
  if (!stdin || stdin.destroyed) {
    return Promise.resolve({ status: "rejected", inputId, retryable: true, reason: "ACP runtime stdin 不可用" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RuntimeInputResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      stdin.write(`${JSON.stringify(payload)}\n`, (error) => finish(error
        ? { status: "rejected", inputId, retryable: true, reason: error.message }
        : { status: "accepted", inputId }));
    } catch (error) {
      finish({ status: "rejected", inputId, retryable: true, reason: (error as Error).message });
    }
  });
}

function parseJsonObject(line: string): Record<string, any> | null {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function toolInputText(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  if (Array.isArray(input) && input.every((part) => typeof part === "string")) return input.join(" ");
  try { return JSON.stringify(input) ?? ""; } catch { return ""; }
}

function acpToolInput(update: Record<string, any>): string {
  const raw = update.rawInput ?? update.args;
  if (typeof raw?.CommandLine === "string") return raw.CommandLine;
  if (typeof raw?.command === "string") return raw.command;
  if (raw && typeof raw === "object" && Object.keys(raw).length) return toolInputText(raw);
  return typeof update.title === "string" ? update.title : "";
}

function attachNdjsonLines(stream: NodeJS.ReadableStream | null, listener: (message: Record<string, any>) => void): (() => void) {
  if (!stream) return () => {};
  const rl = createInterface({ input: stream });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const message = parseJsonObject(trimmed);
    if (message) listener(message);
  });
  return () => { try { rl.close(); } catch { /* ignore */ } };
}

function captureStderr(stream: NodeJS.ReadableStream | null): () => string {
  let tail = "";
  if (!stream) return () => "";
  const onData = (chunk: unknown): void => {
    const text = String(chunk);
    if (!text) return;
    tail += text;
    if (tail.length > MAX_STDERR_CAPTURE) tail = tail.slice(-MAX_STDERR_CAPTURE);
  };
  stream.on("data", onData);
  return () => tail.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(0, 400);
}

function acpPrefix(label: string): string {
  return label === "ACP" ? "ACP" : `${label} ACP`;
}

function validateProtocolVersion(label: string, result: Record<string, any> | undefined): string | null {
  const version = result?.protocolVersion;
  if (version === ACP_PROTOCOL_VERSION) return null;
  const shown = version === undefined ? "未提供" : JSON.stringify(version);
  return `${acpPrefix(label)} 协议版本不兼容（protocol version mismatch）：期望 protocolVersion=${ACP_PROTOCOL_VERSION}，实际返回 ${shown}`;
}

function flattenConfigOptionValues(rawOptions: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(rawOptions)) return [];
  const flattened: AcpConfigOptionValue[] = [];
  for (const entry of rawOptions) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (Array.isArray(record.options)) {
      flattened.push(...flattenConfigOptionValues(record.options));
      continue;
    }
    if (typeof record.value === "string" && record.value.trim()) {
      flattened.push({
        value: record.value.trim(),
        name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : record.value.trim(),
        ...(typeof record.description === "string" && record.description.trim() ? { description: record.description.trim() } : {}),
      });
    }
  }
  return flattened;
}

export function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const options: AcpConfigOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim()) continue;
    const values = flattenConfigOptionValues(record.options);
    if (!values.length) continue;
    options.push({
      id: record.id.trim(),
      name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : record.id.trim(),
      ...(typeof record.category === "string" && record.category.trim() ? { category: record.category.trim() } : {}),
      ...(typeof record.currentValue === "string" && record.currentValue.trim() ? { currentValue: record.currentValue.trim() } : {}),
      options: values,
    });
  }
  return options;
}

function findEffortConfigOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find((option) => option.category === "thought_level")
    ?? configOptions.find((option) => /^(?:reasoning[_-]?effort|thought[_-]?level|thinking[_-]?level|effort)$/i.test(option.id));
}

function findModelConfigOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find((option) => option.category === "model")
    ?? configOptions.find((option) => option.id === "model");
}

function parseAcpSessionModels(result: Record<string, any> | undefined, configOptions: readonly AcpConfigOption[]): {
  models: AcpCatalogModel[];
  effectiveModel: string;
} {
  const modelsState = result?.models && typeof result.models === "object" ? result.models as Record<string, unknown> : {};
  const modelOption = findModelConfigOption(configOptions);
  const directList = Array.isArray(modelsState.availableModels) ? modelsState.availableModels : [];
  const rawList: Array<Record<string, unknown>> = directList.length
    ? directList.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    : (modelOption?.options.map((item) => ({ modelId: item.value, name: item.name })) ?? []);
  const currentModelId = typeof modelsState.currentModelId === "string" && modelsState.currentModelId.trim()
    ? modelsState.currentModelId.trim()
    : (modelOption?.currentValue ?? "");
  const effortOption = findEffortConfigOption(configOptions);
  const configEfforts = effortOption ? effortOption.options.map((item) => item.value) : [];
  const defaultConfigEffort = effortOption?.currentValue;

  interface RawModel {
    id: string;
    label: string;
    family: string | null;
    effort: string | null;
  }

  const raw: RawModel[] = [];
  const seen = new Set<string>();
  for (const record of rawList) {
    const id = typeof record.modelId === "string" ? record.modelId.trim()
      : typeof record.id === "string" ? record.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof record.name === "string" && record.name.trim() ? record.name.trim()
      : typeof record.label === "string" && record.label.trim() ? record.label.trim() : id;
    const suffixMatch = !configEfforts.length ? EFFORT_SUFFIX.exec(id) : null;
    raw.push({
      id,
      label,
      family: suffixMatch ? suffixMatch[1] : null,
      effort: suffixMatch ? suffixMatch[2] : null,
    });
  }

  const families = new Map<string, RawModel[]>();
  for (const entry of raw) {
    if (!entry.family) continue;
    const group = families.get(entry.family) ?? [];
    group.push(entry);
    families.set(entry.family, group);
  }

  const emittedFamilies = new Set<string>();
  const models: AcpCatalogModel[] = [];
  for (const entry of raw) {
    const siblings = entry.family ? families.get(entry.family) : undefined;
    if (entry.family && siblings && siblings.length >= 2) {
      if (emittedFamilies.has(entry.family)) continue;
      emittedFamilies.add(entry.family);
      const levels = EFFORT_ORDER.filter((level) => siblings.some((sibling) => sibling.effort === level));
      const preferred = siblings.find((sibling) => sibling.id === currentModelId)
        ?? siblings.find((sibling) => sibling.effort === "medium")
        ?? siblings[0];
      const baseLabel = preferred.label.replace(EFFORT_LABEL_SUFFIX, "").trim() || preferred.label;
      models.push({
        id: preferred.id,
        label: baseLabel,
        supportedReasoningEfforts: [...levels],
        ...(preferred.effort ? { defaultReasoningEffort: preferred.effort } : {}),
      });
      continue;
    }
    models.push({
      id: entry.id,
      label: entry.label,
      ...(configEfforts.length ? { supportedReasoningEfforts: [...configEfforts] } : {}),
      ...(configEfforts.length && defaultConfigEffort ? { defaultReasoningEffort: defaultConfigEffort } : {}),
    });
  }

  const effectiveModel = currentModelId || models[0]?.id || "default";
  return { models, effectiveModel };
}

type AcpPending =
  | { kind: "initialize" | "session/new" | "session/resume" | "session/load" }
  | { kind: "session/set_model"; sessionId: string; modelId: string; liveUpdate?: boolean }
  | { kind: "session/set_config_option"; role: "model" | "effort"; sessionId: string; configId: string; value: string; liveUpdate?: boolean }
  | { kind: "prompt"; inputId: string; carriedStandingPrompt: boolean };

function standingPromptDeliveryFile(stateDir: string): string {
  return path.join(stateDir, "runtime", "acp-standing-prompt.json");
}

function hasDeliveredStandingPrompt(stateDir: string, sessionId: string, hash: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(standingPromptDeliveryFile(stateDir), "utf8")) as Record<string, unknown>;
    return raw?.sessionId === sessionId && raw?.hash === hash;
  } catch {
    return false;
  }
}

function recordDeliveredStandingPrompt(stateDir: string, sessionId: string, hash: string): void {
  try {
    const file = standingPromptDeliveryFile(stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivateAtomic(file, `${JSON.stringify({ sessionId, hash })}\n`);
  } catch { /* best-effort persistence; session remains functional */ }
}

type Listener = (event: NormalizedRuntimeEvent) => void;

class AcpSession implements RuntimeSession {
  private readonly listeners = new Set<Listener>();
  private unsubscribedEvents: NormalizedRuntimeEvent[] | null = [];
  private requestId = 0;
  private currentSessionId: string | null = null;
  private effectiveModelValue: string | null = null;
  private effectiveEffortValue: string | null = null;
  private initialDefaultEffort: string | null = null;
  private availableModelIds = new Set<string>();
  private modelConfigOptionId: string | null = null;
  private resumeSupported = false;
  private loadSupported = false;
  private inTurn = false;
  private latestPrompt: number | null = null;
  private readonly superseded = new Set<number>();
  private readonly completedTools = new Set<string>();
  private text = "";
  private thought = "";
  private contextUsage: { tokens: number; contextWindow: number } | null = null;
  private configOptions: AcpConfigOption[] = [];
  private standingPromptDelivered = true;
  private settings: RuntimeTurnSettings;
  private readonly pending = new Map<number, AcpPending>();
  private initializeTimer: NodeJS.Timeout | null = null;
  private closedByCaller = false;
  private closeLines: () => void = () => {};
  private readStderr: () => string = () => "";

  constructor(
    private readonly proc: AcpProcessLike,
    private readonly config: RuntimeSessionCreate,
    private readonly profile: AcpProviderProfile,
    private readonly options: { initializeTimeoutMs: number; killGraceMs: number },
  ) {
    this.settings = { model: config.model, reasoningEffort: config.reasoningEffort, fastMode: config.fastMode };
    this.readStderr = captureStderr(proc.stderr);
    this.closeLines = attachNdjsonLines(proc.stdout, (message) => this.onMessage(message));
    proc.once("exit", (code, signal) => {
      this.clearInitializeTimer();
      this.closeLines();
      this.handleUnexpectedExit(code, signal);
      this.emit({ type: "closed", code, signal });
    });
    proc.once("error", (error) => {
      this.clearInitializeTimer();
      this.emit({ type: "error", message: `${acpPrefix(this.profile.label)} 进程启动失败：${error.message}` });
    });
    this.armInitializeTimer();
    this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, { kind: "initialize" });
  }

  get sessionId(): string | null { return this.currentSessionId; }
  get effectiveModel(): string | null { return this.effectiveModelValue; }
  get effectiveReasoningEffort(): string | null { return this.effectiveEffortValue; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    const early = this.unsubscribedEvents ?? [];
    this.unsubscribedEvents = null;
    for (const event of early) listener(event);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: NormalizedRuntimeEvent): void {
    if (this.unsubscribedEvents) this.unsubscribedEvents.push(event);
    else for (const listener of [...this.listeners]) listener(event);
  }

  prompt(input: RuntimeInput): Promise<RuntimeInputResult> { return this.send(input); }

  busyInput(input: RuntimeInput): Promise<RuntimeInputResult> {
    if ((this.profile.busyInput ?? "direct") === "gated" && this.inTurn) {
      return Promise.resolve({
        status: "deferred",
        inputId: input.inputId,
        reason: `${this.profile.label} session is busy with an active turn`,
      });
    }
    return this.send(input);
  }

  private resolveEffectiveModelId(settings: RuntimeTurnSettings): string | undefined {
    if (this.profile.resolveModelId) return this.profile.resolveModelId(settings);
    if (!this.profile.liveModelUpdates) return undefined;
    if (findEffortConfigOption(this.configOptions)) return configuredModel(settings.model);
    return resolveSuffixEffortModelId(settings.model, settings.reasoningEffort, this.availableModelIds);
  }

  private sendModelSelection(sessionId: string, modelId: string, liveUpdate: boolean): void {
    if (this.modelConfigOptionId) {
      this.request("session/set_config_option", {
        sessionId,
        configId: this.modelConfigOptionId,
        value: modelId,
      }, {
        kind: "session/set_config_option",
        role: "model",
        sessionId,
        configId: this.modelConfigOptionId,
        value: modelId,
        ...(liveUpdate ? { liveUpdate: true } : {}),
      });
      return;
    }
    this.request("session/set_model", { sessionId, modelId }, {
      kind: "session/set_model",
      sessionId,
      modelId,
      ...(liveUpdate ? { liveUpdate: true } : {}),
    });
  }

  updateSettings(next: RuntimeTurnSettings): boolean {
    if (!this.currentSessionId || (!this.profile.resolveModelId && !this.profile.liveModelUpdates)) return false;
    const nextModel = this.resolveEffectiveModelId(next);
    if (!nextModel) return false;
    const effortOption = findEffortConfigOption(this.configOptions);
    const desiredEffort = next.reasoningEffort?.trim() || undefined;
    if (effortOption) {
      if (desiredEffort) {
        if (!effortOption.options.some((item) => item.value === desiredEffort)) return false;
      } else if (this.effectiveEffortValue !== null && this.effectiveEffortValue !== this.initialDefaultEffort) {
        if (!this.initialDefaultEffort) return false;
      }
    }
    this.settings = next;
    if (nextModel !== this.effectiveModelValue) {
      this.effectiveModelValue = nextModel;
      this.sendModelSelection(this.currentSessionId, nextModel, true);
    }
    if (effortOption) {
      const targetEffort = desiredEffort ?? this.initialDefaultEffort ?? undefined;
      if (targetEffort && targetEffort !== this.effectiveEffortValue) {
        this.effectiveEffortValue = targetEffort;
        this.request("session/set_config_option", {
          sessionId: this.currentSessionId,
          configId: effortOption.id,
          value: targetEffort,
        }, {
          kind: "session/set_config_option",
          role: "effort",
          sessionId: this.currentSessionId,
          configId: effortOption.id,
          value: targetEffort,
          liveUpdate: true,
        });
      }
    }
    return true;
  }

  async getContextUsage(): Promise<{ tokens: number; contextWindow: number } | null> {
    return this.contextUsage;
  }

  async cancel(_reason: string): Promise<void> {
    if (this.currentSessionId) {
      void writeJsonLine(this.proc.stdin, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.currentSessionId },
      }, "cancel");
    }
  }

  async close(_reason: string): Promise<void> {
    this.closedByCaller = true;
    this.clearInitializeTimer();
    this.closeLines();
    terminateChildProcess(this.proc, this.options.killGraceMs);
  }

  private armInitializeTimer(): void {
    this.clearInitializeTimer();
    if (this.options.initializeTimeoutMs <= 0) return;
    this.initializeTimer = setTimeout(() => {
      if (this.currentSessionId || this.closedByCaller) return;
      const stderr = this.readStderr();
      const detail = stderr ? `（stderr：${stderr}）` : "";
      this.emit({
        type: "error",
        message: `${acpPrefix(this.profile.label)} 初始化超时（${this.options.initializeTimeoutMs}ms）${detail}`,
      });
      this.closedByCaller = true;
      terminateChildProcess(this.proc, this.options.killGraceMs);
    }, this.options.initializeTimeoutMs);
    this.initializeTimer.unref?.();
  }

  private clearInitializeTimer(): void {
    if (this.initializeTimer) {
      clearTimeout(this.initializeTimer);
      this.initializeTimer = null;
    }
  }

  private handleUnexpectedExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closedByCaller) return;
    const hadActivePrompt = this.latestPrompt !== null;
    const activePending = hadActivePrompt ? this.pending.get(this.latestPrompt!) : undefined;
    this.pending.clear();
    this.latestPrompt = null;
    this.superseded.clear();
    if (hadActivePrompt && activePending?.kind === "prompt") {
      const stderr = this.readStderr();
      const exitDetail = signal ? `signal=${signal}` : `code=${code ?? "unknown"}`;
      this.emit({
        type: "input-error",
        inputId: activePending.inputId,
        retryable: true,
        message: `${acpPrefix(this.profile.label)} 进程在执行期间异常退出（${exitDetail}）${stderr ? `：${stderr}` : ""}`,
      });
      this.inTurn = false;
      this.completedTools.clear();
      this.emit({ type: "turn-end", ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}) });
      return;
    }
    if (!this.currentSessionId && (code !== 0 || signal !== null)) {
      const stderr = this.readStderr();
      const exitDetail = signal ? `signal=${signal}` : `code=${code ?? "unknown"}`;
      this.emit({
        type: "error",
        message: `${acpPrefix(this.profile.label)} 进程在初始化完成前退出（${exitDetail}）${stderr ? `：${stderr}` : ""}`,
      });
    }
  }

  private buildPromptBlocks(input: RuntimeInput): { blocks: Array<{ type: "text"; text: string }>; carriedStandingPrompt: boolean } {
    const standing = this.config.standingPrompt.content.trim();
    if (!this.standingPromptDelivered && standing) {
      return {
        blocks: [{ type: "text", text: `${standing}\n\n${input.text}` }],
        carriedStandingPrompt: true,
      };
    }
    return {
      blocks: [{ type: "text", text: input.text }],
      carriedStandingPrompt: false,
    };
  }

  private async send(input: RuntimeInput): Promise<RuntimeInputResult> {
    if (!this.currentSessionId) {
      return { status: "deferred", inputId: input.inputId, reason: `${this.profile.label} session is not initialized` };
    }
    const started = !this.inTurn;
    if (started) {
      this.inTurn = true;
      this.completedTools.clear();
      this.emit({ type: "turn-start" });
    }
    const id = ++this.requestId;
    const previous = this.latestPrompt;
    const { blocks: promptBlocks, carriedStandingPrompt } = this.buildPromptBlocks(input);
    this.pending.set(id, { kind: "prompt", inputId: input.inputId, carriedStandingPrompt });
    this.latestPrompt = id;
    if (previous !== null) {
      this.superseded.add(previous);
      this.flush();
    }
    const result = await writeJsonLine(this.proc.stdin, {
      jsonrpc: "2.0",
      id,
      method: "session/prompt",
      params: { sessionId: this.currentSessionId, prompt: promptBlocks },
    }, input.inputId);
    if (result.status !== "accepted") {
      this.pending.delete(id);
      if (previous !== null) this.superseded.delete(previous);
      if (this.latestPrompt === id) this.latestPrompt = previous;
      if (started) {
        this.inTurn = false;
        this.emit({ type: "turn-end", sessionId: this.currentSessionId });
      }
    }
    return result;
  }

  private request(method: string, params: unknown, pending: AcpPending): number {
    const id = ++this.requestId;
    this.pending.set(id, pending);
    void writeJsonLine(this.proc.stdin, { jsonrpc: "2.0", id, method, params }, `request:${id}`);
    return id;
  }

  private reply(id: unknown, payload: { result: unknown } | { error: { code: number; message: string } }): void {
    void writeJsonLine(this.proc.stdin, { jsonrpc: "2.0", id, ...payload }, `reply:${String(id)}`);
  }

  private sessionMetaParams(): Record<string, unknown> {
    const meta = this.profile.sessionMeta?.(this.config.standingPrompt.content);
    return meta ? { _meta: meta } : {};
  }

  private onMessage(message: Record<string, any>): void {
    if (message.id != null && typeof message.method === "string") return this.onClientRequest(message);
    if (message.id != null && this.pending.has(Number(message.id))) return this.onResponse(Number(message.id), message);
    if (message.method === "session/update") this.onUpdate(message.params ?? {});
  }

  private onClientRequest(message: Record<string, any>): void {
    if (message.method !== "session/request_permission") {
      this.reply(message.id, { error: { code: -32601, message: `Unsupported ACP client request: ${message.method}` } });
      return;
    }
    const options: Array<{ optionId?: string; kind?: string }> = Array.isArray(message.params?.options) ? message.params.options : [];
    const chosen = options.find((option) => option.kind === "allow_always") ?? options.find((option) => option.kind === "allow_once");
    this.reply(message.id, {
      result: {
        outcome: chosen?.optionId ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" },
      },
    });
  }

  private onResponse(id: number, message: Record<string, any>): void {
    const pending = this.pending.get(id)!;
    this.pending.delete(id);
    const error = message.error ? String(message.error.message || `${pending.kind} failed`) : null;
    if (pending.kind === "initialize") {
      // Clear the lightweight initialize timer once handshake completes; slower session/load
      // or session/resume calls are governed by RuntimeHost's LARKIN_SESSION_INIT_TIMEOUT_MS.
      this.clearInitializeTimer();
      if (error) {
        return this.emit({ type: "error", message: `${acpPrefix(this.profile.label)} initialize 失败：${error}` });
      }
      const versionError = validateProtocolVersion(this.profile.label, message.result);
      if (versionError) {
        return this.emit({ type: "error", message: versionError });
      }
      const caps = message.result?.agentCapabilities;
      this.resumeSupported = Boolean(caps?.sessionCapabilities?.resume || caps?.session_capabilities?.resume);
      this.loadSupported = caps?.loadSession === true || caps?.load_session === true
        || Boolean(caps?.sessionCapabilities?.load || caps?.session_capabilities?.load);
      if (this.config.resumeSessionId && this.resumeSupported) {
        this.request("session/resume", {
          sessionId: this.config.resumeSessionId,
          cwd: this.config.workspaceDir,
          mcpServers: [],
          ...this.sessionMetaParams(),
        }, { kind: "session/resume" });
      } else if (this.config.resumeSessionId && this.loadSupported) {
        this.loadSession();
      } else {
        this.newSession();
      }
      return;
    }
    if (pending.kind === "session/resume") {
      if (error) {
        if (this.loadSupported) return this.loadSession();
        return this.newSession();
      }
      return this.finishSessionSetup(this.config.resumeSessionId!, message.result, false);
    }
    if (pending.kind === "session/load") {
      if (error) return this.newSession();
      return this.finishSessionSetup(this.config.resumeSessionId!, message.result, false);
    }
    if (pending.kind === "session/new") {
      const sessionId = message.result?.sessionId;
      if (error || typeof sessionId !== "string" || !sessionId.trim()) {
        return this.emit({ type: "error", message: `${acpPrefix(this.profile.label)} 会话创建失败：${error ?? "未返回 sessionId"}` });
      }
      return this.finishSessionSetup(sessionId, message.result, true);
    }
    if (pending.kind === "session/set_model") {
      if (error) {
        if (/unknown model|invalid model/i.test(error)) this.emit({ type: "configuration-error", message: error });
        else this.emit({ type: "error", message: `${acpPrefix(this.profile.label)} 模型切换失败：${error}` });
        return;
      }
      if (!pending.liveUpdate) this.applyInitialEffortOrAdopt(pending.sessionId, pending.modelId);
      return;
    }
    if (pending.kind === "session/set_config_option") {
      if (error) {
        if (pending.role === "model" && /unknown model|invalid model|unknown value|invalid value/i.test(error)) {
          this.emit({ type: "configuration-error", message: error });
        } else {
          this.emit({ type: "error", message: `${acpPrefix(this.profile.label)} 配置项 ${pending.configId} 设置失败：${error}` });
        }
        return;
      }
      if (Array.isArray(message.result?.configOptions)) {
        this.configOptions = parseAcpConfigOptions(message.result.configOptions);
      }
      if (!pending.liveUpdate) {
        if (pending.role === "model") this.applyInitialEffortOrAdopt(pending.sessionId, pending.value);
        else this.adopt(pending.sessionId, this.effectiveModelValue ?? undefined, pending.value);
      }
      return;
    }
    this.superseded.delete(id);
    if (pending.kind !== "prompt") return;
    if (!error && message.result?.stopReason !== "cancelled" && pending.carriedStandingPrompt) {
      this.standingPromptDelivered = true;
      if (this.config.stateDir && this.currentSessionId) {
        recordDeliveredStandingPrompt(this.config.stateDir, this.currentSessionId, this.config.standingPrompt.hash);
      }
    }
    if (id !== this.latestPrompt) return;
    this.latestPrompt = null;
    this.superseded.clear();
    this.flush();
    if (error) {
      const isAuth = /authentication required|not authenticated|unauthorized|login/i.test(error);
      this.emit({
        type: "input-error",
        inputId: pending.inputId,
        retryable: !isAuth,
        message: error,
        ...(isAuth ? { errorCategory: "auth" as const, nextAction: runtimeLoginNextAction(this.profile.id) } : {}),
      });
    }
    this.inTurn = false;
    this.completedTools.clear();
    this.emit({ type: "turn-end", ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}) });
  }

  private loadSession(): void {
    this.request("session/load", {
      sessionId: this.config.resumeSessionId,
      cwd: this.config.workspaceDir,
      mcpServers: [],
      ...this.sessionMetaParams(),
    }, { kind: "session/load" });
  }

  private newSession(): void {
    this.request("session/new", {
      cwd: this.config.workspaceDir,
      mcpServers: [],
      ...this.sessionMetaParams(),
    }, { kind: "session/new" });
  }

  private finishSessionSetup(sessionId: string, result: Record<string, any> | undefined, isFreshSession: boolean): void {
    this.configOptions = parseAcpConfigOptions(result?.configOptions);
    const modelOption = findModelConfigOption(this.configOptions);
    const directModels = Array.isArray(result?.models?.availableModels) ? result.models.availableModels : [];
    this.availableModelIds = new Set<string>();
    for (const entry of directModels) {
      if (!entry || typeof entry !== "object") continue;
      const id = typeof entry.modelId === "string" ? entry.modelId.trim()
        : typeof entry.id === "string" ? entry.id.trim() : "";
      if (id) this.availableModelIds.add(id);
    }
    if (!this.availableModelIds.size && modelOption) {
      for (const opt of modelOption.options) this.availableModelIds.add(opt.value);
    }
    this.modelConfigOptionId = !directModels.length && modelOption ? modelOption.id : null;
    this.initialDefaultEffort = findEffortConfigOption(this.configOptions)?.currentValue ?? null;
    if (this.profile.standingPromptMode === "first-prompt") {
      this.standingPromptDelivered = this.config.stateDir
        ? hasDeliveredStandingPrompt(this.config.stateDir, sessionId, this.config.standingPrompt.hash)
        : !isFreshSession;
    } else {
      this.standingPromptDelivered = true;
    }
    const currentModel = typeof result?.models?.currentModelId === "string" && result.models.currentModelId
      ? result.models.currentModelId
      : (modelOption?.currentValue ?? undefined);
    const desiredModel = this.resolveEffectiveModelId(this.settings);
    if (desiredModel && desiredModel !== currentModel) {
      this.effectiveModelValue = desiredModel;
      this.sendModelSelection(sessionId, desiredModel, false);
      return;
    }
    this.applyInitialEffortOrAdopt(sessionId, currentModel);
  }

  private applyInitialEffortOrAdopt(sessionId: string, model: string | undefined): void {
    const effortOption = findEffortConfigOption(this.configOptions);
    const desiredEffort = this.settings.reasoningEffort?.trim() || undefined;
    if (effortOption && desiredEffort && desiredEffort !== effortOption.currentValue
        && effortOption.options.some((item) => item.value === desiredEffort)) {
      this.effectiveModelValue = model ?? null;
      this.request("session/set_config_option", {
        sessionId,
        configId: effortOption.id,
        value: desiredEffort,
      }, {
        kind: "session/set_config_option",
        role: "effort",
        sessionId,
        configId: effortOption.id,
        value: desiredEffort,
      });
      return;
    }
    this.adopt(sessionId, model, effortOption?.currentValue);
  }

  private adopt(sessionId: string, model: string | undefined, effort?: string): void {
    this.clearInitializeTimer();
    this.currentSessionId = sessionId;
    this.effectiveModelValue = model ?? null;
    this.effectiveEffortValue = effort ?? null;
    this.emit({
      type: "session-init",
      sessionId,
      ...(model ? { model } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
    });
  }

  private onUpdate(params: Record<string, any>): void {
    const update = params.update ?? {};
    if (update.sessionUpdate === "usage_update") {
      const used = Number(update.used);
      const size = Number(update.size);
      if (Number.isFinite(used) && used >= 0 && Number.isFinite(size) && size > 0) {
        this.contextUsage = { tokens: used, contextWindow: size };
      }
      return;
    }
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = parseAcpConfigOptions(update.configOptions);
      return;
    }
    if (!this.inTurn || params.sessionId !== this.currentSessionId) return;
    const chunk = typeof update.content?.text === "string" ? update.content.text : "";
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (!chunk || this.superseded.size) return;
        this.flushThought();
        this.emit({ type: "text-delta", text: chunk, ...(this.text ? {} : { newBlock: true }) });
        this.text += chunk;
        return;
      case "agent_thought_chunk":
        if (!chunk || this.superseded.size) return;
        this.flushText();
        this.thought += chunk;
        return;
      case "tool_call": {
        this.flush();
        const input = acpToolInput(update);
        const toolId = update.toolCallId ? String(update.toolCallId) : undefined;
        const name = String(update.name || update.kind || update.title || "tool");
        this.emit({
          type: "activity",
          activity: "tool",
          name,
          ...(input ? { text: input } : {}),
          ...(toolId ? { toolId } : {}),
        });
        if ((update.status === "completed" || update.status === "failed") && (!toolId || !this.completedTools.has(toolId))) {
          if (toolId) this.completedTools.add(toolId);
          this.emit({ type: "tool-result", ok: update.status === "completed", ...(toolId ? { toolId } : {}) });
        }
        return;
      }
      case "tool_call_update": {
        const toolId = update.toolCallId ? String(update.toolCallId) : undefined;
        if ((update.status === "completed" || update.status === "failed") && (!toolId || !this.completedTools.has(toolId))) {
          if (toolId) this.completedTools.add(toolId);
          this.emit({ type: "tool-result", ok: update.status === "completed", ...(toolId ? { toolId } : {}) });
        }
        return;
      }
      default:
        return;
    }
  }

  private flush(): void { this.flushThought(); this.flushText(); }

  private flushText(): void {
    if (this.text) this.emit({ type: "activity", activity: "text", text: this.text });
    this.text = "";
  }

  private flushThought(): void {
    if (this.thought.trim()) this.emit({ type: "activity", activity: "thinking", text: this.thought });
    this.thought = "";
  }
}

async function tryLoadConfiguredAcpBinding(agentId: string, env: NodeJS.ProcessEnv): Promise<AcpBinding | null> {
  if (!agentId) return null;
  const { loadConfig } = await import("../platform/config.js");
  const binding = loadConfig(env).config.agents[agentId]?.acp as AcpBinding | undefined;
  if (!binding?.command) return null;
  return { command: assertValidAcpCommand(binding.command), args: assertValidAcpArgs(binding.args) };
}

/** Thin profile for Antigravity CLI (`agy acp --dangerously-skip-permissions`). */
export const ANTIGRAVITY_ACP_PROFILE: AcpProviderProfile = {
  id: "antigravity",
  label: "Antigravity",
  standingPromptMode: "meta",
  busyInput: "direct",
  resolveLaunch({ env, commandOverride }) {
    return {
      command: commandOverride ?? env.LARKIN_ANTIGRAVITY_COMMAND ?? "agy",
      args: ["acp", "--dangerously-skip-permissions"],
    };
  },
  prepareWorkspace({ input, productionSpawn, writeFile }) {
    // Clean up legacy stream-json workspace rule files so ACP _meta.antigravity.systemPrompt.append is not duplicated.
    if (!productionSpawn || writeFile) return;
    const rulesDir = path.join(input.workspaceDir, ".agents", "rules");
    try {
      for (const entry of fs.readdirSync(rulesDir)) {
        if (/^larkin-standing-prompt(?:-part-\d+)?\.md$/.test(entry)) {
          fs.rmSync(path.join(rulesDir, entry), { force: true });
        }
      }
    } catch { /* no legacy rule files */ }
  },
  sessionMeta: (standingPrompt) => ({ antigravity: { systemPrompt: { append: standingPrompt } } }),
  resolveModelId: (settings) => resolveAntigravityModelId(settings.model, settings.reasoningEffort),
  probeReadiness: ({ agentId, workspaceDir, env, launch }) =>
    probeNativeRuntimeReadiness({ runtime: "antigravity", agentId, cwd: workspaceDir, env, command: launch.command }),
};

/** Thin profile for Cursor CLI (`cursor-agent [--model <id>] acp`). */
export const CURSOR_ACP_PROFILE: AcpProviderProfile = {
  id: "cursor",
  label: "Cursor",
  standingPromptMode: "workspace",
  busyInput: "direct",
  resolveLaunch({ model, env, commandOverride }) {
    const pinned = configuredModel(model);
    return {
      command: commandOverride ?? env.LARKIN_CURSOR_COMMAND ?? "cursor-agent",
      args: [...(pinned ? ["--model", pinned] : []), "acp"],
    };
  },
  prepareWorkspace({ input, mkdir, writeFile }) {
    const rulesDir = path.join(input.workspaceDir, ".cursor", "rules");
    mkdir(rulesDir, { recursive: true });
    const ruleFile = path.join(rulesDir, "larkin-standing-prompt.mdc");
    const rule = cursorStandingPromptRule(input.standingPrompt.content);
    if (writeFile) writeFile(ruleFile, rule, { mode: 0o600 });
    else writePrivateAtomic(ruleFile, rule);
  },
  probeReadiness: ({ agentId, workspaceDir, env, launch }) =>
    probeNativeRuntimeReadiness({ runtime: "cursor", agentId, cwd: workspaceDir, env, command: launch.command }),
};

/** Thin profile for generic user-configured standard ACP agents (`runtime = "acp"`). */
export const GENERIC_ACP_PROFILE: AcpProviderProfile = {
  id: "acp",
  label: "ACP",
  standingPromptMode: "first-prompt",
  busyInput: "gated",
  liveModelUpdates: true,
  async resolveLaunch({ agentId, env, commandOverride, argsOverride, loadBinding }) {
    if (commandOverride) {
      return {
        command: assertValidAcpCommand(commandOverride),
        args: argsOverride !== undefined ? assertValidAcpArgs(argsOverride) : parseAcpArgsEnv(env.LARKIN_ACP_ARGS),
      };
    }
    if (loadBinding) {
      const binding = await loadBinding(agentId, env);
      return {
        command: assertValidAcpCommand(binding.command),
        args: assertValidAcpArgs(binding.args),
      };
    }
    const configured = await tryLoadConfiguredAcpBinding(agentId, env);
    if (configured) return configured;
    if (env.LARKIN_ACP_COMMAND?.trim()) {
      return {
        command: assertValidAcpCommand(env.LARKIN_ACP_COMMAND),
        args: argsOverride !== undefined ? assertValidAcpArgs(argsOverride) : parseAcpArgsEnv(env.LARKIN_ACP_ARGS),
      };
    }
    throw new Error(`未配置 ACP Agent 命令：请先运行 \`larkin config acp set <command> [args...] --agent ${agentId || "<App ID>"}\`（或设置 LARKIN_ACP_COMMAND）`);
  },
};

export const ACP_PROFILES: Record<AcpRuntimeId, AcpProviderProfile> = {
  antigravity: ANTIGRAVITY_ACP_PROFILE,
  cursor: CURSOR_ACP_PROFILE,
  acp: GENERIC_ACP_PROFILE,
};

function resolveProfile(profileOrId: AcpRuntimeId | AcpProviderProfile): AcpProviderProfile {
  if (typeof profileOrId !== "string") return profileOrId;
  const profile = ACP_PROFILES[profileOrId];
  if (!profile) throw new Error(`未知 ACP runtime：${String(profileOrId)}`);
  return profile;
}

interface OneShotAcpResult {
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  models: AcpCatalogModel[];
  effectiveModel: string;
  configOptions: AcpConfigOption[];
}

async function runOneShotAcpHandshake(options: {
  label: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  createSession: boolean;
  timeoutMs: number;
  killGraceMs: number;
  spawn: AcpSpawnFn;
}): Promise<OneShotAcpResult> {
  const child = options.spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: { ...options.env, NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  const readStderr = captureStderr(child.stderr);
  let closeLines = () => {};

  return await new Promise<OneShotAcpResult>((resolve, reject) => {
    let settled = false;
    let requestId = 0;
    let initRequestId = 0;
    let newSessionRequestId = 0;
    let agentInfo: { name?: string; version?: string } | undefined;
    let agentCapabilities: Record<string, unknown> | undefined;

    const cleanup = (): void => {
      clearTimeout(timer);
      closeLines();
      terminateChildProcess(child, options.killGraceMs);
    };
    const finish = (error?: Error, result?: OneShotAcpResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result!);
    };

    const prefix = acpPrefix(options.label);
    const timer = setTimeout(() => {
      const stderr = readStderr();
      finish(new Error(`${prefix} 探测超时（${options.timeoutMs}ms）${stderr ? `：${stderr}` : ""}`));
    }, options.timeoutMs);
    timer.unref?.();

    const sendRequest = (method: string, params: unknown): number => {
      const id = ++requestId;
      void writeJsonLine(child.stdin, { jsonrpc: "2.0", id, method, params }, `probe:${id}`).then((result) => {
        if (result.status !== "accepted") {
          setImmediate(() => {
            finish(new Error(`${prefix} 请求 ${method} 写入失败：${result.reason}`));
          });
        }
      });
      return id;
    };

    closeLines = attachNdjsonLines(child.stdout, (message) => {
      if (settled) return;
      if (message.id != null && typeof message.method === "string") {
        void writeJsonLine(child.stdin, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported ACP client request during probe: ${message.method}` },
        }, `probe-reply:${String(message.id)}`);
        return;
      }
      const id = Number(message.id);
      if (id === initRequestId) {
        if (message.error) {
          return finish(new Error(`${prefix} initialize 失败：${String(message.error.message || "unknown error")}`));
        }
        const versionError = validateProtocolVersion(options.label, message.result);
        if (versionError) return finish(new Error(versionError));
        const info = message.result?.agentInfo;
        if (info && typeof info === "object") {
          agentInfo = {
            ...(typeof info.name === "string" ? { name: info.name } : {}),
            ...(typeof info.version === "string" ? { version: info.version } : {}),
          };
        }
        if (message.result?.agentCapabilities && typeof message.result.agentCapabilities === "object") {
          agentCapabilities = message.result.agentCapabilities as Record<string, unknown>;
        }
        if (!options.createSession) {
          return finish(undefined, { agentInfo, agentCapabilities, models: [], effectiveModel: "default", configOptions: [] });
        }
        newSessionRequestId = sendRequest("session/new", { cwd: options.cwd, mcpServers: [] });
        return;
      }
      if (newSessionRequestId && id === newSessionRequestId) {
        if (message.error) {
          return finish(new Error(`${prefix} session/new 失败：${String(message.error.message || "unknown error")}`));
        }
        const configOptions = parseAcpConfigOptions(message.result?.configOptions);
        const { models, effectiveModel } = parseAcpSessionModels(message.result, configOptions);
        return finish(undefined, { agentInfo, agentCapabilities, models, effectiveModel, configOptions });
      }
    });

    child.once("error", (error) => {
      finish(new Error(`${prefix} 进程启动失败：${error.message}`));
    });
    child.once("exit", (code, signal) => {
      const stderr = readStderr();
      const detail = signal ? `signal=${signal}` : `code=${code ?? "unknown"}`;
      finish(new Error(`${prefix} 进程提前退出（${detail}）${stderr ? `：${stderr}` : ""}`));
    });

    initRequestId = sendRequest("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  });
}

/**
 * Deep module owning all ACP runtime adapters, readiness probes, and model discovery.
 */
export class AcpRuntimeModule {
  constructor(private readonly defaults: AcpRuntimeDependencies = {}) {}

  createAdapter(profileOrId: AcpRuntimeId | AcpProviderProfile, overrides: AcpRuntimeDependencies = {}): RuntimeAdapter {
    const profile = resolveProfile(profileOrId);
    const deps: AcpRuntimeDependencies = { ...this.defaults, ...overrides };
    const spawn = deps.spawn ?? defaultSpawn;
    const productionSpawn = !deps.spawn;
    const initializeTimeoutMs = deps.handshakeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
    const discoveryTimeoutMs = deps.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    let resolvedExecutable: string | null = null;
    let resolvedLaunchKey: string | null = null;

    const resolveLaunchFor = async (input: {
      agentId: string;
      workspaceDir: string;
      model?: string;
      reasoningEffort?: string | null;
      env: NodeJS.ProcessEnv;
    }): Promise<AcpLaunchSpec> => profile.resolveLaunch({
      agentId: input.agentId,
      workspaceDir: input.workspaceDir,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      env: input.env,
      commandOverride: deps.commandOverride,
      argsOverride: deps.argsOverride,
      loadBinding: deps.loadBinding,
    });

    const adapter: RuntimeAdapter = {
      id: profile.id,
      capabilities: { ...ACP_CAPABILITIES, busyInput: profile.busyInput ?? ACP_CAPABILITIES.busyInput },
      async probe(input): Promise<RuntimeReadiness> {
        const env = { ...globalThis.process.env, ...deps.env, ...input.env };
        let launch: AcpLaunchSpec;
        try {
          launch = await resolveLaunchFor({
            agentId: input.agentId,
            workspaceDir: input.workspaceDir,
            env,
          });
        } catch (error) {
          resolvedExecutable = null;
          resolvedLaunchKey = null;
          if (error instanceof RuntimePrerequisiteError) return error.readiness;
          return {
            runtime: profile.id,
            state: "missing",
            reason: error instanceof Error ? error.message : String(error),
            nextAction: `请先运行 \`larkin config acp set <command> [args...] --agent ${input.agentId}\` 配置 ACP Agent 命令。`,
          };
        }
        const readiness = profile.probeReadiness
          ? await profile.probeReadiness({ agentId: input.agentId, workspaceDir: input.workspaceDir, env, launch })
          : await probeAcpLaunch({
            runtime: profile.id,
            label: profile.label,
            cwd: input.workspaceDir,
            launch,
            env,
            spawn: deps.spawn,
            timeoutMs: discoveryTimeoutMs,
            killGraceMs,
          });
        if (readiness.state === "ready" && readiness.executable) {
          resolvedExecutable = readiness.executable;
          resolvedLaunchKey = launch.command;
        } else {
          resolvedExecutable = null;
          resolvedLaunchKey = null;
        }
        return readiness;
      },
      async createSession(input): Promise<RuntimeSession> {
        const env = { ...globalThis.process.env, ...deps.env, ...input.env, NO_COLOR: "1" };
        let launch: AcpLaunchSpec;
        try {
          launch = await resolveLaunchFor({
            agentId: input.agentId,
            workspaceDir: input.workspaceDir,
            model: input.model,
            reasoningEffort: input.reasoningEffort,
            env,
          });
        } catch (error) {
          if (error instanceof RuntimePrerequisiteError) throw error;
          throw new RuntimePrerequisiteError({
            runtime: profile.id,
            state: "missing",
            reason: error instanceof Error ? error.message : String(error),
            nextAction: `请先运行 \`larkin config acp set <command> [args...] --agent ${input.agentId}\` 配置 ACP Agent 命令。`,
          });
        }
        if (productionSpawn && (!resolvedExecutable || resolvedLaunchKey !== launch.command)) {
          const readiness = await adapter.probe!({
            agentId: input.agentId,
            workspaceDir: input.workspaceDir,
            stateDir: input.stateDir,
            env: input.env,
          });
          if (readiness.state !== "ready") throw new RuntimePrerequisiteError(readiness);
        }
        profile.prepareWorkspace?.({
          input,
          productionSpawn,
          mkdir: deps.mkdir ?? fs.mkdirSync,
          writeFile: deps.writeFile,
        });
        const executable = productionSpawn && resolvedExecutable ? resolvedExecutable : launch.command;
        const child = spawn(executable, [...launch.args], {
          cwd: input.workspaceDir,
          env: { ...env, ...launch.env },
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
        });
        return new AcpSession(child, input, profile, { initializeTimeoutMs, killGraceMs });
      },
    };
    return adapter;
  }

  async discoverCatalog(options: DiscoverAcpCatalogOptions): Promise<AcpModelCatalog> {
    const command = assertValidAcpCommand(options.command);
    const args = assertValidAcpArgs(options.args);
    const env = { ...globalThis.process.env, ...this.defaults.env, ...options.env };
    const spawn = options.spawn ?? this.defaults.spawn ?? defaultSpawn;
    const executable = options.spawn || this.defaults.spawn ? command : resolveRuntimeExecutable(command, env);
    if (!executable) {
      throw new Error(`找不到 ACP 可执行文件：${command}`);
    }
    const result = await runOneShotAcpHandshake({
      label: "ACP",
      command: executable,
      args,
      cwd: options.cwd,
      env,
      createSession: true,
      timeoutMs: options.timeoutMs ?? this.defaults.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
      killGraceMs: options.killGraceMs ?? this.defaults.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      spawn,
    });
    return {
      models: result.models,
      effectiveModel: result.effectiveModel,
      ...(result.agentInfo ? { agentInfo: result.agentInfo } : {}),
      ...(result.configOptions.length ? { configOptions: result.configOptions } : {}),
    };
  }
}

async function probeAcpLaunch(input: {
  runtime: AcpRuntimeId;
  label: string;
  cwd: string;
  launch: AcpLaunchSpec;
  env: NodeJS.ProcessEnv;
  spawn?: AcpSpawnFn;
  timeoutMs: number;
  killGraceMs: number;
}): Promise<RuntimeReadiness> {
  const executable = input.spawn ? input.launch.command : resolveRuntimeExecutable(input.launch.command, input.env);
  if (!executable) {
    return {
      runtime: input.runtime,
      state: "missing",
      reason: `找不到 ${input.label} 可执行文件：${input.launch.command}`,
      nextAction: input.runtime === "acp"
        ? "确认 ACP Agent 命令已安装并在 PATH 中（或配置绝对路径），然后重试。"
        : `安装 ${input.label} 并确保可执行文件在 PATH 中。`,
    };
  }
  try {
    const result = await runOneShotAcpHandshake({
      label: input.label,
      command: executable,
      args: input.launch.args,
      cwd: input.cwd,
      env: { ...input.env, ...input.launch.env },
      createSession: false,
      timeoutMs: input.timeoutMs,
      killGraceMs: input.killGraceMs,
      spawn: input.spawn ?? defaultSpawn,
    });
    const version = [result.agentInfo?.name, result.agentInfo?.version].filter(Boolean).join(" ") || undefined;
    return { runtime: input.runtime, state: "ready", executable, ...(version ? { version } : {}) };
  } catch (error) {
    const classified = error instanceof RuntimePrerequisiteError
      ? error.readiness
      : classifyRuntimePrerequisite(input.runtime, error, executable);
    return { ...classified, executable };
  }
}

const defaultAcpRuntimeModule = new AcpRuntimeModule();

export function createAcpRuntimeAdapter(
  profileOrId: AcpRuntimeId | AcpProviderProfile,
  dependencies: AcpRuntimeDependencies = {},
): RuntimeAdapter {
  return defaultAcpRuntimeModule.createAdapter(profileOrId, dependencies);
}

export function discoverAcpModelCatalog(options: DiscoverAcpCatalogOptions): Promise<AcpModelCatalog> {
  return defaultAcpRuntimeModule.discoverCatalog(options);
}

export async function probeAcpRuntime(options: ProbeAcpRuntimeOptions): Promise<RuntimeReadiness> {
  const env = { ...globalThis.process.env, ...options.env };
  let launch: AcpLaunchSpec;
  try {
    launch = await GENERIC_ACP_PROFILE.resolveLaunch({
      agentId: options.agentId ?? "",
      workspaceDir: options.cwd,
      env,
      commandOverride: options.command,
      argsOverride: options.args,
      loadBinding: options.loadBinding,
    });
  } catch (error) {
    if (error instanceof RuntimePrerequisiteError) return error.readiness;
    const hint = options.agentId
      ? `请先运行 \`larkin config acp set <command> [args...] --agent ${options.agentId}\` 配置 ACP Agent 命令。`
      : "请先运行 `larkin config acp set <command> [args...] --agent <App ID>` 配置 ACP Agent 命令。";
    return {
      runtime: "acp",
      state: "missing",
      reason: error instanceof Error ? error.message : String(error),
      nextAction: hint,
    };
  }
  return probeAcpLaunch({
    runtime: "acp",
    label: GENERIC_ACP_PROFILE.label,
    cwd: options.cwd,
    launch,
    env,
    spawn: options.spawn,
    timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
    killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
  });
}
