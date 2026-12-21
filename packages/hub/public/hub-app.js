/**
 * pi hub — SPA shell.
 *
 * Reuses the shared components (chat / flow / input / api) unchanged. The
 * only hub-specific piece is addressing: every session's API lives behind
 * `/s/<sessionId>/api/...` on the hub, so we hand the components a
 * session-scoped fetch that rewrites `/api/*` to that prefix.
 *
 * Switching sessions happens in-page (no navigation), so the page and any
 * open SSE survive — which is what lets notifications fire for a session
 * whose tab you've since switched away from.
 */

import { abortAgent, attachStream, clientLog, getCommands, getFile, getHistory, getModels, getStatus, getSubagentMessages, getTree, HISTORY_PAGE_SIZE, killSession, navigateTree, pollUntil, reloadSession, renameSession, sendPromptStream, setModel, statFiles, steerAgent } from "/api.js";
import { createChat } from "/chat.js";
import { createCommandsView } from "/commands.js";
import { createCronPanel } from "/cron-panel.js";
import { doInit, doModelCommand, doSendPrompt, doStop, parseModelCommand, parseResumeCommand } from "/flow.js";
import { addGroup, bucketByAge, decideStreamReconcile, displayLayout, moveToGroup, pinSession, removeGroup, renameGroup, setGroupCollapsed, unpinSession } from "/hub-state-logic.js";
import { createInput } from "/input.js";
import { createMobileNav } from "/mobile-nav.js";
import { createModelView } from "/model-view.js";
import { createOverlayManager } from "/overlay-manager.js";
import { historyRevDecision, INTERRUPTED_PROBE_LIMIT, isTranscriptInterrupted } from "/parsers.js";
import { pendingCaption, pendingDrainIndex } from "/pending-steers.js";
import { initResize } from "/resize.js";
import { createStore } from "/store.js";
import { createTreeView } from "/tree-view.js";
import { formatStats } from "/utils.js";

