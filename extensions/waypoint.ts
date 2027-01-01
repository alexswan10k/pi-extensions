import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOrcaBot } from "../lib/orca.ts";

// --- Constants & Guardrails ---
const EXTENSION_TOOLS = ["checkpoint", "memory_store", "goal_set", "wake_defer"] as const;
const MAX_KV_ENTRIES = 25;
const MAX_KEY_LEN = 48;
const MAX_TITLE_LEN = 100;
const MAX_BODY_LEN = 1200;
const MAX_TOTAL_KV_CHARS = 16000;
const MAX_PINNED_TURNS = 4;
const MAX_ORIGIN_TURN_CHARS = 12000;
const MAX_PIN_CHARS = 12000;
const DEFAULT_GRACE_TURNS = 2;
const LEGACY_GRACE_TURNS = 5; // sessions that opted in under the old default keep their longer grace
// The ceiling is the whole physical window minus headroom, so the final checkpoint has room
// to be written. Goal stays opt-in; the only default wake is one idle nudge after 45m, never the repeating keep-awake cron.
const HEADROOM_TOKENS = 10_000;
const MIN_BUDGET_TOKENS = 4_000;
const DEFAULT_IDLE_COMPACT_MINUTES = 45;
// Session-file entry type that holds the whole waypoint state. Pi writes these to the
// session JSONL and keeps them out of the model context (only message-like entries reach it).
const STATE_ENTRY = "waypoint_state";
// Sessions written before the rename hold their state under this type. Read it so no state is lost.
const LEGACY_STATE_ENTRY = "self_propagate_state";
// Audit marker appended when a cut is applied. It also marks where the context last shrank:
// "has the model been told this already?" is answered by scanning the branch after it.
const CHECKPOINT_ENTRY = "waypoint_checkpoint";
const CRITICAL_TAG = "[CRITICAL 100% context";
const OVERFLOW_TAG = "<waypoint_overflow>";
const LEGACY_IDLE_COMPACT_MINUTES = 15;
// Local-model cache reality: there is NO TTL — other local sessions evict this
// session's KV cache via memory pressure, typically within 10-15m of silence, and
// a bust costs a re-read of the WHOLE prefix. The rule is therefore: never let a
// large prefix sit idle. "Large" is RELATIVE — the post-compact floor (system +
// tools + checkpoint: the smallest prefix this session can possibly have) plus a
// reclaim margin. The floor self-calibrates from the first request after each
// compaction and resets to the bootstrap on model switch, so the gate can never
// fire forever at the floor (a flat absolute threshold would).
// Measured in the live notes session (Nov 13): post-compact floors of
// 15.6k -> 20.7k as the KV/goal grew. Bootstrap just needs to be plausible
// until the first measurement; the absolute below dominates meanwhile.
const FLOOR_BOOTSTRAP_TOKENS = 20_000;
// 5k of reclaimable history above the floor costs ~25-30s of cold prefill on
// Apple Silicon (measured: 9.4s on a 20.7k floor prefix vs 78.6s on 25.9k) —
// worth reclaiming. Wider margins would block the 25k-absolute half from
// firing on a grown floor.
const RECLAIM_MARGIN_TOKENS = 5_000;
// The absolute half of the gate: re-reading 25k+ on Apple Silicon is minutes of
// compute regardless of the floor. The gate is the LARGER of the two — the
// absolute keeps a 25k+ prefix shrinking (the user's number); the relative keeps
// the gate from firing forever when the floor itself is 25k+ (a fat tool head).
const PRESSURE_ABS_TOKENS = 25_000;
// Per-slot ceiling. LM Studio passes its context length to llama.cpp as -c and runs PARALLEL slots.
// Unified KV off: llama.cpp gives each sequence n_ctx / n_seq, a hard cap. Unified on: one shared
// pool, so loaded_context / parallel is the fair (safe) share. Either way a session gets
// loaded_context / parallel; the flag is only reported, never used to widen the window.
// The lookup is cached, refreshed off the hot path, and fails open.
const SLOT_LOOKUP_TIMEOUT_MS = 1_500;
const SLOT_CACHE_TTL_MS = 10 * 60_000;
const SLOT_FAILURE_TTL_MS = 60_000;
// LM Studio's own per-model load settings, one JSON file per model (read only, never written).
const LM_STUDIO_MODEL_CONFIG_DIR = () => path.join(os.homedir(), ".lmstudio", ".internal", "user-concrete-model-default-config");
const UNIFIED_KV_FIELD = "llm.load.useUnifiedKvCache";
// A provider error that means "this prompt does not fit the server's context", whatever it is called.
const OVERFLOW_ERROR =
  /context (size|length|window)[^.]*?\b(exceeded|exceeds)\b|exceeds the available context|maximum context length|context[_ ]length[_ ]exceeded|prompt is too long/i;

// Static protocol text appended to every system prompt. MUST stay byte-identical
// across turns and compactions: pi sends a forced prompt as the leading system
// message on every request (a cache miss whenever it changes), so anything
// volatile here re-reads the whole prompt every turn. Volatile budget alerts
// are delivered as a `<waypoint_budget>` custom message instead. The one
// model-dependent byte is the numeric ceiling line, which changes solely on a
// model switch or `/waypoint budget` — both already cost a full prompt
// rebuild, so the head stays cache-stable.
// The window the session is running on now. Pi's usage window follows the model that
// actually answers (under the auto router, the routed physical model). The selected model
// can be the virtual router, whose 16k is a placeholder, so it is only a last resort.
function physicalWindowOf(ctx: ExtensionContext): number {
  const fromUsage = ctx.getContextUsage?.()?.contextWindow;
  if (fromUsage) return fromUsage;
  const m: any = (ctx as any).model;
  if (m?.contextWindow && m.api !== "pi-virtual") return m.contextWindow;
  return 128000;
}

/** The window this session may use: pi's, or the per-slot share of a local server's loaded context when that is smaller. */
function windowOf(ctx: ExtensionContext, slotWindow: number | null = null): number {
  const physical = physicalWindowOf(ctx);
  return slotWindow && slotWindow > 0 ? Math.min(physical, slotWindow) : physical;
}

/** The effective ceiling: min(override, window) if an override is set, else window minus headroom. */
function ceilingOf(window: number, persisted: PersistedSessionState): number {
  if (persisted.budgetTokens) return Math.max(1, Math.min(persisted.budgetTokens, window));
  return Math.max(1, window - HEADROOM_TOKENS);
}

type SlotCache = { key: string; window: number | null; note: string; at: number };
type Loaded = { context: number; parallel: number | null; unifiedApi: boolean | null };

