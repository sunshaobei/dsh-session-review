/**
 * dsh-session-review — host half.
 *
 * Tracks the files modified in the CURRENT session (per-session, from the
 * session's own `tool/result` events carrying `meta.diffs` — the exact
 * before/after hunks of every successful edit/write call) and serves them
 * through one fenced JSON API under `/session-review/api`:
 *
 *   files.list {sessionId, cwd?} -> {root, files:[{path,name,created,opCount,hunkCount,changedAt,abs}]}
 *   files.diff {sessionId, path} -> {root, path, hunks:[{tool,seq,time,oldText,newText}]}
 *   files.read {sessionId, path} -> {kind:'text'|'binary', content?, truncated?}
 *
 * No git involvement: the hunks ARE this session's edits (a worktree diff
 * would include pre-session uncommitted changes). State is rebuilt lazily
 * from the persisted session log on first read (page reloads keep the list).
 *
 * The route applies the same browser-trust fence as the /api gateway (Host
 * loopback or the web runtime's trustedHosts, plus same-origin browser
 * markers). All operations are session-scoped; the session's authoritative
 * cwd comes from the session store, the client list-summary cwd and the
 * process cwd are fallbacks for the pre-hydration window.
 */

import { open, stat, unlink, writeFile as fsWriteFile } from "node:fs/promises";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** Plugin identity for cordis.yml rows. */
const name = "dsh-session-review";

/** Services required before mounting: webserver routes, session store, trusted hosts. */
const inject = ["webServer", "sessions", "webRuntime"];

/** Sessions kept in memory (LRU by last read; older sessions are replayed on demand). */
const MAX_SESSIONS = 200;
/** Files tracked per session. */
const MAX_FILES_PER_SESSION = 200;
/** Diff hunks kept per file (per call; sequential). */
const MAX_HUNKS_PER_FILE = 200;
/** Per-hunk text ceiling (chars) — the tail is cut with a truncated marker. */
const MAX_HUNK_TEXT = 64 * 1024;
/** Pending write calls kept per state (FIFO eviction). */
const MAX_PENDING = 4096;
/** Request JSON body bound. */
const BODY_LIMIT = 1 << 20;
/** files.read text ceiling (bytes). */
const MAX_READ = 512 * 1024;
/** Leading bytes sniffed for NUL before decoding as text. */
const BINARY_SNIFF = 8192;

/** One API failure with its wire code and HTTP status. */
class FileReviewError extends Error {
	constructor(code, message, status = 400) {
		super(message);
		this.code = code;
		this.status = status;
	}
}

/** Message text of an unknown thrown value. */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/* --------------------------------- paths ---------------------------------- */

/** Normalize a caller-supplied path to an absolute, resolved path or throw fs-error. */
export function requireAbsolute(path) {
	if (typeof path !== "string" || (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path))) {
		throw new FileReviewError("fs-error", `"${String(path)}" is not an absolute path`);
	}
	return resolve(path);
}

/** Whether `target` lies under `base` (or equals it), separator- and (win32) case-tolerant. */
export function isWithin(base, target, platform = process.platform) {
	const norm = (value) => value.replace(/[\\/]+/g, "/").replace(/\/$/, "");
	const b = norm(base);
	const t = norm(target);
	if (platform === "win32") {
		const lb = b.toLowerCase();
		const lt = t.toLowerCase();
		return lt === lb || lt.startsWith(`${lb}/`);
	}
	return t === b || t.startsWith(`${b}/`);
}

/**
 * Resolve one diff `path` from a tool result against a session cwd:
 * absolute paths pass through, relative paths resolve under the cwd.
 * Returns undefined when the result cannot be located (relative path with
 * no cwd) — the caller skips such entries.
 */
export function normalizeDiffPath(cwd, path) {
	if (typeof path !== "string" || path === "") return undefined;
	const abs = isAbsolute(path) ? resolve(path) : cwd !== undefined && cwd !== "" ? resolve(cwd, path) : undefined;
	if (abs === undefined) return undefined;
	if (cwd !== undefined && cwd !== "" && !isWithin(cwd, abs)) return undefined;
	return abs;
}

/** Relative path of `abs` under `cwd` (or the absolute path when no cwd). */
export function relPathOf(cwd, abs) {
	if (cwd === undefined || cwd === "") return abs;
	try {
		const rel = relative(cwd, abs);
		return rel === "" ? abs : rel;
	} catch {
		return abs;
	}
}

/* ------------------------------- state core -------------------------------- */

/** One tracked file's accumulated session changes. */
function createFileEntry(abs, cwd) {
	return {
		abs,
		path: relPathOf(cwd, abs),
		name: abs.slice(abs.lastIndexOf("/") + 1),
		created: false,
		/** Presentation hunks (meta.diffs) — display only, NEVER used for undo. */
		hunks: [],
		/** Precise per-call records derived from tool arguments. */
		calls: [],
		ops: [],
		changedAt: 0
	};
}

