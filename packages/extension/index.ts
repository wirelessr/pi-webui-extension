/**
 * HTTP Bridge Extension (multi-session safe, with WebUI + SSE streaming)
 *
 * Uses Hono + zod-openapi for route definitions with auto-generated OpenAPI spec.
 * Swagger UI available at /api/docs.
 *
 * Route logic lives in bridge-app.js (testable via app.fetch).
 * This file wires real pi APIs + side effects into the app.
 */

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildOpenSessionCommand, buildSpawnCommand, findSessionCwd, SPAWN_ENV_MARKER, sessionShellArgv, stripSessionEnv } from "@wirelessr/pi-webui-components/session-spawn.js";
import { createBridgeApp } from "./bridge-app.js";
import * as helpers from "./helpers.js";
import { createRetitleTracker, generateRetitle, generateSessionName, placeholderName, resolveAutoNameConfig } from "./name-generator.js";
import { buildReloadCommand, dedupSessions, recoverStaleSessions as planRecoverStaleSessions } from "./session-helpers.js";
import { createSseBroadcast } from "./sse-broadcast.js";
import { buildUserTree } from "./tree-logic.js";
import { createTurnLifecycle, lastAssistantEndedOnError, stripPartial } from "./turn-lifecycle.js";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));

interface PendingRequest {
	resolve: (messages: any[]) => void;
	reject: (error: Error) => void;
	timeout: ReturnType<typeof setTimeout>;
}

interface IdleWaiter {
	resolve: () => void;
	timeout: ReturnType<typeof setTimeout>;
}


