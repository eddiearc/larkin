# Changelog

## 0.5.49

An Agent can now reply to a real message in a group it is in even when that message is not in its Inbox, for example a message sent before the Agent joined Larkin or one that never mentioned it. Before, `larkin im +messages-reply --message-id om_… --reply-in-thread` failed with 「回复未发送：本 Agent 的 Inbox 记录里没有 om_…」, although `+messages-send --chat-id` to the same group was allowed.

When the Inbox does not know the message, Larkin now asks Feishu with the bot identity: `im +messages-mget` gives the message's chat and thread, and `im +chat-members-list --member-types bot` proves the bot is in that chat. The reply is then bound to that thread (or to the chat for a message outside any thread) and goes through the same idempotency key and after-write freshness notice as an Inbox reply. The reply itself is the official `+messages-reply` command, unchanged.

A reply is still refused, and the error says which case applies, when:

- the ID is not a Feishu `om_` message ID, such as a `rem_` or `redeliver_` Larkin record;
- Feishu says the ID does not exist;
- the bot's lookup returns nothing, which Feishu does for both a missing message and a chat the bot is not in;
- the message was recalled;
- Feishu answers that the bot is not in the message's chat.

Replies to Inbox messages bind from the Inbox as before and make no extra Feishu call. `im messages patch` still accepts only Inbox messages and the Agent's own sent messages.

## 0.5.48

The standing prompt now treats a text about a request as a loop the Agent must close. Three existing sentences are rewritten, and none are added:

- **Card interaction (common block).** The presser already sees 「收到，处理中」 and a processing reaction on the card, so the updated card is the whole answer: handle the interaction, then patch that card.
- **Acknowledgement (`cli`).** Larkin's processing reaction on every direct message and @mention already tells the sender the Agent is on it. A short text acknowledgement is added only for work that will clearly take minutes, before its first slow step. Before, every task with several external steps got one.
- **Delivery (`cli`).** Every text the Agent sends about a request opens a loop, closed by a later Larkin message in the same conversation carrying the conclusion or the explicit request. A card patch changes an earlier message and adds nothing new at the bottom of the conversation, so after a text the Agent closes the loop with a one-line reply even when the card already shows the result.

Before this, an Agent could reply 「收到，我先核对」 in a thread and then only patch its card, so the thread ended on the acknowledgement and the work looked stuck.

The long-running IM eval learns an in-place card update and adds two scenarios: `card-interaction-no-text-ack`, where a card press is answered only by patching the card, and `text-ack-closed-after-card-update`, where a text sent before the card patch must be followed by a text conclusion. Standing prompt `larkin-standing-v41`, card mode `larkin-standing-v48-card`.

## 0.5.47

An Agent can now upload a file as a spreadsheet attachment. Larkin's lark-cli gate refused every raw `lark-cli api` call ("generic API 会旁路 Runtime identity/freshness policy"), and official lark-cli has no typed command for the sheet attachment upload, since `drive +upload` only targets a folder or a wiki node. The gate now lets exactly one raw call through: `api POST /open-apis/drive/v1/medias/upload_all` with `--file` and an inline `--data` JSON object whose `parent_type` is `sheet_file` and whose `parent_node` is the spreadsheet token. The returned file token is then written with `sheets +cells-set` as `type=attachment`. The call is passed through unchanged and runs as the bot. Only `--as`, `--format`, `--json`, `--jq`, and `--dry-run` may accompany it. Any other method, path, parent_type, `--data @file` or stdin, `--params`, `--output`, or extra argument is refused as before, and so is every other raw API call.

## 0.5.46

A card interaction now also shows on the card. The toast 「收到，处理中」 is easy to miss, so when a `card.action.trigger` reaches an Agent, its bot also adds a processing reaction to the card message. This is the same processing reaction a message that asks the bot for something already gets, and it ends the same way. It is removed when the Agent's turn that handled the press ends (after the 1-second idle grace), when the Runtime errors or goes offline, or after 15 minutes at the latest, and no completion reaction is added.

