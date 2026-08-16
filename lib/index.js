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
import { isAbsolute, resolve, relative } from "node:path";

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

