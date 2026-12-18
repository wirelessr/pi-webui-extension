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
 * ENGAGEMENT MODEL:
 * - At the bottom → engaged (follow content, hide the jump button).
 * - The user scrolls away: upward scrollTop movement, an active touch/drag in
 *   any direction, or downward movement accumulating past the at-bottom
 *   threshold from the last followed position → disengaged (stop following,
 *   show the button).
 * - Reaching the bottom again by any means → re-engaged.
 * Small non-user shifts are ignored: own auto-scrolls and layout changes
 * (composer growing/shrinking, an expanded block) can open a transient gap
 * with scrollTop unchanged or moved only a few px. Those neither disengage nor
 * (unless scrollTop is unchanged since the last accounted position) trigger a
 * catch-up scroll.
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
  logSize = 200,
  logFn = () => {},
  onEngage = () => {},
  now = () => performance.now(),
  raf = (cb) => requestAnimationFrame(cb),
  observe = defaultObserve,
}) {
  let engaged = true; // following the bottom
  let lastScrollTop = $chat.scrollTop; // last scrollTop we accounted for
  let followTop = $chat.scrollTop; // scrollTop when we last sat at/followed the bottom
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
      $chat.scrollTop = $chat.scrollHeight;
      lastScrollTop = $chat.scrollTop;
      followTop = lastScrollTop;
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
    $chat.scrollTop = $chat.scrollHeight;
    lastScrollTop = $chat.scrollTop;
    followTop = lastScrollTop;
    record("auto-scroll", { reason });
  }

  // A raw scroll event on the pane. Classifies into engage / disengage / ignore.
  // Upward movement, an active touch/drag, or a cumulative downward move past
  // the tolerance disengages; a transient gap from layout/content growth is
  // ignored.
  function handleScroll() {
    const g = gap();
    const top = $chat.scrollTop;
    const prevTop = lastScrollTop;
    const movedUp = top < prevTop;
    lastScrollTop = top;
    if (g < threshold) {
      wheelUpPending = false;
      followTop = top;
      setEngaged(true, "at-bottom");
      return;
    }
    if (movedUp && wheelUpPending) {
      wheelUpPending = false;
      setEngaged(false, "wheel-up"); // reason tag only; movedUp would disengage anyway
      return;
    }
    // A real user scroll away: upward movement, an active touch/drag, or
    // downward movement past the tolerance (layout shifts move scrollTop only a
    // few px). Small downward movement stays engaged but does not catch up.
    if (touchActive || dragActive || movedUp || (engaged && top > followTop + threshold)) {
      setEngaged(false, "user-scroll-away");
      return;
    }
    record("ignore-scroll", { gap: Math.round(g) }); // layout/content shift, not a user scroll
    // scrollTop is unchanged since the last accounted position but the gap
    // opened (own write raced content growth, or composer shrank the viewport):
    // catch up on the next frame so the engaged reader stays pinned.
    if (engaged && top === prevTop) scheduleScroll("layout-shift");
  }

  // A wheel-up only tags the diagnostic reason for the next scroll event that
  // actually moved the pane up (disengagement itself is driven by that upward
  // movement in handleScroll). A wheel that moves nothing — short transcript, already at
  // the top, or a nested scrollable block that latches the gesture — produces
  // no $chat scroll event and therefore never disengages follow.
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
      $chat.scrollTop = $chat.scrollHeight;
      lastScrollTop = $chat.scrollTop;
      followTop = lastScrollTop;
      record("auto-scroll", { reason: "restore-engaged" });
      return;
    }
    // An overlay that hid the transcript momentarily can look "at bottom"
    // (collapsed height); re-assert the reader's disengaged state.
    setEngaged(false, "restore-disengaged");
    $chat.scrollTop = Math.min(snap.top, Math.max(0, $chat.scrollHeight - $chat.clientHeight));
    lastScrollTop = $chat.scrollTop;
    followTop = lastScrollTop;
  }

  // Session switch / history reload: reset to the default (engaged at bottom).
  function reset(reason = "reset") {
    touchActive = false;
    dragActive = false;
    wheelUpPending = false;
    active = true;
    lastScrollTop = $chat.scrollTop;
    followTop = lastScrollTop;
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