/** Cap one hunk's text (chars) — long replacements keep head+tail. */
function capText(text) {
	if (typeof text !== "string" || text.length <= MAX_HUNK_TEXT) return { text: text ?? "", truncated: false };
	return { text: `${text.slice(0, MAX_HUNK_TEXT)}\n… [truncated]`, truncated: true };
}

/** Split text into lines (trailing newline adds no empty tail line). */
export function linesOf(text) {
	const value = typeof text === "string" ? text : "";
	if (value === "") return [];
	const lines = value.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** LCS cell budget before diffCount degenerates to whole-block tallies. */
const LCS_CELL_BUDGET = 4_000_000;

/**
 * Line-level add/del tallies between two texts (classic LCS). Degenerates to
 * del=oldLines/add=newLines when the DP matrix would exceed the budget.
 */
export function diffCount(oldText, newText) {
	const oldLines = linesOf(oldText);
	const newLines = linesOf(newText);
	const n = oldLines.length;
	const m = newLines.length;
	if (n === 0 && m === 0) return { add: 0, del: 0 };
	if (n * m > LCS_CELL_BUDGET) return { add: m, del: n };
	const dp = [];
	for (let r = 0; r <= n; r++) dp.push(new Array(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	let add = 0;
	let del = 0;
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (oldLines[i] === newLines[j]) {
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			del++;
			i++;
		} else {
			add++;
			j++;
		}
	}
	del += n - i;
	add += m - j;
	return { add, del };
}

/**
 * Reverse-apply one file's recorded CALLS (last first, literal single
 * replacement each) to reconstruct the pre-session text. Call records come
 * from tool arguments (`old_string`/`new_string`), which are the exact
 * literals the tools replaced — unlike presentation hunks. Writes carry no
 * old literal; `beforeOfWrite(i)` resolves call i's pre-write snapshot and
 * may return undefined (no snapshot) — the whole reconstruction then fails.
 * Returns the restored text, or undefined when it cannot be reconstructed.
 */
export function reverseApplyCalls(content, calls, beforeOfWrite) {
	let text = typeof content === "string" ? content : "";
	for (let i = calls.length - 1; i >= 0; i--) {
		const call = calls[i];
		if (call.tool === "write") return beforeOfWrite(i);
		if (call.newText === "" && call.oldText === "") continue;
		const at = text.indexOf(call.newText);
		if (at < 0) return undefined;
		text = text.slice(0, at) + call.oldText + text.slice(at + call.newText.length);
	}
	return text;
}

/**
 * Apply ONE session event to a per-session state. Pure: returns a new state
 * (or the same reference when nothing changed). `state` shape:
 *   { files: Map<abs, FileEntry>, pendingCalls: Map<callId, {tool, abs, …}>,
 *     dismissed: Set<abs>, lastSeq }
 *
 * - `tool/call` (edit/write) -> parse the exact arguments (`old_string`/
 *   `new_string` or `content`) and hold them pending until the result lands.
 * - `tool/result` (ok) -> commit the pending call record under its file;
 *   presentation hunks from `meta.diffs` are stored for display only.
 *   Recording a change for a dismissed (saved/undone) file un-dismisses it.
 */
export function reduceEvent(state, event, cwd) {
	if (event === null || typeof event !== "object") return state;
	const type = event.type;
	const seq = typeof event.seq === "number" ? event.seq : -1;
	if (state.lastSeq !== undefined && seq >= 0 && seq <= state.lastSeq) return state;
	const data = event.data ?? {};
	if (type === "tool/call") {
		if (data.name === "edit" || data.name === "write") {
			const callId = String(data.callId ?? "");
			if (callId === "") return state;
			let pendingInfo;
			try {
				const args = typeof data.arguments === "string" ? JSON.parse(data.arguments) : data.arguments ?? {};
				const abs = normalizeDiffPath(cwd, args.file_path);
				if (abs === undefined) pendingInfo = undefined;
				else if (data.name === "edit") {
					pendingInfo = {
						tool: "edit",
						abs,
						oldText: typeof args.old_string === "string" ? args.old_string : "",
						newText: typeof args.new_string === "string" ? args.new_string : ""
					};
				} else {
					pendingInfo = {
						tool: "write",
						abs,
						newText: typeof args.content === "string" ? args.content : ""
					};
				}
			} catch {
				pendingInfo = undefined;
			}
			const pending = new Map(state.pendingCalls);
			if (pendingInfo !== undefined && !pending.has(callId)) {
				if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
				pending.set(callId, pendingInfo);
			}
			return { ...state, pendingCalls: pending, lastSeq: seq >= 0 ? seq : state.lastSeq };
		}
		return seq >= 0 && state.lastSeq !== undefined ? { ...state, lastSeq: seq } : state;
	}
	if (type === "tool/result") {
		const callId = String(data.message?.source?.callId ?? "");
		const isError = data.message?.content?.[0]?.isError === true;
		const pendingInfo = callId !== "" ? state.pendingCalls.get(callId) : undefined;
		if (pendingInfo !== undefined) {
			const pending = new Map(state.pendingCalls);
			pending.delete(callId);
			state = { ...state, pendingCalls: pending };
		}
		if (isError) {
			return seq >= 0 && state.lastSeq !== undefined ? { ...state, lastSeq: seq } : state;
		}
		const diffs = Array.isArray(data.meta?.diffs) ? data.meta.diffs : undefined;
		if (pendingInfo === undefined && (diffs === undefined || diffs.length === 0)) {
			return seq >= 0 && state.lastSeq !== undefined ? { ...state, lastSeq: seq } : state;
		}
		let files = state.files;
		let dismissed = state.dismissed;
		const touch = (abs) => {
			let entry = files.get(abs);
			if (entry === undefined) {
				if (files.size >= MAX_FILES_PER_SESSION) return undefined;
				entry = createFileEntry(abs, cwd);
				files = new Map(files);
				files.set(abs, entry);
			}
			if (dismissed !== undefined && dismissed.has(abs)) {
				dismissed = new Set(dismissed);
				dismissed.delete(abs);
			}
			return entry;
		};
		let touched = false;
		const op = { tool: pendingInfo?.tool ?? "edit", seq, time: event.time ?? 0 };
		// 1) commit the precise call record (undo/tally source of truth)
		if (pendingInfo !== undefined) {
			const entry = touch(pendingInfo.abs);
			if (entry !== undefined) {
				touched = true;
				files = new Map(files);
				// write creations carry no presentation diffs (before === null);
				// a write over an identical file is indistinguishable here and
				// misjudged as a creation — the undo path re-checks snapshots.
				const isCreate = pendingInfo.tool === "write" && (diffs === undefined || diffs.length === 0);
				const counts =
					pendingInfo.tool === "edit"
						? diffCount(pendingInfo.oldText, pendingInfo.newText)
						: { add: linesOf(pendingInfo.newText).length, del: 0 };
				const call = {
					tool: pendingInfo.tool,
					callId,
					seq,
					time: event.time ?? 0,
					create: isCreate,
					oldText: pendingInfo.tool === "edit" ? pendingInfo.oldText : null,
					newText: pendingInfo.newText,
					addLines: counts.add,
					delLines: counts.del
				};
				const updated = {
					...entry,
					created: entry.created || isCreate,
					calls: [...entry.calls, call],
					ops: [...entry.ops, op],
					changedAt: event.time ?? 0
				};
				files.set(pendingInfo.abs, updated);
			}
		}
		// 2) presentation hunks (display only)
		if (diffs !== undefined && diffs.length > 0) {
			const added = [];
			for (const diff of diffs) {
				if (diff === null || typeof diff !== "object") continue;
				const abs = normalizeDiffPath(cwd, diff.path);
				if (abs === undefined) continue;
				const entry = touch(abs);
				if (entry === undefined) continue;
				if (entry.hunks.length >= MAX_HUNKS_PER_FILE) continue;
				const oldCap = capText(diff.oldText);
				const newCap = capText(diff.newText);
				const counts = diffCount(oldCap.text, newCap.text);
				added.push({ abs, entry, oldCap, newCap, counts });
			}
			if (added.length > 0) {
				touched = true;
				files = new Map(files);
				for (const { abs, entry, oldCap, newCap, counts } of added) {
					const updated = {
						...entry,
						ops: [...entry.ops, op],
						hunks: [...entry.hunks, { tool: op.tool, seq, time: event.time ?? 0, oldText: oldCap.text, newText: newCap.text, addLines: counts.add, delLines: counts.del, truncated: oldCap.truncated || newCap.truncated }],
						changedAt: event.time ?? 0
					};
					files.set(abs, updated);
				}
			}
		}
		if (!touched) return seq >= 0 && state.lastSeq !== undefined ? { ...state, lastSeq: seq } : state;
		return { ...state, files, dismissed, lastSeq: seq >= 0 ? seq : state.lastSeq };
	}
	return seq >= 0 && state.lastSeq !== undefined ? { ...state, lastSeq: seq } : state;
}

/** Fresh empty per-session state. */
export function createState() {
	return { files: new Map(), pendingCalls: new Map(), dismissed: new Set(), lastSeq: -1 };
}

/** Replay a full event log into a fresh state (used for log backfill). */
export function stateFromEvents(events, cwd) {
	let state = createState();
	for (const event of events ?? []) state = reduceEvent(state, event, cwd);
	return state;
}

/* --------------------------------- fence ----------------------------------- */

/** First value of a header entry (node gives string | string[] | undefined). */
const header = (headers, key) => {
	const raw = headers?.[key];
	if (raw === undefined) return undefined;
	return Array.isArray(raw) ? raw[0] : String(raw);
};

/** Parse a Host header value into a URL (hostname/port split); undefined when malformed. */
function parseAuthority(value) {
	if (value === undefined) return undefined;
	try {
		return new URL(`http://${value}`);
	} catch {
		return undefined;
	}
}

/** Loopback hostname test (IPv4 127/8, IPv6 ::1 — Node keeps the brackets — localhost). */
function isLoopbackHostname(hostname) {
	return (
		hostname === "localhost" ||
		hostname === "::1" ||
		hostname === "[::1]" ||
		/^127\.\d+\.\d+\.\d+$/.test(hostname)
	);
}

/** Whether the request authority matches a trustedHosts entry (hostname, plus port when the entry carries one). */
function isTrustedAuthority(hostUrl, trustedHosts) {
	return trustedHosts.some((entry) => {
		if (typeof entry !== "string" || entry === "") return false;
		const entryUrl = parseAuthority(entry);
		if (entryUrl === undefined) return false;
		if (entryUrl.port === "") return entryUrl.hostname === hostUrl.hostname;
		return entryUrl.host === hostUrl.host;
	});
}

/** Decide whether one plugin request may reach the API: trusted Host + same-origin browser markers. */
export function isTrustedApiRequest(request, trustedHosts) {
	const host = header(request.headers, "host");
	if (host === undefined) return false;
	const hostUrl = parseAuthority(host);
	if (hostUrl === undefined) return false;
	if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
	if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
	const origin = header(request.headers, "origin");
	if (origin === undefined) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}

/* --------------------------------- session --------------------------------- */

/**
 * Resolve a session's authoritative working directory: the session header's
 * cwd wins; the caller's list-summary cwd is the hydrating fallback; the
 * process cwd is the last resort.
 */
function sessionCwdOf(ctx, sessionId, clientCwd) {
	if (typeof sessionId === "string" && sessionId !== "") {
		const headerCwd = ctx.sessions.get(sessionId)?.header?.cwd;
		if (typeof headerCwd === "string" && headerCwd !== "") return headerCwd;
	}
	if (typeof clientCwd === "string" && clientCwd !== "") return requireAbsolute(clientCwd);
	return process.cwd();
}

/** Live append-only event log of one session (undefined when not hydrated). */
function sessionEventsOf(ctx, sessionId) {
	return ctx.sessions.get(sessionId)?.events;
}

/* -------------------------------- file read -------------------------------- */

/** Read one workspace file (bounded UTF-8 text, binary sniff). */
async function readWorkspaceFile(abs) {
	const stats = await stat(abs).catch((error) => {
		throw new FileReviewError("fs-error", `cannot stat "${abs}": ${messageOf(error)}`, 404);
	});
	if (!stats.isFile()) throw new FileReviewError("fs-error", `"${abs}" is not a regular file`);
	const handle = await open(abs, "r").catch((error) => {
		throw new FileReviewError("fs-error", `cannot open "${abs}": ${messageOf(error)}`);
	});
	try {
		const sniff = Buffer.alloc(BINARY_SNIFF);
		const sniffed = await readFull(handle, sniff, 0);
		if (sniffed.subarray(0, Math.min(sniffed.length, BINARY_SNIFF)).includes(0)) {
			return { kind: "binary", size: stats.size };
		}
		const limit = Math.min(stats.size, MAX_READ);
		const buf = Buffer.alloc(limit);
		await readFull(handle, buf, 0);
		return {
			kind: "text",
			content: buf.toString("utf8"),
			truncated: stats.size > MAX_READ,
			size: stats.size
		};
	} catch (error) {
		if (error instanceof FileReviewError) throw error;
		throw new FileReviewError("fs-error", `cannot read "${abs}": ${messageOf(error)}`);
	} finally {
		await handle.close().catch(() => {});
	}
}

/** Fill `buf` from `position` looping over short reads; returns the bytes actually read. */
async function readFull(handle, buf, position) {
	let total = 0;
	while (total < buf.length) {
		const { bytesRead } = await handle.read(buf, total, buf.length - total, position + total);
		if (bytesRead <= 0) break;
		total += bytesRead;
	}
	return buf.subarray(0, total);
}

/* --------------------------------- routing --------------------------------- */

/** Read and parse one JSON request body (size-capped). */
async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const part = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
		size += part.length;
		if (size > BODY_LIMIT) throw new FileReviewError("bad-request", "request body too large");
		chunks.push(part);
	}
	if (chunks.length === 0) return {};
	const text = Buffer.concat(chunks).toString("utf8");
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== "object") return {};
		return parsed;
	} catch {
		throw new FileReviewError("bad-request", "request body is not valid JSON");
	}
}

