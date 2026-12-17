import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { createProxy, HIDE_STYLE, INJECTION, REFRESH_SCRIPT, rewriteIndex } from "../src/proxy.js";
import { readFront } from "../src/state.js";
import { deferred, listen, readBody } from "./helpers/fake-hub.js";

const INDEX = "<!doctype html><html><head><title>pi</title></head><body><div id=sidebar-left></div></body></html>";

/** A fake hub whose /s/<id>/ routes stand in for the front's bridge. */
async function startHub() {
  const h = {
    live: [],
    calls: [],
    sse: null,
    sseClosed: deferred(),
    gzip: false,
  };
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    h.calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === "/api/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sessions: h.live.map((id) => ({ sessionId: id, sessionName: id === "front" ? "x" : "dispatcher", port: 1 })) }));
      return;
    }
    if (req.url === "/api/new-session") {
      res.writeHead(200);
      res.end("{}");
      return;
    }
    const m = req.url.match(/^\/s\/([^/]+)(.*)$/);
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const rest = m[2];
    if (rest === "/" || rest === "/index.html" || rest.startsWith("/?")) {
      if (h.gzip) {
        const gz = gzipSync(Buffer.from(INDEX));
        res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip", "Content-Length": String(gz.length) });
        res.end(gz);
      } else {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": String(Buffer.byteLength(INDEX)), "X-Session": m[1] });
        res.end(INDEX);
      }
      return;
    }
    if (rest === "/app.js") {
      res.writeHead(200, { "Content-Type": "application/javascript", "X-Session": m[1] });
      res.end("console.log(1)");
      return;
    }
    if (rest === "/api/steer") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: JSON.parse(body) }));
      return;
    }
    if (rest === "/api/stream/attach") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write("data: first\n\n");
      h.sse = res;
      res.on("close", () => h.sseClosed.resolve());
      return;
    }
    if (rest === "/api/stream/cut") {
      // headers and one event, then the upstream dies mid-stream (front killed or reloaded)
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: partial\n\n", () => setImmediate(() => req.socket.destroy()));
      return;
    }
    if (rest === "/broken") {
      req.socket.destroy();
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "nope" }));
  });
  h.port = await listen(server);
  h.url = `http://127.0.0.1:${h.port}`;
  h.close = () => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  };
  return h;
}

