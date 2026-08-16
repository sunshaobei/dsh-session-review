import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * The client bundle registers through window.__ModuleLoader__ and requires
 * `react` plus the platform icon library from the module table (all UI is
 * createElement). The shim captures the registration and executes the
 * factory with a require that answers both and throws for anything else.
 */
const registrations = [];
globalThis.window = { __ModuleLoader__: { load(spec) { registrations.push(spec); } } };
// browser-only surfaces the client half touches at activation (no-ops under node)
globalThis.document = { addEventListener() {}, removeEventListener() {} };

const reactStub = { createElement() {}, useState() {}, useEffect() {}, useCallback() {}, useRef() {}, useMemo() {} };
const primitivesStub = { IconListPenOutline16() { return null; } };
await import("../lib/client.js");

assert.equal(registrations.length, 1, "bundle registers exactly once");
assert.equal(registrations[0].id, "dsh-session-review");
const client = registrations[0].factory((name) => {
	if (name === "react") return reactStub;
	if (name === "@deepseek-ai/dsh-client-ui-primitives") return primitivesStub;
	throw new Error(`client bundle must only require react + ui-primitives, got "${name}"`);
});
const t = client.__test;

/* ------------------------------- plugin shape ------------------------------ */

test("plugin exports the cordis client shape and needs slots + sessions", () => {
	assert.equal(typeof client.apply, "function");
	assert.deepEqual(client.inject, ["slots", "sessions"]);
});

/* ------------------------------ pure helpers ------------------------------- */

test("basenameOf", () => {
	assert.equal(t.basenameOf("lib/a.js"), "a.js");
	assert.equal(t.basenameOf("a.js"), "a.js");
	assert.equal(t.basenameOf(""), "");
	assert.equal(t.basenameOf("/x/y/"), "");
});

test("linesOf: splits lines, drops the trailing empty line", () => {
	assert.deepEqual(t.linesOf("a\nb\n"), ["a", "b"]);
	assert.deepEqual(t.linesOf("a\nb"), ["a", "b"]);
	assert.deepEqual(t.linesOf(""), []);
	assert.deepEqual(t.linesOf("solo"), ["solo"]);
});

test("diffLines: single-line replacement", () => {
	const lines = t.diffLines("one\ntwo\nthree", "one\nTWO\nthree");
	const types = lines.map((l) => l.t);
	assert.deepEqual(types, ["ctx", "del", "add", "ctx"]);
	assert.equal(lines[1].text, "two");
	assert.equal(lines[2].text, "TWO");
});

test("diffLines: pure addition", () => {
	const lines = t.diffLines("", "a\nb");
	assert.deepEqual(lines.map((l) => l.t), ["add", "add"]);
});

test("diffLines: pure removal", () => {
	const lines = t.diffLines("a\nb", "");
	assert.deepEqual(lines.map((l) => l.t), ["del", "del"]);
});

test("diffLines: identical text is all context", () => {
	const lines = t.diffLines("a\nb\nc", "a\nb\nc");
	assert.ok(lines.length === 3 && lines.every((l) => l.t === "ctx"));
});

test("diffLines: empty both sides", () => {
	assert.deepEqual(t.diffLines("", ""), []);
});

test("diffLines: degenerate large inputs fall back to whole-block diff", () => {
	const oldText = Array.from({ length: 3000 }, (_, i) => "old" + i).join("\n");
	const newText = Array.from({ length: 3000 }, (_, i) => "new" + i).join("\n");
	const lines = t.diffLines(oldText, newText);
	assert.equal(lines.length, 6000);
	assert.equal(lines.filter((l) => l.t === "del").length, 3000);
	assert.equal(lines.filter((l) => l.t === "add").length, 3000);
});

test("sumOps", () => {
	assert.equal(t.sumOps([]), 0);
	assert.equal(t.sumOps([{ opCount: 2 }, { opCount: 3 }]), 5);
	assert.equal(t.sumOps([{}, { opCount: 1 }]), 1);
});

test("timeLabel", () => {
	assert.equal(t.timeLabel(0), "");
	assert.equal(t.timeLabel(-5), "");
	const d = new Date(2024, 0, 1, 9, 5, 7);
	assert.equal(t.timeLabel(d.getTime()), "09:05:07");
});

/* ----------------------------- selection store ----------------------------- */

test("selection store notifies subscribers and clears", () => {
	const seen = [];
	const unsub = t.subscribeSelection((p) => seen.push(p));
	t.setSelection("a.js");
	t.setSelection(null);
	unsub();
	t.setSelection("b.js");
	assert.deepEqual(seen, ["a.js", null]);
});

test("sumLines totals add/del across rows", () => {
	assert.deepEqual(t.sumLines([]), { add: 0, del: 0 });
	assert.deepEqual(t.sumLines([{ addLines: 2, delLines: 1 }, { addLines: 3 }, {}]), { add: 5, del: 1 });
});
