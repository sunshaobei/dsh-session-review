window.__ModuleLoader__.load({
	id: "dsh-session-review",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		/* eslint-disable no-var */

		/**
		 * dsh-session-review — client half.
		 *
		 * Two surfaces, both on official extension points, no DSH package
		 * modified:
		 *
		 * 1. Composer dock strip (`conversation.input.dock`, order 15): one
		 *    row above the input box — "本轮修改 N 个文件 · M 处" (collapsed
		 *    by default, click to expand the per-file list) with a Review
		 *    button on the right. Data comes from the host's
		 *    /session-review/api (exact hunks of this session's edit/write
		 *    calls; no git). The strip hides itself when nothing changed.
		 *
		 * 2. Sidebar Review panel (registered on better-sidebar's
		 *    `registerTab`): left = the session's modified files, right =
		 *    the selected file's per-edit hunks rendered as a line diff.
		 *    Review-all opens the panel (newest file selected); clicking a
		 *    single file in the dock opens/focuses the panel on that file
		 *    (module-level selection store, so a focused tab re-targets
		 *    live). Falls back to the host OS opener when better-sidebar is
		 *    absent.
		 *
		 * Only `react` is required from the platform module table (all UI is
		 * React.createElement, no JSX transform, no bundler).
		 */

		/** The one hard platform external this bundle needs. */
		var React = require("react");

		/** Icon library (same externals better-sidebar itself resolves); absent = no tab icon. */
		var primitives = {};
		try {
			primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		} catch {
			primitives = {};
		}

		/** Bundle/slot id (must match the cordis.patch.yml row id). */
		var PLUGIN = "dsh-session-review";
		var TAB_ID = "session-review";
		var API_PREFIX = "/session-review/api/";
		/** Dock poll interval while mounted (host state is in-memory; cheap). */
		var POLL_MS = 4000;
		/** Max dock list rows before a "+N more" tail. */
		var DOCK_LIST_LIMIT = 50;
		/** Max rendered lines for a created file's content in the panel. */
		var CREATED_LINE_LIMIT = 1000;
		/** LCS cell budget before falling back to a whole-block diff. */
		var LCS_CELL_BUDGET = 4000000;

		/* ------------------------------- pure core ------------------------------- */

		/** Basename of a `/`-separated path. */
		function basenameOf(path) {
			var text = String(path ?? "");
			var slash = text.lastIndexOf("/");
			return slash >= 0 ? text.slice(slash + 1) : text;
		}

		/** Split text into lines (trailing newline does not add an empty tail line). */
		function linesOf(text) {
			var value = String(text ?? "");
			if (value === "") return [];
			var lines = value.split("\n");
			if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
			return lines;
		}

		/**
		 * Line-level diff of two texts (classic LCS backtrack). Returns
		 * `[{t:"ctx"|"del"|"add", text}]` in display order. Degenerates to a
		 * whole-block diff (all del, then all add) when the DP matrix would
		 * exceed LCS_CELL_BUDGET cells.
		 */
		function diffLines(oldText, newText) {
			var oldLines = linesOf(oldText);
			var newLines = linesOf(newText);
			var n = oldLines.length;
			var m = newLines.length;
			if (n === 0 && m === 0) return [];
			if (n * m > LCS_CELL_BUDGET) {
				var whole = [];
				for (var i = 0; i < n; i++) whole.push({ t: "del", text: oldLines[i] });
				for (var j = 0; j < m; j++) whole.push({ t: "add", text: newLines[j] });
				return whole;
			}
			var dp = [];
			for (var r = 0; r <= n; r++) {
				dp.push(new Array(m + 1).fill(0));
			}
			for (var i = n - 1; i >= 0; i--) {
				for (var j = m - 1; j >= 0; j--) {
					dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
				}
			}
			var out = [];
			var i = 0;
			var j = 0;
			while (i < n && j < m) {
				if (oldLines[i] === newLines[j]) {
					out.push({ t: "ctx", text: oldLines[i] });
					i++;
					j++;
				} else if (dp[i + 1][j] >= dp[i][j + 1]) {
					out.push({ t: "del", text: oldLines[i] });
					i++;
				} else {
					out.push({ t: "add", text: newLines[j] });
					j++;
				}
			}
			while (i < n) {
				out.push({ t: "del", text: oldLines[i] });
				i++;
			}
			while (j < m) {
				out.push({ t: "add", text: newLines[j] });
				j++;
			}
			return out;
		}

		/** Total op count of one files.list row list. */
		function sumOps(files) {
			var total = 0;
			for (var i = 0; i < files.length; i++) total += files[i].opCount || 0;
			return total;
		}

		/** Total add/del line tallies of one files.list row list. */
		function sumLines(files) {
			var add = 0;
			var del = 0;
			for (var i = 0; i < files.length; i++) {
				add += files[i].addLines || 0;
				del += files[i].delLines || 0;
			}
			return { add: add, del: del };
		}

		/** Time label for one hunk (HH:MM:SS). */
		function timeLabel(time) {
			if (typeof time !== "number" || time <= 0) return "";
			var d = new Date(time);
			var pad = function (v) {
				return v < 10 ? "0" + v : String(v);
			};
			return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
		}

		/* --------------------------------- api ----------------------------------- */

		/** POST one /session-review/api/<method> call; resolves the `value`. */
		function callApi(method, payload, signal) {
			return fetch(API_PREFIX + method, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload || {}),
				signal: signal
			})
				.then(function (res) {
					return res.json().catch(function () {
						return null;
					});
				})
				.then(function (parsed) {
					if (parsed === null || parsed === undefined || parsed.ok !== true || parsed.value === undefined) {
						var message = parsed && parsed.error && parsed.error.message ? parsed.error.message : "request failed";
						throw new Error(message);
					}
					return parsed.value;
				});
		}

		/* ------------------------------ selection store ---------------------------- */

		/** Module-level review selection (one visible sidebar panel at a time). */
		var selection = { path: null, listeners: new Set() };
		function setSelection(path) {
			selection.path = path;
			for (var fn of Array.from(selection.listeners)) {
				try {
					fn(path);
				} catch {
					/* listener errors never break the store */
				}
			}
		}
		function subscribeSelection(fn) {
			selection.listeners.add(fn);
			return function () {
				selection.listeners.delete(fn);
			};
		}