/** Write one JSON response. */
function writeJson(res, status, body) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}

const writeOk = (res, value) => writeJson(res, 200, { ok: true, value });
const writeError = (res, error) => {
	const fr = error instanceof FileReviewError;
	const status = fr ? error.status : 500;
	const code = fr ? error.code : "internal";
	writeJson(res, status, { ok: false, error: { code, message: messageOf(error) } });
};

/** Build the fenced POST-dispatch route handler bound to the API table. */
export function routeHandler(fence, api) {
	return async (req, res) => {
		if (!fence(req)) {
			writeJson(res, 403, { ok: false, error: { code: "forbidden", message: "forbidden" } });
			return;
		}
		if (req.method !== "POST") {
			writeJson(res, 405, { ok: false, error: { code: "method-error", message: "method not allowed" } });
			return;
		}
		const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
		const prefix = "/session-review/api/";
		const method = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : undefined;
		if (method === undefined || method.includes("/")) {
			writeJson(res, 404, { ok: false, error: { code: "not-found", message: "unknown session-review API method" } });
			return;
		}
		try {
			const payload = await readJsonBody(req);
			const handler = api[method];
			if (handler === undefined) {
				throw new FileReviewError("not-found", `unknown session-review API method "${method}"`, 404);
			}
			writeOk(res, await handler(payload ?? {}));
		} catch (error) {
			writeError(res, error);
		}
	};
}

