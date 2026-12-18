/**
 * Sticky auto-follow for a scrolling transcript pane — the single owner of
 * "should the viewport track new content, and when".
 *
 * WHY OBSERVER-DRIVEN, NOT CALL-SITE-DRIVEN:
 * The old design scattered ~15 scrollToBottom() calls across every render path
 * (text delta, tool block, thinking, file chips, history load, subagent view).
 * Any path that forgot to call it silently broke auto-follow — the queued-turn
 * attach/replay path did exactly that, and each missed path is its own latent
 * bug. Here a MutationObserver watches the transcript element: ANY content
 * growth, from ANY path (live send, queued dispatch, attach replay, subagent,
 * markdown reflow), triggers the same follow decision. Render code no longer
 * touches scrolling at all, so "forgot to scroll" is structurally impossible.
 *
 * ENGAGEMENT MODEL (unchanged from classifyScrollEvent, now centralized):
 * - At the bottom → engaged (follow content, hide the jump button).
 * - The user scrolls away (wheel-up, drag, or a scroll with no recent
 *   auto-scroll to explain it) → disengaged (stop following, show the button).
 * - Reaching the bottom again by any means → re-engaged.
 * A programmatic scroll we just performed must NOT be misread as the user
 * scrolling away, so away-from-bottom events within autoScrollWindowMs of our
 * last auto-scroll are ignored (they're our own scroll racing content growth).
 *
 * TESTABILITY: all browser primitives (MutationObserver, requestAnimationFrame,
 * performance.now) are injected, so unit tests drive the state machine with
 * fakes and assert on awaited results — no real timers, no flake.
 *
 * @param {object} opts
 * @param {HTMLElement} opts.$chat — the scroll container (has scrollTop/scrollHeight/clientHeight)
 * @param {HTMLElement} opts.$messages — the transcript element whose growth drives follow
 * @param {HTMLElement} [opts.$button] — the "scroll to bottom" button (hidden while engaged)
 * @param {number} [opts.threshold=60] — "at bottom" tolerance in px
 * @param {number} [opts.autoScrollWindowMs=150] — how recent our auto-scroll must be to own an event
 * @param {number} [opts.logSize=200] — ring-buffer capacity for the diagnostic log
 * @param {() => void} [opts.onEngage] — called when follow transitions from
 *   disengaged back to engaged (the reader returned to the bottom).
 * @param {(level: string, message: string, data?: object) => void} [opts.logFn] —
 *   sink for state-TRANSITION events (engage/disengage/skip/activate), forwarded
 *   to the app's server log (bridge.log). High-frequency auto-scrolls are NOT
 *   sent here — only the ring buffer keeps those (getLog()).
 * @param {() => number} [opts.now] — injected clock (default performance.now)
 * @param {(cb: Function) => any} [opts.raf] — injected frame scheduler (default requestAnimationFrame)
 * @param {(el: HTMLElement, cb: Function) => {disconnect: Function}} [opts.observe] — injected DOM-mutation observer
 */
