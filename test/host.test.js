import { test } from "node:test";
import assert from "node:assert/strict";

import {
	normalizeDiffPath,
	relPathOf,
	isWithin,
	requireAbsolute,
	isTrustedApiRequest,
	__test,
} from "../lib/index.js";

const { createState, reduceEvent, stateFromEvents, capText, FileReviewError, MAX_FILES_PER_SESSION } = __test;

/* ------------------------------ path helpers ------------------------------ */

test("normalizeDiffPath: absolute passes through, relative resolves under cwd", () => {
	const cwd = "/work/app";
	assert.equal(normalizeDiffPath(cwd, "/work/app/lib/a.js"), "/work/app/lib/a.js");
	assert.equal(normalizeDiffPath(cwd, "lib/a.js"), "/work/app/lib/a.js");
	assert.equal(normalizeDiffPath(cwd, "./lib/a.js"), "/work/app/lib/a.js");
});

test("normalizeDiffPath: rejects empty and paths outside the session cwd", () => {
	const cwd = "/work/app";
	assert.equal(normalizeDiffPath(cwd, ""), undefined);
	assert.equal(normalizeDiffPath(cwd, "/etc/passwd"), undefined);
	assert.equal(normalizeDiffPath(cwd, "../outside.js"), undefined);
});

test("normalizeDiffPath: relative path with no cwd is dropped", () => {
	assert.equal(normalizeDiffPath(undefined, "lib/a.js"), undefined);
	assert.equal(normalizeDiffPath("", "lib/a.js"), undefined);
});

test("relPathOf: relative under cwd, absolute fallback", () => {
	assert.equal(relPathOf("/work/app", "/work/app/lib/a.js"), "lib/a.js");
	assert.equal(relPathOf(undefined, "/work/app/lib/a.js"), "/work/app/lib/a.js");
});

test("isWithin / requireAbsolute basics", () => {
	assert.equal(isWithin("/work/app", "/work/app/lib/a.js"), true);
	assert.equal(isWithin("/work/app", "/work/app2/lib/a.js"), false);
	assert.throws(() => requireAbsolute("relative/path"), FileReviewError);
	assert.equal(requireAbsolute("/abs/path"), "/abs/path");
});

/* ------------------------------ event reducer ------------------------------ */

/** A minimal tool/result event the reducer understands. */
function resultEvent(seq, callId, opts = {}) {
	return {
		type: "tool/result",
		seq,
		time: 1700000000000 + seq,
		data: {
			message: {
				source: { kind: "tool", callId },
				content: [
					{
						type: "tool-result",
						toolCallId: callId,
						isError: opts.isError === true,
						content: [],
					},
				],
			},
			...("diffs" in opts || "meta" in opts ? { meta: opts.meta ?? { diffs: opts.diffs } } : {}),
		},
	};
}

function writeCall(seq, callId, filePath, content) {
	return {
		type: "tool/call",
		seq,
		time: 1700000000000 + seq,
		data: { name: "write", callId, arguments: JSON.stringify({ file_path: filePath, ...(content !== undefined ? { content } : {}) }) },
	};
}

const CWD = "/work/app";

test("reduceEvent: edit result records hunks and one op", () => {
	let state = createState();
	state = reduceEvent(
		state,
		resultEvent(10, "call_1", {
			diffs: [{ path: "/work/app/lib/a.js", oldText: "one\ntwo", newText: "one\nTWO" }],
		}),
		CWD,
	);
	const file = state.files.get("/work/app/lib/a.js");
	assert.ok(file, "file tracked");
	assert.equal(file.path, "lib/a.js");
	assert.equal(file.hunks.length, 1);
	assert.equal(file.hunks[0].tool, "edit");
	assert.equal(file.hunks[0].oldText, "one\ntwo");
	assert.equal(file.hunks[0].newText, "one\nTWO");
	assert.equal(file.ops.length, 1);
	assert.equal(file.created, false);
});