/* ------------------------------ API table ---------------------------------- */

/** Resolve the state of one session (lazy log backfill when not tracked). */
function stateOf(ctx, stateCache, sessionId, clientCwd) {
	let entry = stateCache.get(sessionId);
	if (entry === undefined || entry.hydrated === false) {
		const cwd = sessionCwdOf(ctx, sessionId, clientCwd);
		const events = sessionEventsOf(ctx, sessionId);
		if (entry === undefined) {
			entry = {
				state: events === undefined ? createState() : stateFromEvents(events, cwd),
				cwd,
				hydrated: events !== undefined,
				/** Live before-snapshots: callId -> Promise<content|null|undefined>. */
				snapshots: new Map(),
				/** Dismiss memory (saved/undone files): abs -> log watermark. Loaded
				 *  from the persisted store so application restarts keep it; an
				 *  edit after the watermark re-lists the file via reapplyDismiss. */
				dismissLog: new Map(dismissStore.get(sessionId) ?? []),
				sessionId,
				at: 0
			};
			stateCache.set(sessionId, entry);
		}
		if (events !== undefined) {
			// replay (first read, or the session hydrated after our empty
			// backfill) — then re-apply the dismiss memory so saved/undone
			// files do not resurrect on page refresh
			const replayed = stateFromEvents(events, cwd);
			entry.state = reapplyDismiss(replayed, entry.dismissLog);
			entry.cwd = cwd;
			entry.hydrated = true;
		}
	}
	entry.at = Date.now();
	return entry;
}

