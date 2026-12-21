import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRouteRequest,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

export type SourceType = "lmstudio" | "unsloth" | "openai" | "strata" | "llamacpp";

export interface ModelCompat {
	supportsDeveloperRole?: boolean;
	supportsReasoningEffort?: boolean;
	[key: string]: unknown;
}

export interface ModelMetadata {
	name?: string;
	reasoning?: boolean;
	input?: ("text" | "image")[];
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow?: number;
	maxTokens?: number;
	compat?: ModelCompat;
	samplingParams?: Record<string, unknown>;
	headers?: Record<string, string>;
	[key: string]: unknown;
}

export interface SourceModelConfig extends ModelMetadata {
	id: string;
	alias?: string;
	aliases?: string[];
}

export interface Source {
	type: SourceType;
	provider: string;
	urls: string[];
	token?: string;
	healthPath?: string;
	modelsPath?: string;
	chatPath?: string;
	aliases?: Record<string, string>;
	models?: SourceModelConfig[];
	priority?: number;
	enabled?: boolean;
	health?: { ok: boolean; detail?: string };
}

export interface DiscoveredModel extends ModelMetadata {
	id: string;
	loaded?: boolean;
	available?: boolean;
	alias?: string;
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
const DEFAULT_STRATA_URL = "http://127.0.0.1:18092/v1";
const DEFAULT_LLAMACPP_URL = "http://127.0.0.1:8080/v1";
const FETCH_TIMEOUT_MS = 2500;
const STRATA_HEALTH_TIMEOUT_MS = 1500;
const LLAMACPP_PROBE_TIMEOUT_MS = 2000;
const DISCOVERY_CACHE_MS = 5000;
const VIRTUAL_PROVIDER = "dynamic";
const VIRTUAL_ID = "auto";
const VIRTUAL_API = "pi-virtual";
const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The thinking level a routed physical model can actually run: `off` for a non-reasoning model,
 * otherwise the wanted level or the nearest lower one the model's thinkingLevelMap allows.
 */
export function levelFor(model: any, wanted: string): any {
	if (!model?.reasoning) return "off";
	const map = model.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? model.thinkingLevelMap : null;
	const start = THINKING_ORDER.indexOf(wanted as (typeof THINKING_ORDER)[number]);
	if (start <= 0) return "off";
	if (!map) return wanted;
	for (let i = start; i > 0; i--) {
		const level = THINKING_ORDER[i];
		if (map[level] !== null) return level;
	}
	return "off";
}
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SOURCE_TYPES: SourceType[] = ["lmstudio", "unsloth", "openai", "strata", "llamacpp"];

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

function normalizePath(value: unknown): string | undefined {
	const resolved = resolveValue(value);
	if (typeof resolved !== "string" || !resolved) return undefined;
	return resolved.startsWith("/") ? resolved : `/${resolved}`;
}

function normalizeModelConfig(raw: any): SourceModelConfig | undefined {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) return undefined;
	const aliases = Array.isArray(raw.aliases) ? raw.aliases.filter((a: any): a is string => typeof a === "string" && Boolean(a)) : undefined;
	const alias = typeof raw.alias === "string" && raw.alias ? raw.alias : aliases?.[0];
	return {
		...raw,
		id: raw.id,
		...(alias ? { alias } : {}),
		...(aliases?.length ? { aliases } : {}),
		...(raw.name ? { name: String(raw.name) } : {}),
		...(typeof raw.reasoning === "boolean" ? { reasoning: raw.reasoning } : {}),
		...(Array.isArray(raw.input) ? { input: raw.input.filter((i: any) => i === "text" || i === "image") } : {}),
		...(raw.cost && typeof raw.cost === "object" ? { cost: raw.cost } : {}),
		...(raw.contextWindow ? { contextWindow: Number(raw.contextWindow) } : {}),
		...(raw.maxTokens ? { maxTokens: Number(raw.maxTokens) } : {}),
		...(raw.compat && typeof raw.compat === "object" ? { compat: raw.compat } : {}),
		...(raw.samplingParams && typeof raw.samplingParams === "object" ? { samplingParams: raw.samplingParams } : {}),
		...(raw.headers && typeof raw.headers === "object" ? { headers: raw.headers } : {}),
	};
}

