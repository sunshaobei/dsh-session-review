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

		/* ------------------------------- dock strip -------------------------------- */

		/**
		 * The composer dock strip. Props come from the slot inject:
		 * `{ sessionId, fetchFiles, openReview, runAction }`.
		 */
		function DockRow(props) {
			var sessionId = props.sessionId;
			var fetchFiles = props.fetchFiles;
			var openReview = props.openReview;
			var runAction = props.runAction;
			var [files, setFiles] = React.useState(null);
			var [expanded, setExpanded] = React.useState(false);
			var [actionError, setActionError] = React.useState(null);
			var [busy, setBusy] = React.useState(false);
			var loadRef = React.useRef(0);

			var load = React.useCallback(
				function (sid) {
					if (!sid) {
						setFiles([]);
						return;
					}
					var token = ++loadRef.current;
					fetchFiles(sid)
						.then(function (value) {
							if (token !== loadRef.current) return;
							setFiles(value && Array.isArray(value.files) ? value.files : []);
						})
						.catch(function () {
							if (token !== loadRef.current) return;
							setFiles([]);
						});
				},
				[fetchFiles]
			);

			React.useEffect(
				function () {
					load(sessionId);
					var timer = setInterval(function () {
						load(sessionId);
					}, POLL_MS);
					return function () {
						clearInterval(timer);
					};
				},
				[sessionId, load]
			);

			/** Run one undo/save action (single or all), then refetch. */
			var act = function (method, file) {
				if (busy || !sessionId) return;
				setBusy(true);
				runAction(method, sessionId, file)
					.then(function () {
						setActionError(null);
						load(sessionId);
					})
					.catch(function (reason) {
						setActionError(reason instanceof Error ? reason.message : String(reason));
						load(sessionId);
					})
					.finally(function () {
						setBusy(false);
					});
			};

			if (!Array.isArray(files) || files.length === 0 && actionError === null) return null;

			var totals = sumLines(files);
			var rows = files.slice(0, DOCK_LIST_LIMIT);
			var hasMore = files.length > DOCK_LIST_LIMIT;
			return React.createElement(
				"div",
				{ className: "dsr-dock" },
				React.createElement(
					"div",
					{ className: "dsr-card" },
					React.createElement(
						"div",
						{ className: "dsr-bar" },
						React.createElement(
							"button",
							{
								type: "button",
								className: "dsr-toggle",
								disabled: files.length === 0,
								onClick: function () {
									setExpanded(function (v) {
										return !v;
									});
								},
								title: expanded ? "收起文件列表" : "展开本轮修改的文件"
							},
							React.createElement("span", { className: "dsr-chevron", "data-open": expanded, children: "▸" }),
							React.createElement("span", { className: "dsr-summary", children: "本轮修改 " + files.length + " 个文件" }),
							React.createElement("span", { className: "dsr-statAdd", children: "+" + totals.add }),
							React.createElement("span", { className: "dsr-statDel", children: "−" + totals.del })
						),
						React.createElement(
							"button",
							{
								type: "button",
								className: "dsr-review",
								disabled: busy || files.length === 0,
								onClick: function () {
									act("files.undoAll", null);
								},
								title: "撤销全部修改：恢复每个文件到会话前状态（新建文件将被删除）"
							},
							"撤销全部"
						),
						React.createElement(
							"button",
							{
								type: "button",
								className: "dsr-review",
								disabled: busy || files.length === 0,
								onClick: function () {
									act("files.saveAll", null);
								},
								title: "保存全部：保留所有修改并从列表移除"
							},
							"保存全部"
						),
						React.createElement(
							"button",
							{
								type: "button",
								className: "dsr-review",
								disabled: busy || files.length === 0,
								onClick: function () {
									openReview(sessionId, null);
								},
								title: "在侧边栏打开本轮修改的完整 review"
							},
							"Review 全部"
						)
					),
					actionError !== null
						? React.createElement("div", { className: "dsr-error", title: actionError, children: actionError })
						: null,
					expanded
						? React.createElement(
								"ul",
								{ className: "dsr-list" },
								rows.map(function (file) {
									return React.createElement(
										"li",
										{ key: file.abs },
										React.createElement(
											"div",
											{
												className: "dsr-file dsr-fileRow",
												onClick: function () {
													openReview(sessionId, file);
												},
												title: "在侧边栏 review " + file.path
											},
											React.createElement("span", { className: "dsr-fileName", children: file.name }),
											React.createElement("span", { className: "dsr-filePath", children: file.path }),
											React.createElement("span", { className: "dsr-fileMeta", children: file.created ? "新建" : file.hunkCount + " 处" }),
											React.createElement("span", { className: "dsr-statAdd", children: "+" + (file.addLines ?? 0) }),
											React.createElement("span", { className: "dsr-statDel", children: "−" + (file.delLines ?? 0) }),
											React.createElement(
												"button",
												{
													type: "button",
													className: "dsr-act",
													"data-danger": true,
													disabled: busy,
													title: "撤销该文件的全部修改（新建文件将被删除）",
													onClick: function (event) {
														event.stopPropagation();
														act("files.undo", file);
													},
													children: "↩"
												}
											),
											React.createElement(
												"button",
												{
													type: "button",
													className: "dsr-act",
													disabled: busy,
													title: "保留该文件的修改并从列表移除",
													onClick: function (event) {
														event.stopPropagation();
														act("files.save", file);
													},
													children: "✓"
												}
											)
										)
									);
								}),
								hasMore ? React.createElement("li", { className: "dsr-more", children: "… 共 " + files.length + " 个文件" }) : null
							)
						: null
				)
			);
		}

		/* ----------------------------- review panel -------------------------------- */

		/** One hunk's diff lines with a small header row. */
		function HunkBlock(props) {
			var hunk = props.hunk;
			var lines = diffLines(hunk.oldText, hunk.newText);
			var head = (hunk.tool === "write" ? "write" : "edit") + " · " + timeLabel(hunk.time) + (hunk.truncated ? " · 已截断" : "");
			return React.createElement(
				"div",
				{ className: "dsr-hunk" },
				React.createElement("div", { className: "dsr-hunkHead", children: head }),
				lines.map(function (line, index) {
					var cls = line.t === "add" ? "dsr-lineAdd" : line.t === "del" ? "dsr-lineDel" : "dsr-lineCtx";
					return React.createElement("span", { key: index, className: "dsr-line " + cls, children: line.text });
				})
			);
		}

		/** Created-file block: the current content rendered as pure additions. */
		function CreatedBlock(props) {
			var content = props.content;
			var truncated = props.truncated;
			var lines = linesOf(content);
			var shown = lines.slice(0, CREATED_LINE_LIMIT);
			return React.createElement(
				"div",
				{ className: "dsr-created" },
				React.createElement("div", { className: "dsr-hunkHead", children: "新建文件（本会话创建）" }),
				shown.map(function (line, index) {
					return React.createElement("span", { key: index, className: "dsr-line dsr-lineAdd", children: line });
				}),
				truncated || lines.length > CREATED_LINE_LIMIT
					? React.createElement("div", { className: "dsr-trunc", children: "… 内容过长已截断（共 " + lines.length + " 行）" })
					: null
			);
		}

		/**
		 * The sidebar review tab. Props come from better-sidebar's
		 * TabComponentProps: `{ctx, store, scope, tab, visible}`.
		 */
		function ReviewPanel(props) {
			var ctx = props.ctx;
			var scope = props.scope;
			var tab = props.tab;
			var visible = props.visible;
			var [files, setFiles] = React.useState(null);
			var [selected, setSelected] = React.useState(null);
			var [payload, setPayload] = React.useState(null);
			var [created, setCreated] = React.useState(null);
			var [error, setError] = React.useState(null);
			var generation = React.useRef(0);

			var loadFiles = React.useCallback(
				function () {
					if (!scope || !scope.sessionId) return;
					var token = ++generation.current;
					callApi("files.list", scope)
						.then(function (value) {
							if (token !== generation.current) return;
							var list = value && Array.isArray(value.files) ? value.files : [];
							setFiles(list);
							setError(null);
							return list;
						})
						.catch(function (reason) {
							if (token !== generation.current) return;
							setFiles([]);
							setError(reason instanceof Error ? reason.message : String(reason));
						});
				},
				[scope]
			);

			// initial fetch + refetch when the tab becomes visible again + a
			// light poll so undo/save actions from the dock reflect here too
			React.useEffect(
				function () {
					loadFiles();
					if (!visible) return;
					var timer = setInterval(loadFiles, POLL_MS);
					return function () {
						clearInterval(timer);
					};
				},
				[loadFiles, visible]
			);

			// resolve the selected file: explicit selection wins, then the
			// module selection store, then the newest file.
			var active = null;
			if (Array.isArray(files) && files.length > 0) {
				if (selected !== null) {
					for (var i = 0; i < files.length; i++) {
						if (files[i].path === selected || files[i].abs === selected) {
							active = files[i];
							break;
						}
					}
				}
				if (active === null && selection.path !== null) {
					for (var k = 0; k < files.length; k++) {
						if (files[k].path === selection.path || files[k].abs === selection.path) {
							active = files[k];
							break;
						}
					}
				}
				if (active === null) active = files[0];
			}

			// initial selection from the tab seed
			React.useEffect(
				function () {
					var seed = tab && tab.meta && typeof tab.meta.path === "string" ? tab.meta.path : null;
					if (seed !== null) setSelected(seed);
					else setSelected(null);
				},
				[tab]
			);

			// module selection store -> live re-target when a focused tab
			// receives a new file from the dock
			React.useEffect(function () {
				return subscribeSelection(function (path) {
					setSelected(path);
				});
			}, []);

			// load the active file's hunks / created content
			React.useEffect(
				function () {
					setPayload(null);
					setCreated(null);
					if (active === null || !scope || !scope.sessionId) return;
					var token = ++generation.current;
					var sid = scope.sessionId;
					var cwd = scope.cwd;
					callApi("files.diff", { sessionId: sid, cwd: cwd, path: active.abs })
						.then(function (value) {
							if (token !== generation.current) return;
							setPayload(value);
						})
						.catch(function () {
							if (token !== generation.current) return;
							setPayload({ root: "", path: active.path, created: false, hunks: [] });
						});
					if (active.created) {
						callApi("files.read", { sessionId: sid, cwd: cwd, path: active.abs })
							.then(function (value) {
								if (token !== generation.current) return;
								setCreated(value && value.kind === "text" ? value : { kind: "text", content: "", truncated: false });
							})
							.catch(function () {
								if (token !== generation.current) return;
								setCreated({ kind: "text", content: "", truncated: false });
							});
					}
				},
				[active, scope]
			);

			var head = "Review";
			if (Array.isArray(files)) head = "Review · " + files.length + " 个文件";
			if (scope && scope.cwd) head += " · " + basenameOf(scope.cwd);

			return React.createElement(
				"div",
				{ className: "dsr-panel" },
				React.createElement(
					"div",
					{ className: "dsr-panelHead" },
					React.createElement("span", { className: "dsr-panelTitle", children: head })
				),
				React.createElement(
					"div",
					{ className: "dsr-panelBody" },
					React.createElement(
						"ul",
						{ className: "dsr-panelFiles" },
						Array.isArray(files) && files.length === 0
							? React.createElement("li", { className: "dsr-empty", children: "本轮暂无修改" })
							: null,
						Array.isArray(files)
							? files.map(function (file) {
									return React.createElement(
										"li",
										{ key: file.abs },
										React.createElement(
											"div",
											{
												className: "dsr-pFile",
												"data-active": active !== null && file.abs === active.abs,
												onClick: function () {
													setSelected(file.path);
													setSelection(file.path);
												}
											},
											React.createElement("span", { className: "dsr-pFileName", title: file.path, children: file.name }),
											React.createElement("span", { className: "dsr-pFileBadge", children: file.created ? "新建" : file.hunkCount }),
											React.createElement(
												"button",
												{
													type: "button",
													className: "dsr-pFileOpen",
													title: "在侧边栏编辑器打开",
													onClick: function (event) {
														event.stopPropagation();
														var sidebar = safeGet(ctx, "betterSidebar");
														if (sidebar !== undefined && sidebar !== null && typeof sidebar.openFile === "function") {
															try {
																sidebar.openFile(scope, file.abs);
															} catch {
																/* best effort */
															}
														}
													},
													children: "↗"
												}
											)
										)
									);
								})
							: null
					),
					React.createElement(
						"div",
						{ className: "dsr-panelDiff" },
						error !== null ? React.createElement("div", { className: "dsr-empty", children: error }) : null,
						active !== null && payload === null
							? React.createElement("div", { className: "dsr-empty", children: "加载中…" })
							: null,
						active !== null && payload !== null
							? React.createElement(
									"div",
									null,
									payload.hunks.length === 0 && !payload.created
										? React.createElement("div", { className: "dsr-empty", children: "该文件无可用差异" })
										: null,
									payload.created ? React.createElement(CreatedBlock, { content: created ? created.content : "", truncated: created ? created.truncated : false }) : null,
									payload.hunks.map(function (hunk, index) {
										return React.createElement(HunkBlock, { key: index, hunk: hunk });
									})
								)
							: null
					)
				)
			);
		}

		/* --------------------------------- apply ----------------------------------- */

		/** Required services: the slot registry and the session list feed. */
		var inject = ["slots", "sessions"];

		/** Read a lazily-available service without failing the plugin. */
		function safeGet(ctx, name) {
			try {
				return ctx.get(name);
			} catch {
				return undefined;
			}
		}

		/** Open the review panel (all files), or target one file. */
		function openReview(ctx, scope, file) {
			if (!scope || !scope.sessionId) return;
			var sidebar = safeGet(ctx, "betterSidebar");
			if (sidebar !== undefined && sidebar !== null && typeof sidebar.openTab === "function") {
				try {
					sidebar.openTab(
						{
							type: TAB_ID,
							title: "Review",
							meta: file !== null && file !== undefined ? { path: file.abs } : undefined
						},
						scope
					);
					setSelection(file !== null && file !== undefined ? file.abs : null);
					return;
				} catch {
					/* fall through to the host opener */
				}
			}
			var workspaces = safeGet(ctx, "workspaces");
			if (workspaces !== undefined && workspaces !== null && typeof workspaces.openPath === "function") {
				try {
					if (file !== null && file !== undefined) workspaces.openPath(file.abs).catch(function () {});
					return;
				} catch {
					/* best effort */
				}
			}
		}

		/**
		 * Client plugin body: mount the composer dock strip and register the
		 * sidebar review tab (lazily, once better-sidebar appears — an
		 * absent sidebar degrades to the host opener instead of breaking the
		 * plugin).
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			injectCss();
			var sessions = ctx.sessions;

			/** {sessionId, cwd} of the current session (list feed). */
			var scopeOf = function (sessionId) {
				var snap = sessions.list.getSnapshot();
				var sid = sessionId !== undefined && sessionId !== null ? sessionId : snap.current;
				var row = sid !== undefined ? snap.byId[sid] : undefined;
				return { sessionId: sid, cwd: typeof row?.cwd === "string" && row.cwd !== "" ? row.cwd : undefined };
			};

			var fetchFiles = function (sessionId) {
				return callApi("files.list", scopeOf(sessionId));
			};

			/** Run one undo/save API method (file === null means the all-variant). */
			var runAction = function (method, sessionId, file) {
				var scope = scopeOf(sessionId);
				return callApi(method, {
					sessionId: scope.sessionId,
					cwd: scope.cwd,
					...(file !== null && file !== undefined ? { path: file.abs } : {})
				});
			};

			var openFor = function (sessionId, file) {
				openReview(ctx, scopeOf(sessionId), file);
			};

			ctx.slots.inject("conversation.input.dock", function () {
				return ctx.slots.register(
					{
						name: "conversation.input.dock",
						id: "session-review",
						order: 15,
						inject: function (sessionId) {
							return {
								sessionId: sessionId,
								fetchFiles: fetchFiles,
								openReview: openFor,
								runAction: runAction
							};
						}
					},
					DockRow
				);
			});

			// Register the sidebar tab once better-sidebar becomes available
			// (and unregister on dispose). No hard dependency.
			var unregisterTab = null;
			var tryRegisterTab = function () {
				if (unregisterTab !== null) return;
				var sidebar = safeGet(ctx, "betterSidebar");
				if (sidebar === undefined || sidebar === null || typeof sidebar.registerTab !== "function") return;
				try {
					unregisterTab = sidebar.registerTab({
						id: TAB_ID,
						title: "Review",
						order: 200,
						single: true,
						icon: function (size) {
							var Icon = primitives.IconListPenOutline16;
							return Icon ? React.createElement(Icon, { size: size }) : null;
						},
						component: ReviewPanel
					});
				} catch (error) {
					console.error("[dsh-session-review] registerTab failed:", error);
					unregisterTab = null;
				}
			};
			tryRegisterTab();
			var stopServiceWatch = ctx.on("internal/service", function (name, impl) {
				if (name === "betterSidebar" && impl) tryRegisterTab();
			});

			ctx.effect(function () {
				var disposers = [];
				disposers.push(stopServiceWatch);
				return function () {
					if (unregisterTab !== null) {
						try {
							unregisterTab();
						} catch {
							/* best effort */
						}
						unregisterTab = null;
					}
					for (var i = 0; i < disposers.length; i++) {
						try {
							disposers[i]();
						} catch {
							/* best effort */
						}
					}
					selection.listeners.clear();
				};
			}, "dsh-session-review: dock strip + sidebar review tab");
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.__test = {
			basenameOf: basenameOf,
			linesOf: linesOf,
			diffLines: diffLines,
			sumOps: sumOps,
			sumLines: sumLines,
			timeLabel: timeLabel,
			callApi: callApi,
			openReview: openReview,
			setSelection: setSelection,
			subscribeSelection: subscribeSelection,
			DOCK_LIST_LIMIT: DOCK_LIST_LIMIT
		};
		return module.exports;
	}
});