/** LRU-touch the session cache (evict beyond MAX_SESSIONS). */
function touchCache(stateCache, sessionId) {
	if (stateCache.size > MAX_SESSIONS) {
		let oldest = null;
		let oldestAt = Infinity;
		for (const [id, entry] of stateCache) {
			if (entry.at < oldestAt) {
				oldestAt = entry.at;
				oldest = id;
			}
		}
		if (oldest !== null) stateCache.delete(oldest);
	}
	void sessionId;
}

/**
 * Row list of one session state, newest-changed first, dismissed excluded.
 * Edit tallies come from the exact arguments; write tallies prefer the
 * call's live before-snapshot (true before/after diff) and fall back to
 * whole-content additions when no snapshot exists (log replay / creation).
 */
async function listRows(cacheEntry) {
	const { state } = cacheEntry;
	const rows = [];
	for (const entry of state.files.values()) {
		if (state.dismissed?.has(entry.abs)) continue;
		let add = 0;
		let del = 0;
		for (const call of entry.calls ?? []) {
			if (call.tool === "write" && cacheEntry.snapshots !== undefined) {
				const before = await cacheEntry.snapshots.get(call.callId)?.catch(() => undefined);
				if (typeof before === "string") {
					const counts = diffCount(before, call.newText);
					add += counts.add;
					del += counts.del;
					continue;
				}
			}
			add += call.addLines ?? 0;
			del += call.delLines ?? 0;
		}
		rows.push({
			path: entry.path,
			name: entry.name,
			abs: entry.abs,
			created: entry.created,
			opCount: entry.ops.length,
			hunkCount: entry.hunks.length,
			addLines: add,
			delLines: del,
			changedAt: entry.changedAt
		});
	}
	rows.sort((a, b) => b.changedAt - a.changedAt || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return rows;
}

/** Write one file's text content (undo path). */
async function writeWorkspaceFile(abs, content) {
	await fsWriteFile(abs, content, "utf8").catch((error) => {
		throw new FileReviewError("fs-error", `cannot write "${abs}": ${messageOf(error)}`);
	});
}

/** Delete one file the session created (undo of a creation). */
async function deleteWorkspaceFile(abs) {
	const stats = await stat(abs).catch(() => undefined);
	if (stats === undefined) return false;
	if (!stats.isFile()) throw new FileReviewError("fs-error", `"${abs}" is not a regular file`);
	await unlink(abs).catch((error) => {
		throw new FileReviewError("fs-error", `cannot delete "${abs}": ${messageOf(error)}`);
	});
	return true;
}

/** Mark abs-listed files dismissed on one cached state entry. */
/**
 * Re-apply the dismiss memory to a freshly replayed state (dismissals
 * survive page reloads within one host process). Each dismiss remembers the
 * log watermark at that moment:
 *  - a file with NO calls after its watermark is dropped entirely (still
 *    dismissed — saved/undone and never touched since);
 *  - a file edited after its dismissal keeps ONLY its post-watermark calls,
 *    so its +/- tallies and undo baseline restart from the re-edit — the
 *    same semantics dismissPaths applies live.
 */
function reapplyDismiss(state, dismissLog) {
	if (dismissLog === undefined || dismissLog.size === 0) return state;
	const files = new Map(state.files);
	const dismissed = new Set(state.dismissed ?? []);
	for (const [abs, watermark] of dismissLog) {
		const entry = files.get(abs);
		if (entry === undefined) continue;
		const later = (entry.calls ?? []).filter((call) => call.seq > watermark);
		if (later.length === 0) {
			files.delete(abs);
			dismissed.add(abs);
			continue;
		}
		dismissed.delete(abs);
		files.set(abs, { ...entry, calls: later, ops: later.map((call) => ({ tool: call.tool, seq: call.seq, time: call.time })), created: later[0].create, changedAt: later[later.length - 1].time });
	}
	return { ...state, files, dismissed };
}

/**
 * Reset one file's tracking baseline: drop its entry (calls, tallies, the
 * works) and its snapshots, and remember the dismissal with the current log
 * watermark. The next edit re-creates the entry from scratch — the fresh
 * tool/call snapshot becomes the new pre-change baseline, so +/- tallies
 * and undo both start over from the re-edit.
 */
function dismissPaths(cacheEntry, absList) {
	const files = new Map(cacheEntry.state.files);
	const dismissed = new Set(cacheEntry.state.dismissed ?? []);
	for (const abs of absList) {
		const entry = files.get(abs);
		if (entry !== undefined) {
			for (const call of entry.calls ?? []) cacheEntry.snapshots?.delete(call.callId);
			files.delete(abs);
		}
		cacheEntry.dismissLog?.set(abs, cacheEntry.state.lastSeq ?? 0);
		dismissed.add(abs);
	}
	cacheEntry.state = { ...cacheEntry.state, files, dismissed };
	touchDismissStore(cacheEntry.sessionId, cacheEntry.dismissLog);
}

/* --------------------------- dismiss persistence --------------------------- */

/** In-memory mirror of the persisted dismiss store (sessionId -> Map<abs, watermark>). */
let dismissStore = new Map();

/** Dismiss-memory store file under $DSH_HOME. Null when DSH_HOME is unset —
 *  the deployment then keeps the pure in-memory behavior (and tests, which
 *  run without DSH_HOME, never touch a real user directory). */
function dismissStoreFile() {
	let home = "";
	try { home = String(process.env.DSH_HOME || ""); } catch { /* ignore */ }
	if (home === "") return null;
	return join(home, "storages", "session-review", "dismiss.json");
}

/** Total dismiss entries across sessions; oldest sessions evict first. */
const MAX_DISMISS_ENTRIES = 4000;

/** Load the persisted dismiss store (sessionId -> Map<abs, watermark>).
 *  Corrupt or missing files yield an empty store (fail-open). */
function loadDismissStore() {
	const file = dismissStoreFile();
	if (file === null) return new Map();
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const store = new Map();
		if (parsed !== null && typeof parsed === "object") {
			for (const [sessionId, entries] of Object.entries(parsed)) {
				if (entries === null || typeof entries !== "object" || Array.isArray(entries)) continue;
				const byAbs = new Map();
				for (const [abs, watermark] of Object.entries(entries)) {
					if (typeof watermark === "number" && Number.isFinite(watermark)) byAbs.set(abs, watermark);
				}
				if (byAbs.size > 0) store.set(sessionId, byAbs);
			}
		}
		return store;
	} catch {
		return new Map();
	}
}