function normalizeSource(raw: any): Source | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rawType = String(raw.type || "openai").toLowerCase();
	const type = (rawType === "unbiasedstrata" ? "strata" : rawType === "llama.cpp" || rawType === "llama-cpp" || rawType === "llama_cpp" ? "llamacpp" : rawType) as SourceType;
	if (!SOURCE_TYPES.includes(type)) return undefined;
	const provider = String(raw.provider || (type === "lmstudio" ? "lmstudio" : type === "strata" ? "strata" : type === "llamacpp" ? "llamacpp" : type));
	const defaultUrl = type === "strata" ? DEFAULT_STRATA_URL : type === "llamacpp" ? DEFAULT_LLAMACPP_URL : undefined;
	const baseRaw = raw.baseUrl ?? raw.baseURL ?? raw.url ?? raw.urls ?? defaultUrl;
	const rawUrls = Array.isArray(baseRaw) ? baseRaw : [baseRaw];
	const urls = rawUrls
		.map(resolveValue)
		.filter((value): value is string => Boolean(value))
		.map(trimUrl);
	if (!urls.length) return undefined;
	const token = resolveValue(raw.token) || resolveValue(raw.apiKey);
	const models = Array.isArray(raw.models) ? raw.models.map(normalizeModelConfig).filter((m): m is SourceModelConfig => Boolean(m)) : undefined;
	const aliases = raw.aliases && typeof raw.aliases === "object" && !Array.isArray(raw.aliases)
		? Object.fromEntries(Object.entries(raw.aliases).filter(([, v]) => typeof v === "string" && v).map(([k, v]) => [k, String(v)]))
		: undefined;
	const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : undefined;
	return {
		type,
		provider,
		urls,
		...(token ? { token } : {}),
		...(normalizePath(raw.healthPath) ? { healthPath: normalizePath(raw.healthPath) } : {}),
		...(normalizePath(raw.modelsPath) ? { modelsPath: normalizePath(raw.modelsPath) } : {}),
		...(normalizePath(raw.chatPath) ? { chatPath: normalizePath(raw.chatPath) } : {}),
		...(aliases && Object.keys(aliases).length ? { aliases } : {}),
		...(models?.length ? { models } : {}),
		...(priority !== undefined ? { priority } : {}),
		...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
	};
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

function strataSources(dir: string): Source[] {
	const config = readJson(path.join(dir, "models.json"));
	const provider = config?.providers?.strata || config?.providers?.unbiasedstrata;
	if (provider && typeof provider === "object") {
		const models = Array.isArray(provider.models) ? provider.models.map(normalizeModelConfig).filter((m): m is SourceModelConfig => Boolean(m)) : undefined;
		const source = normalizeSource({
			type: "strata",
			provider: "strata",
			url: provider.baseUrl || DEFAULT_STRATA_URL,
			token: provider.apiKey,
			models,
		});
		return source ? [source] : [];
	}
	const source = normalizeSource({ type: "strata", provider: "strata", url: DEFAULT_STRATA_URL, apiKey: "local" });
	return source ? [source] : [];
}

export function resolveSources(options: ResolveOptions = {}): Source[] {
	const home = options.homeDir || os.homedir();
	const dir = agentDir(home);
	const configPath = options.configPath || process.env.DYNAMIC_MODEL_PICKER_CONFIG || path.join(dir, "dynamic-model-picker.json");
	const config = readJson(configPath);
	const defaults = [...unslothSources(dir), ...lmStudioSources(dir), ...strataSources(dir)];
	if (Array.isArray(config?.sources) && config.sources.length) {
		const explicit = config.sources
			.map(normalizeSource)
			.filter((source): source is Source => Boolean(source && source.enabled !== false));
		const seen = new Set(explicit.map((s) => `${s.type}|${s.provider}|${s.urls.join(",")}`));
		for (const source of defaults) {
			const key = `${source.type}|${source.provider}|${source.urls.join(",")}`;
			if (!seen.has(key)) explicit.push(source);
		}
		return explicit;
	}
	return defaults;
}

export function resolveAutoLoad(options: ResolveOptions = {}): string[] {
	const home = options.homeDir || os.homedir();
	const dir = agentDir(home);
	const configPath = options.configPath || process.env.DYNAMIC_MODEL_PICKER_CONFIG || path.join(dir, "dynamic-model-picker.json");
	const config = readJson(configPath);
	const raw = config?.autoLoad;
	const entries = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
	return [...new Set(entries.filter((entry: unknown): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean))];
}

