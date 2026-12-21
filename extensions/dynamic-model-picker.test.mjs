// node extensions/dynamic-model-picker.test.mjs
// Pure helpers plus one end-to-end pass through the extension's session_start
// handler, with stub servers so no model server is needed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "dynamic-model-picker-"));
const agentDir = path.join(home, ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });

const mod = await import("./dynamic-model-picker.ts");

function stubFetch() {
	const calls = [];
	const routes = new Map();
	const ok = (body) => ({ ok: true, status: 200, json: async () => body });
	const fetchImpl = async (url, init = {}) => {
		calls.push({ url, headers: init.headers || {} });
		const route = routes.get(url);
		if (!route) return { ok: false, status: 404, json: async () => ({}) };
		return route();
	};
	return { calls, routes, ok, fetchImpl };
}

assert.equal(mod.paramScore("qwen3.8-27b-splash"), 27);
assert.equal(mod.paramScore("unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M"), 27);
assert.equal(mod.paramScore("glm-5.1"), -1);
assert.equal(mod.paramScore("unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL"), -1);
assert.equal(mod.paramScore("mistral-large-4-1t-a52b"), 52);

const lmSource = { type: "lmstudio", provider: "lmstudio", urls: ["http://ls:1234"] };
const unSource = { type: "unsloth", provider: "unsloth", urls: ["http://un:8888/v1"], token: "key" };
const strataSource = { type: "strata", provider: "strata", urls: ["http://127.0.0.1:18092/v1"], token: "local" };

assert.deepEqual(
	mod.parseModels(lmSource, {
		models: [
			{ type: "llm", key: "qwen3.8-27b", loaded_instances: [{ config: { context_length: 131072 } }] },
			{ type: "llm", key: "glm-5.1", loaded_instances: [] },
			{ type: "embedding", key: "embed", loaded_instances: [{ config: {} }] },
		],
	}).map((m) => [m.id, m.contextWindow]),
	[["qwen3.8-27b", 131072]],
);
assert.equal(
	mod.parseModels(lmSource, {
		models: [{ type: "llm", key: "lfm3-vl-2b", loaded_instances: [{ config: { context_length: 64000, parallel: 4 } }] }],
	})[0].contextWindow,
	64000,
	"LM Studio reports full model context; parallel slots do not reduce per-session window",
);
assert.deepEqual(
	mod.parseModels(unSource, {
		data: [
			{ id: "unsloth/Qwen3.8-27B-GGUF", loaded: true, display_name: "Qwen 27B", context_length: 32768 },
			{ id: "unsloth/GLM-5.3-Flash-GGUF", loaded: false },
			{ id: "whisper-large", loaded: true, task: "audio" },
		],
	}).map((m) => m.id),
	["unsloth/Qwen3.8-27B-GGUF"],
);
assert.deepEqual(
	mod.parseModels(strataSource, {
		data: [
			{ id: "inkling-4b", loaded: true, name: "Inkling 4B", contextWindow: 8192, maxTokens: 2048, reasoning: false, input: ["text"], compat: { supportsDeveloperRole: true, supportsReasoningEffort: false } },
			{ id: "other-7b", loaded: false },
		],
	}).map((m) => m.id),
	["inkling-4b"],
);
const llamaCpp = mod.parseModels(strataSource, {
	models: [{ name: "qwen4-35b-a3b", model: "qwen4-35b-a3b", type: "model" }],
	data: [{ id: "qwen4-35b-a3b", object: "model", meta: { n_ctx: 131072 } }],
});
assert.deepEqual(llamaCpp.map((m) => m.id), ["qwen4-35b-a3b"], "llama.cpp data rows are loaded");
assert.equal(llamaCpp[0].contextWindow, 131072, "llama.cpp n_ctx sets context window");

const stub = stubFetch();
stub.routes.set("http://un:8888/api/inference/loaded-models", () =>
	stub.ok({ data: [{ id: "unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL", loaded: true, context_length: 131072 }] }),
);
const un = await mod.discover(unSource, stub.fetchImpl);
assert.deepEqual(un.models.map((m) => m.id), ["unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL"]);
assert.equal(un.base, "http://un:8888/v1");
assert.equal(stub.calls[0].url, "http://un:8888/api/inference/loaded-models");
assert.equal(stub.calls[0].headers.Authorization, "Bearer key");

stub.calls.length = 0;
stub.routes.clear();
stub.routes.set("http://un:8888/api/inference/loaded-models", () => ({ ok: false, status: 404, json: async () => ({}) }));
stub.routes.set("http://un:8888/v1/models", () => stub.ok({ data: [{ id: "unsloth/GLM-5.3-Flash-GGUF", loaded: true }] }));
assert.deepEqual((await mod.discover(unSource, stub.fetchImpl)).models.map((m) => m.id), ["unsloth/GLM-5.3-Flash-GGUF"]);
assert.equal(stub.calls.at(-1).url, "http://un:8888/v1/models", "404 on the fast endpoint falls back to /v1/models");