test("reduceEvent: write-create marks created when diffs are empty", () => {
	let state = createState();
	state = reduceEvent(state, writeCall(9, "call_w", "/work/app/lib/new.js"), CWD);
	state = reduceEvent(state, resultEvent(10, "call_w", { diffs: [] }), CWD);
	const file = state.files.get("/work/app/lib/new.js");
	assert.ok(file, "created file tracked");
	assert.equal(file.created, true);
	assert.equal(file.hunks.length, 0);
	assert.equal(file.ops[0].tool, "write");
});

test("reduceEvent: write-update with diffs is not marked created", () => {
	let state = createState();
	state = reduceEvent(state, writeCall(9, "call_w", "/work/app/lib/x.js"), CWD);
	state = reduceEvent(
		state,
		resultEvent(10, "call_w", { diffs: [{ path: "/work/app/lib/x.js", oldText: "a", newText: "b" }] }),
		CWD,
	);
	const file = state.files.get("/work/app/lib/x.js");
	assert.equal(file.created, false);
	assert.equal(file.ops[0].tool, "write");
});

test("reduceEvent: failed results are skipped and clear pending writes", () => {
	let state = createState();
	state = reduceEvent(state, writeCall(9, "call_w", "/work/app/lib/fail.js"), CWD);
	state = reduceEvent(state, resultEvent(10, "call_w", { isError: true, diffs: [] }), CWD);
	assert.equal(state.files.size, 0, "failed write records nothing");
	assert.equal(state.pendingCalls.size, 0, "pending mark cleared");
});

test("reduceEvent: relative diff paths resolve under the session cwd", () => {
	let state = createState();
	state = reduceEvent(
		state,
		resultEvent(10, "call_1", { diffs: [{ path: "lib/rel.js", oldText: "x", newText: "y" }] }),
		CWD,
	);
	assert.ok(state.files.has("/work/app/lib/rel.js"));
});

test("reduceEvent: duplicate/older seqs are ignored (watermark)", () => {
	let state = createState();
	state = reduceEvent(state, resultEvent(10, "call_1", { diffs: [{ path: "/work/app/lib/a.js", oldText: "1", newText: "2" }] }), CWD);
	const before = state.files.get("/work/app/lib/a.js").hunks.length;
	state = reduceEvent(state, resultEvent(9, "call_2", { diffs: [{ path: "/work/app/lib/a.js", oldText: "0", newText: "1" }] }), CWD);
	assert.equal(state.files.get("/work/app/lib/a.js").hunks.length, before, "older event ignored");
});

test("reduceEvent: multiple edits accumulate in seq order", () => {
	let state = createState();
	state = reduceEvent(state, resultEvent(10, "c1", { diffs: [{ path: "/work/app/lib/a.js", oldText: "1", newText: "2" }] }), CWD);
	state = reduceEvent(state, resultEvent(20, "c2", { diffs: [{ path: "/work/app/lib/a.js", oldText: "2", newText: "3" }] }), CWD);
	const file = state.files.get("/work/app/lib/a.js");
	assert.equal(file.hunks.length, 2);
	assert.deepEqual(file.hunks.map((h) => h.newText), ["2", "3"]);
});

test("reduceEvent: caps files per session", () => {
	let state = createState();
	for (let i = 0; i < MAX_FILES_PER_SESSION + 10; i++) {
		state = reduceEvent(
			state,
			resultEvent(i + 1, "c" + i, { diffs: [{ path: "/work/app/lib/f" + i + ".js", oldText: "a", newText: "b" }] }),
			CWD,
		);
	}
	assert.equal(state.files.size, MAX_FILES_PER_SESSION);
});

test("stateFromEvents: replays a log into a fresh state", () => {
	const events = [
		writeCall(9, "call_w", "/work/app/lib/new.js"),
		resultEvent(10, "call_w", { diffs: [] }),
		resultEvent(11, "call_e", { diffs: [{ path: "/work/app/lib/new.js", oldText: "x", newText: "y" }] }),
	];
	const state = stateFromEvents(events, CWD);
	const file = state.files.get("/work/app/lib/new.js");
	assert.ok(file);
	assert.equal(file.created, true);
	assert.equal(file.hunks.length, 1);
	assert.equal(state.lastSeq, 11);
});