function get(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

let hub;
let home;
let proxyServer;
let port;
before(async () => {
  hub = await startHub();
  home = mkdtempSync(join(tmpdir(), "disp-proxy-"));
  const handle = createProxy({
    hubUrl: `${hub.url}/`,
    readFront: () => readFront(home),
    listSessions: async () => {
      const r = await fetch(`${hub.url}/api/sessions`);
      return (await r.json()).sessions;
    },
  });
  proxyServer = createServer((req, res) => handle(req, res));
  port = await listen(proxyServer);
});
after(async () => {
  proxyServer.closeAllConnections();
  await new Promise((r) => proxyServer.close(r));
  await hub.close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  hub.live = [];
  hub.calls.length = 0;
  hub.gzip = false;
  rmSync(join(home, "front.json"), { force: true });
});
const setFront = (id) => writeFileSync(join(home, "front.json"), JSON.stringify({ sessionId: id }));
const created = () => hub.calls.filter((c) => /new-session|open-session/.test(c.url)).length;

describe("front absent: 503, never creates (S1/S2)", () => {
  test("no front.json, front not live (killed, reload gap), corrupt front.json", async () => {
    for (const setup of [() => {}, () => setFront("front"), () => writeFileSync(join(home, "front.json"), "{")]) {
      setup();
      const r = await get(port, "/");
      assert.equal(r.status, 503);
      assert.deepEqual(JSON.parse(r.body), { error: "front_unavailable" });
    }
    assert.equal(created(), 0);
  });

  test("hub unreachable: 503", async () => {
    const h = createProxy({ hubUrl: hub.url, readFront: () => ({ sessionId: "front" }), listSessions: async () => Promise.reject(new Error("down")) });
    const s = createServer((req, res) => h(req, res));
    const p = await listen(s);
    assert.equal((await get(p, "/")).status, 503);
    await new Promise((r) => s.close(r));
  });
});

describe("front live: proxied by persisted id", () => {
  test("resolves by the id in front.json, not by the name dispatcher; re-resolved per request", async () => {
    setFront("front");
    hub.live = ["impostor", "front"];
    const r = await get(port, "/app.js");
    assert.equal(r.status, 200);
    assert.equal(r.headers["x-session"], "front");
    assert.equal(r.body, "console.log(1)");
    hub.live = ["impostor"];
    assert.equal((await get(port, "/app.js")).status, 503);
    hub.live = ["front"];
    assert.equal((await get(port, "/app.js")).status, 200);
  });

  test("index.html gets the hide style v2 and the refresh script; content-length dropped; accept-encoding not forwarded", async () => {
    setFront("front");
    hub.live = ["front"];
    for (const path of ["/", "/index.html", "/?x=1"]) {
      const r = await get(port, path, { headers: { "accept-encoding": "gzip, br" } });
      assert.equal(r.status, 200);
      assert.ok(r.body.includes(`${INJECTION}</head>`), path);
      assert.equal(r.headers["content-length"], undefined);
      assert.equal(r.headers["x-session"], "front");
    }
    const indexCalls = hub.calls.filter((c) => c.url.startsWith("/s/front/") && !c.url.includes("api"));
    assert.ok(indexCalls.every((c) => c.headers["accept-encoding"] === undefined));
    assert.equal(hub.calls.find((c) => c.url === "/s/front/").headers.host, `127.0.0.1:${hub.port}`);
  });

  test("a compressed upstream index is decoded before the rewrite", async () => {
    setFront("front");
    hub.live = ["front"];
    hub.gzip = true;
    const r = await get(port, "/");
    assert.equal(r.headers["content-encoding"], undefined);
    assert.ok(r.body.startsWith("<!doctype html>"));
    assert.ok(r.body.includes(HIDE_STYLE));
  });

  test("POST bodies and other statuses pass through untouched", async () => {
    setFront("front");
    hub.live = ["front"];
    const r = await get(port, "/api/steer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "m", mode: "followUp" }) });
    assert.deepEqual(JSON.parse(r.body), { ok: true, echo: { message: "m", mode: "followUp" } });
    const n = await get(port, "/nope");
    assert.equal(n.status, 404);
    const b = await get(port, "/broken");
    assert.equal(b.status, 502);
    assert.deepEqual(JSON.parse(b.body), { error: "front_unreachable" });
  });

  test("SSE streams unbuffered, and closing the client aborts the upstream", async () => {
    setFront("front");
    hub.live = ["front"];
    const events = [];
    const second = deferred();
    const first = deferred();
    const req = request({ host: "127.0.0.1", port, path: "/api/stream/attach" }, (res) => {
      assert.equal(res.headers["content-type"], "text/event-stream");
      res.on("data", (c) => {
        events.push(c.toString());
        if (events.join("").includes("first")) first.resolve();
        if (events.join("").includes("second")) second.resolve();
      });
    });
    req.on("error", () => {});
    req.end();
    await first.promise; // arrived while the upstream response is still open
    hub.sse.write("data: second\n\n");
    await second.promise;
    req.destroy();
    await hub.sseClosed.promise;
  });
});

describe("upstream cut mid-stream", () => {
  test("the client response is ended, not left hanging", { timeout: 10000 }, async () => {
    setFront("front");
    hub.live = ["front"];
    const r = await get(port, "/api/stream/cut");
    assert.equal(r.status, 200);
    assert.equal(r.body, "data: partial\n\n");
  });
});

describe("rewriteIndex", () => {
  test("before </head>, or appended without one; the script is the measured P1 one", () => {
    assert.equal(rewriteIndex("<head></head>"), `<head>${INJECTION}</head>`);
    assert.equal(rewriteIndex("<p>"), `<p>${INJECTION}`);
    assert.match(REFRESH_SCRIPT, /fetch\('\/api\/history\?limit=1'\).*if\(last===null\)last=h\.total/s);
    assert.match(REFRESH_SCRIPT, /if\(s\.busy\) document\.dispatchEvent\(new Event\('visibilitychange'\)\)/);
    assert.match(REFRESH_SCRIPT, /h\.total!==last&&!s\.busy/);
    assert.match(REFRESH_SCRIPT, /},1000\);/);
    assert.equal(HIDE_STYLE, '#sidebar-left,#sidebar-resize,#mobile-nav .nav-btn[data-target="sessions"],#new-session-modal{display:none!important}');
  });
});