stub.calls.length = 0;
stub.routes.clear();
stub.routes.set("http://ls:1234/api/v1/models", () => stub.ok({ models: [{ type: "llm", key: "qwen3.8-9b", loaded_instances: [{ config: { context_length: 32768 } }] }] }));
assert.deepEqual((await mod.discover(lmSource, stub.fetchImpl)).models.map((m) => m.id), ["qwen3.8-9b"]);
assert.deepEqual(stub.calls[0].headers, {});

fs.writeFileSync(path.join(agentDir, "lmstudio.json"), JSON.stringify({ urls: [{ name: "gpu", url: "http://gpu:1234", token: "$TEST_TOKEN" }] }));
fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { unsloth: { baseUrl: "http://unsloth:8888/v1", apiKey: "unsloth-key" } } }));
process.env.TEST_TOKEN = "lm-key";
const defaults = mod.resolveSources({ homeDir: home });
assert.ok(defaults.some((s) => s.provider === "unsloth"));
assert.ok(defaults.some((s) => s.provider === "lmstudio/gpu"));
assert.ok(defaults.some((s) => s.type === "strata"), "default strata source is enumerated");
const unslothDefault = defaults.find((s) => s.provider === "unsloth");
assert.deepEqual(unslothDefault.urls, ["http://unsloth:8888/v1", "http://127.0.0.1:8888/v1"]);
assert.equal(unslothDefault.token, "unsloth-key");
const lmDefault = defaults.find((s) => s.provider === "lmstudio/gpu");
assert.equal(lmDefault.token, "lm-key");

const configPath = path.join(home, "sources.json");
fs.writeFileSync(configPath, JSON.stringify({ sources: [
	{ type: "openai", provider: "custom", url: ["http://a:8000/v1", "http://b:8000/v1"], token: "$TEST_TOKEN" },
	{ type: "unknown", provider: "nope", url: "http://c:8000/v1" },
] }));
const configured = mod.resolveSources({ homeDir: home, configPath });
assert.ok(configured.some((s) => s.provider === "custom"), "explicit config source included");
assert.ok(configured.some((s) => s.provider === "unsloth"), "defaults still enumerated when explicit config present");
const custom = configured.find((s) => s.provider === "custom");
assert.deepEqual(custom.urls, ["http://a:8000/v1", "http://b:8000/v1"]);
assert.equal(custom.token, "lm-key");

assert.equal(mod.shouldSwitch("startup", ["node", "pi"]), true);
assert.equal(mod.shouldSwitch("startup", ["node", "pi", "--model", "x"]), false);
assert.equal(mod.shouldSwitch("startup", ["node", "pi", "-m", "x"]), false);
assert.equal(mod.shouldSwitch("startup", ["node", "pi", "--provider=x"]), false);
assert.equal(mod.shouldSwitch("resume", ["node", "pi"]), false);

// Model filter: mistral-large denied by default; config allow/deny are substring matches, deny wins.
assert.deepEqual(mod.resolveModelFilter({ homeDir: home }), { allow: [], deny: ["mistral-large"] }, "default denies mistral-large");
assert.equal(mod.modelAllowed("mistral-large-4-1t-a52b", mod.resolveModelFilter({ homeDir: home })), false);
assert.equal(mod.modelAllowed("qwen/qwen4-35b-a3b", mod.resolveModelFilter({ homeDir: home })), true);
assert.equal(mod.modelAllowed("meta/muse-glimmer-1.5", mod.resolveModelFilter({ homeDir: home })), true);
const filterConfig = path.join(home, "filter.json");
fs.writeFileSync(filterConfig, JSON.stringify({ allow: ["qwen4", "glimmer"], deny: ["qwen3.8"] }));
const explicitFilter = mod.resolveModelFilter({ homeDir: home, configPath: filterConfig });
assert.deepEqual(explicitFilter, { allow: ["qwen4", "glimmer"], deny: ["qwen3.8"] });
assert.equal(mod.modelAllowed("qwen/qwen4-35b-a3b", explicitFilter), true);
assert.equal(mod.modelAllowed("meta/muse-glimmer-1.5", explicitFilter), true);
assert.equal(mod.modelAllowed("unsloth/qwen3.8-27b", explicitFilter), false, "deny wins over allow");
assert.equal(mod.modelAllowed("mistral-large-4-1t-a52b", explicitFilter), false, "non-allowlisted models are excluded");
fs.writeFileSync(filterConfig, JSON.stringify({ deny: [] }));
assert.deepEqual(mod.resolveModelFilter({ homeDir: home, configPath: filterConfig }).deny, [], "explicit empty deny disables the default");