The processing reaction is no longer always `OnIt`. Each time, Larkin picks one at random from Feishu emoji that all mean 「收到、在办」: `OnIt`, `Get`, `OneSecond`, `Typing`, `MUSCLE`, `FISTBUMP`, `SALUTE`, `GoGoGo`. Each was checked against the real reactions API. Messages and card interactions use the same set.

A Feishu redelivery of the same `event_id` adds nothing. A card that already carries the reaction, or has one being added, gets no second one when pressed again, and its reaction stays until the turn handling the presses ends. Adding the reaction is best effort: when Feishu refuses it (no permission, message too old), Larkin only logs it, and the toast and Inbox delivery are unchanged. Cards from `interaction create` already redraw to a processing state and get no reaction.

## 0.5.45

An Agent can now update a card it sent itself. A message the Agent sends through Larkin with `im +messages-send` or `+messages-reply` is recorded as one of its write anchors, the same anchor an interacted card gets in 0.5.44. A later `larkin im messages patch --message-id <that message>` therefore passes the guarded write check. Before, the check accepted only messages in the Agent's Inbox records, so patching the Agent's own card failed with 「本 Agent 的 Inbox 记录里没有 om_…」. A message the Agent neither received nor sent is still refused, and so is another Agent's message. Write anchors are capped at 4096 per Agent: the oldest are dropped first, except any a reminder still uses. Feishu only allows a message to be updated within 14 days of sending anyway.

## 0.5.44

A Feishu card interaction (`card.action.trigger`) on any card an Agent sent now reaches that Agent, whatever the component: button, select, person picker, form, checker, or date picker. Larkin answers within the callback deadline with the toast 「收到，处理中」 and no card, so the card stays as the Agent drew it. It writes one waking Inbox message with `kind=interaction` whose `event` holds the event under the field names of `lark-cli event consume card.action.trigger`: `event_id`, `timestamp`, `operator_id`, `message_id`, `chat_id`, `host`, `token`, `action_tag`, `action_value`, `action_name`, `form_value`, `input_value`, `option`, `options`, `checked`, `timezone`, and `card_content`. `card_content` is the card JSON as sent, fetched once and left empty when that fails. A Feishu redelivery of the same `event_id` is recognised. The card is recorded as the Agent's write anchor, so the Agent updates it with `larkin im messages patch --message-id <event.message_id>`. Cards from `interaction create` (a value with `interaction_ref`) keep their managed run and get/resolve flow unchanged. Standing prompt `larkin-standing-v40`, card mode `larkin-standing-v47-card`.

## 0.5.43

`larkin im messages patch` works again. Larkin added `--idempotency-key` to every guarded IM write, but official `lark-cli im messages patch` has no such flag and rejects the call (`unknown flag "--idempotency-key"`, lark-cli 1.0.100), so every card update an Agent sent through Larkin failed before reaching Feishu. Larkin now adds the key only to `+messages-send` and `+messages-reply`, which define it; `im messages patch` runs as the bot with the Agent's own flags.

## 0.5.42

The standing prompt is now built from three blocks: a common block every Agent gets, plus one block for `cli` (command reply) mode and one for `card` mode. A session receives the common block and its mode's block in one prompt under a single heading: the mode's delivery rules come before the shared reply rules, `cli` command recipes come after the command maps, and the closing line stays last. Each rule is written in exactly one block. Rules both modes share use the card prompt's wording, so `cli` mode drops its older wording for the same rules: prompt-injection examples, the silent envelope, messages for another Agent, card button and document comment events, @mentions (now the `<at user_id="..."></at>` body form for `--text` or `--markdown`), ordered steps, irreversible actions, the Feishu command identity limits, history reads, `om_` ids, freshness, idempotency, recall, and threads. The `cli` block keeps command delivery and the exact command recipes; the card block keeps what is about the card itself. The `larkin` command list groups each command family on one line in both modes. The built-in rule on whether to start a thread for a main-chat message is removed and no default replaces it: a reply to a message in a thread still stays in that thread, and where a reply to a main-chat message goes is left to the Agent and its own AGENTS.md. The dashboard's 内置指令 view shows the common block and the current mode's block, with the other mode's block collapsed. Standing prompt `larkin-standing-v39`, card mode `larkin-standing-v46-card`.

