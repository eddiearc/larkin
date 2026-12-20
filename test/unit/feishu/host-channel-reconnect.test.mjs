import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import {
  computeChannelReconnectDelayMs,
  createHostShell,
  isPermanentFeishuCredentialError,
} from "../../../dist/feishu/host-shell.mjs";
import { isChannelReconnecting } from "../../../dist/app/agent-readiness.mjs";

const agentConfig = (root, id, secret = `${id}-secret`) => ({
  agentId: id,
  name: id,
  runtime: "codex",
  model: "gpt-5.6",
  feishuAppId: id,
  feishuAppSecret: secret,
  feishuProfile: id,
  feishuDomain: "https://open.feishu.cn",
  larkConfigDir: path.join(root, "lark-cli-config"),
  workspaceDir: path.join(root, "agents", id),
  stateDir: path.join(root, "state", "agents", id),
});

const stubRuntimeHost = () => {
  const subscribers = [];
  let shutdowns = 0;
  return {
    get shutdowns() { return shutdowns; },
    subscribe(listener) { subscribers.push(listener); return () => {}; },
    async start(configs) {
      for (const config of configs) {
        for (const listener of subscribers) {
          listener({ type: "agent-status", agentId: config.agentId, status: "active" });
        }
      }
    },
    async deliver() { return { status: "accepted", deliveryId: "delivery" }; },
    async stop() {},
    async shutdown() { shutdowns += 1; },
  };
};

