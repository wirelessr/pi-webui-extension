/**
 * End-to-end: the real bot process + the real hub process, with a mock Telegram
 * Bot API and a stub session bridge standing in for pi (so no model is needed).
 * Everything is isolated: own bridge dir, ephemeral ports, loopback only.
 *
 * Not covered: /new (the hub spawns a real `pi` for it).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BOT = join(HERE, "..", "src", "server.js");
const HUB = join(HERE, "..", "..", "hub", "src", "server.js");
const CHAT = 42;
const SESSION_ID = "11111111-aaaa-bbbb-cccc-000000000001";
const BRIDGE_PID = 4242;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const freePort = async () => {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  return port;
};
const readBody = (req) =>
  new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
const sendJson = (res, obj, code = 200) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
};

/** Resolve once check() returns a truthy value; reject on timeout. No fixed sleeps in assertions. */
async function until(check, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ── Mock Telegram Bot API ──

function createMockTelegram() {
  const calls = []; // {method, params}
  const queue = [];
  let nextUpdateId = 1;
  let nextMessageId = 100;
  const holds = []; // sendMessage calls whose response waits for release()
  const server = createServer(async (req, res) => {
    const method = req.url.split("/").pop();
    const params = await readBody(req);
    const ok = (result) => sendJson(res, { ok: true, result });
    if (method === "getUpdates") {
      const deadline = Date.now() + 400;
      while (queue.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      return ok(queue.splice(0));
    }
    calls.push({ method, params });
    if (method === "getMe") return ok({ username: "e2e_bot" });
    if (method === "sendMessage" || method === "editMessageText") {
      // Telegram rejects malformed HTML; emulate that for the fallback test.
      if (params.parse_mode === "HTML" && params.text.includes("MALFORMED")) {
        return sendJson(res, { ok: false, error_code: 400, description: "can't parse entities" }, 400);
      }
      const hold = holds.find((h) => !h.used && params.text?.includes(h.match));
      if (hold) {
        hold.used = true;
        await hold.gate;
        ok({ message_id: nextMessageId++ });
        hold.responded = true;
        return;
      }
      return ok({ message_id: nextMessageId++ });
    }
    return ok(true);
  });
  const push = (update) => queue.push({ update_id: nextUpdateId++, ...update });
  return {
    server,
    calls,
    say: (text, from = CHAT, chat = CHAT) => push({ message: { chat: { id: chat }, from: { id: from }, text } }),
    tap: (data) => push({ callback_query: { id: `cb${nextUpdateId}`, data, from: { id: CHAT }, message: { chat: { id: CHAT } } } }),
    messages: (since = 0) => calls.slice(since).filter((c) => c.method === "sendMessage" || c.method === "editMessageText"),
    mark: () => calls.length,
    hold: (match) => {
      const h = { match, used: false, responded: false };
      h.gate = new Promise((r) => {
        h.release = r;
      });
      holds.push(h);
      return h;
    },
  };
}

// ── Stub pi session bridge (only the endpoints the bot uses, through the hub) ──

function createStubBridge() {
  const s = {
    busy: false,
    prompts: [],
    steers: [],
    aborts: 0,
    renames: [],
    kills: [],
    history: [],
    statusHits: 0,
    statusBusyDuringPrompt: true, // false hides a /api/prompt turn from /api/status
    script: null, // (emit) => Promise<void>, set per test
  };
  s.server = createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/api/status") {
      s.statusHits++;
      return sendJson(res, { busy: s.busy && s.statusBusyDuringPrompt !== false, model: "stub/model", cwd: "/work/proj", context: { percent: 12.4 } });
    }
    if (path === "/api/history") return sendJson(res, { history: s.history });
    if (path === "/api/commands")
      return sendJson(res, {
        commands: [
          { name: "turbo", source: "prompt" },
          { name: "skill:wiki", source: "skill" },
          { name: "skill:code-review", source: "skill" },
          // The deployed bridge's builtin list resolves empty, so compact is absent
          // here on purpose; the bot must still forward /compact by name.
          { name: "model", source: "builtin", executable: false },
        ],
      });
    if (path === "/api/steer") {
      s.steers.push(await readBody(req));
      return sendJson(res, { ok: true });
    }
    if (path === "/api/abort") {
      s.aborts++;
      return sendJson(res, { ok: true });
    }
    if (path === "/api/rename-session") {
      const b = await readBody(req);
      s.renames.push(b.name);
      return sendJson(res, { ok: true, name: b.name });
    }
    if (path === "/api/kill-session") {
      const b = await readBody(req);
      s.kills.push(b.pid);
      return sendJson(res, { ok: true, pid: b.pid });
    }
    if (path === "/api/prompt") {
      s.prompts.push(await readBody(req));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      s.busy = true;
      await s.script(emit);
      s.busy = false;
      return res.end();
    }
    sendJson(res, { error: "not found" }, 404);
  });
  return s;
}