## 0.5.41

`larkin session reset` now counts as backlog only the Inbox messages that wake the Agent. A group message kept without the required @ never wakes the Agent and no longer blocks a reset. Before, every Inbox row counted, so an Agent in a chat that requires an @ could never be reset once someone posted there without one.

`larkin session reset --force` resets even when waking messages are waiting. Every Inbox message is kept, and the waking ones are handed to the fresh session: their deliveries are re-armed, and each message is consumed only when the fresh session polls it. A turn still running refuses the reset with or without `--force`. The JSON result adds `rearmed_count` and `backlog_replayed`.

A refused reset no longer leaves the Agent's status stuck at "Runtime session reset in progress".

An Agent hot-attached with `larkin config apply --agent` now keeps the session its Runtime reports while starting, the same way an Agent attached by `larkin setup` does. Before, those events arrived before the Agent joined the running list and were dropped: the session id was not saved, so every daemon restart started a new session, and `larkin status` showed the Agent as inactive while it was answering messages.

## 0.5.40

The standing prompt now states the `larkin` command rule once and the same way in both reply modes: `larkin` passes every official lark-cli command through, the command maps list the common ones, and when unsure the Agent runs `larkin <service> --help`. 0.5.39 added that rule at the end of the prompt while the docs map still said to use only its own shortcuts; the docs map now says to use its shortcuts without excluding others, and a missing document locator still stops the Agent instead of letting it guess a token. The cli rule for a main-chat source now says to keep or drop `--reply-in-thread` on the same `+messages-reply` command, and the thread recipe is called a thread reply throughout. Standing prompt `larkin-standing-v38`, card mode `larkin-standing-v45-card`.

## 0.5.39

In `cli` reply mode, a reply to a main-chat message now follows the same thread judgement as card mode's command replies. A message inside a thread is still always answered in that thread. For a message in the main chat stream, work that needs back-and-forth starts a thread on that message with `--reply-in-thread` and keeps the main chat stream quiet, and a short conclusion the whole group needs goes to the main chat stream without it; the Agent decides. Before, the standing prompt allowed a thread only when the user or the Inbox event explicitly asked for one, so an Agent whose own AGENTS.md says to reply in a thread still replied in the main chat. Both reply modes also stop telling the Agent that the listed `larkin` commands are the only ones allowed. The list is the common subset: `larkin` passes every official lark-cli command through, such as `larkin sheets +cells-get` or `larkin im +chat-members-list`, and when unsure the Agent runs `larkin <service> --help` first. Standing prompt `larkin-standing-v37`, card mode `larkin-standing-v44-card`.

## 0.5.38

Another bot's message now wakes an Agent under the same rules as a person's, following the Slack Bolt `ignoreSelf` default: only the Agent's own messages are ignored. In a chat set to not require an @, another bot's message wakes the Agent; in a chat that requires an @, it wakes only when it @-s the Agent or @all. Before, another bot's message woke the Agent only when it @-ed the Agent directly, so in a no-@ chat it went only to the Inbox, waited there unhandled and kept the Inbox backlog alert raised. Another bot's group message without an @ is now marked `mentions_you: false` and answered with a command reply, like a person's, and Inbox Audit now reviews chats woken by other bots too and counts an unanswered ask from another bot as a finding. Standing prompt `larkin-standing-v36`, card mode `larkin-standing-v43-card`. No new setting.

## 0.5.37