(function () {
  const $app = document.getElementById("app");
  const $messages = document.getElementById("messages");
  const $chat = document.getElementById("chat");
  const $scrollBottom = document.getElementById("scroll-bottom");
  const $input = document.getElementById("message-input");
  const $sendBtn = document.getElementById("send-btn");
  const $busyIndicator = document.getElementById("busy-indicator");
  const $portDisplay = document.getElementById("port-display");
  const $pidDisplay = document.getElementById("pid-display");
  const $cwdDisplay = document.getElementById("cwd-display");
  const $sessionName = document.getElementById("session-name");
  const $statsDisplay = document.getElementById("stats-display");
  const $sessionsList = document.getElementById("sessions-list");
  const $refreshSessions = document.getElementById("refresh-sessions");
  const $commandsList = document.getElementById("commands-list");
  const $commandsCount = document.getElementById("commands-count");
  const $commandsTitle = document.getElementById("commands-title");

  // View state lives in a tiny reactive store. Mutate via setState(); one
  // subscriber syncs the aliases below and re-renders the sidebar + queue.
  // Reads still use the aliases. EVERY write to sessions/activeSessionId/hubState
  // MUST go through setState — a direct assignment would desync the store.
  const view = createStore({ sessions: [], activeSessionId: null, hubState: { items: [], pinned: [] } });
  let sessions = view.get().sessions;
  let activeSessionId = view.get().activeSessionId;
  let hubState = view.get().hubState; // interleaved sidebar layout (sessions + groups)
  function setState(patch) { view.set(patch); }
  view.subscribe((s) => {
    sessions = s.sessions;
    activeSessionId = s.activeSessionId;
    hubState = s.hubState;
    renderSessions();
    renderQueue();
  });
  // Optimistic pending list per session (control state, not the store):
  // sessionId -> [{ seq, text, kind }], kind "steer" | "followUp". Added on
  // send and removed when its own user_message echo arrives (= pi injected it
  // → it's now a transcript bubble). pi exposes no readable queue to
  // extensions, so this is the only source
  // for "messages waiting to be injected". No persistence; cleared on session
  // gone. Survives switching away (per-session), so returning shows what's left.
  const pendingSteers = new Map();
  let pendingSteerSeq = 0;
  let activeAttach = null; // AbortController for the active session's attach SSE (control handle, not view state)
  let draggingSid = null; // sessionId being dragged (suppresses re-render mid-drag)
  let openMenu = null; // open session context menu element (right-click)
  let attachingActive = false; // guard: an auto-attach to the active session is in flight
  let activeStreaming = false; // a live stream is feeding the active header (so the poll must not override it)
  let streamStuckTicks = 0; // consecutive polls where we think we're streaming but the bridge is idle
  let activePromptAbort = null; // AbortController for the active session's outgoing /api/prompt stream
  let lastHistoryRev = { id: null, rev: null }; // historyRev last rendered for the active session

  let toolsExpanded = localStorage.getItem("pi-hub-tools-expanded") === "true";
  // Per-type default expansion: which node types (tool name, or "thinking")
  // start expanded. Default: edits open, everything else collapsed.
  function loadNodePrefs() {
    try { const raw = localStorage.getItem("pi-hub-node-expand"); if (raw) return JSON.parse(raw) || {}; } catch {}
    return { edit: true };
  }
  let nodePrefs = loadNodePrefs();
  const overlays = createOverlayManager({ $chat, $messages });

  const chat = createChat({
    $messages, $chat, $scrollBottom, isToolsExpanded: () => toolsExpanded,
    // Per-type pref wins when set; otherwise fall back to the global
    // expand-all state so new bubbles inherit "全部展開/收合".
    isNodeExpanded: (type) => (type in nodePrefs ? !!nodePrefs[type] : toolsExpanded),
    getFileContentFn: (path) => getFile(path, scopedFetch(activeSessionId)),
    statFilesFn: (paths) => statFiles(paths, scopedFetch(activeSessionId)),
    getSubagentMessagesFn: (toolCallId, index) => getSubagentMessages(toolCallId, index, scopedFetch(activeSessionId)),
    // Route client diagnostics (render errors, scroll-follow transitions) to
    // the active session's bridge.log — the hub proxies /api/* per session.
    logFn: (level, message, data) => clientLog(level, message, data, scopedFetch(activeSessionId)),
    overlays,
    // chat drops the result if the transcript was replaced (session switch) mid-fetch.
    loadEarlierFn: (before) => getHistory(scopedFetch(activeSessionId), { limit: HISTORY_PAGE_SIZE, before, align: "turn" }),
  });
  // Render loads fetch only the latest turn-aligned page.
  const getHistoryPage = (f) => getHistory(f, { limit: HISTORY_PAGE_SIZE, align: "turn" });
  let treeNavStartedAt = 0;
  const treeView = createTreeView({
    $chat,
    overlays,
    getTreeFn: () => getTree(scopedFetch(activeSessionId)),
    navigateFn: (targetId) => {
      treeNavStartedAt = Date.now();
      return navigateTree(targetId, scopedFetch(activeSessionId));
    },
    isBusyFn: () => {
      const active = sessions.find((s) => s.sessionId === activeSessionId);
      return activeStreaming || !!active?.busy;
    },
    onNavigated: async (result) => {
      const id = activeSessionId;
      // A real switch reloads the session (new process, same port + session
      // id) — wait for the respawned bridge before fetching the new branch.
      if (result?.reload) {
        await pollUntil(async () => {
          const s = await getStatus(scopedFetch(id));
          return s.startedAt > treeNavStartedAt ? s : false;
        }, 1000, 20);
        // The reload gap can trip the poll self-heal (session vanishes from
        // the list → active cleared → re-selected via switchTo). Wait for the
        // selection to settle back on this session, then let switchTo's own
        // in-flight history load land before rendering over it.
        await pollUntil(async () => activeSessionId === id, 500, 30);
        if (activeSessionId !== id) return;
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (id !== activeSessionId) return;
      try {
        const data = await getHistoryPage(scopedFetch(id));
        if (id !== activeSessionId) return;
        chat.loadHistory(data.history || [], data.start);
        chat.addMessage("system", "Switched branch");
        updateHeader(await getStatus(scopedFetch(id)));
      } catch {
        // Best effort — the next poll refreshes
      }
    },
  });
  document.getElementById("tree-btn")?.addEventListener("click", () => {
    if (activeSessionId) treeView.toggle();
  });

  const modelView = createModelView({
    $chat,
    overlays,
    getModelsFn: () => getModels(scopedFetch(activeSessionId)),
    setModelFn: (provider, modelId) => setModel(provider, modelId, scopedFetch(activeSessionId)),
    onSwitched: async (m) => {
      const id = activeSessionId;
      chat.addMessage("system", `Model switched to ${m.provider}/${m.id}`);
      try {
        const status = await getStatus(scopedFetch(id));
        if (id === activeSessionId) updateHeader(status);
      } catch {
        // Best effort
      }
    },
  });

  const mobileNav = createMobileNav({ $app });

  // Desktop only: draggable sessions/cron sidebar (no-op on mobile, <=700px).
  initResize({ $sidebar: document.getElementById("sidebar-left"), $handle: document.getElementById("sidebar-resize"), defaultWidth: 383 });

  // Expand/collapse all tool + thinking blocks (persisted).
  const $expandToolsBtn = document.getElementById("expand-tools-btn");
  function setExpandButtonState(expanded) {
    toolsExpanded = expanded;
    localStorage.setItem("pi-hub-tools-expanded", String(expanded));
    if ($expandToolsBtn) {
      $expandToolsBtn.textContent = expanded ? "▲" : "▼";
      $expandToolsBtn.title = expanded ? "Collapse all tool/thinking blocks" : "Expand all tool/thinking blocks";
    }
  }
  setExpandButtonState(toolsExpanded); // reflect the persisted state on load
  $expandToolsBtn?.addEventListener("click", () => {
    const open = !toolsExpanded;
    // Rewrite present per-type prefs so a lingering explicit pref (e.g. edit:true)
    // doesn't reopen a new bubble right after a "collapse all".
    for (const type of chat.getPresentNodeTypes()) nodePrefs[type] = open;
    saveNodePrefs();
    if (open) chat.expandAllTools();
    else chat.collapseAllTools();
    setExpandButtonState(open);
  });

  // Per-type default-expand preferences (⚙ dropdown of the node types in view).
  const $nodePrefsBtn = document.getElementById("node-prefs-btn");
  let $nodePrefsMenu = null;
  function saveNodePrefs() { try { localStorage.setItem("pi-hub-node-expand", JSON.stringify(nodePrefs)); } catch {} }
  function closeNodePrefsMenu() {
    if (!$nodePrefsMenu) return;
    $nodePrefsMenu.remove();
    $nodePrefsMenu = null;
    document.removeEventListener("click", onNodePrefsOutside, true);
  }
  function onNodePrefsOutside(e) {
    if ($nodePrefsMenu && !$nodePrefsMenu.contains(e.target) && e.target !== $nodePrefsBtn) closeNodePrefsMenu();
  }
  function openNodePrefsMenu() {
    const menu = document.createElement("div");
    menu.className = "node-prefs-menu";
    const title = document.createElement("div");
    title.className = "node-prefs-title";
    title.textContent = "Expand by default";
    menu.appendChild(title);
    const types = chat.getPresentNodeTypes();
    if (types.length === 0) {
      const empty = document.createElement("div");
      empty.className = "node-prefs-empty";
      empty.textContent = "no blocks in view yet";
      menu.appendChild(empty);
    }
    for (const type of types) {
      const row = document.createElement("label");
      row.className = "node-prefs-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!nodePrefs[type];
      cb.addEventListener("change", () => {
        nodePrefs[type] = cb.checked;
        saveNodePrefs();
        chat.setTypeExpanded(type, cb.checked);
      });
      const span = document.createElement("span");
      span.textContent = type;
      row.appendChild(cb);
      row.appendChild(span);
      menu.appendChild(row);
    }
    const r = $nodePrefsBtn.getBoundingClientRect();
    menu.style.position = "fixed";
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.right = `${window.innerWidth - r.right}px`;
    document.body.appendChild(menu);
    $nodePrefsMenu = menu;
    setTimeout(() => document.addEventListener("click", onNodePrefsOutside, true), 0);
  }
  $nodePrefsBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if ($nodePrefsMenu) closeNodePrefsMenu();
    else openNodePrefsMenu();
  });

  // Kept for the input's "/" command filtering; commands load per active
  // session (the hub has no aggregated /api/commands endpoint).
  const commandsView = createCommandsView({
    $list: $commandsList, $count: $commandsCount, $title: $commandsTitle,
    onSelect: (cmd) => input.selectCommand(cmd),
    // Commands are per-session — load them from the active session's bridge,
    // then prepend hub-only commands the bridge can't know about (/resume
    // targets a different session; a single bridge only knows its own).
    getCommandsFn: async () => {
      const base = activeSessionId ? await getCommands(scopedFetch(activeSessionId)) : { commands: [] };
      const hubCommands = [{ name: "resume", description: "Switch to or resume a session by id (/resume <id>)", source: "builtin" }];
      return { commands: [...hubCommands, ...(base.commands || [])] };
    },
  });
  const input = createInput({
    $input, $sendBtn, commandsView, mobileNav,
    onSend: handleSend, onSelectCommand: () => {}, onStop: handleStop,
    allowQueueWhileStreaming: true,
    // Resolve the active session at paste time — the input is created once,
    // but the upload must land on whichever session is being viewed.
    fetchFn: (url, init) => scopedFetch(activeSessionId)(url, init),
  });

  // ── Session-scoped addressing ──

  function scopedFetch(sessionId, signal) {
    return (url, init) => {
      const u = typeof url === "string" && url.startsWith("/api/") ? `/s/${encodeURIComponent(sessionId)}${url}` : url;
      return fetch(u, signal ? { ...init, signal } : init);
    };
  }

  function activeName() {
    const s = sessions.find((x) => x.sessionId === activeSessionId);
    return s?.sessionName || s?.sessionId?.slice(0, 8) || "session";
  }

  // ── Header / busy ──

  // When idle, if the active session's transcript ends mid-turn (agent stopped
  // without a final answer — e.g. the model dropped), show "interrupted" so it's
  // clear nothing is still running and there's nothing to wait for.
  let activeInterrupted = false;
  function setBusy(busy) {
    const state = busy ? "busy" : activeInterrupted ? "interrupted" : "idle";
    $busyIndicator.textContent = state;
    $busyIndicator.className = `status ${state}`;
    $busyIndicator.title = state === "interrupted" ? "The last turn ended without finishing — nothing is running." : "";
  }

  function updateHeader(status) {
    if (!status) return;
    if (status.port) $portDisplay.textContent = `:${status.port}`;
    if (status.pid) $pidDisplay.textContent = `pid:${status.pid}`;
    if (status.cwd) {
      const parts = status.cwd.split("/");
      $cwdDisplay.textContent = parts[parts.length - 1] || status.cwd;
      $cwdDisplay.title = status.cwd;
    }
    if (status.sessionName) $sessionName.textContent = status.sessionName;
    else if (status.sessionId) $sessionName.textContent = status.sessionId.slice(0, 8);
    if (status.usage && status.context) $statsDisplay.textContent = formatStats(status);
  }

  // ── Notifications (fire unless the page is both visible and focused) ──

  const originalTitle = document.title;
  let titleAlertActive = false;

  // Raw notification — no focus gate. Used for background sessions: if a
  // session you're NOT viewing finishes, notify regardless of window focus.
  function fireNotification(name) {
    const permission = "Notification" in window ? Notification.permission : "unsupported";
    if (permission === "granted") {
      const n = new Notification("Agent done", { body: name, tag: name });
      n.onclick = () => { window.focus(); n.close(); };
    } else {
      titleAlertActive = true;
      document.title = `[done] ${originalTitle}`;
    }
  }

  // Active session: only notify when you're not actually looking at it
  // (window hidden or unfocused). If you're staring at it, no need.
  function notifyActiveDone(name) {
    if (!document.hidden && document.hasFocus()) return;
    fireNotification(name);
  }
  // The one place "unread" is cleared: the active session counts as seen only
  // while the page is visible and focused (same gate as notifyActiveDone), so a
  // turn that ends while you're away stays highlighted until you come back.
  function syncSeen() {
    if (document.hidden || !document.hasFocus()) return;
    const a = sessions.find((s) => s.sessionId === activeSessionId);
    if (!a?.unread) return;
    setState({ sessions: sessions.map((s) => (s === a ? { ...s, unread: false } : s)) });
    fetch("/api/mark-seen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: a.sessionId }) }).catch(() => {});
  }
  function clearTitleAlert() {
    if (titleAlertActive) { titleAlertActive = false; document.title = originalTitle; }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { clearTitleAlert(); syncSeen(); } });
  window.addEventListener("focus", () => { clearTitleAlert(); syncSeen(); });
  if ("Notification" in window && Notification.permission === "default") {
    const req = () => { Notification.requestPermission(); document.removeEventListener("click", req); };
    document.addEventListener("click", req);
  }

  // ── Stream event handler (bound to the session it was created for) ──

  function makeStreamHandler(sessionId) {
    // agent_start count for this streaming episode. A single user prompt can
    // span multiple agent loops (auto-retry, post-compaction, queued chain);
    // each loop opens its own bubble below, and only the post-done history
    // reload merges them back into one canonical bubble.
    let loopStarts = 0;
    let steerSeen = false;
    return (event) => {
      if (sessionId !== activeSessionId) return; // stale stream after a switch
      // A user_message echo means pi injected a steer (or the opening prompt) —
      // drop the matching optimistic pending-steer chip. Harmless for the
      // opening prompt (no pending entry matches). Runs on both live and replay.
      if (event.type === "user_message" && typeof event.text === "string") {
        // `replayed` is set by the bridge on buffer-replay events: those include
        // steers already drained live, so they only drain on an exact match.
        removePendingSteerOnEcho(sessionId, event.text, event.replayed === true);
        // A user_message arriving while an assistant message is active is a
        // mid-turn steer (the opening prompt's arrives before any assistant).
        // A steer ends the current assistant sub-message and starts a new one,
        // so a late-joiner's loadHistory returns persisted sub-messages that the
        // buffer replay ALSO re-delivers → double-render. Flag it so the
        // post-done canonical reload runs (same remedy as a multi-loop turn).
        if (chat.hasActiveMessage()) steerSeen = true;
      }
      // user_message precedes agent_start in the replay — it must not trigger
      // the lazy assistant-bubble open, or the user bubble lands below it.
      if (event.type === "agent_start" || (!chat.hasActiveMessage() && event.type !== "done" && event.type !== "error" && event.type !== "user_message")) {
        if (event.type === "agent_start") loopStarts++;
        chat.startAssistantMessage();
      }
      if (event.type === "done" || event.type === "error") {
        chat.handleEvent(event);
        chat.finishAssistantMessage();
        input.setStreaming(false);
        setBusy(false);
        activeStreaming = false;
        if (event.type === "done") {
          // Adopt the revision only when this stream saw the whole turn (a late
          // attach starts at a later loop and must let the poll reload).
          if (typeof event.historyRev === "number" && event.loopCount === loopStarts && lastHistoryRev.id === sessionId && lastHistoryRev.rev === event.prevHistoryRev) lastHistoryRev = { id: sessionId, rev: event.historyRev };
          notifyActiveDone(activeName());
          if (loopStarts > 1 || steerSeen) {
            // Multi-loop turn OR a steer split the stream: the live DOM may
            // double up (loadHistory + replay both cover the steer's persisted
            // sub-messages). Rebuild from the canonical history.
            getHistoryPage(scopedFetch(sessionId)).then((data) => {
              if (sessionId === activeSessionId && data.history?.length) {
                chat.loadHistory(data.history, data.start, { preserveScroll: true, reloadFn: () => getHistoryPage(scopedFetch(sessionId)) });
                activeInterrupted = isTranscriptInterrupted(data.history);
              }
            }).catch(() => {});
          } else {
            // Single-loop turn: the live render already has the whole turn
            // (attach replays the buffer from agent_start) and the file chips
            // are on the bubble (finishAssistantMessage). Don't rebuild the
            // transcript DOM — just refetch history to recompute the
            // interrupted pill (done also fires for an aborted turn).
            refreshActiveInterrupted(sessionId);
          }
        }
      } else {
        activeStreaming = true;
        chat.handleEvent(event);
      }
    };
  }

  // ── Session switching (in-page) ──

  async function switchTo(sessionId) {
    if (activeAttach) { activeAttach.abort(); activeAttach = null; }
    // Release any outgoing prompt stream we were holding on the session we're
    // leaving — the bridge fans out to any number of viewers, but there's no
    // point keeping a feed nobody renders. The turn keeps running on the
    // bridge; switching back re-attaches and replays the buffer.
    if (activePromptAbort) { activePromptAbort.abort(); activePromptAbort = null; }
    activeStreaming = false;
    streamStuckTicks = 0;
    activeInterrupted = false; // recomputed once this session's history loads
    chat.discardPendingRebuild(); // an old session's deferred rebuild must not land here
    overlays.closeAll(); // overlays are per-session; never show the old session's
    chat.clearWatched(); // watched files are per-session; drop the previous session's
    setState({ activeSessionId: sessionId }); // → renders sidebar + queue
    syncSeen();
    try { localStorage.setItem("pi-hub-active-session", sessionId); } catch {}
    $messages.innerHTML = "";
    setBusy(false);
    input.setStreaming(false);

    const attach = new AbortController();
    activeAttach = attach;
    const f = scopedFetch(sessionId);
    const attachF = scopedFetch(sessionId, attach.signal);
    // doInit applies busy to the pill only after a second status; until then
    // the history render would show a running turn as "interrupted".
    let firstBusy = null;

    await doInit({
      getStatusFn: () => getStatus(f),
      getHistoryFn: () => getHistoryPage(f),
      loadCommandsFn: () => commandsView.load(),
      loadSessionsFn: () => {},
      loadHistoryFn: (history, start) => {
        if (sessionId !== activeSessionId) return;
        chat.loadHistory(history, start);
        activeInterrupted = isTranscriptInterrupted(history);
        if (!activeStreaming) setBusy(!!firstBusy); // refresh the pill (busy, else idle vs interrupted)
      },
      autoResizeFn: () => input.autoResize(),
      onStatusFn: (status) => {
        if (firstBusy === null) firstBusy = !!status?.busy;
        if (sessionId === activeSessionId) updateHeader(status);
      },
      attachStreamFn: (onEvent) => attachStream(onEvent, attachF),
      onStreamEventFn: makeStreamHandler(sessionId),
      setBusyFn: (b) => { if (sessionId === activeSessionId) { setBusy(b); activeStreaming = b; } },
      setStreamingFn: (s) => { if (sessionId === activeSessionId) input.setStreaming(s); },
    });

    // If we couldn't attach (e.g. the turn is owned by another client's prompt
    // stream on this session), the header would otherwise show a false idle.
    // Fall back to the polled busy state so it matches the sidebar; the poll in
    // loadSessions keeps it in sync and clears it when the turn ends.
    if (!activeStreaming && sessionId === activeSessionId) {
      const s = sessions.find((x) => x.sessionId === sessionId);
      if (s && s.busy != null) setBusy(!!s.busy);
    }
  }

  // ── Send / stop (active session) ──

  // doSendPrompt drives the shared chat/input directly and isn't session-aware,
  // so wrap them to no-op once we've switched away — otherwise a prompt stream
  // aborted on switch (or finishing in the background) would splatter its
  // cleanup (error bubble, old-session history reload) onto the session we
  // switched to.
  function guardedFor(id) {
    const g = (fn) => (...a) => { if (id === activeSessionId) return fn(...a); };
    return {
      chat: {
        addMessage: g((...a) => chat.addMessage(...a)),
        startAssistantMessage: g((...a) => chat.startAssistantMessage(...a)),
        finishAssistantMessage: g((...a) => chat.finishAssistantMessage(...a)),
        handleEvent: g((...a) => chat.handleEvent(...a)),
        showError: g((...a) => chat.showError(...a)),
        loadHistory: g((...a) => chat.loadHistory(...a)),
      },
      input: { setStreaming: g((s) => input.setStreaming(s)) },
    };
  }

  // Recompute the interrupted hint from the current transcript. Turn-end paths
  // that don't reload history through switchTo/attach (a live send, an abort)
  // call this so the pill reflects a cut-off turn.
  async function refreshActiveInterrupted(id) {
    try {
      // Only the last non-banner entry decides "interrupted" — don't pull the transcript.
      // A banner can follow the turn (an aborted run gets a grey one), so look past trailing banners.
      const data = await getHistory(scopedFetch(id), { limit: INTERRUPTED_PROBE_LIMIT });
      if (id !== activeSessionId) return;
      activeInterrupted = isTranscriptInterrupted(data.history || []);
      if (!activeStreaming) setBusy(false);
    } catch {}
  }

  // Tear down a stuck/aborted live stream and reconcile the pill to the
  // authoritative state. Used by the poll self-heal and by an explicit stop, so
  // the header can leave "busy" even when the bridge never sends a terminal SSE
  // event for the turn (agent disconnected mid-turn).
  function releaseActiveStream() {
    if (activeAttach) { activeAttach.abort(); activeAttach = null; }
    if (activePromptAbort) { activePromptAbort.abort(); activePromptAbort = null; }
    activeStreaming = false;
    streamStuckTicks = 0;
    if (chat.hasActiveMessage()) chat.finishAssistantMessage();
    input.setStreaming(false);
  }

  function healStuckStream() {
    const id = activeSessionId;
    releaseActiveStream();
    refreshActiveInterrupted(id);
  }

  async function handleSend(text, { followUp = false } = {}) {
    if (!activeSessionId) return;
    const id = activeSessionId;
    if (text.trim() === "/tree") {
      treeView.open();
      return;
    }
    // /resume <id> — switch to (or resume a stopped) session by id. Hub-only:
    // reuses handleNew, which switches if already open or spawns --session <id>
    // otherwise. The current session's streams are torn down by switchTo.
    const resumeCmd = parseResumeCommand(text);
    if (resumeCmd) {
      handleNew(resumeCmd.id);
      return;
    }
    // /model executes immediately (never queued — it targets the next turn,
    // and a queued copy would dispatch to the agent as a plain message).
    const modelCmd = parseModelCommand(text);
    if (modelCmd && modelCmd.arg === "") {
      modelView.open();
      return;
    }
    if (modelCmd) {
      const f = scopedFetch(id);
      const guard = guardedFor(id);
      await doModelCommand({
        text,
        arg: modelCmd.arg,
        chat: guard.chat,
        getModelsFn: () => getModels(f),
        setModelFn: (provider, modelId) => setModel(provider, modelId, f),
        getStatusFn: () => getStatus(f),
        onStatusUpdateFn: (status) => { if (id === activeSessionId) updateHeader(status); },
      });
      return;
    }
    const active = sessions.find((s) => s.sessionId === id);
    // Busy → STEER: inject into the running turn (delivered after the current
    // tool calls, before the next LLM call) instead of waiting for turn-end. pi
    // holds its own steering queue and drains one-at-a-time, so multiple sends
    // all land in this turn in order. We don't render the bubble here — the
    // bridge echoes it back as a user_message on our live stream (prompt or
    // attach), so rendering has one owner and the DOM order matches a later
    // history reload. The "waiting to be injected" list is tracked optimistically
    // (addPendingSteer now, removed on echo) since pi exposes no readable queue.
    // Option/Cmd/Ctrl+Enter queues a pi follow-up instead (delivered when the
    // agent would stop), through the same endpoint and echo.
    if (activeStreaming || active?.busy) {
      const kind = followUp ? "followUp" : "steer";
      addPendingSteer(id, text, kind);
      try {
        await steerAgent(text, scopedFetch(id), kind);
      } catch (err) {
        removePendingSteerByText(id, text, kind); // send failed → it never entered pi's queue
        alert(`${followUp ? "Follow-up" : "Steer"} failed: ${err.message}`);
      }
      return;
    }
    const f = scopedFetch(id);
    const promptAbort = new AbortController();
    if (activePromptAbort) activePromptAbort.abort();
    activePromptAbort = promptAbort;
    const streamFetch = scopedFetch(id, promptAbort.signal);
    const guard = guardedFor(id);
    const result = await doSendPrompt({
      text, chat: guard.chat, input: guard.input,
      setBusyFn: (b) => { if (id === activeSessionId) { setBusy(b); activeStreaming = b; } },
      // A steer sent while this prompt is still streaming echoes back on THIS
      // stream (not makeStreamHandler), so drain its pending chip here too.
      sendPromptStreamFn: (msg, onEvent) => sendPromptStream(msg, (event) => {
        if (event.type === "user_message" && typeof event.text === "string") removePendingSteerOnEcho(id, event.text);
        if (event.type === "done" && typeof event.historyRev === "number" && lastHistoryRev.id === id && lastHistoryRev.rev === event.prevHistoryRev) lastHistoryRev = { id, rev: event.historyRev };
        onEvent(event);
      }, streamFetch),
      getHistoryFn: () => getHistoryPage(f),
      getStatusFn: () => getStatus(f),
      onCompleteFn: () => notifyActiveDone(activeName()),
      onStatusUpdateFn: (status) => { if (id === activeSessionId) updateHeader(status); },
    });
    if (activePromptAbort === promptAbort) activePromptAbort = null;
    if (result && !result.completed && id === activeSessionId) {
      // Dropped stream. Reattach only if the bridge says the turn is still
      // running — otherwise (stopped, or ended-while-hung) reattaching would
      // re-open a dead SSE and re-freeze the pill on "busy".
      const still = sessions.find((s) => s.sessionId === id);
      if (still?.busy) {
        const attach = new AbortController();
        if (activeAttach) activeAttach.abort();
        activeAttach = attach;
        attachStream(makeStreamHandler(id), scopedFetch(id, attach.signal)).catch(() => {});
      }
    }
    refreshActiveInterrupted(id);
  }

  async function handleStop() {
    if (!activeSessionId) return;
    const id = activeSessionId;
    await doStop({ chat, abortFn: () => abortAgent(scopedFetch(id)) });
    // Force-release the stream so the pill leaves "busy" immediately, even if
    // the bridge never delivers a terminal event for the aborted turn.
    releaseActiveStream();
    refreshActiveInterrupted(id);
  }

  // ── Session sidebar ──

  // Display order is derived from activity (newest first); see displayLayout.
  const sidebarActivity = () => new Map(sessions.map((s) => [s.sessionId, s.lastActiveAt ?? 0]));
  function sidebarLayout() {
    return displayLayout(hubState, sessions.map((s) => s.sessionId), sidebarActivity());
  }

  // First live session in display order (for auto-selecting on load): the
  // Pinned section renders above the layout, so a live pin wins in pin order.
  function firstLiveSessionId() {
    const live = new Set(sessions.map((s) => s.sessionId));
    const pinned = (hubState.pinned ?? []).find((id) => live.has(id));
    if (pinned) return pinned;
    for (const it of sidebarLayout()) {
      if (it.type === "session") return it.id;
      if (it.type === "group" && it.members.length) return it.members[0];
    }
    return sessions[0]?.sessionId;
  }

  function makeSessionEl(s, { pinned = false } = {}) {
    const el = document.createElement("div");
    el.className = "session-item";
    el.draggable = !pinned;
    el.dataset.sid = s.sessionId;
    if (s.sessionId === activeSessionId) el.classList.add("current");
    const name = s.sessionName || s.sessionId?.slice(0, 8) || "unknown";
    el.title = name;
    el.innerHTML = `<div class="session-item-row"><div class="session-item-info"><div class="item-name"></div></div><button class="qr-btn" title="Reload session">&#10227;</button><button class="close-btn" title="Close session">&times;</button></div><div class="item-meta"></div>`;
    const nameEl = el.querySelector(".item-name");
    nameEl.textContent = name;
    nameEl.title = "Double-click to rename";
    nameEl.addEventListener("dblclick", (e) => { e.stopPropagation(); handleRename(s); });
    const pn = pendingSteers.get(s.sessionId)?.length || 0;
    let meta = `:${s.port}`;
    if (s.busy) meta += " · busy";
    else if (s.unread) meta += " · done";
    if (pn) meta += ` · ${pn} pending`;
    if (s.waiting > 0) meta += ` · ${s.waiting} waiting`;
    if (s.ended > 0) meta += ` · ${s.ended} ended`;
    const metaEl = el.querySelector(".item-meta");
    metaEl.textContent = meta;
    if (s.wakes?.length) {
      metaEl.title = s.wakes
        .map((w) => `${w.message} | ${w.lost ? "lost: not running, killed or crashed" : w.status} | due ${new Date(w.dueAt).toLocaleString()} | notify ${w.notify}`)
        .join("\n");
    }
    if (s.busy) el.classList.add("session-busy");
    if (s.unread) el.classList.add("session-unread");
    if (s.waiting > 0) el.classList.add("session-waiting");
    el.querySelector(".qr-btn").addEventListener("click", (e) => { e.stopPropagation(); handleReload(s); });
    el.querySelector(".close-btn").addEventListener("click", (e) => { e.stopPropagation(); handleClose(s); });
    el.addEventListener("click", () => {
      if (s.sessionId !== activeSessionId) switchTo(s.sessionId);
      mobileNav.switchView("chat"); // no-op on desktop; mobile shows one panel at a time
    });
    el.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); showSessionMenu(s, e.clientX, e.clientY); });
    // A pinned row sits outside its group in the DOM, so a drag ending there
    // would read as "ungrouped" in commitMembership and drop the membership.
    if (pinned) return el;
    el.addEventListener("dragstart", (e) => { e.stopPropagation(); draggingSid = s.sessionId; el.classList.add("dragging"); });
    el.addEventListener("dragend", () => {
      el.classList.remove("dragging");
      draggingSid = null;
      commitMembership(s.sessionId);
    });
    return el;
  }

  // After a drag, the DOM tells us which group (if any) the session landed in.
  // Order is derived from activity, so only membership is persisted. A drag
  // that ended where it started changes nothing and persists nothing.
  function commitMembership(sid) {
    const el = $sessionsList.querySelector(`.session-item[data-sid="${CSS.escape(sid)}"]`);
    const gid = el?.closest(".group")?.dataset.gid ?? null;
    const cur = hubState.items.find((it) => it.type === "group" && it.members.includes(sid))?.id ?? null;
    if (gid === cur) { renderSessions(); return; }
    setState({ hubState: moveToGroup(hubState, sid, gid) });
    persistHubState();
  }

  function makeGroupEl(g) {
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const wrap = document.createElement("div");
    wrap.className = `group${g.collapsed ? " collapsed" : ""}`;
    wrap.dataset.gid = g.id;

    const header = document.createElement("div");
    header.className = "group-header";
    header.innerHTML = `<span class="group-toggle">${g.collapsed ? "▸" : "▾"}</span><span class="group-name"></span><span class="group-count"></span><button class="group-del" title="Delete group">&times;</button>`;
    header.querySelector(".group-name").textContent = g.name;
    header.querySelector(".group-count").textContent = g.members.length;
    header.addEventListener("click", (e) => {
      if (e.target.closest(".group-del") || e.target.closest(".group-name")) return;
      setState({ hubState: setGroupCollapsed(hubState, g.id, !g.collapsed) });
      persistHubState();
    });
    header.querySelector(".group-name").addEventListener("dblclick", (e) => {
      e.stopPropagation();
      const name = prompt("Rename group:", g.name);
      if (name?.trim()) { setState({ hubState: renameGroup(hubState, g.id, name.trim()) }); persistHubState(); }
    });
    header.querySelector(".group-del").addEventListener("click", (e) => {
      e.stopPropagation();
      if (!confirm(`Delete group "${g.name}"? Sessions stay, just ungrouped.`)) return;
      setState({ hubState: removeGroup(hubState, g.id) });
      persistHubState();
    });
    wrap.appendChild(header);

    const body = document.createElement("div");
    body.className = "group-body";
    for (const sid of g.members) { const s = byId.get(sid); if (s) body.appendChild(makeSessionEl(s)); }
    wrap.appendChild(body);
    return wrap;
  }

  function renderSessions() {
    if (draggingSid) return; // don't yank the DOM out from under an active drag
    $sessionsList.innerHTML = "";
    if (!sessions.length) { $sessionsList.innerHTML = '<div class="cmd-empty">No active sessions</div>'; return; }
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const pinned = (hubState.pinned ?? []).filter((id) => byId.has(id));
    if (pinned.length) {
      const divider = document.createElement("div");
      divider.className = "sidebar-divider";
      divider.textContent = "Pinned";
      $sessionsList.appendChild(divider);
      for (const id of pinned) $sessionsList.appendChild(makeSessionEl(byId.get(id), { pinned: true }));
    }
    // Sessions and groups are peers in one ordered list, rendered as direct
    // children of the sidebar so they reorder together.
    for (const section of bucketByAge(sidebarLayout(), sidebarActivity(), Date.now())) {
      const divider = document.createElement("div");
      divider.className = "sidebar-divider";
      divider.textContent = section.label;
      $sessionsList.appendChild(divider);
      for (const it of section.items) {
        if (it.type === "group") {
          $sessionsList.appendChild(makeGroupEl(it));
        } else {
          const s = byId.get(it.id);
          if (s) $sessionsList.appendChild(makeSessionEl(s));
        }
      }
    }
  }

  // Live DOM move while dragging (container outlives re-renders → attached once).
  $sessionsList.addEventListener("dragover", (e) => {
    if (!draggingSid) return;
    e.preventDefault();
    const dragging = $sessionsList.querySelector(".session-item.dragging");
    if (!dragging) return;
    // Into a group? (hovering its body, or its header — which expands it)
    let body = e.target.closest(".group-body");
    if (!body) {
      const header = e.target.closest(".group-header");
      if (header) {
        const group = header.closest(".group");
        group.classList.remove("collapsed");
        body = group.querySelector(".group-body");
      }
    }
    // Order within a level is activity-derived, so only the parent matters.
    const target = body || $sessionsList;
    if (dragging.parentElement !== target) target.appendChild(dragging);
  });

  async function persistHubState() {
    try {
      const res = await fetch("/api/hub-state", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(hubState),
      });
      if (res.ok) setState({ hubState: await res.json() }); // server returns normalized + pruned
    } catch {}
  }

  async function loadSessions() {
    let next;
    try {
      next = (await (await fetch("/api/sessions")).json()).sessions || [];
    } catch {
      next = [];
    }
    // Refresh persisted order/groups too (best-effort; keeps cross-device in sync).
    let hs = hubState;
    try {
      hs = await (await fetch("/api/hub-state")).json();
    } catch {}
    // Self-heal: if the session we were viewing vanished (killed elsewhere, or
    // reloaded under a new id), drop the stale active so we re-select.
    let active = activeSessionId;
    if (active && !next.some((s) => s.sessionId === active)) active = null;
    // Drop pending-steer chips for sessions that no longer exist.
    const liveIds = new Set(next.map((s) => s.sessionId));
    for (const sid of pendingSteers.keys()) if (!liveIds.has(sid)) pendingSteers.delete(sid);
    setState({ sessions: next, hubState: hs, activeSessionId: active }); // → renders sidebar + queue
    syncSeen();
    // Reconcile the active header against the poll (authoritative bridge state).
    // A live stream owns the pill, but if the bridge says the turn ended while
    // we still think we're streaming, our SSE is stuck (agent disconnected
    // mid-turn, no terminal event) — heal it after two idle ticks.
    {
      const a = sessions.find((s) => s.sessionId === activeSessionId);
      if (a) {
        const d = decideStreamReconcile({ activeStreaming, bridgeBusy: a.busy, stuckTicks: streamStuckTicks });
        streamStuckTicks = d.stuckTicks;
        if (d.action === "sync") setBusy(d.busy);
        else if (d.action === "heal") healStuckStream();
      }
    }
    ensureActiveAttached();
    if (!activeSessionId && sessions.length) {
      // Restore the session we were viewing before a refresh; fall back to the
      // first live one if it's gone.
      const saved = localStorage.getItem("pi-hub-active-session");
      switchTo(saved && sessions.some((s) => s.sessionId === saved) ? saved : firstLiveSessionId());
    }
  }

  // ── Session management (proxied to a session's bridge) ──

  const $newSession = document.getElementById("new-session");
  const $reloadAll = document.getElementById("reload-all");
  const $newGroup = document.getElementById("new-group");

  function makeGroupId() {
    // Not crypto.randomUUID(): that needs a secure context, unavailable over
    // http:// on the LAN IP (phone). This is unique enough for local prefs.
    return `g_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  }
  function handleNewGroup() {
    const name = prompt("New group name:", "group");
    if (name == null) return;
    setState({ hubState: addGroup(hubState, { id: makeGroupId(), name: name.trim() || "group" }) });
    persistHubState();
  }
  const $sessionModal = document.getElementById("new-session-modal");
  const $sessionIdInput = document.getElementById("session-id-input");
  const $sessionCwdInput = document.getElementById("session-cwd-input");
  const $sessionCwdList = document.getElementById("session-cwd-candidates");
  const $sessionModalCancel = document.getElementById("session-modal-cancel");
  const $sessionModalOk = document.getElementById("session-modal-ok");

  // Spawn a fresh session, or resume an existing one by ID.
  //  - sessionId given  → resume; cwd is ignored (server resolves the session's
  //    original cwd from its history — pi won't resume from the wrong project).
  //  - no sessionId, cwd given → new session in that cwd.
  //  - no sessionId, no cwd    → new session inheriting the currently-viewed
  //    session's cwd (server falls back to homedir when there's no active one).
  async function handleNew(sessionId, cwd, name) {
    // Already open (exact id, or the 8-char prefix shown in the sidebar)?
    // Just switch to it instead of spawning a duplicate.
    if (sessionId) {
      const existing = sessions.find((s) => s.sessionId === sessionId || s.sessionId.startsWith(sessionId));
      if (existing) { switchTo(existing.sessionId); mobileNav.switchView("chat"); return; }
    }
    const prevIds = new Set(sessions.map((s) => s.sessionId));
    let endpoint;
    let body;
    if (sessionId) {
      endpoint = "/api/open-session";
      body = JSON.stringify(name ? { sessionId, name } : { sessionId });
    } else {
      endpoint = "/api/new-session";
      const inheritCwd = cwd || sessions.find((s) => s.sessionId === activeSessionId)?.cwd;
      body = JSON.stringify(inheritCwd ? { cwd: inheritCwd } : {});
    }
    try {
      const res = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    } catch (err) {
      alert(`Failed to ${sessionId ? "open" : "create"} session: ${err.message}`);
      return;
    }
    // wait for the new session's discovery to appear, then switch to it
    const fresh = await pollUntil(async () => {
      const data = await (await fetch("/api/sessions")).json();
      setState({ sessions: data.sessions || [] });
      return (data.sessions || []).find((s) => !prevIds.has(s.sessionId)) || false;
    }, 1000, 15);
    if (fresh) {
      switchTo(fresh.sessionId);
      // After the spawn succeeds, so a failure leaves the user on the sessions panel with the alert.
      mobileNav.switchView("chat");
    } else if (sessionId) {
      // pi exits silently when it can't resume the id, so no bridge appears.
      alert(`Could not open session "${sessionId}".\nCheck it's a valid pi session id with saved history.`);
    }
  }

  function openSessionModal() {
    $sessionIdInput.value = "";
    $sessionCwdInput.value = "";
    // Offer the cwds of currently-running sessions as pick-or-type candidates.
    const cwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))].sort();
    $sessionCwdList.innerHTML = cwds
      .map((c) => `<option value="${c.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></option>`)
      .join("");
    $sessionModal.classList.remove("hidden");
    $sessionIdInput.focus();
  }
  function closeSessionModal() {
    $sessionModal.classList.add("hidden");
  }
  function submitSessionModal() {
    const sessionId = $sessionIdInput.value.trim();
    const cwd = $sessionCwdInput.value.trim();
    closeSessionModal();
    handleNew(sessionId || undefined, cwd || undefined);
  }
  $sessionModalCancel?.addEventListener("click", closeSessionModal);
  $sessionModal?.addEventListener("click", (e) => { if (e.target === $sessionModal) closeSessionModal(); });
  $sessionModalOk?.addEventListener("click", submitSessionModal);
  const modalKeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); submitSessionModal(); }
    if (e.key === "Escape") closeSessionModal();
  };
  $sessionIdInput?.addEventListener("keydown", modalKeydown);
  $sessionCwdInput?.addEventListener("keydown", modalKeydown);

  async function handleClose(s) {
    if (!confirm(`Close session "${s.sessionName || s.sessionId.slice(0, 8)}"?`)) return;
    try {
      await killSession(s.pid, scopedFetch(s.sessionId));
    } catch (err) {
      alert(`Failed to close: ${err.message}`);
      return;
    }
    if (s.sessionId === activeSessionId) {
      if (activeAttach) { activeAttach.abort(); activeAttach = null; }
      setState({ activeSessionId: null });
      chat.discardPendingRebuild();
      $messages.innerHTML = "";
    }
    await pollUntil(async () => {
      const data = await (await fetch("/api/sessions")).json();
      setState({ sessions: data.sessions || [] });
      return !sessions.some((x) => x.sessionId === s.sessionId);
    }, 500, 10);
    if (!activeSessionId && sessions.length) switchTo(sessions[0].sessionId);
  }

  async function handleReload(s) {
    if (!confirm(`Reload session "${s.sessionName || s.sessionId.slice(0, 8)}"?`)) return;
    const port = s.port;
    const wasActive = s.sessionId === activeSessionId;
    if (wasActive && activeAttach) { activeAttach.abort(); activeAttach = null; }
    try {
      await reloadSession("", scopedFetch(s.sessionId));
    } catch (err) {
      alert(`Failed to reload: ${err.message}`);
      return;
    }
    // Reload respawns on the same port with a new process (and possibly a new
    // sessionId). Wait for the port to come back, then re-attach to it.
    const back = await pollUntil(async () => {
      const data = await (await fetch("/api/sessions")).json();
      setState({ sessions: data.sessions || [] });
      return sessions.find((x) => x.port === port) || false;
    }, 1000, 12);
    if (wasActive) {
      setState({ activeSessionId: null });
      if (back) switchTo(back.sessionId);
    }
  }

  async function handleRename(s) {
    const current = s.sessionName || s.sessionId.slice(0, 8);
    const name = prompt("Rename session:", current);
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === current) return;
    try {
      await renameSession(trimmed, "", scopedFetch(s.sessionId));
    } catch (err) {
      alert(`Rename failed: ${err.message}`);
      return;
    }
    await pollUntil(async () => {
      const data = await (await fetch("/api/sessions")).json();
      setState({ sessions: data.sessions || [] });
      const u = sessions.find((x) => x.sessionId === s.sessionId);
      if (u && u.sessionName === trimmed) {
        if (s.sessionId === activeSessionId) $sessionName.textContent = trimmed;
        return true;
      }
      return false;
    }, 300, 8);
  }

  // Clone (fork) a session into a new one that carries its history, then switch
  // to it. Mirrors handleNew's spawn → poll-for-discovery → switch flow.
  async function handleClone(s) {
    const prevIds = new Set(sessions.map((x) => x.sessionId));
    const srcName = s.sessionName || s.sessionId.slice(0, 8);
    try {
      const res = await fetch("/api/clone-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: s.sessionId, name: `${srcName} (copy)` }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    } catch (err) {
      alert(`Clone failed: ${err.message}`);
      return;
    }
    const fresh = await pollUntil(async () => {
      const data = await (await fetch("/api/sessions")).json();
      setState({ sessions: data.sessions || [] });
      return (data.sessions || []).find((x) => !prevIds.has(x.sessionId)) || false;
    }, 1000, 15);
    if (fresh) {
      // If the source is in a group, the clone lands in the same group;
      // otherwise it stays a top-level session (displayLayout appends it).
      const srcGroup = hubState.items.find((it) => it.type === "group" && it.members.includes(s.sessionId));
      if (srcGroup) { setState({ hubState: moveToGroup(hubState, fresh.sessionId, srcGroup.id) }); persistHubState(); }
    }
    if (fresh) { switchTo(fresh.sessionId); mobileNav.switchView("chat"); }
    else alert(`Clone of "${srcName}" did not appear.\nCheck the source session has saved history.`);
  }

  // ── Pending steers (optimistic "waiting to be injected" chips) ──

  const $queueChips = document.getElementById("queue-chips");

  function addPendingSteer(sessionId, text, kind) {
    const list = pendingSteers.get(sessionId) || [];
    list.push({ seq: ++pendingSteerSeq, text, kind });
    pendingSteers.set(sessionId, list);
    if (sessionId === activeSessionId) renderQueue();
  }

  // Drain one pending entry when pi echoes a user_message back (it was injected);
  // see pendingDrainIndex for the match order. FIFO-safe for live echoes: while
  // pending is non-empty a turn is running and its only live user_messages are
  // ours (the opening prompt echoes when pending is empty), so one echo == one
  // drain. A replayed echo (attach) can be an older, already-drained one.
  function removePendingSteerOnEcho(sessionId, text, replayed = false) {
    const list = pendingSteers.get(sessionId);
    if (!list || list.length === 0) return false;
    const i = pendingDrainIndex(list, text, replayed);
    if (i === -1) return false;
    list.splice(i, 1);
    if (list.length === 0) pendingSteers.delete(sessionId);
    if (sessionId === activeSessionId) renderQueue();
    return true;
  }

  function removePendingSteerByText(sessionId, text, kind) {
    // Send failed: drop the newest match (the one we just optimistically added).
    const list = pendingSteers.get(sessionId);
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].text === text && list[i].kind === kind) { list.splice(i, 1); break; }
    }
    if (list.length === 0) pendingSteers.delete(sessionId);
    if (sessionId === activeSessionId) renderQueue();
  }

  function clearPendingSteers(sessionId) {
    // Frontend-only: pi has no reachable clearQueue, and already-injected steers
    // still land. This just stops SHOWING not-yet-echoed ones (they were about
    // to become bubbles anyway). Honest limit, documented in the plan.
    pendingSteers.delete(sessionId);
    if (sessionId === activeSessionId) renderQueue();
  }

  function renderQueue() {
    if (!$queueChips) return;
    const list = pendingSteers.get(activeSessionId) || [];
    $queueChips.innerHTML = "";
    if (list.length === 0) { $queueChips.classList.add("hidden"); return; }
    $queueChips.classList.remove("hidden");
    const header = document.createElement("div");
    header.className = "queue-header";
    const caption = document.createElement("span");
    caption.textContent = pendingCaption(list);
    const clear = document.createElement("button");
    clear.className = "queue-resume"; clear.textContent = "Clear";
    clear.title = "Stop showing pending steers (already-injected ones still land)";
    clear.addEventListener("click", () => clearPendingSteers(activeSessionId));
    header.appendChild(caption); header.appendChild(clear);
    $queueChips.appendChild(header);
    for (const it of list) {
      const chip = document.createElement("div");
      chip.className = "queue-chip";
      if (it.kind === "followUp") {
        const tag = document.createElement("span");
        tag.className = "queue-chip-kind";
        tag.textContent = "follow-up";
        chip.appendChild(tag);
      }
      const label = document.createElement("span");
      label.className = "queue-chip-text";
      label.textContent = it.text;
      label.title = it.text;
      chip.appendChild(label);
      $queueChips.appendChild(chip);
    }
  }

  // When the active session is busy but we have no live stream (e.g. a turn
  // started from another tab/device, or after a reconnect), attach so we watch
  // it live — the bridge buffers + replays. Guarded so the 3s poll doesn't fire
  // overlapping attaches.
  function ensureActiveAttached() {
    if (!activeSessionId || activeStreaming || attachingActive) return;
    const active = sessions.find((s) => s.sessionId === activeSessionId);
    if (!active?.busy) return;
    attachingActive = true;
    const id = activeSessionId;
    const attach = new AbortController();
    if (activeAttach) activeAttach.abort();
    activeAttach = attach;
    Promise.resolve(attachStream(makeStreamHandler(id), scopedFetch(id, attach.signal)))
      .catch(() => {})
      .finally(() => { attachingActive = false; });
  }

  // ── Session context menu (right-click) ──

  function closeSessionMenu() {
    if (!openMenu) return;
    openMenu.remove();
    openMenu = null;
    document.removeEventListener("click", closeSessionMenu);
    document.removeEventListener("keydown", onMenuKey);
    window.removeEventListener("blur", closeSessionMenu);
  }
  function onMenuKey(e) { if (e.key === "Escape") closeSessionMenu(); }

  function showSessionMenu(s, x, y) {
    closeSessionMenu();
    const menu = document.createElement("div");
    menu.className = "ctx-menu";
    const add = (label, fn, { disabled = false } = {}) => {
      const item = document.createElement("div");
      item.className = `ctx-item${disabled ? " disabled" : ""}`;
      item.textContent = label;
      if (!disabled) item.addEventListener("click", (e) => { e.stopPropagation(); closeSessionMenu(); fn(); });
      menu.appendChild(item);
    };
    const sep = () => { const d = document.createElement("div"); d.className = "ctx-sep"; menu.appendChild(d); };

    add("Rename", () => handleRename(s));
    if ((hubState.pinned ?? []).includes(s.sessionId)) {
      add("Unpin", () => { setState({ hubState: unpinSession(hubState, s.sessionId) }); persistHubState(); });
    } else {
      add("Pin", () => { setState({ hubState: pinSession(hubState, s.sessionId) }); persistHubState(); });
    }

    sep();
    const groups = hubState.items.filter((it) => it.type === "group");
    const curGroup = groups.find((g) => g.members.includes(s.sessionId));
    const targets = groups.filter((g) => g.id !== curGroup?.id);
    if (targets.length === 0 && !curGroup) {
      add("Move to group…", () => {}, { disabled: true });
    }
    for (const g of targets) {
      add(`Move to "${g.name}"`, () => { setState({ hubState: moveToGroup(hubState, s.sessionId, g.id) }); persistHubState(); });
    }
    add("New group…", () => {
      const name = prompt("New group name:", "group");
      if (name == null) return;
      const id = makeGroupId();
      setState({ hubState: moveToGroup(addGroup(hubState, { id, name: name.trim() || "group" }), s.sessionId, id) });
      persistHubState();
    });
    if (curGroup) add("Remove from group", () => { setState({ hubState: moveToGroup(hubState, s.sessionId, null) }); persistHubState(); });

    sep();
    add("Clone", () => handleClone(s));

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
    openMenu = menu;
    // Defer listener attach so the opening right-click/click doesn't instantly close it.
    setTimeout(() => {
      if (!openMenu) return;
      document.addEventListener("click", closeSessionMenu);
      document.addEventListener("keydown", onMenuKey);
      window.addEventListener("blur", closeSessionMenu);
    }, 0);
  }

  async function handleReloadAll() {
    if (!sessions.length) return;
    if (!confirm(`Reload all ${sessions.length} session(s)?`)) return;
    await Promise.allSettled(sessions.map((s) => reloadSession("", scopedFetch(s.sessionId))));
    setTimeout(loadSessions, 2500);
  }

  $newSession?.addEventListener("click", openSessionModal);
  $newGroup?.addEventListener("click", handleNewGroup);
  $reloadAll?.addEventListener("click", handleReloadAll);
  $refreshSessions?.addEventListener("click", loadSessions);
  $commandsTitle.textContent = "commands";
  $commandsCount.textContent = "";

  // ── Aggregate event stream: notify for background sessions ──
  // The active session is notified by its own stream handler (focus-gated).
  // Here we handle every OTHER session finishing — that's the cross-session
  // notification: "the session you're not looking at is done".
  function subscribeEvents() {
    const es = new EventSource("/api/events");
    es.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      // An idle session has no steer left in pi's queue (pi drains steers
      // before ending the turn), so any chip still pending missed its echo:
      // the steer was injected while this session wasn't being viewed, and a
      // later attach only replays the buffered done, not the user_message.
      if (msg.type === "session_done") clearPendingSteers(msg.sessionId);
      if (msg.type === "session_done" && msg.sessionId !== activeSessionId) {
        fireNotification(msg.sessionName || msg.sessionId.slice(0, 8));
        loadSessions(); // refresh busy badges
      }
    };
    es.onerror = () => {}; // EventSource auto-reconnects
  }

  loadSessions();
  subscribeEvents();
  setInterval(loadSessions, 3000);
  // An extension appended a banner entry after the stream closed: reload the
  // active session's history when its historyRev changes (idle pages only).
  setInterval(async () => {
    const id = activeSessionId;
    if (!id) return;
    try {
      const status = await getStatus(scopedFetch(id));
      if (id !== activeSessionId || status.historyRev == null) return;
      const prev = lastHistoryRev.id === id ? lastHistoryRev.rev : null;
      const rv = historyRevDecision(prev, status.historyRev, !!status.busy || activeStreaming);
      if (rv.reload) {
        const data = await getHistoryPage(scopedFetch(id));
        if (id === activeSessionId && data.history?.length) {
          chat.loadHistory(data.history, data.start, { preserveScroll: true, reloadFn: () => getHistoryPage(scopedFetch(id)) });
          activeInterrupted = isTranscriptInterrupted(data.history);
          if (!activeStreaming) setBusy(false);
        }
      }
      lastHistoryRev = { id, rev: rv.nextRev };
    } catch {
      // Best effort — the next tick retries
    }
  }, 5000);
  createCronPanel({
    $section: document.getElementById("cron-section"),
    $chat,
    overlays,
    onSelect: (sessionId) => { switchTo(sessionId); mobileNav.switchView("chat"); },
    onOpen: (sessionId, name) => handleNew(sessionId, undefined, name),
    onShowLog: () => mobileNav.switchView("chat"),
  });
})();