let dismissSaveTimer = null;
/** Persist the in-memory store to disk (debounced; atomic tmp + rename). */
function persistDismissStore() {
	const file = dismissStoreFile();
	if (file === null) return;
	try {
		const payload = {};
		for (const [sessionId, byAbs] of dismissStore) {
			const entries = {};
			for (const [abs, watermark] of byAbs) entries[abs] = watermark;
			payload[sessionId] = entries;
		}
		const dir = dirname(file);
		mkdirSync(dir, { recursive: true });
		const tmp = `${file}.${Date.now()}.tmp`;
		writeFileSync(tmp, JSON.stringify(payload), "utf8");
		renameSync(tmp, file);
	} catch (error) {
		console.log("[session-review] dismiss 持久化失败: " + String((error && error.message) || error));
	}
}

function scheduleDismissSave() {
	if (dismissSaveTimer !== null) clearTimeout(dismissSaveTimer);
	dismissSaveTimer = setTimeout(() => {
		dismissSaveTimer = null;
		persistDismissStore();
	}, 200);
}

/** Re-read the persisted store into the in-memory mirror (simulates a process restart). */
function reloadDismissStore() {
	dismissStore = loadDismissStore();
	return dismissStore;
}

/** Record one session's dismiss log in the store and schedule a save. */
function touchDismissStore(sessionId, dismissLog) {
	if (sessionId === undefined || sessionId === "") return;
	if (dismissLog !== undefined && dismissLog.size > 0) dismissStore.set(sessionId, new Map(dismissLog));
	else dismissStore.delete(sessionId);
	let total = 0;
	for (const entries of dismissStore.values()) total += entries.size;
	if (total > MAX_DISMISS_ENTRIES) {
		for (const [sid, entries] of dismissStore) {
			if (total <= MAX_DISMISS_ENTRIES) break;
			total -= entries.size;
			dismissStore.delete(sid);
		}
	}
	scheduleDismissSave();
}

