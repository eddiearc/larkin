import crypto from "node:crypto";

export interface ChannelMessage {
  chatId?: string;
  chatMode?: string;
  chatType?: string;
  senderId?: string;
  messageId?: string;
  content?: string;
  createTime?: string | number;
  threadId?: string | null;
  /** Feishu quoted/replied parent message id (`parent_id`), exposed by `@larksuite/channel` as `replyToMessageId`. */
  replyToMessageId?: string | null;
  /** Direct `parent_id` alias when normalized outside `@larksuite/channel`. */
  parentId?: string | null;
  /** Feishu root message id (`root_id`); present on replies inside a topic or reply chain. */
  rootId?: string | null;
  mentionedBot?: boolean;
  mentionAll?: boolean;
  senderIsBot?: boolean;
}

export interface FeishuInboundEvent {
  chat_id: string;
  chat_type: string;
  sender_id: string;
  message_id: string;
  event_id: string;
  content: string;
  create_time?: string | number;
  thread_id: string | null;
  /** Quoted/replied parent `om_` when the inbound message quotes or replies to an earlier message. */
  parent_id?: string | null;
  /** Topic-root or reply-chain root `om_` when present on the inbound event. */
  root_id?: string | null;
  _mentioned_bot: boolean;
  _mention_all: boolean;
  _sender_is_bot: boolean;
  /** True only when raw senderIsBot is boolean and chatType=group or topic mode. */
  _scan_authority: boolean;
}

/**
 * Wake rules follow the Slack Bolt `ignoreSelf` default: only this Agent's own messages are dropped,
 * and every other sender, person or bot, is judged by the same @ and chat require/free rules.
 */
export interface WakePolicyInput {
  /** The message was sent by this Agent's own bot. */
  fromSelf?: boolean;
  mentionedBot: boolean;
  mentionAll: boolean;
  isGroup: boolean;
  mentionPolicy?: "require" | "free";
  /** v3 compatibility input; new callers use mentionPolicy. */
  noMentionChat?: boolean;
}

export type WakeReason =
  | "self-message"
  | "direct-message"
  | "mentioned"
  | "no-mention-chat"
  | "group-not-mentioned";

export interface WakeDecision {
  wake: boolean;
  reason: WakeReason;
}

export interface TargetInfo {
  target: string;
  channel_type: "dm" | "channel" | "thread";
  channel_name: string;
  parent_channel_type?: "dm" | "channel";
  parent_channel_name?: string;
}

export interface EnvelopeAgentIdentity {
  botOpenId?: string | null;
  botName?: string | null;
}

export interface MessageEnvelope {
  message_id: string;
  seq: number;
  sender_id: string | null;
  sender_name: string;
  sender_description?: string;
  sender_type: "human" | "agent";
  channel_type: "dm" | "channel" | "thread";
  channel_name: string;
  content: string;
  timestamp: string;
  thread_id: string | null;
  /** Quoted/replied parent message id (`parent_id`) when the inbound message replies to or quotes another message. */
  parent_id?: string;
  /** Root message id (`root_id`) when the inbound message belongs to a reply chain or Feishu topic. */
  root_id?: string;
  parent_channel_type?: "dm" | "channel";
  parent_channel_name?: string;
  /**
   * Group messages only: true when it @-ed the Agent (or @all), false for a message, from a person or
   * another bot, that did not, which opens no reply card. The standing prompt explains the field once; the content is untouched.
   */
  mentions_you?: boolean;
}

export function decideWake(input: WakePolicyInput): WakeDecision {
  if (input.fromSelf) return { wake: false, reason: "self-message" };
  if (!input.isGroup) return { wake: true, reason: "direct-message" };
  if (input.mentionedBot || input.mentionAll) return { wake: true, reason: "mentioned" };
  if (input.mentionPolicy === "free" || input.noMentionChat) return { wake: true, reason: "no-mention-chat" };
  return { wake: false, reason: "group-not-mentioned" };
}