async function waitUntil(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

test("isPermanentFeishuCredentialError strictly separates permanent Feishu credential errors from transient errors", () => {
  // Real @larksuite/channel & @larksuiteoapi/node-sdk permanent credential errors:
  assert.equal(isPermanentFeishuCredentialError({ code: 10002, msg: "invalid app_id" }), true);
  assert.equal(isPermanentFeishuCredentialError({ code: 10003, msg: "invalid param" }), true);
  assert.equal(isPermanentFeishuCredentialError({ code: "10002", msg: "invalid app_id" }), true);
  assert.equal(isPermanentFeishuCredentialError({ code: "10003", msg: "invalid param" }), true);
  assert.equal(isPermanentFeishuCredentialError({ response: { data: { code: 10002, msg: "invalid app_id" } } }), true);
  assert.equal(isPermanentFeishuCredentialError({ response: { data: { code: 10003, msg: "invalid param" } } }), true);
  assert.equal(isPermanentFeishuCredentialError({ response: { data: { code: 10014, msg: "app secret invalid" } } }), true);
  assert.equal(isPermanentFeishuCredentialError({ response: { data: { code: 20005, msg: "invalid app_id or app_secret" } } }), true);
  assert.equal(isPermanentFeishuCredentialError({ msg: "app_secret invalid" }), true);
  assert.equal(isPermanentFeishuCredentialError(new Error('{"code": 10002, "msg": "invalid"}')), true);
  assert.equal(isPermanentFeishuCredentialError(new Error("err_code=10003")), true);
  assert.equal(isPermanentFeishuCredentialError(new Error("failed to get tenant_access_token, code: 10014, msg: app secret invalid")), true);
  assert.equal(isPermanentFeishuCredentialError(new Error("failed to get tenant_access_token, code: 20005, msg: invalid app_secret")), true);
  assert.equal(isPermanentFeishuCredentialError(new Error("failed to get tenant_access_token, code: 10003, msg: invalid param")), true);
  assert.equal(
    isPermanentFeishuCredentialError(
      Object.assign(
        new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
        { cause: { response: { data: { code: 10002, msg: "invalid app_id" } } } },
      ),
    ),
    true,
  );
  assert.equal(
    isPermanentFeishuCredentialError(
      Object.assign(
        new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
        { cause: { code: 10003, msg: "invalid param" } },
      ),
    ),
    true,
  );
  assert.equal(
    isPermanentFeishuCredentialError(
      Object.assign(
        new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
        { cause: { response: { data: { code: 10014, msg: "app secret invalid" } } } },
      ),
    ),
    true,
  );
  assert.equal(
    isPermanentFeishuCredentialError(
      Object.assign(
        new Error("WebSocket connect failed: pullConnectConfig failed: code=514, msg=auth failed"),
        { cause: new Error("pullConnectConfig failed: code=514, msg=auth failed") },
      ),
    ),
    true,
  );
  assert.equal(isPermanentFeishuCredentialError(new Error("app_id is invalid")), true);
  assert.equal(isPermanentFeishuCredentialError(new Error("invalid app_secret")), true);

  // Transient / recoverable errors that must NEVER kill the daemon:
  assert.equal(isPermanentFeishuCredentialError(new Error("bot identity unavailable")), false);
  assert.equal(
    isPermanentFeishuCredentialError(
      Object.assign(
        new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
        { cause: Object.assign(new Error("getaddrinfo ENOTFOUND open.feishu.cn"), { code: "ENOTFOUND" }) },
      ),
    ),
    false,
  );
  assert.equal(
    isPermanentFeishuCredentialError(
      Object.assign(
        new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
        { cause: { response: { status: 502, data: { msg: "Bad Gateway" } } } },
      ),
    ),
    false,
  );
  assert.equal(isPermanentFeishuCredentialError(new Error("WebSocket handshake did not complete within 15000ms")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("WebSocket connect failed: pullConnectConfig failed: code=1, msg=system busy")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("WebSocket connect failed: pullConnectConfig failed: code=1000040350, msg=exceed_conn_limit")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("connect ECONNREFUSED 127.0.0.1:10002")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("connect ECONNREFUSED 127.0.0.1:10003")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("connect ECONNREFUSED 127.0.0.1:10014")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("connect ECONNREFUSED 127.0.0.1:20005")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("Request failed with status code 401 unauthorized")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("Request failed with status code 403 forbidden")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("Invalid JSON response from proxy")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("keepalive unrecoverable")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("channel disconnect timeout")), false);
  assert.equal(isPermanentFeishuCredentialError(new Error("canary-secret")), false);
});

test("computeChannelReconnectDelayMs caps exponential backoff at 60s with bounded jitter", () => {
  const exact = [1, 2, 3, 4, 5, 6, 7, 10].map((attempt) =>
    computeChannelReconnectDelayMs(attempt, { jitterRatio: 0 }),
  );
  assert.deepEqual(exact, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);

  const low = computeChannelReconnectDelayMs(6, { random: () => 0 });
  const high = computeChannelReconnectDelayMs(6, { random: () => 1 });
  assert.equal(low, 48_000);
  assert.equal(high, 60_000);
  assert.ok(low < high, "capped delay still carries jitter to prevent reconnect stampedes");
});

test("keepalive.onUnrecoverable recovers in-process with reentrancy guard and updates reconnectingAt/connectedAt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-keepalive-selfheal-"));
  fs.chmodSync(root, 0o700);
  const agent = agentConfig(root, "cli_keepaliveHealA1");
  const runtimeHost = stubRuntimeHost();
  const created = [];
  const exits = [];
  let releaseSecondConnect;

  const channelPackage = {
    createLarkChannel(options) {
      const index = created.length;
      const channel = {
        index,
        options,
        disconnected: 0,
        botIdentity: { openId: "ou_keepalive", name: "Keepalive Bot" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {
          if (index === 1) {
            await new Promise((resolve) => { releaseSecondConnect = resolve; });
          }
        },
        async disconnect() { channel.disconnected += 1; },
      };
      created.push(channel);
      return channel;
    },
  };

  const statusFile = path.join(agent.stateDir, "status.json");
  const readStatus = () => (fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : {});
  const host = createHostShell({
    env: {
      LARKIN_HOME: root,
      LARKIN_CONFIG_DIR: root,
      LARKIN_SERVER_ID: "server-keepalive-heal",
      LARKIN_AGENTS_CONFIG: JSON.stringify([agent]),
      LARKIN_INBOUND_DROUGHT_SEC: "0",
    },
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    channelReconnectBaseDelayMs: 25,
    channelReconnectMaxDelayMs: 100,
    channelReconnectJitterRatio: 0,
    onOrderedShutdownComplete: (code) => exits.push(code),
  });

  try {
    await host.start();
    assert.ok(await waitUntil(() => created.length === 1 && readStatus().connectedVia === "channel"));
    const firstConnectedAt = readStatus().connectedAt;
    assert.equal(isChannelReconnecting(readStatus()), false);

    // Fire duplicate concurrent onUnrecoverable callbacks — reentrancy guard must collapse them into one reconnect.
    created[0].options.keepalive.onUnrecoverable(new Error("WebSocket handshake did not complete within 15000ms"));
    created[0].options.keepalive.onUnrecoverable(new Error("duplicate keepalive tick"));

    assert.ok(await waitUntil(() => isChannelReconnecting(readStatus()) === true), "reconnectingAt must reflect active recovery");
    assert.ok(await waitUntil(() => created.length === 2), "keepalive failure must create a replacement channel");
    assert.equal(created[0].disconnected, 1, "old channel must be disconnected once");
    assert.equal(exits.length, 0, "daemon must NOT exit on recoverable keepalive failure");
    assert.equal(runtimeHost.shutdowns, 0);

    // Let replacement connect finish.
    releaseSecondConnect();
    assert.ok(await waitUntil(() => readStatus().reconnectingAt === null && readStatus().connectedAt >= firstConnectedAt));
    assert.equal(created.length, 2, "duplicate onUnrecoverable must never spawn parallel reconnect loops");
    assert.equal(isChannelReconnecting(readStatus()), false);
    assert.match(JSON.stringify(readStatus().recentErrors || []), /keepalive 无法恢复事件连接/);
  } finally {
    releaseSecondConnect?.();
    await host.shutdown("test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("more than 5 consecutive connect/bot-identity failures sustain capped backoff and reset on recovery and clock jump", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-long-outage-"));
  fs.chmodSync(root, 0o700);
  const agent = agentConfig(root, "cli_longOutageA1");
  const runtimeHost = stubRuntimeHost();
  const exits = [];
  const logs = [];
  let virtualNow = 1_780_000_000_000;
  let attemptCount = 0;
  const created = [];

  const channelPackage = {
    createLarkChannel(options) {
      attemptCount += 1;
      const n = attemptCount;
      const channel = {
        n,
        options,
        disconnected: 0,
        // Attempt 4 simulates connected channel with missing botIdentity (recoverable!).
        botIdentity: n === 4 ? null : { openId: "ou_outage", name: "Outage Bot" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {
          if (n === 1 || n === 2) {
            throw Object.assign(
              new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
              { cause: Object.assign(new Error("getaddrinfo ENOTFOUND open.feishu.cn"), { code: "ENOTFOUND" }) },
            );
          }
          if (n === 3 || n === 5 || n === 6) {
            throw new Error("Request failed with status code 502");
          }
          if (n === 4) return; // triggers bot identity unavailable in host-channel-business
          if (n === 7) {
            // Simulate macOS sleeping 5 minutes while waiting/failing before attempt 8:
            // jump virtual clock forward once the backoff timer for attempt 7 is armed.
            setTimeout(() => { virtualNow += 300_000; }, 5);
            throw new Error("ETIMEDOUT");
          }
          if (n === 8) {
            // After clock jump reset, this failure should be logged as 第 1 次 (fast base delay), not 第 8 次!
            throw new Error("proxy warming up");
          }
          // Attempt 9 succeeds!
        },
        disconnect() {
          channel.disconnected += 1;
          // Attempt 2: hanging disconnect; Attempt 3: rejecting disconnect — neither may kill daemon!
          if (n === 2) return new Promise(() => {});
          if (n === 3) return Promise.reject(new Error("disconnect failed"));
          return Promise.resolve();
        },
      };
      created.push(channel);
      return channel;
    },
  };

  const statusFile = path.join(agent.stateDir, "status.json");
  const readStatus = () => (fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : {});
  const host = createHostShell({
    env: {
      LARKIN_HOME: root,
      LARKIN_CONFIG_DIR: root,
      LARKIN_SERVER_ID: "server-long-outage",
      LARKIN_AGENTS_CONFIG: JSON.stringify([agent]),
      LARKIN_INBOUND_DROUGHT_SEC: "0",
    },
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    channelDisconnectTimeoutMs: 20,
    channelReconnectBaseDelayMs: 10,
    channelReconnectMaxDelayMs: 40,
    channelReconnectJitterRatio: 0,
    channelClockJumpThresholdMs: 30_000,
    nowMs: () => virtualNow,
    logImpl: (...parts) => logs.push(parts.join(" ")),
    onOrderedShutdownComplete: (code) => exits.push(code),
  });

  try {
    await host.start();
    assert.ok(
      await waitUntil(() => attemptCount >= 9 && readStatus().reconnectingAt === null && readStatus().connectedVia === "channel", 4_000),
      `did not recover across 8 failures; attemptCount=${attemptCount}\n${logs.join("\n")}`,
    );
    assert.equal(exits.length, 0, "daemon must survive >5 consecutive failures and missing bot identity");
    assert.equal(runtimeHost.shutdowns, 0);

    const logText = logs.join("\n");
    assert.match(logText, /bot identity 暂不可用/);
    assert.match(logText, /重连清理旧 channel disconnect 超时（继续重连）/);
    assert.match(logText, /重连清理旧 channel disconnect 失败（继续重连）/);
    assert.match(logText, /第 6 次/, "must continue retrying past the legacy 5-attempt cap");
    assert.match(logText, /检测到时钟跳跃.*重置重连退避/, "clock jump must reset backoff");

    // Verify backoff reset on recovery: trigger one new keepalive failure and check it logs 第 1 次 with base delay (10ms).
    const beforeLogs = logs.length;
    created.at(-1).options.keepalive.onUnrecoverable(new Error("post-recovery blip"));
    assert.ok(await waitUntil(() => attemptCount >= 10 && readStatus().reconnectingAt === null, 2_000));
    const afterText = logs.slice(beforeLogs).join("\n");
    assert.match(afterText, /10ms 后重连 .*第 1 次/, `post-recovery reconnect must reset to attempt 1:\n${afterText}`);
  } finally {
    await host.shutdown("test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("permanent Feishu credential error fails fast with ordered shutdown and zero retries", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-perm-auth-"));
  fs.chmodSync(root, 0o700);
  const agent = agentConfig(root, "cli_permAuthA1", "super-secret-value");
  const runtimeHost = stubRuntimeHost();
  const exits = [];
  const logs = [];
  let createCount = 0;

  const channelPackage = {
    createLarkChannel() {
      createCount += 1;
      return {
        botIdentity: null,
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {
          throw Object.assign(
            new Error("could not resolve bot identity via /open-apis/bot/v3/info — required for channel to function"),
            { cause: { response: { data: { code: 10014, msg: "app secret invalid: super-secret-value" } } } },
          );
        },
        async disconnect() {},
      };
    },
  };

  const statusFile = path.join(agent.stateDir, "status.json");
  const host = createHostShell({
    env: {
      LARKIN_HOME: root,
      LARKIN_CONFIG_DIR: root,
      LARKIN_SERVER_ID: "server-perm-auth",
      LARKIN_AGENTS_CONFIG: JSON.stringify([agent]),
      LARKIN_INBOUND_DROUGHT_SEC: "0",
    },
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    channelReconnectBaseDelayMs: 10,
    logImpl: (...parts) => logs.push(parts.join(" ")),
    onOrderedShutdownComplete: (code) => exits.push(code),
  });

  const savedExitCode = process.exitCode;
  try {
    await host.start();
    assert.ok(await waitUntil(() => exits.length === 1, 2_000), logs.join("\n"));
    assert.deepEqual(exits, [1]);
    assert.equal(createCount, 1, "permanent credential error must not retry");
    assert.equal(runtimeHost.shutdowns, 1);
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    assert.match(JSON.stringify(status.recentErrors || []), /认证失败/);
    assert.doesNotMatch(logs.join("\n") + JSON.stringify(status), /super-secret-value/);
  } finally {
    process.exitCode = savedExitCode ?? 0;
    await host.shutdown("cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hot-attached Agent self-heals on keepalive.onUnrecoverable without disturbing unrelated Agents", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-hot-selfheal-"));
  fs.chmodSync(root, 0o700);
  const existing = agentConfig(root, "cli_hotKeepExistingA1");
  const added = agentConfig(root, "cli_hotKeepAddedB2");
  const runtimeHost = stubRuntimeHost();
  const exits = [];
  const byApp = new Map();
  let addedConnects = 0;

  const channelPackage = {
    createLarkChannel(options) {
      const list = byApp.get(options.appId) || [];
      byApp.set(options.appId, list);
      const channel = {
        options,
        disconnected: 0,
        botIdentity: { openId: `ou_${options.appId}`, name: options.appId },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {
          if (options.appId === added.agentId) {
            addedConnects += 1;
            // Fail once during first reconnect attempt to prove backoff loop runs for hot-attached agent too!
            if (addedConnects === 2) throw new Error("transient network blip after wake");
          }
        },
        async disconnect() { channel.disconnected += 1; },
      };
      list.push(channel);
      return channel;
    },
  };

  const addedStatusFile = path.join(added.stateDir, "status.json");
  const readAddedStatus = () => (fs.existsSync(addedStatusFile) ? JSON.parse(fs.readFileSync(addedStatusFile, "utf8")) : {});
  const host = createHostShell({
    env: {
      LARKIN_HOME: root,
      LARKIN_CONFIG_DIR: root,
      LARKIN_SERVER_ID: "server-hot-selfheal",
      LARKIN_AGENTS_CONFIG: JSON.stringify([existing]),
      LARKIN_INBOUND_DROUGHT_SEC: "0",
    },
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    channelReconnectBaseDelayMs: 15,
    channelReconnectMaxDelayMs: 60,
    channelReconnectJitterRatio: 0,
    onOrderedShutdownComplete: (code) => exits.push(code),
  });

  try {
    await host.start();
    assert.ok(await waitUntil(() => (byApp.get(existing.agentId)?.length || 0) === 1));
    assert.equal(await host.upsertAgent(added), "added");
    const addedChannels = byApp.get(added.agentId);
    assert.equal(addedChannels.length, 1);
    assert.equal(typeof addedChannels[0].options.keepalive?.onUnrecoverable, "function", "hot-attached channel must wire keepalive.onUnrecoverable");

    // Trigger keepalive unrecoverable on hot-attached Agent B.
    addedChannels[0].options.keepalive.onUnrecoverable(new Error("forceReconnect timeout"));

    // Expect: channel[0] disconnected -> channel[1] fails connect -> channel[2] succeeds!
    assert.ok(
      await waitUntil(() => addedChannels.length === 3 && readAddedStatus().reconnectingAt === null && readAddedStatus().connectedVia === "channel", 2_000),
      `hot-attached Agent did not recover; channels=${addedChannels.length}`,
    );
    assert.equal(addedChannels[0].disconnected, 1);
    assert.equal(addedChannels[1].disconnected, 1);
    assert.equal(addedChannels[2].disconnected, 0);
    assert.equal(byApp.get(existing.agentId).length, 1, "unrelated existing Agent must remain untouched");
    assert.equal(byApp.get(existing.agentId)[0].disconnected, 0);
    assert.equal(exits.length, 0);

    // Subsequent keepalive failure on the recreated channel also self-heals.
    addedChannels[2].options.keepalive.onUnrecoverable(new Error("second wake blip"));
    assert.ok(await waitUntil(() => addedChannels.length === 4 && readAddedStatus().reconnectingAt === null, 2_000));
    assert.equal(exits.length, 0);
  } finally {
    await host.shutdown("test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hotUpsert rolls back cleanly when candidate channel fires onUnrecoverable during connect", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-hot-pre-rollback-"));
  fs.chmodSync(root, 0o700);
  const existing = agentConfig(root, "cli_hotPreRollbackA1", "secret-v1");
  const updated = agentConfig(root, "cli_hotPreRollbackA1", "secret-v2");
  const runtimeHost = stubRuntimeHost();
  let rollbacks = 0;
  let commits = 0;
  runtimeHost.stage = async () => ({
    readiness: { runtime: "codex", state: "ready" },
    async commit() { commits += 1; },
    async rollback() { rollbacks += 1; },
  });
  const created = [];
  const exits = [];

  const channelPackage = {
    createLarkChannel(options) {
      const index = created.length;
      const channel = {
        index,
        options,
        disconnected: 0,
        botIdentity: { openId: "ou_hot_rollback", name: "Rollback Bot" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {
          if (index === 1) {
            // Fire onUnrecoverable while candidate connect() is still pending (never resolves on its own).
            queueMicrotask(() => options.keepalive.onUnrecoverable(new Error("keepalive unrecoverable during candidate connect")));
            await new Promise(() => {});
          }
        },
        async disconnect() { channel.disconnected += 1; },
      };
      created.push(channel);
      return channel;
    },
  };

  const host = createHostShell({
    env: {
      LARKIN_HOME: root,
      LARKIN_CONFIG_DIR: root,
      LARKIN_SERVER_ID: "server-hot-pre-rollback",
      LARKIN_AGENTS_CONFIG: JSON.stringify([existing]),
      LARKIN_INBOUND_DROUGHT_SEC: "0",
    },
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    channelReconnectBaseDelayMs: 15,
    onOrderedShutdownComplete: (code) => exits.push(code),
  });

  try {
    await host.start();
    assert.ok(await waitUntil(() => created.length === 1));

    await assert.rejects(
      () => host.upsertAgent(updated),
      /keepalive unrecoverable during candidate connect/,
    );
    assert.equal(created.length, 2, "must not spawn stray reconnect loop for rolled-back candidate");
    assert.equal(created[1].disconnected, 1, "failed candidate channel must be disconnected on rollback");
    assert.equal(created[0].disconnected, 0, "existing channel must remain untouched on pre-commit rollback");
    assert.equal(rollbacks, 1, "staged runtime must roll back");
    assert.equal(commits, 0, "staged runtime must not commit");
    assert.equal(exits.length, 0);

    // Late duplicate onUnrecoverable on discarded candidate must be ignored.
    created[1].options.keepalive.onUnrecoverable(new Error("late duplicate"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(created.length, 2);
  } finally {
    await host.shutdown("test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hotUpsert immediately triggers reconnect when candidate channel fires onUnrecoverable before activation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-hot-pre-activate-"));
  fs.chmodSync(root, 0o700);
  const existing = agentConfig(root, "cli_hotPreActivateA1", "secret-v1");
  const updated = agentConfig(root, "cli_hotPreActivateA1", "secret-v2");
  const runtimeHost = stubRuntimeHost();
  const created = [];
  const exits = [];

  const channelPackage = {
    createLarkChannel(options) {
      const index = created.length;
      const channel = {
        index,
        options,
        disconnected: 0,
        botIdentity: { openId: "ou_hot_pre_activate", name: "PreActivate Bot" },
        rawClient: null,
        dispatcher: { register() {} },
        on() {},
        async connect() {},
        async disconnect() {
          channel.disconnected += 1;
          if (index === 0) {
            // While hotUpsert is awaiting oldChannel.disconnect() — after connectCandidate returned
            // but BEFORE ctrl.channel = nextChannel and activate() — candidate channel[1] hits onUnrecoverable.
            await new Promise((resolve) => setTimeout(resolve, 10));
            created[1].options.keepalive.onUnrecoverable(new Error("keepalive lost before activation"));
          }
        },
      };
      created.push(channel);
      return channel;
    },
  };

  const statusFile = path.join(existing.stateDir, "status.json");
  const readStatus = () => (fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : {});
  const host = createHostShell({
    env: {
      LARKIN_HOME: root,
      LARKIN_CONFIG_DIR: root,
      LARKIN_SERVER_ID: "server-hot-pre-activate",
      LARKIN_AGENTS_CONFIG: JSON.stringify([existing]),
      LARKIN_INBOUND_DROUGHT_SEC: "0",
    },
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    channelReconnectBaseDelayMs: 15,
    channelReconnectMaxDelayMs: 60,
    channelReconnectJitterRatio: 0,
    onOrderedShutdownComplete: (code) => exits.push(code),
  });

  try {
    await host.start();
    assert.ok(await waitUntil(() => created.length === 1 && readStatus().connectedVia === "channel"));

    assert.equal(await host.upsertAgent(updated), "updated");

    // Pre-activation onUnrecoverable must NOT be silently dropped: activate() must trigger
    // scheduleReconnect on channel[1], disconnect channel[1], and recover with channel[2].
    assert.ok(
      await waitUntil(() => created.length === 3 && readStatus().reconnectingAt === null && readStatus().connectedVia === "channel", 2_000),
      `pre-activation onUnrecoverable was dropped; created=${created.length}`,
    );
    assert.equal(created[0].disconnected, 1, "old channel disconnected during handover");
    assert.equal(created[1].disconnected, 1, "unrecoverable candidate disconnected by reconnect loop");
    assert.equal(created[2].disconnected, 0, "replacement channel stays connected");
    assert.equal(exits.length, 0);
    assert.match(JSON.stringify(readStatus().recentErrors || []), /keepalive 无法恢复事件连接/);
  } finally {
    await host.shutdown("test complete");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