test("capText: short text passes through, long text is truncated", () => {
	assert.deepEqual(capText("hello"), { text: "hello", truncated: false });
	const long = "x".repeat(70000);
	const capped = capText(long);
	assert.equal(capped.truncated, true);
	assert.ok(capped.text.length < 70000);
});

test("listRows: newest-changed first, dismissed excluded, add/del tallies", async () => {
	const state = createState();
	state.files.set("/work/app/a.js", { path: "a.js", name: "a.js", abs: "/work/app/a.js", created: false, ops: [1], calls: [{ addLines: 3, delLines: 1 }], hunks: [], changedAt: 100 });
	state.files.set("/work/app/b.js", { path: "b.js", name: "b.js", abs: "/work/app/b.js", created: false, ops: [1], calls: [{ addLines: 5, delLines: 2 }], hunks: [], changedAt: 200 });
	state.files.set("/work/app/gone.js", { path: "gone.js", name: "gone.js", abs: "/work/app/gone.js", created: false, ops: [1], calls: [], hunks: [], changedAt: 300 });
	state.dismissed = new Set(["/work/app/gone.js"]);
	const rows = await __test.listRows({ state, snapshots: new Map() });
	assert.deepEqual(rows.map((r) => r.path), ["b.js", "a.js"]);
	assert.deepEqual(rows.map((r) => [r.addLines, r.delLines]), [[5, 2], [3, 1]]);
});

/* ------------------------------ trust fence -------------------------------- */

function fakeRequest(headers, { method = "POST", url = "/session-review/api/files.list" } = {}) {
	return { method, url, headers };
}

test("isTrustedApiRequest: loopback host with same-origin markers passes", () => {
	const req = fakeRequest({ host: "127.0.0.1:8080", "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:8080" });
	assert.equal(isTrustedApiRequest(req, []), true);
});

test("isTrustedApiRequest: cross-site fetch is rejected", () => {
	const req = fakeRequest({ host: "127.0.0.1:8080", "sec-fetch-site": "cross-site", origin: "http://evil.example" });
	assert.equal(isTrustedApiRequest(req, []), false);
});

test("isTrustedApiRequest: foreign host rejected unless trusted", () => {
	const req = fakeRequest({ host: "10.0.0.5:8080", "sec-fetch-site": "same-origin", origin: "http://10.0.0.5:8080" });
	assert.equal(isTrustedApiRequest(req, []), false);
	assert.equal(isTrustedApiRequest(req, ["10.0.0.5"]), true);
});

/* ------------------------------ API table ---------------------------------- */

/** Minimal ctx mirror: sessions.get returns header.cwd + events. */
function fakeCtx({ cwd = CWD, events = [] } = {}) {
	return {
		sessions: {
			get() {
				return { header: { cwd }, events };
			},
		},
	};
}

function jsonBody(payload) {
	return {
		async *[Symbol.asyncIterator]() {
			yield JSON.stringify(payload);
		},
	};
}

function collectResponse() {
	const res = { status: 0, headers: null, body: "" };
	return {
		res,
		receive: (status, headers, body) => {
			if (typeof status === "number") res.status = status;
			if (headers !== undefined) res.headers = headers;
			if (body !== undefined) res.body = body;
		},
	};
}

test("buildApi: files.list returns tracked files with root", async () => {
	const events = [
		writeCall(9, "call_w", "/work/app/lib/new.js"),
		resultEvent(10, "call_w", { diffs: [] }),
		resultEvent(11, "call_e", { diffs: [{ path: "/work/app/lib/a.js", oldText: "1", newText: "2" }] }),
	];
	const ctx = fakeCtx({ events });
	const api = __test.buildApi(ctx, new Map());
	const value = await api["files.list"]({ sessionId: "s1" });
	assert.equal(value.root, CWD);
	assert.equal(value.files.length, 2);
	assert.ok(value.files.some((f) => f.path === "lib/new.js" && f.created));
	assert.ok(value.files.some((f) => f.path === "lib/a.js" && f.hunkCount === 1));
});

