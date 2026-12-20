import { execFile as nodeExecFile } from "node:child_process";
import type { HostAgent } from "./host-business-state.js";
import { managedOfficialLarkCli } from "../app/agent-lark-cli-workspace.js";

interface EyeAgent extends HostAgent { feishuProfile?: string | null }
interface Reaction { msgId: string; reactionId: string }
interface EyeState {
  sawActive: boolean;
  fallbackTimer: NodeJS.Timeout | null;
  completionTimer: NodeJS.Timeout | null;
  /** Advances on every add/clear to invalidate stale idle-grace and fallback timers. */
  gen: number;
  /** Advances only on clear() so concurrent messages in the same turn stay valid until cleared. */
  clearGen: number;
}
interface ApiResult { ok?: boolean; data?: { reaction_id?: string }; error?: unknown; [key: string]: unknown }
export type LarkApiParams = Record<string, string | number | boolean | null | undefined>;
type ApiCallback = (error: Error | null, result: ApiResult | null) => void;
type ExecFile = typeof nodeExecFile;

export interface ProcessingEyeEligibility {
  chatType?: string | null;
  channelType?: string | null;
  parentChannelType?: string | null;
  mentionedBot?: boolean;
}

function isPrivateChat(input: ProcessingEyeEligibility): boolean {
  const chatType = String(input.chatType || "").toLowerCase();
  if (chatType === "p2p" || chatType === "dm") return true;
  if (String(input.channelType || "").toLowerCase() === "dm") return true;
  return String(input.parentChannelType || "").toLowerCase() === "dm";
}

/** OnIt 只给明确找机器人的消息：私聊，或入站 @bot（含 @all）。群里未 @ 的消息（含话题内）不点。 */
export function shouldShowProcessingEye(input: ProcessingEyeEligibility): boolean {
  return isPrivateChat(input) || input.mentionedBot === true;
}

/**
 * Feishu emoji_types that all read as 「收到、在办」. Each add picks one at random so the
 * reaction does not look like a fixed stamp; every one was checked against the real reactions
 * API (2026-12-07). Messages and card interactions share this set.
 */
export const PROCESSING_REACTIONS = Object.freeze(["OnIt", "Get", "OneSecond", "Typing", "MUSCLE", "FISTBUMP", "SALUTE", "GoGoGo"]);

export interface ProcessingEyeOptions {
  execFile?: ExecFile;
  log?: (...parts: unknown[]) => void;
  recordStatusError?: (agent: EyeAgent, text: string) => void;
  readPending?: (agent: EyeAgent) => Reaction[];
  writePending?: (agent: EyeAgent, items: readonly Reaction[]) => void;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  envForAgent?: (agent: EyeAgent) => NodeJS.ProcessEnv;
  cliForAgent?: (agent: EyeAgent) => { command: string; argsPrefix: string[]; env: NodeJS.ProcessEnv };
  /** [0, 1) source for picking the reaction; tests pin it. */
  random?: () => number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || "?");
}

export class ProcessingEyeOrchestrator {
  private readonly pending = new Map<string, Reaction[]>();
  /** Reactions being added, per Agent: message id → the clearGen epoch that requested it. */
  private readonly inflight = new Map<string, Map<string, number>>();
  private readonly state = new Map<string, EyeState>();
  private readonly execFile: ExecFile;
  private readonly log: (...parts: unknown[]) => void;
  private readonly recordError: (agent: EyeAgent, text: string) => void;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;

  constructor(private readonly options: ProcessingEyeOptions = {}) {
    this.execFile = options.execFile ?? nodeExecFile;
    this.log = options.log ?? (() => {});
    this.recordError = options.recordStatusError ?? (() => {});
    this.setTimer = options.setTimer ?? setTimeout;
    this.clearTimer = options.clearTimer ?? clearTimeout;
  }