export default function (pi: ExtensionAPI) {
	const BASE_PORT = parseInt(process.env.PI_HTTP_PORT || "7331", 10);
	const HOST = process.env.PI_HTTP_HOST || "0.0.0.0";
	const BRIDGE_DIR = process.env.PI_BRIDGE_DIR || join(EXT_DIR, "data");

	let server: ReturnType<typeof createServer> | null = null;
	let actualPort = BASE_PORT;
	let pending: PendingRequest | null = null;
	// Fan-out: every viewer (attach streams from any number of tabs, plus the
	// sending client's own /api/prompt stream) is a client in this set and
	// receives the same turn events live. Client bookkeeping (broadcast,
	// per-client eviction, shared heartbeat) lives in sse-broadcast.js.
	const viewers = createSseBroadcast({
		onEvict: (client: any, reason: string) => serverLog(`sse client evicted (${client.origin}): ${reason}`),
	});

	let waitingForExtensionInput = false;
	let inputWatchdog: ReturnType<typeof setTimeout> | null = null;

	let idleWaiters: IdleWaiter[] = [];
	let pendingDone: any = null;
	// Compaction runs OUTSIDE the agent lifecycle (no agent_start/agent_end),
	// but it must still count as busy: the hub's stuck-stream self-heal kills
	// any stream whose session polls as idle, which used to abort the /compact
	// SSE ~5s in while the compaction kept running for a minute (its done then
	// died on a closed stream — silent, no feedback).
	let compacting = false;
	let historyRev = 0;
	// Counts agent loops in the current turn, so a late-attached page can tell
	// whether its stream covers the whole turn (adopt) or only its tail (reload).
	let turnLoops = 0;
	(pi as any).events?.on?.("scg:status", () => { historyRev++; });
	// The web-initiated prompt text, captured at the input event and recorded
	// into the replay buffer at the next agent_start — so a viewer that attaches
	// later (queued dispatch, another tab) renders the user bubble too, not just
	// the assistant's reply.
	let pendingUserText: string | null = null;
	// Per-run "the assistant has started replying" flag, reset on every
	// agent_start. It discriminates a mid-turn STEER's user message_start (fires
	// AFTER the assistant is under way) from the OPENING prompt's user
	// message_start (fires BEFORE any assistant output). Only a steer is
	// broadcast as a live user_message; the opening bubble is owned by the
	// pendingUserText path at agent_start. See the message_start handler.
	let assistantSeenThisRun = false;
	// Turn-active/busy tracking, finalize grace scheduling, and the coalescing
	// replay buffer all live in turn-lifecycle.js (pure, unit-tested — the
	// multi-loop/orphaned-turn bugs were here). This file only feeds pi events
	// in and delivers the done event out via onFinalize (below).
	const lifecycle = createTurnLifecycle({
		onFinalize: (event: any, wasActive: boolean) => finalizeTurn(event, wasActive),
	});
	let sessionFile: string | undefined;
	let sessionId: string | undefined;
	let sessionName: string | undefined;
	let discoveryFile: string | undefined;
	let sessionCtx: any = null;
	let sessionStartTime = Date.now();
	let autoNameAttempted = false;
	const retitle = createRetitleTracker();

	// Built-in commands loaded from pi's internal module
	let builtinCommands: { name: string; description: string }[] = [];
	try {
		const piEntryUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
		const piRequire = createRequire(piEntryUrl);
		const slashMod = piRequire("./core/slash-commands.js");
		if (slashMod?.BUILTIN_SLASH_COMMANDS) {
			builtinCommands = slashMod.BUILTIN_SLASH_COMMANDS as { name: string; description: string }[];
		}
	} catch {
		// Fallback: no builtins if module path changes in future pi versions
	}

	// ── Deps for createBridgeApp ─────────────────────────────────────

	const deps = {
		getActualPort: () => actualPort,
		getPid: () => process.pid,
		getStartedAt: () => sessionStartTime,
		getHistoryRev: () => historyRev,
	getCwd: () => sessionCtx?.cwd ?? process.cwd(),
		getIsBusy: () => lifecycle.isBusy() || compacting,
		getSessionFile: () => sessionFile,
		getSessionId: () => sessionId,
		getSessionName: () => sessionName,
		getSessionCtx: () => sessionCtx,
		getCommands: () => pi.getCommands(),
		setSessionName: (name: string) => pi.setSessionName(name),
		listModels: () => {
			const toInfo = (m: any) => ({
				provider: m.provider,
				id: m.id,
				name: m.name,
				contextWindow: m.contextWindow,
				vision: Array.isArray(m.input) && m.input.includes("image"),
				reasoning: !!m.reasoning,
				costInput: m.cost?.input,
				costOutput: m.cost?.output,
			});
			const current = sessionCtx?.model ? toInfo(sessionCtx.model) : null;
			const registry = sessionCtx?.modelRegistry;
			// getAvailable() is the full catalog — keep only providers with auth
			const models = (registry?.getAvailable() ?? [])
				.filter((m: any) => registry.hasConfiguredAuth(m))
				.map(toInfo);
			return { current, models };
		},
		setModel: async (provider: string, id: string) => {
			const registry = sessionCtx?.modelRegistry;
			if (!registry) return { ok: false, error: "Session not ready" };
			const model = registry.find(provider, id);
			if (!model) return { ok: false, error: `Unknown model: ${provider}/${id}` };
			const ok = await pi.setModel(model);
			if (!ok) return { ok: false, error: `No API key available for provider "${provider}"` };
			serverLog("model switched", { provider: model.provider, id: model.id });
			return { ok: true, model: { provider: model.provider, id: model.id, name: model.name, contextWindow: model.contextWindow } };
		},
		builtinCommands,
		listAllSessions,
		spawnNewSession,
		openSession,
		killSession,
		readSessionHistory,
		getSubagentEnd: (toolCallId: string) => lifecycle.fullEnd(toolCallId),
		getBranch: () => sessionCtx?.sessionManager?.getBranch?.(),
		expandInput,
		computeUsageStats,
		computeContextUsage,
		sendAndWait,
		sendAndStream,
		steer,
		compactAndStream,
		attachStream,
		saveUpload,
		isPendingOrSse: () => !!(pending || viewers.size() > 0),
		noteAbortRequested: () => lifecycle.noteAbortRequested(),
		getSessionTree: () =>
			buildUserTree(
				sessionCtx?.sessionManager?.getTree?.() ?? [],
				sessionCtx?.sessionManager?.getLeafId?.() ?? null,
			),
		navigateTree: async (targetId: string) => runTreeNavigation(targetId),
		reload: doReload,
		clientLog,
	};

	const app = createBridgeApp(deps);

	// ── Session spawn helper ─────────────────────────────────────────

	function bridgeLogPath(): string {
		return join(BRIDGE_DIR, "bridge.log");
	}

	function serverLog(message: string, data?: any): void {
		const prefix = `${new Date().toISOString()} [${actualPort}] [http-bridge]`;
		const dataStr = data ? ` ${JSON.stringify(data)}` : "";
		const line = `${prefix} ${message}${dataStr}`;
		try {
			appendFileSync(bridgeLogPath(), `${line}\n`);
		} catch {
			console.error(line);
		}
	}

	function clientLog(level: string, message: string, data?: any): void {
		const prefix = `${new Date().toISOString()} [${actualPort}] [client]`;
		const dataStr = data ? ` ${JSON.stringify(data)}` : "";
		const line = `${prefix} [${level}] ${message}${dataStr}`;
		try {
			appendFileSync(bridgeLogPath(), `${line}\n`);
		} catch {
			// Best effort — fall back to stderr if file write fails
			console.error(line);
		}
	}

	// ── Tree navigation ──────────────────────────────────────────────
	// The clean API (ctx.navigateTree) only exists on the COMMAND context,
	// which event handlers never receive — and pi.sendUserMessage explicitly
	// skips command dispatch (expandPromptTemplates: false), so there is no
	// in-process path to it. Instead: move the leaf on the (raw) session
	// manager, append a custom marker entry so the new leaf survives resume
	// (on load, leaf = last file entry), and reload the session — the
	// respawned process rebuilds the agent context from the new branch. This
	// reuses the exact ⟳ reload flow, same port, same session id.

	function runTreeNavigation(targetId: string): { ok: boolean; reload?: boolean; error?: string } {
		const sm = sessionCtx?.sessionManager;
		if (!sm?.getEntry || !sm.branch || !sm.appendCustomEntry) {
			return { ok: false, error: "Session not ready" };
		}
		if (!sm.getEntry(targetId)) {
			return { ok: false, error: `Entry ${targetId} not found` };
		}
		const oldLeafId = sm.getLeafId?.() ?? null;
		if (oldLeafId === targetId) {
			return { ok: true, reload: false };
		}
		try {
			sm.branch(targetId);
			sm.appendCustomEntry("webui-tree-nav", { from: oldLeafId, to: targetId });
		} catch (err: any) {
			serverLog("tree-nav: branch failed", { error: err?.message });
			return { ok: false, error: err?.message || "branch failed" };
		}
		serverLog("tree-nav: leaf moved, reloading session", { targetId, oldLeafId });
		// Let the HTTP response flush before the reload tears the bridge down.
		setTimeout(() => doReload(), 150);
		return { ok: true, reload: true };
	}

	function spawnNewSession(cwd?: string): { pid: number } {
		const cmd = buildSpawnCommand({ logFile: bridgeLogPath() });
		const [shell, ...shellArgs] = sessionShellArgv(cmd);
		const child = spawn(shell, shellArgs, {
			cwd: cwd || process.cwd(),
			detached: true,
			stdio: "ignore",
			// a session's own per-session env (e.g. the front's SCG_HOME) is not handed to sessions it spawns
			env: stripSessionEnv(process.env),
		});
		child.unref();
		if (!child.pid) throw new Error("Failed to spawn new session");
		return { pid: child.pid };
	}

	function openSession(sessionId: string, name?: string, cwd?: string): { pid: number } {
		const resolvedCwd = cwd || findSessionCwd(sessionId);
		const cmd = buildOpenSessionCommand({ sessionId, name, logFile: bridgeLogPath() });
		const [shell, ...shellArgs] = sessionShellArgv(cmd);
		const child = spawn(shell, shellArgs, {
			cwd: resolvedCwd || process.cwd(),
			detached: true,
			stdio: "ignore",
			env: stripSessionEnv(process.env),
		});
		child.unref();
		if (!child.pid) throw new Error("Failed to open session");
		return { pid: child.pid };
	}

	// Find the discovery file matching a piPid (from /api/status) or pid
	// (shell ppid), mark it intentionalClose, and return the shell pid
	// stored in that file so the caller can kill the correct process group.
	function markDiscoveryForClose(targetPid: number): number | undefined {
		try {
			const files = readdirSync(BRIDGE_DIR);
			for (const f of files) {
				if (!f.endsWith(".json")) continue;
				const fullPath = join(BRIDGE_DIR, f);
				try {
					const content = JSON.parse(readFileSync(fullPath, "utf-8"));
					// Match by piPid (process.pid from /api/status) or pid (shell ppid)
					if (content.piPid === targetPid || content.pid === targetPid) {
						content.intentionalClose = true;
						writeFileSync(fullPath, JSON.stringify(content, null, 2));
						serverLog(`killSession: marked ${f} as intentionalClose`);
						// content.pid is the shell ppid = process group leader.
						// Fall back to piPid only if shell pid missing.
						return content.pid ?? content.piPid;
					}
				} catch {
					// Skip
				}
			}
		} catch {
			// Dir doesn't exist
		}
		return undefined;
	}

	function killSession(piPid: number): boolean {
		try {
			serverLog(`killSession: piPid=${piPid}`);
			// piPid (from /api/status = process.pid) is the pi process, NOT the
			// process group leader. The group leader is the shell whose pid is
				// stored as content.pid in the discovery file. Killing -piPid hits a
				// non-existent group, falls back to direct kill, and orphans the shell
				// (which keeps the discovery file looking alive). Resolve the shell pid
				// via the discovery file and kill THAT group.
			const shellPid = markDiscoveryForClose(piPid);
			const groupPid = shellPid ?? piPid;
			// kill(-1) signals every process, kill(-0) the caller's own group: never use a group id <= 1.
			const groupKillable = groupPid > 1;
			// Kill the shell's process group to clean up the shell + children.
			// But pi may have setsid'd into its own group (e.g. when launched
			// directly rather than via the hub's sh -c wrapper), so the group
			// kill can succeed without reaching pi. Always send SIGTERM to piPid
			// directly as well — group kill cleans up the shell, direct kill
			// guarantees pi dies.
			try {
				if (!groupKillable) throw new Error(`refusing group kill for pid ${groupPid}`);
				process.kill(-groupPid, "SIGTERM");
				serverLog(`killSession: killed process group -${groupPid}`);
			} catch (err: any) {
				serverLog(`killSession: group kill failed (${err.message})`);
			}
			try {
				process.kill(piPid, "SIGTERM");
				serverLog(`killSession: sent SIGTERM to piPid=${piPid}`);
			} catch (err: any) {
				serverLog(`killSession: direct kill failed (${err.message})`);
			}
			return true;
		} catch (err: any) {
			serverLog(`killSession: failed: ${err.message}`);
			return false;
		}
	}

	function doReload() {
		const sessionPath = sessionFile;
		if (!sessionPath) return;
		const logFile = bridgeLogPath();
		const cmd = buildReloadCommand({ port: actualPort, sessionPath, name: sessionName, logFile });
		const [shell, ...shellArgs] = sessionShellArgv(cmd);
		spawn(shell, shellArgs, {
			detached: true,
			stdio: "ignore",
		});
		// Delete discovery file on exit (after spawn), not before.
		// If spawn fails, the old process is still alive with its discovery file intact,
		// preventing orphan sessions with no discovery file.
		const oldDiscoveryFile = discoveryFile;
		serverLog(`reload: pi pid=${process.pid} ppid=${process.ppid} pgid=${process.ppid}`);
		const oldShPid = process.ppid;
		process.on("exit", () => {
			if (oldDiscoveryFile) {
				try { unlinkSync(oldDiscoveryFile); } catch {}
			}
			serverLog(`reload exit: killing process group -${oldShPid}`);
			// An orphaned pi has ppid 1: kill(-1) would signal every process.
			if (oldShPid > 1) {
				try { process.kill(-oldShPid, "SIGTERM"); } catch (err: any) {
					serverLog(`reload exit: kill failed: ${err.message}`);
				}
			}
		});
		setTimeout(() => process.exit(0), 100);
	}

	// ── Agent event handlers ──────────────────────────────────────────

	// An agent_start/agent_end pair also fires for each *subagent* run (spawned
	// via the subagent tool), on the same emitter. Those belong to an ephemeral
	// child session, NOT our turn — if we let a subagent's agent_end clear
	// ourTurnActive, the rest of the main turn is orphaned (never streamed, no
	// done, isBusy left toggled → the "斷更 / stuck busy" bug). Skip any lifecycle
	// event whose session is positively a different or ephemeral session than the
	// bridge's own. Conservative: when the session can't be identified we fall
	// through, so the main session's events are never skipped.
	function isForeignAgentEvent(ctx: any): boolean {
		const sid = ctx?.sessionManager?.getSessionId?.();
		if (sid && sessionId && sid !== sessionId) return true;
		if (ctx?.sessionManager?.isPersisted?.() === false) return true;
		return false;
	}

	// Deliver the end of a turn: send/buffer the done event, resolve any pending
	// RPC + idle waiters. Called by the lifecycle after the grace window expired
	// with no continuation (busy/turn-active state is already cleared there).
	function finalizeTurn(event: any, wasActive: boolean): void {
		const loopCount = Math.max(1, turnLoops);
		turnLoops = 0;
		if (wasActive) {
			// Every finished turn changes history: bump so idle pages (the hub's
			// and the dispatcher window's 5s poll) reload it even when another
			// viewer consumed the done event and no pendingDone was buffered.
			const prevHistoryRev = historyRev;
			historyRev++;
			const messages = event.messages ?? [];
			const doneEvent = {
				type: "done",
				text: helpers.extractText(messages),
				toolCalls: helpers.extractToolCalls(messages),
				thinking: helpers.extractThinking(messages),
				messageCount: messages.length,
				messages,
				historyRev,
				prevHistoryRev,
				loopCount,
			};

			let delivered = false;
			if (viewers.size() > 0) {
				// done = end of stream for every viewer; each re-attaches on the
				// next turn (ensureActiveAttached / busy poll).
				viewers.broadcast(doneEvent);
				viewers.closeAll();
				delivered = true;
			}
			if (pending) {
				const p = pending;
				pending = null;
				clearTimeout(p.timeout);
				p.resolve(messages);
				delivered = true;
			}
			if (!delivered) {
				// SSE disconnected (client navigated away). Buffer the done event
				// so attachStream can deliver it when the client reconnects.
				pendingDone = doneEvent;
				serverLog("finalizeTurn: SSE disconnected, buffered done event");
			}
		} else {
			if (viewers.size() > 0 || pending) {
				serverLog("finalizeTurn: turn not active", {
					clients: viewers.size(),
					hasPending: !!pending,
					waitingForExtensionInput,
				});
			}
		}

		const waiters = idleWaiters;
		idleWaiters = [];
		for (const w of waiters) {
			clearTimeout(w.timeout);
			w.resolve();
		}
	}

	pi.on("agent_start", (_event: any, ctx: any) => {
		const foreign = isForeignAgentEvent(ctx);
		serverLog(`agent_start fired: ourTurnActive=${lifecycle.isTurnActive()} isBusy(before)=${lifecycle.isBusy()} clients=${viewers.size()} foreign=${foreign} sid=${ctx?.sessionManager?.getSessionId?.()} persisted=${ctx?.sessionManager?.isPersisted?.()}`);
		if (foreign) return;
		// Any agent_start is a (re)start of the current turn's work — a fresh
		// prompt, or a continuation loop (retry after backoff, post-compaction, or
		// a queued message). The lifecycle cancels a pending finalize, and if the
		// finalize already fired (a retry whose backoff outran the grace window)
		// re-asserts the turn so the rest of it streams again — the hub sees
		// isBusy=true on its next poll, re-attaches, and replays the buffer.
		const { reasserted } = lifecycle.agentStart();
		turnLoops++;
		if (reasserted) serverLog("agent_start: re-asserting ourTurnActive (orphaned continuation)");
		// A fresh loop: the next user message_start is an opening prompt (owned by
		// pendingUserText below), not a steer, until the assistant starts replying.
		assistantSeenThisRun = false;
		if (pendingUserText != null) {
			// Buffer-only, never live-broadcast: the only client connected this
			// early is the sender's own prompt stream, which already rendered its
			// bubble. Attach viewers join later and get it via replay, ordered
			// before agent_start so the user bubble renders above the reply.
			lifecycle.recordEvent({ type: "user_message", text: pendingUserText });
			pendingUserText = null;
		}
		writeTurnEvent({ type: "agent_start" });
	});

	pi.on("agent_end", (event: any, ctx: any) => {
		const foreign = isForeignAgentEvent(ctx);
		const willRetry = event?.willRetry === true;
		serverLog(`agent_end fired: ourTurnActive=${lifecycle.isTurnActive()} clients=${viewers.size()} hasPending=${!!pending} foreign=${foreign} willRetry=${willRetry} sid=${ctx?.sessionManager?.getSessionId?.()} persisted=${ctx?.sessionManager?.isPersisted?.()}`);
		if (foreign) return;
		// The lifecycle keeps the turn alive on willRetry, otherwise schedules the
		// finalize after a grace window (long when the loop ended on a retryable
		// error, short otherwise) — see turn-lifecycle.js for the full rationale.
		const endedOnError = lastAssistantEndedOnError(event?.messages ?? []);
		const { scheduled, graceMs } = lifecycle.agentEnd(event, { willRetry, endedOnError });
		if (scheduled) serverLog(`agent_end: scheduling finalize in ${graceMs}ms (endedOnError=${endedOnError})`);
		retitle.onAgentEnd(event?.messages);
	});

	// agent_settled, not agent_end: it fires only after retries, compaction and
	// queued follow-ups are done, so the first run's reply is final.
	pi.on("agent_settled", (_event: any, ctx: any) => {
		if (isForeignAgentEvent(ctx)) return;
		applyRetitleDecision(retitle.onSettled(sessionName));
	});

	// Only decided outcomes (retitle/drop) log; wait/none fire on every settle.
	function applyRetitleDecision(d: any): void {
		if (d.action === "drop") {
			serverLog(`retitle: dropped (${d.reason})`);
			return;
		}
		if (d.action !== "retitle") return;
		const cfg = resolveAutoNameConfig();
		generateRetitle(d.userText, d.assistantText, cfg.apiKey, { apiUrl: cfg.apiUrl, model: cfg.model }).then((title) => {
			if (!title) {
				serverLog("retitle: null-title");
				return;
			}
			if (!retitle.canApply(sessionName)) {
				serverLog("retitle: skipped-renamed");
				return;
			}
			// session_info_changed stores the normalized name and writes discovery.
			pi.setSessionName(title);
			serverLog(`retitle: applied: ${title}`);
		}).catch((err) => {
			serverLog(`retitle: error: ${err.message}`);
		});
	}

	pi.on("input", (event: any) => {
		if (waitingForExtensionInput && event.source === "extension") {
			waitingForExtensionInput = false;
			lifecycle.beginTurn();
			// Reset the steer discriminator the moment a new turn's opening prompt
			// is accepted, not a step later at agent_start. beginTurn() flips
			// isTurnActive true immediately, so a stale assistantSeenThisRun left
			// true by the PREVIOUS turn would make this opening prompt's user
			// message_start (if pi emits it before agent_start) pass the steer
			// guard and double-render (once here, once via pendingUserText).
			assistantSeenThisRun = false;
			pendingUserText = typeof event.text === "string" ? event.text : null;
			if (inputWatchdog) {
				clearTimeout(inputWatchdog);
				inputWatchdog = null;
			}
		}

		// Auto-name session on first user prompt (fire-and-forget)
		if (!autoNameAttempted && !sessionName && typeof event.text === "string" && event.text.trim().length > 0) {
			autoNameAttempted = true;
			retitle.onPrompt(event.text);
			const nameCfg = resolveAutoNameConfig();
			if (!nameCfg.enabled) {
				serverLog(`auto-name: disabled via PI_AUTO_NAME=0`);
				retitle.onNoPlaceholder();
			} else {
				serverLog(`auto-name: attempting (apiKey=${nameCfg.apiKey ? "yes" : "no"}, model=${nameCfg.model}, textLen=${event.text.length})`);
				generateSessionName(event.text, nameCfg.apiKey, { apiUrl: nameCfg.apiUrl, model: nameCfg.model }).then((name) => {
					if (sessionName) {
						serverLog(`auto-name: skipped, already named`);
						retitle.onNoPlaceholder();
						return;
					}
					if (name) {
						sessionName = name;
						pi.setSessionName(name);
						serverLog(`auto-named session: ${name}`);
						try { writeDiscovery(); } catch { /* best effort */ }
						retitle.onNoPlaceholder();
						return;
					}
					const placeholder = placeholderName(event.text);
					pi.setSessionName(placeholder);
					// Read back pi's stored (normalized) name: the tracker compares it
					// verbatim. Not sessionCtx, which is null in --no-session processes.
					const stored = pi.getSessionName();
					sessionName = stored;
					serverLog(`auto-name: skipped, using placeholder`);
					serverLog(`auto-named session: ${stored}`);
					try { writeDiscovery(); } catch { /* best effort */ }
					if (nameCfg.apiKey) {
						applyRetitleDecision(retitle.onPlaceholder(stored));
					} else {
						// No key: the title call never ran, so neither can a retitle.
						retitle.onNoPlaceholder();
					}
				}).catch((err) => {
					serverLog(`auto-name error: ${err.message}`);
					// The first turn must not wait forever for a placeholder that never comes.
					try { retitle.onNoPlaceholder(); } catch { /* best effort */ }
				});
			}
		}
	});

	pi.on("turn_start", (event: any) => {
		serverLog(`turn_start fired: turnIndex=${event.turnIndex} ourTurnActive=${lifecycle.isTurnActive()} isBusy=${lifecycle.isBusy()}`);
		writeTurnEvent({ type: "turn_start", turnIndex: event.turnIndex });
	});

	pi.on("turn_end", (event: any) => {
		serverLog(`turn_end fired: turnIndex=${event.turnIndex} ourTurnActive=${lifecycle.isTurnActive()} isBusy=${lifecycle.isBusy()}`);
		writeTurnEvent({ type: "turn_end", turnIndex: event.turnIndex });
	});

	pi.on("message_update", (event: any) => {
		if (!lifecycle.isTurnActive()) return;
		const ae = event.assistantMessageEvent;
		if (!ae) return;

		const forwardTypes = [
			"text_start", "text_delta", "text_end",
			"thinking_start", "thinking_delta", "thinking_end",
			"toolcall_start", "toolcall_delta", "toolcall_end",
		];
		if (forwardTypes.includes(ae.type)) {
			writeTurnEvent(ae);
		}
	});

	// Native message_start is pi's source of truth for a mid-turn STEER bubble.
	// pi fires message_start(role:"user") both for the opening prompt (BEFORE any
	// assistant output) and for a steer (AFTER the assistant has started) — we
	// forward ONLY the steer as a live user_message. The opening prompt's bubble
	// is already owned by the pendingUserText path at agent_start, so forwarding
	// it here would double-render. Discriminator: assistantSeenThisRun (set when
	// the assistant's own message_start fires, reset on agent_start).
	pi.on("message_start", (event: any) => {
		const role = event?.message?.role;
		if (role === "assistant") {
			assistantSeenThisRun = true;
			return;
		}
		if (role !== "user") return;
		// Not a steer: no turn in flight, or the assistant hasn't started (opening
		// prompt). A steer lands only while the turn is active AND mid-reply.
		if (!lifecycle.isTurnActive() || !assistantSeenThisRun) return;
		const text = messageText(event?.message);
		if (typeof text === "string" && text.length > 0) {
			// writeTurnEvent records into the replay buffer at the true injection
			// point (buffer is NOT reset on steer) and fans out live — so a
			// late-joiner replays [assistant-so-far][user][assistant-continuation].
			writeTurnEvent({ type: "user_message", text });
		}
	});

	pi.on("tool_execution_start", (event: any) => {
		writeTurnEvent({
			type: "tool_execution_start",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			args: event.args,
		});
	});

	pi.on("tool_execution_update", (event: any) => {
		writeTurnEvent({
			type: "tool_execution_update",
			toolCallId: event.toolCallId,
			partialResult: event.partialResult,
		});
	});

	pi.on("tool_execution_end", (event: any) => {
		writeTurnEvent({
			type: "tool_execution_end",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			isError: event.isError,
			result: event.result,
		});
	});

	pi.on("session_info_changed", (event: any) => {
		sessionName = event.name;
		writeDiscovery();
	});

	// ── SSE helpers ───────────────────────────────────────────────────

	function writeSseSafe(res: any, data: any): void {
		try {
			res.write(`data: ${JSON.stringify(data)}\n\n`);
		} catch (err) {
			serverLog("writeSseSafe failed:", err);
		}
	}

	// Record a turn event into the replay buffer (coalesced — see
	// turn-lifecycle.js) and stream it live to every connected viewer.
	// Buffering happens regardless of attachment so events that occur while all
	// clients are switched away are not lost.
	function writeTurnEvent(data: any): void {
		// Strip the provider's growing `partial` snapshot (no client reads it) for
		// both the buffer and the live feed; stripPartial copies, never mutates.
		const ev = stripPartial(data);
		if (!lifecycle.recordEvent(ev)) return;
		viewers.broadcast(ev);
	}

	// Flatten a pi AgentMessage's content (string or content-block array) to
	// plain text — used to surface a steer's user message for the live bubble.
	function messageText(msg: any): string {
		const c = msg?.content;
		if (typeof c === "string") return c;
		if (Array.isArray(c)) {
			return c.map((b: any) => (typeof b === "string" ? b : b?.type === "text" ? (b.text ?? "") : "")).join("");
		}
		return "";
	}

	function sendSseError(message: string): void {
		viewers.broadcast({ type: "error", message });
		viewers.closeAll();
	}

	function attachStream(res: any): boolean {
		// Allow attach if agent is busy, or if there's a buffered done event.
		// Any number of viewers can attach concurrently (fan-out); the sender's
		// /api/prompt stream is just another viewer, never stolen from.
		if (!lifecycle.isBusy() && !pendingDone) return false;
		// If the agent already ended while no client was connected, deliver the
		// buffered done event on a one-shot stream — first attacher consumes it.
		if (pendingDone) {
			serverLog("attachStream: sending buffered done event");
			writeSseSafe(res, pendingDone);
			try {
				res.end();
			} catch {}
			pendingDone = null;
			return true;
		}
		const client = viewers.add(res, "attach");
		res.onClose = () => {
			serverLog("attachStream: client disconnected");
			viewers.remove(client);
		};
		// Replay the current turn's events so the joining client rebuilds the
		// in-progress assistant message, then continues live. Synchronous: no pi
		// event can interleave between here and the return, and other viewers'
		// live feeds are untouched.
		serverLog(`attachStream: attached viewer, replaying ${lifecycle.bufferedCount()} buffered events (clients=${viewers.size()})`);
		for (const ev of lifecycle.bufferedEvents()) {
			if (!viewers.has(client)) break;
			viewers.writeTo(client, ev);
		}
		return true;
	}

	function saveUpload(data: Uint8Array, ext: string): string {
		const filename = `pi-webui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
		const filePath = join(tmpdir(), filename);
		writeFileSync(filePath, data);
		serverLog(`saveUpload: saved ${filePath} (${data.byteLength} bytes)`);
		return filePath;
	}

	// ── Skill / template expansion ─────────────────────────────────────

	function expandSkillCommand(text: string): string {
		const { isSkill, skillName, args } = helpers.parseSkillCommand(text);
		if (!isSkill) return text;

		const commands = pi.getCommands();
		const skill = commands.find((cmd) => cmd.name === `skill:${skillName}`);
		if (!skill) return text;

		const filePath = skill.sourceInfo?.path;
		if (!filePath) return text;

		try {
			const content = readFileSync(filePath, "utf-8");
			const body = helpers.stripFrontmatter(content).trim();
			const baseDir = dirname(filePath);
			const skillBlock = `<skill name="${skillName}" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch {
			return text;
		}
	}

	function expandPromptTemplate(text: string): string {
		const { isTemplate, templateName, args } = helpers.parsePromptTemplate(text);
		if (!isTemplate) return text;

		const commands = pi.getCommands();
		const template = commands.find((cmd) => cmd.source === "prompt" && cmd.name === templateName);
		if (!template) return text;

		const filePath = template.sourceInfo?.path;
		if (!filePath) return text;

		try {
			const content = readFileSync(filePath, "utf-8");
			const body = helpers.stripFrontmatter(content).trim();
			return helpers.substituteArgs(body, helpers.parseCommandArgs(args));
		} catch {
			return text;
		}
	}

	function expandInput(text: string): string {
		let expanded = expandSkillCommand(text);
		if (expanded === text) {
			expanded = expandPromptTemplate(text);
		}
		return expanded;
	}

	// ── General helpers ───────────────────────────────────────────────

	function writeDiscovery() {
		if (!discoveryFile || !sessionId) return;
		const lanIp = getLanIp();
		// An orphaned pi has ppid 1 (init): storing that would make killSession signal -1, i.e. every process.
		const shellPid = process.ppid > 1 ? process.ppid : process.pid;
		serverLog(`writeDiscovery: pid=${process.pid} ppid=${process.ppid} → storing pid=${shellPid}`);
		try {
			writeFileSync(
				discoveryFile,
				JSON.stringify(
					{
						port: actualPort,
						host: HOST,
						lanIp,
						url: lanIp ? `http://${lanIp}:${actualPort}` : `http://localhost:${actualPort}`,
						sessionFile,
						sessionId,
						sessionName,
						cwd: process.cwd(),
						pid: shellPid,
						piPid: process.pid,
						// keys of a per-session spawn env (PI_SESSION_SPAWN_ENV): recoverStaleSessions leaves
						// such a session for its owner (the dispatcher's init-front) to reopen with that env
						spawnEnv: process.env[SPAWN_ENV_MARKER] || null,
						startedAt: Date.now(),
					},
					null,
					2,
				),
			);
		} catch {
			// Best effort
		}
	}

	function isPidAlive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	function getLanIp(): string | null {
		try {
			const nets = networkInterfaces();
			for (const name of Object.keys(nets)) {
				const net = nets[name];
				if (!net) continue;
				for (const addr of net) {
					if (addr.family === "IPv4" && !addr.internal) {
						return addr.address;
					}
				}
			}
		} catch {
			// ignore
		}
		return null;
	}

	function recoverStaleSessions() {
		planRecoverStaleSessions({
			listDiscoveryFiles: () => {
				try {
					return readdirSync(BRIDGE_DIR).filter((f) => f.endsWith(".json"));
				} catch {
					return [];
				}
			},
			readDiscovery: (file) => {
				try {
					return JSON.parse(readFileSync(join(BRIDGE_DIR, file), "utf-8"));
				} catch {
					return null;
				}
			},
			isPidAlive,
			ownSessionId: sessionId,
			sessionFileExists: (p) => existsSync(p),
			// Atomic claim: rename throws if another starting bridge already
			// renamed it, so only one process wins.
			claimFn: (file) => {
				try {
					renameSync(join(BRIDGE_DIR, file), join(BRIDGE_DIR, `${file}.recovering`));
					return true;
				} catch {
					return false;
				}
			},
			releaseClaimFn: (file) => {
				try { unlinkSync(join(BRIDGE_DIR, `${file}.recovering`)); } catch {}
			},
			deleteDiscoveryFn: (file) => {
				try { unlinkSync(join(BRIDGE_DIR, file)); } catch {}
			},
			openSessionFn: (sid, name, cwd) => openSession(sid, name, cwd),
			logFn: serverLog,
		});
	}

	function findFreePort(start: number, host: string): Promise<number> {
		return new Promise((resolve, reject) => {
			function tryPort(port: number): void {
				if (port > start + 1000) {
					reject(new Error(`No free port in range ${start}-${start + 1000}`));
					return;
				}
				const tester = createNetServer();
				tester.once("error", (err: any) => {
					if (err.code === "EADDRINUSE") tryPort(port + 1);
					else reject(err);
				});
				tester.once("listening", () => tester.close(() => resolve(port)));
				tester.listen(port, host);
			}
			tryPort(start);
		});
	}

	function waitForIdle(timeoutMs: number): Promise<void> {
		if (!lifecycle.isBusy()) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				idleWaiters = idleWaiters.filter((w) => w.resolve !== resolve);
				reject(new Error("Timeout waiting for agent to become idle"));
			}, timeoutMs);
			idleWaiters.push({ resolve, timeout });
		});
	}

	async function readSessionHistory(filePath: string | undefined, limit: number = 0, offset: number = 0, opts: { before?: number; align?: string } = {}): Promise<{ history: any[]; total: number; start?: number }> {
		// Prefer the active branch: sessions are trees (fork / tree navigation),
		// and a linear file read would interleave entries from every branch.
		try {
			const branch = sessionCtx?.sessionManager?.getBranch?.();
			if (Array.isArray(branch)) {
				return helpers.paginateHistory(helpers.parseHistoryEntries(branch), limit, offset, opts);
			}
		} catch {
			// Fall through to the file read
		}
		if (!filePath || !existsSync(filePath)) return { history: [], total: 0 };
		const data = await readFile(filePath, "utf-8");
		const allHistory = helpers.parseHistoryData(data);
		return helpers.paginateHistory(allHistory, limit, offset, opts);
	}

	function listAllSessions(): any[] {
		const sessions: any[] = [];
		try {
			const files = readdirSync(BRIDGE_DIR);
			for (const f of files) {
				if (!f.endsWith(".json")) continue;
				try {
					const content = JSON.parse(readFileSync(join(BRIDGE_DIR, f), "utf-8"));
					// A session marked intentionalClose was killed via the UI; even
					// if the orphaned shell is still alive, don't surface it.
					if (content.intentionalClose) continue;
					// Same liveness rule as recoverStaleSessions and the hub: the pi process, not its shell wrapper.
					const livenessPid = content.piPid ?? content.pid;
					if (livenessPid && isPidAlive(livenessPid)) sessions.push(content);
				} catch {
					// Skip
				}
			}
		} catch {
			// Dir doesn't exist
		}
		return dedupSessions({
			sessions,
			unlinkFn: (name) => { try { unlinkSync(join(BRIDGE_DIR, name)); } catch {} },
			killGroupFn: (pid) => { if (!(pid > 1)) return false; try { process.kill(-pid, "SIGTERM"); return true; } catch { return false; } },
			killFn: (pid) => { try { process.kill(pid, "SIGTERM"); } catch {} },
			logFn: (msg) => serverLog(`listAllSessions: ${msg}`),
		});
	}

	function computeUsageStats(): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cacheHitRate: number | null; totalCost: number } {
		try {
			const entries = sessionCtx?.sessionManager?.getEntries();
			return helpers.computeUsageStats(entries);
		} catch {
			return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null, totalCost: 0 };
		}
	}

	function computeContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } {
		try {
			const ctx = sessionCtx?.getContextUsage?.();
			if (ctx) return { tokens: ctx.tokens, contextWindow: ctx.contextWindow, percent: ctx.percent };
		} catch {
			// Best effort
		}
		return { tokens: null, contextWindow: 0, percent: null };
	}

	// ── Send message (shared logic) ───────────────────────────────────

	async function sendAndWait(
		message: string,
		timeoutMs: number,
	): Promise<any[]> {
		pendingDone = null;
		await waitForIdle(30000);

		let watchdogReject: ((e: Error) => void) | null = null;
		const responsePromise = new Promise<any[]>((resolve, reject) => {
			watchdogReject = reject;
			pending = {
				resolve,
				reject,
				timeout: setTimeout(() => {
					pending = null;
					waitingForExtensionInput = false;
					lifecycle.abandonTurn();
					pendingUserText = null;
					try { sessionCtx?.abort(); } catch {}
					reject(new Error("Agent response timeout"));
				}, timeoutMs),
			};
		});

		const expanded = expandInput(message);
		waitingForExtensionInput = true;
		inputWatchdog = setTimeout(() => {
			if (waitingForExtensionInput) {
				waitingForExtensionInput = false;
				lifecycle.abandonTurn();
				pendingUserText = null;
				if (pending) { clearTimeout(pending.timeout); pending = null; }
				if (watchdogReject) watchdogReject(new Error("Agent did not start processing the message (input event not received)"));
			}
		}, 10000);

		try {
			pi.sendUserMessage(expanded);
		} catch (err) {
			if (inputWatchdog) { clearTimeout(inputWatchdog); inputWatchdog = null; }
			waitingForExtensionInput = false;
			pending = null;
			throw err;
		}

		return responsePromise;
	}

	async function compactAndStream(res: any, customInstructions?: string): Promise<void> {
		if (!sessionCtx) {
			try { res.write('data: {"type":"error","message":"No session context"}\n\n'); } catch {}
			try { res.end(); } catch {}
			return;
		}

		const heartbeat = setInterval(() => {
			try { res.write(": heartbeat\n\n"); } catch {}
		}, 15000);

		// Diagnostic only — the compaction keeps running server-side; its done
		// will be lost if the client is gone by then.
		res.onClose = () => serverLog("compactAndStream: client disconnected mid-compact");

		// Send a system message so the browser shows immediate feedback
		try {
			res.write(`data: ${JSON.stringify({ type: "compact_start" })}\n\n`);
		} catch {}

		compacting = true;
		serverLog("compactAndStream: compaction started");
		try {
			sessionCtx.compact({
				customInstructions: customInstructions || undefined,
				onComplete: (result: any) => {
					compacting = false;
					serverLog("compactAndStream: compaction complete", { tokensBefore: result?.tokensBefore ?? null });
					clearInterval(heartbeat);
					const tokensBefore = result?.tokensBefore ?? null;
					const summary = result?.summary ?? "";
					const doneEvent = {
						type: "done",
						text: summary,
						toolCalls: [],
						thinking: "",
						messageCount: 0,
						compact: true,
						tokensBefore,
					};
					try {
						res.write(`data: ${JSON.stringify(doneEvent)}\n\n`);
						res.end();
					} catch (err) {
						serverLog("compactAndStream: write failed:", err);
					}
				},
				onError: (err: Error) => {
					compacting = false;
					serverLog("compactAndStream: compaction failed", { error: err.message });
					clearInterval(heartbeat);
					// Send as done (not error) so browser doesn't trigger history reload
					const doneEvent = {
						type: "done",
						text: `Compact failed: ${err.message}`,
						toolCalls: [],
						thinking: "",
						messageCount: 0,
						compact: true,
						tokensBefore: null,
					};
					try {
						res.write(`data: ${JSON.stringify(doneEvent)}\n\n`);
						res.end();
					} catch {}
				},
			});
		} catch (err: any) {
			compacting = false;
			clearInterval(heartbeat);
			try {
				res.write(`data: ${JSON.stringify({ type: "error", message: err.message })}\n\n`);
				res.end();
			} catch {}
		}
	}

	async function sendAndStream(
		message: string,
		_timeoutMs: number,
		res: any,
	): Promise<void> {
		pendingDone = null;
		try {
			await waitForIdle(30000);
		} catch (err: any) {
			writeSseSafe(res, { type: "error", message: err?.message || "Timeout waiting for agent to become idle" });
			res.end();
			return;
		}

		// The sender's own stream is a viewer like any attach — other tabs
		// watching this session keep their streams.
		const client = viewers.add(res, "prompt");
		res.onClose = () => {
			serverLog("sendAndStream: client disconnected");
			viewers.remove(client);
		};

		const expanded = expandInput(message);
		waitingForExtensionInput = true;

		inputWatchdog = setTimeout(() => {
			if (waitingForExtensionInput) {
				serverLog("input watchdog: agent did not start processing message");
				waitingForExtensionInput = false;
				lifecycle.abandonTurn();
				pendingUserText = null;
				sendSseError("Agent did not start processing the message (input event not received)");
			}
		}, 10000);

		try {
			pi.sendUserMessage(expanded);
		} catch (err) {
			if (inputWatchdog) { clearTimeout(inputWatchdog); inputWatchdog = null; }
			waitingForExtensionInput = false;
			sendSseError(err instanceof Error ? err.message : String(err));
		}
	}

	// Mid-turn steer or follow-up: inject a user message into the running turn.
	// Fire-and-forget (no SSE response of its own) — the sender is already an
	// attached viewer, so the bubble + continuation reach it via the broadcast
	// echo from the native message_start handler, keeping rendering single-owner.
	// A follow-up lands inside the same agent run (pi's outer loop), after the
	// assistant has replied, so that echo covers it too.
	function steer(message: string, mode: "steer" | "followUp" = "steer"): { ok: boolean; error?: string } {
		const expanded = expandInput(message);
		if (lifecycle.isBusy()) {
			// The turn is streaming: pi queues this — a steer is delivered after the
			// current tool calls and before the next LLM call, a follow-up when the
			// agent would otherwise stop. deliverAs is
			// honored only while streaming; pi checks isStreaming synchronously so
			// there is no race with a turn that is about to end.
			try {
				pi.sendUserMessage(expanded, { deliverAs: mode });
				return { ok: true };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		}
		// Idle race: the turn ended between the client seeing "busy" and this
		// request landing, so pi runs it as a fresh turn (deliverAs ignored when
		// not streaming). Set up the opening path — as sendAndStream does, minus
		// its own SSE response — so the user bubble is recorded into the replay
		// buffer at agent_start; a late attach (the hub's busy poll /
		// ensureActiveAttached, or another tab) replays it.
		pendingDone = null;
		waitingForExtensionInput = true;
		inputWatchdog = setTimeout(() => {
			if (waitingForExtensionInput) {
				serverLog("steer idle watchdog: agent did not start processing message");
				waitingForExtensionInput = false;
				lifecycle.abandonTurn();
				pendingUserText = null;
			}
		}, 10000);
		try {
			pi.sendUserMessage(expanded);
			return { ok: true };
		} catch (err) {
			if (inputWatchdog) { clearTimeout(inputWatchdog); inputWatchdog = null; }
			waitingForExtensionInput = false;
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	// ── HTTP server ───────────────────────────────────────────────────

	pi.on("session_tree", (event: any) => {
		serverLog("session_tree: leaf moved", { oldLeafId: event.oldLeafId, newLeafId: event.newLeafId });
	});

	pi.on("session_start", async (event: any, ctx: any) => {
		// Subagent sessions (--no-session) are ephemeral in-memory sessions.
		// Don't start an HTTP bridge or write discovery files for them.
		if (!ctx.sessionManager?.isPersisted()) return;

		sessionCtx = ctx;
		sessionFile = ctx.sessionManager?.getSessionFile() ?? undefined;
		sessionId = event.sessionId ?? ctx.sessionManager?.getSessionId();
		sessionName = ctx.sessionManager?.getSessionName() ?? undefined;

		try {
			mkdirSync(BRIDGE_DIR, { recursive: true });
		} catch {
			// Best effort
		}
		recoverStaleSessions();

		try {
			actualPort = await findFreePort(BASE_PORT, HOST);
		} catch (err) {
			if (ctx.hasUI) {
				ctx.ui.notify(`HTTP bridge: failed to find free port — ${err}`, "error");
			}
			return;
		}

		if (sessionId) {
			discoveryFile = join(BRIDGE_DIR, `${sessionId}.json`);
		}

		server = createServer(async (req, res) => {
			// Bridge Node's IncomingMessage to Hono's Request
			const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
			const method = req.method || "GET";
			const headers = new Headers();
			for (const [key, val] of Object.entries(req.headers)) {
				if (val) headers.set(key, Array.isArray(val) ? val.join(", ") : val);
			}
			// Collect body as raw bytes — string concatenation would corrupt
			// binary uploads (PNG bytes are not valid UTF-8).
			let body: Buffer | undefined;
			if (method !== "GET" && method !== "HEAD") {
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				if (chunks.length > 0) body = Buffer.concat(chunks);
			}
			const request = new Request(url, { method, headers, body });

			try {
				const response = await app.fetch(request);
				res.writeHead(response.status, Object.fromEntries(response.headers));
				if (response.body) {
					const reader = response.body.getReader();
					let clientClosed = false;
					res.on("close", () => {
						if (!res.writableEnded) {
							clientClosed = true;
							serverLog("client disconnected during stream");
							// Cancelling the reader errors the TransformStream writer,
							// which fires the SSE wrapper's onClose for THIS stream only.
							// Do not touch the viewer set here: this close event may
							// belong to an older socket than the currently attached SSE.
							reader.cancel().catch(() => {});
						}
					});
					while (true) {
						const { done, value } = await reader.read();
						if (done || clientClosed) break;
						res.write(value);
					}
				}
				res.end();
			} catch (err: any) {
				serverLog("request handler error:", err);
				if (!res.headersSent) {
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: err.message }));
				}
			}
		});

		server.on("error", (err: any) => {
			if (err.code === "EADDRINUSE") {
				actualPort++;
				server?.listen(actualPort, HOST);
			} else if (ctx.hasUI) {
				ctx.ui.notify(`HTTP bridge error: ${err}`, "error");
			}
		});

		server.listen(actualPort, HOST, () => {
			writeDiscovery();
			if (ctx.hasUI) {
				const lanIp = getLanIp();
				const displayHost = lanIp || HOST;
				ctx.ui.notify(
					`HTTP bridge: http://${displayHost}:${actualPort} (session: ${sessionId ?? "?"})`,
					"info",
				);
			}
		});
	});

	pi.on("session_shutdown", () => {
		server?.close();
		server = null;

		if (pending) {
			clearTimeout(pending.timeout);
			pending.reject(new Error("Session shutting down"));
			pending = null;
		}

		sendSseError("Session shutting down");

		waitingForExtensionInput = false;
		lifecycle.shutdown();
		pendingUserText = null;
		compacting = false;
		if (inputWatchdog) { clearTimeout(inputWatchdog); inputWatchdog = null; }

		const waiters = idleWaiters;
		idleWaiters = [];
		for (const w of waiters) {
			clearTimeout(w.timeout);
			w.resolve();
		}

		if (discoveryFile && existsSync(discoveryFile)) {
			try {
				const content = JSON.parse(readFileSync(discoveryFile, "utf-8"));
				if (content.intentionalClose) {
					unlinkSync(discoveryFile);
					serverLog("session_shutdown: intentional close, deleted discovery file");
				} else {
					serverLog("session_shutdown: keeping discovery file for auto-recover");
				}
			} catch {
				// Can't read, delete as fallback
				try { unlinkSync(discoveryFile); } catch {}
			}
		}
	});
}
