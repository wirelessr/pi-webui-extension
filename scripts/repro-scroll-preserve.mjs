#!/usr/bin/env node
/**
 * Headless repro: reading history (scrolled up) must NOT be yanked to the
 * bottom by any incoming content — not an attach-replayed user message, not
 * the assistant reply, not a steer echo, not the user's own send, and not a
 * full loadHistory rebuild. While engaged (at the bottom) follow keeps working
 * and a fresh transcript lands at the bottom.
 *
 * Serves packages/components/src on a loopback http server, opens a minimal
 * transcript DOM in headless Chrome, drives createChat() directly over CDP and
 * prints a PASS/FAIL per scenario plus a machine-checkable overall verdict.
 *
 * Usage: node scripts/repro-scroll-preserve.mjs
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8786;
const CDP_PORT = 9226;
const REPO = process.cwd();
const SRC = join(REPO, "packages/components/src");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
let profile;

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  body{margin:0} #chat{height:400px;overflow:auto;position:relative}
  #messages .message{min-height:150px;margin:0;padding:0;border:0}
  #scroll-bottom{position:fixed;bottom:0;right:0}
  .hidden{display:none}
</style></head><body>
  <div id="root"></div>
  <script type="module">
    import { createChat } from "/chat.js";
    import { createOverlayManager } from "/overlay-manager.js";
    window.makeChat = (extra = {}) => {
      // Fresh nodes per scenario: the previous instance's listeners/observer die
      // with the detached nodes instead of fighting the new instance.
      const root = document.getElementById("root");
      root.innerHTML = '<div id="chat"><div id="messages"></div></div><button id="scroll-bottom" class="hidden"></button>';
      const $chat = root.querySelector("#chat");
      const $messages = root.querySelector("#messages");
      const $scrollBottom = root.querySelector("#scroll-bottom");
      localStorage.clear();
      const overlays = createOverlayManager({ $chat, $messages });
      const chat = createChat({ $messages, $chat, $scrollBottom, isToolsExpanded: () => false, overlays, ...extra });
      return { chat, $chat, $messages, $scrollBottom, overlays, root };
    };
    window.__ready = true;
  </script>
</body></html>`;

const MIME = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" };

function startServer() {
  const server = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    if (url === "/") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end(PAGE);
      return;
    }
    try {
      const body = readFileSync(join(SRC, url.replace(/^\//, "")));
      const ext = url.slice(url.lastIndexOf("."));
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  return new Promise((resolve) => server.listen(PORT, "127.0.0.1", () => resolve(server)));
}

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { const { res } = pending.get(msg.id); pending.delete(msg.id); res(msg); }
  };
  const send = (method, params = {}) => new Promise((res) => { const mid = ++id; pending.set(mid, { res }); ws.send(JSON.stringify({ id: mid, method, params })); });
  return { send };
}

async function evalInPage(cdp, fnBody) {
  const r = await cdp.send("Runtime.evaluate", { expression: `(async () => { ${fnBody} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  if (r.result?.result?.subtype === "error") throw new Error(r.result.result.description);
  return r.result?.result?.value;
}

async function main() {
  profile = mkdtempSync(join(tmpdir(), "repro-scroll-profile-"));
  const server = await startServer();
  procs.push(spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, `http://127.0.0.1:${PORT}/`], { stdio: "ignore" }));
  let wsUrl;
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      const page = targets.find((t) => t.type === "page" && t.url.includes(`127.0.0.1:${PORT}`));
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
  }
  if (!wsUrl) throw new Error("chrome page target not found");
  const cdp = await cdpConnect(wsUrl);
  await cdp.send("Runtime.enable");
  for (let i = 0; i < 40; i++) {
    if (await evalInPage(cdp, "return !!window.__ready")) break;
    await sleep(100);
  }

  const results = await evalInPage(cdp, `
    const results = [];
    const settle = async (ms = 250) => { await new Promise((r) => setTimeout(r, ms)); };
    const history = (n) => Array.from({ length: n }, (_, i) => (i % 2 === 0
      ? { id: "e" + i, role: "user", text: "user message " + i + " " + "x".repeat(80) }
      : { id: "e" + i, role: "assistant", text: "assistant reply " + i + " " + "y".repeat(80) }));
    const record = (name, pass, detail) => results.push({ name, pass: !!pass, detail });
    const pageStateGap = async ($chat) => ({ gap: Math.round($chat.scrollHeight - $chat.scrollTop - $chat.clientHeight), top: Math.round($chat.scrollTop), h: $chat.scrollHeight, ch: $chat.clientHeight });
    const gapOf = ($chat) => Math.round($chat.scrollHeight - $chat.scrollTop - $chat.clientHeight);
    const scrollUpTo = async (env, top) => {
      env.$chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      env.$chat.scrollTop = top;
      env.$chat.dispatchEvent(new Event("scroll"));
      await new Promise((r) => requestAnimationFrame(() => r()));
      await settle(200);
    };
    const scrollToBottom = async (env) => {
      env.$chat.scrollTop = env.$chat.scrollHeight;
      env.$chat.dispatchEvent(new Event("scroll"));
      await new Promise((r) => requestAnimationFrame(() => r()));
      await settle(300);
    };

    {
      const { chat, $chat, $scrollBottom: $btn } = window.makeChat();
      // 1) initial load lands at the bottom, button hidden
      chat.loadHistory(history(10), 0);
      await settle();
      record("initial load lands at bottom", gapOf($chat) <= 60 && $btn.classList.contains("hidden"), { gap: gapOf($chat), top: $chat.scrollTop });

      // 2) at-bottom: new assistant reply streams and is followed
      chat.startAssistantMessage();
      for (let i = 0; i < 6; i++) { chat.handleEvent({ type: "text_delta", delta: "stream " + i + " " + "z".repeat(120) }); await settle(80); }
      chat.handleEvent({ type: "done" });
      chat.finishAssistantMessage();
      await settle();
      record("at-bottom follows streaming reply", gapOf($chat) <= 60, { gap: gapOf($chat) });
    }

    // 3) scrolled up + another client's user message replayed (attach replay) + reply
    {
      const { chat, $chat, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 150);
      const topBefore = $chat.scrollTop;
      chat.handleEvent({ type: "user_message", text: "message from another client", replayed: true });
      chat.startAssistantMessage();
      for (let i = 0; i < 4; i++) { chat.handleEvent({ type: "text_delta", delta: "reply " + i + " " + "w".repeat(120) }); await settle(80); }
      chat.handleEvent({ type: "done" });
      chat.finishAssistantMessage();
      await settle();
      record("scrolled up + other-client message stays put", Math.abs($chat.scrollTop - topBefore) <= 5 && !$btn.classList.contains("hidden"),
        { before: topBefore, after: $chat.scrollTop, gap: gapOf($chat), btnHidden: $btn.classList.contains("hidden") });
    }

    // 4) scrolled up + own send (the user bubble added before streaming) + reply
    {
      const { chat, $chat, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 200);
      const topBefore = $chat.scrollTop;
      chat.addMessage("user", "edited fragment I just sent");
      chat.startAssistantMessage();
      for (let i = 0; i < 4; i++) { chat.handleEvent({ type: "text_delta", delta: "own reply " + i + " " + "v".repeat(120) }); await settle(80); }
      chat.handleEvent({ type: "done" });
      chat.finishAssistantMessage();
      await settle();
      record("scrolled up + own send stays put", Math.abs($chat.scrollTop - topBefore) <= 5 && !$btn.classList.contains("hidden"),
        { before: topBefore, after: $chat.scrollTop, gap: gapOf($chat), btnHidden: $btn.classList.contains("hidden") });
    }

    // 5) scrolled up + steer echo while the assistant is streaming
    {
      const { chat, $chat } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      chat.startAssistantMessage();
      chat.handleEvent({ type: "text_delta", delta: "streaming " + "u".repeat(150) });
      await settle(100);
      await scrollUpTo({ $chat }, 180);
      const topBefore = $chat.scrollTop;
      chat.handleEvent({ type: "user_message", text: "a steer sent from elsewhere" });
      chat.handleEvent({ type: "text_delta", delta: "after steer " + "t".repeat(150) });
      await settle();
      record("scrolled up + steer echo stays put", Math.abs($chat.scrollTop - topBefore) <= 5,
        { before: topBefore, after: $chat.scrollTop, gap: gapOf($chat) });
    }

    // 6) scrolled up + post-turn rebuild: deferred, then applied on return to bottom
    {
      const { chat, $chat, $messages, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 260);
      const topBefore = $chat.scrollTop;
      let reloads = 0;
      const reloadFn = async () => { reloads++; return { history: history(12), start: 0 }; };
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn });
      await settle();
      const held = Math.abs($chat.scrollTop - topBefore) <= 5 && !$btn.classList.contains("hidden") && !$messages.textContent.includes("assistant reply 11") && reloads === 0;
      record("scrolled up + rebuild deferred, place kept", held,
        { before: topBefore, after: $chat.scrollTop, reloads, hasNew: $messages.textContent.includes("assistant reply 11") });
      await scrollToBottom({ $chat });
      record("deferred rebuild applies on return to bottom",
        reloads === 1 && gapOf($chat) <= 60 && $btn.classList.contains("hidden") && $messages.textContent.includes("assistant reply 11"),
        { reloads, gap: gapOf($chat), hasNew: $messages.textContent.includes("assistant reply 11") });
    }

    // 7) session switch / default loadHistory still lands at the bottom
    {
      const { chat, $chat, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(8), 0);
      await settle();
      await scrollUpTo({ $chat }, 0);
      chat.loadHistory(history(8), 0);
      await settle();
      record("default loadHistory (session switch) lands at bottom", gapOf($chat) <= 60 && $btn.classList.contains("hidden"),
        { gap: gapOf($chat), btnHidden: $btn.classList.contains("hidden") });
    }

    // 8) scrolled up inside a LIVE (untagged) turn, then a slid-window rebuild
    {
      const { chat, $chat, $messages, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      chat.startAssistantMessage();
      for (let i = 0; i < 4; i++) { chat.handleEvent({ type: "text_delta", delta: "live reply " + i + " " + "q".repeat(120) }); await settle(60); }
      chat.handleEvent({ type: "done" });
      chat.finishAssistantMessage();
      await settle();
      await scrollUpTo({ $chat }, 500);
      const topBefore = $chat.scrollTop;
      const slid = history(14).slice(2); // window slid: two oldest entries dropped
      chat.loadHistory(slid, 2, { preserveScroll: true, reloadFn: async () => ({ history: slid, start: 2 }) });
      await settle();
      record("scrolled up in live turn + slid rebuild keeps place",
        Math.abs($chat.scrollTop - topBefore) <= 5 && !$btn.classList.contains("hidden"),
        { before: topBefore, after: $chat.scrollTop, btnHidden: $btn.classList.contains("hidden") });
      await scrollToBottom({ $chat });
      const dropped = !$messages.textContent.includes("user message 0 ");
      record("slid window applied after returning to bottom", dropped && gapOf($chat) <= 60,
        { dropped, gap: gapOf($chat) });
    }

    // 9) overlay open while a rebuild fires: engaged reader still lands at bottom
    {
      const { chat, $chat, $scrollBottom: $btn, overlays } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      let open = false;
      const handle = { close: () => { if (!open) return; open = false; overlays.closed(handle); } };
      overlays.open(handle);
      open = true;
      $chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      $chat.scrollTop = 0; // overlay scrolled the shared pane
      $chat.dispatchEvent(new Event("scroll"));
      await settle(200);
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => ({ history: history(12), start: 0 }) });
      await settle(300);
      record("overlay open during rebuild: engaged reader lands at bottom",
        gapOf($chat) <= 60 && $btn.classList.contains("hidden"),
        { gap: gapOf($chat), btnHidden: $btn.classList.contains("hidden") });
    }

    // 10) overlay open while a rebuild fires: disengaged reader keeps place
    {
      const { chat, $chat, $scrollBottom: $btn, overlays } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 180);
      const topBefore = $chat.scrollTop;
      let open = false;
      const handle = { close: () => { if (!open) return; open = false; overlays.closed(handle); } };
      overlays.open(handle);
      open = true;
      $chat.scrollTop = 0;
      $chat.dispatchEvent(new Event("scroll"));
      await settle(200);
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => ({ history: history(12), start: 0 }) });
      await settle(300);
      record("overlay open during rebuild: disengaged reader keeps place",
        Math.abs($chat.scrollTop - topBefore) <= 5 && !$btn.classList.contains("hidden"),
        { before: topBefore, after: $chat.scrollTop, btnHidden: $btn.classList.contains("hidden") });
    }

    // 11) a deferred rebuild is dropped by a session switch (default loadHistory)
    {
      const { chat, $chat } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 200);
      let reloads = 0;
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => { reloads++; return { history: history(12), start: 0 }; } });
      await settle();
      chat.loadHistory(history(8), 0); // session switch supersedes
      await settle();
      await scrollToBottom({ $chat });
      record("session switch discards a deferred rebuild", reloads === 0 && gapOf($chat) <= 60,
        { reloads, gap: gapOf($chat) });
    }

    // 12) hub-style switch: discardPendingRebuild before clearing/loading the new session
    {
      const { chat, $chat, $messages } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 200);
      let oldReloads = 0;
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => { oldReloads++; return { history: history(12), start: 0 }; } });
      await settle();
      chat.discardPendingRebuild(); // switchTo does this first
      $messages.innerHTML = ""; // hub-app clears the old DOM before the new history loads
      $chat.scrollTop = 0;
      $chat.dispatchEvent(new Event("scroll")); // layout-collapse scroll event
      await settle();
      await scrollToBottom({ $chat });
      record("hub switch discards old session's deferred rebuild", oldReloads === 0,
        { oldReloads });
    }

    // 13) flush must not wipe an in-progress streaming assistant bubble; applies after finish
    {
      const { chat, $chat, $messages } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 200);
      let reloads = 0;
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => { reloads++; return { history: history(12), start: 0 }; } });
      await settle();
      chat.addMessage("user", "my next prompt");
      chat.startAssistantMessage();
      chat.handleEvent({ type: "text_delta", delta: "in-progress answer " + "p".repeat(60) });
      await settle(100);
      await scrollToBottom({ $chat });
      const keptLive = reloads === 0 && $messages.textContent.includes("in-progress answer");
      chat.handleEvent({ type: "text_delta", delta: " final word" });
      chat.handleEvent({ type: "done" });
      chat.finishAssistantMessage();
      await settle(300);
      record("mid-turn return to bottom keeps streaming bubble, flush waits for finish",
        keptLive && reloads === 1 && gapOf($chat) <= 60,
        { keptLive, reloads, gap: gapOf($chat), hasFinal: $messages.textContent.includes("final word") });
    }

    // 14) pending rebuild must not flush while an overlay covers the transcript
    {
      const { chat, $chat, overlays } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 200);
      const topBefore = $chat.scrollTop;
      let reloads = 0;
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => { reloads++; return { history: history(12), start: 0 }; } });
      await settle();
      let open = false;
      const handle = { close: () => { if (!open) return; open = false; overlays.closed(handle); } };
      overlays.open(handle);
      open = true;
      // an engagement event while the overlay is open (e.g. forceScrollToBottom)
      $chat.scrollTop = $chat.scrollHeight;
      $chat.dispatchEvent(new Event("scroll"));
      await settle(250);
      const blocked = reloads === 0;
      handle.close();
      await settle();
      await scrollToBottom({ $chat });
      record("overlay blocks deferred flush until closed + at bottom",
        blocked && reloads === 1 && gapOf($chat) <= 60,
        { blocked, reloads, gap: gapOf($chat), topBefore });
    }

    // 15) reader scrolls up again while the reload fetch is in flight: pending is kept and retried
    {
      const { chat, $chat } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      await scrollUpTo({ $chat }, 200);
      let reloads = 0;
      let release = null;
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: () => { reloads++; return new Promise((r) => { release = () => r({ history: history(12), start: 0 }); }); } });
      await settle();
      await scrollToBottom({ $chat }); // triggers flush, fetch in flight
      await settle(100);
      await scrollUpTo({ $chat }, 150); // scrolled away before the fetch resolves
      release();
      await settle(250);
      const stillPending = reloads === 1;
      await scrollToBottom({ $chat });
      await settle(100);
      release();
      await settle(250);
      record("fetch resolving after scroll-away keeps pending and retries",
        stillPending && reloads === 2 && gapOf($chat) <= 60,
        { stillPending, reloads, gap: gapOf($chat) });
    }

    // 16) in-flight load-earlier is invalidated by a flush rebuild (no stale append at the end)
    {
      let releaseEarlier = null;
      const earlierEntries = [
        { id: "old0", role: "user", text: "VERY OLD user " + "o".repeat(40) },
        { id: "old1", role: "assistant", text: "VERY OLD assistant " + "o".repeat(40) },
      ];
      const { chat, $chat, $messages } = window.makeChat({
        loadEarlierFn: () => new Promise((r) => { releaseEarlier = () => r({ history: earlierEntries, start: 0 }); }),
      });
      chat.loadHistory(history(10).map((e, i) => ({ ...e, id: "n" + i })), 10);
      await settle();
      await scrollUpTo({ $chat }, 200);
      let reloads = 0;
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => { reloads++; return { history: history(12), start: 0 }; } });
      await settle();
      const btn = $messages.querySelector(".load-earlier");
      if (btn) btn.click(); // load-earlier in flight
      await settle(50);
      await scrollToBottom({ $chat }); // flush applies while load-earlier awaits
      await settle(200);
      if (releaseEarlier) releaseEarlier();
      await settle(250);
      const kids = [...$messages.children];
      const lastText = kids[kids.length - 1]?.textContent || "";
      record("flush invalidates in-flight load-earlier (no stale append at end)",
        reloads === 1 && !lastText.includes("VERY OLD"),
        { reloads, lastText: lastText.slice(0, 40) });
    }

    // 17) a deferred loadHistory during an in-flight load-earlier must not strand it
    {
      let releaseEarlier = null;
      const earlierEntries = [
        { id: "old0", role: "user", text: "OLDER user " + "o".repeat(40) },
        { id: "old1", role: "assistant", text: "OLDER assistant " + "o".repeat(40) },
      ];
      const { chat, $chat, $messages } = window.makeChat({
        loadEarlierFn: () => new Promise((r) => { releaseEarlier = () => r({ history: earlierEntries, start: 0 }); }),
      });
      chat.loadHistory(history(10).map((e, i) => ({ ...e, id: "n" + i })), 10);
      await settle();
      await scrollUpTo({ $chat }, 0);
      const btn = $messages.querySelector(".load-earlier");
      if (btn) btn.click(); // in flight
      await settle(50);
      // a preserve reload arrives while scrolled up → deferred
      chat.loadHistory(history(12), 0, { preserveScroll: true, reloadFn: async () => ({ history: history(12), start: 0 }) });
      await settle(50);
      if (releaseEarlier) releaseEarlier();
      await settle(250);
      const oldShown = $messages.textContent.includes("OLDER assistant");
      const stuck = [...$messages.querySelectorAll(".load-earlier")].some((b) => b.disabled);
      record("deferred loadHistory does not strand an in-flight load-earlier",
        oldShown && !stuck,
        { oldShown, stuck });
    }

    // 18) wheel-up on a short (non-scrollable) transcript must not stop follow
    {
      const { chat, $chat, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory([{ id: "u0", role: "user", text: "short question" }], 0);
      await settle();
      const scrollable = $chat.scrollHeight > $chat.clientHeight;
      $chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      await settle(150);
      chat.startAssistantMessage();
      for (let i = 0; i < 8; i++) { chat.handleEvent({ type: "text_delta", delta: "long answer " + i + " " + "m".repeat(120) }); await settle(60); }
      chat.handleEvent({ type: "done" });
      chat.finishAssistantMessage();
      await settle();
      record("wheel-up on short transcript still follows growth",
        !scrollable && gapOf($chat) <= 60 && $btn.classList.contains("hidden"),
        { scrollable, gap: gapOf($chat), btnHidden: $btn.classList.contains("hidden") });
    }

    // 19) wheel-up inside a nested scrollable block (long tool result) must not stop follow
    {
      const { chat, $chat, $messages, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      // a scrollable block inside the transcript (long tool result), parked mid-scroll
      const inner = document.createElement("div");
      inner.style.maxHeight = "100px";
      inner.style.overflowY = "auto";
      inner.innerHTML = '<div style="height:400px">long tool result</div>';
      $messages.appendChild(inner);
      inner.scrollTop = 50;
      $messages.parentElement; // noop
      await settle(100);
      $chat.scrollTop = $chat.scrollHeight; // at the bottom before the wheel
      $chat.dispatchEvent(new Event("scroll"));
      await settle(150);
      inner.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      await settle(100);
      inner.scrollTop = 0; // gesture latched on the inner scroller after reaching its top
      inner.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      await settle(150);
      chat.startAssistantMessage();
      chat.handleEvent({ type: "text_delta", delta: "after inner scroll " + "k".repeat(120) });
      await settle(150);
      record("wheel-up on inner scrollable block keeps following",
        gapOf($chat) <= 60 && $btn.classList.contains("hidden"),
        { gap: gapOf($chat), btnHidden: $btn.classList.contains("hidden"), innerTop: inner.scrollTop });
    }

    // 20) layout shift at the bottom (composer resize / append) must not disengage follow
    {
      const { chat, $chat, $scrollBottom: $btn } = window.makeChat();
      chat.loadHistory(history(10), 0);
      await settle();
      const before = await pageStateGap($chat);
      $chat.style.height = "300px"; // composer grew -> transcript viewport shrank
      const shifted = await pageStateGap($chat);
      // the browser fires a real scroll event when the pane adjusts; observed live
      // as a small scrollTop increase on composer resize + append (still within tolerance)
      $chat.scrollTop = $chat.scrollTop + 10;
      await settle(150);
      const engagedAfterShift = $btn.classList.contains("hidden");
      chat.addMessage("user", "my next prompt");
      chat.startAssistantMessage();
      chat.handleEvent({ type: "text_delta", delta: "answer " + "a".repeat(400) });
      await settle(250);
      const after = await pageStateGap($chat);
      record("layout shift at bottom keeps following",
        before.gap <= 10 && shifted.gap > 60 && engagedAfterShift && after.gap <= 30 && $btn.classList.contains("hidden"),
        { beforeGap: before.gap, shiftedGap: shifted.gap, engagedAfterShift, afterGap: after.gap, btnHidden: $btn.classList.contains("hidden") });
    }

    return results;
  `);

  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}  ${JSON.stringify(r.detail)}`);
  const failed = results.filter((r) => !r.pass);
  console.log(`\nVERDICT: ${failed.length === 0 ? "PASS" : "FAIL"} (${results.length - failed.length}/${results.length} scenarios)`);
  server.close();
  return failed.length === 0;
}

function cleanup() {
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  try { if (profile) rmSync(profile, { recursive: true, force: true }); } catch {}
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { cleanup(); process.exit(130); });

main().then((ok) => { cleanup(); process.exit(ok ? 0 : 1); }).catch((e) => { console.error("[repro] ERROR", e); cleanup(); process.exit(1); });