// Auto-routing allow/deny filter (substring, case-insensitive; deny wins). Without an explicit
// `deny` in the config, mistral-large is denied by default: strata /v1/models listings carry no
// load signal, so every listed model looks "loaded" and the biggest-param rule would otherwise
// auto-pick Mistral-Large 52B over Qwen4/Glimmer. Explicit --model selection is unaffected.
export function resolveModelFilter(options: ResolveOptions = {}): { allow: string[]; deny: string[] } {
	const home = options.homeDir || os.homedir();
	const dir = agentDir(home);
	const configPath = options.configPath || process.env.DYNAMIC_MODEL_PICKER_CONFIG || path.join(dir, "dynamic-model-picker.json");
	const config = readJson(configPath);
	const parseList = (raw: unknown): string[] =>
		Array.isArray(raw) ? [...new Set(raw.filter((entry: unknown): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean))] : [];
	return {
		allow: parseList(config?.allow),
		deny: Array.isArray(config?.deny) ? parseList(config.deny) : ["mistral-large"],
	};
}

export function modelAllowed(id: string, filter: { allow: string[]; deny: string[] }): boolean {
	const lower = String(id || "").toLowerCase();
	if (filter.deny.some((pattern) => lower.includes(pattern.toLowerCase()))) return false;
	if (filter.allow.length && !filter.allow.some((pattern) => lower.includes(pattern.toLowerCase()))) return false;
	return true;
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
	if (source.type === "strata") {
		const modelsPath = source.modelsPath || "/v1/models";
		return source.urls.map((base) => ({ base, url: `${base}${modelsPath.startsWith("/v1/") ? modelsPath.slice(3) : modelsPath}` }));
	}
	return source.urls.map((base) => ({ base, url: `${base}${source.modelsPath || "/models"}` }));
}

function sourceHeaders(source: Source): Record<string, string> {
	const headers: Record<string, string> = {};
	if (source.token) headers.Authorization = `Bearer ${source.token}`;
	return headers;
}

function isStrataLike(source: Source): boolean {
	return source.type === "strata";
}

function isLlamaCppLike(source: Source): boolean {
	return source.type === "llamacpp";
}

async function probeStrataHealth(
	source: Source,
	base: string,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<{ ok: boolean; detail?: string }> {
	const healthPath = source.healthPath || "/health";
	const url = `${hostRoot(base)}${healthPath}`;
	let last: { ok: boolean; detail?: string } = { ok: false, detail: "unreachable" };
	for (let attempt = 0; attempt < 2; attempt++) {
		const timeout = AbortSignal.timeout(STRATA_HEALTH_TIMEOUT_MS);
		const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
		try {
			const response = await fetchImpl(url, { headers: sourceHeaders(source), signal: abort });
			if (!response.ok) {
				last = { ok: false, detail: `health ${response.status}` };
			} else {
				const text = typeof response.text === "function" ? await response.text().catch(() => "") : "";
				let detail = text.slice(0, 200);
				try {
					const data = JSON.parse(text);
					detail = typeof data?.status === "string" ? data.status : detail;
					if (data?.ready === false || data?.healthy === false || data?.ok === false) last = { ok: false, detail: detail || "not ready" };
					else last = { ok: true, detail: detail || "ok" };
				} catch {
					last = { ok: true, detail: detail || "ok" };
				}
			}
		} catch (error: any) {
			last = { ok: false, detail: error?.name === "TimeoutError" ? "health timeout" : String(error?.message || error) };
		}
		if (last.ok) return last;
		if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
	}
	return last;
}

function modelMetaFromRow(row: any): Partial<DiscoveredModel> {
	const contextWindow = row.context_length || row.max_context_length || row.contextWindow || row.meta?.n_ctx || row.loaded_instances?.[0]?.config?.context_length;
	const input = Array.isArray(row.input) ? row.input.filter((i: any) => i === "text" || i === "image") : row.capabilities?.vision ? ["text", "image"] : undefined;
	const cost = row.cost && typeof row.cost === "object" ? row.cost : undefined;
	const compat = row.compat && typeof row.compat === "object" ? row.compat : undefined;
	const samplingParams = row.samplingParams && typeof row.samplingParams === "object" ? row.samplingParams : row.sampling_params && typeof row.sampling_params === "object" ? row.sampling_params : undefined;
	const headers = row.headers && typeof row.headers === "object" ? row.headers : undefined;
	return {
		...(row.display_name || row.name ? { name: String(row.display_name || row.name) } : {}),
		...(typeof row.reasoning === "boolean" ? { reasoning: row.reasoning } : {}),
		...(input?.length ? { input } : {}),
		...(cost ? { cost } : {}),
		...(contextWindow ? { contextWindow: Number(contextWindow) } : {}),
		...(row.maxTokens || row.max_tokens ? { maxTokens: Number(row.maxTokens || row.max_tokens) } : {}),
		...(compat ? { compat } : {}),
		...(samplingParams ? { samplingParams } : {}),
		...(headers ? { headers } : {}),
	};
}

function hasExplicitLoadSignal(row: any): boolean {
	return row?.loaded === true || row?.status?.value === "loaded" || (Array.isArray(row?.loaded_instances) && row.loaded_instances.length > 0) || row?.active === true || row?.ready === true;
}

export function parseModels(source: Source, data: any): DiscoveredModel[] {
	const rows: any[] = source.type === "strata" && Array.isArray(data?.data) && data.data.length ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
	const models: DiscoveredModel[] = [];
	const hasAnyLoadSignal = rows.some((row) => hasExplicitLoadSignal(row));
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		if (row.task || row.audio_type || row.is_diffusion || row.type === "audio") continue;
		let id: string | undefined;
		let loaded = false;
		if (source.type === "lmstudio") {
			if (row.type && row.type !== "llm") continue;
			if (!Array.isArray(row.loaded_instances) || !row.loaded_instances.length) continue;
			id = row.key;
			loaded = true;
		} else {
			id = row.id || row.key;
			const explicit = hasExplicitLoadSignal(row);
			loaded = explicit || ((source.type === "openai" || isStrataLike(source) || isLlamaCppLike(source)) && !hasAnyLoadSignal);
		}
		if (!loaded || typeof id !== "string" || !id) continue;
		models.push({ id, loaded: true, available: true, ...modelMetaFromRow(row) });
	}
	return models;
}