Codex subagent calls are now visible. The root thread's `collabAgentToolCall` items (`spawn_agent`, `wait_agent` and the other collab tools) appear as steps in the streaming card; a spawn step is labelled with the first line of its task. Because these are tool steps, the watchdog applies its tool-idle limit while the agent waits on a subagent. The subagent's own commands and output stay out of the card. Each subagent thread's `thread/tokenUsage/updated` totals are converted to deltas and recorded on the message's `agent.turn` span as `larkin.subagent.input_tokens`, `cached_input_tokens`, `output_tokens` and `reasoning_output_tokens`. The root thread's own usage is not counted there.

## 0.5.36

Added the `orca` runtime, which drives one chat of a local Orca bot instead of starting an agent CLI. It is transport only: the Runtime Host's own notices go out through `orca agent send` (with `--now` while the bot is working, which Orca injects into the running turn), the turn ends when `orca agent wait` reports the newest notice's turn done, and the liveness probe reads `orca agent list`. Inbox, redelivery, watchdog and the standing prompt are the Host's existing ones; the standing prompt is written verbatim into a marked section of the bot's `SOUL.md`. `larkin config orca bot <name> [--orca-chat <id>]` binds the bot and its Home chat, and only the `cli` reply mode is accepted.

## 0.5.35

Migrated the `antigravity` runtime adapter from `agy --input-format stream-json` to native ACP (`agy acp --dangerously-skip-permissions`), unifying it with `cursor` on a shared `AcpSession`. Antigravity now supports `busyInput: "direct"` mid-turn steering (so follow-up Feishu messages sent while an Agent is mid-task are injected immediately without interrupting running tools and switch cleanly to a continuation card), native standing-prompt injection via `_meta.antigravity.systemPrompt.append` (removing `.agents/rules/larkin-standing-prompt*.md` workspace files), fast `session/resume` without history replay, live model/effort updates via `session/set_model`, and `getContextUsage()` via ACP `usage_update`.

## 0.5.34

Upgraded `RuntimeHost` from passive silence-based turn kills to a capability-driven lease supervisor with optional active liveness probing (`RuntimeSession.probeLiveness()`) and cooperative cancel before forced replacement. Startup initialization stalls (`LARKIN_SESSION_INIT_TIMEOUT_MS`, 60s) remain guarded across all runtimes. Runtimes with official read-only control-plane RPCs—`pi` (`get_state`) and `codex` (`thread/read`)—actively renew leases while streaming, compacting, or running subagents, and recover on confirmed stalls (idle/error state or unresponsive RPC) by attempting `cancel()` first (`LARKIN_WATCHDOG_CANCEL_GRACE_MS`, 3s) before replacing the session. One-way streaming runtimes without a query RPC (`antigravity`, `claude`, `cursor`) are no longer blindly killed at 180s during healthy silent work such as asynchronous subagents or long model thinking, while still supporting an explicit opt-in ceiling via `LARKIN_TURN_MAX_SILENCE_MS`.

## 0.5.33

