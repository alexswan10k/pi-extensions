import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRouteRequest,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

export type SourceType = "lmstudio" | "unsloth" | "openai";

export interface Source {
	type: SourceType;
	provider: string;
	urls: string[];
	token?: string;
}

export interface DiscoveredModel {
	id: string;
	name?: string;
	contextWindow?: number;
	vision?: boolean;
}

export interface Candidate {
	model: any;
	source: Source;
	discovered: DiscoveredModel;
	base: string;
	order: number;
}

export interface ResolveOptions {
	homeDir?: string;
	configPath?: string;
}

type FetchLike = (url: string, init?: any) => Promise<any>;

const DEFAULT_LM_STUDIO_URL = "http://127.0.0.1:1234";
const DEFAULT_UNSLOTH_URL = "http://127.0.0.1:8888/v1";
const FETCH_TIMEOUT_MS = 2500;
const DISCOVERY_CACHE_MS = 5000;
const VIRTUAL_PROVIDER = "dynamic";
const VIRTUAL_ID = "auto";
const VIRTUAL_API = "pi-virtual";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SOURCE_TYPES: SourceType[] = ["lmstudio", "unsloth", "openai"];

function agentDir(homeDir: string): string {
	return path.join(homeDir, ".pi", "agent");
}

function readJson(file: string): any {
	try {
		if (!fs.existsSync(file)) return null;
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function resolveValue(value: unknown): string | undefined {
	if (typeof value !== "string" || !value) return undefined;
	const match = value.match(/^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/);
	if (!match) return value;
	return process.env[match[1] || match[2]] || value;
}

function trimUrl(value: string): string {
	return value.replace(/\/+$/, "");
}

function hostRoot(base: string): string {
	return trimUrl(base.replace(/\/v1\/?$/, ""));
}

function normalizeSource(raw: any): Source | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const type = String(raw.type || "openai").toLowerCase() as SourceType;
	if (!SOURCE_TYPES.includes(type)) return undefined;
	const provider = String(raw.provider || (type === "lmstudio" ? "lmstudio" : type));
	const rawUrls = Array.isArray(raw.url) ? raw.url : Array.isArray(raw.urls) ? raw.urls : [raw.url];
	const urls = rawUrls
		.map(resolveValue)
		.filter((value): value is string => Boolean(value))
		.map(trimUrl);
	if (!urls.length) return undefined;
	const token = resolveValue(raw.token) || resolveValue(raw.apiKey);
	return { type, provider, urls, ...(token ? { token } : {}) };
}

function lmStudioSources(dir: string): Source[] {
	const config = readJson(path.join(dir, "lmstudio.json"));
	if (Array.isArray(config?.urls) && config.urls.length) {
		return config.urls
			.map((entry: any) =>
				normalizeSource({
					type: "lmstudio",
					provider: `lmstudio/${entry?.name}`,
					url: entry?.url,
					token: entry?.token,
				}),
			)
			.filter((source): source is Source => Boolean(source));
	}
	const source = normalizeSource({ type: "lmstudio", url: config?.url || DEFAULT_LM_STUDIO_URL });
	return source ? [source] : [];
}

function unslothSources(dir: string): Source[] {
	const config = readJson(path.join(dir, "models.json"));
	const provider = config?.providers?.unsloth;
	const urls: string[] = [];
	if (provider?.baseUrl) urls.push(provider.baseUrl);
	urls.push(DEFAULT_UNSLOTH_URL);
	const source = normalizeSource({
		type: "unsloth",
		provider: "unsloth",
		url: [...new Set(urls)],
		token: provider?.apiKey,
	});
	return source ? [source] : [];
}

export function resolveSources(options: ResolveOptions = {}): Source[] {
	const home = options.homeDir || os.homedir();
	const dir = agentDir(home);
	const configPath = options.configPath || process.env.DYNAMIC_MODEL_PICKER_CONFIG || path.join(dir, "dynamic-model-picker.json");
	const config = readJson(configPath);
	if (Array.isArray(config?.sources) && config.sources.length) {
		return config.sources.map(normalizeSource).filter((source): source is Source => Boolean(source));
	}
	return [...unslothSources(dir), ...lmStudioSources(dir)];
}

interface Endpoint {
	base: string;
	url: string;
}

function endpointsFor(source: Source): Endpoint[] {
	if (source.type === "lmstudio") {
		return source.urls.map((base) => ({ base, url: `${base}/api/v1/models` }));
	}
	if (source.type === "unsloth") {
		return source.urls.flatMap((base) => [
			{ base, url: `${hostRoot(base)}/api/inference/loaded-models` },
			{ base, url: `${base}/models` },
		]);
	}
	return source.urls.map((base) => ({ base, url: `${base}/models` }));
}

export function parseModels(source: Source, data: any): DiscoveredModel[] {
	const rows: any[] = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
	const models: DiscoveredModel[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		if (row.task || row.audio_type || row.is_diffusion || row.type === "audio") continue;
		let id: string | undefined;
		let loaded = false;
		let contextWindow: number | undefined;
		if (source.type === "lmstudio") {
			if (row.type && row.type !== "llm") continue;
			if (!Array.isArray(row.loaded_instances) || !row.loaded_instances.length) continue;
			id = row.key;
			loaded = true;
			const config = row.loaded_instances[0]?.config;
			const context = Number(config?.context_length || row.max_context_length);
			const parallel = Math.max(1, Number(config?.parallel) || 1);
			contextWindow = context ? Math.floor(context / parallel) : undefined;
		} else {
			id = row.id || row.key;
			loaded =
				row.loaded === true ||
				row.status?.value === "loaded" ||
				(Array.isArray(row.loaded_instances) && row.loaded_instances.length > 0);
			contextWindow = row.context_length || row.max_context_length || row.loaded_instances?.[0]?.config?.context_length;
		}
		if (!loaded || typeof id !== "string" || !id) continue;
		models.push({
			id,
			...(row.display_name ? { name: row.display_name } : {}),
			...(contextWindow ? { contextWindow: Number(contextWindow) } : {}),
			...(row.capabilities?.vision ? { vision: true } : {}),
		});
	}
	return models;
}

export async function discover(
	source: Source,
	fetchImpl: FetchLike = fetch,
	signal?: AbortSignal,
): Promise<{ models: DiscoveredModel[]; base?: string }> {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
	for (const endpoint of endpointsFor(source)) {
		try {
			const headers: Record<string, string> = source.token ? { Authorization: `Bearer ${source.token}` } : {};
			const response = await fetchImpl(endpoint.url, { headers, signal: abort });
			if (!response.ok) continue;
			const data = await response.json();
			const models = parseModels(source, data);
			if (models.length) return { models, base: endpoint.base };
		} catch {
			continue;
		}
	}
	return { models: [] };
}

export function paramScore(id: string): number {
	const numbers = [...String(id).matchAll(/(\d+(?:\.\d+)?)\s*b\b/gi)].map((match) => Number(match[1]));
	return numbers.length ? Math.max(...numbers) : -1;
}

export function pickBest(candidates: Candidate[]): Candidate | undefined {
	if (!candidates.length) return undefined;
	return [...candidates].sort(
		(a, b) => paramScore(b.discovered.id) - paramScore(a.discovered.id) || a.order - b.order,
	)[0];
}

export function messageTokens(messages: readonly any[]): number {
	let chars = 0;
	for (const message of messages || []) chars += JSON.stringify(message).length;
	return Math.ceil(chars / 4);
}

export function chooseForContext(candidates: Candidate[], neededTokens: number): Candidate | undefined {
	if (!candidates.length) return undefined;
	const fitting = candidates.filter((candidate) => (candidate.discovered.contextWindow || 0) >= neededTokens);
	if (fitting.length) return pickBest(fitting);
	return [...candidates].sort(
		(a, b) => (b.discovered.contextWindow || 0) - (a.discovered.contextWindow || 0),
	)[0];
}

export function keepCachedModel(
	reason: string,
	previous: { provider: string; id: string } | undefined,
	candidates: Candidate[],
): boolean {
	if (!previous) return false;
	if (reason === "continuation" || reason === "retry") return true;
	return candidates.some((candidate) => candidate.model.provider === previous.provider && candidate.model.id === previous.id);
}

export function isVirtual(model: any): boolean {
	return Boolean(model && (model.api === VIRTUAL_API || (model.provider === VIRTUAL_PROVIDER && model.id === VIRTUAL_ID)));
}

export function shouldSwitch(reason: string | undefined, argv: string[] = process.argv): boolean {
	if (reason !== "startup") return false;
	return !argv.some(
		(arg) =>
			arg === "--model" ||
			arg === "-m" ||
			arg === "--provider" ||
			arg.startsWith("--model=") ||
			arg.startsWith("--provider="),
	);
}

function providerBaseUrl(source: Source, base: string): string {
	return source.type === "lmstudio" ? `${base}/v1/` : base;
}

function toProviderModel(model: DiscoveredModel): ProviderModelConfig {
	const contextWindow = Math.max(1, Number(model.contextWindow) || 128_000);
	return {
		id: model.id,
		name: model.name || model.id,
		reasoning: false,
		input: model.vision ? ["text", "image"] : ["text"],
		cost: ZERO_COST,
		contextWindow,
		maxTokens: Math.min(32_000, contextWindow),
	};
}

function existingModels(registry: any, provider: string): ProviderModelConfig[] {
	return (registry?.getAll?.() || [])
		.filter((model: any) => model.provider === provider && (!model.type || model.type === "chat"))
		.map((model: any) => ({
			id: model.id,
			name: model.name || model.id,
			reasoning: Boolean(model.reasoning),
			input: model.input || ["text"],
			cost: model.cost || ZERO_COST,
			contextWindow: model.contextWindow || 128_000,
			maxTokens: model.maxTokens || 32_000,
		}));
}

function ensureRegistered(pi: any, ctx: any, source: Source, base: string, models: DiscoveredModel[]): void {
	const byId = new Map(existingModels(ctx?.modelRegistry, source.provider).map((model) => [model.id, model]));
	for (const model of models) byId.set(model.id, toProviderModel(model));
	pi.registerProvider(source.provider, {
		name: source.provider,
		baseUrl: providerBaseUrl(source, base),
		api: "openai-completions",
		apiKey: source.token || (source.type === "lmstudio" ? "lmstudio" : "local"),
		...(source.token ? { authHeader: true } : {}),
		models: [...byId.values()],
	});
}

export async function collectCandidates(
	pi: any,
	ctx: any,
	sources: Source[],
	fetchImpl: FetchLike = fetch,
	signal?: AbortSignal,
): Promise<Candidate[]> {
	const candidates: Candidate[] = [];
	let order = 0;
	for (const source of sources) {
		const { models, base } = await discover(source, fetchImpl, signal);
		if (!base) continue;
		ensureRegistered(pi, ctx, source, base, models);
		for (const discovered of models) {
			const model = ctx?.modelRegistry?.find?.(source.provider, discovered.id);
			if (model) candidates.push({ model, source, discovered, base, order: order++ });
		}
	}
	return candidates;
}

export function virtualModelDefinition(
	pi: any,
	fetchImpl: FetchLike = fetch,
	cacheMs = DISCOVERY_CACHE_MS,
): {
	provider: string;
	id: string;
	name: string;
	thinkingLevels: any;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	route(request: ModelRouteRequest<any>, ctx: ExtensionContext): Promise<any>;
} {
	let cachedAt = 0;
	let cached: Candidate[] = [];

	async function candidatesFor(ctx: ExtensionContext, signal?: AbortSignal): Promise<Candidate[]> {
		if (cached.length && Date.now() - cachedAt < cacheMs) return cached;
		try {
			cached = await collectCandidates(pi, ctx, resolveSources(), fetchImpl, signal);
			cachedAt = Date.now();
		} catch {
			cached = [];
		}
		return cached;
	}

	function physicalFallback(ctx: ExtensionContext): any {
		return (ctx?.modelRegistry?.getAll?.() || []).find((model: any) => !isVirtual(model) && model.api !== VIRTUAL_API);
	}

	return {
		provider: VIRTUAL_PROVIDER,
		id: VIRTUAL_ID,
		name: "Dynamic (auto)",
		thinkingLevels: ["off"],
		input: ["text"],
		contextWindow: 16_000,
		maxTokens: 4_000,
		async route(request, ctx) {
			const level = request.failed?.thinkingLevel ?? request.previous?.thinkingLevel ?? request.thinkingLevel ?? "off";
			const previous = request.previous?.model;
			const overflow = /context size|context length|overflow/i.test(String(request.failed?.message?.errorMessage || ""));
			if (request.reason === "retry" && request.failed?.model && !overflow) {
				return { model: request.failed.model, thinkingLevel: level };
			}
			if (request.reason === "continuation" && previous && !overflow) {
				return { model: previous, thinkingLevel: level };
			}
			const candidates = await candidatesFor(ctx, request.signal);
			const needed = messageTokens(request.messages) + 4000;
			const fitting = candidates.filter((candidate) => (candidate.discovered.contextWindow || 0) >= needed);
			if (!overflow && previous && fitting.some((candidate) => candidate.model.provider === previous.provider && candidate.model.id === previous.id)) {
				return { model: previous, thinkingLevel: level };
			}
			const best = chooseForContext(candidates, needed);
			const model = best?.model || previous || physicalFallback(ctx);
			if (!model) throw new Error("dynamic-model-picker: no physical model available");
			return { model, thinkingLevel: level };
		},
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerVirtualModel(virtualModelDefinition(pi));
	pi.on("session_start", async (event: any, ctx: any) => {
		if (!shouldSwitch(event?.reason)) return;
		if (isVirtual(ctx?.model)) return;
		const candidates = await collectCandidates(pi, ctx, resolveSources());
		const best = pickBest(candidates);
		if (!best) return;
		const current = ctx?.model;
		if (current && current.provider === best.model.provider && current.id === best.model.id) return;
		await pi.setModel(best.model);
	});
}
