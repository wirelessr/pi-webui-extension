import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createMobileNav } from "../src/mobile-nav.js";

// Minimal DOM: just the surface mobile-nav touches.
function fakeEl(dataset = {}) {
  const classes = new Set();
  return {
    dataset,
    classList: {
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
  };
}

let mobile;
let panels;
let buttons;
let $app;
const saved = {};

beforeEach(() => {
  mobile = true;
  panels = ["sessions", "chat", "commands"].map((v) => fakeEl({ view: v }));
  buttons = ["sessions", "chat", "commands"].map((v) => fakeEl({ target: v }));
  $app = fakeEl();
  const $nav = { querySelectorAll: () => buttons };
  saved.document = globalThis.document;
  saved.window = globalThis.window;
  globalThis.document = {
    getElementById: () => $nav,
    querySelectorAll: () => panels,
  };
  globalThis.window = { matchMedia: () => ({ matches: mobile }), addEventListener() {} };
});

afterEach(() => {
  globalThis.document = saved.document;
  globalThis.window = saved.window;
});

const activePanel = () => panels.filter((p) => p.classList.contains("active")).map((p) => p.dataset.view);

describe("createMobileNav.switchView", () => {
  test("on mobile, shows only the requested panel and marks its tab", () => {
    const nav = createMobileNav({ $app });
    nav.switchView("sessions");
    assert.deepEqual(activePanel(), ["sessions"]);
    nav.switchView("chat");
    assert.deepEqual(activePanel(), ["chat"]);
    assert.equal($app.dataset.activeView, "chat");
    assert.deepEqual(
      buttons.filter((b) => b.classList.contains("active")).map((b) => b.dataset.target),
      ["chat"],
    );
  });

  test("on desktop it is a no-op, so callers can invoke it unconditionally", () => {
    mobile = false;
    const nav = createMobileNav({ $app });
    nav.switchView("chat");
    assert.deepEqual(activePanel(), []);
    assert.equal($app.dataset.activeView, undefined);
  });
});