test("buildApi: files.diff returns hunks and guards the session root", async () => {
	const events = [
		resultEvent(11, "call_e", { diffs: [{ path: "/work/app/lib/a.js", oldText: "1", newText: "2" }] }),
	];
	const api = __test.buildApi(fakeCtx({ events }), new Map());
	const value = await api["files.diff"]({ sessionId: "s1", path: "/work/app/lib/a.js" });
	assert.equal(value.path, "lib/a.js");
	assert.equal(value.hunks.length, 1);
	await assert.rejects(() => api["files.diff"]({ sessionId: "s1", path: "/etc/passwd" }), FileReviewError);
});

test("routeHandler: unknown method is 404, fence violation is 403", async () => {
	const events = [resultEvent(11, "call_e", { diffs: [{ path: "/work/app/lib/a.js", oldText: "1", newText: "2" }] })];
	const ctx = fakeCtx({ events });
	const handler = __test.routeHandler(() => true, __test.buildApi(ctx, new Map()));

	const { res: res404, receive: recv404 } = collectResponse();
	await handler(
		{
			method: "POST",
			url: "/session-review/api/nope",
			headers: {},
			[Symbol.asyncIterator]: async function* () {},
		},
		{ writeHead: recv404, end: recv404 },
	);
	assert.equal(res404.status, 404);

	const { res: res403, receive: recv403 } = collectResponse();
	const denied = __test.routeHandler(() => false, {});
	await denied({ method: "POST", url: "/session-review/api/files.list", headers: {} }, { writeHead: recv403, end: recv403 });
	assert.equal(res403.status, 403);
});

/* --------------------------- line tallies & undo ---------------------------- */

test("diffCount: add/del tallies", () => {
	assert.deepEqual(__test.diffCount("a\nb\nc", "a\nB\nc"), { add: 1, del: 1 });
	assert.deepEqual(__test.diffCount("", "x\ny"), { add: 2, del: 0 });
	assert.deepEqual(__test.diffCount("x\ny", ""), { add: 0, del: 2 });
	assert.deepEqual(__test.diffCount("same", "same"), { add: 0, del: 0 });
});

test("diffCount: degenerate large inputs tally whole blocks", () => {
	const oldText = Array.from({ length: 3000 }, (_, i) => "o" + i).join("\n");
	const newText = Array.from({ length: 3000 }, (_, i) => "n" + i).join("\n");
	assert.deepEqual(__test.diffCount(oldText, newText), { add: 3000, del: 3000 });
});

test("reduceEvent records addLines/delLines per call", () => {
	let state = createState();
	state = reduceEvent(state, { type: "tool/call", seq: 9, time: 1, data: { name: "edit", callId: "c1", arguments: JSON.stringify({ file_path: "/work/app/lib/a.js", old_string: "one\ntwo", new_string: "one\nTWO\nthree" }) } }, CWD);
	state = reduceEvent(state, resultEvent(10, "c1", { diffs: [{ path: "/work/app/lib/a.js", oldText: "one\ntwo", newText: "one\nTWO\nthree" }] }), CWD);
	const call = state.files.get("/work/app/lib/a.js").calls[0];
	assert.equal(call.tool, "edit");
	assert.equal(call.addLines, 2);
	assert.equal(call.delLines, 1);
	assert.equal(call.oldText, "one\ntwo");
	assert.equal(call.newText, "one\nTWO\nthree");
});

test("reverseApplyCalls: chained edits restore the pre-session text", () => {
	const calls = [
		{ tool: "edit", oldText: "one\ntwo", newText: "one\nTWO" },
		{ tool: "edit", oldText: "TWO", newText: "TWO\nthree" },
	];
	assert.equal(__test.reverseApplyCalls("one\nTWO\nthree", calls, () => undefined), "one\ntwo");
});

