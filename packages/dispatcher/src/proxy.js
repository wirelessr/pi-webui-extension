/**
 * Reverse proxy from :8729 to the front's own bridge UI, through the hub's
 * `/s/<frontId>/...` route (Phase 0 P1: identical to the bridge port, and it
 * keeps every request on PI_HUB_URL). The front is resolved by the id in
 * front.json on every request (its port changes on reload); when it is not
 * live the answer is `503 {error:"front_unavailable"}` and nothing is created
 * (design S1/S2).
 *
 * `GET /` and `/index.html` are rewritten to inject the hide style (session
 * list, its resize handle, the mobile sessions tab and the new-session modal)
 * and the window-refresh script (Deviation 12, exactly as measured in P1).
 * Everything else is piped untouched and unbuffered, so SSE streams flow; the
 * upstream request is aborted when the client goes away.
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const HIDE_STYLE = '#sidebar-left,#sidebar-resize,#mobile-nav .nav-btn[data-target="sessions"],#new-session-modal{display:none!important}';

// Poll status every second: while busy, the same event the app reattaches on
// (`visibilitychange`, a no-op while sending or hidden). The history-total
// fallback, with a baseline read at start, catches a turn that ran entirely
// between two polls.
export const REFRESH_SCRIPT = `<script>(function(){var last=null;
fetch('/api/history?limit=1').then(function(r){return r.json()}).then(function(h){if(last===null)last=h.total;}).catch(function(){});
setInterval(async function(){try{
  var s=await (await fetch('/api/status')).json();
  if(s.busy) document.dispatchEvent(new Event('visibilitychange'));
  var h=await (await fetch('/api/history?limit=1')).json();
  if(last!==null&&h.total!==last&&!s.busy) document.dispatchEvent(new Event('visibilitychange'));
  last=h.total;
}catch(e){}},1000);})();</script>`;

export const INJECTION = `<style id="dispatcher-hide">${HIDE_STYLE}</style>${REFRESH_SCRIPT}`;

/** Insert the style and script before `</head>` (appended when there is none). */
export function rewriteIndex(html) {
  const at = html.indexOf("</head>");
  return at < 0 ? html + INJECTION : html.slice(0, at) + INJECTION + html.slice(at);
}

const isIndex = (req) => req.method === "GET" && /^\/(index\.html)?(\?.*)?$/.test(req.url || "/");

function decoder(encoding) {
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  return null;
}

function sendJson(res, code, obj) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

/**
 * @param {object} o
 * @param {string} o.hubUrl
 * @param {() => ({sessionId: string}|null)} o.readFront — may throw (corrupt): answered 503
 * @param {() => Promise<Array<{sessionId: string}>>} o.listSessions
 * @returns {(req, res) => Promise<void>}
 */
export function createProxy({ hubUrl, readFront, listSessions }) {
  const hub = new URL(hubUrl);
  const doRequest = hub.protocol === "https:" ? httpsRequest : httpRequest;
  return async function handle(req, res) {
    let front = null;
    try {
      const id = readFront()?.sessionId;
      if (id) front = (await listSessions()).find((s) => s.sessionId === id) ?? null;
    } catch {
      front = null;
    }
    if (!front) {
      sendJson(res, 503, { error: "front_unavailable" });
      return;
    }
    const index = isIndex(req);
    const headers = { ...req.headers, host: hub.host };
    if (index) delete headers["accept-encoding"];
    const basePath = hub.pathname.replace(/\/+$/, "");
    const up = doRequest(
      {
        protocol: hub.protocol,
        hostname: hub.hostname,
        port: hub.port,
        path: `${basePath}/s/${encodeURIComponent(front.sessionId)}${req.url || "/"}`,
        method: req.method,
        headers,
      },
      (upRes) => {
        if (index && upRes.statusCode === 200) {
          const dec = decoder(upRes.headers["content-encoding"]);
          const body = dec ? upRes.pipe(dec) : upRes;
          const chunks = [];
          body.on("data", (c) => chunks.push(c));
          body.on("error", () => sendJson(res, 502, { error: "front_unreachable" }));
          body.on("end", () => {
            const h = { ...upRes.headers };
            delete h["content-length"];
            delete h["content-encoding"];
            delete h["transfer-encoding"];
            res.writeHead(200, h);
            res.end(rewriteIndex(Buffer.concat(chunks).toString("utf8")));
          });
          return;
        }
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        res.flushHeaders();
        upRes.pipe(res);
        // pipe() ends the client only on 'end': an upstream cut mid-stream
        // (front killed or reloaded during SSE) must end it too, or the client hangs.
        const endClient = () => {
          if (!res.writableEnded && !res.destroyed) res.end();
        };
        upRes.on("error", endClient);
        upRes.on("close", () => {
          if (!upRes.complete) endClient();
        });
      },
    );
    up.on("error", () => sendJson(res, 502, { error: "front_unreachable" }));
    // SSE cleanup: tear the upstream down when the browser goes away.
    res.on("close", () => up.destroy());
    req.pipe(up);
  };
}