const candidate = (id, provider, order) => ({ model: { id, provider }, discovered: { id }, source: { provider }, base: "http://x", order });
assert.equal(
	mod.pickBest([
		candidate("unsloth/DeepSeek-V4.1-Flash-1017-GGUF", "unsloth", 0),
		candidate("qwen3.8-27b-splash", "lmstudio", 1),
	]).model.provider,
	"lmstudio",
	"a date in an id never outranks a real 27B parameter count",
);
assert.equal(
	mod.pickBest([candidate("first", "a", 0), candidate("second", "b", 1)]).model.id,
	"first",
	"with no params named, list order wins",
);
assert.equal(mod.pickBest([]), undefined);

const integrationConfig = path.join(home, "integration.json");
fs.writeFileSync(integrationConfig, JSON.stringify({ sources: [
	{ type: "unsloth", provider: "unsloth", url: "http://un:8888/v1", token: "key" },
	{ type: "lmstudio", provider: "lmstudio", url: "http://ls:1234" },
] }));
process.env.DYNAMIC_MODEL_PICKER_CONFIG = integrationConfig;

const live = stubFetch();
live.routes.set("http://un:8888/api/inference/loaded-models", () =>
	live.ok({ data: [{ id: "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M", loaded: true, context_length: 32768 }] }),
);
live.routes.set("http://ls:1234/api/v1/models", () =>
	live.ok({ models: [{ type: "llm", key: "qwen3.8-9b", loaded_instances: [{ config: { context_length: 32768 } }] }] }),
);

const originalFetch = globalThis.fetch;
globalThis.fetch = live.fetchImpl;
try {
	let handler;
	let virtual;
	const setCalls = [];
	const registered = new Map();
	const registryModels = [
		{ provider: "unsloth", id: "unsloth/GLM-5.3-Flash-GGUF", name: "GLM", input: ["text"], cost: {}, contextWindow: 128000, maxTokens: 32000 },
		{ provider: "lmstudio", id: "qwen3.8-9b", name: "Qwen 9B", input: ["text"], cost: {}, contextWindow: 32768, maxTokens: 32000 },
	];
	const pi = {
		on: (name, fn) => { if (name === "session_start") handler = fn; },
		registerVirtualModel: (definition) => { virtual = definition; },
		setModel: async (model) => { setCalls.push(model.id); return true; },
		registerProvider: (name, config) => {
			registered.set(name, config);
			for (const model of config.models) {
				if (!registryModels.some((m) => m.provider === name && m.id === model.id)) {
					registryModels.push({ ...model, provider: name });
				}
			}
		},
	};
	const ctx = {
		model: { provider: "other", id: "starter" },
		modelRegistry: {
			find: (provider, id) => registryModels.find((m) => m.provider === provider && m.id === id),
			getAll: () => registryModels,
		},
	};
	mod.default(pi);
	assert.ok(handler, "registers a session_start handler");
	assert.equal(virtual.provider, "dynamic");
	assert.equal(virtual.id, "auto");
	await handler({ reason: "startup" }, ctx);
	assert.deepEqual(setCalls, ["unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M"], "27B beats the 9B on the other server");
	assert.ok(registered.has("unsloth"), "a model outside the static catalog gets registered");
	assert.deepEqual(
		registered.get("unsloth").models.map((m) => m.id),
		["unsloth/GLM-5.3-Flash-GGUF", "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M"],
		"static entries survive the merge",
	);
	assert.equal(registered.get("unsloth").apiKey, "key");
	assert.equal(registered.get("unsloth").authHeader, true);
	assert.equal(registered.get("unsloth").baseUrl, "http://un:8888/v1");
	assert.equal(registered.get("lmstudio").baseUrl, "http://ls:1234/v1/", "a responding server always becomes the provider base URL");

	await handler({ reason: "resume" }, ctx);
	const savedArgv = process.argv;
	process.argv = ["node", "pi", "--model", "x"];
	await handler({ reason: "startup" }, ctx);
	process.argv = savedArgv;
	assert.equal(setCalls.length, 1, "resume and explicit model never switch");

	ctx.model = registryModels.find((m) => m.id === setCalls[0]);
	await handler({ reason: "startup" }, ctx);
	assert.equal(setCalls.length, 1, "already on the best model: no switch");

	ctx.model = { provider: "dynamic", id: "auto", api: "pi-virtual" };
	await handler({ reason: "startup" }, ctx);
	assert.equal(setCalls.length, 1, "a selected virtual model is never overridden at startup");
} finally {
	globalThis.fetch = originalFetch;
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
	delete process.env.TEST_TOKEN;
}

