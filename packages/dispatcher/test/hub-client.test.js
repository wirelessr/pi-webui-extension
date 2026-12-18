import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { createHubClient, HubError } from "../src/hub-client.js";
import { listen, startFakeHub } from "./helpers/fake-hub.js";

describe("hub client against a fake hub", () => {
  let hub;
  let client;
  before(async () => {
    hub = await startFakeHub();
    client = createHubClient({ baseUrl: `${hub.url}/` });
  });
  after(() => hub.close());

  test("session list: {sessions} and a bare array", async () => {
    hub.add("a", { sessionName: "ENG-1 x" });
    assert.deepEqual(
      (await client.listSessions()).map((s) => s.sessionId),
      ["a"],
    );
    hub.bareList = true;
    assert.deepEqual(
      (await client.listSessions()).map((s) => s.sessionId),
      ["a"],
    );
    hub.bareList = false;
  });

  test("new-session (with and without cwd) and open-session by id only", async () => {
    hub.onNewSession = () => null;
    const { pid } = await client.newSession("/w");
    assert.equal(typeof pid, "number");
    await client.newSession();
    await client.openSession("a");
    // an optional env map (the front's SCG_HOME) travels in the body only when given
    await client.newSession("/w", { SCG_HOME: "/h/front-scg" });
    await client.openSession("a", { SCG_HOME: "/h/front-scg" });
    const posts = hub.callsTo(/^POST \/api\/(new|open)-session/).map((c) => c.body);
    assert.deepEqual(posts, [
      { cwd: "/w" },
      {},
      { sessionId: "a" },
      { cwd: "/w", env: { SCG_HOME: "/h/front-scg" } },
      { sessionId: "a", env: { SCG_HOME: "/h/front-scg" } },
    ]);
  });

  test("session-scoped calls go through /s/<id>/api/...", async () => {
    await client.renameSession("a", "ENG-1 y");
    assert.equal(hub.sessions.get("a").sessionName, "ENG-1 y");
    assert.equal((await client.status("a")).busy, false);
    await client.steer("a", "hello");
    await client.steer("a", "hi", "steer");
    assert.equal((await client.history("a", { limit: 1 })).history[0].text, "hi");
    assert.equal((await client.history("a")).total, 2);
    // `before` (absolute) as the bridge's paginateHistory: the page ends just before it, `start` is absolute
    assert.deepEqual(await client.history("a", { limit: 1, before: 1 }), { history: [{ role: "user", text: "hello" }], total: 2, start: 0 });
    assert.deepEqual(hub.callsTo(/\/api\/history/).map((c) => c.url.split("?")[1]).slice(-3), ["limit=1", "limit=0", "limit=1&before=1"]);
    assert.deepEqual(
      hub.callsTo(/\/api\/steer/).map((c) => [c.url, c.body.mode]),
      [
        ["/s/a/api/steer", "followUp"],
        ["/s/a/api/steer", "steer"],
      ],
    );
  });

  test("HTTP errors and network errors become HubError", async () => {
    await assert.rejects(client.status("nope"), (e) => e instanceof HubError && e.status === 404 && /Unknown session/.test(e.message));
    const dead = createHubClient({ baseUrl: "http://127.0.0.1:1" });
    await assert.rejects(dead.listSessions(), (e) => e instanceof HubError && e.status === 0);
  });

  test("non-JSON and empty bodies", async () => {
    const srv = createServer((req, res) => {
      if (req.url === "/api/sessions") {
        res.writeHead(200);
        res.end("");
      } else {
        res.writeHead(500);
        res.end("boom");
      }
    });
    const port = await listen(srv);
    const c = createHubClient({ baseUrl: `http://127.0.0.1:${port}` });
    assert.deepEqual(await c.listSessions(), []);
    await assert.rejects(c.status("x"), (e) => e.status === 500 && /boom/.test(e.message));
    await new Promise((r) => srv.close(r));
  });
});