/** The local LM Studio (or other OpenAI-compatible) origin of the current model, from pi's provider base URL. */
function lmStudioOrigin(ctx: ExtensionContext): string | null {
  const m: any = (ctx as any).model;
  if (!m?.id || typeof m.baseUrl !== "string") return null;
  let url: URL;
  try {
    url = new URL(m.baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const local = /^(localhost|\[::1\]|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+\.local)$/i.test(url.hostname);
  if (!local && !/lmstudio/i.test(String(m.provider ?? ""))) return null; // never probe a cloud provider
  return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Loaded context and parallel slots for `modelId`. The v1 API reports both; v0 reports only the context. */
function parseLoaded(v1: any, v0: any, modelId: string): Loaded | null {
  for (const m of Array.isArray(v1?.models) ? v1.models : []) {
    if (m?.key !== modelId) continue;
    for (const inst of Array.isArray(m.loaded_instances) ? m.loaded_instances : []) {
      const context = Number(inst?.config?.context_length);
      if (context > 0) {
        const parallel = Number(inst.config.parallel);
        return { context, parallel: parallel > 0 ? parallel : null, unifiedApi: unifiedFromApi(inst) };
      }
    }
  }
  for (const m of Array.isArray(v0?.data) ? v0.data : []) {
    const context = Number(m?.loaded_context_length);
    if (m?.id === modelId && m?.state === "loaded" && context > 0) return { context, parallel: null, unifiedApi: null };
  }
  return null;
}

/** The unified-KV flag if the API ever reports one, under any of the names LM Studio might give it. */
function unifiedFromApi(inst: any): boolean | null {
  const config = inst?.config && typeof inst.config === "object" ? inst.config : {};
  for (const [name, value] of Object.entries(config)) {
    if (typeof value === "boolean" && /^(use_?)?unified_?kv(_?cache)?$|^kv_?unified$/i.test(name)) return value;
  }
  return null;
}

/** True when the origin names this machine. The per-model config file is only read for a local server. */
function isLoopbackOrigin(origin: string): boolean {
  const host = new URL(origin).hostname;
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** The per-model config files for `modelKey`: `<publisher>/<name>.json`, or the .gguf.json files of a `<publisher>/<name>/` repo folder. */
function modelConfigFiles(modelKey: string): string[] {
  const root = LM_STUDIO_MODEL_CONFIG_DIR();
  const [publisher, ...rest] = modelKey.split("/");
  const name = rest.join("/");
  if (!publisher || !name || name.includes("..") || publisher.includes("..")) return [];
  const exact = path.join(root, publisher, `${name}.json`);
  if (fs.existsSync(exact)) return [exact];
  // The publisher and repo folders may differ in case from the API key.
  const folderOf = (parent: string, wanted: string): string | null => {
    const hit = fs.readdirSync(parent, { withFileTypes: true }).find((e) => e.isDirectory() && e.name.toLowerCase() === wanted.toLowerCase());
    return hit ? path.join(parent, hit.name) : null;
  };
  const pubDir = folderOf(root, publisher);
  const repoDir = pubDir && !name.includes("/") ? folderOf(pubDir, name) : null;
  if (!repoDir) return [];
  return fs
    .readdirSync(repoDir)
    .filter((f) => f.endsWith(".gguf.json"))
    .map((f) => path.join(repoDir, f));
}

/**
 * LM Studio's own unified-KV setting for a model loaded on this machine, read from its per-model config.
 * Null when there is no file, the field is absent, or the files disagree. Never throws.
 */
function unifiedFromLocalConfig(modelKey: string): boolean | null {
  try {
    const values = new Set<boolean>();
    for (const file of modelConfigFiles(modelKey)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const fields = Array.isArray(raw?.load?.fields) ? raw.load.fields : [];
      const hit = fields.find((f: any) => f?.key === UNIFIED_KV_FIELD);
      if (typeof hit?.value !== "boolean") return null;
      values.add(hit.value);
    }
    return values.size === 1 ? [...values][0] : null;
  } catch {
    return null;
  }
}

/**
 * The window one session may use on a loaded LM Studio model: always context / slots. LM Studio passes
 * its context length to llama.cpp as -c. Unified off: llama.cpp gives each sequence n_ctx / n_seq, a hard
 * cap. Unified on: one shared pool, so context / slots is the fair (safe) share. The flag only changes the note.
 */
function slotWindowOf(
  context: number,
  slots: number,
  unified: boolean | null,
): { window: number; note: string } {
  const k = Math.round(context / 1000);
  const note =
    unified === false
      ? `LM Studio loads ${k}k across ${slots} slot(s), unified KV off (hard per-slot cap)`
      : unified === true
        ? `LM Studio loads ${k}k across ${slots} slot(s), unified KV shared`
        : `LM Studio loads ${k}k across ${slots} slot(s); unified KV unknown`;
  return { window: Math.floor(context / slots), note };
}

function renderProtocolBlock(window: number, persisted: PersistedSessionState): string {
  const ceiling = ceilingOf(window, persisted);
  return (
    `\n\n## Waypoint & Context Protocol\n` +
    `- Effective context budget: ${Math.round(ceiling / 1000)}k tokens (of the ${Math.round(window / 1000)}k-token model window). The footer, <waypoint_budget> alerts and the one-time [CRITICAL 100% context] tool tag are percentages of THIS ceiling; pi's own context bar is a percentage of the full window — never mix the two.\n` +
    (persisted.memoryStore
      ? `- Persistent Working Memory: use \`memory_store\` or \`checkpoint.memoryUpserts\` for durable facts that survive compaction (current count: see /waypoint status).\n`
      : `- Persistent Working Memory: waypoint KV is disabled in this session; use your normal memory system. \`checkpoint.memoryUpserts\` are ignored unless waypoint memory is enabled.\n`) +
    `- Session goal: if one is set, it is re-baked into every waypoint checkpoint. Manage it with \`/waypoint goal\` (opt-in; off by default).\n` +
    `- \`checkpoint\` is a standby by default: your full window stays, and it applies only if the cache goes cold or the user applies it. Checkpoints stack (\`mode: "extend"\`, default; each covers what happened since the previous one) unless you pass \`mode: "supersede"\` to replace them. Pass \`applyNow: true\` to force compaction at the end of the turn when you are done with a phase of work. Once applied, your \`summary\` plus the session goal and working memory ride the head of future requests. Your stacked summaries must together contain all active state, modified files, and next steps. The transcript file is untouched — earlier turns stay visible to the user; only your window shrinks.\n` +
    (persisted.keepAwakeMinutes > 0 || persisted.idleCompactMinutes > 0
      ? `- Local cache has no TTL — other local sessions evict it within ~10-15m of silence and a bust re-reads the whole prefix. So never sleep on a fat prefix: \`wake_defer\` auto-compacts first when the prefix is 25k+ (or 5k+ above the post-compact floor, if larger) — one planned bust, then it holds the full deferral (any duration; 0 clears); below that, deferral is cheap. If you want to CONTINUE after shrinking, call \`checkpoint\` (continueAfter: true) before \`wake_defer\`.\n`
      : "")
  );
}

interface MemoryEntry {
  key: string;
  title: string;
  body: string;
  updatedAt: string;
}

interface PinnedContext {
  text: string; // may be "" — an explicit user/agent-approved clear
  source: "seed" | "user" | "agent";
  updatedAt: string;
}

interface PersistedSessionState {
  enabled: boolean;
  budgetTokens: number | null; // absolute ceiling override; null = window minus headroom
  keepAwakeMinutes: number; // 0 = disabled (default)
  idleCompactMinutes: number; // 45 = one self-compact nudge after 45m idle (default); 0 = off
  settleCompact: boolean;
  settleNudgePending: boolean;
  settleCompacted: boolean;
  minPinnedTurns: number; // Seed floor for the initial goal (default 1) — applies until pinnedContext is set
  anchorEntryId: string | null; // null = session root; set via `/waypoint on here`
  goalSeedRequested: boolean; // true only after an explicit goal opt-in; gates lazy seeding
  pinnedContext: PinnedContext | null; // null = no goal; seeded only when goalSeedRequested
  kv: Record<string, MemoryEntry>;
  memoryStore: boolean; // false for Orca bots by default (they have their own memory system)
  // Checkpoints proposed by the agent (a stack). One behaviour, no policy: they apply when the
  // cache goes cold (TTFT watch on the next turn), when the agent passes applyNow, or on the hard lock.
  // Applying is one synchronous step from proposals to cut: there is no queued in-between state.
  proposals: Proposal[];
  cut: CutCheckpoint | null;
  overBudgetTurns: number; // durable so a restart cannot escape the grace lock
  wakeDeferredUntil: number; // epoch ms; 0 = not deferred
  cacheFloorTokens: number; // measured post-compact prefix size (system+tools+checkpoint)
  floorCheckpointTokens: number; // estimated size of the checkpoint inside cacheFloorTokens (0 = bootstrap)
  usageStaleSinceCut: boolean; // a cut was applied and no response to an elided request has arrived yet
  graceTurns: number; // 2 by default; 5 for legacy files that explicitly opted in
}

interface CutSnapshot {
  prefixCount: number;
  anchorRole: string;
  anchorSample: string;
  anchorId?: string; // source entry of the anchor message; text alone can match a repeat after a shift
}

interface PendingCompaction {
  summary: string;
  keepFirstTurns: number;
  continueAfter: boolean;
  nextObjective?: string;
  snapshot?: CutSnapshot; // where the summary was true; set when proposed, else the live end of the transcript
}

interface Proposal extends PendingCompaction {
  proposedAt: string;
  tokensAtProposal: number;
  floorAtProposal: number;
  applyOnProposal: boolean;
  announced: boolean;
}

// An applied waypoint checkpoint. The elision runs in the `context`
// hook: every provider request carries [checkpoint] + messages since the cut,
// so nothing pi-side is involved. The raw transcript is untouched — history
// stays in the file and in the TUI; only the model's window is cut down.
interface CutCheckpoint {
  checkpoint: string; // rendered <pinned_context>/<working_memory>/<compaction_summary> block
  prefixCount: number; // visible (non-system) messages in context at cut time
  anchorRole: string; // role of the last visible message included in the cut
  anchorSample: string; // its last ~200 chars, for validation before eliding
  anchorId?: string; // source entry id of the anchor message (absent on cuts made before ids were recorded)
  createdAt: string;
}

interface RuntimeState {
  sessionId: string;
  persisted: PersistedSessionState;
  isBusy: boolean;
  lastSentCutAt: string | null; // createdAt of the cut that elided the latest outgoing request (null: not elided)
  lastSentTailTokens: number; // estimated tokens of the post-cut messages in that request
  // In flight only: parallel tool results of one batch run before any reaches the branch. Whether
  // the model was told is otherwise read from the branch (budgetToldRank).
  criticalTaggedThisRun: boolean;
  replayTimer: ReturnType<typeof setTimeout> | null;
  requestWatchTimer: ReturnType<typeof setTimeout> | null;
  requestWatchArmed: boolean;
  cacheTimeoutReplay: { prompt?: string; images?: any[]; messageType?: string } | null;
  coldNoticePending: boolean; // a cold turn happened with no checkpoints; the next turn tells the model (never persisted)
  slotCache: SlotCache | null; // the local server's per-slot window for the current model (never persisted)
  turnReplay: { prompt: string; images?: any[] } | null; // the user prompt of this run, while no response has started
  overflowFailure: { replay: { prompt: string; images?: any[] } | null } | null; // a context-overflow error, decided at agent end
  overflowRetried: boolean; // the one automatic retry after an overflow has been spent (cleared by a clean run)
  overflowNoticePending: boolean; // an overflow had no checkpoint to compact with; the next turn tells the model once
  warmTtftMs: number | null; // smoothed warm time-to-first-token on watched turns (never persisted)
  measureTtft: boolean; // the armed watch's first token is a warm-TTFT sample
  requestStartedAt: number | null;
  contextBody: any[] | null; // the transcript as the `context` hook received it, before any elision (never persisted)
  firstUserPrompt: string | null; // fallback first real user prompt when the branch has no user entry yet (never persisted)
  lastAssistantMessage: any | null; // final completed assistant message of the current turn (never persisted)
  turnBranchStart: number; // branch length when the current turn started (never persisted)
  lastActiveAt: number; // idle clock: reset at every session start, never persisted
  latestCtx: ExtensionContext | null;
}

const GLOBAL_TIMER_KEY = "__pi_waypoint_timer_v1__";
// Waypoint's own steering messages start with one of these tags. Anchored, so a user who types the name mid-sentence is still an incoming message.
const WAYPOINT_POKE = /^\s*<(settle_compact_poke|waypoint_resume|force_compact|keep_awake_tick)[\s>]/;
// Ephemeral one-shot Orca automation runs open with this prefix on their first user prompt.
const ORCA_AUTOMATION_PROMPT = /^\s*\[Orca sent this automation run\./;
const SETTLE_COMPACT_POKE =
  `<settle_compact_poke>At rest. If nothing is running in the background (tasks, subagents) and your working state is not already saved, save it with \`checkpoint\` (continueAfter: false). Leave applyNow unset: the checkpoint stays on standby and is only applied when it is needed. Otherwise do nothing.</settle_compact_poke>`;

// `/waypoint checkpoint <show|apply|dismiss|now>` is the only route to checkpoint
// controls. Each action dispatches to a `checkpoint:<action>` handler below.
const CHECKPOINT_ACTIONS = new Set(["show", "apply", "dismiss", "now"]);
function normalizeSubcommandArgs(parts: string[]): string[] {
  if (parts[0]?.toLowerCase() === "settings") {
    const action = (parts[1] || "show").toLowerCase();
    return action === "init" ? ["settings:init"] : action === "show" ? ["settings:show"] : ["settings:usage"];
  }
  if (parts[0]?.toLowerCase() !== "checkpoint") return parts;
  const action = (parts[1] || "show").toLowerCase();
  return CHECKPOINT_ACTIONS.has(action) ? [`checkpoint:${action}`, ...parts.slice(2)] : ["checkpoint:usage"];
}

// Times for humans: a clock time, and how long ago it was.
function clockAt(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown time" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function agoOf(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!(ms >= 60_000)) return "just now";
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

export default function selfPropagateExtension(pi: ExtensionAPI) {
  const state: RuntimeState = {
    sessionId: "default",
    persisted: {
      enabled: true,
      budgetTokens: null,
      keepAwakeMinutes: 0,
      idleCompactMinutes: DEFAULT_IDLE_COMPACT_MINUTES,
      settleCompact: false,
      settleNudgePending: false,
      settleCompacted: false,
      minPinnedTurns: 1,
      anchorEntryId: null,
      goalSeedRequested: false,
      pinnedContext: null,
      kv: {},
      memoryStore: true,
      proposals: [],
      cut: null,
      overBudgetTurns: 0,
      wakeDeferredUntil: 0,
      cacheFloorTokens: FLOOR_BOOTSTRAP_TOKENS,
      floorCheckpointTokens: 0,
      usageStaleSinceCut: false,
      graceTurns: DEFAULT_GRACE_TURNS,
    },
    isBusy: false,
    lastSentCutAt: null,
    lastSentTailTokens: 0,
    criticalTaggedThisRun: false,
    replayTimer: null,
    requestWatchTimer: null,
    requestWatchArmed: false,
    cacheTimeoutReplay: null,
    coldNoticePending: false,
    slotCache: null,
    turnReplay: null,
    overflowFailure: null,
    overflowRetried: false,
    overflowNoticePending: false,
    warmTtftMs: null,
    measureTtft: false,
    requestStartedAt: null,
    contextBody: null,
    firstUserPrompt: null,
    lastAssistantMessage: null,
    turnBranchStart: 0,
    lastActiveAt: Date.now(),
    latestCtx: null,
  };

  // --- Persistence Helpers (.pi/memory/<sessionId>.json) ---
  function currentSessionId(ctx: ExtensionContext): string {
    const sid =
      (ctx as any).sessionId ||
      ctx.sessionManager?.getSessionId?.() ||
      "default";
    state.sessionId = sid;
    return sid;
  }

  // Pre-session-file state lived in .pi/memory/<session>.json. It is read once, for migration.
  function legacyMemoryPath(ctx: ExtensionContext): string {
    const sid = currentSessionId(ctx);
    return path.join(ctx.cwd || process.cwd(), ".pi", "memory", `${sid.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
  }

  // The newest state entry on the current branch wins: a fork or rewind restores the state
  // that was current on that path, which is what the cut boundary already assumes.
  let lastSavedJson: string | null = null;
  function readStateRaw(ctx: ExtensionContext): { raw: any; legacy: boolean } | null {
    const branch: any[] = ctx.sessionManager?.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const e = branch[i];
      // The newest entry is authoritative even if unusable: an unusable one restores defaults.
      if (e?.type === "custom" && (e.customType === STATE_ENTRY || e.customType === LEGACY_STATE_ENTRY)) {
        // A legacy-typed entry is migrated on read: the next save writes the current type.
        return { raw: e.data ?? {}, legacy: e.customType === LEGACY_STATE_ENTRY };
      }
    }
    const file = legacyMemoryPath(ctx);
    if (fs.existsSync(file)) {
      try {
        return { raw: JSON.parse(fs.readFileSync(file, "utf8")), legacy: true };
      } catch {
        return null;
      }
    }
    return null;
  }

  function safeNum(value: unknown, fallback: number, min: number, max: number): number {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  }

  function loadState(ctx: ExtensionContext): void {
    lastSavedJson = null; // the dedupe cache belongs to the branch just read, not the previous one
    const found = readStateRaw(ctx);
    if (found) {
      try {
        const raw = found.raw;
        const parseProposal = (rawProp: any): Proposal | null =>
          rawProp && typeof rawProp.summary === "string" && rawProp.summary.trim()
            ? {
                summary: rawProp.summary,
                keepFirstTurns: Number(rawProp.keepFirstTurns ?? 1) || 1,
                continueAfter: Boolean(rawProp.continueAfter),
                nextObjective: typeof rawProp.nextObjective === "string" ? rawProp.nextObjective : undefined,
                snapshot:
                  rawProp.snapshot && typeof rawProp.snapshot === "object" && Number.isFinite(Number(rawProp.snapshot.prefixCount))
                    ? {
                        prefixCount: Math.max(0, Math.floor(Number(rawProp.snapshot.prefixCount))),
                        anchorRole: typeof rawProp.snapshot.anchorRole === "string" ? rawProp.snapshot.anchorRole : "",
                        anchorSample: typeof rawProp.snapshot.anchorSample === "string" ? rawProp.snapshot.anchorSample : "",
                        anchorId: typeof rawProp.snapshot.anchorId === "string" ? rawProp.snapshot.anchorId : undefined,
                      }
                    : undefined,
                proposedAt: String(rawProp.proposedAt || new Date().toISOString()),
                tokensAtProposal: Number(rawProp.tokensAtProposal) || 0,
                floorAtProposal: Number(rawProp.floorAtProposal) || 0,
                applyOnProposal: Boolean(rawProp.applyOnProposal),
                announced: Boolean(rawProp.announced),
              }
            : null;
        const rawProposals: any[] = Array.isArray(raw.proposals) ? [...raw.proposals] : raw.proposal ? [raw.proposal] : [];
        // Older state could hold a checkpoint queued for the turn end: it is a forced proposal now.
        if (raw.pendingCompaction && typeof raw.pendingCompaction === "object") {
          rawProposals.push({ ...raw.pendingCompaction, applyOnProposal: true, announced: true });
        }
        const proposals = rawProposals.map(parseProposal).filter((p): p is Proposal => !!p);
        // raw.policy (ask|cold|always) is obsolete and ignored: there is one behaviour now.
        const rawCut = raw.cut;
        const cut: CutCheckpoint | null =
          rawCut &&
          typeof rawCut.checkpoint === "string" &&
          Number.isFinite(Number(rawCut.prefixCount)) &&
          typeof rawCut.anchorRole === "string" &&
          typeof rawCut.anchorSample === "string"
            ? {
                checkpoint: rawCut.checkpoint,
                prefixCount: Math.max(0, Math.floor(Number(rawCut.prefixCount))),
                anchorRole: rawCut.anchorRole,
                anchorSample: rawCut.anchorSample,
                anchorId: typeof rawCut.anchorId === "string" ? rawCut.anchorId : undefined,
                createdAt:
                  typeof rawCut.createdAt === "string" ? rawCut.createdAt : new Date().toISOString(),
              }
            : null;
        const rawPin = raw.pinnedContext;
        const pinSource: PinnedContext["source"] =
          rawPin?.source === "user" || rawPin?.source === "agent" || rawPin?.source === "seed"
            ? rawPin.source
            : "seed";
        const pinnedContext =
          rawPin && typeof rawPin.text === "string"
            ? {
                text: scrubContextTags(rawPin.text.slice(0, MAX_PIN_CHARS)),
                source: pinSource,
                updatedAt:
                  typeof rawPin.updatedAt === "string" ? rawPin.updatedAt : new Date().toISOString(),
              }
            : null;
        const legacy = typeof raw.graceTurns !== "number";
        state.persisted = {
          enabled: Boolean(raw.enabled ?? true),
          budgetTokens: Number.isFinite(Number(raw.budgetTokens)) && raw.budgetTokens != null
            ? Math.min(10_000_000, Math.max(MIN_BUDGET_TOKENS, Math.round(Number(raw.budgetTokens))))
            : null,
          keepAwakeMinutes: safeNum(raw.keepAwakeMinutes, 0, 0, 1440),
          idleCompactMinutes: safeNum(
            raw.idleCompactMinutes ?? (legacy ? LEGACY_IDLE_COMPACT_MINUTES : undefined),
            DEFAULT_IDLE_COMPACT_MINUTES,
            0,
            1440
          ),
          settleCompact: raw.settleCompact === true,
          settleNudgePending: Boolean(raw.settleNudgePending ?? false),
          settleCompacted: Boolean(raw.settleCompacted ?? false),
          minPinnedTurns: Math.max(1, Number(raw.minPinnedTurns ?? 1) || 1),
          anchorEntryId:
            typeof raw.anchorEntryId === "string" && raw.anchorEntryId ? raw.anchorEntryId : null,
          goalSeedRequested: Boolean(raw.goalSeedRequested ?? false),
          pinnedContext,
          kv: raw.kv && typeof raw.kv === "object" ? raw.kv : {},
          memoryStore: typeof raw.memoryStore === "boolean" ? raw.memoryStore : !isOrcaBot(ctx.cwd),
          proposals,
          cut,
          overBudgetTurns: Math.max(0, Math.floor(Number(raw.overBudgetTurns) || 0)),
          wakeDeferredUntil: Math.max(0, Math.floor(Number(raw.wakeDeferredUntil) || 0)),
          cacheFloorTokens: safeNum(raw.cacheFloorTokens, FLOOR_BOOTSTRAP_TOKENS, 0, 1_000_000),
          floorCheckpointTokens: safeNum(raw.floorCheckpointTokens, 0, 0, 1_000_000),
          // Legacy files: a cut with no flag may still be awaiting its first response — the
          // estimate is never larger than pi's stale reading, so assuming stale is the safe side.
          usageStaleSinceCut: typeof raw.usageStaleSinceCut === "boolean" ? raw.usageStaleSinceCut : !!cut,
          graceTurns: legacy
            ? LEGACY_GRACE_TURNS
            : safeNum(raw.graceTurns, DEFAULT_GRACE_TURNS, 1, 99),
        };
        lastSavedJson = JSON.stringify(state.persisted);
        if (found.legacy) {
          // Migrate once: the session file becomes the store. The old file is left in place.
          lastSavedJson = null;
          saveState(ctx);
        }
        return;
      } catch {
        // Fallback to default on corrupt state
      }
    }
    state.persisted = {
      enabled: true,
      budgetTokens: null,
      keepAwakeMinutes: 0,
      idleCompactMinutes: DEFAULT_IDLE_COMPACT_MINUTES,
      settleCompact: isOrcaBot(ctx.cwd),
      settleNudgePending: false,
      settleCompacted: false,
      minPinnedTurns: 1,
      anchorEntryId: null,
      goalSeedRequested: false,
      pinnedContext: null,
      kv: {},
      memoryStore: !isOrcaBot(ctx.cwd),
      proposals: [],
      cut: null,
      overBudgetTurns: 0,
      wakeDeferredUntil: 0,
      cacheFloorTokens: FLOOR_BOOTSTRAP_TOKENS,
      floorCheckpointTokens: 0,
      usageStaleSinceCut: false,
      graceTurns: DEFAULT_GRACE_TURNS,
    };
  }

  // Appends a state entry to the session file when the state has changed since the last one.
  // Unchanged saves write nothing, so the file only grows with real changes.
  function saveState(_ctx: ExtensionContext): void {
    const snapshot = JSON.stringify(state.persisted);
    if (snapshot === lastSavedJson) return;
    lastSavedJson = snapshot;
    try {
      (pi as any).appendEntry?.(STATE_ENTRY, JSON.parse(snapshot));
    } catch {
      // The session file is the only store; a failed append is retried at the next change.
      lastSavedJson = null;
    }
  }

  // --- Settings file (opt-in, cross-session) ---
  // <cwd>/.pi/waypoint.json holds human-chosen settings. When it exists, its keys apply
  // at every session start and override the stored per-session values for those keys. Without
  // it, nothing changes: settings are the per-session implicit configuration.
  // `slots` is only the fallback for a local server whose API does not report its parallel count.
  const SETTINGS_KEYS = ["settle", "budget", "idleMinutes", "slots", "kvUnified"] as const;
  const OBSOLETE_SETTINGS_KEYS = ["policy"]; // accepted silently so old files keep working

  function settingsPath(ctx: ExtensionContext): string {
    return path.join(ctx.cwd || process.cwd(), ".pi", "waypoint.json");
  }

  function currentSettings(): Record<string, unknown> {
    return {
      settle: state.persisted.settleCompact,
      budget: state.persisted.budgetTokens,
      idleMinutes: state.persisted.idleCompactMinutes,
    };
  }

  /** Read and validate the file. Bad keys are reported and ignored; the rest still apply. */
  function readSettingsFile(ctx: ExtensionContext): { values: Record<string, unknown>; problems: string[] } | null {
    const file = settingsPath(ctx);
    if (!fs.existsSync(file)) return null;
    const problems: string[] = [];
    let raw: any;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      return { values: {}, problems: [`${file} is not valid JSON (${e instanceof Error ? e.message : String(e)})`] };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { values: {}, problems: [`${file} must be a JSON object`] };
    }
    const values: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) {
      const v = raw[key];
      if (OBSOLETE_SETTINGS_KEYS.includes(key)) continue;
      if (!(SETTINGS_KEYS as readonly string[]).includes(key)) {
        problems.push(`unknown key "${key}" ignored`);
      } else if (key === "settle" && typeof v === "boolean") values[key] = v;
      else if (key === "budget" && (v === null || (typeof v === "number" && v >= MIN_BUDGET_TOKENS))) values[key] = v;
      else if (key === "idleMinutes" && typeof v === "number" && v >= 0 && v <= 1440) values[key] = v;
      else if (key === "slots" && Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 64) values[key] = v;
      else if (key === "kvUnified" && typeof v === "boolean") values[key] = v;
      else problems.push(`bad value for "${key}" ignored`);
    }
    return { values, problems };
  }
  function slotsSetting(ctx: ExtensionContext): number | null {
    const v = readSettingsFile(ctx)?.values.slots;
    return typeof v === "number" ? v : null;
  }

  // --- Per-slot ceiling (local LM Studio) ---
  // Refreshed before a turn starts (short timeout, fail open) and on model change; windowNow only reads the cache,
  // so the protocol head changes once per model, not every turn.
  async function refreshSlotCache(ctx: ExtensionContext): Promise<void> {
    const origin = lmStudioOrigin(ctx);
    if (!origin) {
      state.slotCache = null;
      return;
    }
    const modelId = String((ctx as any).model.id);
    const key = `${origin}|${modelId}`;
    const c = state.slotCache;
    const ttl = c?.window === null ? SLOT_FAILURE_TTL_MS : SLOT_CACHE_TTL_MS;
    if (c && c.key === key && Date.now() - c.at < ttl) return;
    const get = async (route: string): Promise<any> => {
      try {
        const r = await fetch(origin + route, { signal: AbortSignal.timeout(SLOT_LOOKUP_TIMEOUT_MS) });
        return r.ok ? await r.json() : null;
      } catch {
        return null; // not LM Studio, unreachable or slow: fail open to the whole window
      }
    };
    const [v1, v0] = await Promise.all([get("/api/v1/models"), get("/api/v0/models")]);
    const found = parseLoaded(v1, v0, modelId);
    if (!found && c && c.key === key && c.window !== null) {
      // A blip on refresh must not flip a known window back to the whole one: that would rewrite the cached system head twice.
      // Keep the last good value and look again after the short failure TTL.
      state.slotCache = { ...c, at: Date.now() - (SLOT_CACHE_TTL_MS - SLOT_FAILURE_TTL_MS) };
      return;
    }
    if (!found) {
      state.slotCache = { key, window: null, note: "", at: Date.now() };
      return;
    }
    // The settings file wins; then the API, if it ever reports the flag; then LM Studio's own file on this machine.
    const fileUnified = readSettingsFile(ctx)?.values.kvUnified;
    const unified =
      typeof fileUnified === "boolean"
        ? fileUnified
        : found.unifiedApi ?? (isLoopbackOrigin(origin) ? unifiedFromLocalConfig(modelId) : null);
    const slots = found.parallel ?? slotsSetting(ctx) ?? 1;
    const { window, note } = slotWindowOf(found.context, slots, unified);
    state.slotCache = { key, window, note, at: Date.now() };
  }
  function slotCacheNow(ctx: ExtensionContext): SlotCache | null {
    const origin = lmStudioOrigin(ctx);
    const c = state.slotCache;
    return origin && c && c.window !== null && c.key === `${origin}|${(ctx as any).model.id}` ? c : null;
  }
  function windowNow(ctx: ExtensionContext): number {
    return windowOf(ctx, slotCacheNow(ctx)?.window ?? null);
  }

  /** Session start: the file, when present, wins for the keys it sets. */
  function applySettingsFile(ctx: ExtensionContext, announce = true): void {
    const found = readSettingsFile(ctx);
    if (!found) return;
    const v = found.values;
    if ("settle" in v) state.persisted.settleCompact = v.settle as boolean;
    if ("budget" in v) state.persisted.budgetTokens = v.budget as number | null;
    if ("idleMinutes" in v) state.persisted.idleCompactMinutes = v.idleMinutes as number;
    saveState(ctx);
    if (!announce) return;
    const notes = [`settings from ${settingsPath(ctx)} applied`, ...found.problems];
    ctx.ui?.notify?.(notes.join("; "), found.problems.length ? "warning" : "info");
  }

  // --- Tool Activation Gate ---
  // Compaction is on by default; goal and wake tools appear only once their
  // owner has explicitly configured them.
  function goalActive(): boolean {
    return state.persisted.pinnedContext !== null || state.persisted.goalSeedRequested;
  }

  function wakeActive(): boolean {
    return state.persisted.keepAwakeMinutes > 0 || state.persisted.idleCompactMinutes > 0;
  }

  function syncToolVisibility(): void {
    const currentActive = new Set(pi.getActiveTools());
    const wanted = new Set<string>();
    if (state.persisted.enabled) {
      wanted.add("checkpoint");
      if (state.persisted.memoryStore) wanted.add("memory_store");
      if (goalActive()) wanted.add("goal_set");
      if (wakeActive()) wanted.add("wake_defer");
    }
    for (const t of EXTENSION_TOOLS) {
      if (wanted.has(t)) currentActive.add(t);
      else currentActive.delete(t);
    }
    pi.setActiveTools(Array.from(currentActive));
  }

  // --- KV Memory Operations with Hard Caps ---
  function upsertMemoryEntry(key: string, title: string, body: string): string {
    const cleanKey = key.trim().slice(0, MAX_KEY_LEN);
    const cleanTitle = title.trim().slice(0, MAX_TITLE_LEN);
    const cleanBody = body.trim().slice(0, MAX_BODY_LEN);

    if (!cleanKey) throw new Error("Memory key cannot be empty.");

    const existingCount = Object.keys(state.persisted.kv).length;
    if (!state.persisted.kv[cleanKey] && existingCount >= MAX_KV_ENTRIES) {
      throw new Error(
        `Memory store full (${MAX_KV_ENTRIES} entries max). Delete stale keys first.`
      );
    }

    const candidate: Record<string, MemoryEntry> = {
      ...state.persisted.kv,
      [cleanKey]: {
        key: cleanKey,
        title: cleanTitle,
        body: cleanBody,
        updatedAt: new Date().toISOString(),
      },
    };

    const totalChars = JSON.stringify(candidate).length;
    if (totalChars > MAX_TOTAL_KV_CHARS) {
      throw new Error(
        `Memory cap exceeded (${totalChars}/${MAX_TOTAL_KV_CHARS} chars). Shorten body or delete keys.`
      );
    }

    state.persisted.kv = candidate;
    return cleanKey;
  }

  function renderWorkingMemoryBlock(): string {
    const entries = Object.values(state.persisted.kv).filter(
      (e): e is MemoryEntry =>
        !!e && typeof e.key === "string" && typeof e.title === "string" && typeof e.body === "string"
    );
    if (entries.length === 0) {
      return "<working_memory status=\"empty\" />";
    }
    const items = entries
      .map(
        (e) =>
          `  <note key="${e.key.replace(/"/g, "'")}" title="${e.title.replace(/"/g, "'")}">\n    ${scrubContextTags(e.body)}\n  </note>`
      )
      .join("\n");
    return `<working_memory count="${entries.length}">\n${items}\n</working_memory>`;
  }

  // --- Context Cut Mechanism (replaces pi's compaction entirely) ---
  // Serialize a message to matchable text — mirrors the branch serializer,
  // so samples taken at cut time match the projected context messages.
  function messageSample(m: any): string {
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((b: any) => {
          if (typeof b?.text === "string") return b.text;
          if (typeof b?.thinking === "string") return b.thinking;
          if (b?.type === "toolCall")
            return JSON.stringify({ name: b.name, arguments: b.arguments });
          if (b?.type === "image") return "[image]";
          return JSON.stringify(b ?? "");
        })
        .join("\n");
    }
    if (typeof m.output === "string") return `${m.command ?? ""}\n${m.output}`;
    if (typeof m.summary === "string") return m.summary;
    return "";
  }

  // The branch's last context-visible message — used to validate that the
  // stored cut boundary still lines up with the transcript at elision time.
  // A branch entry as the context-visible message pi projects from it (role + text), or null.
  function entryView(e: any): { role: string; text: string; images: number } | null {
    if (!e || typeof e !== "object") return null;
    if (e.type === "message" && e.message) {
      if (e.message.role === "system") return null;
      return { role: e.message.role, text: messageSample(e.message), images: imageCount(e.message.content) };
    }
    if (e.type === "custom_message") return { role: "custom", text: messageSample({ content: e.content ?? [] }), images: imageCount(e.content) };
    if (e.type === "branch_summary") return { role: "branchSummary", text: String(e.summary ?? ""), images: 0 };
    if (e.type === "compaction") return { role: "compactionSummary", text: String(e.summary ?? ""), images: 0 };
    return null;
  }

  function anchorOfBranch(branch: any[]): { role: string; sample: string } | null {
    for (let i = branch.length - 1; i >= 0; i--) {
      const v = entryView(branch[i]);
      if (v) return { role: v.role, sample: v.text.slice(-200) };
    }
    return null;
  }

  // Token estimates use pi's own rule of thumb (chars / 4, images ~1200 tokens) so they
  // compose with pi's usage figures. Only ever used for the small post-cut tail and the
  // checkpoint, where the error is a few hundred tokens.
  const IMAGE_TOKENS = 1200;
  function imageCount(content: any): number {
    return Array.isArray(content) ? content.filter((b: any) => b?.type === "image").length : 0;
  }
  function estimateTextTokens(text: string, images = 0): number {
    return Math.ceil(text.length / 4) + images * IMAGE_TOKENS;
  }
  function estimateMessageTokens(m: any): number {
    if (!m) return 0;
    if (m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")) return 0; // never sent
    return estimateTextTokens(messageSample(m), imageCount(m.content));
  }
  function estimateMessagesTokens(ms: any[]): number {
    let n = 0;
    for (const m of ms) n += estimateMessageTokens(m);
    return n;
  }

  function checkpointMessage(cut: CutCheckpoint) {
    return { role: "compactionSummary", summary: cut.checkpoint, timestamp: Date.now() };
  }

  // --- Context Budget Accounting ---
  // The post-compact floor for the current checkpoint: the measured system+tools head plus
  // this checkpoint's size. Equals cacheFloorTokens once it was measured for this cut.
  function currentFloor(): number {
    const p = state.persisted;
    const cut = p.cut;
    // No active cut (never cut, or dropped because the boundary stopped matching): the request
    // carries no checkpoint, so strip the one baked into the last measurement.
    const head = Math.max(0, p.cacheFloorTokens - p.floorCheckpointTokens);
    if (!cut) return head;
    return head + estimateTextTokens(cut.checkpoint);
  }
  // Context size while pi's figure is stale: pi only trusts the last response's usage, and
  // a waypoint cut is invisible to it — until a response to an elided request arrives, pi
  // still reports the pre-cut size. Estimate what the next request will actually carry.
  function postCutEstimate(ctx: ExtensionContext): number | null {
    const cut = state.persisted.cut;
    if (!cut || !state.persisted.usageStaleSinceCut) return null;
    const projected = projectedMessages(ctx);
    if (projected) {
      if (projected.length < cut.prefixCount) return null;
      let tail = 0;
      for (const m of projected.slice(cut.prefixCount)) {
        if (m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")) continue;
        tail += estimateTextTokens(messageSample(m), imageCount(m.content));
      }
      return currentFloor() + tail;
    }
    const branch: any[] = ctx.sessionManager?.getBranch?.() ?? [];
    const visible = branch.filter(isVisibleEntry);
    if (visible.length < cut.prefixCount) return null; // boundary no longer lines up: pi's figure is the truth
    let tail = 0;
    for (const e of visible.slice(cut.prefixCount)) {
      const v = entryView(e);
      if (!v) continue;
      if (v.role === "assistant" && (e.message?.stopReason === "aborted" || e.message?.stopReason === "error")) continue;
      tail += estimateTextTokens(v.text, v.images);
    }
    return currentFloor() + tail;
  }

  function getBudgetMetrics(ctx: ExtensionContext) {
    const usage = ctx.getContextUsage?.();
    const physicalWindow = windowNow(ctx);
    const budgetCeiling = ceilingOf(physicalWindow, state.persisted);
    const floor = currentFloor();
    // After a pi compaction pi reports tokens: null until the next response. Zero would hide
    // the prefix, so the post-compact floor (system + tools + checkpoint) stands in for it.
    const piTokens = usage?.tokens ?? floor;
    const estimate = postCutEstimate(ctx);
    // Never above pi's own figure: elision only ever shrinks a request.
    const tokens = estimate !== null ? Math.min(piTokens, estimate) : piTokens;
    // Floor, not round: 99.6% must not display as 100% and trip the 100% grace/lock logic early.
    const budgetPercent =
      budgetCeiling > 0 ? Math.floor((tokens / budgetCeiling) * 100) : 0;

    const history = Math.max(0, tokens - floor);
    return {
      tokens,
      physicalWindow,
      budgetCeiling,
      budgetPercent,
      floorTokens: floor,
      historyTokens: history,
    };
  }

  // Pressure gate: is the current prefix meaningfully larger than the smallest
  // prefix this session can have (post-compact floor + margin)?
  function overReclaimGate(ctx: ExtensionContext): boolean {
    const gate = Math.max(PRESSURE_ABS_TOKENS, currentFloor() + RECLAIM_MARGIN_TOKENS);
    return getBudgetMetrics(ctx).tokens >= gate;
  }

  function updateFooterStatus(ctx: ExtensionContext): void {
    if (!state.persisted.enabled) {
      ctx.ui?.setStatus?.("waypoint", undefined);
      return;
    }
    const { tokens, budgetCeiling, budgetPercent, floorTokens, historyTokens } = getBudgetMetrics(ctx);
    const deferredMs = state.persisted.wakeDeferredUntil - Date.now();
    const wakeTag =
      deferredMs > 0
        ? ` ⏸${Math.ceil(deferredMs / 60_000)}m`
        : state.persisted.keepAwakeMinutes > 0
          ? ` ⏰${state.persisted.keepAwakeMinutes}m`
          : "";
    const kvCount = Object.keys(state.persisted.kv).length;
    const graceTag =
      state.persisted.overBudgetTurns > 0
        ? ` [GRACE ${state.persisted.overBudgetTurns}/${state.persisted.graceTurns}]`
        : "";
    ctx.ui?.setStatus?.(
      "waypoint",
      `CTX: ${budgetPercent}% (${Math.round(tokens / 1000)}k/${Math.round(budgetCeiling / 1000)}k, ~${Math.round(historyTokens / 1000)}k history + ${Math.round(floorTokens / 1000)}k floor)${graceTag} | KV: ${kvCount}/${MAX_KV_ENTRIES}${wakeTag}`
    );
  }

  // --- Goal Setup (explicit opt-in only) ---
  // `/waypoint on here` seeds the goal from the branch and, interactively,
  // lets the user keep / edit / skip it. In headless mode the seed is kept
  // silently. "skip" leaves no goal at all; nothing re-seeds it later.
  const truncateMid = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

  async function setupGoalOnEnable(
    ctx: ExtensionContext,
    option: string | undefined
  ): Promise<{ pin: PinnedContext | null; note: string }> {
    if (state.persisted.pinnedContext) {
      const p = state.persisted.pinnedContext;
      state.persisted.goalSeedRequested = false;
      const desc = p.text.trim() ? `kept (${p.source}, ${p.text.length} chars)` : "cleared";
      return { pin: p, note: `Goal ${desc}.` };
    }
    const seed = extractPinSeed(ctx, state.persisted.minPinnedTurns ?? 1);
    if (!seed.text.trim()) {
      // Empty branch: the explicit opt-in stays pending until a later checkpoint.
      return { pin: null, note: "" };
    }
    state.persisted.pinnedContext = {
      text: scrubContextTags(seed.text),
      source: "seed",
      updatedAt: new Date().toISOString(),
    };
    state.persisted.goalSeedRequested = false;

    const seedLabel = option === "here" ? "this turn" : "turn 1";
    const preview = truncateMid(seed.text.trim(), 400);
    try {
      const choice = await ctx.ui?.select?.(
        `Session goal (seeded from ${seedLabel}) — keep it, edit it, or skip it?\n\n${preview}`,
        ["keep", "edit", "skip"]
      );
      if (choice === "edit") {
        const edited = await ctx.ui?.input?.(
          "Session goal (replaces the seeded text)",
          state.persisted.pinnedContext.text
        );
        if (edited && edited.trim()) {
          state.persisted.pinnedContext = {
            text: scrubContextTags(edited.trim()).slice(0, MAX_PIN_CHARS),
            source: "user",
            updatedAt: new Date().toISOString(),
          };
          state.persisted.goalSeedRequested = false;
          return { pin: state.persisted.pinnedContext, note: "Goal set to your edited text." };
        }
        state.persisted.goalSeedRequested = false;
        return { pin: state.persisted.pinnedContext, note: "Goal kept (empty edit ignored)." };
      }
      if (choice === "skip") {
        state.persisted.pinnedContext = null;
        state.persisted.goalSeedRequested = false;
        return {
          pin: null,
          note: "No goal pinned — checkpoints will omit it. Set one any time with /waypoint goal set.",
        };
      }
      // "keep", or no UI / headless → keep the seed
      return { pin: state.persisted.pinnedContext, note: `Goal seeded from ${seedLabel}. /waypoint goal show to view, goal set to change.` };
    } catch {
      return { pin: state.persisted.pinnedContext, note: `Goal seeded from ${seedLabel}. /waypoint goal show to view, goal set to change.` };
    }
  }

  // --- Pinned Context (the original mandate, re-baked into every compaction) ---
  // The goal is a persisted document in .pi/memory/<session>.json, not a re-extraction
  // from the branch. It is set explicitly at enable time (or seeded lazily at the
  // first checkpoint — from the session root by default, from the `on here` anchor,
  // falling back to the root when the anchor no longer lies on the branch). It is
  // re-injected verbatim into every waypoint checkpoint. Rewriting it requires
  // an explicit user action (`/waypoint goal set|clear|reset|here`) or a
  // `goal_set` tool call approved by the user — the floor cannot be edited away
  // silently. `minPinnedTurns` is the seed floor only; it does not override a
  // deliberately cleared or rewritten goal.

  // Agent/user content containing tag-looking sequences must not forge the
  // checkpoint structure (<pinned_context>…</pinned_context> etc.). Strip the
  // leading angle bracket from any closing/opening tag the checkpoint uses.
  function scrubContextTags(text: string): string {
    return text.replace(
      /<(\/?)(pinned_context|working_memory|compaction_summary|note|idle_compaction_notice|keep_awake_tick|force_compact|goal_set_request|waypoint_resume|waypoint_compaction_failed|settle_compact_poke)\b/gi,
      "[$1$2"
    );
  }

  function errMsg(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  function extractPinSeed(
    ctx: ExtensionContext,
    keepFirstTurns: number
  ): { text: string; fellBack: boolean } {
    const minFloor = state.persisted.minPinnedTurns ?? 1;
    const raw = Number(keepFirstTurns);
    const requested = Number.isFinite(raw) ? raw : 1;
    const clamped = Math.max(
      minFloor,
      Math.min(MAX_PINNED_TURNS, requested)
    );

    const branch = ctx.sessionManager?.getBranch?.() ?? [];

    const capture = (anchor: string | null): string => {
      const captured: string[] = [];
      let userTurnsSeen = 0;
      let passedAnchor = !anchor;

      for (const entry of branch) {
        if (!passedAnchor) {
          if ((entry as any).id === anchor) passedAnchor = true;
          else continue;
        }

        if (entry.type !== "message" || !entry.message) continue;
        const role = entry.message.role;
        if (role !== "user" && role !== "assistant") continue;

        if (role === "user") {
          userTurnsSeen++;
          if (userTurnsSeen > clamped) break;
        }

        const rawContent =
          typeof entry.message.content === "string"
            ? entry.message.content
            : Array.isArray(entry.message.content)
              ? entry.message.content
                  .filter((b: any) => b.type === "text")
                  .map((b: any) => b.text)
                  .join("\n")
              : "";

        if (rawContent.trim()) {
          const snippet =
            rawContent.length > MAX_ORIGIN_TURN_CHARS
              ? `${rawContent.slice(0, MAX_ORIGIN_TURN_CHARS)}...[truncated]`
              : rawContent;
          captured.push(`[Pinned Turn ${userTurnsSeen} - ${role.toUpperCase()}]:\n${snippet}`);
        }
      }

      return captured.join("\n\n");
    };

    const anchored = capture(state.persisted.anchorEntryId);
    // A dead/absent anchor must never persist a silently empty pin.
    if (anchored.trim() || !state.persisted.anchorEntryId) {
      return { text: anchored.slice(0, MAX_PIN_CHARS), fellBack: false };
    }
    const text = capture(null);
    return { text: text.slice(0, MAX_PIN_CHARS), fellBack: true };
  }

  function ensurePinnedContext(ctx: ExtensionContext, keepFirstTurns = 1): PinnedContext | null {
    if (state.persisted.pinnedContext) return state.persisted.pinnedContext;
    if (!state.persisted.goalSeedRequested) return null;
    const seed = extractPinSeed(ctx, keepFirstTurns);
    if (seed.fellBack) {
      ctx.ui?.notify?.(
        "Pin seed: the anchor no longer resolves on this branch — seeded from the session root instead.",
        "warning"
      );
    }
    const pinnedContext: PinnedContext = {
      text: scrubContextTags(seed.text),
      source: "seed",
      updatedAt: new Date().toISOString(),
    };
    state.persisted.pinnedContext = pinnedContext;
    state.persisted.goalSeedRequested = false;
    saveState(ctx);
    syncToolVisibility();
    return pinnedContext;
  }

  function renderPinnedContextBlock(ctx: ExtensionContext, keepFirstTurns: number): string {
    const pin = ensurePinnedContext(ctx, keepFirstTurns);
    if (!pin) return "";
    if (!pin.text.trim()) {
      return `<pinned_context status="empty" source="${pin.source}" />\n\n`;
    }
    return `<pinned_context source="${pin.source}" updated="${pin.updatedAt}">\n${pin.text}\n</pinned_context>\n\n`;
  }

  function setPinnedContext(text: string, source: "user" | "agent"): void {
    state.persisted.pinnedContext = {
      text: scrubContextTags(text).slice(0, MAX_PIN_CHARS),
      source,
      updatedAt: new Date().toISOString(),
    };
  }

  function latestUserMessageText(ctx: ExtensionContext): string | null {
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const lastUserEntry = [...branch]
      .reverse()
      .find((e: any) => e.type === "message" && e.message?.role === "user");
    const content = (lastUserEntry as any)?.message?.content;
    if (!content) return null;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((b: any) => b.type === "text")
              .map((b: any) => b.text)
              .join("\n")
          : "";
    return text.trim() ? text : null;
  }

  // --- Trigger Compaction Execution ---
  // Render the checkpoint block. Degrades per-block: a broken renderer costs
  // a tagged note in the checkpoint, never the whole cut.
  function renderCheckpoint(
    ctx: ExtensionContext,
    job: PendingCompaction
  ): { checkpoint: string; kvKeys: string[]; degraded: boolean } {
    const problems: string[] = [];

    let originBlock = "";
    try {
      originBlock = renderPinnedContextBlock(ctx, job.keepFirstTurns);
    } catch (e) {
      problems.push(`pinned context failed to render: ${errMsg(e)}`);
    }

    let memoryBlock = "";
    try {
      memoryBlock = renderWorkingMemoryBlock();
    } catch (e) {
      problems.push(`working memory failed to render: ${errMsg(e)}`);
    }

    let kvKeys: string[] = [];
    try {
      kvKeys = Object.keys(state.persisted.kv);
    } catch {
      kvKeys = [];
    }

    const problemNote = problems.length
      ? `\n[waypoint: checkpoint DEGRADED — ${problems.join("; ")}]\n`
      : "";
    if (problems.length > 0) {
      ctx.ui?.notify?.(
        `Waypoint checkpoint rendered in degraded mode: ${problems.join("; ")}`,
        "warning"
      );
    }

    const checkpoint =
      `${originBlock}` +
      `${memoryBlock}\n\n` +
      problemNote +
      `<compaction_summary>\n${scrubContextTags(job.summary)}\n</compaction_summary>`;

    return { checkpoint, kvKeys, degraded: problems.length > 0 };
  }

  // --- Proposals: the model proposes a checkpoint, the user decides when it applies ---
  // The cut boundary is the last point where no tool call is left unanswered. A tool call and its
  // result are one unit: a cut between them keeps a result whose call is gone, which providers reject.
  // Mid-turn, the checkpoint's own call is still open, so the boundary falls before its message.
  function isVisibleEntry(e: any): boolean {
    if (!e || typeof e !== "object") return false;
    if (e.type === "message") return e.message?.role !== "system";
    return e.type === "custom_message" || e.type === "branch_summary" || e.type === "compaction";
  }

  // The messages pi sends for this branch: context edits applied (a null replacement removes its
  // target) and compaction projected, each with the id of the entry it came from. Boundaries are
  // counted on this list, the same one the `context` hook receives. Counting raw branch entries
  // drifts by one per removed entry, and every cut recorded after such an edit then fails. Null when
  // pi exposes no projection.
  function projectedWithIds(ctx: ExtensionContext): { messages: any[]; ids: string[] } | null {
    try {
      const sm: any = ctx.sessionManager;
      if (typeof sm?.buildSessionProjection !== "function") return null;
      const entries = sm.buildSessionProjection()?.entries;
      if (!Array.isArray(entries)) return null;
      const messages: any[] = [];
      const ids: string[] = [];
      for (const entry of entries) {
        const id = String(entry?.sourceEntry?.id ?? "");
        for (const m of entry?.messages ?? []) {
          if (m?.role === "system") continue;
          messages.push(m);
          ids.push(id);
        }
      }
      return { messages, ids };
    } catch {
      return null;
    }
  }
  function projectedMessages(ctx: ExtensionContext): any[] | null {
    return projectedWithIds(ctx)?.messages ?? null;
  }

  // A cut's boundary still sits on the same message: same role and text, and, when the cut recorded
  // an anchor id, the same source entry. Text alone can match a repeated message after an earlier one
  // is removed; the entry id cannot.
  function boundaryMatches(ctx: ExtensionContext, msgs: any[], b: CutSnapshot): boolean {
    if (!boundaryIntact(msgs, b)) return false;
    if (!b.anchorId) return true;
    const projected = projectedWithIds(ctx);
    if (!projected) return true;
    return projected.ids[b.prefixCount - 1] === b.anchorId;
  }

  // The length of the leading run of messages after which no tool call is still waiting for its result.
  function answeredBoundaryMessages(list: any[]): number {
    const open = new Set<string>();
    let safe = 0;
    list.forEach((m, i) => {
      // A user message means the model is answering that, so an earlier tool call with no result is orphaned.
      if (m?.role === "user") open.clear();
      if (m?.role === "assistant" && Array.isArray(m.content)) {
        for (const b of m.content) if (b?.type === "toolCall" && typeof b.id === "string") open.add(b.id);
      } else if (m?.role === "toolResult" && typeof m.toolCallId === "string") {
        open.delete(m.toolCallId);
      }
      if (open.size === 0) safe = i + 1;
    });
    return safe;
  }

  function anchorOfMessages(list: any[]): { role: string; sample: string } | null {
    const m = list[list.length - 1];
    return m ? { role: m.role, sample: messageSample(m).slice(-200) } : null;
  }

  function answeredBoundary(visible: any[]): number {
    return answeredBoundaryMessages(visible.map((e) => (e?.type === "message" ? e.message : { role: "custom" })));
  }

  function branchSnapshot(ctx: ExtensionContext): CutSnapshot | null {
    const projected = projectedWithIds(ctx);
    if (projected) {
      const prefixCount = answeredBoundaryMessages(projected.messages);
      const anchor = prefixCount > 0 ? anchorOfMessages(projected.messages.slice(0, prefixCount)) : null;
      const anchorId = prefixCount > 0 ? projected.ids[prefixCount - 1] : undefined;
      return anchor ? { prefixCount, anchorRole: anchor.role, anchorSample: anchor.sample, anchorId } : null;
    }
    const branch: any[] = ctx.sessionManager?.getBranch?.() ?? [];
    const visible = branch.filter(isVisibleEntry);
    const prefixCount = answeredBoundary(visible);
    const anchor = prefixCount > 0 ? anchorOfBranch(visible.slice(0, prefixCount)) : null;
    return anchor ? { prefixCount, anchorRole: anchor.role, anchorSample: anchor.sample } : null;
  }

  function proposalList(): Proposal[] {
    return Array.isArray(state.persisted.proposals) ? state.persisted.proposals : [];
  }
  function latestProposal(): Proposal | null {
    const ps = proposalList();
    return ps.length ? ps[ps.length - 1] : null;
  }
  function clearProposals(): void {
    state.persisted.proposals = [];
  }
  function rollupProposalSummary(ps: Proposal[]): string {
    if (ps.length === 1) return ps[0].summary;
    return ps
      .map((p, i) => {
        const head = `### Checkpoint ${i + 1}/${ps.length} (${clockAt(p.proposedAt)}, ${agoOf(p.proposedAt)})`;
        const obj = p.nextObjective ? `\nNext objective: ${p.nextObjective}` : "";
        return `${head}${obj}\n${p.summary.trim()}`;
      })
      .join("\n\n---\n\n");
  }

  function decisionText(ctx: ExtensionContext, p: Proposal): string {
    const { tokens, floorTokens } = getBudgetMetrics(ctx);
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    const ps = proposalList();
    const count = ps.length > 1 ? `${ps.length} checkpoints stacked; latest ` : "";
    return `${count}Checkpoint on standby since ${clockAt(p.proposedAt)} (${agoOf(p.proposedAt)}). Prefix ${k(tokens)}, post-compact floor ${k(floorTokens)}, reclaimable ~${k(Math.max(0, tokens - floorTokens))}. It applies on its own if the cache goes cold before a turn (late first token → compact and retry); nothing to do. Optional: /waypoint checkpoint apply | dismiss.`;
  }

  function propose(
    ctx: ExtensionContext,
    job: PendingCompaction,
    applyOnProposal: boolean,
    mode: "extend" | "supersede" = "extend",
  ): void {
    const { tokens, floorTokens } = getBudgetMetrics(ctx);
    const p: Proposal = {
      ...job,
      snapshot: branchSnapshot(ctx) ?? undefined,
      proposedAt: new Date().toISOString(),
      tokensAtProposal: tokens,
      floorAtProposal: floorTokens,
      applyOnProposal,
      announced: false,
    };
    const existing = proposalList();
    state.persisted.proposals = mode === "extend" ? [...existing, p] : [p];
    saveState(ctx);
    updateFooterStatus(ctx);
  }

  // Does a cut boundary line up with this transcript? The last message it covers must sit at
  // the same position with the same role and text: anything else means the history changed under it.
  function boundaryIntact(msgs: any[], b: CutSnapshot): boolean {
    const last = b.prefixCount > 0 ? msgs[b.prefixCount - 1] : undefined;
    return b.prefixCount > 0 && msgs.length >= b.prefixCount && !!last && last.role === b.anchorRole && messageSample(last).endsWith(b.anchorSample);
  }

  // Apply the proposals NOW as one rolled-up cut: record the cut boundary and let the `context`
  // hook do the elision from here on. One synchronous step, so there is no queued state to persist.
  // With `body` (the outgoing transcript), the boundary is checked first and a mismatch changes
  // nothing but the proposals, which can never apply on this transcript. Returns the new cut, or null.
  // No pi compaction entry is written: the transcript file stays whole; only the window shrinks.
  function applyProposals(ctx: ExtensionContext, opts: { deliver: boolean; body?: any[] }): CutCheckpoint | null {
    const ps = proposalList();
    if (!ps.length) return null;
    const latest = ps[ps.length - 1];
    if (state.persisted.cut && latest.snapshot && latest.snapshot.prefixCount < state.persisted.cut.prefixCount) {
      // Latest proposal predates the already-applied cut: it would lose history.
      clearProposals();
      saveState(ctx);
      ctx.ui?.notify?.("Proposed checkpoint predates the one already applied, so it was dropped.", "warning");
      return null;
    }
    const job: PendingCompaction = {
      summary: rollupProposalSummary(ps),
      keepFirstTurns: latest.keepFirstTurns,
      continueAfter: latest.continueAfter,
      ...(latest.nextObjective ? { nextObjective: latest.nextObjective } : {}),
    };
    const snap = latest.snapshot ?? branchSnapshot(ctx);
    clearProposals();
    if (!snap) {
      // Nothing to cut — an empty history. Drop the checkpoint and move on.
      saveState(ctx);
      updateFooterStatus(ctx);
      ctx.ui?.notify?.("Self-compaction: history is empty — nothing to cut.", "info");
      return null;
    }
    if (opts.body && !boundaryMatches(ctx, opts.body, snap)) {
      saveState(ctx);
      updateFooterStatus(ctx);
      ctx.ui?.notify?.("waypoint: the checkpoint boundary no longer matches the transcript; the checkpoint was dropped and the history is sent in full.", "warning");
      return null;
    }
    return commitCut(ctx, job, snap, { deliver: opts.deliver });
  }

  // Record a cut and render its checkpoint. Shared by agent checkpoints and the emergency cut.
  // No pi compaction entry is written: the transcript file stays whole; only the window shrinks.
  function commitCut(
    ctx: ExtensionContext,
    job: PendingCompaction,
    snap: CutSnapshot,
    opts: { deliver: boolean },
  ): CutCheckpoint {
    const { checkpoint, kvKeys, degraded } = renderCheckpoint(ctx, job);
    const createdAt = new Date().toISOString();
    const cut: CutCheckpoint = { checkpoint, prefixCount: snap.prefixCount, anchorRole: snap.anchorRole, anchorSample: snap.anchorSample, anchorId: snap.anchorId, createdAt };
    state.persisted.cut = cut;
    state.persisted.overBudgetTurns = 0;
    state.persisted.settleCompacted = true;
    state.persisted.usageStaleSinceCut = true; // pi's usage is pre-cut until a response to an elided request
    state.lastActiveAt = Date.now();

    try {
      (pi as any).appendEntry?.(CHECKPOINT_ENTRY, {
        createdAt,
        continueAfter: job.continueAfter,
        keepFirstTurns: job.keepFirstTurns,
        nextObjective: job.nextObjective ?? null,
        kvKeys,
        degraded,
        checkpointChars: checkpoint.length,
      });
    } catch {
      // Audit marker only — elision lives in .pi/memory, not the session file.
    }

    saveState(ctx);
    updateFooterStatus(ctx);
    if (!opts.deliver) return cut; // applied in the middle of a turn: the turn itself carries on

    if (job.continueAfter) {
      const resumeText =
        `<waypoint_resume>\n` +
        `Context checkpoint complete. Working memory and summary are loaded in your checkpoint.\n` +
        `Next objective: ${job.nextObjective || "Continue executing your plan from the checkpoint summary."}\n` +
        `</waypoint_resume>`;
      pi.sendUserMessage(resumeText, { deliverAs: "steer" });
    } else {
      ctx.ui?.notify?.("Self-compaction complete (agent paused).", "info");
    }
    return cut;
  }

  const EMERGENCY_RECAP_CHARS = 2000;
  // Deterministic fallback when the context is at the model's limit and no usable agent
  // checkpoint exists. Keeps the goal, working memory and latest exchange; drops the rest.
  function emergencySummary(body: any[]): string {
    const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
    const lastUser = [...body].reverse().find((m) => m?.role === "user");
    const lastAssistant = [...body]
      .reverse()
      .find((m) => m?.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted");
    const parts = [
      "[Automatic emergency checkpoint] The context reached the model's limit with no usable agent-written checkpoint on standby. Earlier history was elided to keep the session alive; rely on the session goal and working memory below, and re-read files if needed.",
    ];
    const userText = lastUser ? messageSample(lastUser).trim() : "";
    if (userText) parts.push(`Most recent user request:\n${clip(userText, EMERGENCY_RECAP_CHARS)}`);
    const assistantText = lastAssistant ? messageSample(lastAssistant).trim() : "";
    if (assistantText) parts.push(`Most recent assistant message:\n${clip(assistantText, EMERGENCY_RECAP_CHARS)}`);
    return parts.join("\n\n");
  }

  function snapshotOfMessages(body: any[]): CutSnapshot | null {
    const prefixCount = answeredBoundaryMessages(body);
    if (prefixCount <= 0) return null;
    const anchor = anchorOfMessages(body.slice(0, prefixCount));
    return anchor ? { prefixCount, anchorRole: anchor.role, anchorSample: anchor.sample } : null;
  }

  function applyEmergencyCut(ctx: ExtensionContext, body: any[]): CutCheckpoint | null {
    const snap = snapshotOfMessages(body);
    if (!snap) return null;
    clearProposals();
    const job: PendingCompaction = {
      summary: emergencySummary(body),
      keepFirstTurns: 1,
      continueAfter: false,
    };
    const cut = commitCut(ctx, job, snap, { deliver: false });
    ctx.ui?.notify?.(
      "waypoint: context reached the model's limit with no usable checkpoint — emergency-compacted from the goal, working memory and latest messages.",
      "warning",
    );
    return cut;
  }

  // --- Cold-cache detection: TTFT watch on real user turns ---
  // If a pending checkpoint exists and the next real user request doesn't produce a
  // first token before the TTFT budget, the cache is likely cold (model reloaded/evicted).
  // We abort, apply the rolled-up checkpoint right away (the cut is recorded, so the
  // `context` hook elides from the next request on), wait for pi to go idle, then resend
  // the same prompt. collapseRetriedPrompts hides the aborted first attempt.
  //
  // The budget is relative to *warm* TTFT: with a warm cache only the new tokens are
  // prefilled, so first token is quick; cold, the whole prefix is re-read. Warm samples
  // are first tokens that beat the current budget; anything slower is not learned from.
  const CACHE_TTFT_FLOOR_MS = 10_000;
  const CACHE_TTFT_CAP_MS = 60_000;
  const WARM_TTFT_FACTOR = 3;
  const REPLAY_POLL_MS = 50;
  const REPLAY_MAX_WAIT_MS = 5_000;
  const WATCHED_POKE = /^\s*<keep_awake_tick[\s>]/; // wake ticks carry the full prefix too
  function cacheTimeoutMs(): number {
    const warm = state.warmTtftMs;
    if (!(warm && warm > 0)) return CACHE_TTFT_FLOOR_MS;
    return Math.min(CACHE_TTFT_CAP_MS, Math.max(CACHE_TTFT_FLOOR_MS, Math.ceil(warm * WARM_TTFT_FACTOR)));
  }
  function clearRequestWatch(): void {
    if (state.requestWatchTimer !== null) clearTimeout(state.requestWatchTimer);
    state.requestWatchTimer = null;
    state.requestWatchArmed = false;
    state.requestStartedAt = null;
  }
  function noteWarmTtft(durationMs: number): void {
    if (!(durationMs > 0) || durationMs > cacheTimeoutMs()) return; // slower than the budget: not a warm sample
    state.warmTtftMs = state.warmTtftMs ? state.warmTtftMs * 0.7 + durationMs * 0.3 : durationMs;
  }
  function noteFirstToken(_ctx: ExtensionContext): void {
    if (!state.requestWatchArmed) return;
    const started = state.requestStartedAt;
    const measure = state.measureTtft;
    clearRequestWatch();
    state.measureTtft = false;
    state.cacheTimeoutReplay = null;
    if (started && measure) noteWarmTtft(Date.now() - started);
  }
  function clearReplay(): void {
    if (state.replayTimer !== null) clearTimeout(state.replayTimer);
    state.replayTimer = null;
  }
  /** Resend the prompt once the aborted run has wound down; a steer queued into a dying run is lost. */
  function replayWhenIdle(ctx: ExtensionContext, prompt: string, images?: any[]): void {
    clearReplay();
    const deadline = Date.now() + REPLAY_MAX_WAIT_MS;
    const content: any = images?.length ? [{ type: "text", text: prompt }, ...images] : prompt;
    const attempt = () => {
      state.replayTimer = null;
      let idle: boolean | undefined;
      try {
        idle = (ctx as any).isIdle?.();
      } catch {
        return; // stale context: the session is gone
      }
      if (idle === false && Date.now() < deadline) {
        state.replayTimer = setTimeout(attempt, REPLAY_POLL_MS);
        return;
      }
      // Still busy at the deadline means something else started a run: queue behind it.
      const failed = () =>
        ctx.ui?.notify?.("waypoint: could not resend your message after the cold-cache abort; please send it again.", "warning");
      try {
        const r: any = pi.sendUserMessage(content, { deliverAs: idle === false ? "followUp" : "steer" });
        if (r && typeof r.catch === "function") r.catch(failed); // pi's sendUserMessage is async
      } catch {
        failed();
      }
    };
    state.replayTimer = setTimeout(attempt, REPLAY_POLL_MS);
  }
  // --- What the model has already been told: read from the branch, never kept in memory ---
  // A restart, /fork or /tree lands on a branch that carries its own answer, so every path
  // resolves the same way, and each directive reaches the model once, not every turn.
  function branchOf(ctx: ExtensionContext): any[] {
    return ctx.sessionManager?.getBranch?.() ?? [];
  }
  const userTextOf = (e: any): string | null =>
    e?.type === "message" && e.message?.role === "user" ? messageSample(e.message) : null;
  // Visible reply text of an assistant message, ignoring thinking blocks and tool calls.
  function assistantTextOf(m: any): string {
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter((b: any) => (b?.type === "text" || b?.type === undefined) && typeof b?.text === "string")
        .map((b: any) => b.text)
        .join("");
    }
    return "";
  }
  function isNoReplyMessage(m: any): boolean {
    if (!m || m.role !== "assistant") return false;
    if (m.stopReason === "error" || m.stopReason === "aborted") return false;
    if (Array.isArray(m.content) && m.content.some((b: any) => b?.type === "toolCall" || b?.type === "image")) {
      return false;
    }
    return assistantTextOf(m).trim() === "NO_REPLY";
  }
  function firstRealUserText(ctx: ExtensionContext): string | null {
    for (const e of branchOf(ctx)) {
      const t = userTextOf(e);
      if (t !== null && !WAYPOINT_POKE.test(t)) return t;
    }
    return null;
  }
  // Ephemeral one-shot Orca automation runs open with `[Orca sent this automation run.` as the
  // session's first real user prompt. Persistent bot chats that started with a human prompt and
  // later receive an automation message are not treated as one-shot sessions.
  function isOneShotAutomationSession(ctx: ExtensionContext): boolean {
    const firstUser = firstRealUserText(ctx) ?? state.firstUserPrompt;
    return firstUser !== null && ORCA_AUTOMATION_PROMPT.test(firstUser);
  }
  function settledAssistantMessage(ctx: ExtensionContext): any | null {
    if (state.lastAssistantMessage) return state.lastAssistantMessage;
    const tail = sinceLastRealUser(branchOf(ctx).slice(state.turnBranchStart));
    for (let i = tail.length - 1; i >= 0; i--) {
      const e = tail[i];
      if (
        e?.type === "message" &&
        e.message?.role === "assistant" &&
        e.message.stopReason !== "error" &&
        e.message.stopReason !== "aborted"
      ) {
        return e.message;
      }
    }
    return null;
  }
  // Entries since the context last shrank (the latest waypoint cut or pi compaction). Context
  // only grows in between, so "already told at this level" holds until the next shrink.
  function sinceLastShrink(branch: any[]): any[] {
    for (let i = branch.length - 1; i >= 0; i--) {
      const e = branch[i];
      if ((e?.type === "custom" && e.customType === CHECKPOINT_ENTRY) || e?.type === "compaction") return branch.slice(i + 1);
    }
    return branch;
  }
  // Entries since the user last wrote (waypoint's own pokes are not the user writing).
  function sinceLastRealUser(entries: any[]): any[] {
    for (let i = entries.length - 1; i >= 0; i--) {
      const t = userTextOf(entries[i]);
      if (t !== null && !WAYPOINT_POKE.test(t)) return entries.slice(i + 1);
    }
    return entries;
  }

  // Budget directives, ranked. A level is announced only when it is above everything already
  // told since the last shrink: 50% once, 75% once, 100% once, the hard lock once.
  const BUDGET_LEVELS = ["", "notice", "warning", "critical", "lock"] as const;
  type BudgetLevel = Exclude<(typeof BUDGET_LEVELS)[number], "">;
  const rankOfPercent = (pct: number): number => (pct >= 100 ? 3 : pct >= 75 ? 2 : pct >= 50 ? 1 : 0);
  // The tag is always the last block of a tool result: no need to serialise whole outputs.
  const hasCriticalTag = (content: any): boolean =>
    Array.isArray(content) && typeof content.at(-1)?.text === "string" && content.at(-1).text.includes(CRITICAL_TAG);
  function budgetToldRank(ctx: ExtensionContext): number {
    let rank = 0;
    for (const e of sinceLastShrink(branchOf(ctx))) {
      if (e?.type === "custom_message" && e.customType === "waypoint_budget") {
        const d = e.details ?? {};
        const r = BUDGET_LEVELS.indexOf(d.level);
        rank = Math.max(rank, r > 0 ? r : rankOfPercent(Number(d.budgetPercent) || 0));
      } else if (e?.type === "message" && e.message?.role === "toolResult" && hasCriticalTag(e.message.content)) {
        rank = Math.max(rank, 3);
      }
    }
    return rank;
  }

  // The idle pressure nudge goes once per stretch without the user: if it was ignored, asking
  // again every idle interval only re-reads a cold prefix to hear "no".
  function pressureNudgedSinceUser(ctx: ExtensionContext): boolean {
    return sinceLastRealUser(sinceLastShrink(branchOf(ctx))).some((e) => /^\s*<keep_awake_tick pressure="1"/.test(userTextOf(e) ?? ""));
  }

  // `/waypoint checkpoint now` steers a <force_compact> message; the next checkpoint call
  // after it applies at once. Read back from the branch so a restart keeps the request, and a
  // checkpoint result or a new user message after it retires it.
  function forceCompactRequested(ctx: ExtensionContext): boolean {
    const branch = branchOf(ctx);
    for (let i = branch.length - 1; i >= 0; i--) {
      const e = branch[i];
      if (e?.type === "custom" && e.customType === CHECKPOINT_ENTRY) return false;
      if (e?.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "checkpoint") return false;
      const t = userTextOf(e);
      if (t === null) continue;
      if (/^\s*<force_compact[\s>]/.test(t)) return true;
      if (!WAYPOINT_POKE.test(t)) return false;
    }
    return false;
  }

  // "Once" is read from the transcript, not kept in memory: a fork or session switch that
  // no longer holds the notice gets it again, and a restored session never repeats it.
  function coldNoticeInBranch(ctx: ExtensionContext): boolean {
    const branch = branchOf(ctx);
    const tag = "<waypoint_cache_miss>";
    return branch.some((e) => {
      if (e?.type !== "custom_message") return false;
      const c = e.content;
      if (typeof c === "string") return c.includes(tag);
      return Array.isArray(c) && c.some((part: any) => typeof part?.text === "string" && part.text.includes(tag));
    });
  }
  // Whether a custom message carrying `tag` sits since the context last shrank (read from the branch).
  function customMessageSinceShrink(ctx: ExtensionContext, tag: string): boolean {
    return sinceLastShrink(branchOf(ctx)).some((e) => {
      if (e?.type !== "custom_message") return false;
      const c = e.content;
      if (typeof c === "string") return c.includes(tag);
      return Array.isArray(c) && c.some((part: any) => typeof part?.text === "string" && part.text.includes(tag));
    });
  }
  function armRequestWatch(ctx: ExtensionContext, event: any): void {
    clearRequestWatch();
    state.measureTtft = false;
    state.turnReplay = null;
    if (!state.persisted.enabled) return;
    if (!proposalList().length && state.persisted.cut) return; // already compacted: nothing left to apply
    if ((event as any)?.messageType !== "user") return;
    const prompt = typeof (event as any)?.prompt === "string" ? (event as any).prompt : "";
    if (WAYPOINT_POKE.test(prompt) && !WATCHED_POKE.test(prompt)) return;
    const timeoutMs = cacheTimeoutMs();
    state.requestWatchArmed = true;
    // Only a turn with a checkpoint on standby is a fair warm-TTFT sample; full-history turns are slow by nature.
    state.measureTtft = proposalList().length > 0;
    state.requestStartedAt = Date.now();
    const images = Array.isArray((event as any)?.images) ? (event as any).images : undefined;
    state.cacheTimeoutReplay = { prompt, images, messageType: (event as any)?.messageType };
    state.turnReplay = prompt ? { prompt, images } : null; // what an overflow of this run's first request resends
    state.requestWatchTimer = setTimeout(() => {
      const replay = state.cacheTimeoutReplay;
      clearRequestWatch();
      state.measureTtft = false;
      state.cacheTimeoutReplay = null;
      if (!state.persisted.enabled) return;
      if (!proposalList().length) {
        // Nothing on standby to apply, so the slow request runs on. With no checkpoint in
        // place at all, tell the model on its next turn to start keeping checkpoints.
        if (!state.persisted.cut && !coldNoticeInBranch(ctx)) state.coldNoticePending = true;
        return;
      }
      const n = proposalList().length;
      // Flip compaction on now: the cut is recorded before the abort, so the retry
      // (and every request after it) goes out as [system + checkpoint + tail].
      // The boundary is checked against what pi sends now: a cut that cannot match is not applied,
      // and the slow request runs on (a retry would be just as slow).
      if (!applyProposals(ctx, { deliver: false, body: projectedMessages(ctx) ?? undefined })) return;
      ctx.ui?.notify?.(
        `Cache looks cold (no first token in ${Math.round(timeoutMs / 1000)}s). Aborted, applied ${n > 1 ? `${n} rolled-up checkpoints` : "the checkpoint"}, retrying compacted.`,
        "warning"
      );
      (ctx as any).abort?.();
      if (replay?.messageType === "user" && typeof replay.prompt === "string" && replay.prompt) {
        replayWhenIdle(ctx, replay.prompt, replay.images);
      }
    }, timeoutMs);
  }

  // --- Overflow recovery: the server rejected the prompt as larger than its context ---
  // Decided at agent end, because pi may retry the request first. Recovery applies the standby
  // stack and resends the same prompt once on the smaller prefix (the same resend as the cold
  // path). With no checkpoint on standby there is nothing smaller to send, so the model is told
  // once, on its next turn, to checkpoint. A retry that overflows again stops there.
  function recoverFromOverflow(ctx: ExtensionContext, replay: { prompt: string; images?: any[] } | null): void {
    if (state.overflowRetried) {
      state.overflowRetried = false;
      ctx.ui?.notify?.(
        "waypoint: the retried request was rejected as over the server's context size too. Run /waypoint checkpoint now, or start a fresh session.",
        "warning"
      );
      return;
    }
    const hadStanding = proposalList().length > 0;
    const projected = projectedMessages(ctx) ?? state.contextBody ?? undefined;
    let cut = hadStanding ? applyProposals(ctx, { deliver: false, body: projected }) : null;
    // No usable agent checkpoint (or its boundary stopped matching): build an emergency one
    // instead, so an overflow never leaves the session stuck sending the same oversized prompt.
    if (!cut && Array.isArray(projected)) cut = applyEmergencyCut(ctx, projected);
    if (!cut) {
      state.overflowNoticePending = true;
      ctx.ui?.notify?.(
        hadStanding
          ? "waypoint: the server rejected the request as over its context size. The checkpoint on standby could not be applied to the current transcript, so it was dropped. The agent is asked to checkpoint on its next turn."
          : "waypoint: the server rejected the request as over its context size, and no checkpoint was on standby. The agent is asked to checkpoint on its next turn.",
        "warning"
      );
      return;
    }
    if (!replay) {
      ctx.ui?.notify?.("waypoint: the server rejected the request as over its context size. The checkpoint is applied; send your message again.", "warning");
      return;
    }
    state.overflowRetried = true;
    ctx.ui?.notify?.("waypoint: the server rejected the request as over its context size. Applied the checkpoint, resending on the smaller prefix.", "warning");
    replayWhenIdle(ctx, replay.prompt, replay.images);
  }

  // A cold-cache retry resends the user's prompt, so the transcript holds
  // [user X, (waypoint telemetry), assistant(aborted), user X]. pi already drops the
  // aborted reply; drop the first attempt too so the model sees the prompt once and
  // strict chat templates never see two user turns in a row. Only collapses when every
  // message between the two copies is an aborted/errored reply or waypoint telemetry,
  // and at least one aborted/errored reply is there.
  function collapseRetriedPrompts(messages: any[]): any[] {
    let out = messages;
    for (let j = out.length - 1; j > 0; j--) {
      const second = out[j];
      if (second?.role !== "user") continue;
      const text = messageSample(second);
      let i = j - 1;
      let failedReplies = 0;
      while (i >= 0) {
        const m = out[i];
        if (m?.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")) failedReplies++;
        else if (!(m?.role === "custom" && typeof m.customType === "string" && m.customType.startsWith("waypoint_"))) break;
        i--;
      }
      const first = out[i];
      if (i >= 0 && failedReplies > 0 && first?.role === "user" && messageSample(first) === text) {
        out = [...out.slice(0, i), ...out.slice(j)];
        j = i + 1; // keep scanning before the collapsed copy
      }
    }
    return out;
  }

  function noteElidedRequest(cut: CutCheckpoint, tail: any[]): void {
    state.lastSentCutAt = cut.createdAt;
    state.lastSentTailTokens = estimateMessagesTokens(tail);
  }

  // Self-calibrating floor. The first successful response to a request elided by the
  // current cut reports the real prompt size: system + tools + checkpoint + post-cut tail.
  // Subtracting the (small, estimated) tail leaves the floor. Until then pi's usage is
  // stale and postCutEstimate stands in for it.
  function measureFloorFrom(ctx: ExtensionContext, msg: any): void {
    const cut = state.persisted.cut;
    if (!cut || !state.persisted.usageStaleSinceCut) return;
    if (state.lastSentCutAt !== cut.createdAt) return; // that response was to an unelided request
    const prompt = promptTokensOf(msg?.usage);
    if (!(prompt > 0)) return;
    const checkpointTokens = estimateTextTokens(cut.checkpoint);
    state.persisted.cacheFloorTokens = Math.max(checkpointTokens, prompt - state.lastSentTailTokens);
    state.persisted.floorCheckpointTokens = checkpointTokens;
    state.persisted.usageStaleSinceCut = false;
    if (state.persisted.enabled) saveState(ctx);
  }
  const promptTokensOf = (u: any): number => (Number(u?.input) || 0) + (Number(u?.cacheRead) || 0) + (Number(u?.cacheWrite) || 0);

  // Apply pending checkpoints to the request about to go out. Pending checkpoints are rolled
  // into one summary; the latest snapshot defines the cut boundary. Returns messages to send.
  function cutForRequest(ctx: ExtensionContext, messages: any[], emergency = false): { messages: any[]; rolledUp: number } | undefined {
    const body = state.contextBody;
    if (!Array.isArray(body)) {
      ctx.ui?.notify?.("waypoint: cannot apply the checkpoint before this turn (no transcript captured); it stays proposed.", "warning");
      return undefined;
    }
    const rolledUp = proposalList().length;
    let cut = rolledUp ? applyProposals(ctx, { deliver: false, body }) : null;
    if (!cut && emergency) cut = applyEmergencyCut(ctx, body);
    if (!cut) return undefined; // nothing changed but the proposals: the cut, grace count and floor stand
    const head = messages[0]?.role === "system" ? [messages[0]] : [];
    const tail = collapseRetriedPrompts(body.slice(cut.prefixCount));
    noteElidedRequest(cut, tail);
    return { messages: [...head, checkpointMessage(cut), ...tail], rolledUp };
  }

  // --- Background Watchdog (idle nudge + opt-in Keep-Awake) ---
  // Default: one self-compact nudge after 45m idle when the prefix is worth
  // reclaiming. The repeating keep-awake cron is opt-in, so Orca bots keep
  // their own wake events in charge of ordinary idle activity.
  function ensureGlobalWatchdog(): void {
    const g = globalThis as any;
    if (g[GLOBAL_TIMER_KEY]) {
      clearInterval(g[GLOBAL_TIMER_KEY]);
      delete g[GLOBAL_TIMER_KEY];
    }
    if (!state.persisted.enabled || !wakeActive()) return;

    g[GLOBAL_TIMER_KEY] = setInterval(() => {
      try {
        const ctx = state.latestCtx;
        if (
          !ctx ||
          !state.persisted.enabled ||
          !wakeActive() ||
          state.isBusy
        ) {
          return;
        }

        // A deferral suppresses the routine wakes. Safe by construction: wake_defer
        // auto-shrinks a large prefix at call time, so a sleeping prefix is at or
        // below the reclaim gate — any cache eviction while asleep is a cheap re-read.
        if (Date.now() < state.persisted.wakeDeferredUntil) {
          return;
        }

        const idleMs = Date.now() - state.lastActiveAt;
        const { tokens, budgetPercent, floorTokens, historyTokens } = getBudgetMetrics(ctx);
        // A pending checkpoint already stages the shrink: asking for another one would
        // re-read the whole uncompacted prefix just to checkpoint again.
        const staged = proposalList().length > 0;
        // Asked once since the user last wrote: an ignored nudge is not repeated every interval.
        const pressure = !staged && overReclaimGate(ctx) && !pressureNudgedSinceUser(ctx);

        // Two lean message shapes; the pressure one turns the (likely already
        // happened) eviction into a planned shrink: compact, then rest.
        const pressureMsg =
          `<keep_awake_tick pressure="1" tokens_k="${Math.round(tokens / 1000)}" floor_k="${Math.round(floorTokens / 1000)}" history_k="${Math.round(historyTokens / 1000)}">\n` +
          `Prefix is above the post-compact floor — assume your KV cache is evicted. Save your state with checkpoint(continueAfter: false) (standby; leave applyNow unset), then wake_defer if still waiting: the prefix is compacted when the deferral needs it.\n` +
          `</keep_awake_tick>`;
        const warmMsg =
          `<keep_awake_tick budget="${budgetPercent}%">\n` +
          `Idle ${state.persisted.keepAwakeMinutes || state.persisted.idleCompactMinutes}m. Check <working_memory>; act only if something changed.\n` +
          `</keep_awake_tick>`;

        // Mode 1: Keep-Awake Cron. Still fires with a checkpoint pending (the user asked
        // for regular wakes); the tick is TTFT-watched like a user turn, so a cold one is
        // aborted and retried on the compacted prefix.
        if (state.persisted.keepAwakeMinutes > 0) {
          if (idleMs >= state.persisted.keepAwakeMinutes * 60_000) {
            state.lastActiveAt = Date.now();
            pi.sendUserMessage(pressure ? pressureMsg : warmMsg, {
              deliverAs: "steer",
            });
          }
          return;
        }

        // Mode 2: Idle shrink notice (only when keep-awake is off): fires once
        // per idle streak when the prefix is worth reclaiming.
        if (
          !staged &&
          state.persisted.idleCompactMinutes > 0 &&
          !(state.persisted.settleCompact && state.persisted.settleCompacted) &&
          idleMs >= state.persisted.idleCompactMinutes * 60_000 &&
          pressure
        ) {
          state.lastActiveAt = Date.now();
          pi.sendUserMessage(pressureMsg, { deliverAs: "steer" });
        }
      } catch {
        // Ignore stale context errors across reloads
      }
    }, 15_000);
  }

  // --- Register Tools ---
  // Tool parameters are plain JSON Schema (what TypeBox emits) so this file also
  // loads under bare node — see extensions/waypoint.test.mjs.
  pi.registerTool({
    name: "memory_store",
    label: "Working Memory Store",
    description:
      "Manage persistent key-value notes (key, title, body) that survive across all compactions. Keep entries concise. Disabled by default for Orca bots.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["upsert", "delete", "search", "list"],
        },
        key: { type: "string", description: `Unique slug key (max ${MAX_KEY_LEN} chars)` },
        title: { type: "string", description: `Short searchable header (max ${MAX_TITLE_LEN} chars)` },
        body: { type: "string", description: `Compact note content (max ${MAX_BODY_LEN} chars)` },
        query: { type: "string", description: "Search substring for 'search' action" },
      },
      required: ["action"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!state.persisted.enabled) {
        return {
          content: [{ type: "text", text: "Waypoint is disabled for this session." }],
          details: {},
        };
      }
      if (!state.persisted.memoryStore) {
        return {
          content: [{ type: "text", text: "Waypoint memory_store is disabled for this session (Orca bots use their own memory system)." }],
          details: {},
        };
      }

      const entries = Object.values(state.persisted.kv);

      if (params.action === "list") {
        const listText =
          entries.length === 0
            ? "Working memory is empty."
            : entries
                .map((e) => `- [${e.key}] ${e.title} (${e.body.length} chars)`)
                .join("\n");
        return { content: [{ type: "text", text: listText }], details: {} };
      }

      if (params.action === "search") {
        const q = (params.query || "").toLowerCase();
        const matches = entries.filter(
          (e) =>
            e.key.toLowerCase().includes(q) ||
            e.title.toLowerCase().includes(q) ||
            e.body.toLowerCase().includes(q)
        );
        const text =
          matches.length === 0
            ? `No memory notes matched "${params.query}".`
            : matches
                .map((e) => `[${e.key}] ${e.title}:\n${e.body}`)
                .join("\n\n");
        return { content: [{ type: "text", text }], details: {} };
      }

      if (params.action === "delete") {
        if (!params.key || !state.persisted.kv[params.key]) {
          return {
            content: [{ type: "text", text: `Key "${params.key ?? ""}" not found.` }],
            details: {},
          };
        }
        delete state.persisted.kv[params.key];
        saveState(ctx);
        updateFooterStatus(ctx);
        return {
          content: [{ type: "text", text: `Deleted memory key "${params.key}".` }],
          details: {},
        };
      }

      // action === "upsert"
      if (!params.key || !params.title || params.body === undefined) {
        return {
          content: [
            {
              type: "text",
              text: "Error: 'upsert' requires key, title, and body.",
            },
          ],
          details: {},
        };
      }

      try {
        const savedKey = upsertMemoryEntry(params.key, params.title, params.body);
        saveState(ctx);
        updateFooterStatus(ctx);
        return {
          content: [
            {
              type: "text",
              text: `Saved [${savedKey}] (${Object.keys(state.persisted.kv).length}/${MAX_KV_ENTRIES} slots used).`,
            },
          ],
          details: {},
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Memory error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          details: {},
        };
      }
    },
  });

  pi.registerTool({
    name: "checkpoint",
    label: "Self Compact Context",
    description:
      "Cut your window down to your own structured summary, the session goal (the standing mandate, re-baked verbatim), and persistent KV working memory. The transcript file is untouched — earlier turns stay visible to the user; only your window shrinks.",
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description:
            "Checkpoint summary of completed work, active file paths, architecture decisions, and remaining tasks. Everything before this point is wiped when it applies, so together with any still-pending checkpoints it extends, it must hold everything needed to continue (an already-applied checkpoint is replaced, so carry forward what still matters from it).",
        },
        keepFirstTurns: {
          type: "number",
          description: `Number of turns to seed the goal from when none exists yet (1-${MAX_PINNED_TURNS}, default 1). Only used at seed time; once a goal exists it is re-used verbatim. Changing the goal itself requires the user (\`/waypoint goal\`) or a user-approved \`goal_set\`.`,
        },
        continueAfter: {
          type: "boolean",
          description:
            "True to automatically resume execution immediately after compaction; False to pause and wait for the user or next wake timer.",
        },
        nextObjective: {
          type: "string",
          description:
            "When continueAfter is true, the exact immediate action you want to execute first in the fresh context.",
        },
        mode: {
          type: "string",
          enum: ["extend", "supersede"],
          description:
            "extend (default): stack this checkpoint on top of any still-pending ones — when compaction applies, they are rolled into one summary (oldest first) and this latest one defines the cut boundary, so each summary only needs to cover what happened since the previous checkpoint. supersede (opt-in, rare): drop all pending checkpoints and keep only this one. Use only when an earlier pending checkpoint is now wrong, i.e. you are contradicting it and need a clean slate; never just because this summary is bigger.",
        },
        applyNow: {
          type: "boolean",
          description:
            "false (default): the checkpoint is a standby — it applies only if the cache goes cold before your next turn (or the user applies it), otherwise your full window stays and later checkpoints stack. true: force compaction at the end of THIS turn regardless of cache state — use when you are done with this phase of work and the history is no longer worth carrying. No further tool calls are allowed this turn after an applyNow checkpoint.",
        },
        memoryUpserts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              title: { type: "string" },
              body: { type: "string" },
            },
            required: ["key", "title", "body"],
          },
          description: "Optional batch of KV memory notes to save before compacting.",
        },
        memoryDeletes: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of KV memory keys to delete before compacting.",
        },
      },
      required: ["summary", "continueAfter"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!state.persisted.enabled) {
        return {
          content: [{ type: "text", text: "Waypoint is disabled." }],
          details: {},
        };
      }

      const memErrors: string[] = [];
      if (state.persisted.memoryStore) {
        if (params.memoryDeletes) {
          for (const k of params.memoryDeletes) delete state.persisted.kv[k];
        }
        if (params.memoryUpserts) {
          for (const item of params.memoryUpserts) {
            try {
              upsertMemoryEntry(item.key, item.title, item.body);
            } catch (e) {
              memErrors.push(e instanceof Error ? e.message : String(e));
            }
          }
        }
        saveState(ctx);
      } else if (params.memoryDeletes?.length || params.memoryUpserts?.length) {
        memErrors.push("waypoint memory is disabled in this session; memoryUpserts/memoryDeletes ignored");
      }

      const applyNow = params.applyNow === true || forceCompactRequested(ctx);
      const mode = params.mode === "supersede" ? "supersede" : "extend";
      propose(
        ctx,
        {
          summary: params.summary,
          keepFirstTurns: Number.isFinite(Number(params.keepFirstTurns))
            ? Number(params.keepFirstTurns)
            : 1, // NaN/undefined → safe default (seed floor applies at render time)
          continueAfter: params.continueAfter,
          nextObjective: params.nextObjective,
        },
        applyNow,
        mode,
      );

      const errNote =
        memErrors.length > 0 ? ` (Memory warnings: ${memErrors.join("; ")})` : "";
      const count = proposalList().length;
      const pendingNote = count > 1 ? `, ${count} pending` : "";
      const text = applyNow
        ? `Checkpoint queued${pendingNote}; applies at turn end. No more tool calls; conclude in one sentence.${errNote}`
        : `Checkpoint on standby${mode === "supersede" ? " (earlier pending dropped)" : ""}${pendingNote}. Full context kept; applies only if the cache goes cold or the user applies it. Keep working; don't assume it applied.${errNote}`;

      return {
        content: [
          {
            type: "text",
            text,
          },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "goal_set",
    label: "Set Session Goal",
    description:
      "Request to change (or set) the session goal — the standing mandate re-injected verbatim into every waypoint checkpoint. The user is asked to approve the new text; if they reject it, nothing changes. Use this only when the session's goal has genuinely changed or no goal exists yet — not to shed inconvenient constraints. Takes effect at the next compaction (call checkpoint to apply it now).",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: `The full replacement session goal (max ${MAX_PIN_CHARS} chars). Pass an empty string to clear the goal entirely — the user still has to approve that. Write it as instructions you would want a fresh instance of you to obey.`,
        },
        reason: {
          type: "string",
          description: "Why the goal should change. Shown to the user in the approval dialog.",
        },
      },
      required: ["text", "reason"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!state.persisted.enabled) {
        return {
          content: [{ type: "text", text: "Waypoint is disabled." }],
          details: {},
        };
      }

      const text = String(params.text ?? "").trim();
      const reason = String(params.reason ?? "").trim();
      if (text.length > MAX_PIN_CHARS) {
        return {
          content: [
            {
              type: "text",
              text: `Pinned context too large (${text.length}/${MAX_PIN_CHARS} chars). Trim it.`,
            },
          ],
          details: {},
        };
      }

      const preview = text
        ? text.length > 2000
          ? `${text.slice(0, 2000)}...[${text.length - 2000} more chars]`
          : text
        : "(empty — the goal will be CLEARED; no mandate is re-injected after compactions)";
      const message = `Reason: ${reason || "(none given)"}\n\nNew session goal (${text.length} chars):\n\n${preview}`;

      let approved = false;
      try {
        approved = (await ctx.ui?.confirm?.("Change session goal?", message)) === true;
      } catch {
        approved = false;
      }
      if (!approved) {
        return {
          content: [
            {
              type: "text",
              text: "Goal change rejected or unavailable — the session goal is unchanged. Do not retry without new user input.",
            },
          ],
          details: { applied: false },
        };
      }

      if (text) {
        setPinnedContext(text, "agent");
        state.persisted.goalSeedRequested = false;
      } else {
        state.persisted.pinnedContext = null;
        state.persisted.goalSeedRequested = false;
      }
      saveState(ctx);
      syncToolVisibility();
      return {
        content: [
          {
            type: "text",
            text: text
              ? "Pinned context rewritten (user-approved). It takes effect at the next compaction — call checkpoint, or the user can run /waypoint checkpoint now, to apply it now."
              : "Goal cleared (user-approved). No mandate will be re-injected after compaction.",
          },
        ],
        details: { applied: true },
      };
    },
  });

  pi.registerTool({
    name: "wake_defer",
    label: "Defer Wake Ticks",
    description:
      `Silence waypoint wake ticks for N minutes; 0 clears. Any duration is allowed — a long deferral is safe: when the prefix is 25k+ (or 5k+ above the post-compact floor, if larger), a shrink compaction is auto-queued FIRST (one planned cache bust at a known moment, then the session sleeps on a minimal prefix); if it is already at the floor, no compaction. If you want to CONTINUE after shrinking, call checkpoint (continueAfter: true) yourself before this tool. Persists across restarts; shown in footer/status.`,
    parameters: {
      type: "object",
      properties: {
        minutes: {
          type: "number",
          description: "Minutes of silence to defer (>= 0). 0 clears the deferral immediately.",
        },
        summary: {
          type: "string",
          description:
            "Optional: what you are waiting for and the current state. Used as the checkpoint if this call auto-queues a shrink compaction.",
        },
      },
      required: ["minutes"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!state.persisted.enabled) {
        return {
          content: [{ type: "text", text: "Waypoint is disabled for this session." }],
          details: {},
        };
      }
      const mins = Number(params.minutes);
      if (!Number.isFinite(mins) || mins < 0) {
        return {
          content: [
            { type: "text", text: `Error: minutes must be a number >= 0 (got ${params.minutes}).` },
          ],
          details: {},
        };
      }
      // The pressure gate is enforced AT DEFERRAL TIME, never mid-sleep: a large
      // prefix cannot enter a long sleep unshrunk. If the agent already queued its
      // own checkpoint this turn (continueAfter: true path), its summary wins.
      const tokens = getBudgetMetrics(ctx).tokens;
      const gateOver = overReclaimGate(ctx);
      let autoQueued = false;
      if (mins > 0 && gateOver) {
        const job: PendingCompaction = {
          summary:
            (typeof params.summary === "string" && params.summary.trim()) ||
            `Deferred ${mins}m for external events; history wiped to keep the sleeping prefix minimal. Resume state is in <working_memory>.`,
          keepFirstTurns: 1,
          continueAfter: false,
        };
        if (proposalList().length) {
          // Existing checkpoints win their summaries; deferral makes them apply.
          for (const x of proposalList()) x.applyOnProposal = true;
        } else {
          propose(ctx, job, true);
          autoQueued = true;
        }
      }
      state.persisted.wakeDeferredUntil = mins > 0 ? Date.now() + mins * 60_000 : 0;
      saveState(ctx);
      updateFooterStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text:
              mins === 0
                ? "Deferral cleared; ticks resume on the next idle interval."
                : autoQueued
                  ? `Checkpoint queued before sleep (prefix ${Math.round(tokens / 1000)}k; one planned cache miss, then a minimal prefix). Deferred ${mins}m until ${new Date(state.persisted.wakeDeferredUntil).toISOString()}. Conclude now; no more tool calls.`
                  : `Deferred ${mins}m until ${new Date(state.persisted.wakeDeferredUntil).toISOString()}. Pass 0 to clear. ${proposalList().length ? "Pending checkpoint applies first; the deferral holds after." : "Prefix is at the floor; evictions are cheap, any duration is safe."}`,
          },
        ],
        details: {
          deferredUntil: state.persisted.wakeDeferredUntil,
          ...(autoQueued ? { autoCompaction: true } : {}),
        },
      };
    },
  });

  // --- Commands: /waypoint ---
  const PROPAGATE_SUBS = [
    { value: "on", description: "Re-enable compaction after /off (goal and wake stay off)" },
    { value: "on here", description: "Re-enable and opt into a goal seeded from your latest user message" },
    { value: "off", description: "Disable compaction; clears goal opt-in, wake timers, pending compaction" },
    { value: "reset", description: "Reset budget/grace/wake config to defaults; keeps goal, KV and checkpoint" },
    { value: "status", description: "Full state: budget bar, goal, anchor, KV store, timers" },
    { value: "budget", description: "Set/show the context ceiling: `budget 64k` | `budget <tokens>` | `budget off` (default: window minus 10k)" },
    { value: "wake", description: "Idle nudge: `once <minutes>` (default 45m: self-compact once per idle streak) or `every <minutes>` (opt-in repeating cron) | `off` (clears deferral)" },
    { value: "settle", description: "Settle-time checkpoint proposal: `on|off|show` (off by default)" },
    { value: "settings", description: "Settings file (cross-session, opt-in): `init` writes .pi/waypoint.json from this session | `show`" },
    { value: "checkpoint", description: "Checkpoints: `show` | `apply` | `dismiss` | `now`" },
    { value: "goal", description: "Manage the session goal: show | set <text> | clear | reset | here | draft" },
    { value: "help", description: "Show this help" },
  ] as const;

  function clampPct(n: number): number {
    return Math.max(0, Math.min(100, n));
  }

  function renderBudgetBar(pct: number, width = 20): string {
    const filled = Math.round((clampPct(pct) / 100) * width);
    return "█".repeat(filled) + "░".repeat(width - filled);
  }

  function wakeSummary(): string {
    if (state.persisted.keepAwakeMinutes > 0) return `every ${state.persisted.keepAwakeMinutes}m`;
    if (state.persisted.idleCompactMinutes > 0) return `once ${state.persisted.idleCompactMinutes}m`;
    return "off";
  }

  function propagateStatusSummary(ctx: ExtensionContext): string {
    const { budgetPercent } = getBudgetMetrics(ctx);
    const kv = Object.keys(state.persisted.kv).length;
    return `${state.persisted.enabled ? "ENABLED" : "DISABLED"} | ${budgetPercent}% of ceiling | KV ${kv}/${MAX_KV_ENTRIES} | wake ${wakeSummary()} | anchor ${state.persisted.anchorEntryId ? "current turn" : "session start"}`;
  }

  function propagateStatusDetail(ctx: ExtensionContext): string {
    const { tokens, physicalWindow, budgetCeiling, budgetPercent } =
      getBudgetMetrics(ctx);
    const kv = Object.keys(state.persisted.kv).length;
    const pin = state.persisted.pinnedContext;
    const pinDesc = pin
      ? pin.text.trim()
        ? `${pin.source === "seed" ? "seeded" : `custom (${pin.source})`}, ${pin.text.length} chars, updated ${pin.updatedAt.slice(0, 10)}`
        : `CLEARED (${pin.source}, ${pin.updatedAt.slice(0, 10)})`
      : state.persisted.goalSeedRequested
        ? `seed pending (floor ${state.persisted.minPinnedTurns} turn(s))`
        : "none — opt in with /waypoint goal set|here|reset";
    const anchor = state.persisted.anchorEntryId
      ? `${state.persisted.anchorEntryId.slice(0, 12)}… (set via /waypoint on here)`
      : "session start (default)";
    const deferredMs = state.persisted.wakeDeferredUntil - Date.now();
    const deferDesc = deferredMs > 0 ? ` | deferred ${Math.ceil(deferredMs / 60_000)}m` : "";
    const tier =
      budgetPercent >= 100
        ? "OVER BUDGET — grace turns running"
        : budgetPercent >= 75
          ? "warning ≥75% — checkpoint soon"
          : budgetPercent >= 50
            ? "notice ≥50%"
            : "healthy";
    return [
      "Waypoint",
      `  State    ${state.persisted.enabled ? "ENABLED" : "DISABLED"}`,
      `  Budget   ${renderBudgetBar(budgetPercent)} ${budgetPercent}%  (${tokens}/${Math.round(budgetCeiling)} tokens; window ${physicalWindow}${slotCacheNow(ctx) ? `, ${slotCacheNow(ctx)!.note}` : ""}, ceiling ${state.persisted.budgetTokens ? "override" : "window minus headroom"}) — ${tier}`,
      `  Goal     ${pinDesc} | anchor: ${anchor}`,
      `  KV       ${kv}/${MAX_KV_ENTRIES} notes | file: .pi/memory/${currentSessionId(ctx).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`,
      `  Timers   wake every ${state.persisted.keepAwakeMinutes > 0 ? `${state.persisted.keepAwakeMinutes}m` : "off"} | wake once ${state.persisted.idleCompactMinutes > 0 ? `${state.persisted.idleCompactMinutes}m` : "off"} | settle ${state.persisted.settleCompact ? "on" : "off"}${deferDesc}`,
    ].join("\n");
  }

  function propagateHelp(): string {
    return [
      "Waypoint — contextual self-compaction for long sessions",
      "",
      "Compaction is ON by default. The agent writes its own checkpoints (summary + KV",
      "working memory, plus a goal if you set one). They wait on standby and stack, and",
      "apply when the cache goes cold, when the agent passes applyNow, or when the",
      "budget grace runs out. Goal and wake are opt-in. /off disables everything.",
      "",
      "Usage: /waypoint [subcommand]",
      "",
      "  on                 Re-enable compaction after /off. No goal is created.",
      "  on here            Also opt into a goal seeded from your latest user message",
      "                     (the seed floor is 1 turn).",
      "  off                Disable; clears goal opt-in, wake timers, pending compaction.",
      "  reset              Restore default config (window minus 10k ceiling, 2 grace turns, 45m idle",
      "                     nudge, no repeating cron). Keeps goal, KV and checkpoint state.",
      "  status             Full state: budget bar, goal, anchor, KV, timers.",
      "  budget <64k|tokens|off>  Context ceiling in tokens. Default: window minus 10k headroom.",
      "                     No argument prints the current value.",
      "  wake once <minutes>",
      "                     DEFAULT 45m. Once per idle streak, after N minutes idle",
      "                     (and only when the prefix is over the reclaim gate), the",
      "                     agent persists notes and saves a standby checkpoint(continueAfter: false; applyNow unset).",
      "                     0 disables the nudge.",
      "  wake every <minutes>",
      "                     OPT-IN repeating cron: every N minutes idle the agent",
      "                     reviews objectives and keeps working. Takes precedence over",
      "                     `once`. 0 disables.",
      "  wake off           Disable both wake modes and any active deferral. No argument shows both values.",
      "  settle on|off|show At rest, ask the agent to self-compact if nothing is running in the background. Off by default (on for Orca bots); no argument shows the current value.",
      "  goal [show]        Show the session goal (opt-in; none by default). `on here`",
      "                     offers keep/edit/skip when seeding one.",
      "  goal set <text>    Replace the goal with <text>.",
      "  goal clear         Clear the goal — no mandate re-injected after compaction.",
      "  goal reset         Discard the current goal and re-seed from the branch at the next compaction.",
      "  goal here          Pin the latest user message as the goal.",
      "  goal draft         Ask the agent to propose a new goal; you approve before it lands.",
      "  checkpoint show    Pending checkpoint(s): when made, cache numbers, and rollup order.",
      "  checkpoint apply   Apply pending checkpoint(s) now (multiple are rolled into one summary).",
      "  checkpoint dismiss Drop pending checkpoint(s); keep working uncompacted.",
      "  checkpoint now     Ask the agent to checkpoint now and apply it at turn end.",
      "  settings init      Write .pi/waypoint.json from this session. It then applies at every session start.",
      "  settings show      Whether that file is in use, and the current values.",
      "  help               This help (also the default for bare /waypoint).",
      "",
      "Notes",
      "  Default wake: one self-compact nudge after 45m idle (once per idle streak,",
      "  and only when the prefix is worth reclaiming). `wake every` is opt-in,",
      "  so Orca's own wake events stay in charge of ordinary idle activity.",
      "  Settle poke (off by default; `settle on` to enable): when a run settles, the agent is",
      "  asked to save a standby checkpoint (applyNow unset) if nothing is running in the background, so the",
      "  session rests on a small prefix. It fires once per incoming message; if the",
      "  agent declines, the 45m idle nudge still applies as a second chance.",
      "  Goal edits take effect at the NEXT compaction; `checkpoint now` applies them now.",
      "  The agent can propose goal changes via goal_set once a goal is opted into,",
      "  but they apply only with your approval.",
      "",
      "Related tooling",
      "  checkpoint, memory_store   Declared by default with compaction.",
      "  goal_set, wake_defer         Declared only after goal/wake opt-in.",
      "  .pi/memory/<session>.json                 KV notes + goal + flags; survives /reload and resume.",
    ].join("\n");
  }

  pi.registerCommand("waypoint", {
    description:
      "Waypoint (agent checkpoints stack on standby and apply when the cache goes cold or the agent forces them; goal/wake opt-in): /waypoint help | on [here] | off | reset | status | budget <64k|tokens|off> | wake <once|every> <minutes> | wake off | settle <on|off|show> | goal <show|set|clear|reset|here|draft> | checkpoint <show|apply|dismiss|now>",
    getArgumentCompletions: (prefix: string) => {
      const lower = prefix.toLowerCase();
      const firstSpace = lower.indexOf(" ");
      if (firstSpace === -1) {
        const items = PROPAGATE_SUBS.filter((s) =>
          s.value.startsWith(lower)
        ).map((s) => ({ value: s.value, label: s.value, description: s.description }));
        return items.length > 0 ? items : null;
      }
      const first = lower.slice(0, firstSpace).trim();
      const rest = lower.slice(firstSpace + 1);
      // pi's autocomplete replaces the WHOLE argument with `value`, so nested
      // values must carry the `<subcommand> ` prefix ("idle 5", not "5").
      const suggest = (values: string[], describe: (v: string) => string) =>
        values
          .filter((v) => v.startsWith(rest))
          .map((v) => ({ value: `${first} ${v}`, label: v, description: describe(v) }));
      if (first === "on")
        return suggest(["here"], () => "Seed the goal from your latest user message");
      if (first === "budget")
        return suggest(["64k", "128k", "off"], (v) => (v === "off" ? "Window minus 10k headroom (default)" : `Ceiling ${v} tokens`));
      if (first === "settle")
        return suggest(["on", "off", "show"], (v) =>
          v === "show" ? "Show the current value" : `Settle-time compaction poke ${v}`
        );
      if (first === "wake") {
        const WAKE_HELP: Record<string, string> = {
          once: "One self-compact nudge per idle streak (default 45m)",
          every: "Wake tick every N minutes; agent keeps working",
          off: "Disable both wake modes",
        };
        const WAKE_MINUTES = ["0", "5", "10", "15", "30"];
        const segs = rest.trim().split(/\s+/).filter(Boolean);
        // Still choosing the mode word (or nothing yet)
        if (segs.length === 0 || !["once", "every", "off"].includes(segs[0])) {
          return suggest(["once", "every", "off"], (v) => WAKE_HELP[v] ?? v);
        }
        const mode = segs[0] as "once" | "every" | "off";
        if (mode === "off") return null; // takes no argument
        const numPrefix = segs[segs.length - 1] === mode ? "" : segs[segs.length - 1];
        return WAKE_MINUTES.filter((m) => m.startsWith(numPrefix)).map((v) => ({
          value: `wake ${mode} ${v}`,
          label: v,
          description: `${mode === "once" ? "Compact & pause after" : "Wake every"} ${v}m idle`,
        }));
      }
      if (first === "goal") {
        const GOAL_HELP: Record<string, string> = {
          show: "Show the session goal",
          set: "Replace the goal with <text>",
          clear: "Clear the goal (no mandate re-injected)",
          reset: "Discard custom goal; re-seed from the branch",
          here: "Pin the latest user message as the goal",
          draft: "Agent proposes a new goal; you approve",
        };
        return suggest(["show", "set", "clear", "reset", "here", "draft"], (v) => GOAL_HELP[v] ?? v);
      }
      return null;
    },
    handler: async (args, ctx) => {
      state.latestCtx = ctx;
      const rawArgs = args || "";
      const parts = normalizeSubcommandArgs(rawArgs.trim().split(/\s+/).filter(Boolean));
      const sub = (parts[0] || "help").toLowerCase();

      if (sub === "help" || sub === "h" || sub === "?") {
        ctx.ui.notify(`${propagateHelp()}\n\nCurrent: ${propagateStatusSummary(ctx)}`, "info");
        return;
      }

      if (sub === "on") {
        const option = parts[1]?.toLowerCase();
        if (option && option !== "here") {
          ctx.ui.notify(
            `Unknown option '${parts[1]}'. Did you mean \`/waypoint on here\`?`,
            "warning"
          );
          return;
        }
        state.persisted.enabled = true;
        state.persisted.minPinnedTurns = Math.max(1, state.persisted.minPinnedTurns ?? 1);

        // `/waypoint on here` pins from the latest user message in the branch
        let seedNote = "";
        if (option === "here") {
          const branch = ctx.sessionManager?.getBranch?.() ?? [];
          const lastUserEntry = [...branch]
            .reverse()
            .find(
              (e: any) => e.type === "message" && e.message?.role === "user"
            );
          state.persisted.anchorEntryId = (lastUserEntry as any)?.id ?? null;
          // Anchoring only affects the SEED. If an untouched seed pin exists,
          // drop it so it re-seeds from the new anchor at the next compaction.
          // A user/agent-rewritten pin is never touched silently.
          const pin = state.persisted.pinnedContext;
          if (!pin) {
            state.persisted.goalSeedRequested = true;
          } else if (pin.source === "seed") {
            state.persisted.pinnedContext = null;
            state.persisted.goalSeedRequested = true;
            seedNote = " The existing seed pin will be re-created from this turn at the next compaction.";
          } else {
            seedNote = " Existing custom pin kept — run /waypoint goal reset to re-seed from this turn instead.";
          }
        }

        // `on here` is the explicit goal opt-in; plain `on` only re-enables
        // compaction and never creates a goal.
        let goalNote = "";
        if (option === "here") {
          const goalSetup = await setupGoalOnEnable(ctx, option);
          goalNote = goalSetup.note ? ` ${goalSetup.note}` : "";
        }

        saveState(ctx);
        syncToolVisibility();
        ensureGlobalWatchdog();
        updateFooterStatus(ctx);
        ctx.ui.notify(
          `Waypoint ENABLED (ceiling ${Math.round(ceilingOf(windowNow(ctx), state.persisted) / 1000)}k tokens${state.persisted.anchorEntryId ? ", anchor: current turn" : ""}). /waypoint status for details, /waypoint help for usage.${seedNote}${goalNote}`,
          "info"
        );
        return;
      }

      if (sub === "off") {
        state.persisted.enabled = false;
        state.persisted.goalSeedRequested = false;
        state.persisted.keepAwakeMinutes = 0;
        state.persisted.idleCompactMinutes = 0;
        state.persisted.overBudgetTurns = 0;
        state.persisted.wakeDeferredUntil = 0;
        saveState(ctx);
        syncToolVisibility();
        ensureGlobalWatchdog();
        updateFooterStatus(ctx);
        ctx.ui.notify("Waypoint DISABLED for this session. /waypoint on to re-enable.", "info");
        return;
      }

      if (sub === "reset") {
        state.persisted.enabled = true;
        state.persisted.budgetTokens = null;
        state.persisted.graceTurns = DEFAULT_GRACE_TURNS;
        state.persisted.keepAwakeMinutes = 0;
        state.persisted.idleCompactMinutes = DEFAULT_IDLE_COMPACT_MINUTES;
        state.persisted.settleCompact = isOrcaBot(ctx.cwd);
        state.persisted.settleNudgePending = false;
        state.persisted.settleCompacted = false;
        state.persisted.memoryStore = !isOrcaBot(ctx.cwd);
        state.persisted.overBudgetTurns = 0;
        state.persisted.wakeDeferredUntil = 0;
        state.lastActiveAt = Date.now();
        saveState(ctx);
        syncToolVisibility();
        ensureGlobalWatchdog();
        updateFooterStatus(ctx);
        ctx.ui.notify(
          `Config reset to defaults: window minus ${HEADROOM_TOKENS / 1000}k ceiling, ${DEFAULT_GRACE_TURNS} grace turns, settle poke on, ${DEFAULT_IDLE_COMPACT_MINUTES}m idle nudge, repeating cron off, memory store ${state.persisted.memoryStore ? "on" : "off"}. Goal, KV notes and checkpoint state kept.`,
          "info"
        );
        return;
      }

      if (sub === "budget") {
        const window = windowNow(ctx);
        const arg = (parts[1] || "").toLowerCase();
        if (!arg) {
          const cur = ceilingOf(window, state.persisted);
          ctx.ui.notify(
            `Budget ceiling is ${Math.round(cur / 1000)}k tokens (${state.persisted.budgetTokens ? "override" : `window ${Math.round(window / 1000)}k minus ${HEADROOM_TOKENS / 1000}k headroom`}). Set with /waypoint budget <64k|tokens|off>.`,
            "info"
          );
          return;
        }
        if (arg === "off") {
          state.persisted.budgetTokens = null;
        } else {
          const m = /^(\d+(?:\.\d+)?)(k?)$/.exec(arg);
          const tokens = m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : NaN;
          if (!Number.isFinite(tokens) || tokens < MIN_BUDGET_TOKENS) {
            ctx.ui.notify(`Budget must be a token count of at least ${MIN_BUDGET_TOKENS / 1000}k (e.g. 64k), or off.`, "warning");
            return;
          }
          state.persisted.budgetTokens = tokens;
        }
        saveState(ctx);
        updateFooterStatus(ctx);
        const cur = ceilingOf(window, state.persisted);
        ctx.ui.notify(`Budget ceiling ${arg === "off" ? "back to window minus headroom" : "set"}: ${Math.round(cur / 1000)}k tokens.`, "info");
        return;
      }

      if (sub === "wake") {
        const mode = (parts[1] || "").trim().toLowerCase();
        const everyDesc = state.persisted.keepAwakeMinutes > 0 ? `every ${state.persisted.keepAwakeMinutes}m` : "every off";
        const onceDesc = state.persisted.idleCompactMinutes > 0 ? `once ${state.persisted.idleCompactMinutes}m` : "once off";
        const deferredMs = state.persisted.wakeDeferredUntil - Date.now();
        const deferDesc = deferredMs > 0 ? ` | deferred ${Math.ceil(deferredMs / 60_000)}m` : "";
        if (!mode) {
          ctx.ui.notify(
            `Wake timers: ${everyDesc} | ${onceDesc}${deferDesc} (every takes precedence). Set with /waypoint wake <once|every> <minutes> | off.`,
            "info"
          );
          return;
        }
        if (mode === "off" || mode === "0") {
          state.persisted.keepAwakeMinutes = 0;
          state.persisted.idleCompactMinutes = 0;
          state.persisted.wakeDeferredUntil = 0;
          saveState(ctx);
          syncToolVisibility();
          ensureGlobalWatchdog();
          updateFooterStatus(ctx);
          ctx.ui.notify("Wake timers disabled.", "info");
          return;
        }
        if (mode === "once" || mode === "every") {
          const mins = parseFloat(parts[2] ?? "");
          if (isNaN(mins) || mins < 0) {
            ctx.ui.notify(`Usage: /waypoint wake ${mode} <minutes> (0 = off)`, "warning");
            return;
          }
          if (mode === "once") {
            if (mins > 0) state.persisted.enabled = true;
            state.persisted.idleCompactMinutes = mins;
            state.persisted.keepAwakeMinutes = 0; // once-mode only fires when the every-timer is off
            state.persisted.wakeDeferredUntil = 0;
            saveState(ctx);
            syncToolVisibility();
            ensureGlobalWatchdog();
            updateFooterStatus(ctx);
            ctx.ui.notify(
              mins === 0
                ? "Wake-once disabled."
                : `Wake-once set to ${mins}m: after ${mins}m idle with a reclaimable prefix, the agent persists notes and checkpoint (pause). Once per idle streak.`,
              "info"
            );
          } else {
            if (mins === 0) {
              state.persisted.keepAwakeMinutes = 0;
              saveState(ctx);
              syncToolVisibility();
              ensureGlobalWatchdog();
              updateFooterStatus(ctx);
              ctx.ui.notify("Wake-every disabled.", "info");
              return;
            }
            state.persisted.enabled = true;
            state.persisted.keepAwakeMinutes = mins;
            state.lastActiveAt = Date.now();
            state.persisted.wakeDeferredUntil = 0;
            saveState(ctx);
            syncToolVisibility();
            ensureGlobalWatchdog();
            updateFooterStatus(ctx);
            ctx.ui.notify(
              `Wake-every enabled: session will wake after ${mins}m of inactivity (Waypoint enabled).`,
              "info"
            );
          }
          return;
        }
        ctx.ui.notify("Usage: /waypoint wake <once|every> <minutes> | off", "warning");
        return;
      }

      if (sub === "settle") {
        const mode = (parts[1] || "show").toLowerCase();
        if (mode === "on" || mode === "off") {
          state.persisted.settleCompact = mode === "on";
          state.persisted.settleNudgePending = false;
          state.persisted.settleCompacted = false;
          saveState(ctx);
          ctx.ui.notify(`Settle-time compaction poke ${mode === "on" ? "enabled" : "disabled"}.`, "info");
          return;
        }
        if (mode === "show") {
          ctx.ui.notify(`Settle-time compaction poke is ${state.persisted.settleCompact ? "on" : "off"}.`, "info");
          return;
        }
        ctx.ui.notify("Usage: /waypoint settle <on|off|show>", "warning");
        return;
      }

      if (sub === "goal") {
        if (!state.persisted.enabled) {
          ctx.ui.notify("Waypoint is disabled for this session.", "warning");
          return;
        }
        const action = (parts[1] || "show").toLowerCase();
        // Preserve the goal's internal formatting: take everything after `goal set` verbatim
        const rest =
          action === "set"
            ? rawArgs.replace(/^\s*goal\s+set\s*/i, "").trim()
            : parts.slice(2).join(" ").trim();
        const pin = state.persisted.pinnedContext;
        const seedDesc = state.persisted.anchorEntryId ? "the anchor (current turn)" : "Turn 1";

        if (action === "show" || action === "s") {
          if (!pin) {
            ctx.ui.notify(
              `No goal set (none is created by default). Use /waypoint goal set <text>, goal here, or goal reset to seed from ${seedDesc}.`,
              "info"
            );
            return;
          }
          if (!pin.text.trim()) {
            ctx.ui.notify(
              `Goal is CLEARED (${pin.source}, ${pin.updatedAt}). No mandate will be re-injected after compaction. /waypoint goal reset to re-seed from ${seedDesc}.`,
              "warning"
            );
            return;
          }
          const body =
            pin.text.length > 3000
              ? `${pin.text.slice(0, 3000)}\n...[truncated — ${pin.text.length} chars total]`
              : pin.text;
          ctx.ui.notify(
            `Goal (${pin.source}, ${pin.updatedAt}, ${pin.text.length} chars):\n\n${body}`,
            "info"
          );
          return;
        }

        if (action === "set") {
          if (!rest) {
            ctx.ui.notify(
              "Usage: /waypoint goal set <text>. Applies at the next compaction; run /waypoint checkpoint now to apply now.",
              "warning"
            );
            return;
          }
          if (rest.length > MAX_PIN_CHARS) {
            ctx.ui.notify(`Goal too large (${rest.length}/${MAX_PIN_CHARS} chars).`, "warning");
            return;
          }
          setPinnedContext(rest, "user");
          state.persisted.goalSeedRequested = false;
          saveState(ctx);
          syncToolVisibility();
          ctx.ui.notify(
            `Goal set (user, ${rest.length} chars). Applies at the next compaction — /waypoint checkpoint now to apply now.`,
            "info"
          );
          return;
        }

        if (action === "clear") {
          state.persisted.pinnedContext = null;
          state.persisted.goalSeedRequested = false;
          saveState(ctx);
          syncToolVisibility();
          ctx.ui.notify(
            "Goal CLEARED — no mandate will be re-injected after compaction. /waypoint goal reset to re-seed.",
            "warning"
          );
          return;
        }

        if (action === "reset") {
          state.persisted.pinnedContext = null;
          state.persisted.goalSeedRequested = true;
          saveState(ctx);
          syncToolVisibility();
          ctx.ui.notify(
            `Goal reset — re-seeded from ${seedDesc} at the next compaction (floor ${state.persisted.minPinnedTurns} turn).`,
            "info"
          );
          return;
        }

        if (action === "here") {
          const msg = latestUserMessageText(ctx);
          if (!msg) {
            ctx.ui.notify("No user message found in this branch to pin as the goal.", "warning");
            return;
          }
          const text = `[Goal pinned from the current user message]:\n${msg.slice(0, MAX_ORIGIN_TURN_CHARS)}`;
          setPinnedContext(text, "user");
          state.persisted.goalSeedRequested = false;
          saveState(ctx);
          syncToolVisibility();
          ctx.ui.notify(
            `Goal set from the latest user message (${text.length} chars). Applies at the next compaction — /waypoint checkpoint now to apply now.`,
            "info"
          );
          return;
        }

        if (action === "draft") {
          if (proposalList().some((p) => p.applyOnProposal)) {
            ctx.ui.notify(
              "A compaction is already queued or running — goal_set is blocked until it completes. Try again afterwards.",
              "warning"
            );
            return;
          }
          state.persisted.goalSeedRequested = true;
          saveState(ctx);
          syncToolVisibility();
          pi.sendUserMessage(
            `<goal_set_request>The user asked you to draft a replacement for the session goal (the standing mandate re-injected into every checkpoint). Review the current goal and the session's trajectory, then call goal_set with the new text and a reason — the user will approve or reject it.</goal_set_request>`,
            { deliverAs: "steer" }
          );
          ctx.ui.notify(
            "Asked the agent to draft a new goal (you will be asked to approve it).",
            "info"
          );
          return;
        }

        ctx.ui.notify(
          `Unknown goal action '${parts[1] ?? ""}'. Use: show | set <text> | clear | reset | here | draft`,
          "warning"
        );
        return;
      }

      if (sub === "settings:init") {
        const file = settingsPath(ctx);
        if (fs.existsSync(file)) {
          ctx.ui.notify(`${file} already exists. Edit it directly; it applies at the next session start.`, "warning");
          return;
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(currentSettings(), null, 2) + "\n", "utf8");
        ctx.ui.notify(`Wrote ${file} with this session's settings. They apply at every session start from now on.`, "info");
        return;
      }

      if (sub === "settings:show") {
        const file = settingsPath(ctx);
        const exists = fs.existsSync(file);
        const found = exists ? readSettingsFile(ctx) : null;
        const lines = [
          exists ? `Settings file in use: ${file}` : `No settings file (${file}). Settings are per session.`,
          `Current: ${JSON.stringify(currentSettings())}`,
          ...(found?.problems ?? []).map((p) => `Problem: ${p}`),
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (sub === "settings:usage") {
        ctx.ui.notify("Usage: /waypoint settings <init|show>", "warning");
        return;
      }

      if (sub === "checkpoint:usage") {
        ctx.ui.notify("Usage: /waypoint checkpoint <show|apply|dismiss|now>", "warning");
        return;
      }

      if (sub === "checkpoint:show") {
        const ps = proposalList();
        const p = latestProposal();
        if (p) {
          const lines = [decisionText(ctx, p)];
          if (ps.length > 1) {
            lines.push("", "Pending checkpoints:");
            for (let i = 0; i < ps.length; i++) {
              const x = ps[i];
              lines.push(`  ${i + 1}. ${clockAt(x.proposedAt)} (${agoOf(x.proposedAt)})${x.nextObjective ? ` — ${x.nextObjective}` : ""}`);
            }
          }
          ctx.ui.notify(lines.join("\n"), "info");
        } else if (state.persisted.cut?.createdAt) {
          const c = state.persisted.cut;
          ctx.ui.notify(`No checkpoint is proposed. Last applied at ${clockAt(c.createdAt)} (${agoOf(c.createdAt)}).`, "info");
        } else {
          ctx.ui.notify("No checkpoint is proposed, and none has been applied.", "info");
        }
        return;
      }

      if (sub === "checkpoint:apply") {
        if (!proposalList().length) {
          ctx.ui.notify("No checkpoint is proposed.", "info");
          return;
        }
        if (state.isBusy) {
          // Mid-turn: flagged to apply at the turn end (or on the next request, whichever is first).
          for (const x of proposalList()) x.applyOnProposal = true;
          saveState(ctx);
          ctx.ui.notify("Checkpoint will apply at the end of the current turn.", "info");
        } else {
          applyProposals(ctx, { deliver: true });
        }
        return;
      }

      if (sub === "checkpoint:dismiss") {
        if (!proposalList().length) {
          ctx.ui.notify("No checkpoint is proposed.", "info");
          return;
        }
        clearProposals();
        saveState(ctx);
        updateFooterStatus(ctx);
        ctx.ui.notify("Proposed checkpoint(s) dropped. Working uncompacted.", "info");
        return;
      }

      if (sub === "checkpoint:now") {
        if (!state.persisted.enabled) {
          ctx.ui.notify("Waypoint is disabled for this session.", "warning");
          return;
        }
        if (proposalList().length) {
          ctx.ui.notify(
            "A checkpoint is already queued or proposed — /waypoint checkpoint show to review it.",
            "info"
          );
          return;
        }
        // The steer itself is the request: the next checkpoint call after it applies at once
        // (forceCompactRequested reads it back from the branch).
        pi.sendUserMessage(
          `<force_compact reason="user">The user ran /waypoint checkpoint now. Persist anything critical${state.persisted.memoryStore ? " via memory_store" : ""}, then call checkpoint now (continueAfter: true unless you are meant to pause) so context is cleanly checkpointed — the current pinned context will be re-baked verbatim.</force_compact>`,
          { deliverAs: "steer" }
        );
        ctx.ui.notify(
          "Asked the agent to compact now. (Compaction replaces the whole prefix — full cache miss, unavoidable and deliberate.)",
          "info"
        );
        return;
      }

      if (sub === "status" || sub === "s") {
        ctx.ui.notify(propagateStatusDetail(ctx), "info");
        return;
      }

      ctx.ui.notify(
        `Unknown subcommand '${parts[0]}'. Run /waypoint help to see usage.`,
        "warning"
      );
    },
  });

  // --- Lifecycle Hooks ---
  pi.on("model_change", (_event, ctx) => {
    // A different model means a different system+tools head — the measured floor
    // is stale. Reset to bootstrap; it re-calibrates on the next compaction.
    state.persisted.cacheFloorTokens = FLOOR_BOOTSTRAP_TOKENS;
    state.persisted.floorCheckpointTokens = 0;
    if (state.persisted.enabled) saveState(ctx);
    refreshSlotCache(ctx).catch(() => {}); // the next turn start awaits it again if this has not landed
  });

  // Timers belong to this session instance: a /reload, switch or exit must not let them
  // fire later against stale state (abort someone else's run, resend into another session).
  pi.on("session_shutdown", async () => {
    clearRequestWatch();
    clearReplay();
    state.cacheTimeoutReplay = null;
    state.measureTtft = false;
    state.coldNoticePending = false;
  });

  // Adopt the state of the branch now in view. Everything durable is read from the branch's newest
  // state entry; the rest is either derived from the branch on demand or is timing that belongs to
  // the branch left behind. Session start and /tree navigation both land here (pi replaces the
  // extension runtime on /fork, /new, /resume and /reload, but /tree keeps it and only moves the leaf).
  function adoptBranch(ctx: ExtensionContext, announce: boolean): void {
    clearRequestWatch();
    clearReplay();
    state.latestCtx = ctx;
    state.isBusy = false;
    state.cacheTimeoutReplay = null;
    state.measureTtft = false;
    state.coldNoticePending = false;
    state.contextBody = null;
    state.firstUserPrompt = null;
    state.lastAssistantMessage = null;
    state.turnBranchStart = 0;
    state.lastSentCutAt = null;
    state.lastSentTailTokens = 0;
    state.criticalTaggedThisRun = false;
    loadState(ctx);
    applySettingsFile(ctx, announce); // a settings file, when present, is the cross-session choice
    state.lastActiveAt = Date.now(); // idle clock restarts with the branch
    syncToolVisibility();
    ensureGlobalWatchdog();
    updateFooterStatus(ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    adoptBranch(ctx, true);
    await refreshSlotCache(ctx);
    const ps = proposalList();
    if (ps.some((p) => p.applyOnProposal)) {
      ctx.ui?.notify?.(
        "Waypoint: a checkpoint queued before the restart was restored and will apply at the next turn end.",
        "info"
      );
    } else if (ps.length) {
      const n = ps.length;
      ctx.ui?.notify?.(
        `Waypoint: ${n > 1 ? `${n} checkpoints` : "a checkpoint"} proposed before the restart were restored and are waiting for your decision. /waypoint checkpoint show to review it.`,
        "info"
      );
    }
  });

  // /tree moves the leaf without restarting the extension: without this, the branch left
  // behind (its cut, proposals, settings, notes) would carry over and be written onto this one.
  pi.on("session_tree", async (_event, ctx) => {
    adoptBranch(ctx, false);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    state.latestCtx = ctx;
    state.criticalTaggedThisRun = false;
    state.isBusy = true;
    state.lastAssistantMessage = null;
    state.turnBranchStart = branchOf(ctx).length;
    armRequestWatch(ctx, event);
    await refreshSlotCache(ctx); // after the TTFT watch starts, so a lookup never counts as a slow first token
    state.lastActiveAt = Date.now();
    const prompt = (event as any)?.prompt;
    if (
      ((event as any)?.messageType === "user" || (event as any)?.messageType === undefined) &&
      typeof prompt === "string" &&
      prompt.length > 0 &&
      !WAYPOINT_POKE.test(prompt) &&
      state.firstUserPrompt === null &&
      firstRealUserText(ctx) === null
    ) {
      state.firstUserPrompt = prompt;
    }
    if (
      (event as any)?.messageType === "user" &&
      typeof prompt === "string" &&
      !WAYPOINT_POKE.test(prompt)
    ) {
      state.persisted.settleNudgePending = false;
      state.persisted.settleCompacted = false;
    }

    if (!state.persisted.enabled) {
      saveState(ctx);
      return;
    }

    const { tokens, budgetCeiling, budgetPercent, floorTokens, historyTokens } = getBudgetMetrics(ctx);
    // Each level is announced once since the context last shrank, never every turn.
    const told = budgetToldRank(ctx);

    let level: BudgetLevel | null = null;
    if (budgetPercent >= 100) {
      state.persisted.overBudgetTurns += 1;
      const locked = state.persisted.overBudgetTurns > state.persisted.graceTurns;
      if (locked ? told < 4 : told < 3) level = locked ? "lock" : "critical";
    } else {
      state.persisted.overBudgetTurns = 0;
      const r = rankOfPercent(budgetPercent);
      if (r > told) level = r === 2 ? "warning" : "notice";
    }
    const usage = `${budgetPercent}% of budget (${tokens}/${budgetCeiling} tokens, of which ~${Math.round(historyTokens / 1000)}k is conversation and ~${Math.round(floorTokens / 1000)}k is the fixed floor)`;
    const remainingGrace = Math.max(0, state.persisted.graceTurns - state.persisted.overBudgetTurns + 1);
    const budgetAlert: string | null =
      level === "lock"
        ? `[HARD CONTEXT LOCK ENGAGED — GRACE PERIOD EXPIRED (${state.persisted.overBudgetTurns}/${state.persisted.graceTurns} turns over 100%)]\n` +
          `All standard tools are now blocked. You MUST call \`checkpoint\` immediately.`
        : level === "critical"
          ? `[CRITICAL CONTEXT ALERT — 100% BUDGET REACHED (${tokens}/${budgetCeiling} tokens) — GRACE TURN ${state.persisted.overBudgetTurns}/${state.persisted.graceTurns}]\n` +
            `You MUST wrap up your current thought and call \`checkpoint\` within ${remainingGrace} turn(s). ` +
            `After turn ${state.persisted.graceTurns}, all tools except \`checkpoint\`${state.persisted.memoryStore ? " and \`memory_store\`" : ""} will be HARD-LOCKED.`
          : level === "warning"
            ? `[CONTEXT WARNING: ${usage}. Reach a clean checkpoint soon and call \`checkpoint\` to free context.]`
            : level === "notice"
              ? `[CONTEXT NOTICE: ${usage} used.]`
              : null;

    updateFooterStatus(ctx);
    saveState(ctx); // persist overBudgetTurns and the settle flags

    // The volatile budget state never enters the head — only the stable protocol
    // block (with its model-relative ceiling line) is appended to the system prompt.
    const coldNotice = state.coldNoticePending && !proposalList().length && !state.persisted.cut;
    state.coldNoticePending = false;
    const overflowNotice = state.overflowNoticePending && !customMessageSinceShrink(ctx, OVERFLOW_TAG);
    state.overflowNoticePending = false;
    const blocks: string[] = [];
    if (budgetAlert) {
      blocks.push(`<waypoint_budget level="${level}">\n${budgetAlert}\n</waypoint_budget>`);
    }
    if (overflowNotice) {
      blocks.push(
        `${OVERFLOW_TAG}\nThe provider rejected your last request as larger than its context size, and no checkpoint was on standby to compact with. ` +
          `Call \`checkpoint\` now (continueAfter: false, applyNow unset) so the next request can be compacted instead of rejected again.\n</waypoint_overflow>`
      );
    }
    if (coldNotice) {
      blocks.push(
        `<waypoint_cache_miss>\nThe first token was slow on the last turn, so your KV cache may have gone cold, and you had no checkpoint to compact with: the whole prefix was likely re-read. ` +
          `Expect this again on later cold turns. Maintain checkpoints from now on: when you finish a phase of work, call \`checkpoint\` (continueAfter: false, applyNow unset) so a future cold turn can compact instead of re-reading everything.\n</waypoint_cache_miss>`
      );
    }
    return {
      systemPrompt: (event.systemPrompt || "") + renderProtocolBlock(windowNow(ctx), state.persisted),
      ...(blocks.length
        ? {
            message: {
              customType: budgetAlert ? "waypoint_budget" : coldNotice ? "waypoint_cache_miss" : "waypoint_overflow",
              content: blocks.join("\n"),
              display: false,
              details: { tokens, budgetCeiling, budgetPercent, coldNotice, ...(level ? { level } : {}) }, // level: what budgetToldRank reads back
            },
          }
        : {}),
    };
  });

  // Gate tool execution when pending compaction OR when grace turns are exhausted
  pi.on("tool_call", async (event, ctx) => {
    if (!state.persisted.enabled) return;

    const memOk = event.toolName === "memory_store" && state.persisted.memoryStore;
    if (proposalList().some((p) => p.applyOnProposal) && !memOk) {
      return {
        block: true,
        reason:
          "checkpoint has already been scheduled for the end of this turn. Finish your response immediately so compaction can run.",
      };
    }

    const { budgetPercent } = getBudgetMetrics(ctx);
    if (
      budgetPercent >= 100 &&
      state.persisted.overBudgetTurns > state.persisted.graceTurns &&
      event.toolName !== "checkpoint" &&
      !(event.toolName === "memory_store" && state.persisted.memoryStore)
    ) {
      return {
        block: true,
        reason: `HARD CONTEXT LOCK: Context is at ${budgetPercent}% of budget and you exceeded the ${state.persisted.graceTurns}-turn grace period. Call checkpoint immediately.`,
      };
    }
  });

  // A run that crosses 100% between turn starts is told once, on a tool result. Nothing below
  // 100% is tagged, and nothing at all once the model has been told 100% since the last shrink.
  pi.on("tool_result", async (event, ctx) => {
    if (!state.persisted.enabled || event.toolName === "checkpoint") return;
    if (state.criticalTaggedThisRun) return;
    const { budgetPercent } = getBudgetMetrics(ctx);
    if (budgetPercent < 100 || budgetToldRank(ctx) >= 3) return;
    state.criticalTaggedThisRun = true;

    const tag = `${CRITICAL_TAG}: grace ${state.persisted.overBudgetTurns}/${state.persisted.graceTurns}. Call checkpoint now.]`;

    const existing = Array.isArray(event.content) ? event.content : [];
    return {
      content: [...existing, { type: "text", text: `\n${tag}` }],
    };
  });

  // Suppress pi's built-in auto-compaction; the checkpoint path never goes
  // through it (it elides in the `context` hook instead). A hard API overflow
  // still reaches pi as a backstop.
  pi.on("session_before_compact", async (event, _ctx) => {
    if (!state.persisted.enabled) return;
    if (event.reason === "threshold") {
      return { cancel: true };
    }
  });

  // The elision: every provider request carries
  // [checkpoint] + messages since the cut. pi's compaction is bypassed
  // entirely — the transcript file stays whole; only the window shrinks.
  // If the stored boundary no longer matches the transcript (fork, tree
  // navigation, context edits), elide nothing rather than drop live messages:
  // drop the cut (the checkpoint still rides this request's head) and let the
  // user/agent re-establish it with a fresh checkpoint once context grows.
  pi.on("context", (event: any, ctx: ExtensionContext) => {
    if (!state.persisted.enabled) return;
    const msgs: any[] = Array.isArray(event?.messages) ? event.messages : [];
    state.contextBody = msgs; // the transcript before this hook elides it, for a cut applied later in this request
    state.lastSentCutAt = null;
    const cut = state.persisted.cut;
    if (!cut) {
      const collapsed = collapseRetriedPrompts(msgs);
      return collapsed === msgs ? undefined : { messages: collapsed };
    }
    if (boundaryMatches(ctx, msgs, cut)) {
      // Collapse after slicing: the cut's prefixCount indexes the raw transcript.
      const tail = collapseRetriedPrompts(msgs.slice(cut.prefixCount));
      noteElidedRequest(cut, tail);
      return { messages: [checkpointMessage(cut), ...tail] };
    }
    const checkpoint = checkpointMessage(cut);
    state.persisted.cut = null;
    saveState(ctx);
    ctx.ui?.notify?.(
      "waypoint: the cut boundary no longer matches the transcript (fork/navigation/context edit?) — the cut was dropped and history is not elided. The checkpoint still rides this request; a fresh checkpoint re-establishes elision.",
      "warning"
    );
    return { messages: [checkpoint, ...collapseRetriedPrompts(msgs)] };
  });

  // Apply pending checkpoints on the outgoing request when forced (applyNow / checkpoint now / hard lock),
  // or when the request is about to exceed the model window. If no usable checkpoint is on standby
  // at the window edge, an emergency cut keeps the request sendable.
  pi.on("context_with_system", async (event: any, ctx: ExtensionContext) => {
    if (!state.persisted.enabled) return;
    const messages: any[] = Array.isArray(event?.messages) ? event.messages : [];
    const { tokens, physicalWindow } = getBudgetMetrics(ctx);
    const headTokens = Math.max(0, state.persisted.cacheFloorTokens - state.persisted.floorCheckpointTokens);
    let bodyTokens = 0;
    for (const m of messages) if (m?.role !== "system") bodyTokens += estimateMessageTokens(m);
    const nearWindow = physicalWindow > 0 && Math.max(tokens, headTokens + bodyTokens) >= physicalWindow;
    const p = latestProposal();
    const hardLimit = state.persisted.overBudgetTurns > state.persisted.graceTurns;
    const shouldApply = !!p && (p.applyOnProposal || hardLimit || nearWindow);
    if (shouldApply) {
      const out = cutForRequest(ctx, messages);
      if (out) {
        const n = out.rolledUp;
        ctx.ui?.notify?.(`Applied ${n > 1 ? `${n} rolled-up checkpoints` : "checkpoint"} before this turn.`, "info");
        return { messages: out.messages };
      }
    }
    if (nearWindow) {
      const out = cutForRequest(ctx, messages, true);
      if (out) return { messages: out.messages };
    }
    return;
  });

  // Execute queued checkpoint as soon as the agent turn settles
  pi.on("agent_end", async (event, ctx) => {
    state.latestCtx = ctx;
    state.isBusy = false;
    state.lastActiveAt = Date.now();
    clearRequestWatch();
    state.cacheTimeoutReplay = null;
    const overflow = state.overflowFailure;
    state.overflowFailure = null;
    state.turnReplay = null;
    if (Array.isArray((event as any)?.messages)) {
      for (let i = (event as any).messages.length - 1; i >= 0; i--) {
        const m = (event as any).messages[i];
        if (m?.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted") {
          state.lastAssistantMessage = m;
          break;
        }
      }
    }
    updateFooterStatus(ctx);

    if (!state.persisted.enabled) return;
    if (overflow) recoverFromOverflow(ctx, overflow.replay);
    else state.overflowRetried = false; // a clean run: the next overflow gets its own retry
    const ps = proposalList();
    const p = latestProposal();
    if (p) {
      const hardLimit = state.persisted.overBudgetTurns > state.persisted.graceTurns;
      if (p.applyOnProposal || hardLimit) {
        applyProposals(ctx, { deliver: true });
      } else if (!p.announced) {
        for (const x of ps) x.announced = true;
        saveState(ctx);
        ctx.ui?.notify?.(decisionText(ctx, p), "info");
      }
    }
  });

  pi.on("message_update", async (event: any, ctx) => {
    const t = event?.assistantMessageEvent?.type;
    if (t === "text_delta" || t === "thinking_delta" || t === "toolcall_delta") {
      state.turnReplay = null; // a response has started: a later overflow is not this run's first request
      if (state.requestWatchArmed) noteFirstToken(ctx);
    }
  });

  pi.on("message_end", async (event: any, ctx) => {
    const msg = event?.message;
    if (msg?.role !== "assistant") return;
    if (msg.stopReason === "error" && OVERFLOW_ERROR.test(String(msg.errorMessage ?? ""))) {
      // Held until agent end: pi may retry the request first, and the run's outcome decides.
      state.overflowFailure = { replay: state.turnReplay };
      return;
    }
    // A failed attempt is not a first token: pi may auto-retry it within the same run, and
    // the watch must keep running across the backoff. Nor is its duration a warm sample.
    if (msg.stopReason === "error" || msg.stopReason === "aborted") return;
    state.overflowFailure = null;
    state.turnReplay = null; // a response came back: a later overflow in this run is not a first-request overflow
    state.lastAssistantMessage = msg;
    measureFloorFrom(ctx, msg);
    if (state.requestWatchArmed) {
      // No streamed delta seen (or provider doesn't emit message_update): completion counts as first response.
      noteFirstToken(ctx);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    state.latestCtx = ctx;
    clearRequestWatch();
    state.cacheTimeoutReplay = null;
    if (!state.persisted.enabled || !state.persisted.settleCompact) return;
    if (event.aborted || proposalList().length) return;
    if (state.persisted.settleCompacted || state.persisted.settleNudgePending) return;
    if (isOneShotAutomationSession(ctx) || isNoReplyMessage(settledAssistantMessage(ctx))) return;
    state.persisted.settleNudgePending = true;
    saveState(ctx);
    pi.sendUserMessage(SETTLE_COMPACT_POKE, { deliverAs: "steer" });
  });
}