const cand = (id, provider, contextWindow) => ({ model: { provider, id }, discovered: { id, ...(contextWindow ? { contextWindow } : {}) }, source: { provider }, base: "http://x", order: 0 });
assert.equal(mod.keepCachedModel("user", { provider: "lmstudio", id: "qwen3.8-9b" }, [cand("qwen3.8-9b", "lmstudio")]), true);
assert.equal(mod.keepCachedModel("user", { provider: "lmstudio", id: "qwen3.8-9b" }, [cand("unsloth/27b", "unsloth")]), false);
assert.equal(mod.keepCachedModel("continuation", { provider: "x", id: "y" }, []), false, "an unloaded follow-up is not kept");
assert.equal(mod.keepCachedModel("retry", { provider: "x", id: "y" }, []), false, "an unloaded retry model is not kept");
assert.equal(mod.keepCachedModel("user", undefined, []), false);
assert.equal(mod.isVirtual({ api: "pi-virtual" }), true);
assert.equal(mod.isVirtual({ provider: "dynamic", id: "auto" }), true);
assert.equal(mod.isVirtual({ provider: "unsloth", id: "x" }), false);
assert.equal(mod.messageTokens([{ role: "system", content: "x".repeat(40000) }]), 10008);

const small = cand("lfm3-vl-2b", "lmstudio", 16000);
const big = cand("unsloth/DeepSeek-V4.1-Flash-1017-GGUF", "unsloth", 131072);
assert.equal(mod.chooseForContext([small, big], 20000), big, "a long prompt avoids a small-context model");
assert.equal(mod.chooseForContext([small, big], 5000), small, "a short prompt uses the normal ranking");

const urlStub = stubFetch();
urlStub.routes.set("http://un:8888/api/inference/loaded-models", () =>
	urlStub.ok({ data: [{ id: "unsloth/GLM-5.3-Flash-GGUF", loaded: true, context_length: 1048576 }] }),
);
const alreadyKnown = [{ provider: "unsloth", id: "unsloth/GLM-5.3-Flash-GGUF", name: "GLM", input: ["text"], cost: {}, contextWindow: 1048576, maxTokens: 32000 }];
const providerCalls = [];
await mod.collectCandidates(
	{ registerProvider: (name, config) => providerCalls.push({ name, config }) },
	{ modelRegistry: { find: (p, id) => alreadyKnown.find((m) => m.provider === p && m.id === id), getAll: () => alreadyKnown } },
	[unSource],
	urlStub.fetchImpl,
);
assert.equal(providerCalls.length, 1, "a responding provider is registered even when every model was already known");
assert.equal(providerCalls[0].config.baseUrl, "http://un:8888/v1", "the stale Tailscale URL is replaced");

