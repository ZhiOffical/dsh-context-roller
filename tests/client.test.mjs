// 浏览器端的冒烟测试：在 Node 里用 vm 造一个最小的外壳，把 lib/client.js 跑起来，
// 确认它能被模块加载器接手、能注册 settings.section、字典和插槽接线都对。
//
// 这里不渲染 React 树（没有渲染器），只验证「装载 → apply → 注册」这条链，
// 真正的像素留给浏览器。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import vm from "node:vm"

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, "..", "lib", "client.js"), "utf8")

/** 把浏览器 bundle 装进一个假外壳，返回它导出的模块。 */
function loadClientBundle() {
	let captured
	const styles = []
	/** 由测试替换的实现；bundle 里裸 `fetch` 解析到这个槽。 */
	let fetchImpl
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load: options => { captured = options },
			},
		},
		document: {
			querySelector: () => null,
			createElement: () => ({ dataset: {}, textContent: "" }),
			head: { appendChild: element => styles.push(element) },
		},
		fetch: (...args) => {
			if (fetchImpl === undefined) throw new Error("fetch is not defined")
			return fetchImpl(...args)
		},
		console,
	}
	vm.runInNewContext(source, sandbox, { filename: "lib/client.js" })
	assert.ok(captured !== undefined, "bundle 没有调用 __ModuleLoader__.load")
	return {
		options: captured,
		fontStyles: styles,
		setFetch: implementation => { fetchImpl = implementation },
	}
}

/** 最小的 React 替身：只要能被 require 到，组件函数本身不在这里跑。 */
const reactStub = {
	createElement: (type, props, ...children) => ({ type, props, children }),
	useState: value => [value, () => {}],
	useEffect: () => {},
	useCallback: fn => fn,
}

const require = id => {
	if (id === "react") return reactStub
	if (id === "react/jsx-runtime") return { jsx: reactStub.createElement, jsxs: reactStub.createElement }
	throw new Error(`意外的外部模块：${id}`)
}

const tests = []
const test = (name, run) => tests.push({ name, run })

test("bundle 以包名注册，工厂能产出 apply", () => {
	const { options } = loadClientBundle()
	assert.equal(options.id, "dsh-context-roller")
	const exported = options.factory(require)
	assert.equal(typeof exported.apply, "function")
	assert.deepEqual([...exported.inject], ["slots", "locale"])
})

test("apply 注册字典、绑定翻译、在 settings.section 里占一格", () => {
	const { options, fontStyles } = loadClientBundle()
	const exported = options.factory(require)
	const registered = []
	const dictionaries = []
	let boundNs
	const ctx = {
		effect: run => { run() },
		locale: {
			register: (ns, dict) => { dictionaries.push({ ns, dict }) },
			bind: ns => { boundNs = ns; return key => `t:${key}` },
		},
		get: () => { throw new Error("客户端没有 settingsScope 那套服务，不许伸手去取") },
		slots: {
			inject: (name, run) => { assert.equal(name, "settings.section"); run() },
			register: (options, Component) => { registered.push({ options, Component }) },
		},
	}
	exported.apply(ctx)

	assert.equal(dictionaries.length, 1)
	assert.equal(dictionaries[0].ns, "context-roller")
	assert.equal(typeof dictionaries[0].dict.zh.nav, "string")
	assert.equal(typeof dictionaries[0].dict.en.nav, "string")
	assert.equal(boundNs, "context-roller")

	assert.equal(registered.length, 1)
	const { options: slot, Component } = registered[0]
	assert.equal(slot.name, "settings.section")
	assert.equal(slot.id, "context-roller")
	assert.equal(slot.order, 25)
	assert.equal(slot.locale, "context-roller")
	assert.equal(slot.label(), "t:nav")
	assert.equal(typeof Component, "function")
	const face = slot.inject()
	assert.equal(typeof face.api.read, "function")
	assert.equal(typeof face.api.write, "function")
	assert.equal(typeof face.t, "function")

	// 样式只注入一次
	assert.equal(fontStyles.length, 1)
	assert.match(fontStyles[0].textContent, /\.cr-section/)
	assert.equal(fontStyles[0].dataset.pluginCss, "dsh-context-roller/settings.css")
})

test("预算解析与回写两个助手都在，且组件是纯函数组件", () => {
	const { options } = loadClientBundle()
	const exported = options.factory(require)
	assert.equal(typeof exported.apply, "function")
	assert.match(source, /function parseBudget\(text\)/)
	assert.match(source, /function formatBudget\(value\)/)
	// 组件里不许直接伸手去改 settings 文档，只能走 mutate
	assert.equal(/configEditor|settings\.write/.test(source), false)
})

let failed = 0
test("读写走插件自己在宿主上注册的 /context-roller/api", async () => {
	const { options, setFetch } = loadClientBundle()
	const exported = options.factory(require)
	const registered = []
	exported.apply({
		effect: run => { run() },
		locale: { register: () => {}, bind: () => key => key },
		slots: {
			inject: (name, run) => { assert.equal(name, "settings.section"); run() },
			register: slot => { registered.push(slot) },
		},
	})
	const face = registered[0].inject()
	const calls = []
	setFetch(async (url, init) => {
		calls.push({ url, init })
		return { ok: true, json: async () => ({ config: { maxContextTokens: 1000 } }) }
	})
	await face.api.read()
	await face.api.write({ maxContextTokens: 1000 })
	assert.equal(calls[0].url, "/context-roller/api")
	assert.equal(calls[0].init.cache, "no-store")
	assert.equal(calls[1].init.method, "POST")
	assert.equal(calls[1].init.headers["content-type"], "application/json")
	assert.deepEqual(JSON.parse(calls[1].init.body), { maxContextTokens: 1000 })
})

test("设置页有「历史思考不发给模型」开关，并把它写进 patch", () => {
	const { options } = loadClientBundle()
	const exported = options.factory(require)
	const dictionaries = []
	exported.apply({
		effect: run => { run() },
		locale: { register: (ns, dict) => { dictionaries.push(dict) }, bind: () => key => key },
		slots: { inject: (_name, run) => { run() }, register: () => {} },
	})
	const [dictionary] = dictionaries
	// 只影响注入：请求边界上拿掉思考块，会话记录不动。
	for (const language of ["zh", "en"]) {
		assert.equal(typeof dictionary[language].reasoning, "string")
		assert.equal(typeof dictionary[language].reasoningHint, "string")
	}
	assert.match(source, /cr-reasoning/)
	assert.match(source, /patch\.stripReasoning = reasoning/)
	assert.match(source, /stripReasoning: DEFAULTS\.stripReasoning/)
})

test("清单里声明的客户端依赖都是真实存在的包", () => {
	const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"))
	const inject = manifest.dsh?.client?.inject ?? []
	assert.ok(inject.includes("@deepseek-ai/dsh-client-ui-settings"), "settings.section 属于 dsh-client-ui-settings")
	for (const name of inject) {
		// 只认官方客户端包名；写错一个名字，条目会永远停在 waiting for activation。
		assert.match(name, /^@deepseek-ai\/dsh-client-(ui-)?[a-z-]+$/)
	}
	assert.ok(!inject.includes("@deepseek-ai/dsh-client-ui-slots"), "slots 由 dsh-client-runtime 提供，不存在独立包")
})

for (const { name, run } of tests) {
	try {
		await run()
		console.log(`ok  ${name}`)
	} catch (error) {
		failed += 1
		console.error(`FAIL ${name}\n     ${error.message}`)
	}
}
console.log(failed === 0 ? `\n全部通过（${tests.length}）` : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