test("reverseApplyCalls: drifted content or unsnapshotted write refuses", () => {
	const calls = [{ tool: "edit", oldText: "a", newText: "b" }];
	assert.equal(__test.reverseApplyCalls("zzz", calls, () => undefined), undefined);
	const writes = [{ tool: "edit", oldText: "a", newText: "b" }, { tool: "write", newText: "b" }];
	assert.equal(__test.reverseApplyCalls("b", writes, () => undefined), undefined);
	assert.equal(__test.reverseApplyCalls("b", writes, (i) => (i === 1 ? "a" : undefined)), "a");
});

test("dismissed files re-enter the list when edited again", () => {
	let state = createState();
	state = reduceEvent(state, resultEvent(10, "c1", { diffs: [{ path: "/work/app/lib/a.js", oldText: "1", newText: "2" }] }), CWD);
	state = { ...state, dismissed: new Set(["/work/app/lib/a.js"]) };
	// unrelated edit does not un-dismiss
	state = reduceEvent(state, resultEvent(11, "c2", { diffs: [{ path: "/work/app/lib/b.js", oldText: "1", newText: "2" }] }), CWD);
	assert.equal(state.dismissed.has("/work/app/lib/a.js"), true);
	// editing the dismissed file brings it back
	state = reduceEvent(state, resultEvent(12, "c3", { diffs: [{ path: "/work/app/lib/a.js", oldText: "2", newText: "3" }] }), CWD);
	assert.equal(state.dismissed.has("/work/app/lib/a.js"), false);
});

/** Real-file undo/save API fixture under a fresh temp dir. */
async function undoFixture() {
	const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = await mkdtemp(join(tmpdir(), "session-review-"));
	const cwd = join(root, "app");
	await mkdir(cwd, { recursive: true });
	await writeFile(join(cwd, "a.js"), "one\nTWO\n2.5\nthree\n");
	await writeFile(join(cwd, "new.js"), "created line 1\ncreated line 2\n");
	const events = [
		{ type: "tool/call", seq: 9, time: 1, data: { name: "edit", callId: "c1", arguments: JSON.stringify({ file_path: join(cwd, "a.js"), old_string: "two", new_string: "TWO\n2.5" }) } },
		resultEvent(10, "c1", { diffs: [{ path: join(cwd, "a.js"), oldText: "two", newText: "TWO\n2.5" }] }),
		writeCall(11, "c2", join(cwd, "new.js"), "created line 1\ncreated line 2\n"),
		resultEvent(12, "c2", { diffs: [] }),
	];
	const cache = new Map();
	const api = __test.buildApi(fakeCtx({ cwd, events }), cache);
	return { root, cwd, api, readFile, rm, join };
}