process.env.DYNAMIC_MODEL_PICKER_CONFIG = integrationConfig;
const routerFetch = stubFetch();
routerFetch.routes.set("http://un:8888/api/inference/loaded-models", () =>
	routerFetch.ok({ data: [{ id: "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M", loaded: true, context_length: 32768 }] }),
);
routerFetch.routes.set("http://ls:1234/api/v1/models", () =>
	routerFetch.ok({ models: [
		{ type: "llm", key: "qwen3.8-9b", loaded_instances: [{ config: { context_length: 32768 } }] },
		{ type: "llm", key: "think-9b", loaded_instances: [{ config: { context_length: 32768 } }] },
	] }),
);
const routerRegistry = [
	{ provider: "unsloth", id: "unsloth/GLM-5.3-Flash-GGUF", name: "GLM", input: ["text"], cost: {}, contextWindow: 128000, maxTokens: 32000 },
	{ provider: "lmstudio", id: "qwen3.8-9b", name: "Qwen 9B", input: ["text"], cost: {}, contextWindow: 32768, maxTokens: 32000 },
];
const routerPi = {
	registerProvider: (name, config) => {
		for (const model of config.models) {
			if (!routerRegistry.some((m) => m.provider === name && m.id === model.id)) routerRegistry.push({ ...model, provider: name });
		}
	},
};
const routerCtx = {
	model: { provider: "dynamic", id: "auto", api: "pi-virtual" },
	modelRegistry: {
		find: (provider, id) => routerRegistry.find((m) => m.provider === provider && m.id === id),
		getAll: () => routerRegistry,
	},
};
const nineB = routerCtx.modelRegistry.find("lmstudio", "qwen3.8-9b");
const fourteenB = { provider: "lmstudio", id: "gone-14b" };
const request = (reason, previous, failed) => ({
	model: routerCtx.model,
	thinkingLevel: "off",
	reason,
	...(previous ? { previous: { model: previous, thinkingLevel: "medium" } } : {}),
	...(failed ? { failed: { model: failed, thinkingLevel: "medium", message: {} } } : {}),
	messages: [],
});
const router = mod.virtualModelDefinition(routerPi, routerFetch.fetchImpl, 0);
try {
	const first = await router.route(request("user"), routerCtx);
	assert.equal(first.model.id, "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M", "a fresh user turn picks the biggest loaded model");
	const cached = await router.route(request("user", nineB), routerCtx);
	assert.equal(cached.model, nineB, "a loaded previous model wins to keep its cache");
	assert.equal(cached.thinkingLevel, "off", "a new user turn takes the thinking level selected now");
	const continued = await router.route(request("continuation", fourteenB), routerCtx);
	assert.equal(continued.thinkingLevel, "off", "a non-reasoning routed model is clamped to off");
	assert.equal(continued.model.id, "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M", "a follow-up re-routes when the previous model is no longer loaded");
	const reasoningModel = { provider: "lmstudio", id: "think-9b", reasoning: true };
	const sameTurn = await router.route({ ...request("continuation", reasoningModel), previous: { model: reasoningModel, thinkingLevel: "medium" } }, routerCtx);
	assert.equal(sameTurn.model.id, "think-9b", "a loaded follow-up model stays on the turn");
	assert.equal(sameTurn.thinkingLevel, "medium", "a follow-up keeps the level its turn started with");
	assert.equal(mod.levelFor({ reasoning: true, thinkingLevelMap: { medium: null, low: "low" } }, "medium"), "low", "unsupported level steps down");
	assert.equal(mod.levelFor({ reasoning: false }, "high"), "off", "non-reasoning model is off");
	assert.equal(mod.levelFor({ reasoning: true }, "xhigh"), "xhigh", "supported level passes through");
	const think9b = routerCtx.modelRegistry.find("lmstudio", "think-9b");
	const retried = await router.route(request("retry", nineB, think9b), routerCtx);
	assert.equal(retried.model.id, "think-9b", "a loaded failed model is retried");
	const retriedUnloaded = await router.route(request("retry", nineB, fourteenB), routerCtx);
	assert.equal(retriedUnloaded.model, nineB, "an unloaded failed model is replaced by the loaded previous model");
	const direct = await router.route(request("direct", nineB), routerCtx);
	assert.equal(direct.model, nineB, "direct requests keep a loaded previous model too");
	const resumed = await router.route(request("user", fourteenB), routerCtx);
	assert.equal(resumed.model.id, "unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M", "a user turn never keeps an unloaded previous model");

	routerFetch.routes.clear();
	await assert.rejects(() => router.route(request("user"), routerCtx), /no loaded model available|unavailable/, "no servers: never falls back to a static catalog model");
	routerFetch.routes.set("http://ls:1234/api/v1/models", () => routerFetch.ok({ models: [
		{ type: "llm", key: "qwen3.8-9b", loaded_instances: [] },
		{ type: "llm", key: "gone-14b", loaded_instances: [] },
	] }));
	await assert.rejects(() => router.route(request("user", fourteenB), routerCtx), /no loaded model available|unavailable/, "a resumed conversation never picks an unloaded LM Studio model");
} finally {
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
}

const counted = stubFetch();
counted.routes.set("http://ls:1234/api/v1/models", () =>
	counted.ok({ models: [{ type: "llm", key: "qwen3.8-9b", loaded_instances: [{ config: {} }] }] }),
);
process.env.DYNAMIC_MODEL_PICKER_CONFIG = path.join(home, "lm-only.json");
fs.writeFileSync(process.env.DYNAMIC_MODEL_PICKER_CONFIG, JSON.stringify({ sources: [
	{ type: "lmstudio", provider: "lmstudio", url: "http://ls:1234" },
] }));
try {
	const cachedRouter = mod.virtualModelDefinition({ registerProvider: () => {} }, counted.fetchImpl, 60_000);
	await cachedRouter.route(request("user"), routerCtx);
	await cachedRouter.route(request("user"), routerCtx);
	const lmCalls = counted.calls.filter((c) => c.url === "http://ls:1234/api/v1/models").length;
	assert.equal(lmCalls, 1, "discovery is cached across requests within the TTL");
} finally {
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
}