function mergeModelMeta(base: ModelMetadata | undefined, override: ModelMetadata | undefined): ModelMetadata {
	const merged: ModelMetadata = { ...(base || {}), ...(override || {}) };
	if (base?.cost || override?.cost) merged.cost = { ...(base?.cost || {}), ...(override?.cost || {}) } as any;
	if (base?.compat || override?.compat) merged.compat = { ...(base?.compat || {}), ...(override?.compat || {}) };
	if (base?.samplingParams || override?.samplingParams) merged.samplingParams = { ...(base?.samplingParams || {}), ...(override?.samplingParams || {}) };
	if (base?.headers || override?.headers) merged.headers = { ...(base?.headers || {}), ...(override?.headers || {}) };
	if (override?.input?.length) merged.input = override.input;
	else if (base?.input?.length) merged.input = base.input;
	return merged;
}

function configuredStaticModels(source: Source, loadedIds: Set<string>, _healthOk: boolean): DiscoveredModel[] {
	const configured = source.models || [];
	if (!configured.length) return [];
	const hasLoadedSignal = loadedIds.size > 0;
	return configured.map((model) => {
		const ids = [model.id, model.alias, ...(model.aliases || [])].filter((v): v is string => Boolean(v));
		const loaded = ids.some((id) => loadedIds.has(id));
		// For single-instance/single-model servers, only confirmed-loaded models are routable.
		// Presence/health alone does not prove which configured model is loaded.
		const available = hasLoadedSignal ? loaded : false;
		return {
			...mergeModelMeta(undefined, model),
			id: model.id,
			alias: model.alias,
			loaded,
			available,
		};
	});
}