  larkApi(agent: EyeAgent, method: string, apiPath: string, data: unknown, callback?: ApiCallback): void;
  larkApi(agent: EyeAgent, method: string, apiPath: string, data: unknown, params: LarkApiParams | null | undefined, callback?: ApiCallback): void;
  larkApi(
    agent: EyeAgent,
    method: string,
    apiPath: string,
    data: unknown,
    paramsOrCallback?: LarkApiParams | null | ApiCallback,
    maybeCallback?: ApiCallback,
  ): void {
    const callback = typeof paramsOrCallback === "function" ? paramsOrCallback : maybeCallback;
    const explicitParams = typeof paramsOrCallback === "function" ? null : (paramsOrCallback ?? null);
    let cleanPath = apiPath;
    const mergedParams: Record<string, string> = {};
    if (apiPath.includes("?")) {
      const parsed = new URL(apiPath, "http://larkin.local");
      cleanPath = parsed.pathname;
      for (const [key, value] of parsed.searchParams.entries()) mergedParams[key] = value;
    }
    if (explicitParams) {
      for (const [key, value] of Object.entries(explicitParams)) {
        if (value === undefined || value === null) continue;
        mergedParams[key] = String(value);
      }
    }
    const args = ["api", method, cleanPath];
    if (Object.keys(mergedParams).length > 0) args.push("--params", JSON.stringify(mergedParams));
    if (data) args.push("--data", JSON.stringify(data));
    const selected = this.options.cliForAgent?.(agent) ?? (() => {
      const managed = managedOfficialLarkCli(agent, this.options.envForAgent?.(agent) ?? process.env);
      return { command: managed.command.command, argsPrefix: managed.command.argsPrefix, env: managed.env };
    })();
    this.execFile(selected.command, [...selected.argsPrefix, ...args], { encoding: "utf8", timeout: 10_000,
      env: selected.env }, (error, stdout, stderr) => {
      let result: ApiResult | null = null;
      try { result = JSON.parse(String(stdout)) as ApiResult; } catch { /* non-JSON */ }
      if (error && !result) {
        const killed = "killed" in error && Boolean(error.killed);
        // 不回显命令行：execFile 的 message 以整条命令开头，会占满 recentErrors 的 200 字符截断额度，
        // 把真正可诊断的 exit 码和 stderr 挤出去（2026-07-17 三次偶发失败均因此无法定位）。
        const code = (error as { code?: number | string }).code;
        const head = String(stderr || "").trim().slice(0, 160) || String(stdout || "").trim().slice(0, 120);
        const detail = (killed ? "超时(10s)被杀" : `exit=${code ?? "?"}`) + (head ? ` | ${head}` : "");
        const endpoint = cleanPath.split("/").slice(-2).join("/");
        this.log(`larkApi ${method} ${endpoint} 失败 agent=${agent.name}: ${detail}`);
        const processingReaction = /\/reactions(?:\/[^/]+)?$/.test(cleanPath);
        if (!processingReaction) this.recordError(agent, `larkApi ${method} ${endpoint}: ${detail}`);
      }
      callback?.(error, result);
    });
  }

  private save(agent: EyeAgent): void {
    try { this.options.writePending?.(agent, this.pending.get(agent.agentId) || []); }
    catch { /* best effort */ }
  }

  private getState(agent: EyeAgent): EyeState {
    const existing = this.state.get(agent.agentId);
    if (existing) return existing;
    const created = { sawActive: false, fallbackTimer: null, completionTimer: null, gen: 0, clearGen: 0 };
    this.state.set(agent.agentId, created);
    return created;
  }

  private cancelCompletion(state: EyeState): void {
    if (!state.completionTimer) return;
    this.clearTimer(state.completionTimer);
    state.completionTimer = null;
  }

  restoreAndClear(agent: EyeAgent): void {
    let leftovers: Reaction[] = [];
    try { leftovers = this.options.readPending?.(agent) || []; } catch { return; }
    if (!leftovers.length) return;
    this.pending.set(agent.agentId, leftovers);
    this.clear(agent, "启动清扫遗留");
  }