export function normalizeChannelMessage(message: ChannelMessage): FeishuInboundEvent {
  const messageId = String(message.messageId || "");
  return {
    chat_id: String(message.chatId || ""),
    chat_type: message.chatMode === "topic" ? "group" : String(message.chatType || "group"),
    sender_id: String(message.senderId || ""),
    message_id: messageId,
    event_id: messageId,
    content: String(message.content || ""),
    create_time: message.createTime,
    thread_id: message.threadId || null,
    parent_id: message.replyToMessageId || message.parentId || null,
    root_id: message.rootId || null,
    _mentioned_bot: Boolean(message.mentionedBot || message.mentionAll),
    _mention_all: Boolean(message.mentionAll),
    _sender_is_bot: message.senderIsBot === true,
    _scan_authority: typeof message.senderIsBot === "boolean"
      && (message.chatType === "group" || message.chatMode === "topic"),
  };
}

export function slug10(value: unknown): string {
  return String(value || "").replace(/[^a-zA-Z0-9]/g, "").slice(-10);
}

export function targetFor(event: Pick<FeishuInboundEvent, "chat_id" | "chat_type" | "thread_id">): TargetInfo {
  const slug = `c${slug10(event.chat_id)}`;
  const isDm = event.chat_type === "p2p";
  const base = isDm ? `dm:@${slug}` : `#${slug}`;
  if (event.thread_id) {
    const threadSlug = slug10(event.thread_id);
    return {
      target: `${base}:${threadSlug.slice(0, 8)}`,
      channel_type: "thread",
      channel_name: threadSlug,
      parent_channel_type: isDm ? "dm" : "channel",
      parent_channel_name: slug,
    };
  }
  return { target: base, channel_type: isDm ? "dm" : "channel", channel_name: slug };
}

export function targetAliases(
  event: Pick<FeishuInboundEvent, "chat_id" | "chat_type" | "thread_id">,
  target: TargetInfo = targetFor(event),
): string[] {
  const slug = `c${slug10(event.chat_id)}`;
  const base = event.chat_type === "p2p" ? `dm:@${slug}` : `#${slug}`;
  const aliases = [base];
  if (target.channel_type === "thread" && target.channel_name) {
    aliases.push(`${base}:${target.channel_name}`, `${base}:${target.channel_name.slice(0, 8)}`);
  }
  return [...new Set(aliases)];
}

export function xmlText(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function signatureDescription(signature: unknown): string | null {
  return signature ? `<feishu_signature>${xmlText(signature)}</feishu_signature>` : null;
}

export function createMessageEnvelope({
  agent,
  event,
  seq,
  names = {},
  signature = null,
}: {
  agent: EnvelopeAgentIdentity;
  event: FeishuInboundEvent;
  seq: number;
  names?: Record<string, string>;
  signature?: unknown;
}): MessageEnvelope {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`invalid message sequence: ${seq}`);
  const target = targetFor(event);
  const senderIsBot = Boolean(agent.botOpenId && event.sender_id === agent.botOpenId) || event._sender_is_bot;
  const senderDescription = signatureDescription(signature);
  const timestamp = event.create_time
    ? new Date(Number(event.create_time)).toISOString()
    : new Date().toISOString();
  // People and other bots alike: a group message that did not @ this Agent opens no reply card.
  const mentionsYou = event.chat_type !== "group" ? undefined : event._mentioned_bot;
  return {
    message_id: event.message_id || `m_${crypto.randomBytes(6).toString("hex")}`,
    seq,
    sender_id: event.sender_id || null,
    sender_name: names[event.sender_id] || event.sender_id || "user",
    ...(senderDescription ? { sender_description: senderDescription } : {}),
    sender_type: senderIsBot ? "agent" : "human",
    channel_type: target.channel_type,
    channel_name: target.channel_name,
    content: event.content || "",
    ...(mentionsYou === undefined ? {} : { mentions_you: mentionsYou }),
    timestamp,
    thread_id: event.thread_id || null,
    ...(event.parent_id ? { parent_id: event.parent_id } : {}),
    ...(event.root_id ? { root_id: event.root_id } : {}),
    ...(target.parent_channel_type ? { parent_channel_type: target.parent_channel_type } : {}),
    ...(target.parent_channel_name ? { parent_channel_name: target.parent_channel_name } : {}),
  };
}