async function probeLlamaCpp(
	source: Source,
	base: string,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<boolean> {
	const healthPath = source.healthPath || "/health";
	const url = `${hostRoot(base)}${healthPath}`;
	const timeout = AbortSignal.timeout(LLAMACPP_PROBE_TIMEOUT_MS);
	const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
	try {
		const response = await fetchImpl(url, { headers: sourceHeaders(source), signal: abort });
		return response.ok;
	} catch {
		return false;
	}
}

async function discoverLlamaCpp(
	source: Source,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<{ models: DiscoveredModel[]; base?: string; health?: { ok: boolean; detail?: string } }> {
	for (const base of source.urls) {
		let discovered: DiscoveredModel[] = [];
		const modelsPath = source.modelsPath || "/v1/models";
		const url = `${base}${modelsPath.startsWith("/v1/") ? modelsPath.slice(3) : modelsPath}`;
		const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
		try {
			const response = await fetchImpl(url, { headers: sourceHeaders(source), signal: abort });
			if (response.ok) discovered = parseModels(source, await response.json());
		} catch {
			// fall through to health/probe
		}
		const healthOk = discovered.length > 0 ? true : await probeLlamaCpp(source, base, fetchImpl, signal);
		const loadedIds = new Set(discovered.map((m) => m.id));
		const configured = configuredStaticModels(source, loadedIds, healthOk);
		const byId = new Map<string, DiscoveredModel>();
		for (const model of configured) byId.set(model.id, model);
		for (const model of discovered) {
			const existing = byId.get(model.id);
			byId.set(model.id, existing ? { ...mergeModelMeta(existing, model), id: model.id, loaded: true, available: true, alias: existing.alias } : model);
		}
		const models = [...byId.values()].filter((m) => m.loaded !== false);
		if (models.length) return { models, base, health: { ok: true, detail: discovered.length ? "models" : "health" } };
		// llama.cpp often serves one model with no load metadata; if API is up and no
		// configured ambiguity exists, treat presence as a usable single loaded model.
		if (healthOk && !source.models?.length) {
			const fallbackId = source.aliases?.default || "llama.cpp";
			return { models: [{ id: fallbackId, name: fallbackId, loaded: true, available: true }], base, health: { ok: true, detail: "probe" } };
		}
		if (healthOk) return { models: [], base, health: { ok: true, detail: "no confirmed model" } };
	}
	return { models: [], health: { ok: false, detail: "unreachable" } };
}

export async function discover(
	source: Source,
	fetchImpl: FetchLike = fetch,
	signal?: AbortSignal,
): Promise<{ models: DiscoveredModel[]; base?: string; health?: { ok: boolean; detail?: string } }> {
	if (isStrataLike(source)) return discoverStrata(source, fetchImpl, signal);
	if (isLlamaCppLike(source)) return discoverLlamaCpp(source, fetchImpl, signal);
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
	for (const endpoint of endpointsFor(source)) {
		try {
			const response = await fetchImpl(endpoint.url, { headers: sourceHeaders(source), signal: abort });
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

async function discoverStrata(
	source: Source,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<{ models: DiscoveredModel[]; base?: string; health?: { ok: boolean; detail?: string } }> {
	for (const base of source.urls) {
		const health = await probeStrataHealth(source, base, fetchImpl, signal);
		let discovered: DiscoveredModel[] = [];
		const modelsPath = source.modelsPath || "/v1/models";
		const url = `${base}${modelsPath.startsWith("/v1/") ? modelsPath.slice(3) : modelsPath}`;
		const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
		try {
			const response = await fetchImpl(url, { headers: sourceHeaders(source), signal: abort });
			if (response.ok) discovered = parseModels(source, await response.json());
		} catch {
			// /v1/models may be absent; fall back to configured models below
		}
		const loadedIds = new Set(discovered.map((m) => m.id));
		const configured = configuredStaticModels(source, loadedIds, health.ok);
		const byId = new Map<string, DiscoveredModel>();
		for (const model of configured) byId.set(model.id, model);
		for (const model of discovered) {
			const existing = byId.get(model.id);
			byId.set(model.id, existing ? { ...mergeModelMeta(existing, model), id: model.id, loaded: true, available: true, alias: existing.alias } : model);
		}
		const models = [...byId.values()].filter((m) => (isStrataLike(source) ? true : m.loaded));
		if (models.length || health.ok) return { models, base, health };
	}
	return { models: [], health: { ok: false, detail: "unreachable" } };
}

export function paramScore(id: string): number {
	const numbers = [...String(id).matchAll(/(\d+(?:\.\d+)?)\s*b\b/gi)].map((match) => Number(match[1]));
	return numbers.length ? Math.max(...numbers) : -1;
}

function candidateLoaded(candidate: Candidate): boolean {
	if (candidate.discovered.loaded === true) return true;
	if (candidate.discovered.available === false) return false;
	return !(isStrataLike(candidate.source) || isLlamaCppLike(candidate.source));
}

function candidatePriority(candidate: Candidate): number {
	return candidate.source.priority ?? 0;
}

export function pickBest(candidates: Candidate[]): Candidate | undefined {
	if (!candidates.length) return undefined;
	const loaded = candidates.filter(candidateLoaded);
	const pool = loaded.length ? loaded : candidates;
	return [...pool].sort(
		(a, b) =>
			Number(candidateLoaded(b)) - Number(candidateLoaded(a)) ||
			candidatePriority(b) - candidatePriority(a) ||
			paramScore(b.discovered.id) - paramScore(a.discovered.id) ||
			a.order - b.order,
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
	const loaded = candidates.filter(candidateLoaded);
	const pool = loaded.length ? loaded : candidates;
	return [...pool].sort(
		(a, b) =>
			Number(candidateLoaded(b)) - Number(candidateLoaded(a)) ||
			candidatePriority(b) - candidatePriority(a) ||
			(b.discovered.contextWindow || 0) - (a.discovered.contextWindow || 0) ||
			a.order - b.order,
	)[0];
}

export function keepCachedModel(
	_reason: string,
	previous: { provider: string; id: string } | undefined,
	candidates: Candidate[],
): boolean {
	if (!previous) return false;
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
	if (source.type === "lmstudio") return `${base}/v1/`;
	if (source.type === "strata" || source.type === "llamacpp") return base.endsWith("/v1") ? base : `${base}/v1`;
	return base;
}

function definedModelMeta(model: ModelMetadata | undefined): ModelMetadata {
	const out: ModelMetadata = {};
	if (!model) return out;
	for (const [k, v] of Object.entries(model)) {
		if (v !== undefined) (out as any)[k] = v;
	}
	return out;
}

function toProviderModel(model: DiscoveredModel, existing?: ProviderModelConfig): ProviderModelConfig {
	// Overlay explicitly provided discovered/source metadata, but preserve existing fields
	// not present in discovery (avoids clobbering richer user-defined config).
	const explicit = definedModelMeta(model as any);
	const merged = mergeModelMeta(existing as any, explicit as any);
	const contextWindow = Math.max(1, Number(merged.contextWindow ?? existing?.contextWindow ?? model.contextWindow) || 128_000);
	const maxTokens = Math.max(1, Number(merged.maxTokens ?? existing?.maxTokens ?? model.maxTokens) || Math.min(32_000, contextWindow));
	return {
		...(existing || {}),
		...(explicit as any),
		id: model.id,
		name: String(merged.name || existing?.name || model.name || model.id),
		reasoning: Boolean(merged.reasoning ?? existing?.reasoning ?? model.reasoning),
		input: ((merged.input?.length ? merged.input : existing?.input?.length ? existing.input : ["text"]) as ("text" | "image")[]),
		cost: ((merged.cost || existing?.cost || ZERO_COST) as any),
		contextWindow,
		maxTokens,
		...(merged.compat ? { compat: merged.compat } : {}),
		...(merged.samplingParams ? { samplingParams: merged.samplingParams } : {}),
		...(merged.headers ? { headers: merged.headers } : {}),
	} as ProviderModelConfig;
}

function existingModels(registry: any, provider: string): ProviderModelConfig[] {
	return (registry?.getAll?.() || [])
		.filter((model: any) => model.provider === provider && (!model.type || model.type === "chat"))
		.map((model: any) => ({
			...model,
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
	for (const model of models) byId.set(model.id, toProviderModel(model, byId.get(model.id)));
	const apiKey = source.token || (source.type === "lmstudio" || source.type === "strata" || source.type === "llamacpp" ? "local" : "local");
	pi.registerProvider(source.provider, {
		name: source.provider,
		baseUrl: providerBaseUrl(source, base),
		api: "openai-completions",
		apiKey,
		...(source.token ? { authHeader: true } : {}),
		models: [...byId.values()],
	});
}

function strataActionableError(source: Source, health?: { ok: boolean; detail?: string }): string {
	const base = source.urls[0] || DEFAULT_STRATA_URL;
	const detail = health?.detail ? ` (${health.detail})` : "";
	return `Strata ${source.provider} at ${base} unavailable${detail}; start/switch model on 18092`;
}

export async function collectCandidates(
	pi: any,
	ctx: any,
	sources: Source[],
	fetchImpl: FetchLike = fetch,
	signal?: AbortSignal,
): Promise<Candidate[]> {
	const filter = resolveModelFilter();
	const candidates: Candidate[] = [];
	let order = 0;
	for (const source of sources) {
		try {
			const { models, base, health } = await discover(source, fetchImpl, signal);
			(source as any)._lastHealth = health;
			if (!base) {
				if (isStrataLike(source)) (source as any)._lastHealth = health || { ok: false, detail: "unreachable" };
				continue;
			}
			const singleInstance = isStrataLike(source) || isLlamaCppLike(source);
			const registerable = singleInstance ? models.filter((m) => m.available !== false && m.loaded !== false) : models;
			ensureRegistered(pi, ctx, source, base, registerable);
			for (const discovered of models) {
				if (!modelAllowed(discovered.id, filter)) continue;
				if (discovered.available === false || (singleInstance && discovered.loaded === false)) continue;
				const model = ctx?.modelRegistry?.find?.(source.provider, discovered.id);
				if (model) candidates.push({ model, source, discovered, base, order: order++ });
			}
		} catch (error: any) {
			(source as any)._lastHealth = { ok: false, detail: String(error?.message || error) };
		}
	}
	return candidates;
}

function isLocalLmStudio(source: Source): boolean {
	if (source.type !== "lmstudio") return false;
	return source.urls.some((value) => {
		try {
			const host = new URL(value).hostname;
			return host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
		} catch {
			return false;
		}
	});
}

function lmStudioCli(): string {
	const configured = process.env.LM_STUDIO_CLI;
	if (configured) return configured;
	const local = path.join(os.homedir(), ".lmstudio", "bin", process.platform === "win32" ? "lms.exe" : "lms");
	return fs.existsSync(local) ? local : "lms";
}

function loadLmStudioModel(source: Source, modelKey: string): Promise<{ ok: boolean; detail?: string }> {
	if (!isLocalLmStudio(source)) return Promise.resolve({ ok: false, detail: "auto-load only works with a local LM Studio server" });
	return new Promise((resolve) => {
		let output = "";
		let settled = false;
		const finish = (result: { ok: boolean; detail?: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(lmStudioCli(), ["load", modelKey, "--yes"], { stdio: ["ignore", "pipe", "pipe"] });
		} catch (error: any) {
			resolve({ ok: false, detail: String(error?.message || error) });
			return;
		}
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish({ ok: false, detail: "load timed out" });
		}, 180_000);
		const append = (chunk: unknown) => {
			if (output.length < 4000) output += String(chunk);
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		child.on("error", (error: any) => finish({ ok: false, detail: String(error?.message || error) }));
		child.on("close", (code) => {
			if (code === 0) finish({ ok: true });
			else finish({ ok: false, detail: output.trim().split("\n").filter(Boolean).slice(-3).join(" | ") || `lms load exited with code ${code}` });
		});
	});
}

export function virtualModelDefinition(
	pi: any,
	fetchImpl: FetchLike = fetch,
	cacheMs = DISCOVERY_CACHE_MS,
	loadImpl: (source: Source, modelKey: string) => Promise<{ ok: boolean; detail?: string }> = loadLmStudioModel,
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
	let lastHealthByKey = new Map<string, { ok: boolean; detail?: string }>();
	let lastSources: Source[] = [];

	async function candidatesFor(ctx: ExtensionContext, signal?: AbortSignal, forceRefresh = false): Promise<Candidate[]> {
		if (!forceRefresh && cached.length && Date.now() - cachedAt < cacheMs) return cached;
		const sources = resolveSources();
		lastSources = sources;
		try {
			cached = await collectCandidates(pi, ctx, sources, fetchImpl, signal);
			lastHealthByKey = new Map(sources.map((s) => [`${s.type}|${s.provider}|${s.urls.join(",")}`, (s as any)._lastHealth || { ok: true }]));
			cachedAt = Date.now();
		} catch {
			cached = [];
			lastHealthByKey = new Map(sources.map((s) => [`${s.type}|${s.provider}|${s.urls.join(",")}`, (s as any)._lastHealth || { ok: false, detail: "discovery failed" }]));
		}
		return cached;
	}

	return {
		provider: VIRTUAL_PROVIDER,
		id: VIRTUAL_ID,
		name: "Dynamic (auto)",
		// Offer every level so the user's pick (pi's thinking selector) reaches the router; each
		// route clamps it to what the physical model it lands on can actually do.
		thinkingLevels: THINKING_ORDER,
		input: ["text"],
		contextWindow: 1_048_576,
		maxTokens: 32_000,
		async route(request, ctx) {
			// A new user turn (or a direct call) takes the level the user has selected now. Follow-ups
			// and retries of the same turn keep the level that turn started with.
			const sameTurnLevel = request.failed?.thinkingLevel ?? request.previous?.thinkingLevel;
			const wantedLevel = request.reason === "user" || request.reason === "direct"
				? request.thinkingLevel ?? sameTurnLevel ?? "off"
				: sameTurnLevel ?? request.thinkingLevel ?? "off";
			const previous = request.previous?.model;
			const failed = request.failed?.model;
			const overflow = /context size|context length|overflow/i.test(String(request.failed?.message?.errorMessage || ""));
			let candidates = await candidatesFor(ctx, request.signal);
			const isLoaded = (model: any) => Boolean(model && !isVirtual(model) && keepCachedModel(request.reason, model, candidates));
			if (request.reason === "retry" && failed && !overflow && isLoaded(failed)) {
				return { model: failed, thinkingLevel: levelFor(failed, wantedLevel) };
			}
			if (request.reason === "continuation" && previous && !overflow && isLoaded(previous)) {
				return { model: previous, thinkingLevel: levelFor(previous, wantedLevel) };
			}
			const sources = lastSources.length ? lastSources : resolveSources();
			let autoLoadError: string | undefined;
			if (request.reason === "user" && previous && !overflow && !isLoaded(previous) && modelAllowed(previous.id, resolveModelFilter()) && resolveAutoLoad().includes(previous.id)) {
				const source = sources.find((s) => s.type === "lmstudio" && s.provider === previous.provider);
				if (source) {
					const loaded = await loadImpl(source, previous.id);
					if (loaded.ok) {
						candidates = await candidatesFor(ctx, request.signal, true);
						if (!isLoaded(previous)) autoLoadError = `auto-loaded ${previous.provider}/${previous.id}, but it is still not reported loaded`;
					} else {
						autoLoadError = `could not auto-load ${previous.provider}/${previous.id}: ${loaded.detail || "lms load failed"}`;
					}
				}
			}
			const needed = messageTokens(request.messages) + 4000;
			const fitting = candidates.filter((candidate) => (candidate.discovered.contextWindow || 0) >= needed);
			if (!overflow && previous && isLoaded(previous) && fitting.some((candidate) => candidate.model.provider === previous.provider && candidate.model.id === previous.id)) {
				return { model: previous, thinkingLevel: levelFor(previous, wantedLevel) };
			}
			const best = chooseForContext(candidates, needed);
			if (best?.model) return { model: best.model, thinkingLevel: levelFor(best.model, wantedLevel) };
			if (autoLoadError) throw new Error(`dynamic-model-picker: ${autoLoadError}`);
			const strataDown = sources.find((s) => {
				if (!isStrataLike(s)) return false;
				const h = (s as any)._lastHealth || lastHealthByKey.get(`${s.type}|${s.provider}|${s.urls.join(",")}`);
				return h?.ok === false;
			});
			const llamacppDown = sources.find((s) => {
				if (!isLlamaCppLike(s)) return false;
				const h = (s as any)._lastHealth || lastHealthByKey.get(`${s.type}|${s.provider}|${s.urls.join(",")}`);
				return h?.ok === false;
			});
			if (strataDown) {
				const h = (strataDown as any)._lastHealth || lastHealthByKey.get(`${strataDown.type}|${strataDown.provider}|${strataDown.urls.join(",")}`);
				throw new Error(strataActionableError(strataDown, h));
			}
			if (llamacppDown) {
				const h = (llamacppDown as any)._lastHealth || lastHealthByKey.get(`${llamacppDown.type}|${llamacppDown.provider}|${llamacppDown.urls.join(",")}`);
				const base = llamacppDown.urls[0] || DEFAULT_LLAMACPP_URL;
				const detail = h?.detail ? ` (${h.detail})` : "";
				throw new Error(`llama.cpp ${llamacppDown.provider} at ${base} unavailable${detail}; start llama-server on 8080`);
			}
			throw new Error("dynamic-model-picker: no loaded model available");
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