Inbound Feishu Inbox envelopes now preserve quoted/replied `parent_id` (from `@larksuite/channel`'s `replyToMessageId`) and `root_id` when present, and `inbox poll` attaches a conditional `next_action` pointer only when a polled message quotes an out-of-batch `parent_id` (zero overhead on ordinary messages). `larkApi` now passes query parameters through `--params` and strips inline query strings from `<path>`, fixing `fetchSenderSignature` compatibility with `lark-cli` 1.0.100+. `RuntimeHost` now supervises all runtimes (`codex`, `claude`, `cursor`, `antigravity`, `pi`) with a two-state inactivity watchdog (60s init wait, 180s model-response silence, 900s active-tool silence, configurable via `LARKIN_SESSION_INIT_TIMEOUT_MS`, `LARKIN_TURN_IDLE_TIMEOUT_MS`, `LARKIN_TURN_TOOL_IDLE_TIMEOUT_MS`) and `SIGTERM`→`SIGKILL` escalation on child-process close, automatically clearing stuck turns and replacing hung runtime processes. `RuntimeHost` also forwards `LARKIN_CURSOR_COMMAND` and `LARKIN_ANTIGRAVITY_COMMAND` into readiness probes.

## 0.5.32

A streaming card no longer posts as soon as the Agent runs a tool after polling a message. It opens on the first non-blank answer text, or once tool work after the poll has run for 15 seconds without answer text, and shows the steps run before it opened. An Agent that checks something and then decides to stay silent leaves no empty card in the chat; blank text does not count as an answer. A card that has not been posted yet answers the newest same-chat message it covers, and a failure card shows the steps run so far.

## 0.5.31

Antigravity CLI (`agy`) is now supported as a fifth Agent runtime (`antigravity`). Larkin runs `agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands`, resuming saved sessions with `--conversation`, streaming `agent_response` text deltas and `tool` step updates into the reply card, and gating mid-turn input until the current turn emits `result`. The standing prompt is written to `.agents/rules/larkin-standing-prompt.md` (`trigger: always_on`, splitting cleanly across rule parts when larger than Antigravity's 24 KB per-file cap) so the workspace `AGENTS.md` and `GEMINI.md` remain untouched. `agy models` populates both CLI and Dashboard (`GET /api/models/antigravity`) model directories with grouped reasoning-effort choices (`low`, `medium`, `high`, `xhigh`, `max`) so Dashboard and `larkin effort` can pick reasoning intensity for adjustable models while leaving fixed-budget models such as Orchestrator untouched. Setup, `larkin config runtime`, readiness checks, and the Dashboard capability list (skills, subagents, plugins, MCP) support it; set `LARKIN_ANTIGRAVITY_COMMAND` to use another executable.

## 0.5.30

A streaming card no longer answers a same-chat message that was sent after the card was already posted, which put the answer above the new message. That message now gets a new card replying to it, and the earlier card keeps its steps and ends with `Continued in the next reply ↓`. A message sent before the card was posted still merges into it, as in 0.5.26.

## 0.5.29

The dashboard can list Cursor models: `GET /api/models/cursor` was missing, so choosing the `cursor` Runtime showed "HTTP 404" and left only the current model in the Model list. A model from that list can be saved like any other Runtime's.

## 0.5.28

Host-written streaming card text is English again, as chosen in 0.5.22: `Thinking…`, `Replying…`, `Running <input>`, `Replay · N tool calls · Ns`, `· failed`, `… N earlier steps omitted`, the continuation notice `Continued in the next reply ↓`, and the failure notice `Something went wrong while handling this message. Please try again later.` The merge and continuation behavior from 0.5.26 is unchanged.

## 0.5.27

Cursor CLI is a fourth Agent runtime (`cursor`). Larkin drives `cursor-agent acp` (Agent Client Protocol over stdio): a session is created or resumed with `session/load`, answer text, reasoning and tool calls stream into the reply card, tool permission requests are answered with the broadest allow option, and input that arrives mid-turn interrupts the running prompt and continues as the same turn. The standing prompt is written to the Larkin-managed rule `.cursor/rules/larkin-standing-prompt.mdc` in the Agent workspace, so the workspace `AGENTS.md` stays the user's. `--model` is passed only when the Agent pins a model, because Cursor saves it as the CLI default. Setup, `larkin config runtime`, readiness checks (`cursor-agent models`), the dashboard Runtime option, model directory and capability list (skills, subagents, MCP) support it; set `LARKIN_CURSOR_COMMAND` to use another executable.

## 0.5.26

Streaming reply cards no longer post the Host filler "Done. Nothing to reply.": a card that ends without answer text shows only its replay panel. When the model polls a second message from the same chat or topic in one turn, a card that has no answer text yet keeps streaming and answers both instead of leaving an empty card behind; a card that already has answer text ends with a grey "接下一条回复继续 ↓" line and the next message gets its own card. Polling a different chat or topic still closes the card unchanged. All Host-written card text (status line, step titles, replay title, failure and continuation notices) is now Chinese.

## 0.5.25

Polling an Inbox scope that has nothing new, after the same Runtime turn already polled messages there, now lists those message ids in `polled_this_turn` with a `next_action` naming the `larkin im +messages-mget` command that reads them again. A Runtime that compacts its context right after a poll (Codex) can therefore recover the message it owes a reply to, instead of polling an empty target until the process restarts while the reply card shows only poll steps. Poll stays at-most-once: no body is returned twice. The list covers user messages only and ends at the turn boundary together with the in-turn reply source.

## 0.5.24

Codex child-thread notifications no longer replace the root session, leak child output into its replies, or end the active root turn. Late completions, steer failures, and configuration errors from an older turn preserve the newer turn.

## 0.5.23

The standing prompt (`larkin-standing-v35`, card mode `larkin-standing-v42-card`) now requires a reply's `message_id` to be copied verbatim from the message being answered. A reply or other guarded write whose `--message-id` is not in this Agent's Inbox records now fails with a plain statement of that fact. Reminder envelopes drop the chat-send fallback for an unresolvable anchor and the legacy-anchor notes, and say once that people named in a reminder title are its content, not its recipients.

Reply mode can now be set per Agent: `agents.<id>.replyMode` (`card` or `cli`) overrides the global `replyMode`, and an Agent without it keeps following the global value, so existing configs behave the same. A global change no longer re-applies Agents that have their own mode. The dashboard sets the group message policy and the reply mode on each Agent's reply tab, and the global settings button and sheet are removed. Saving either value on that tab stores it on the Agent.

The Host no longer replies "我还在处理中，完成后会汇总更新。" as the bot when a turn runs past two minutes without an outbound message. Long turns keep only the OnIt reaction; any progress update comes from the Agent. The `last_outbound_at` / `last_outbound_by_target` fields that only suppressed that reply are no longer written; leftover values in existing state are ignored.

Changing a Codex Agent's model, reasoning effort, or Fast mode no longer restarts the Runtime or reconnects Feishu. The new settings apply from the next turn of the same thread, including while a turn is running. Clearing a setting back to the Codex default, or any other config change, still replaces the session. When a replacement does start a new Codex process, it now waits for the old process to release the thread before resuming instead of failing with an active-writer error, and startup errors emitted before the Host subscribes are delivered instead of dropped, so the Agent no longer silently stops accepting messages.

## 0.5.22

The processing-eye OnIt reaction now marks only messages explicitly addressed to the bot: private chats (DM / p2p) and group messages that @ the bot. Replies inside a topic the bot started no longer get the reaction without an @, so OnIt appears exactly where a streaming card can open. Larkin no longer records bot topic roots; a leftover `bot_topic_roots` key in existing state is ignored.

Streaming-card tool steps show each tool call's raw input instead of a tool label such as 执行命令, in private chats and groups alike: commands and search queries as written, structured arguments as JSON, file changes as paths; a call without input still shows its tool name. Inputs are not redacted. Each input is flattened to one line, and one longer than 200 characters keeps its head and tail with `…` in the middle. Steps no longer carry a status word; only a failed call is marked `· failed`. The card is now English throughout: Thinking…, Replying…, Running …, Replay · N tool calls · Ns, and the failure and nothing-to-reply notices, which also reach the plain-text fallback.

## 0.5.19

The Feishu processing-eye OnIt reaction is no longer a config switch. After a successful deliver, Larkin reacts OnIt only for private chats (DM / p2p), when the inbound event already marked the bot as mentioned, or when the user is talking inside a topic the bot started (a Feishu topic whose root is a bot-owned message). Ordinary group messages without @ and outside a bot-started topic never get the reaction, including free-mention chats that still wake the Agent.

The 0.5.18 `processingEye.enabled` key, `larkin config processing-eye`, and Dashboard 处理中表情 toggle are removed. Leftover keys in existing configs are ignored on load and dropped on the next config write. There is no on/off flag and no migration prompt.

## 0.5.18

The Feishu processing-eye OnIt reaction is now off by default. New installs and existing configs that omit `processingEye` no longer auto-react on inbound messages after upgrade; there is no migration prompt. Opt back in with `larkin config processing-eye global on`, a per-Agent `on`/`off`/`inherit` override, or the Dashboard 处理中表情 toggle. Explicit `enabled: false` and a missing key both skip the reactions API.

## 0.5.8

Lark setup now reconciles requested tenant permissions with actual grants and links missing scopes to the same application in the developer console. Required permissions still block setup until granted; optional permissions and event/callback verification are reported separately. Existing-application authorization preserves and checks its App ID before recording any capability state.

## 0.5.5

Pi uses a small Larkin-owned tmux Bash extension when tmux is available on macOS/Linux. Commands preserve their working directory, including non-Git paths with spaces; a foreground wait can return while the same command continues. The returned task ID supports inspection and cancellation, and background completion resumes the Agent. Native Windows and environments without tmux retain Pi's native Bash.

Removed the injected subagent plugin, its ledger/watchdog and supervised-command infrastructure, the 60-second Bash hard-kill rule, and mandatory delegation guidance. Pi-owned turns now occupy Runtime busy state without a second host prompt. Historical subagent files are left untouched. Background commands survive Pi shutdown in tmux; notification recovery across Pi restarts is not provided. No third-party tmux plugin is installed or redistributed.

## 0.5.4

Inbox Audit is now optional and off by default. The Dashboard and CLI support global and per-Agent switches and inspection gaps. Saving a gap updates scheduling without replacing Runtime sessions; editing a gap alone does not enable auditing. Only originally wake-eligible human group/topic work is audited.

Audit reads no longer mark work complete. Agents explicitly confirm a receipt after checking; receipts are scoped to an observation generation, and durable canonical sequence ordering protects newer work from stale completion or deferred registration. Contended registrations are retried durably. Unproven legacy audit-index rows are ignored while ordinary Inbox and conversation history remain intact.

## 0.5.3

External Pi initialization now runs with bounded concurrency and recovers from isolated startup-probe timeouts through the existing retry policy. Shutdown waits for pending initialization and closes late sessions. Generic Runtime and delivery failures show unavailable instead of incompatible, while explicit prerequisite failures and useful provider diagnostics are preserved. Recovery workflow tests wait for delivery consumption and Inbox watermarks to converge and isolate temporary state.

## 0.5.2

External pi now runs with the user's own Pi home; compaction settings move to the Agent workspace's `.pi/settings.json`; 0.5.0/0.5.1 started external pi with an empty agent dir and saw no logins. Stock pi 0.84.x does not emit `get_state.compactionCapabilities` (that handshake only existed for the bundled build); Larkin accepts the absence and keeps native compaction via the workspace settings file, while a present handshake must still match exactly.

## 0.5.1

External pi is accepted at 0.84.2 or newer instead of exactly 0.84.2; 0.5.0 refused newer pi and left every migrated Agent not ready.

## 0.5.0

BREAKING — builtin Pi is removed. Larkin supports only externally installed `pi`, `codex`, and `claude`. If the selected runtime is not installed, setup, runtime switch, and readiness fail with an explicit missing-install message.

Existing builtin-pi Agents migrate to external `pi` on first config load and keep their stored model. Larkin-owned Pi credential directories (`providers/pi/<agentId>/`) are deleted during that migration. Users must install and log in to `pi`, `codex`, or `claude` themselves.

The `pi-auth` and `pi-distribution` commands are removed. Invoking them returns the standard unknown-command error. Dashboard Provider Credentials and `/api/pi-auth/*` are gone.

`larkin setup --model <id>` again stores a catalog-validated model for the chosen runtime.
