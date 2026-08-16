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

		/* --------------------------------- css ------------------------------------ */

		var CSS = [
			".dsr-dock{box-sizing:border-box;width:calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));max-width:calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));margin:0 auto 10px;padding:0 var(--dsh-composer-dock-inset);flex:none}",
			".dsr-card{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-specific-tip);border-radius:12px;overflow:hidden}",
			".dsr-bar{box-sizing:border-box;align-items:center;gap:8px;width:100%;min-height:36px;padding:4px 8px;display:flex}",
			".dsr-toggle{box-sizing:border-box;color:var(--dsw-alias-label-primary);cursor:pointer;background:0 0;border:none;border-radius:8px;align-items:center;gap:8px;min-width:0;padding:2px 6px;display:flex;flex:1;text-align:left}",
			".dsr-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsr-toggle:disabled{cursor:default}",
			".dsr-chevron{width:14px;height:14px;color:var(--dsw-alias-label-tertiary);flex:none;place-items:center;display:grid;transition:transform .12s var(--ds-ease-in-out)}",
			".dsr-chevron[data-open=true]{transform:rotate(90deg)}",
			".dsr-summary{min-width:0;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dsr-sub{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;flex:none}",
			".dsr-review{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;border-radius:8px;align-items:center;gap:6px;height:26px;flex:none;padding:0 12px;font-size:12px;font-weight:500;line-height:24px;display:inline-flex}",
			".dsr-review:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}",
			".dsr-review:disabled{cursor:default;opacity:.5}",
			".dsr-statAdd{color:var(--dsw-alias-state-success-primary);font:11px/16px var(--ds-font-family-code);flex:none}",
			".dsr-statDel{color:var(--dsw-alias-state-error-primary);font:11px/16px var(--ds-font-family-code);flex:none}",
			".dsr-act{width:24px;height:24px;color:var(--dsw-alias-label-tertiary);cursor:pointer;background:0 0;border:none;border-radius:6px;flex:none;place-items:center;padding:0;display:grid;font-size:13px;line-height:16px}",
			".dsr-act:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}",
			".dsr-act[data-danger=true]:hover{color:var(--dsw-alias-state-error-primary)}",
			".dsr-error{border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;padding:3px 12px}",
			".dsr-list{max-height:220px;border-top:1px solid var(--dsw-alias-border-l1);margin:0;padding:4px 6px 6px;list-style:none;overflow-y:auto}",
			".dsr-file{box-sizing:border-box;border-radius:8px;align-items:center;gap:10px;width:100%;height:30px;padding:0 8px;display:flex}",
			".dsr-fileRow{cursor:pointer;background:0 0;border:none;color:inherit;font:inherit;text-align:left}",
			".dsr-fileRow:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dsr-fileName{min-width:0;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none;max-width:45%}",
			".dsr-filePath{min-width:0;color:var(--dsw-alias-label-tertiary);font:11px/16px var(--ds-font-family-code);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}",
			".dsr-fileMeta{color:var(--dsw-alias-label-caption);font:11px/16px var(--ds-font-family-code);flex:none}",
			".dsr-more{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;padding:2px 10px}",
			/* ---- sidebar review panel ---- */
			".dsr-panel{flex-direction:column;height:100%;min-height:0;display:flex}",
			".dsr-panelHead{box-sizing:border-box;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none;align-items:center;gap:8px;height:36px;padding:0 10px;display:flex}",
			".dsr-panelTitle{min-width:0;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}",
			".dsr-panelBody{flex:1;min-height:0;display:flex}",
			".dsr-panelFiles{box-sizing:border-box;border-right:1px solid var(--dsw-alias-border-l2);width:210px;flex:none;margin:0;padding:6px 0;list-style:none;overflow-y:auto}",
			".dsr-pFile{box-sizing:border-box;cursor:pointer;background:0 0;border:none;color:inherit;font:inherit;text-align:left;border-radius:6px;align-items:center;gap:8px;width:100%;padding:4px 8px;display:flex}",
			".dsr-pFile:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dsr-pFile[data-active=true]{background:var(--dsw-alias-interactive-bg-active)}",
			".dsr-pFileName{min-width:0;color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}",
			".dsr-pFileBadge{color:var(--dsw-alias-label-tertiary);font:10px/14px var(--ds-font-family-code);flex:none}",
			".dsr-pFileOpen{width:22px;height:22px;color:var(--dsw-alias-label-tertiary);cursor:pointer;background:0 0;border:none;border-radius:6px;flex:none;place-items:center;padding:0;display:grid}",
			".dsr-pFileOpen:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}",
			".dsr-panelDiff{flex:1;min-width:0;padding-bottom:12px;overflow:auto}",
			".dsr-empty{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;padding:24px 14px;text-align:center}",
			".dsr-hunk{border-top:1px solid var(--dsw-alias-border-l2);padding:6px 0}",
			".dsr-hunk:first-child{border-top:0}",
			".dsr-hunkHead{color:var(--dsw-alias-label-tertiary);font:11px/16px var(--ds-font-family-code);user-select:none;padding:0 12px}",
			".dsr-created{border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;padding:8px 12px}",
			".dsr-created:first-child{border-top:0}",
			".dsr-line{display:block;font:12px/18px var(--ds-font-family-code);white-space:pre;padding:0 12px}",
			".dsr-lineAdd{color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-state-success-tertiary)}",
			".dsr-lineDel{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)}",
			".dsr-lineCtx{color:var(--dsw-alias-label-secondary)}",
			".dsr-trunc{color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px;padding:2px 12px}",
			".dsr-scope{min-width:0;color:var(--dsw-alias-label-caption);font:11px/16px var(--ds-font-family-code);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none;max-width:45%}"
		].join("");

		function injectCss() {
			if (typeof document === "undefined" || !document.head || typeof document.createElement !== "function") return;
			if (document.querySelector('style[data-plugin="dsh-session-review"]') !== null) return;
			var tag = document.createElement("style");
			tag.dataset.plugin = "dsh-session-review";
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