const textBlock = (emit, text) => {
  emit({ type: "text_start" });
  emit({ type: "text_delta", delta: text });
  emit({ type: "text_end" });
};

describe("telegram bot e2e (real bot + real hub, mock Telegram, stub bridge)", () => {
  let dir;
  let tg;
  let bridge;
  let hub;
  let bot;
  let hubUrl;
  let bridgePort;
  const children = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "tg-e2e-"));
    tg = createMockTelegram();
    bridge = createStubBridge();
    const tgPort = await listen(tg.server);
    bridgePort = await listen(bridge.server);

    // Discovery file the hub reads. piPid must be alive: use this test process.
    writeFileSync(
      join(dir, "s1.json"),
      JSON.stringify({
        sessionId: SESSION_ID,
        sessionName: "alpha",
        port: bridgePort,
        pid: BRIDGE_PID,
        piPid: process.pid,
        cwd: "/work/proj",
        startedAt: Date.now(),
      }),
    );

    const hubPort = await freePort();
    hubUrl = `http://127.0.0.1:${hubPort}`;
    hub = spawn(process.execPath, [HUB], {
      env: { ...process.env, PI_HUB_PORT: String(hubPort), PI_HUB_HOST: "127.0.0.1", PI_BRIDGE_DIR: dir },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(hub);
    await new Promise((resolve, reject) => {
      hub.once("exit", (c) => reject(new Error(`hub exited early (${c})`)));
      hub.stdout.on("data", (d) => String(d).includes("listening") && resolve());
    });

    bot = spawn(process.execPath, [BOT], {
      env: {
        ...process.env,
        TELEGRAM_BOT_TOKEN: "e2e-token",
        TELEGRAM_CHAT_ID: String(CHAT),
        TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
        PI_HUB_URL: hubUrl,
        PI_BRIDGE_DIR: dir,
      },
      stdio: ["ignore", "inherit", "inherit"],
    });
    children.push(bot);
    await until(() => tg.calls.some((c) => c.method === "setMyCommands"), "bot startup");

    // Every later test assumes the session is selected.
    tg.tap(`sel:${SESSION_ID}`);
    await until(() => tg.messages().some((m) => /Selected: alpha/.test(m.params.text)), "session selection");
  });

  after(() => {
    for (const c of children) c.kill("SIGKILL");
    for (const s of [tg?.server, bridge?.server]) s?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("updates from any other chat or sender are ignored", async () => {
    const mark = tg.mark();
    tg.say("/status", 999, 999); // stranger in their own chat
    tg.say("/status", 999, CHAT); // stranger inside the authorized chat (group case)
    tg.say("/status"); // authorized: also the sync point, since updates are handled in order
    await until(() => tg.messages(mark).length >= 1, "status reply");
    const replies = tg.messages(mark);
    assert.equal(replies.length, 1);
    assert.match(replies[0].params.text, /model: stub\/model/);
    assert.match(replies[0].params.text, /context: 12%/);
  });

  test("/sessions lists live sessions with a select button", async () => {
    const mark = tg.mark();
    tg.say("/sessions");
    const m = await until(() => tg.messages(mark)[0], "session list");
    const [[button]] = m.params.reply_markup.inline_keyboard;
    assert.equal(button.callback_data, `sel:${SESSION_ID}`);
    assert.match(button.text, /^\* alpha/); // current one is marked
  });

  test("a prompt streams tool progress then text, in order, with Markdown rendered", async () => {
    bridge.script = async (emit) => {
      emit({ type: "agent_start" });
      emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls /tmp" } });
      emit({ type: "tool_execution_end", toolCallId: "t1", isError: false });
      textBlock(emit, "Found **3** files in `/tmp`");
      emit({ type: "done", text: "Found **3** files in `/tmp`", toolCalls: ["bash"] });
    };
    const mark = tg.mark();
    tg.say("list tmp");
    await until(() => tg.messages(mark).some((m) => m.params.parse_mode === "HTML"), "final text");
    assert.deepEqual(bridge.prompts.at(-1), { message: "list tmp" });

    const msgs = tg.messages(mark);
    const progress = msgs.find((m) => m.params.text.includes("[run]") || m.params.text.includes("[ok]"));
    const text = msgs.find((m) => m.params.parse_mode === "HTML");
    assert.ok(progress, "tool progress message");
    assert.match(progress.params.text, /^\[alpha\]\n\[(run|ok)\] bash: ls \/tmp/);
    assert.equal(text.params.text, "Found <b>3</b> files in <code>/tmp</code>");
    assert.ok(msgs.indexOf(progress) < msgs.indexOf(text), "progress precedes the text");
    // The tool's final [ok] state is applied before the text, via an edit of the same message.
    const lastProgress = msgs.filter((m) => m.params.text.startsWith("[alpha]\n[")).at(-1);
    assert.match(lastProgress.params.text, /\[ok\] bash/);
  });

  test("text Telegram rejects as malformed HTML is resent as plain text", async () => {
    bridge.script = async (emit) => {
      textBlock(emit, "MALFORMED **x");
      emit({ type: "done", text: "MALFORMED **x" });
    };
    const mark = tg.mark();
    tg.say("go");
    await until(() => tg.messages(mark).some((m) => !m.params.parse_mode && m.params.text.includes("MALFORMED")), "plain fallback");
    const attempts = tg.messages(mark).filter((m) => m.params.text.includes("MALFORMED"));
    assert.equal(attempts[0].params.parse_mode, "HTML");
    assert.equal(attempts[1].params.parse_mode, undefined);
    assert.equal(attempts[1].params.text, "[alpha]\nMALFORMED **x");
  });

  test("a message to a busy session is steered, not sent as a new prompt", async () => {
    bridge.busy = true;
    const prompts = bridge.prompts.length;
    const mark = tg.mark();
    tg.say("also check hidden files");
    const m = await until(() => tg.messages(mark)[0], "steer ack");
    assert.match(m.params.text, /Injected into the running turn/);
    assert.deepEqual(bridge.steers.at(-1), { message: "also check hidden files" });
    assert.equal(bridge.prompts.length, prompts);
    bridge.busy = false;
  });

  test("a /name matching a prompt template is forwarded to the session", async () => {
    bridge.script = async (emit) => {
      emit({ type: "done", text: "ok" });
    };
    const mark = tg.mark();
    tg.say("/turbo@somebot do X\nthen Y");
    await until(() => bridge.prompts.at(-1)?.message?.startsWith("/turbo"), "template forwarded");
    assert.deepEqual(bridge.prompts.at(-1), { message: "/turbo do X\nthen Y" });
    await until(() => tg.messages(mark).some((m) => m.params.text.includes("ok")), "reply");
  });

  test("a bare /skillname (hyphens allowed) is forwarded as /skill:name", async () => {
    bridge.script = async (emit) => {
      emit({ type: "done", text: "ok" });
    };
    let mark = tg.mark();
    tg.say("/code-review PR 12");
    await until(() => tg.messages(mark).some((m) => m.params.text.includes("ok")), "reply to /code-review");
    assert.deepEqual(bridge.prompts.at(-1), { message: "/skill:code-review PR 12" });
    mark = tg.mark();
    tg.say("/wiki");
    await until(() => tg.messages(mark).some((m) => m.params.text.includes("ok")), "reply to /wiki");
    assert.deepEqual(bridge.prompts.at(-1), { message: "/skill:wiki" });
  });

  test("/compact is forwarded to the session when idle", async () => {
    bridge.script = async (emit) => {
      emit({ type: "done", text: "compacted summary", toolCalls: [], compact: true, tokensBefore: 50000 });
    };
    const mark = tg.mark();
    tg.say("/compact");
    await until(() => tg.messages(mark).some((m) => m.params.text.includes("compacted summary")), "compact reply");
    assert.deepEqual(bridge.prompts.at(-1), { message: "/compact" });
  });

  test("/compact with instructions forwards them", async () => {
    bridge.script = async (emit) => {
      emit({ type: "done", text: "compacted with focus", toolCalls: [], compact: true, tokensBefore: 1000 });
    };
    const mark = tg.mark();
    tg.say("/compact focus on the API changes");
    await until(() => tg.messages(mark).some((m) => m.params.text.includes("compacted with focus")), "compact reply");
    assert.deepEqual(bridge.prompts.at(-1), { message: "/compact focus on the API changes" });
  });

  test("/compact is refused while busy and never steered", async () => {
    bridge.busy = true;
    const prompts = bridge.prompts.length;
    const steers = bridge.steers.length;
    const mark = tg.mark();
    tg.say("/compact");
    const m = await until(() => tg.messages(mark)[0], "busy refusal");
    assert.match(m.params.text, /\/compact not sent: session is busy/);
    assert.equal(bridge.prompts.length, prompts);
    assert.equal(bridge.steers.length, steers);
    bridge.busy = false;
  });

  test("/compact is refused while a telegram turn is still in flight", async () => {
    // /api/status reports idle during the prompt, so only the bot's inflight set can refuse.
    bridge.statusBusyDuringPrompt = false;
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    bridge.script = async (emit) => {
      await gate;
      emit({ type: "done", text: "compacted after hold", toolCalls: [], compact: true, tokensBefore: 10 });
    };
    let mark = tg.mark();
    tg.say("/compact");
    await until(() => bridge.prompts.at(-1)?.message === "/compact", "first compact prompt");
    const prompts = bridge.prompts.length;
    const steers = bridge.steers.length;
    mark = tg.mark();
    try {
      tg.say("/compact");
      const m = await until(() => tg.messages(mark)[0], "inflight refusal");
      assert.match(m.params.text, /\/compact not sent: session is busy/);
      assert.equal(bridge.prompts.length, prompts);
      assert.equal(bridge.steers.length, steers);
    } finally {
      release();
      await until(() => tg.messages(mark).some((x) => x.params.text.includes("compacted after hold")), "first compact reply").catch(() => {});
      bridge.statusBusyDuringPrompt = true;
    }
  });

  test("a non-executable builtin keeps the unknown-command reply", async () => {
    bridge.script = async (emit) => {
      emit({ type: "done", text: "ok" });
    };
    const prompts = bridge.prompts.length;
    const mark = tg.mark();
    tg.say("/model");
    const m = await until(() => tg.messages(mark)[0], "unknown reply");
    assert.match(m.params.text, /Unknown command \/model/);
    assert.equal(bridge.prompts.length, prompts);
  });

  test("an unknown /command is rejected and not sent to the session, even when busy", async () => {
    bridge.busy = true;
    const prompts = bridge.prompts.length;
    const steers = bridge.steers.length;
    const mark = tg.mark();
    tg.say("/stauts");
    const m = await until(() => tg.messages(mark)[0], "unknown reply");
    assert.match(m.params.text, /Unknown command \/stauts/);
    assert.equal(bridge.prompts.length, prompts);
    assert.equal(bridge.steers.length, steers);
    bridge.busy = false;
  });

  test("/stop aborts and /rename renames the selected session", async () => {
    const mark = tg.mark();
    tg.say("/stop");
    tg.say("/rename shiny new name");
    await until(() => tg.messages(mark).length >= 2, "replies");
    assert.equal(bridge.aborts, 1);
    assert.deepEqual(bridge.renames, ["shiny new name"]);
  });

  test("a turn finished elsewhere (web UI) notifies for the selected session only", async () => {
    // Fresh sessions: all sessions share the stub bridge, so they flip busy->idle together;
    // only the selected one (beta) may notify. gamma's file sorts first so its event is
    // handled before beta's: a wrongly sent gamma notification shows up in time.
    const extra = (file, sessionId, sessionName, pid) =>
      writeFileSync(
        join(dir, file),
        JSON.stringify({ sessionId, sessionName, port: bridgePort, pid, piPid: process.pid, cwd: "/work/other", startedAt: Date.now() }),
      );
    extra("s2.json", "gamma-id", "gamma", BRIDGE_PID + 2);
    extra("s3.json", "beta-id", "beta", BRIDGE_PID + 1);
    tg.tap("sel:beta-id");
    await until(() => tg.messages().some((m) => /Selected: beta/.test(m.params.text)), "beta selection");

    // The hub learns "busy then idle" by polling the bridge; wait until it has seen busy.
    bridge.busy = true;
    await until(async () => {
      const { sessions } = await (await fetch(`${hubUrl}/api/sessions`)).json();
      return sessions.filter((s) => s.busy === true).length === 3;
    }, "hub to observe busy");
    const now = Date.now();
    bridge.history = [
      { role: "user", text: "question", timestamp: new Date(now).toISOString() },
      { role: "assistant", text: "first thought", toolCalls: [{ id: "c1", name: "bash" }], timestamp: new Date(now + 1).toISOString() },
      { role: "assistant", text: "the **final** answer", timestamp: new Date(now + 2).toISOString() },
    ];
    const mark = tg.mark();
    bridge.busy = false;
    const m = await until(() => tg.messages(mark).find((x) => x.params.text.includes("done")), "completion notification");
    assert.equal(m.params.parse_mode, "HTML");
    assert.equal(m.params.text, "[beta] done\n\nthe <b>final</b> answer");
    assert.equal(tg.messages(mark).filter((x) => x.params.text.includes("done")).length, 1, "unselected sessions do not notify");

    tg.tap(`sel:${SESSION_ID}`); // later tests act on alpha
    await until(() => tg.messages(mark).some((x) => /Selected: alpha/.test(x.params.text)), "alpha reselection");
  });

  test("a run finished elsewhere with several exchanges delivers every reply", async () => {
    bridge.busy = true;
    await until(async () => {
      const { sessions } = await (await fetch(`${hubUrl}/api/sessions`)).json();
      return sessions.find((s) => s.sessionId === SESSION_ID)?.busy === true;
    }, "hub to observe busy");
    const now = Date.now();
    const ts = (i) => new Date(now + i).toISOString();
    bridge.history = [
      { role: "user", text: "[wake-me] census", timestamp: ts(0) },
      { role: "assistant", text: "the census report", timestamp: ts(1) },
      { role: "user", text: "[wake-me] census", timestamp: ts(2) },
      { role: "assistant", toolCalls: [{ id: "c2", name: "bash" }], timestamp: ts(3) },
      { role: "toolResult", text: "ok", timestamp: ts(4) },
      { role: "assistant", text: "the follow-up", timestamp: ts(5) },
      { role: "system", banner: true, text: "scg ok", timestamp: ts(6) },
    ];
    const mark = tg.mark();
    bridge.busy = false;
    await until(() => tg.messages(mark).some((x) => x.params.text === "the follow-up"), "second reply");
    assert.deepEqual(
      tg.messages(mark).map((x) => x.params.text),
      ["[alpha] done\n\nthe census report", "the follow-up"],
    );
  });

  test("a Telegram-streamed turn is not notified again by the following session_done", async () => {
    bridge.script = async (emit) => {
      bridge.history = [
        { role: "user", text: "stream it", timestamp: new Date().toISOString() },
        { role: "assistant", text: "streamed answer", timestamp: new Date().toISOString() },
      ];
      // Keep the turn open until the hub has seen it busy, so it emits session_done afterwards.
      await until(async () => {
        const { sessions } = await (await fetch(`${hubUrl}/api/sessions`)).json();
        return sessions.find((s) => s.sessionId === SESSION_ID)?.busy === true;
      }, "hub to observe busy");
      textBlock(emit, "streamed answer");
      emit({ type: "done", text: "streamed answer" });
    };
    const mark = tg.mark();
    tg.say("stream it");
    await until(() => tg.messages(mark).some((x) => x.params.text.includes("streamed answer")), "streamed reply");
    await until(async () => {
      const { sessions } = await (await fetch(`${hubUrl}/api/sessions`)).json();
      return sessions.find((s) => s.sessionId === SESSION_ID)?.busy === false;
    }, "hub to observe idle (session_done sent)");
    tg.say("/status"); // sync point: the session_done is handled before this reply arrives
    await until(() => tg.messages(mark).some((x) => /model: stub\/model/.test(x.params.text)), "status reply");
    assert.equal(tg.messages(mark).filter((x) => x.params.text.includes("streamed answer")).length, 1);
    assert.equal(tg.messages(mark).filter((x) => x.params.text.includes("done")).length, 0);
  });

  test("a reply written while an early-closed stream drains is delivered by the following session_done", async () => {
    const gated = tg.hold("gated part"); // keeps runTurn's drain open
    bridge.script = async (emit) => {
      bridge.history = [
        { role: "user", text: "close early", timestamp: new Date().toISOString() },
        { role: "assistant", text: "gated part", timestamp: new Date().toISOString() },
      ];
      textBlock(emit, "gated part"); // no `done`: the stream closes before the turn finishes
    };
    const mark = tg.mark();
    tg.say("close early");
    // Sent right before runTurn's finally starts, so the stream end is already captured.
    await until(() => tg.messages(mark).some((x) => /stream closed before the turn finished/.test(x.params.text)), "early-close notice");

    // The agent keeps running and writes its reply while the drain still waits on Telegram.
    bridge.busy = true;
    const replyAt = Date.now() + 1;
    bridge.history.push({ role: "assistant", text: "the late reply", timestamp: new Date(replyAt).toISOString() });
    await until(() => Date.now() > replyAt, "clock past the reply");
    gated.release();
    await until(() => gated.responded, "gated send answered");

    // A full hub poll cycle after the drain ended, with the session still busy.
    const hits = bridge.statusHits;
    await until(() => bridge.statusHits >= hits + 3, "hub poll after the drain");
    await until(async () => {
      const { sessions } = await (await fetch(`${hubUrl}/api/sessions`)).json();
      return sessions.find((s) => s.sessionId === SESSION_ID)?.busy === true;
    }, "hub to observe busy");
    bridge.busy = false;
    const m = await until(() => tg.messages(mark).find((x) => x.params.text.includes("the late reply")), "late reply notification");
    assert.equal(m.params.text, "[alpha] done\n\nthe late reply");
    assert.equal(tg.messages(mark).filter((x) => x.params.text.includes("gated part")).length, 1, "streamed part is not repeated");
  });

  test("/kill asks for confirmation, then terminates the session by pid", async () => {
    const mark = tg.mark();
    tg.say("/kill");
    const ask = await until(() => tg.messages(mark)[0], "kill confirmation");
    assert.equal(bridge.kills.length, 0, "nothing is killed before confirming");
    const confirm = ask.params.reply_markup.inline_keyboard[0][0];
    assert.equal(confirm.callback_data, `kill:${SESSION_ID}`);

    tg.tap(confirm.callback_data);
    await until(() => tg.messages(mark).some((m) => /Terminated/.test(m.params.text)), "kill confirmation reply");
    assert.deepEqual(bridge.kills, [BRIDGE_PID]);
  });
});