test("files.list: add/del rows include created-file base lines", async () => {
	const { cwd, api, root, rm } = await undoFixture();
	try {
		const value = await api["files.list"]({ sessionId: "s1" });
		const byPath = new Map(value.files.map((f) => [f.path, f]));
		// a.js: "two" (1 line) became "TWO\n2.5" (2 lines) → +2/-1
		assert.deepEqual([byPath.get("a.js").addLines, byPath.get("a.js").delLines], [2, 1]);
		// new.js: created with 2 lines
		const created = byPath.get("new.js");
		assert.equal(created.created, true);
		assert.equal(created.addLines, 2);
		assert.equal(created.delLines, 0);
		void cwd;
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("files.undo reverts an edited file and dismisses it", async () => {
	const { cwd, api, root, readFile, rm, join } = await undoFixture();
	try {
		const outcome = await api["files.undo"]({ sessionId: "s1", path: join(cwd, "a.js") });
		assert.equal(outcome.mode, "reverted");
		assert.equal(await readFile(join(cwd, "a.js"), "utf8"), "one\ntwo\nthree\n");
		const value = await api["files.list"]({ sessionId: "s1" });
		assert.equal(value.files.some((f) => f.path === "a.js"), false, "undone file leaves the list");
		// undoing again fails: no longer listed
		await assert.rejects(() => api["files.undo"]({ sessionId: "s1", path: join(cwd, "a.js") }), FileReviewError);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("files.undo deletes a created file", async () => {
	const { cwd, api, root, rm, join } = await undoFixture();
	try {
		const outcome = await api["files.undo"]({ sessionId: "s1", path: join(cwd, "new.js") });
		assert.equal(outcome.mode, "deleted");
		const value = await api["files.list"]({ sessionId: "s1" });
		assert.equal(value.files.some((f) => f.path === "new.js"), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("files.save dismisses; saveAll dismisses everything", async () => {
	const { cwd, api, root, join, rm } = await undoFixture();
	try {
		await api["files.save"]({ sessionId: "s1", path: join(cwd, "a.js") });
		let value = await api["files.list"]({ sessionId: "s1" });
		assert.equal(value.files.some((f) => f.path === "a.js"), false);
		assert.equal(value.files.some((f) => f.path === "new.js"), true);
		const all = await api["files.saveAll"]({ sessionId: "s1" });
		assert.equal(all.saved, 1);
		value = await api["files.list"]({ sessionId: "s1" });
		assert.equal(value.files.length, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("files.undoAll reverts/deletes every listed file", async () => {
	const { cwd, api, root, readFile, rm, join } = await undoFixture();
	try {
		const outcome = await api["files.undoAll"]({ sessionId: "s1" });
		assert.equal(outcome.undone, 2);
		assert.deepEqual(outcome.failed, []);
		assert.equal(await readFile(join(cwd, "a.js"), "utf8"), "one\ntwo\nthree\n");
		await assert.rejects(() => readFile(join(cwd, "new.js"), "utf8"), Error, "created file deleted");
		const value = await api["files.list"]({ sessionId: "s1" });
		assert.equal(value.files.length, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("files.undo refuses when the file drifted", async () => {
	const { cwd, api, root, writeFile, rm, join } = await undoFixture();
	const { writeFile: wf } = await import("node:fs/promises");
	try {
		await wf(join(cwd, "a.js"), "totally different now\n");
		await assert.rejects(() => api["files.undo"]({ sessionId: "s1", path: join(cwd, "a.js") }), FileReviewError);
		void writeFile;
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("undo uses the FIRST call's live snapshot (exact restore over multiple edits)", async () => {
	const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = await mkdtemp(join(tmpdir(), "session-review-live-"));
	const cwd = join(root, "app");
	await mkdir(cwd, { recursive: true });
	const target = join(cwd, "live.js");
	const original = "line1\nline2\nline3\nline4\nline5\n";
	await writeFile(target, original);
	try {
		const cache = new Map();
		const api = __test.buildApi(fakeCtx({ cwd, events: [] }), cache);
		// first read initializes the cache entry (replay of an empty log)
		await api["files.list"]({ sessionId: "s-live" });
		const entry = cache.get("s-live");
		// live flow: tool/call lands BEFORE the edit executes — snapshot the file
		const call1 = { type: "tool/call", seq: 0, time: 1, data: { name: "edit", callId: "L1", arguments: JSON.stringify({ file_path: target, old_string: "line2", new_string: "LINE TWO" }) } };
		entry.snapshots.set("L1", Promise.resolve(original));
		entry.state = reduceEvent(entry.state, call1, cwd);
		await writeFile(target, "line1\nLINE TWO\nline3\nline4\nline5\n");
		entry.state = reduceEvent(entry.state, resultEvent(1, "L1", { diffs: [{ path: target, oldText: "line2", newText: "LINE TWO" }] }), cwd);
		// second edit, also snapshotted (mid-session content)
		const call2 = { type: "tool/call", seq: 2, time: 2, data: { name: "edit", callId: "L2", arguments: JSON.stringify({ file_path: target, old_string: "line4", new_string: "LINE FOUR" }) } };
		entry.snapshots.set("L2", Promise.resolve("line1\nLINE TWO\nline3\nline4\nline5\n"));
		entry.state = reduceEvent(entry.state, call2, cwd);
		await writeFile(target, "line1\nLINE TWO\nline3\nLINE FOUR\nline5\n");
		entry.state = reduceEvent(entry.state, resultEvent(3, "L2", { diffs: [{ path: target, oldText: "line4", newText: "LINE FOUR" }] }), cwd);
		const value = await api["files.list"]({ sessionId: "s-live" });
		assert.equal(value.files.length, 1);
		const outcome = await api["files.undo"]({ sessionId: "s-live", path: target });
		assert.equal(outcome.mode, "reverted");
		assert.equal(await readFile(target, "utf8"), original, "snapshot restores the exact pre-session content");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("undo falls back to reverse-applying edits when no snapshot exists (replay)", async () => {
	const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = await mkdtemp(join(tmpdir(), "session-review-replay-"));
	const cwd = join(root, "app");
	await mkdir(cwd, { recursive: true });
	const target = join(cwd, "replay.js");
	try {
		// replay: only the log exists; no snapshots — edit args reverse-apply exactly
		const events = [
			{ type: "tool/call", seq: 0, time: 1, data: { name: "edit", callId: "R1", arguments: JSON.stringify({ file_path: target, old_string: "alpha", new_string: "ALPHA" }) } },
			resultEvent(1, "R1", { diffs: [{ path: target, oldText: "alpha", newText: "ALPHA" }] }),
			{ type: "tool/call", seq: 2, time: 2, data: { name: "edit", callId: "R2", arguments: JSON.stringify({ file_path: target, old_string: "beta", new_string: "BETA\nBETA2" }) } },
			resultEvent(3, "R2", { diffs: [{ path: target, oldText: "beta", newText: "BETA\nBETA2" }] }),
		];
		const api = __test.buildApi(fakeCtx({ cwd, events }), new Map());
		await writeFile(target, "head\nALPHA\nmid\nBETA\nBETA2\ntail\n");
		const outcome = await api["files.undo"]({ sessionId: "s-replay", path: target });
		assert.equal(outcome.mode, "reverted");
		assert.equal(await readFile(target, "utf8"), "head\nalpha\nmid\nbeta\ntail\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("save resets the baseline: re-edited file counts only new changes, undo restores to save point", async () => {
	const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = await mkdtemp(join(tmpdir(), "session-review-baseline-"));
	const cwd = join(root, "app");
	await mkdir(cwd, { recursive: true });
	const target = join(cwd, "base.js");
	const original = "a\nb\nc\n";
	await writeFile(target, original);
	try {
		const cache = new Map();
		const api = __test.buildApi(fakeCtx({ cwd, events: [] }), cache);
		await api["files.list"]({ sessionId: "s1" });
		const entry = cache.get("s1");

		// first edit (live: snapshot = original)
		entry.snapshots.set("c1", Promise.resolve(original));
		entry.state = reduceEvent(entry.state, { type: "tool/call", seq: 1, time: 10, data: { name: "edit", callId: "c1", arguments: JSON.stringify({ file_path: target, old_string: "a", new_string: "AA" }) } }, cwd);
		entry.state = reduceEvent(entry.state, resultEvent(2, "c1", { diffs: [{ path: target, oldText: "a", newText: "AA" }] }), cwd);
		await writeFile(target, "AA\nb\nc\n");
		let rows = (await api["files.list"]({ sessionId: "s1" })).files;
		assert.equal(rows[0].addLines, 1);
		assert.equal(rows[0].delLines, 1);

		// SAVE — baseline resets
		await api["files.save"]({ sessionId: "s1", path: target });
		rows = (await api["files.list"]({ sessionId: "s1" })).files;
		assert.equal(rows.length, 0, "saved file leaves the list");

		// re-edit: content before it is the save point
		const savedContent = "AA\nb\nc\n";
		entry.snapshots.set("c2", Promise.resolve(savedContent));
		entry.state = reduceEvent(entry.state, { type: "tool/call", seq: 3, time: 30, data: { name: "edit", callId: "c2", arguments: JSON.stringify({ file_path: target, old_string: "c", new_string: "CCC\nCCC2" }) } }, cwd);
		entry.state = reduceEvent(entry.state, resultEvent(4, "c2", { diffs: [{ path: target, oldText: "c", newText: "CCC\nCCC2" }] }), cwd);
		await writeFile(target, "AA\nb\nCCC\nCCC2\n");

		rows = (await api["files.list"]({ sessionId: "s1" })).files;
		assert.equal(rows.length, 1, "re-edited file returns");
		// ONLY the new edit: +2/-1 — NOT the earlier saved +1/-1 on top
		assert.equal(rows[0].addLines, 2, "adds restart from the save baseline");
		assert.equal(rows[0].delLines, 1, "dels restart from the save baseline");

		// undo restores to the SAVE POINT, not the session start
		const outcome = await api["files.undo"]({ sessionId: "s1", path: target });
		assert.equal(outcome.mode, "reverted");
		assert.equal(await readFile(target, "utf8"), savedContent, "undo returns to the saved content, not the pre-session original");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("dismiss memory survives log replay (page refresh) with per-file watermarks", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = await mkdtemp(join(tmpdir(), "session-review-replay2-"));
	try {
		const targetA = join(root, "a.js");
		const targetB = join(root, "b.js");
		// full log: a edited (seq 1-2, saved at watermark 3), b edited later (seq 4-5),
		// a edited AGAIN after its save (seq 6-7)
		const events = [
			{ type: "tool/call", seq: 1, time: 1, data: { name: "edit", callId: "a1", arguments: JSON.stringify({ file_path: targetA, old_string: "x", new_string: "X" }) } },
			resultEvent(2, "a1", { diffs: [{ path: targetA, oldText: "x", newText: "X" }] }),
			{ type: "tool/call", seq: 4, time: 4, data: { name: "edit", callId: "b1", arguments: JSON.stringify({ file_path: targetB, old_string: "y", new_string: "Y" }) } },
			resultEvent(5, "b1", { diffs: [{ path: targetB, oldText: "y", newText: "Y" }] }),
			{ type: "tool/call", seq: 6, time: 6, data: { name: "edit", callId: "a2", arguments: JSON.stringify({ file_path: targetA, old_string: "X", new_string: "XX" }) } },
			resultEvent(7, "a2", { diffs: [{ path: targetA, oldText: "X", newText: "XX" }] }),
		];
		const state = stateFromEvents(events, root);
		// dismiss memory: a saved at watermark 3, b never dismissed
		const dismissLog = new Map([[targetA, 3]]);
		const applied = __test.reapplyDismiss(state, dismissLog);
		const paths = applied.files.keys();
		assert.deepEqual([...paths].sort(), [targetB, targetA].sort(), "both files listed");
		const a = applied.files.get(targetA);
		assert.equal(a.calls.length, 1, "a keeps only the post-save edit");
		assert.equal(a.calls[0].callId, "a2");
		assert.equal(a.calls[0].newText, "XX");
		const rows = await __test.listRows({ state: applied, snapshots: new Map() });
		const rowA = rows.find((r) => r.abs === targetA);
		assert.equal(rowA.addLines, 1, "a tallies only the post-save edit");
		assert.equal(rowA.delLines, 1);

		// a saved WITHOUT a later edit stays dismissed through replay
		const dismissLog2 = new Map([[targetA, 9]]);
		const applied2 = __test.reapplyDismiss(state, dismissLog2);
		assert.equal(applied2.files.has(targetA), false, "a stays dismissed");
		assert.equal(applied2.files.has(targetB), true, "b unaffected");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
