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
assert.equal(defaults.length, 2);
assert.equal(defaults[0].provider, "unsloth");
assert.deepEqual(defaults[0].urls, ["http://unsloth:8888/v1", "http://127.0.0.1:8888/v1"]);
assert.equal(defaults[0].token, "unsloth-key");
assert.equal(defaults[1].provider, "lmstudio/gpu");
assert.equal(defaults[1].token, "lm-key");

const configPath = path.join(home, "sources.json");
fs.writeFileSync(configPath, JSON.stringify({ sources: [
	{ type: "openai", provider: "custom", url: ["http://a:8000/v1", "http://b:8000/v1"], token: "$TEST_TOKEN" },
	{ type: "unknown", provider: "nope", url: "http://c:8000/v1" },
] }));
const configured = mod.resolveSources({ homeDir: home, configPath });
assert.equal(configured.length, 1, "explicit config replaces the defaults");
assert.deepEqual(configured[0].urls, ["http://a:8000/v1", "http://b:8000/v1"]);
assert.equal(configured[0].token, "lm-key");

assert.equal(mod.shouldSwitch("startup", ["node", "pi"]), true);
assert.equal(mod.shouldSwitch("startup", ["node", "pi", "--model", "x"]), false);
assert.equal(mod.shouldSwitch("startup", ["node", "pi", "-m", "x"]), false);
assert.equal(mod.shouldSwitch("startup", ["node", "pi", "--provider=x"]), false);
assert.equal(mod.shouldSwitch("resume", ["node", "pi"]), false);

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
assert.equal(mod.keepCachedModel("continuation", { provider: "x", id: "y" }, []), true);
assert.equal(mod.keepCachedModel("retry", { provider: "x", id: "y" }, []), true);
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
	routerFetch.ok({ models: [{ type: "llm", key: "qwen3.8-9b", loaded_instances: [{ config: { context_length: 32768 } }] }] }),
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
	assert.equal(cached.thinkingLevel, "medium", "the previous thinking level survives the route");
	const continued = await router.route(request("continuation", fourteenB), routerCtx);
	assert.equal(continued.model, fourteenB, "tool follow-ups stay on the model that handled the turn");
	const retried = await router.route(request("retry", nineB, fourteenB), routerCtx);
	assert.equal(retried.model, fourteenB, "retries stay on the failed model");
	const direct = await router.route(request("direct", nineB), routerCtx);
	assert.equal(direct.model, nineB, "direct requests keep a loaded previous model too");

	routerFetch.routes.clear();
	const fallback = await router.route(request("user"), routerCtx);
	assert.equal(fallback.model.id, "unsloth/GLM-5.3-Flash-GGUF", "no servers: fall back to a physical catalog model");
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
	assert.equal(counted.calls.length, 1, "discovery is cached across requests within the TTL");
} finally {
	delete process.env.DYNAMIC_MODEL_PICKER_CONFIG;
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