export function createScrollFollow({
  $chat,
  $messages,
  $button = null,
  threshold = 60,
  autoScrollWindowMs = 150,
  logSize = 200,
  logFn = () => {},
  onEngage = () => {},
  now = () => performance.now(),
  raf = (cb) => requestAnimationFrame(cb),
  observe = defaultObserve,
}) {
  let engaged = true; // following the bottom
  let lastAutoScrollAt = -Infinity; // now() of our last programmatic scrollTop write
  let touchActive = false; // finger down (touch scroll)
  let dragActive = false; // mouse button down (scrollbar drag)
  let wheelUpPending = false; // a wheel-up gesture is awaiting its scroll event
  let active = true; // false while an overlay covers the transcript
  let scrollPending = false; // a scroll is already scheduled for the next frame

  // Every auto-scroll and follow decision goes into the ring buffer (dump via
  // getLog() for a full local timeline). State TRANSITIONS additionally go to
  // logFn → the app's server log (bridge.log), so an auto-scroll anomaly can be
  // diagnosed from the server without asking the user to dump anything. The
  // high-frequency per-frame "auto-scroll" record stays ring-buffer-only.
  const TRANSITION_EVENTS = new Set(["engage", "disengage", "skip-scroll", "activate", "deactivate"]);
  const logBuf = [];
  function record(event, extra) {
    logBuf.push({ t: Math.round(now()), event, engaged, ...extra });
    if (logBuf.length > logSize) logBuf.shift();
    if (TRANSITION_EVENTS.has(event)) logFn("info", `scroll: ${event}`, { engaged, ...extra });
  }

  function gap() {
    return $chat.scrollHeight - $chat.scrollTop - $chat.clientHeight;
  }

  function setEngaged(v, reason) {
    if (engaged !== v) {
      engaged = v;
      record(v ? "engage" : "disengage", { reason });
      if (v) onEngage();
    }
    // The button mirrors ENGAGEMENT, not instantaneous geometry — while
    // following, the gap is transiently non-zero between content growth and the
    // next frame's scroll, and the button must not flicker.
    if ($button) $button.classList.toggle("hidden", engaged);
  }

  // Perform the scroll on the next frame. Re-check engagement at fire time: a
  // wheel-up may have disengaged between scheduling and running, and scrolling
  // then would yank the user back down and re-engage off our own event.
  // Deduped: many content mutations in one frame (streaming deltas) coalesce
  // into a single scroll, so the high-frequency render path never schedules a
  // storm of redundant frames.
  function scheduleScroll(reason) {
    if (scrollPending) return;
    scrollPending = true;
    raf(() => {
      scrollPending = false;
      if (!engaged || !active) {
        record("skip-scroll", { reason, why: !active ? "inactive" : "disengaged" });
        return;
      }
      lastAutoScrollAt = now();
      $chat.scrollTop = $chat.scrollHeight;
      record("auto-scroll", { reason });
    });
  }

  // ── Public API ──

  // Content-growth hook (observer + manual nudge): follow only if engaged.
  function follow(reason = "mutation") {
    if (!engaged || !active) return;
    scheduleScroll(reason);
  }

  // Force the viewport to the bottom and re-engage — for genuinely
  // user-initiated jumps (opening a view, clicking the jump button) and a
  // fresh transcript load / session switch, where "take me to the newest
  // content" is the intent. Synchronous: a full rebuild repaints taller
  // content right before this, and a queued layout-collapse scroll event
  // arriving before a deferred frame would read as "user scrolled away" and
  // cancel the follow.
  function jumpToBottom(reason = "jump") {
    setEngaged(true, reason);
    if (!active) {
      record("skip-scroll", { reason, why: "inactive" });
      return;
    }
    lastAutoScrollAt = now();
    $chat.scrollTop = $chat.scrollHeight;
    record("auto-scroll", { reason });
  }

  // A raw scroll event on the pane. Classifies into engage / disengage / ignore
  // using the same rules the old classifyScrollEvent encoded.
  function handleScroll() {
    const g = gap();
    if (g < threshold) {
      wheelUpPending = false;
      setEngaged(true, "at-bottom");
      return;
    }
    if (wheelUpPending) {
      wheelUpPending = false;
      setEngaged(false, "wheel-up");
      return;
    }
    if (touchActive || dragActive || now() - lastAutoScrollAt > autoScrollWindowMs) {
      setEngaged(false, "user-scroll-away");
      return;
    }
    record("ignore-scroll", { gap: Math.round(g) }); // our own scroll racing growth
  }

  // A wheel-up only ARMS disengagement: the next scroll event away from the
  // bottom is then treated as the user's own scroll (even inside the
  // autoScrollWindowMs where it would otherwise be dismissed as ours). A wheel
  // that moves nothing — short transcript, already at the top, or a nested
  // scrollable block that latches the gesture — produces no $chat scroll event
  // and therefore never disengages follow.
  function noteWheel(deltaY) {
    if (deltaY < 0) wheelUpPending = true;
  }

  function setTouch(v) { touchActive = v; }
  function setDrag(v) { dragActive = v; }

  // Overlay covered / uncovered the transcript. While inactive, content growth
  // must not scroll the (hidden) transcript; on uncover we don't auto-jump —
  // the overlay manager restores the prior scrollTop.
  function setActive(v) {
    active = v;
    record(v ? "activate" : "deactivate");
  }

  // Capture the follow state across an overlay covering the transcript so
  // restore() can put the reader back exactly where they were.
  function snapshot() {
    return { engaged, top: $chat.scrollTop };
  }

  // After an overlay closes: an engaged reader (at the bottom) wants the end;
  // a disengaged reader keeps their place. Writes synchronously (not next
  // frame): the overlay manager may have queued a scroll event that would
  // otherwise land first and look like a user scroll.
  function restore(snap) {
    if (!snap) return;
    if (snap.engaged) {
      setEngaged(true, "restore-engaged");
      lastAutoScrollAt = now();
      $chat.scrollTop = $chat.scrollHeight;
      record("auto-scroll", { reason: "restore-engaged" });
      return;
    }
    // An overlay that hid the transcript momentarily can look "at bottom"
    // (collapsed height); re-assert the reader's disengaged state.
    setEngaged(false, "restore-disengaged");
    $chat.scrollTop = Math.min(snap.top, Math.max(0, $chat.scrollHeight - $chat.clientHeight));
  }

  // Session switch / history reload: reset to the default (engaged at bottom).
  function reset(reason = "reset") {
    touchActive = false;
    dragActive = false;
    wheelUpPending = false;
    active = true;
    lastAutoScrollAt = -Infinity;
    setEngaged(true, reason);
  }

  // Wire the observer once. Every childList/character/subtree mutation of the
  // transcript is a content change → follow() decides whether to track it.
  const observer = observe($messages, () => follow("mutation"));

  return {
    follow,
    jumpToBottom,
    handleScroll,
    noteWheel,
    setTouch,
    setDrag,
    setActive,
    reset,
    snapshot,
    restore,
    isEngaged: () => engaged,
    getLog: () => logBuf.slice(),
    disconnect: () => observer.disconnect(),
  };
}

// Default MutationObserver wiring, batched by the platform into a microtask.
function defaultObserve(el, cb) {
  const mo = new MutationObserver(cb);
  mo.observe(el, { childList: true, subtree: true, characterData: true });
  return mo;
}