// LM Studio auto-load: only an explicitly whitelisted previous model is loaded
{
	let lmLoaded = false;
	const autoFetch = stubFetch();
	autoFetch.routes.set("http://127.0.0.1:1234/api/v1/models", () =>
		autoFetch.ok({ models: [
			{ type: "llm", key: "qwen/qwen3.8-27b", loaded_instances: lmLoaded ? [{ config: { context_length: 65536 } }] : [] },
			{ type: "llm", key: "mistral-large-4-1t-a52b", loaded_instances: [] },
		] }),
	);
	const autoConfig = path.join(home, "autoload.json");
	fs.writeFileSync(autoConfig, JSON.stringify({
		sources: [
			{ type: "unsloth", provider: "unsloth", url: "http://un:8888/v1", token: "key" },
			{ type: "lmstudio", provider: "lmstudio", url: "http://127.0.0.1:1234" },
		],
		autoLoad: ["qwen/qwen3.8-27b"],
	}));
	assert.deepEqual(mod.resolveAutoLoad({ homeDir: home, configPath: autoConfig }), ["qwen/qwen3.8-27b"]);
	process.env.DYNAMIC_MODEL_PICKER_CONFIG = autoConfig;
	const autoRegistry = [];
	const autoPi = {
		registerProvider: (name, config) => {
			for (const model of config.models) {
				if (!autoRegistry.some((m) => m.provider === name && m.id === model.id)) autoRegistry.push({ ...model, provider: name });
			}
		},
	};
	const autoCtx = {
		model: { provider: "dynamic", id: "auto", api: "pi-virtual" },
		modelRegistry: {
			find: (provider, id) => autoRegistry.find((m) => m.provider === provider && m.id === id),
			getAll: () => autoRegistry,
		},
	};
	const loadCalls = [];
	const loadStub = async (source, key) => {
		loadCalls.push({ provider: source.provider, key });
		if (key === "qwen/qwen3.8-27b") {
			lmLoaded = true;
			return { ok: true };
		}
		return { ok: false, detail: "not allowed" };
	};
	const autoRouter = mod.virtualModelDefinition(autoPi, autoFetch.fetchImpl, 0, loadStub);
	const qwen = { provider: "lmstudio", id: "qwen/qwen3.8-27b" };
	const mistral = { provider: "lmstudio", id: "mistral-large-4-1t-a52b" };
	const autoRequest = (previous) => ({
		model: autoCtx.model,
		thinkingLevel: "off",
		reason: "user",
		previous: { model: previous, thinkingLevel: "off" },
		messages: [],
	});
	try {
		const routed = await autoRouter.route(autoRequest(qwen), autoCtx);
		assert.equal(routed.model.id, "qwen/qwen3.8-27b", "whitelisted previous LM Studio model is auto-loaded and routed");
		assert.deepEqual(loadCalls, [{ provider: "lmstudio", key: "qwen/qwen3.8-27b" }], "lms load is called for the whitelisted previous key");
		const again = await autoRouter.route(autoRequest(qwen), autoCtx);
		assert.equal(again.model.id, "qwen/qwen3.8-27b");
		assert.equal(loadCalls.length, 1, "an already loaded model is not loaded again");
		lmLoaded = false;
		await assert.rejects(() => autoRouter.route(autoRequest(mistral), autoCtx), /no loaded model available|unavailable/);
		assert.equal(loadCalls.length, 1, "an unwhitelisted model is never auto-loaded");
	} finally {
		delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
	}
}

process.env.DYNAMIC_MODEL_PICKER_CONFIG = integrationConfig;
const bigStub = stubFetch();
bigStub.routes.set("http://un:8888/api/inference/loaded-models", () =>
	bigStub.ok({ data: [{ id: "unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL", loaded: true, context_length: 131072 }] }),
);
bigStub.routes.set("http://ls:1234/api/v1/models", () =>
	bigStub.ok({ models: [{ type: "llm", key: "lfm3-vl-2b", loaded_instances: [{ config: { context_length: 64000, parallel: 4 } }] }] }),
);
const bigRegistry = [
	{ provider: "unsloth", id: "unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL", name: "DeepSeek", input: ["text"], cost: {}, contextWindow: 131072, maxTokens: 32000 },
	{ provider: "lmstudio", id: "lfm3-vl-2b", name: "LFM2", input: ["text"], cost: {}, contextWindow: 64000, maxTokens: 4000 },
];
const bigCtx = {
	model: { provider: "dynamic", id: "auto", api: "pi-virtual" },
	modelRegistry: {
		find: (p, id) => bigRegistry.find((m) => m.provider === p && m.id === id),
		getAll: () => bigRegistry,
	},
};
const longMessages = [{ role: "system", content: "x".repeat(300000) }, { role: "user", content: "go" }];
const bigRouter = mod.virtualModelDefinition({ registerProvider: () => {} }, bigStub.fetchImpl, 0);
try {
	const routed = await bigRouter.route({ model: bigCtx.model, thinkingLevel: "off", reason: "user", messages: longMessages }, bigCtx);
	assert.equal(routed.model.id, "unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL", "a long prompt routes away from a model whose context cannot fit");
	const retried = await bigRouter.route({
		model: bigCtx.model,
		thinkingLevel: "off",
		reason: "retry",
		messages: longMessages,
		failed: { model: bigRegistry[1], thinkingLevel: "off", message: { errorMessage: '{"message":"Context size has been exceeded."}' } },
	}, bigCtx);
	assert.equal(retried.model.id, "unsloth/DeepSeek-V4.1-Flash-1017-GGUF:UD-Q2_K_XL", "a context-overflow retry switches model");
} finally {
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
}

