// context-roller — 浏览器端一半。
//
// 手写的 client bundle，DSH 的模块加载器格式：
// `window.__ModuleLoader__.load({ id, factory })`。factory 拿到模块表的 require，
// 所以只能 require 外壳静态表里有的模块（react / react/jsx-runtime）。
//
// 它往设置面板注册一个「滚动上下文窗口」页面（settings.section）。读写走插件
// 自己在宿主 web server 上注册的接口 `/context-roller/api`：Host 始终是唯一的
// 事实源，改完写回插件行 config（volatile 立即生效 + 落进 profile 的 patch 文件）。
//
// 注入面只有客户端真实存在的两个服务（slots / locale）。客户端没有 settingsScope
// 那套服务——凡声明了不存在的服务，cordis 会让整个 client 插件永远停在
// 「waiting for activation」，页面上的插件同步报错。（dsh-context-length 就是这么死的。）
window.__ModuleLoader__.load({
	id: "dsh-context-roller",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const react = require("react");
		const h = react.createElement;

		/** 设置命名空间 = 插件行 id。 */
		const NS = "context-roller";
		/** 字典命名空间。 */
		const DICT = "context-roller";
		/** 插件自己在宿主上注册的读写接口（root-relative，桌面端经 IPC 桥同样可达）。 */
		const API = "/context-roller/api";

		const DEFAULT_MARKER
			= "[上下文窗口滚动] 为把上下文控制在 {budget} tokens 以内，更早的 {count} 条消息"
			+ "（约 {tokens} tokens）已移出当前上下文窗口，不再注入模型。以下是它们之后的内容。";

		const zh = {
			nav: "滚动上下文窗口",
			title: "滚动上下文窗口",
			intro: "只把最新的 N 个 token 留在模型的视野里，更早的对话滚动出上下文窗口。不摘要、不调用模型、不改写内容——被滚掉的消息仍然完整留在会话日志里。",
			enabled: "启用滚动",
			enabledHint: "关掉后完全不动任何会话，历史原样保留。",
			budget: "每会话预算（tokens）",
			budgetHint: "从最新一条往上累计到这个数为止。支持 500K / 1.5M 这类写法。要小于模型的真实上下文窗口。",
			keep: "至少保留最新消息条数",
			keepHint: "0 表示只按 token 预算裁；调大更安全，但会更早触发滚动。",
			marker: "替换说明的文案",
			markerHint: "可用 {count} 条数、{tokens} 估算 token、{budget} 预算。",
			save: "保存",
			saving: "保存中…",
			saved: "已保存，下一步立即生效",
			reset: "恢复默认",
			unchanged: "没有改动",
			conflict: "设置已被其他地方改过，已重新加载，请再试一次。",
			loadFailed: "读取设置失败",
			unavailable: "设置服务不可用",
			missing: "没有找到 context-roller 的设置命名空间（插件可能没启用）",
			readOnly: "当前部署的设置文档是只读的",
			retry: "重试",
			loading: "读取中…",
			badBudget: "预算要填正整数，或者 500K / 1.5M 这种写法",
			badKeep: "保留条数要是 0 到 100 之间的整数",
			usage: "当前值",
			reasoning: "历史思考过程不发给模型",
			reasoningHint: "只影响注入：历史里的思考块在发请求那一刻被拿掉，会话记录、界面回看、fork 都不变。",
		};

		const en = {
			nav: "Context roller",
			title: "Rolling context window",
			intro: "Keeps only the newest N tokens in the model's view; older turns roll out of the window. Nothing is summarized, no model is called, and the rolled-away messages stay in the session log.",
			enabled: "Enable rolling",
			enabledHint: "Turning this off leaves every session untouched.",
			budget: "Per-session budget (tokens)",
			budgetHint: "Accumulated backwards from the newest message. Accepts 500K / 1.5M. Keep it below the model's real context window.",
			keep: "Messages always kept",
			keepHint: "0 rolls purely by token budget. Larger is safer but rolls sooner.",
			marker: "Replacement marker text",
			markerHint: "Placeholders: {count}, {tokens}, {budget}.",
			save: "Save",
			saving: "Saving…",
			saved: "Saved — takes effect on the next step",
			reset: "Restore defaults",
			unchanged: "Nothing changed",
			conflict: "Settings changed elsewhere. Reloaded; please try again.",
			loadFailed: "Could not read settings",
			unavailable: "Settings service unavailable",
			missing: "No settings namespace for context-roller (is the plugin enabled?)",
			readOnly: "The settings document is read-only here",
			retry: "Retry",
			loading: "Loading…",
			badBudget: "Enter a positive number, or a form like 500K / 1.5M",
			badKeep: "Kept messages must be an integer between 0 and 100",
			usage: "Current value",
			reasoning: "Don't send past thinking to the model",
			reasoningHint: "Injection only: thinking blocks are dropped at request time. The session log, the transcript, and forks stay unchanged.",
		};

		const DEFAULTS = Object.freeze({
			enabled: true,
			maxContextTokens: 500000,
			keepRecentNodes: 1,
			marker: DEFAULT_MARKER,
			stripReasoning: false,
		});

		/** 把 "500k" / "1.5m" / "500000" 解析成正整数；读不懂返回 undefined。 */
		function parseBudget(text) {
			const trimmed = String(text).trim().toLowerCase().replace(/[_,\s]/g, "");
			if (trimmed.length === 0) return void 0;
			const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(trimmed);
			if (match === null) return void 0;
			const scale = match[2] === "k" ? 1e3 : match[2] === "m" ? 1e6 : 1;
			const value = Math.floor(Number(match[1]) * scale);
			return value >= 1 ? value : void 0;
		}

		/** 把预算回写成最短的可读形式：500000 → "500K"。 */
		function formatBudget(value) {
			if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return String(DEFAULTS.maxContextTokens);
			if (value % 1e6 === 0) return `${value / 1e6}M`;
			if (value % 1e3 === 0) return `${value / 1e3}K`;
			return String(value);
		}

		function messageOf(error) {
			return error instanceof Error ? error.message : String(error);
		}

		// ── 样式：只注入一次 ──
		const CSS_ID = "dsh-context-roller/settings.css";
		if (typeof document !== "undefined" && document.querySelector(`style[data-plugin-css="${CSS_ID}"]`) === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-context-roller";
			tag.dataset.pluginCss = CSS_ID;
			tag.textContent = [
				".cr-section{box-sizing:border-box;width:100%;max-width:760px;display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary)}",
				".cr-header{display:flex;flex-direction:column;gap:4px}",
				".cr-title{margin:0;font-size:18px;font-weight:600;line-height:26px;color:var(--dsw-alias-label-primary)}",
				".cr-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}",
				".cr-card{display:flex;flex-direction:column;gap:16px;padding:18px 20px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-module-platform)}",
				".cr-field{display:flex;flex-direction:column;gap:6px}",
				".cr-label{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary)}",
				".cr-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
				".cr-input{box-sizing:border-box;width:100%;height:36px;padding:0 12px;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;transition:border-color .15s ease,box-shadow .15s ease}",
				"textarea.cr-input{height:auto;min-height:76px;padding:8px 12px;resize:vertical;font-family:var(--ds-font-family-code,monospace);font-size:12px;line-height:18px}",
				".cr-input:focus{border-color:var(--dsw-alias-brand-primary);outline:none;box-shadow:0 0 0 2px rgba(59,130,246,.15)}",
				".cr-input:disabled{opacity:.55;cursor:not-allowed}",
				".cr-row{display:flex;align-items:center;gap:10px}",
				".cr-row input[type=checkbox]{width:16px;height:16px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}",
				".cr-alert{display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:8px;font-size:12px;line-height:18px}",
				".cr-alert-success{color:var(--dsw-alias-state-success-primary,#10b981);background:rgba(16,185,129,.1);border:1px solid rgba(16,185,129,.2)}",
				".cr-alert-error{color:var(--dsw-alias-state-error-primary,#ef4444);background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2)}",
				".cr-alert-warn{color:var(--dsw-alias-state-warn-label,#f59e0b);background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.2)}",
				".cr-actions{display:flex;align-items:center;gap:8px;margin-left:auto}",
				".cr-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 14px;font:inherit;font-size:13px;font-weight:500;line-height:20px;border:none;border-radius:8px;cursor:pointer;transition:all .15s ease}",
				".cr-btnPrimary{color:var(--dsw-alias-label-primary-foreground,#fff);background:var(--dsw-alias-button-primary-fill)}",
				".cr-btnPrimary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}",
				".cr-btnSecondary{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2)}",
				".cr-btnSecondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid);border-color:var(--dsw-alias-border-l3)}",
				".cr-btn:disabled{opacity:.45;cursor:not-allowed}",
				".cr-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px}",
			].join("");
			document.head.appendChild(tag);
		}

		function field(label, control, hint) {
			return h("div", { className: "cr-field" }, [
				h("span", { className: "cr-label", key: "label" }, label),
				control,
				hint === undefined ? null : h("span", { className: "cr-hint", key: "hint" }, hint),
			]);
		}

		/**
		 * 「滚动上下文窗口」设置页。
		 * @param {object} props 槽位组合出来的 props（inject face + t）。
		 */
		function RollerSection(props) {
			const { api, t } = props;
			const [snapshot, setSnapshot] = react.useState(null);
			const [loading, setLoading] = react.useState(true);
			const [error, setError] = react.useState("");
			const [enabled, setEnabled] = react.useState(DEFAULTS.enabled);
			const [budget, setBudget] = react.useState(formatBudget(DEFAULTS.maxContextTokens));
			const [keep, setKeep] = react.useState(String(DEFAULTS.keepRecentNodes));
			const [marker, setMarker] = react.useState(DEFAULTS.marker);
			const [reasoning, setReasoning] = react.useState(DEFAULTS.stripReasoning);
			const [saving, setSaving] = react.useState(false);
			const [notice, setNotice] = react.useState("");
			const [failure, setFailure] = react.useState("");

			const hydrate = react.useCallback((namespace) => {
				const value = namespace.value ?? {};
				setEnabled(value.enabled !== false);
				setBudget(formatBudget(typeof value.maxContextTokens === "number" ? value.maxContextTokens : DEFAULTS.maxContextTokens));
				setKeep(String(typeof value.keepRecentNodes === "number" ? value.keepRecentNodes : DEFAULTS.keepRecentNodes));
				setMarker(typeof value.marker === "string" ? value.marker : DEFAULTS.marker);
				setReasoning(value.stripReasoning === true);
			}, []);

			const load = react.useCallback(async () => {
				setLoading(true);
				setError("");
				try {
					const state = await api.read();
					setSnapshot(state);
					hydrate({ value: state.config ?? {} });
				} catch (failure) {
					setError(messageOf(failure));
				} finally {
					setLoading(false);
				}
			}, [api, hydrate]);

			react.useEffect(() => { void load(); }, [load]);

			const commit = react.useCallback(async (patch, successText) => {
				setSaving(true);
				setFailure("");
				setNotice("");
				try {
					const state = await api.write(patch);
					if (state !== null && typeof state === "object" && state.config !== undefined) {
						setSnapshot(state);
						hydrate({ value: state.config });
					}
					setNotice(successText);
				} catch (failure) {
					setFailure(messageOf(failure));
				} finally {
					setSaving(false);
				}
			}, [api, hydrate]);

			const save = () => {
				const tokens = parseBudget(budget);
				if (tokens === undefined) { setFailure(t("badBudget")); return; }
				const recent = Number(keep);
				if (!Number.isInteger(recent) || recent < 0 || recent > 100) { setFailure(t("badKeep")); return; }
				const current = (snapshot !== null && snapshot.config !== undefined) ? snapshot.config : {};
				/** @type {Record<string, unknown>} */
				const patch = {};
				if ((current.enabled !== false) !== enabled) patch.enabled = enabled;
				if (current.maxContextTokens !== tokens) patch.maxContextTokens = tokens;
				if (current.keepRecentNodes !== recent) patch.keepRecentNodes = recent;
				if (current.marker !== marker) patch.marker = marker;
				if ((current.stripReasoning === true) !== reasoning) patch.stripReasoning = reasoning;
				if (Object.keys(patch).length === 0) { setNotice(t("unchanged")); return; }
				void commit(patch, t("saved"));
			};

			const reset = () => {
				void commit({
					enabled: DEFAULTS.enabled,
					maxContextTokens: DEFAULTS.maxContextTokens,
					keepRecentNodes: DEFAULTS.keepRecentNodes,
					marker: DEFAULT_MARKER,
					stripReasoning: DEFAULTS.stripReasoning,
				}, t("saved"));
			};

			const header = h("div", { className: "cr-header" }, [
				h("h2", { className: "cr-title", key: "title" }, t("title")),
				h("p", { className: "cr-intro", key: "intro" }, t("intro")),
			]);

			if (loading) {
				return h("div", { className: "cr-section", "aria-busy": "true" }, [
					header,
					h("p", { className: "cr-intro", key: "loading" }, t("loading")),
				]);
			}

			if (error !== "") {
				return h("div", { className: "cr-section" }, [
					header,
					h("div", { className: "cr-alert cr-alert-error", key: "error" }, `${t("loadFailed")}: ${error}`),
					h("div", { className: "cr-footer", key: "actions" },
						h("button", { type: "button", className: "cr-btn cr-btnSecondary", onClick: () => { void load(); } }, t("retry"))),
				]);
			}

			const writable = snapshot !== null && snapshot.writable === true;

			return h("div", { className: "cr-section" }, [
				header,
				!writable ? h("div", { className: "cr-alert cr-alert-warn", key: "readonly" }, t("readOnly")) : null,
				h("div", { className: "cr-card", key: "card" }, [
					h("div", { className: "cr-row", key: "enabled" }, [
						h("input", {
							key: "check",
							type: "checkbox",
							id: "cr-enabled",
							checked: enabled,
							disabled: !writable || saving,
							onChange: event => { setEnabled(event.target.checked); setNotice(""); setFailure(""); },
						}),
						h("label", { key: "text", htmlFor: "cr-enabled", className: "cr-label" }, t("enabled")),
					]),
					h("span", { className: "cr-hint", key: "enabledHint" }, t("enabledHint")),
					h("div", { className: "cr-row", key: "reasoning" }, [
						h("input", {
							key: "check",
							type: "checkbox",
							id: "cr-reasoning",
							checked: reasoning,
							disabled: !writable || saving,
							onChange: event => { setReasoning(event.target.checked); setNotice(""); setFailure(""); },
						}),
						h("label", { key: "text", htmlFor: "cr-reasoning", className: "cr-label" }, t("reasoning")),
					]),
					h("span", { className: "cr-hint", key: "reasoningHint" }, t("reasoningHint")),
					field(t("budget"), h("input", {
						key: "budget",
						className: "cr-input",
						type: "text",
						value: budget,
						disabled: !writable || saving,
						placeholder: "500K",
						onChange: event => { setBudget(event.target.value); setNotice(""); setFailure(""); },
					}), t("budgetHint")),
					field(t("keep"), h("input", {
						key: "keep",
						className: "cr-input",
						type: "number",
						min: 0,
						max: 100,
						value: keep,
						disabled: !writable || saving,
						onChange: event => { setKeep(event.target.value); setNotice(""); setFailure(""); },
					}), t("keepHint")),
					field(t("marker"), h("textarea", {
						key: "marker",
						className: "cr-input",
						value: marker,
						disabled: !writable || saving,
						rows: 3,
						onChange: event => { setMarker(event.target.value); setNotice(""); setFailure(""); },
					}), t("markerHint")),
					notice !== "" ? h("div", { className: "cr-alert cr-alert-success", key: "notice" }, notice) : null,
					failure !== "" ? h("div", { className: "cr-alert cr-alert-error", key: "failure" }, failure) : null,
					h("div", { className: "cr-footer", key: "actions" }, [
						h("button", {
							key: "reset",
							type: "button",
							className: "cr-btn cr-btnSecondary",
							disabled: !writable || saving,
							onClick: reset,
						}, t("reset")),
						h("button", {
							key: "save",
							type: "button",
							className: "cr-btn cr-btnPrimary",
							disabled: !writable || saving,
							onClick: save,
						}, saving ? t("saving") : t("save")),
					]),
				]),
			]);
		}

		// ── cordis 插件入口 ──
		// 只声明客户端真实存在的服务；多一个不存在的名字，整个插件就永远不激活。
		const inject = ["slots", "locale"];

		/**
		 * 宿主接口客户端：GET 读当前配置，POST 写回插件行 config。
		 * @returns {{ read: () => Promise<any>, write: (patch: Record<string, unknown>) => Promise<any> }}
		 */
		function createApi() {
			return {
				async read() {
					const response = await fetch(API, { cache: "no-store" });
					if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
					return response.json();
				},
				async write(patch) {
					const response = await fetch(API, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(patch),
					});
					const body = await response.json().catch(() => ({}));
					if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : `${response.status} ${response.statusText}`);
					return body;
				},
			};
		}

		/**
		 * 把页面注册进设置面板。
		 * @param {import("@deepseek-ai/cordis").Context} ctx 客户端根上下文。
		 */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(DICT, { zh, en }), "context-roller: dictionaries");
			const api = createApi();
			const t = ctx.locale.bind(DICT);
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: NS,
				order: 25,
				label: () => t("nav"),
				locale: DICT,
				inject: () => ({ api, t }),
			}, RollerSection));
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