  add(agent: EyeAgent, msgId: string): void {
    if (!agent.feishuProfile || !msgId || !msgId.startsWith("om_")) {
      this.log(`👀 跳过 agent=${agent.name} msg=${msgId || "?"} profile=${agent.feishuProfile || "缺"}（不满足点表情条件）`);
      return;
    }
    const state = this.getState(agent);
    const inflight = this.inflight.get(agent.agentId) ?? new Map<string, number>();
    this.inflight.set(agent.agentId, inflight);
    const clearEpoch = state.clearGen;
    // A message that already carries this turn's reaction (a card pressed again) gets no
    // second one; the existing reaction just stays until the turn that handles it ends.
    const duplicate = (this.pending.get(agent.agentId) || []).some((item) => item.msgId === msgId)
      || inflight.get(msgId) === clearEpoch;
    state.gen += 1;
    // A successful delivery may emit turn-start before the Feishu POST is
    // attempted, and a new inbound message may arrive during idle grace. The
    // add itself therefore establishes an active generation instead of
    // erasing activity already observed for that turn.
    state.sawActive = true;
    this.cancelCompletion(state);
    if (state.fallbackTimer) this.clearTimer(state.fallbackTimer);
    const generation = state.gen;
    let fallbackTimer: NodeJS.Timeout;
    fallbackTimer = this.setTimer(() => {
      const current = this.state.get(agent.agentId);
      if (current?.gen !== generation || current.fallbackTimer !== fallbackTimer) return;
      this.clear(agent, "15分钟兜底");
    }, 15 * 60 * 1000);
    state.fallbackTimer = fallbackTimer;
    if (duplicate) {
      this.log(`👀 已在 agent=${agent.name} msg=${msgId}（不重复点）`);
      return;
    }
    this.log(`👀 点上尝试 agent=${agent.name} msg=${msgId}`);
    const random = this.options.random ?? Math.random;
    const index = Math.max(0, Math.min(PROCESSING_REACTIONS.length - 1, Math.floor(random() * PROCESSING_REACTIONS.length)));
    const emojiType = PROCESSING_REACTIONS[index] ?? PROCESSING_REACTIONS[0];
    inflight.set(msgId, clearEpoch);
    try {
      this.larkApi(agent, "POST", `/open-apis/im/v1/messages/${msgId}/reactions`, { reaction_type: { emoji_type: emojiType } }, (error, result) => {
        if (inflight.get(msgId) === clearEpoch) inflight.delete(msgId);
        const reactionId = result?.data?.reaction_id;
        if (!reactionId) {
          this.log(`👀 点上失败 msg=${msgId}: ${result ? JSON.stringify(result.error || result).slice(0, 120) : errorMessage(error)}`);
          return;
        }
        if ((this.state.get(agent.agentId)?.clearGen ?? 0) !== clearEpoch) {
          this.log(`👀 迟到回执自删 agent=${agent.name} msg=${msgId}（点上生效前执行已结束）`);
          this.larkApi(agent, "DELETE", `/open-apis/im/v1/messages/${msgId}/reactions/${reactionId}`, null, () => {});
          return;
        }
        const list = this.pending.get(agent.agentId) || [];
        list.push({ msgId, reactionId });
        this.pending.set(agent.agentId, list);
        this.save(agent);
      });
    } catch (error) {
      if (inflight.get(msgId) === clearEpoch) inflight.delete(msgId);
      throw error;
    }
  }

  clear(agent: EyeAgent, reason?: string): void {
    const state = this.state.get(agent.agentId);
    if (state) {
      state.gen += 1;
      state.clearGen += 1;
      state.sawActive = false;
      if (state.fallbackTimer) { this.clearTimer(state.fallbackTimer); state.fallbackTimer = null; }
      this.cancelCompletion(state);
    }
    this.inflight.get(agent.agentId)?.clear();
    const list = this.pending.get(agent.agentId) || [];
    if (!list.length) {
      this.log(`👀 清除(无待摘) agent=${agent.name} 原因=${reason || "?"}`);
      return;
    }
    this.pending.set(agent.agentId, []);
    this.save(agent);
    for (const { msgId, reactionId } of list) {
      this.larkApi(agent, "DELETE", `/open-apis/im/v1/messages/${msgId}/reactions/${reactionId}`, null, (error, result) => {
        if (error || result?.ok === false) {
          this.log(`👀 摘除失败 msg=${msgId}: ${result ? JSON.stringify(result.error || {}).slice(0, 120) : errorMessage(error)}`);
        }
      });
    }
    // 执行结束（含正常完成）：只摘除 👀，不再追加任何完成 reaction（用户 2026-08-12 要求）。
    this.log(`👀 已摘 agent=${agent.name} n=${list.length} 原因=${reason || "?"}`);
  }

  observeActivity(agent: EyeAgent, activity: string | undefined): void {
    const state = this.getState(agent);
    if (activity === "error" || activity === "offline") {
      this.clear(agent, `activity:${activity}`);
      return;
    }
    if (activity === "idle") {
      if (!state.sawActive || state.completionTimer) return;
      const generation = state.gen;
      let completionTimer: NodeJS.Timeout;
      completionTimer = this.setTimer(() => {
        const current = this.state.get(agent.agentId);
        if (current?.gen !== generation || current.completionTimer !== completionTimer) return;
        this.clear(agent, "activity:idle(执行结束缓冲完成)");
      }, 1_000);
      state.completionTimer = completionTimer;
      return;
    }
    // Runtime adapters may add new intermediate activity types. Anything other
    // than an explicit terminal state means the turn is still active.
    state.sawActive = true;
    this.cancelCompletion(state);
  }
}