// Strata discovery: health + /v1/models + metadata passthrough
{
	const strata = stubFetch();
	strata.routes.set("http://127.0.0.1:18092/health", () => strata.ok({ status: "ok", ready: true }));
	strata.routes.set("http://127.0.0.1:18092/v1/models", () => strata.ok({
		data: [
			{ id: "inkling-4b", loaded: true, name: "Inkling 4B", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 2048, compat: { supportsDeveloperRole: true, supportsReasoningEffort: false }, samplingParams: { temperature: 0.2 }, headers: { "x-test": "1" } },
			{ id: "qwen-7b", loaded: false },
		],
	}));
	const source = { type: "strata", provider: "strata", urls: ["http://127.0.0.1:18092/v1"], token: "local", models: [
		{ id: "inkling-4b", alias: "inkling", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 2048, compat: { supportsDeveloperRole: true, supportsReasoningEffort: false } },
		{ id: "qwen-7b", alias: "qwen", reasoning: true, contextWindow: 32768 },
	] };
	const found = await mod.discover(source, strata.fetchImpl);
	assert.equal(found.base, "http://127.0.0.1:18092/v1");
	assert.deepEqual(found.models.filter((m) => m.available !== false).map((m) => m.id), ["inkling-4b"]);
	const inkling = found.models.find((m) => m.id === "inkling-4b");
	assert.equal(inkling.reasoning, false);
	assert.deepEqual(inkling.compat, { supportsDeveloperRole: true, supportsReasoningEffort: false });
	assert.deepEqual(inkling.samplingParams, { temperature: 0.2 });
	assert.deepEqual(inkling.headers, { "x-test": "1" });
}

// Strata fallback: no /v1/models, health ok, configured model not confirmed loaded -> not selectable
{
	const strata = stubFetch();
	strata.routes.set("http://127.0.0.1:18092/health", () => strata.ok({ status: "ok" }));
	strata.routes.set("http://127.0.0.1:18092/v1/models", () => ({ ok: false, status: 404, json: async () => ({}) }));
	const source = { type: "strata", provider: "strata", urls: ["http://127.0.0.1:18092/v1"], models: [{ id: "inkling-4b", contextWindow: 8192 }] };
	const found = await mod.discover(source, strata.fetchImpl);
	assert.equal(found.models.length, 1);
	assert.equal(found.models[0].id, "inkling-4b");
	assert.equal(found.models[0].available, false, "health alone does not confirm loaded model");
}

// Strata single loaded model: only loaded alias selectable
{
	const strata = stubFetch();
	strata.routes.set("http://127.0.0.1:18092/health", () => strata.ok({ status: "ok" }));
	strata.routes.set("http://127.0.0.1:18092/v1/models", () => strata.ok({ data: [{ id: "qwen-7b", loaded: true }] }));
	const source = { type: "strata", provider: "strata", urls: ["http://127.0.0.1:18092/v1"], models: [
		{ id: "inkling-4b", alias: "inkling", contextWindow: 8192 },
		{ id: "qwen-7b", alias: "qwen", contextWindow: 32768 },
	] };
	const found = await mod.discover(source, strata.fetchImpl);
	const selectable = found.models.filter((m) => m.available !== false && m.loaded !== false);
	assert.deepEqual(selectable.map((m) => m.id), ["qwen-7b"]);
	const inkling = found.models.find((m) => m.id === "inkling-4b");
	assert.equal(inkling.available, false, "unloaded configured model is not selectable when another loaded model is known");

	// unavailable models must not be registered as selectable provider models
	const reg = [];
	await mod.collectCandidates({ registerProvider: (n, c) => reg.push({ n, c }) }, { modelRegistry: { find: (p, id) => reg.flatMap((r) => r.c.models.map((m) => ({ ...m, provider: r.n }))).find((m) => m.provider === p && m.id === id), getAll: () => [] } }, [source], strata.fetchImpl);
	assert.deepEqual(reg[0].c.models.map((m) => m.id), ["qwen-7b"], "only loaded strata model registered");
}

