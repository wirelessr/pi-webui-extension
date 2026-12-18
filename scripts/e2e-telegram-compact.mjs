#!/usr/bin/env node
/**
 * Real end-to-end for /compact from the Telegram bot: the real bot process
 * (packages/telegram/src/server.js), a shadow hub, a real `pi --mode rpc`
 * session running the DEPLOYED webui-extension bridge (whose /api/prompt
 * interception does the compaction), a local OpenAI-compatible model stub and
 * a mock Telegram Bot API.
 *
 * Scenarios (one throwaway session each, seeded JSONL under $ISO):
 *   S1 /compact non-busy      -> bridge compacts, SSE done compact:true, the
 *                                summary reaches Telegram, JSONL has a compaction entry
 *   S2 /compact with args     -> the model request carries the custom instructions
 *   S3 /compact while busy    -> refused locally (no steer, no compaction)
 *   S4 /stauts (unknown)      -> still rejected, nothing sent to the session
 *
 * Isolated: own bridge dir, ports (shadow hub 8799, bridges from 18900, model
 * stub 18391), empty ZDOTDIR, minimal env. Never touches the live hub, live
 * sessions or the user's settings; session files live under $ISO only.
 *
 * Usage: node scripts/e2e-telegram-compact.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";

const HOST = "127.0.0.1";
const HUB_PORT = 8799;
const BRIDGE_BASE_PORT = 18900;
const MODEL_PORT = 18391;
const REPO = process.cwd();
const CHAT = 42;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let iso;
let failed = false;
const procs = []; // {pid, kill()} — every process we started
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
  if (!ok) failed = true;
};

const sessions = []; // {id, file, pid, port}
const DEPLOYED_EXT = join(process.env.HOME, ".pi/agent/extensions/pi-webui-extension/index.ts");

const portFree = (port) =>
  new Promise((resolve) => {
    const s = createNetServer();
    s.once("error", () => resolve(false));
    s.listen(port, HOST, () => s.close(() => resolve(true)));
  });

process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

function cleanup({ removeIso = !process.env.KEEP_ISO } = {}) {
  for (const s of sessions) {
    try {
      process.kill(-s.pid, "SIGKILL");
    } catch {}
  }
  for (const p of procs) {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {}
    try {
      p.kill("SIGKILL");
    } catch {}
  }
  if (iso && removeIso) {
    try {
      rmSync(iso, { recursive: true, force: true });
    } catch {}
  }
}

// ── The seed: a ~50k-token conversation so prepareCompaction has something to summarize ──

function seedSession(id, cwd) {
  const ts = Date.now() - 3600_000;
  const lines = [{ type: "session", version: 3, id, timestamp: new Date(ts).toISOString(), cwd }];
  let parent = null;
  let n = 0;
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const add = (m) => {
    const eid = (++n).toString(16).padStart(8, "0");
    lines.push({ type: "message", id: eid, parentId: parent, timestamp: new Date(ts + n * 1000).toISOString(), message: m });
    parent = eid;
  };
  for (let i = 0; i < 4; i++) {
    add({ role: "user", content: [{ type: "text", text: `question ${i}: ` + "alpha beta gamma delta ".repeat(1500) }], timestamp: ts + i });
    add({
      role: "assistant",
      content: [{ type: "text", text: `answer ${i}: ` + "epsilon zeta eta theta ".repeat(1500) }],
      api: "openai-completions",
      provider: "e2efake",
      model: "fake",
      usage,
      stopReason: "stop",
      timestamp: ts + i,
    });
  }
  const file = join(iso, `${id}.jsonl`);
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
}

// ── Fake model: any request answers "STUB COMPACT SUMMARY" (or holds when the prompt says SLOW) ──

const modelRequests = []; // {text, hold}
let releaseHold = null;
function createModelServer() {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", async () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const text = JSON.stringify(body.messages ?? []);
      const hold = text.includes("SLOW_TURN");
      modelRequests.push({ text, hold });
      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const reply = hold ? "slow answer" : "STUB COMPACT SUMMARY";
      res.write(chunk({ role: "assistant", content: reply }));
      if (hold) {
        await new Promise((r) => {
          releaseHold = r;
          setTimeout(r, 15000);
        });
      }
      res.write(chunk({}, "stop"));
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((r) => server.listen(MODEL_PORT, HOST, () => r(server)));
}

const FAKE_EXT = `
export default function (pi) {
  pi.registerProvider("e2efake", {
    baseUrl: "http://${HOST}:${MODEL_PORT}/v1",
    apiKey: "stub",
    api: "openai-completions",
    models: [{ type: "chat", id: "fake", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
  });
}
`;

// ── Mock Telegram Bot API (same shape as packages/telegram/test/e2e.test.js) ──

function createMockTelegram() {
  const calls = [];
  const queue = [];
  let nextUpdateId = 1;
  let nextMessageId = 100;
  const server = createServer(async (req, res) => {
    const method = req.url.split("/").pop();
    let raw = "";
    for await (const c of req) raw += c;
    let params = {};
    try {
      params = raw ? JSON.parse(raw) : {};
    } catch {}
    const ok = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (method === "getUpdates") {
      const deadline = Date.now() + 400;
      while (queue.length === 0 && Date.now() < deadline) await sleep(20);
      return ok(queue.splice(0));
    }
    calls.push({ method, params });
    if (method === "getMe") return ok({ username: "e2e_bot" });
    if (method === "sendMessage" || method === "editMessageText") return ok({ message_id: nextMessageId++ });
    return ok(true);
  });
  return {
    server,
    calls,
    say: (text) => queue.push({ update_id: nextUpdateId++, message: { chat: { id: CHAT }, from: { id: CHAT }, text } }),
    tap: (data) => queue.push({ update_id: nextUpdateId++, callback_query: { id: `cb${nextUpdateId}`, data, from: { id: CHAT }, message: { chat: { id: CHAT } } } }),
    mark: () => calls.length,
    messages: (since = 0) => calls.slice(since).filter((c) => c.method === "sendMessage" || c.method === "editMessageText"),
  };
}

async function until(fn, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const bridgeLog = () => {
  try {
    return readFileSync(join(iso, "bridge.log"), "utf8");
  } catch {
    return "";
  }
};
const compactionEntries = (file) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === "compaction");

function minimalEnv(extra = {}) {
  const env = { HOME: process.env.HOME, USER: process.env.USER, PATH: process.env.PATH, LANG: process.env.LANG || "en_US.UTF-8" };
  return { ...env, ...extra };
}

async function startSession(id, label) {
  const cwd = join(iso, "work", label);
  mkdirSync(cwd, { recursive: true });
  const file = seedSession(id, cwd);
  // setopt no_multios/clobber: the real session spawn form; without it 2>&1 1>/dev/null
  // leaks pi's RPC stream into the log (MULTIOS) and >> fails on a missing file (NOCLOBBER).
  const cmd = `setopt no_multios clobber; tail -f /dev/null | pi --no-extensions -e '${DEPLOYED_EXT}' -e '${join(iso, "fake-ext.mjs")}' --mode rpc --session '${file}' --model e2efake/fake 2>&1 1>/dev/null >> '${join(iso, "bridge.log")}'`;
  const child = spawn("zsh", ["-c", cmd], {
    detached: true,
    stdio: "ignore",
    cwd,
    env: minimalEnv({
      ZDOTDIR: join(iso, "zdot"),
      PI_BRIDGE_DIR: iso,
      PI_HTTP_HOST: HOST,
      PI_HTTP_PORT: String(BRIDGE_BASE_PORT),
    }),
  });
  procs.push(child);
  const s = { id, file, pid: child.pid, port: null };
  sessions.push(s);
  const disc = join(iso, `${id}.json`);
  await until(() => existsSync(disc), `discovery file for ${label}`);
  s.port = JSON.parse(readFileSync(disc, "utf8")).port;
  return s;
}

const bridgeGet = async (s, path) => (await fetch(`http://${HOST}:${s.port}${path}`)).json();

let debugTg = null;
async function main() {
  if (!existsSync(DEPLOYED_EXT)) throw new Error(`deployed extension not found: ${DEPLOYED_EXT}`);
  for (const port of [HUB_PORT, MODEL_PORT, BRIDGE_BASE_PORT, BRIDGE_BASE_PORT + 1, BRIDGE_BASE_PORT + 2]) {
    if (!(await portFree(port))) throw new Error(`port ${port} is in use; refusing to start a shadow on it`);
  }
  iso = mkdtempSync("/tmp/pi-tg-compact.");
  mkdirSync(join(iso, "zdot"), { recursive: true });
  writeFileSync(join(iso, "zdot", ".zshenv"), "");
  writeFileSync(join(iso, "fake-ext.mjs"), FAKE_EXT);
  console.log(`iso: ${iso}`);

  const modelServer = await createModelServer();
  const tg = createMockTelegram();
  debugTg = tg;
  await new Promise((r) => tg.server.listen(0, HOST, r));
  const tgPort = tg.server.address().port;

  // Shadow hub.
  const hub = spawn(process.execPath, [join(REPO, "packages/hub/src/server.js")], {
    detached: true,
    stdio: "ignore",
    env: minimalEnv({
      PI_HUB_PORT: String(HUB_PORT),
      PI_HUB_HOST: HOST,
      PI_HTTP_HOST: HOST,
      PI_HTTP_PORT: String(BRIDGE_BASE_PORT),
      PI_BRIDGE_DIR: iso,
    }),
  });
  procs.push(hub);
  const hubUrl = `http://${HOST}:${HUB_PORT}`;
  await until(async () => {
    try {
      return (await fetch(`${hubUrl}/api/sessions`)).ok;
    } catch {
      return false;
    }
  }, "shadow hub up");

  const s1 = await startSession("e2e11111-0000-7000-8000-000000000011", "plain");
  const s2 = await startSession("e2e22222-0000-7000-8000-000000000012", "args");
  const s3 = await startSession("e2e33333-0000-7000-8000-000000000013", "busy");
  await until(async () => (await (await fetch(`${hubUrl}/api/sessions`)).json()).sessions.length === 3, "hub sees 3 sessions");

  // Real bot process.
  const botOut = openSync(join(iso, "bot.log"), "a");
  const bot = spawn(process.execPath, [join(REPO, "packages/telegram/src/server.js")], {
    detached: true,
    stdio: ["ignore", botOut, botOut],
    env: minimalEnv({
      TELEGRAM_BOT_TOKEN: "e2e-token",
      TELEGRAM_CHAT_ID: String(CHAT),
      TELEGRAM_API_BASE: `http://${HOST}:${tgPort}`,
      PI_HUB_URL: hubUrl,
      PI_BRIDGE_DIR: iso,
    }),
  });
  procs.push(bot);
  await until(() => tg.calls.some((c) => c.method === "setMyCommands"), "bot startup");

  const selectSession = async (id, label) => {
    const mark = tg.mark();
    tg.tap(`sel:${id}`);
    await until(() => tg.messages(mark).some((m) => m.params.text?.includes(`Selected: ${label}`)), `select ${label}`);
  };
  // S1: /compact non-busy on the first session.
  await selectSession(s1.id, s1.id.slice(0, 8));
  let mark = tg.mark();
  const before = bridgeLog().split("compaction complete").length - 1;
  tg.say("/compact");
  const compactMsg = await until(() => tg.messages(mark).find((m) => /STUB COMPACT SUMMARY/.test(m.params.text ?? "")), "compaction summary in Telegram");
  check("S1 /compact non-busy: summary delivered to Telegram", /STUB COMPACT SUMMARY/.test(compactMsg.params.text));
  await until(() => bridgeLog().split("compaction complete").length - 1 === before + 1, "bridge logs compaction complete");
  check("S1 /compact non-busy: bridge compacted (deployed extension interception)", bridgeLog().split("compaction complete").length - 1 === before + 1);
  await until(() => compactionEntries(s1.file).length === 1, "compaction entry in session JSONL");
  check("S1 /compact non-busy: session JSONL has a compaction entry", compactionEntries(s1.file).length === 1);
  const hist1 = await bridgeGet(s1, "/api/history");
  check("S1 /compact non-busy: history shows the compaction", JSON.stringify(hist1).includes("STUB COMPACT SUMMARY"));

  // S2: /compact with args reaches the model request as custom instructions.
  await selectSession(s2.id, s2.id.slice(0, 8));
  mark = tg.mark();
  const reqBefore = modelRequests.length;
  tg.say("/compact keep the API notes");
  await until(() => tg.messages(mark).some((m) => /STUB COMPACT SUMMARY/.test(m.params.text ?? "")), "compaction summary with args");
  const reqs = modelRequests.slice(reqBefore);
  check("S2 /compact with args: compaction ran", compactionEntries(s2.file).length === 1);
  check("S2 /compact with args: custom instructions reached the model", reqs.some((r) => r.text.includes("keep the API notes")));

  // S3: /compact while busy is refused locally (never steered, no compaction).
  await selectSession(s3.id, s3.id.slice(0, 8));
  mark = tg.mark();
  const compactBefore = bridgeLog().split("compaction started").length - 1;
  tg.say("please SLOW_TURN");
  await until(() => modelRequests.some((r) => r.hold), "slow turn running");
  const busyMark = tg.mark();
  tg.say("/compact");
  const busyMsg = await until(() => tg.messages(busyMark)[0], "busy refusal");
  check("S3 /compact while busy: refused with a busy message", /not sent: session is busy/.test(busyMsg.params.text ?? ""), JSON.stringify(busyMsg.params.text));
  check("S3 /compact while busy: no compaction started", bridgeLog().split("compaction started").length - 1 === compactBefore);
  check("S3 /compact while busy: not steered (no injected message)", !tg.messages(busyMark).some((m) => /Injected into the running turn/.test(m.params.text ?? "")));
  releaseHold?.();
  await until(async () => !(await bridgeGet(s3, "/api/status")).busy, "session idle again", 25000);

  // S4: unknown command still rejected, nothing sent.
  mark = tg.mark();
  const promptsBefore = modelRequests.length;
  tg.say("/stauts");
  const unk = await until(() => tg.messages(mark)[0], "unknown command reply");
  check("S4 unknown command: rejected", /Unknown command \/stauts/.test(unk.params.text ?? ""));
  await sleep(500);
  check("S4 unknown command: nothing sent to the session", modelRequests.length === promptsBefore);

  await new Promise((r) => modelServer.close(r));
  tg.server.close();
}

main()
  .catch((err) => {
    failed = true;
    console.log(`FAIL script error: ${err.message}`);
    try {
      const botLog = readFileSync(join(iso, "bot.log"), "utf8").trim().split("\n").slice(-10).join(" | ");
      console.log(`bot.log tail: ${botLog}`);
      const msgs = debugTg?.calls.filter((c) => c.method === "sendMessage").map((c) => c.params.text);
      console.log(`tg messages: ${JSON.stringify((msgs ?? []).slice(-6))}`);
    } catch {}
  })
  .finally(() => {
    cleanup();
    console.log(failed ? "RESULT: FAIL" : "RESULT: PASS");
    process.exit(failed ? 1 : 0);
  });