/**
 * Undo one tracked file. Priority order:
 *  1. created files (no baseline) -> delete the file;
 *  2. a live baseline snapshot exists -> write it back verbatim (exact);
 *  3. otherwise reverse-apply the precise call arguments (last first);
 *     aborts untouched when a literal cannot be located.
 * The file is then dismissed.
 * @returns the undo outcome row.
 */
async function undoFile(cacheEntry, file) {
	const tracked = cacheEntry.state.files.get(file.abs);
	if (tracked === undefined || (tracked.calls ?? []).length === 0) {
		throw new FileReviewError("undo-unavailable", `"${file.path}" 缺少可撤销的调用记录`, 409);
	}
	const snapshotOf = (call) => (cacheEntry.snapshots?.get(call.callId) ?? Promise.resolve(undefined)).catch(() => undefined);
	// the FIRST call's before-snapshot IS the pre-session content
	const firstBefore = await snapshotOf(tracked.calls[0]);
	if (typeof firstBefore === "string") {
		await writeWorkspaceFile(tracked.abs, firstBefore);
		return { path: tracked.path, mode: "reverted" };
	}
	if (firstBefore === null) {
		// the snapshot read ran while the file did not exist yet
		await deleteWorkspaceFile(tracked.abs);
		return { path: tracked.path, mode: "deleted" };
	}
	if (tracked.created) {
		await deleteWorkspaceFile(tracked.abs);
		return { path: tracked.path, mode: "deleted" };
	}
	const read = await readWorkspaceFile(tracked.abs);
	if (read.kind !== "text") throw new FileReviewError("undo-unavailable", `"${tracked.path}" 不是文本文件，无法撤销`, 409);
	// reverse-apply edits; writes resolve through their own snapshots
	let text = read.content;
	let restored;
	for (let i = tracked.calls.length - 1; i >= 0; i--) {
		const call = tracked.calls[i];
		if (call.tool === "write") {
			const before = await snapshotOf(call);
			restored = typeof before === "string" ? before : undefined;
			break;
		}
		if (call.newText === "" && call.oldText === "") continue;
		const at = text.indexOf(call.newText);
		if (at < 0) {
			restored = undefined;
			break;
		}
		text = text.slice(0, at) + call.oldText + text.slice(at + call.newText.length);
		restored = text;
	}
	if (typeof restored !== "string") {
		throw new FileReviewError("undo-unavailable", `"${tracked.path}" 无法精确重建会话前内容（缺少快照且替换文本无法定位）`, 409);
	}
	await writeWorkspaceFile(tracked.abs, restored);
	return { path: tracked.path, mode: "reverted" };
}

/** Build the API table bound to one host plugin context and its state cache. */
export function buildApi(ctx, stateCache) {
	const scopeOf = (payload) => {
		const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
		if (sessionId === "") throw new FileReviewError("bad-request", "missing or invalid \"sessionId\"");
		const entry = stateOf(ctx, stateCache, sessionId, payload.cwd);
		touchCache(stateCache, sessionId);
		return entry;
	};
	const trackedFileOf = (entry, path) => {
		if (typeof path !== "string" || path === "") throw new FileReviewError("bad-request", "missing or invalid \"path\"");
		const abs = requireAbsolute(path);
		if (!isWithin(entry.cwd, abs)) {
			throw new FileReviewError("bad-request", `"${path}" is outside the session directory`);
		}
		const file = entry.state.files.get(abs);
		if (file === undefined || entry.state.dismissed?.has(abs)) {
			throw new FileReviewError("not-found", `"${relPathOf(entry.cwd, abs)}" 不在本轮修改列表中`, 404);
		}
		return file;
	};
	return {
		"files.list": async (payload) => {
			const entry = scopeOf(payload);
			return { root: entry.cwd, files: await listRows(entry) };
		},
		"files.diff": async (payload) => {
			const entry = scopeOf(payload);
			const abs = requireAbsolute(payload.path);
			if (!isWithin(entry.cwd, abs)) {
				throw new FileReviewError("bad-request", `"${payload.path}" is outside the session directory`);
			}
			const file = entry.state.files.get(abs);
			return {
				root: entry.cwd,
				path: relPathOf(entry.cwd, abs),
				created: file?.created ?? false,
				hunks: file === undefined ? [] : file.hunks
			};
		},
		"files.read": async (payload) => {
			const entry = scopeOf(payload);
			const abs = requireAbsolute(payload.path);
			if (!isWithin(entry.cwd, abs)) {
				throw new FileReviewError("bad-request", `"${payload.path}" is outside the session directory`);
			}
			return readWorkspaceFile(abs);
		},
		/** Accept one file's changes: keep them and drop the file from the list. */
		"files.save": async (payload) => {
			const entry = scopeOf(payload);
			const file = trackedFileOf(entry, payload.path);
			dismissPaths(entry, [file.abs]);
			return { saved: true, path: file.path };
		},
		/** Accept every listed file's changes. */
		"files.saveAll": async (payload) => {
			const entry = scopeOf(payload);
			const absList = [...entry.state.files.keys()].filter((abs) => !entry.state.dismissed?.has(abs));
			dismissPaths(entry, absList);
			return { saved: absList.length };
		},
		/** Revert one file to its pre-session state (created files are deleted). */
		"files.undo": async (payload) => {
			const entry = scopeOf(payload);
			const file = trackedFileOf(entry, payload.path);
			const outcome = await undoFile(entry, file);
			dismissPaths(entry, [file.abs]);
			return { undone: true, ...outcome };
		},
		/** Revert every listed file; per-file failures never abort the rest. */
		"files.undoAll": async (payload) => {
			const entry = scopeOf(payload);
			const absList = [...entry.state.files.keys()].filter((abs) => !entry.state.dismissed?.has(abs));
			const undone = [];
			const failed = [];
			for (const abs of absList) {
				const file = entry.state.files.get(abs);
				if (file === undefined) continue;
				try {
					undone.push(await undoFile(entry, file));
					dismissPaths(entry, [abs]);
				} catch (error) {
					failed.push({ path: file.path, error: messageOf(error) });
				}
			}
			return { undone: undone.length, results: undone, failed };
		}
	};
}

