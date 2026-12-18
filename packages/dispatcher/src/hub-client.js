/**
 * Typed wrappers over the hub HTTP API. Everything goes through PI_HUB_URL:
 * session-scoped calls use the hub's `/s/<sessionId>/api/...` proxy, never a
 * remembered bridge port (ports move on reload).
 */

/** Default per-request timeout (the CLI's; the supervisor's init-front timeout is derived from it). */
export const HUB_TIMEOUT_MS = 5000;

export class HubError extends Error {
  constructor(message, status) {
    super(message);
    this.code = "hub_error";
    this.status = status;
  }
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl — PI_HUB_URL
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.timeoutMs] — per request
 */
export function createHubClient({ baseUrl, fetch: doFetch = globalThis.fetch, timeoutMs = HUB_TIMEOUT_MS }) {
  const root = baseUrl.replace(/\/+$/, "");
  async function call(method, path, body) {
    let res;
    try {
      res = await doFetch(`${root}${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new HubError(`${method} ${path}: ${err?.message ?? err}`, 0);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) throw new HubError(`${method} ${path}: HTTP ${res.status} ${data?.error ?? text}`.trim(), res.status);
    return data;
  }
  const s = (id) => `/s/${encodeURIComponent(id)}`;
  return {
    /** @returns {Promise<Array<{sessionId, sessionName, port, pid, cwd, lastActiveAt, busy}>>} */
    async listSessions() {
      const data = await call("GET", "/api/sessions");
      const list = Array.isArray(data) ? data : data?.sessions;
      return Array.isArray(list) ? list : [];
    },
    /** @returns {Promise<{pid: number}>} */
    async newSession(cwd, env) {
      const data = await call("POST", "/api/new-session", { ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) });
      return { pid: data?.pid };
    },
    /** Resume by id only: a name argument would rewrite the stored name (design F6). */
    async openSession(sessionId, env) {
      const data = await call("POST", "/api/open-session", env ? { sessionId, env } : { sessionId });
      return { pid: data?.pid };
    },
    renameSession: (sessionId, name) => call("POST", `${s(sessionId)}/api/rename-session`, { name }),
    status: (sessionId) => call("GET", `${s(sessionId)}/api/status`),
    /** `before` (absolute index): the page ends just before it. Never pass limit <= 0 for a bounded read: the bridge then returns everything. */
    history: (sessionId, { limit = 0, before } = {}) =>
      call("GET", `${s(sessionId)}/api/history?limit=${limit}${Number.isInteger(before) ? `&before=${before}` : ""}`),
    steer: (sessionId, message, mode = "followUp") => call("POST", `${s(sessionId)}/api/steer`, { message, mode }),
  };
}