// Metadata passthrough during provider registration/merge
{
	process.env.DYNAMIC_MODEL_PICKER_CONFIG = path.join(home, "strata-reg.json");
	fs.writeFileSync(process.env.DYNAMIC_MODEL_PICKER_CONFIG, JSON.stringify({ sources: [
		{ type: "strata", provider: "strata", url: "http://127.0.0.1:18092/v1", token: "local", models: [
			{ id: "inkling-4b", name: "Inkling 4B", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 2048, compat: { supportsDeveloperRole: true }, samplingParams: { top_p: 0.9 } },
		] },
	] }));
	const strata = stubFetch();
	strata.routes.set("http://127.0.0.1:18092/health", () => strata.ok({ status: "ok" }));
	strata.routes.set("http://127.0.0.1:18092/v1/models", () => strata.ok({ data: [{ id: "inkling-4b", loaded: true }] }));
	const registryModels = [{ provider: "strata", id: "inkling-4b", name: "Old", reasoning: true, input: ["text", "image"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 1024, compat: { supportsReasoningEffort: false }, headers: { "x-old": "1" } }];
	const registered = [];
	const candidates = await mod.collectCandidates(
		{ registerProvider: (name, config) => registered.push({ name, config }) },
		{ modelRegistry: { find: (p, id) => registryModels.find((m) => m.provider === p && m.id === id) || registered.flatMap((r) => r.config.models.map((m) => ({ ...m, provider: r.name }))).find((m) => m.provider === p && m.id === id), getAll: () => registryModels } },
		mod.resolveSources({ configPath: process.env.DYNAMIC_MODEL_PICKER_CONFIG }),
		strata.fetchImpl,
	);
	assert.equal(candidates.length, 1);
	const model = registered[0].config.models.find((m) => m.id === "inkling-4b");
	assert.equal(model.reasoning, false, "source metadata overrides stale fields");
	assert.deepEqual(model.cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, "existing rich cost preserved when discovery omits it");
	assert.deepEqual(model.input, ["text"]);
	assert.equal(model.contextWindow, 8192);
	assert.equal(model.maxTokens, 2048);
	assert.equal(model.compat.supportsDeveloperRole, true);
	assert.equal(model.compat.supportsReasoningEffort, false, "existing compat preserved when not overridden");
	assert.deepEqual(model.samplingParams, { top_p: 0.9 });
	assert.deepEqual(model.headers, { "x-old": "1" });
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
}

// Strata OpenAI-compatible SSE chat smoke (contract/probe shape)
{
	const strata = stubFetch();
	strata.routes.set("http://127.0.0.1:18092/v1/chat/completions", () => ({
		ok: true,
		status: 200,
		headers: new Map([["content-type", "text/event-stream"]]),
		body: {
			getReader() {
				const chunks = [
					new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
					new TextEncoder().encode('data: [DONE]\n\n'),
				];
				let i = 0;
				return { async read() { if (i < chunks.length) return { value: chunks[i++], done: false }; return { done: true }; } };
			},
		},
		text: async () => "",
		json: async () => ({}),
	}));
	const res = await strata.fetchImpl("http://127.0.0.1:18092/v1/chat/completions", { method: "POST", headers: { Authorization: "Bearer local" }, body: JSON.stringify({ model: "inkling-4b", stream: true, messages: [{ role: "user", content: "hi" }] }) });
	assert.equal(res.ok, true);
	const reader = res.body.getReader();
	let out = "";
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		out += new TextDecoder().decode(value);
	}
	assert.match(out, /data: \{"choices"/);
	assert.match(out, /data: \[DONE\]/);
}

// Strata down should be actionable when it is the only source
{
	process.env.DYNAMIC_MODEL_PICKER_CONFIG = path.join(home, "strata-only.json");
	fs.writeFileSync(process.env.DYNAMIC_MODEL_PICKER_CONFIG, JSON.stringify({ sources: [
		{ type: "strata", provider: "strata", url: "http://127.0.0.1:18092/v1", models: [{ id: "inkling-4b", contextWindow: 8192 }] },
	] }));
	const strata = stubFetch();
	strata.routes.set("http://127.0.0.1:18092/health", () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "down" }));
	strata.routes.set("http://127.0.0.1:18092/v1/models", () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "down" }));
	const router = mod.virtualModelDefinition({ registerProvider: () => {} }, strata.fetchImpl, 0);
	const ctx = { model: { provider: "dynamic", id: "auto", api: "pi-virtual" }, modelRegistry: { find: () => undefined, getAll: () => [] } };
	await assert.rejects(() => router.route({ model: ctx.model, thinkingLevel: "off", reason: "user", messages: [] }, ctx), /start\/switch model on 18092/);
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
}

// llama.cpp: plain /v1/models with no load signal is treated as loaded when server is up
{
	const llama = stubFetch();
	llama.routes.set("http://127.0.0.1:8080/v1/models", () => llama.ok({ data: [{ id: "local-model", object: "model" }] }));
	llama.routes.set("http://127.0.0.1:8080/health", () => llama.ok({ status: "ok" }));
	const source = { type: "llamacpp", provider: "llamacpp", urls: ["http://127.0.0.1:8080/v1"] };
	const found = await mod.discover(source, llama.fetchImpl);
	assert.equal(found.base, "http://127.0.0.1:8080/v1");
	assert.deepEqual(found.models.map((m) => m.id), ["local-model"]);
}

// llama.cpp: no /v1/models but /health ok and no configured ambiguity => probe fallback model
{
	const llama = stubFetch();
	llama.routes.set("http://127.0.0.1:8080/v1/models", () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "" }));
	llama.routes.set("http://127.0.0.1:8080/health", () => llama.ok({ status: "ok" }));
	const source = { type: "llamacpp", provider: "llamacpp", urls: ["http://127.0.0.1:8080/v1"] };
	const found = await mod.discover(source, llama.fetchImpl);
	assert.equal(found.models[0].id, "llama.cpp");
	assert.equal(found.models[0].loaded, true);
}