/* -------------------------------- plugin ----------------------------------- */

/**
 * Read a file's whole content for a before-snapshot (bounded; NUL sniff;
 * a missing file resolves null). This runs when `tool/call` lands — before
 * the tool executes — so the snapshot captures the pre-call content.
 */
async function snapshotBefore(abs) {
	const stats = await stat(abs).catch(() => undefined);
	if (stats === undefined) return null;
	if (!stats.isFile()) return null;
	if (stats.size > MAX_READ) return undefined;
	const handle = await open(abs, "r").catch(() => undefined);
	if (handle === undefined) return undefined;
	try {
		const sniff = Buffer.alloc(BINARY_SNIFF);
		const head = await readFull(handle, sniff, 0);
		if (head.subarray(0, Math.min(head.length, BINARY_SNIFF)).includes(0)) return undefined;
		const buf = Buffer.alloc(stats.size);
		await readFull(handle, buf, 0);
		return buf.toString("utf8");
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * Host plugin body: track per-session modified files from the session append
 * feed and mount the fenced /session-review/api routes.
 * @param ctx - host plugin context (webServer, sessions, webRuntime).
 */
export function apply(ctx) {
	const stateCache = new Map();
	dismissStore = loadDismissStore();
	const fence = (req) => isTrustedApiRequest(req, ctx.webRuntime.trustedHosts);
	ctx.effect(
		() => ctx.webServer.register({ kind: "prefix", path: "/session-review/api", handler: routeHandler(fence, buildApi(ctx, stateCache)) }),
		"dsh-session-review: /session-review/api routes",
	);
	ctx.on("session/event", (session, event) => {
		const sessionId = session?.id;
		if (typeof sessionId !== "string" || sessionId === "") return;
		const entry = stateCache.get(sessionId);
		if (entry === undefined) return; // not tracked yet — first read replays the log
		const cwd = session?.header?.cwd ?? entry.cwd;
		const workingCwd = typeof cwd === "string" ? cwd : entry.cwd;
		// Live before-snapshot: `tool/call` lands BEFORE the tool executes,
		// so reading the file now captures its pre-call content. The PROMISE
		// is stored synchronously (no race with a fast tool/result); undo and
		// tally paths await it later.
		if (event?.type === "tool/call" && (event.data?.name === "edit" || event.data?.name === "write")) {
			const callId = String(event.data?.callId ?? "");
			let abs;
			try {
				const args = typeof event.data.arguments === "string" ? JSON.parse(event.data.arguments) : event.data.arguments ?? {};
				abs = normalizeDiffPath(workingCwd, args.file_path);
			} catch {
				abs = undefined;
			}
			if (abs !== undefined && callId !== "" && !entry.snapshots.has(callId)) {
				entry.snapshots.set(callId, snapshotBefore(abs));
				if (entry.snapshots.size > MAX_PENDING) entry.snapshots.delete(entry.snapshots.keys().next().value);
			}
		}
		entry.state = reduceEvent(entry.state, event, workingCwd);
		entry.at = Date.now();
	});
}

/** Pure-helper test surface (not a plugin contract). */
export const __test = {
	createState,
	reduceEvent,
	stateFromEvents,
	normalizeDiffPath,
	relPathOf,
	isWithin,
	requireAbsolute,
	isTrustedApiRequest,
	readJsonBody,
	routeHandler,
	buildApi,
	FileReviewError,
	capText,
	linesOf,
	diffCount,
	reverseApplyCalls,
	snapshotBefore,
	listRows,
	undoFile,
	dismissPaths,
	reapplyDismiss,
	dismissStoreFile,
	loadDismissStore,
	reloadDismissStore,
	touchDismissStore,
	persistDismissStore,
	MAX_FILES_PER_SESSION,
	MAX_HUNKS_PER_FILE
};

export { name, inject };
