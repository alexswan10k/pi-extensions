// node extensions/waypoint.test.mjs
// Durability of waypoint state across process restarts. Phase 1 runs a
// "session" that enables the extension, stores KV notes, queues a checkpoint
// checkpoint and mutates budget/idle/grace state; phase 2 boots a fresh
// extension instance against the same workspace and asserts everything —
// including the queued checkpoint — is restored and enforced. No pi, no model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sp-"));
fs.mkdirSync(path.join(dir, ".pi", "memory"), { recursive: true }); // legacy-state tests write here
const mod = await import("./waypoint.ts");

const BRANCH = [
	{ id: "e1", type: "message", message: { role: "user", content: "build the daemon" } },
	{ id: "e2", type: "message", message: { role: "assistant", content: "on it" } },
	{ id: "e3", type: "message", message: { role: "user", content: "also add a watchdog" } },
];

// Sessions persist their branch across boots, as a session file does: a restart is a new
// extension instance over the same branch, and its state entries are the only store.
const branches = new Map();
function boot(sessionId, { tokens = 1000, branch: given, model, window, probe, cwd = dir } = {}) {
	const branch = given ?? branches.get(sessionId) ?? BRANCH.map((e) => ({ ...e }));
	branches.set(sessionId, branch);
	const tools = {};
	const commands = {};
	const events = {};
	const notifyLog = [];
	const sent = [];
	const activeTools = ["bash", "read"];
	const confirmQueue = [];
	const confirmCalls = [];
	const selectQueue = [];
	const inputQueue = [];
	const pi = {
		on: (name, fn) => { events[name] = fn; },
		registerTool: (t) => { tools[t.name] = t; },
		registerCommand: (n, o) => { commands[n] = o; },
		setActiveTools: (arr) => { activeTools.splice(0, activeTools.length, ...arr); },
		getActiveTools: () => [...activeTools],
		sendUserMessage: (msg, opts) => { sent.push({ msg, opts }); },
		// pi appends extension entries to the session file; they sit on the branch
		appendEntry: (customType, data) => {
			branch.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)), id: `x${branch.length}`, parentId: null });
		},
	};
	const abortCalls = [];
	const ctx = {
		cwd,
		model,
		...(probe ? { modelRegistry: { streamSimple: (m, c, o) => ({ result: async () => probe(m, c, o) }) } } : {}),
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => path.join(dir, `${sessionId}.jsonl`),
			getBranch: () => branch,
			// What pi sends: the visible branch minus entries whose context edit has a null replacement.
			buildSessionProjection: () => projectBranch(branch),
		},
		getContextUsage: () => ({ contextWindow: window ?? model?.contextWindow ?? 100000, tokens }),
		abort: () => { abortCalls.push(Date.now()); },
		ui: {
			notify: (m) => notifyLog.push(String(m)),
			setStatus: () => {},
			confirm: async (title, message) => {
				confirmCalls.push({ title, message });
				return confirmQueue.shift() ?? false; // default to rejection: forgetting to approve must not silently apply
			},
			select: async () => selectQueue.shift() ?? "keep",
			input: async () => inputQueue.shift(),
		},
	};
	mod.default(pi);
	const memoryFile = path.join(dir, ".pi", "memory", `${sessionId}.json`); // legacy location, for migration tests
	const readMemory = () => {
		const e = [...branch].reverse().find((x) => x.type === "custom" && x.customType === "waypoint_state");
		return e ? JSON.parse(JSON.stringify(e.data)) : {};
	};
	return { ctx, tools, commands, events, notifyLog, sent, activeTools, memoryFile, readMemory, confirmQueue, confirmCalls, selectQueue, inputQueue, abortCalls, branch };
}
// pi's projection of a branch: one row per entry with the messages it projects to (none when a
// context edit with a null replacement removes it), each row keyed by its source entry.
function projectBranch(branch) {
	const removed = new Set(branch.filter((e) => e.type === "context_edit" && e.replacement === null).map((e) => e.targetId));
	const entries = [];
	for (const e of branch) {
		if (e.type === "message" && e.message?.role !== "system") {
			entries.push({ sourceEntry: e, messages: removed.has(e.id) ? [] : [e.message] });
		} else if (e.type === "custom_message") {
			entries.push({ sourceEntry: e, messages: [{ role: "custom", content: e.content }] });
		}
	}
	return { entries, messages: entries.flatMap((x) => x.messages) };
}
const toolCall = (s, name) => s.events.tool_call({ toolName: name }, s.ctx);
const notified = (s) => s.notifyLog.join("\n---\n");

// ---- Phase 1: a session does work and is then "killed" mid-crisis -------------
const s1 = boot("sess-a");
await s1.events.session_start({}, s1.ctx);
assert.equal(s1.activeTools.includes("checkpoint"), true, "compaction tools active by default");
assert.equal(s1.activeTools.includes("memory_store"), true, "memory tool active by default");
assert.equal(s1.activeTools.includes("goal_set"), false, "goal tool hidden until goal opt-in");
assert.equal(s1.activeTools.includes("wake_defer"), true, "deferral tool active with the default idle nudge");
await s1.events.before_agent_start({ systemPrompt: "base" }, s1.ctx); // persists the fresh defaults
assert.equal(s1.readMemory().budgetTokens, null, "default ceiling is window minus headroom");
assert.equal(s1.readMemory().keepAwakeMinutes, 0, "repeating wake cron off by default");
assert.equal(s1.readMemory().idleCompactMinutes, 45, "one idle self-compact nudge after 45m by default");
assert.equal(s1.readMemory().goalSeedRequested, false, "no goal by default");
assert.ok(globalThis.__pi_waypoint_timer_v1__, "idle-nudge watchdog installed by default");

// Phase 1 checkpoints force-apply at turn end (applyNow), the agent-done path.
await s1.commands["waypoint"].handler("on here", s1.ctx);
await s1.commands["waypoint"].handler("budget 70k", s1.ctx);
await s1.commands["waypoint"].handler("wake once 10", s1.ctx);
await s1.commands["waypoint"].handler("wake every 5", s1.ctx);
assert.equal(s1.activeTools.includes("goal_set"), true, "goal_set declared after opt-in");
const memGoal = s1.readMemory();
assert.equal(memGoal.pinnedContext?.source, "seed", "goal seeded at enable time");
assert.match(memGoal.pinnedContext?.text ?? "", /also add a watchdog/, "seed goal comes from the anchor");

const upsert = { action: "upsert", key: "goal", title: "Goal", body: "build the daemon" };
await s1.tools.memory_store.execute("t1", upsert, undefined, undefined, s1.ctx);
await s1.tools.memory_store.execute("t2", { action: "upsert", key: "arch", title: "Arch", body: "single process, unix socket" }, undefined, undefined, s1.ctx);

await s1.tools.checkpoint.execute("t3", {
	summary: "daemon scaffold done; watchdog next",
	keepFirstTurns: 0, // below the floor: must be clamped at extraction time
	continueAfter: false,
	applyNow: true,
}, undefined, undefined, s1.ctx);

let mem = s1.readMemory();
assert.equal(mem.enabled, true, "enabled persisted");
assert.equal(mem.budgetTokens, 70000, "budget persisted");
assert.equal(mem.idleCompactMinutes, 10, "idle persisted");
assert.equal(mem.keepAwakeMinutes, 5, "keep-awake persisted");
assert.equal(mem.anchorEntryId, "e3", "anchor persisted");
assert.equal(mem.minPinnedTurns, 1, "floor persisted");
assert.equal(Object.keys(mem.kv).length, 2, "kv persisted");
assert.equal(mem.memoryStore, true, "memory store on by default for non-orca sessions");
assert.equal(mem.proposals?.[0]?.summary, "daemon scaffold done; watchdog next", "proposed checkpoint persisted");
assert.equal(mem.proposals?.length, 1, "one proposal persisted");
assert.equal("pendingCompaction" in mem, false, "no queued in-between state: proposals apply straight to a cut");
assert.equal(mem.proposals?.[0]?.keepFirstTurns, 0, "raw keepFirstTurns stored; floor applies at extraction");

// ---- Phase 2: fresh process resumes the same session --------------------------
const s2 = boot("sess-a", { tokens: 95000 }); // 95000/70000 = 136% of ceiling
await s2.events.session_start({}, s2.ctx);
assert.equal(s2.activeTools.includes("checkpoint"), true, "checkpoint re-declared after restart");
assert.equal(s2.activeTools.includes("memory_store"), true, "memory_store re-declared after restart");
assert.equal(s2.activeTools.includes("goal_set"), true, "goal_set re-declared after restart");
assert.match(notified(s2), /restored/i, "restart notice about the queued checkpoint");

// KV survived
const list = await s2.tools.memory_store.execute("l1", { action: "list" }, undefined, undefined, s2.ctx);
assert.match(list.content[0].text, /goal/, "KV entry 'goal' survived restart");
assert.match(list.content[0].text, /arch/, "KV entry 'arch' survived restart");

// Budget directive is delivered as a custom message, never as volatile head bytes
const beforeOut = await s2.events.before_agent_start({ systemPrompt: "base" }, s2.ctx);
assert.match(beforeOut.systemPrompt, /Waypoint & Context Protocol/, "static protocol present in head");
assert.doesNotMatch(beforeOut.systemPrompt, /CRITICAL CONTEXT ALERT/, "volatile budget text kept out of the cached head");
assert.doesNotMatch(beforeOut.systemPrompt, /No session goal set/, "goal nudge not emitted once a goal exists");
assert.match(beforeOut.message?.content ?? "", /CRITICAL CONTEXT ALERT/, "over-budget directive delivered as a message after restart");
assert.equal(s2.readMemory().overBudgetTurns, 1, "grace counter persisted");

// Status reflects restored state
await s2.commands["waypoint"].handler("status", s2.ctx);
const statusOut = notified(s2);
assert.match(statusOut, /ENABLED/, "status: enabled restored");
assert.match(statusOut, /ceiling override/, "status bar uses restored ceiling override");
assert.match(statusOut, /wake every 5m/, "wake-every restored");
assert.match(statusOut, /wake once 10m/, "wake-once restored");
assert.match(statusOut, /seeded/, "goal restored");
assert.match(statusOut, /anchor: e3/, "anchor restored");

// A restored forced (applyNow) checkpoint keeps blocking tools until it applies at turn end
const proposalTool = await toolCall(s2, "bash");
assert.equal(proposalTool?.block, true, "a restored forced checkpoint still blocks tools");

// `compact` no-ops while a checkpoint is pending (its force path is asserted after agent_end)
await s2.commands["waypoint"].handler("checkpoint now", s2.ctx);
assert.match(notified(s2), /already queued/i, "compact reports the pending checkpoint instead of steering");

// Checkpoint composition is verified through the elision itself: agent_end
// applies the queued checkpoint as a cut, persisted in memory state, exactly
// what the `context` hook elides from provider requests.
const fullMsgs = BRANCH.map((e) => e.message);
const applyCut = async (s) => {
	await s.events.agent_end({}, s.ctx);
	return s.readMemory().cut;
};

// ---- Episode A: the pre-existing queued checkpoint (goal override first) ---
await s2.commands["waypoint"].handler("goal set ALWAYS RUN THE FOO TESTS BEFORE DONE", s2.ctx);
await s2.commands["waypoint"].handler("goal show", s2.ctx);
assert.match(notified(s2), /ALWAYS RUN THE FOO TESTS/, "goal show reflects the user override");
await s2.commands["waypoint"].handler("status", s2.ctx);
assert.match(notified(s2), /custom \(user/, "status reports a custom user pin");

// agent_end applies the restored checkpoint as a cut
const cutA = await applyCut(s2);
assert.ok(cutA, "queued checkpoint applied at turn end");
assert.match(cutA.checkpoint, /<pinned_context source="user"/, "user goal wins at checkpoint time");
assert.match(cutA.checkpoint, /ALWAYS RUN THE FOO TESTS/, "user goal baked verbatim into the checkpoint");
assert.doesNotMatch(cutA.checkpoint.split("</pinned_context>")[0], /also add a watchdog/, "seed discarded after user override");
assert.match(cutA.checkpoint, /<working_memory/, "working memory baked into the checkpoint");
assert.match(cutA.checkpoint, /<compaction_summary>\ndaemon scaffold done/, "agent summary baked into the checkpoint");
assert.equal(s2.readMemory().proposals.length, 0, "checkpoint cleared after application");
assert.equal(s2.readMemory().overBudgetTurns, 0, "grace counter reset after checkpoint");
assert.equal(s2.readMemory().cut.prefixCount, 3, "cut covers the three visible pre-cut messages");

// The context hook elides the pre-cut history: checkpoint rides the head,
// the raw tail after the anchor is kept.
const elidedA = await s2.events.context({ messages: fullMsgs }, s2.ctx);
assert.equal(elidedA.messages.length, 1, "pre-cut history fully elided at the boundary");
assert.equal(elidedA.messages[0].role, "compactionSummary", "checkpoint rides the head of the request");
assert.match(elidedA.messages[0].summary, /daemon scaffold done/, "checkpoint content shipped as the compactionSummary");
const grown = [...fullMsgs, { role: "assistant", content: [{ type: "text", text: "working on it" }] }];
const elidedB = await s2.events.context({ messages: grown }, s2.ctx);
assert.equal(elidedB.messages.length, 2, "post-cut messages are kept after the checkpoint");
assert.equal(elidedB.messages[1].content[0].text, "working on it", "the live tail survives elision");
// Boundary mismatch (e.g. fork/navigation): nothing is dropped; the checkpoint
// is prepended and history passes through, with a one-time warning.
const mismatch = await s2.events.context({ messages: fullMsgs.slice(0, 2) }, s2.ctx);
assert.equal(mismatch.messages.length, 3, "mismatch: checkpoint + full history, nothing dropped");
assert.equal(mismatch.messages[0].role, "compactionSummary", "mismatch: checkpoint still injected");
assert.match(notified(s2), /history is not elided/, "mismatch warns the user");
assert.equal(s2.readMemory().cut, null, "mismatch drops the unreliable cut boundary");

const unblocked = await toolCall(s2, "bash");
assert.equal(unblocked?.block, undefined, "tools unblocked after checkpoint executed");

// Compact-command: user forces a checkpoint request (steer); not blocked by empty queue
await s2.commands["waypoint"].handler("checkpoint now", s2.ctx);
assert.match(s2.sent.at(-1).msg, /force_compact/, "compact sends a force_compact steer");
assert.equal(s2.readMemory().proposals.length, 0, "no checkpoint is pending right now");

// ---- Episode B: approve an agent goal rewrite -----------------------------
s2.confirmQueue.push(false); // user rejects the agent's proposal
const rejected = await s2.tools.goal_set.execute("t8", { text: "AGENT MANDATE V2", reason: "goal changed" }, undefined, undefined, s2.ctx);
assert.match(rejected.content[0].text, /rejected/i, "rejected rewrite is not applied");
assert.equal(s2.readMemory().pinnedContext?.text, "ALWAYS RUN THE FOO TESTS BEFORE DONE", "goal unchanged after rejection");

s2.confirmQueue.push(true); // user approves
const approved = await s2.tools.goal_set.execute("t9", { text: "AGENT MANDATE V2", reason: "goal changed" }, undefined, undefined, s2.ctx);
assert.equal(approved.details?.applied, true, "approved rewrite reports applied");
assert.equal(s2.readMemory().pinnedContext?.source, "agent", "agent rewrite persisted with source=agent");
assert.equal(s2.readMemory().pinnedContext?.text, "AGENT MANDATE V2");

await s2.tools.checkpoint.execute("t10", { summary: "checkpoint after agent rewrite", continueAfter: false, applyNow: true }, undefined, undefined, s2.ctx);
const cutB = await applyCut(s2);
assert.match(cutB.checkpoint, /AGENT MANDATE V2/, "agent goal baked into the checkpoint");
assert.doesNotMatch(cutB.checkpoint.split("</pinned_context>")[0], /ALWAYS RUN THE FOO TESTS/, "user override replaced by the approved agent goal");

// ---- Episode C: goal clear renders the empty marker ------------------------
await s2.commands["waypoint"].handler("goal clear", s2.ctx);
await s2.tools.checkpoint.execute("t11", { summary: "checkpoint after clear", continueAfter: false, applyNow: true }, undefined, undefined, s2.ctx);
const cutC = await applyCut(s2);
assert.doesNotMatch(cutC.checkpoint, /<pinned_context/, "cleared goal renders no block at all");

// ---- Episode D: goal reset re-seeds from the branch -------------------------
await s2.commands["waypoint"].handler("goal reset", s2.ctx);
assert.equal(s2.readMemory().pinnedContext, null, "goal reset returns to unseeded state");
await s2.tools.checkpoint.execute("t12", { summary: "checkpoint after reset", continueAfter: false, applyNow: true }, undefined, undefined, s2.ctx);
const cutD = await applyCut(s2);
assert.match(cutD.checkpoint, /also add a watchdog/, "reset re-seeds from the branch");

// ---- Episode E: pin here pins the latest user message verbatim --------------
await s2.commands["waypoint"].handler("goal here", s2.ctx);
assert.equal(s2.readMemory().pinnedContext?.source, "user", "goal here stores a user goal");
assert.match(s2.readMemory().pinnedContext?.text ?? "", /watchdog/, "goal here captured the latest user message");
assert.match(s2.readMemory().pinnedContext?.text ?? "", /\[Goal pinned from the current user message\]/, "goal here tags its provenance");

// ---- Phase 3: corrupt memory file degrades to safe defaults --------------------
// a newest state entry with no usable fields: restores to defaults, as a corrupt file did
branches.get("sess-a").push({ type: "custom", customType: "waypoint_state", data: "not state", id: "corrupt", parentId: null });
const s3 = boot("sess-a");
await s3.events.session_start({}, s3.ctx);
const s3out = notified(s3);
assert.doesNotMatch(s3out, /restored/, "corrupt file: nothing restored");
assert.equal(s3.activeTools.includes("checkpoint"), true, "corrupt file: compaction falls back to on");
assert.equal(s3.activeTools.includes("goal_set"), false, "corrupt file: goal stays opt-in");

// ---- Phase 4: a different session does not see this session's state ------------
const s4 = boot("sess-b");
await s4.events.session_start({}, s4.ctx);
assert.equal(fs.existsSync(path.join(dir, ".pi", "memory", "sess-b.json")), false, "other sessions get no reuse of this session's memory file");
await s4.commands["waypoint"].handler("checkpoint now", s4.ctx);
assert.match(s4.sent.at(-1).msg, /force_compact/, "compact works by default, no opt-in needed");
await s4.commands["waypoint"].handler("goal", s4.ctx);
assert.match(notified(s4), /No goal set/i, "goal reports none by default instead of refusing");
await s4.commands["waypoint"].handler("off", s4.ctx);
await s4.commands["waypoint"].handler("checkpoint now", s4.ctx);
assert.match(notified(s4), /disabled/i, "compact refuses while disabled");
await s4.commands["waypoint"].handler("goal", s4.ctx);
assert.match(notified(s4), /disabled/i, "goal refuses while disabled");
await s4.commands["waypoint"].handler("on", s4.ctx);
const list4 = await s4.tools.memory_store.execute("l4", { action: "list" }, undefined, undefined, s4.ctx);
assert.match(list4.content[0].text, /empty/i, "fresh session starts with an empty KV store");

// ---- Phase 5: minPinnedTurns below the floor in storage is clamped on load ------
branches.get("sess-a").push({ type: "custom", customType: "waypoint_state", data: { enabled: true, minPinnedTurns: 0, budgetRatio: 0.85, goalSeedRequested: true, pinnedContext: { text: 42, source: 9, updatedAt: 5 } }, id: "p5", parentId: null });
const s5 = boot("sess-a");
await s5.events.session_start({}, s5.ctx); // must not crash; malformed pinnedContext loads as unseeded
await s5.commands["waypoint"].handler("status", s5.ctx);
assert.match(notified(s5), /seed pending \(floor 1 turn/, "minPinnedTurns=0 loads as floor 1; malformed goal drops to unseeded");

// ---- Phase 6: dead anchor still yields a seed (root fallback, with a warning) ---
fs.writeFileSync(
	path.join(dir, ".pi", "memory", "sess-dead.json"),
	JSON.stringify({
		enabled: true,
		goalSeedRequested: true,
		anchorEntryId: "no-such-entry",
		pendingCompaction: { summary: "checkpoint despite dead anchor", keepFirstTurns: 0, continueAfter: false },
	})
);
const s6 = boot("sess-dead");
await s6.events.session_start({}, s6.ctx);
await s6.events.agent_end({}, s6.ctx);
const deadCut = s6.readMemory().cut;
assert.match(deadCut.checkpoint, /build the daemon/, "dead anchor falls back to session-root seed");
assert.match(notified(s6), /anchor no longer resolves/i, "dead anchor fallback notifies the user");
assert.equal(s6.readMemory().pinnedContext?.source, "seed", "root fallback persists a real seed, not an empty pin");

// ---- Phase 7: hard grace lock blocks goal_set too ----------------------------
fs.writeFileSync(
	path.join(dir, ".pi", "memory", "sess-lock.json"),
	JSON.stringify({ enabled: true, overBudgetTurns: 6 })
);
const s7 = boot("sess-lock", { tokens: 95000 }); // 95000/65000 = 146% of the default ceiling
await s7.events.session_start({}, s7.ctx);
const beforeLock = await s7.events.before_agent_start({ systemPrompt: "base" }, s7.ctx);
assert.match(beforeLock.message?.content ?? "", /HARD CONTEXT LOCK/, "grace period expired: hard lock directive fires as a message");
assert.doesNotMatch(beforeLock.systemPrompt, /HARD CONTEXT LOCK/, "head stays static under the hard lock");
assert.equal((await toolCall(s7, "goal_set"))?.block, true, "goal_set is hard-blocked past the grace lock");
assert.equal((await toolCall(s7, "memory_store"))?.block, undefined, "memory_store stays available in the lock");

// ---- Phase 8: enable-time goal flow (edit / skip) ---------------------------
const s8 = boot("sess-goal");
s8.selectQueue.push("edit");
s8.inputQueue.push("EDITED GOAL TEXT");
await s8.events.session_start({}, s8.ctx);
await s8.commands["waypoint"].handler("on here", s8.ctx);
assert.equal(s8.readMemory().pinnedContext?.text, "EDITED GOAL TEXT", "edit flow stores the edited goal");
assert.equal(s8.readMemory().pinnedContext?.source, "user", "edited goal is a user goal");

const s9 = boot("sess-skip");
s9.selectQueue.push("skip");
await s9.events.session_start({}, s9.ctx);
await s9.commands["waypoint"].handler("on here", s9.ctx);
assert.equal(s9.readMemory().pinnedContext, null, "skip leaves no goal at all");
assert.equal(s9.readMemory().goalSeedRequested, false, "skip never re-seeds lazily");
const skipOut = await s9.events.before_agent_start({ systemPrompt: "base" }, s9.ctx);
assert.doesNotMatch(skipOut.systemPrompt, /No session goal set/, "skip disables the no-goal nudge");

// ---- Phase 9: the cut applies even when pi could never compact -------------
fs.writeFileSync(path.join(dir, ".pi", "memory", "sess-fail.json"), JSON.stringify({ enabled: true }));
const s10 = boot("sess-fail");
await s10.events.session_start({}, s10.ctx);
assert.equal(s10.activeTools.includes("wake_defer"), true, "wake_defer declared with the default 45m idle nudge");
await s10.tools.checkpoint.execute("f1", { summary: "mid-flight checkpoint", continueAfter: false, applyNow: true }, undefined, undefined, s10.ctx);
assert.equal(s10.readMemory().proposals?.[0]?.summary, "mid-flight checkpoint", "checkpoint proposed at tool time");
await s10.events.agent_end({}, s10.ctx);
assert.equal(s10.readMemory().proposals.length, 0, "checkpoint applied at turn end");
assert.ok(s10.readMemory().cut, "cut boundary persisted — no pi compaction involved");
assert.match(s10.readMemory().cut.checkpoint, /mid-flight checkpoint/, "agent summary baked into the checkpoint");
assert.doesNotMatch(s10.readMemory().cut.checkpoint, /<pinned_context/, "no goal means no pinned_context block");
const failMsgs = BRANCH.map((e) => e.message);
const failElided = await s10.events.context({ messages: failMsgs }, s10.ctx);
assert.equal(failElided.messages.length, 1, "pre-cut history elided even for a tiny session");
assert.equal(failElided.messages[0].role, "compactionSummary", "checkpoint rides the head");
assert.match(failElided.messages[0].summary, /mid-flight checkpoint/, "checkpoint content shipped to the model");

// ---- Phase 10: wake deferral ---------------------------------------------------
const s11 = boot("sess-defer");
await s11.events.session_start({}, s11.ctx);
await s11.commands["waypoint"].handler("on", s11.ctx);
await s11.commands["waypoint"].handler("wake every 5", s11.ctx);
await s11.tools.wake_defer.execute("d1", { minutes: 30 }, undefined, undefined, s11.ctx);
assert.ok(s11.readMemory().wakeDeferredUntil > Date.now() + 29 * 60_000, "deferral persisted");
const d1res = await s11.tools.wake_defer.execute("d1b", { minutes: 30 }, undefined, undefined, s11.ctx);
assert.equal(d1res.details.autoCompaction, undefined, "prefix at the floor => no auto-compaction");
assert.equal(s11.readMemory().proposals.length, 0, "at-floor deferral queues nothing");
assert.match(d1res.content[0].text, /Deferred 30m/, "deferral reports the requested minutes");
await s11.commands["waypoint"].handler("status", s11.ctx);
assert.match(notified(s11), /deferred 30m/, "status reports the deferral");
await s11.tools.wake_defer.execute("d2", { minutes: 0 }, undefined, undefined, s11.ctx);
assert.equal(s11.readMemory().wakeDeferredUntil, 0, "minutes 0 clears the deferral");
await s11.tools.wake_defer.execute("d3", { minutes: 20 }, undefined, undefined, s11.ctx);
assert.ok(s11.readMemory().wakeDeferredUntil > Date.now(), "deferral re-set for the config test");
await s11.commands["waypoint"].handler("wake every 15", s11.ctx);
assert.equal(s11.readMemory().wakeDeferredUntil, 0, "explicit user wake config clears the deferral");

// A 150m request applies IN FULL (no cap): at the floor, any sleep is cheap.
const d4 = await s11.tools.wake_defer.execute("d4", { minutes: 150 }, undefined, undefined, s11.ctx);
assert.ok(s11.readMemory().wakeDeferredUntil > Date.now() + 140 * 60_000, "150m deferral applies in full — no TTL cap");
assert.ok(s11.readMemory().wakeDeferredUntil <= Date.now() + 151 * 60_000, "deferral is exactly the requested window");
assert.equal(d4.details?.autoCompaction, undefined, "at-floor 150m sleep needs no compaction");
await s11.tools.wake_defer.execute("d4c", { minutes: 0 }, undefined, undefined, s11.ctx);
assert.equal(s11.readMemory().wakeDeferredUntil, 0, "cleared again for later phases");


// ============================================================================
// Phase 10b — the pressure gate at deferral time (local-cache pressure model)
// ============================================================================
{
  // Big prefix: 28k tokens vs the 15k bootstrap floor => gate = 25k => over.
  const s13 = boot("s13b", { tokens: 28000 });
  await s13.commands["waypoint"].handler("on", s13.ctx);
  await s13.commands["waypoint"].handler("budget 50k", s13.ctx); // headroom so 28k < ceiling
  await s13.tools.wake_defer.execute("g1", { minutes: 300, summary: "waiting for the CI run to finish" }, undefined, undefined, s13.ctx);
  const m13 = s13.readMemory();
  assert.ok(m13.wakeDeferredUntil > Date.now() + 290 * 60_000, "the 300m deferral the model asked for is honored in full");
  assert.ok(m13.proposals?.[0]?.applyOnProposal, "over the gate => a shrink checkpoint is proposed and marked to apply");
  assert.equal(m13.proposals?.[0]?.continueAfter, false, "auto-queue sleeps after shrinking, does not resume");
  assert.match(m13.proposals?.[0]?.summary, /waiting for the CI run/, "the agent's own summary is used for the checkpoint");

  // The agent that compacted FIRST (continueAfter: true) defers as-is: its summary wins.
  await s13.tools.checkpoint.execute("g2", { summary: "deliberate checkpoint: step 2 done", continueAfter: true }, undefined, undefined, s13.ctx);
  const d = await s13.tools.wake_defer.execute("g3", { minutes: 120 }, undefined, undefined, s13.ctx);
  const m13b = s13.readMemory();
  assert.match(m13b.proposals?.at(-1)?.summary, /deliberate checkpoint/, "the agent's own checkpoint summary is preserved (stacked latest)");
  assert.equal(m13b.proposals?.at(-1)?.continueAfter, true, "the agent chose to continue after its shrink");
  assert.ok(m13b.proposals.every((p) => p.applyOnProposal), "the deferral makes the whole stack apply");
  assert.ok(m13b.wakeDeferredUntil > Date.now() + 110 * 60_000, "and the deferral still holds for the full request");
  assert.equal(d.details.autoCompaction, undefined, "no second compaction overwrites the first");
}

// ---- Phase 11: the protocol head states the numeric ceiling, byte-stably --------
const s12 = boot("sess-ceiling", { model: { contextWindow: 200000 } });
await s12.events.session_start({}, s12.ctx);
await s12.commands["waypoint"].handler("on", s12.ctx);
await s12.commands["waypoint"].handler("budget 50k", s12.ctx);
const p1 = await s12.events.before_agent_start({ systemPrompt: "base" }, s12.ctx);
const p2 = await s12.events.before_agent_start({ systemPrompt: "base" }, s12.ctx);
assert.equal(p1.systemPrompt, p2.systemPrompt, "protocol head is byte-stable turn to turn");
assert.match(p1.systemPrompt, /50k tokens \(of the 200k-token/, "override 50k is the ceiling in a 200k window");
assert.match(p1.systemPrompt, /pi's own context bar/i, "the two percentage bases are distinguished");
assert.match(p1.systemPrompt, /wake_defer/, "deferral tool is documented in the protocol");
assert.match(p1.systemPrompt, /auto-compacts first when the prefix is 25k\+ \(or 5k\+ above the post-compact floor/, "protocol teaches the relative pressure gate");

// ---- Phase 10c — legacy memory file (no floor field) still gates correctly ----
{
  const s14 = boot("s14b", { tokens: 28000 });
  await s14.commands["waypoint"].handler("on", s14.ctx);
  const legacy = s14.readMemory();
  delete legacy.cacheFloorTokens; // simulate a file written by pre-floor code
  fs.writeFileSync(s14.memoryFile, JSON.stringify(legacy));
  await s14.events.session_start({}, s14.ctx);
  const d = await s14.tools.wake_defer.execute("m1", { minutes: 60 }, undefined, undefined, s14.ctx);
  assert.equal(d.details.autoCompaction, true, "legacy file => bootstrap floor => 28k is over the gate (NaN-safe)");
  assert.ok(s14.readMemory().cacheFloorTokens > 0, "the field is re-persisted on the next save");
}

// ---- Phase 12: off stops elision, on restores it ---------------------------
{
  const s = boot("sess-off");
  await s.events.session_start({}, s.ctx);
  await s.tools.checkpoint.execute("o1", { summary: "off/on elision", continueAfter: false, applyNow: true }, undefined, undefined, s.ctx);
  await s.events.agent_end({}, s.ctx);
  const msgs = BRANCH.map((e) => e.message);
  assert.equal((await s.events.context({ messages: msgs }, s.ctx)).messages.length, 1, "active cut elides history");
  await s.commands["waypoint"].handler("off", s.ctx);
  assert.equal(await s.events.context({ messages: msgs }, s.ctx), undefined, "/off stops the elision (hook no-ops)");
  await s.commands["waypoint"].handler("on", s.ctx);
  assert.equal((await s.events.context({ messages: msgs }, s.ctx)).messages.length, 1, "/on restores the persisted cut");
}

// ---- Phase 13: legacy files keep their grace/idle, junk scalars fall back ----
{
  const file = path.join(dir, ".pi", "memory", "sess-legacy.json");
  fs.writeFileSync(file, JSON.stringify({ enabled: true, budgetRatio: 0.85 })); // old fraction: ignored now
  const s = boot("sess-legacy");
  await s.events.session_start({}, s.ctx);
  await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
  assert.equal(s.readMemory().graceTurns, 5, "legacy opt-in keeps the 5-turn grace");
  assert.equal(s.readMemory().idleCompactMinutes, 15, "legacy opt-in keeps the 15m idle nudge");
  assert.equal(s.readMemory().budgetTokens, null, "legacy fraction ignored; window minus headroom");

  const junkFile = path.join(dir, ".pi", "memory", "sess-junk.json");
  fs.writeFileSync(junkFile, JSON.stringify({ enabled: true, budgetTokens: "nope", cacheFloorTokens: "x" }));
  const j = boot("sess-junk");
  await j.events.session_start({}, j.ctx);
  await j.events.before_agent_start({ systemPrompt: "base" }, j.ctx);
  assert.equal(j.readMemory().budgetTokens, null, "NaN budget falls back to the default");
  assert.equal(j.readMemory().cacheFloorTokens, 20000, "NaN floor falls back to bootstrap");
}

// ---- Phase 14: wake once re-enables a disabled session; goal_set("") clears --
{
  const s = boot("sess-rewake");
  await s.events.session_start({}, s.ctx);
  await s.commands["waypoint"].handler("off", s.ctx);
  assert.equal(s.readMemory().enabled, false, "off disables");
  await s.commands["waypoint"].handler("wake once 10", s.ctx);
  assert.equal(s.readMemory().enabled, true, "wake once re-enables compaction");
  assert.equal(s.activeTools.includes("wake_defer"), true, "deferral tool comes back with it");
  await s.commands["waypoint"].handler("goal set KEEP THIS", s.ctx);
  assert.equal(s.activeTools.includes("goal_set"), true, "goal opt-in activates goal_set");
  s.confirmQueue.push(true);
  await s.tools.goal_set.execute("c1", { text: "", reason: "no longer needed" }, undefined, undefined, s.ctx);
  assert.equal(s.readMemory().pinnedContext, null, "approved empty goal_set clears the goal");
  assert.equal(s.activeTools.includes("goal_set"), false, "goal_set hides again after the clear");
}

// ---- Phase 15: /reset upgrades legacy config without losing durable state ----
{
  const file = path.join(dir, ".pi", "memory", "sess-reset.json");
  fs.writeFileSync(file, JSON.stringify({
    enabled: false,
    budgetTokens: 85000,
    pinnedContext: { text: "KEEP THE GOAL", source: "user", updatedAt: "2026-01-01" },
    kv: { keep: { key: "keep", title: "Keep", body: "KEEP THE NOTE", updatedAt: "2026-01-01" } },
  }));
  const s = boot("sess-reset");
  await s.events.session_start({}, s.ctx);
  await s.commands["waypoint"].handler("reset", s.ctx);
  const m = s.readMemory();
  assert.equal(m.enabled, true, "reset re-enables");
  assert.equal(m.budgetTokens, null, "reset applies the default ceiling");
  assert.equal(m.graceTurns, 2, "reset applies the 2-turn grace");
  assert.equal(m.idleCompactMinutes, 45, "reset applies the 45m idle nudge");
  assert.equal(m.keepAwakeMinutes, 0, "no repeating cron after reset");
  assert.equal(m.pinnedContext.text, "KEEP THE GOAL", "goal preserved");
  assert.equal(m.kv.keep.body, "KEEP THE NOTE", "KV preserved");
  assert.match(notified(s), /kept/i, "reset reports what it preserves");
}

// ---- Phase 16: settle-time compaction poke (agent decides) ---------------------
{
  const s = boot("sess-settle");
  await s.events.session_start({}, s.ctx);
  await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
  assert.equal(s.readMemory().settleCompact, false, "settle poke off by default");
  assert.equal(s.readMemory().settleNudgePending, false, "no poke pending at boot");
  assert.equal(s.readMemory().settleCompacted, false, "no compaction recorded at boot");

  // One-liner to turn it on for this session
  await s.commands["waypoint"].handler("settle on", s.ctx);
  assert.equal(s.readMemory().settleCompact, true, "settle on persists");
  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 1, "one poke at settle");
  assert.match(s.sent[0].msg, /settle_compact_poke/, "poke carries the marker tag");
  assert.match(s.sent[0].msg, /checkpoint/, "poke asks the agent to compact");
  assert.match(s.sent[0].msg, /background/, "poke tells the agent to check background work");
  assert.equal(s.readMemory().settleNudgePending, true, "latch persisted after poke");

  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 1, "the poke's own settle does not re-poke");
  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: s.sent[0].msg }, s.ctx);
  assert.equal(s.readMemory().settleNudgePending, true, "synthetic poke prompt keeps the latch");
  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 1, "still no re-poke after a synthetic turn");

  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "new real request" }, s.ctx);
  assert.equal(s.readMemory().settleNudgePending, false, "a real prompt clears the latch");
  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 2, "the next real settle pokes again");

  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "another real request" }, s.ctx);
  await s.events.agent_settled({ aborted: true }, s.ctx);
  assert.equal(s.sent.length, 2, "aborted runs are not poked");

  await s.commands["waypoint"].handler("settle off", s.ctx);
  assert.equal(s.readMemory().settleCompact, false, "settle switch persists off");
  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "real request" }, s.ctx);
  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 2, "no poke while switched off");

  await s.commands["waypoint"].handler("settle on", s.ctx);
  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "real request" }, s.ctx);
  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 3, "settle on restores the poke");

  await s.commands["waypoint"].handler("off", s.ctx);
  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "real request" }, s.ctx);
  await s.events.agent_settled({ aborted: false }, s.ctx);
  assert.equal(s.sent.length, 3, "no poke when compaction is disabled");
}

// ---- Phase 17: settle compact wins; declined poke leaves the 45m second chance --
{
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realNow = Date.now;
  let tick = null;
  globalThis.setInterval = (fn) => { tick = fn; return 12345; };
  globalThis.clearInterval = () => {};
  delete globalThis.__pi_waypoint_timer_v1__;
  let now = realNow();
  Date.now = () => now;
  try {
    const compacted = boot("sess-settle-compacted", { tokens: 30000 });
    await compacted.events.session_start({}, compacted.ctx);
    await compacted.commands["waypoint"].handler("settle on", compacted.ctx);
    await compacted.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "work" }, compacted.ctx);
    await compacted.events.agent_settled({ aborted: false }, compacted.ctx);
    assert.equal(compacted.sent.length, 1, "settle pokes");
    await compacted.tools.checkpoint.execute("c1", { summary: "done and compacted", continueAfter: false, applyNow: true }, undefined, undefined, compacted.ctx);
    await compacted.events.agent_end({}, compacted.ctx);
    assert.equal(compacted.readMemory().settleCompacted, true, "compaction recorded for this cycle");
    await compacted.events.agent_settled({ aborted: false }, compacted.ctx);
    assert.equal(compacted.sent.length, 1, "no second poke once compacted");
    now += 46 * 60_000;
    await tick();
    assert.equal(compacted.sent.length, 1, "45m watchdog suppressed after settle compaction");

    const declined = boot("sess-settle-declined", { tokens: 30000 });
    await declined.events.session_start({}, declined.ctx);
    await declined.commands["waypoint"].handler("settle on", declined.ctx);
    await declined.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "work" }, declined.ctx);
    await declined.events.agent_end({}, declined.ctx);
    await declined.events.agent_settled({ aborted: false }, declined.ctx);
    assert.equal(declined.sent.length, 1, "settle pokes");
    await declined.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: declined.sent.at(-1).msg }, declined.ctx);
    await declined.events.agent_end({}, declined.ctx);
    await declined.events.agent_settled({ aborted: false }, declined.ctx);
    assert.equal(declined.sent.length, 1, "no re-poke when the agent declines");
    assert.equal(declined.readMemory().settleCompacted, false, "declined poke records no compaction");
    now += 46 * 60_000;
    await tick();
    assert.equal(declined.sent.length, 2, "45m watchdog fires as the second chance");
    assert.match(declined.sent.at(-1).msg, /keep_awake_tick/, "second chance is the idle pressure nudge");
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    Date.now = realNow;
    clearInterval(globalThis.__pi_waypoint_timer_v1__);
    delete globalThis.__pi_waypoint_timer_v1__;
  }
}

// ---- Housekeeping: atomic writes leave no tmp litter ---------------------------
const leftovers = fs.readdirSync(path.join(dir, ".pi", "memory")).filter((f) => f.includes(".tmp."));
assert.deepEqual(leftovers, [], "no .tmp files left behind");

clearInterval(globalThis.__pi_waypoint_timer_v1__);
// ---- Phase 18: proposals — the user decides when a checkpoint applies ------------
{
  const branch = BRANCH.map((e) => ({ ...e, message: { ...e.message } }));
  const pr = boot("sess-proposal", { branch, tokens: 40000 });
  await pr.events.session_start({}, pr.ctx);
  await pr.events.before_agent_start({ systemPrompt: "base" }, pr.ctx);

  // a standby checkpoint is not cut at turn end; the cache is probed before the next turn
  await pr.tools.checkpoint.execute("p1", { summary: "proposal summary", continueAfter: false }, undefined, undefined, pr.ctx);
  await pr.events.agent_end({}, pr.ctx);
  assert.equal(pr.readMemory().cut, null, "standby: no cut is applied at turn end");
  assert.equal(pr.readMemory().proposals?.[0]?.summary, "proposal summary", "the proposal waits");
  assert.equal(await pr.events.context({ messages: BRANCH.map((e) => e.message) }, pr.ctx), undefined, "standby: the window is unchanged");
  assert.match(notified(pr), /Checkpoint on standby/, "the user is told a checkpoint is waiting");
  assert.match(notified(pr), /Prefix 40k/, "the decision shows the prefix size");

  // the conversation keeps going; the proposal still cuts at the point it was made
  branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "more work after the proposal" } });
  branch.push({ id: "e5", type: "message", message: { role: "user", content: "and one more question" } });
  await pr.commands["waypoint"].handler("checkpoint apply", pr.ctx);
  const applied = pr.readMemory().cut;
  assert.ok(applied, "apply cuts the checkpoint");
  assert.equal(applied.prefixCount, 3, "cut stays at the proposal point, not the live end");
  assert.deepEqual(pr.readMemory().proposals, [], "applied proposals are cleared");
  const after = await pr.events.context({ messages: branch.filter((e) => e.type === "message").map((e) => e.message) }, pr.ctx);
  assert.equal(after.messages.length, 1 + 2, "checkpoint then the two turns that came after the proposal");

  // dismiss drops a proposal without applying it
  const dm = boot("sess-dismiss", { tokens: 40000 });
  await dm.events.session_start({}, dm.ctx);
  await dm.tools.checkpoint.execute("d1", { summary: "dropped", continueAfter: false }, undefined, undefined, dm.ctx);
  await dm.commands["waypoint"].handler("checkpoint dismiss", dm.ctx);
  assert.deepEqual(dm.readMemory().proposals, [], "dismiss clears proposals");
  await dm.events.agent_end({}, dm.ctx);
  assert.equal(dm.readMemory().cut, null, "dismissed proposal never applies");
  assert.match(notified(dm), /dropped/, "dismiss confirms");

  // extend mode keeps multiple checkpoints and rolls them up on apply
  const ex = boot("sess-extend", { branch: BRANCH.map((e)=>({ ...e })), tokens: 40000 });
  await ex.events.session_start({}, ex.ctx);
  await ex.tools.checkpoint.execute("e1", { summary: "first checkpoint", continueAfter: false, mode: "extend" }, undefined, undefined, ex.ctx);
  ex.ctx.sessionManager.getBranch().push({ id: "x4", type: "message", message: { role: "assistant", content: "more work" } });
  ex.ctx.sessionManager.getBranch().push({ id: "x5", type: "message", message: { role: "user", content: "continue" } });
  await ex.tools.checkpoint.execute("e2", { summary: "second checkpoint", continueAfter: true, nextObjective: "ship it", mode: "extend" }, undefined, undefined, ex.ctx);
  assert.equal(ex.readMemory().proposals.length, 2, "extend keeps both proposals");
  await ex.commands["waypoint"].handler("checkpoint apply", ex.ctx);
  const exCut = ex.readMemory().cut;
  assert.ok(exCut, "rolled-up checkpoint applied");
  assert.match(exCut.checkpoint, /Checkpoint 1\/2/, "rollup includes first checkpoint");
  assert.match(exCut.checkpoint, /Checkpoint 2\/2/, "rollup includes second checkpoint");
  assert.match(exCut.checkpoint, /first checkpoint/, "rollup includes first summary");
  assert.match(exCut.checkpoint, /second checkpoint/, "rollup includes second summary");
  assert.deepEqual(ex.readMemory().proposals, [], "proposals cleared after rollup apply");

  // default mode stacks; supersede replaces; applyNow forces the stack at turn end
  const st = boot("sess-stack", { branch: BRANCH.map((e) => ({ ...e })), tokens: 40000 });
  await st.events.session_start({}, st.ctx);
  await st.tools.checkpoint.execute("s1", { summary: "standby one", continueAfter: false }, undefined, undefined, st.ctx);
  await st.tools.checkpoint.execute("s2", { summary: "standby two", continueAfter: false }, undefined, undefined, st.ctx);
  assert.equal(st.readMemory().proposals.length, 2, "checkpoints stack by default");
  await st.tools.checkpoint.execute("s3", { summary: "replacement", continueAfter: false, mode: "supersede" }, undefined, undefined, st.ctx);
  assert.deepEqual(st.readMemory().proposals.map((p) => p.summary), ["replacement"], "supersede replaces the stack");
  await st.events.agent_end({}, st.ctx);
  assert.equal(st.readMemory().cut, null, "a standby does not apply at turn end");
  await st.tools.checkpoint.execute("s4", { summary: "done with phase", continueAfter: false }, undefined, undefined, st.ctx);
  const forced = await st.tools.checkpoint.execute("s5", { summary: "final", continueAfter: false, applyNow: true }, undefined, undefined, st.ctx);
  assert.match(forced.content[0].text, /applies at turn end/, "applyNow tells the agent it applies");
  const blocked = await st.events.tool_call({ toolName: "read" }, st.ctx);
  assert.ok(blocked?.block, "applyNow blocks further tool calls this turn");
  await st.events.agent_end({}, st.ctx);
  const stCut = st.readMemory().cut;
  assert.ok(stCut, "applyNow forces the cut at turn end");
  assert.match(stCut.checkpoint, /replacement[\s\S]*done with phase[\s\S]*final/, "the whole stack is rolled up, oldest first");
  assert.deepEqual(st.readMemory().proposals, [], "stack cleared after forced apply");

  // obsolete policy in a legacy memory file is ignored; applyNow still applies
  const legacyBranch = [...BRANCH.map((e) => ({ ...e })), { id: "st", type: "custom", customType: "waypoint_state", data: { enabled: true, policy: "always" } }];
  const ak = boot("sess-legacy-policy", { branch: legacyBranch, tokens: 40000 });
  await ak.events.session_start({}, ak.ctx);
  await ak.tools.checkpoint.execute("a0", { summary: "standby", continueAfter: false }, undefined, undefined, ak.ctx);
  await ak.events.agent_end({}, ak.ctx);
  assert.equal(ak.readMemory().cut, null, "legacy policy always no longer applies standbys at turn end");
  assert.equal(ak.readMemory().policy, undefined, "the obsolete policy is dropped from state");
  await ak.tools.checkpoint.execute("a1", { summary: "forced", continueAfter: false, applyNow: true }, undefined, undefined, ak.ctx);
  await ak.events.agent_end({}, ak.ctx);
  assert.ok(ak.readMemory().cut, "applyNow applies");
}

// ---- Phase 19: cold cache is detected by TTFT on real user turns ------------
// Fake timers: setTimeout records {fn, ms}; tests fire them by hand.
function fakeClock() {
	const real = { now: Date.now, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
	const clock = { now: 1_000_000, timers: [] };
	Date.now = () => clock.now;
	globalThis.setTimeout = (fn, ms) => { const id = clock.timers.length; clock.timers.push({ fn, ms, cleared: false, fired: false }); return id; };
	globalThis.clearTimeout = (id) => { if (clock.timers[id]) clock.timers[id].cleared = true; };
	clock.fire = (t) => { t.fired = true; t.fn(); };
	clock.pending = (ms) => clock.timers.filter((t) => !t.cleared && !t.fired && (ms === undefined || t.ms === ms));
	clock.restore = () => { Date.now = real.now; globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout; };
	return clock;
}
async function coldSession(id, opts = {}) {
	const branch = BRANCH.map((e) => ({ ...e }));
	const s = boot(id, { tokens: 40000, branch, ...opts });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute(`${id}-cp`, { summary: `${id} summary`, continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	assert.equal(s.readMemory().proposals?.length, 1, "checkpoint proposed, not applied");
	assert.equal(s.readMemory().cut, null, "standby: no cut at turn end");
	return { s, branch };
}
const user = (text) => ({ role: "user", content: text });
const abortedReply = () => ({ role: "assistant", content: [], stopReason: "aborted" });
const budgetNote = () => ({ role: "custom", customType: "waypoint_budget", content: "<waypoint_budget/>" });

// Cold path: no first token in time → abort, cut applied at once, prompt resent once pi is idle,
// and the retried request carries the checkpoint plus the prompt exactly once.
{
	const { s, branch } = await coldSession("sess-cold-timeout");
	let idle = false;
	s.ctx.isIdle = () => idle;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next question" }, s.ctx);
		const watch = clock.pending(10000)[0];
		assert.ok(watch, "default TTFT budget is the 10s floor with no warm samples");
		clock.now += 10001;
		clock.fire(watch);
		assert.equal(s.abortCalls.length, 1, "slow first token aborts the request");
		assert.match(notified(s), /no first token/i, "timeout reported as TTFT");
		const cut = s.readMemory().cut;
		assert.ok(cut, "the checkpoint is applied at the timeout, before the retry goes out");
		assert.deepEqual(s.readMemory().proposals, [], "applied proposals are cleared");
		assert.match(cut.checkpoint, /sess-cold-timeout summary/, "cut carries the checkpoint summary");

		// The aborted run is still winding down: nothing is sent yet.
		clock.fire(clock.pending(50)[0]);
		assert.equal(s.sent.length, 0, "no resend while pi is still busy (a steer into a dying run is lost)");
		idle = true;
		clock.fire(clock.pending(50)[0]);
		assert.equal(s.sent.length, 1, "prompt resent once idle");
		assert.equal(s.sent[0].msg, "next question", "the same prompt is resent");
		assert.equal(s.sent[0].opts.deliverAs, "steer", "resent as a fresh turn");

		// The retry: transcript holds the first attempt, its telemetry and the aborted reply.
		const transcript = [...branch.filter((e) => e.type === "message").map((e) => e.message), user("next question"), budgetNote(), abortedReply(), user("next question"), budgetNote()];
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next question" }, s.ctx);
		assert.equal(clock.pending(10000).length, 0, "the compacted retry is not watched again (nothing pending)");
		const out = await s.events.context({ messages: transcript }, s.ctx);
		assert.equal(out.messages[0].role, "compactionSummary", "checkpoint heads the retried request");
		const users = out.messages.filter((m) => m.role === "user");
		assert.deepEqual(users.map((m) => m.content), ["next question"], "the prompt appears once; the history before the cut is gone");
		assert.ok(!out.messages.some((m) => m.stopReason === "aborted"), "the aborted attempt is dropped");
		assert.equal(out.messages.at(-1).customType, "waypoint_budget", "the retry's own telemetry stays");
	} finally {
		clock.restore();
	}
}

// A run that never goes idle: the resend queues as a follow-up instead of being dropped.
{
	const { s } = await coldSession("sess-cold-busy");
	s.ctx.isIdle = () => false;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		for (let i = 0; i < 200 && s.sent.length === 0; i++) {
			clock.now += 50;
			clock.fire(clock.pending(50)[0]);
		}
		assert.equal(s.sent.length, 1, "resent at the deadline");
		assert.equal(s.sent[0].opts.deliverAs, "followUp", "still busy at the deadline: queued behind the active run");
	} finally {
		clock.restore();
	}
}

// Warm path: first token in time clears the watch, keeps the proposal and learns warm TTFT.
{
	const { s } = await coldSession("sess-warm-ttft");
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
		const watch = clock.pending(10000)[0];
		clock.now += 500;
		await s.events.message_update({ assistantMessageEvent: { type: "text_delta", delta: "hi" } }, s.ctx);
		assert.ok(watch.cleared, "first token clears the watch");
		assert.equal(s.abortCalls.length, 0, "fast first token is not aborted");
		assert.equal(s.readMemory().proposals?.length, 1, "proposal stays proposed on a warm cache");
		assert.equal(s.readMemory().cut, null, "warm cache: nothing cut");
	} finally {
		clock.restore();
	}
}

// The budget follows warm TTFT: 3x the smoothed warm sample, floored at 10s and capped at 60s.
// Slow first tokens (past the budget) are never learned as warm.
{
	const { s } = await coldSession("sess-warm-budget");
	const clock = fakeClock();
	const turn = async (ttftMs) => {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "t" }, s.ctx);
		const watch = clock.pending().find((t) => t.ms >= 10000);
		clock.now += ttftMs;
		await s.events.message_update({ assistantMessageEvent: { type: "thinking_delta", delta: "." } }, s.ctx);
		await s.events.agent_end({}, s.ctx);
		return watch.ms;
	};
	try {
		assert.equal(await turn(6000), 10000, "first watch uses the floor");
		assert.equal(await turn(6000), 18000, "6s warm TTFT → 18s budget");
		assert.equal(await turn(9000), 18000, "budget for this turn still from the first sample");
		const learned = clock.pending().length; // no pending timers left between turns
		assert.equal(learned, 0, "every watch was cleared");
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "t" }, s.ctx);
		const next = clock.pending().find((t) => t.ms >= 10000);
		assert.equal(next.ms, Math.ceil((6000 * 0.7 + 9000 * 0.3) * 3), "smoothed warm sample drives the budget");
		clock.now += 1; await s.events.message_end({ message: { role: "assistant" } }, s.ctx); await s.events.agent_end({}, s.ctx);

		// a first token slower than the budget is not a warm sample
		const before = (await (async () => { await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "t" }, s.ctx); return clock.pending().find((t) => t.ms >= 10000); })());
		clock.now += before.ms + 1;
		await s.events.message_update({ assistantMessageEvent: { type: "text_delta", delta: "late" } }, s.ctx); // arrived just after the deadline, timer not yet run
		await s.events.agent_end({}, s.ctx);
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "t" }, s.ctx);
		assert.ok(clock.pending().find((t) => t.ms >= 10000).ms <= before.ms, "a slow first token does not raise the budget");
		await s.events.agent_end({}, s.ctx);
	} finally {
		clock.restore();
	}
	const { s: big } = await coldSession("sess-warm-cap");
	const c2 = fakeClock();
	try {
		for (let i = 0; i < 12; i++) {
			await big.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "t" }, big.ctx);
			const w = c2.pending().find((t) => t.ms >= 10000);
			c2.now += w.ms - 1; // as slow as the budget allows: keeps ratcheting up
			await big.events.message_update({ assistantMessageEvent: { type: "text_delta", delta: "." } }, big.ctx);
			await big.events.agent_end({}, big.ctx);
		}
		await big.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "t" }, big.ctx);
		assert.equal(c2.pending().find((t) => t.ms >= 10000).ms, 60000, "budget is capped at 60s");
		await big.events.agent_end({}, big.ctx);
	} finally {
		c2.restore();
	}
}

// Only the user's turns (and wake ticks) are watched; other waypoint pokes are not.
{
	const { s } = await coldSession("sess-cold-pokes");
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "<force_compact>now</force_compact>" }, s.ctx);
		assert.equal(clock.pending().length, 0, "force_compact poke is not watched");
		await s.events.agent_end({}, s.ctx);
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "<keep_awake_tick budget=\"40%\">\nIdle</keep_awake_tick>" }, s.ctx);
		assert.equal(clock.pending(10000).length, 1, "wake ticks carry the full prefix, so they are watched");
		await s.events.agent_end({}, s.ctx);
	} finally {
		clock.restore();
	}
}

// The collapse is narrow: a real reply between two identical prompts keeps both.
{
	const s = boot("sess-collapse-narrow", { tokens: 1000 });
	await s.events.session_start({}, s.ctx);
	const kept = [user("again"), { role: "assistant", content: "done", stopReason: "stop" }, user("again")];
	assert.equal(await s.events.context({ messages: kept }, s.ctx), undefined, "a completed reply in between: both prompts are real");
	const noAbort = [user("again"), budgetNote(), user("again")];
	assert.equal(await s.events.context({ messages: noAbort }, s.ctx), undefined, "no failed reply in between: not a retry");
	const different = [user("one"), abortedReply(), user("two")];
	assert.equal(await s.events.context({ messages: different }, s.ctx), undefined, "different text: not a retry");
	const retried = await s.events.context({ messages: [user("go"), abortedReply(), user("go"), abortedReply(), user("go")] }, s.ctx);
	assert.deepEqual(retried.messages.map((m) => m.role), ["user"], "repeated retries collapse to one prompt");
}

// ---- Phase 19c: the idle watchdog leaves a pending checkpoint alone ----------
{
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const realNow = Date.now;
	let tick = null;
	globalThis.setInterval = (fn) => { tick = fn; return 777; };
	globalThis.clearInterval = () => {};
	delete globalThis.__pi_waypoint_timer_v1__;
	let now = realNow();
	Date.now = () => now;
	try {
		// once-mode (default 45m): with a proposal staged, no nudge — it would re-read the
		// whole cold prefix only to checkpoint again.
		const { s } = await coldSession("sess-idle-staged", { tokens: 60000 });
		now += 46 * 60_000;
		await tick();
		assert.equal(s.sent.length, 0, "no idle nudge while a checkpoint is pending");

		// control: same session shape without a proposal does get the nudge
		const plain = boot("sess-idle-plain", { tokens: 60000 });
		await plain.events.session_start({}, plain.ctx);
		await plain.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "work" }, plain.ctx);
		await plain.events.agent_end({}, plain.ctx);
		now += 46 * 60_000;
		await tick();
		assert.equal(plain.sent.length, 1, "without a pending checkpoint the 45m nudge fires");
		assert.match(plain.sent[0].msg, /keep_awake_tick pressure="1"/, "and it is the pressure nudge");

		// every-mode: the user asked for regular wakes, so the tick still fires — but as the
		// plain tick (the checkpoint already exists), and it is TTFT-watched.
		const { s: cron } = await coldSession("sess-idle-cron", { tokens: 60000 });
		await cron.commands["waypoint"].handler("wake every 10", cron.ctx);
		now += 11 * 60_000;
		await tick();
		assert.equal(cron.sent.length, 1, "repeating wake still fires");
		assert.doesNotMatch(cron.sent[0].msg, /pressure="1"/, "no second checkpoint request while one is pending");
	} finally {
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
		Date.now = realNow;
		delete globalThis.__pi_waypoint_timer_v1__;
	}
}

// ---- Phase 19d: context accounting right after a cut ------------------------
// pi only trusts the last response's usage and cannot see waypoint's elision, so between
// a cut and the first response to an elided request it still reports the pre-cut size.
{
	// The cold retry: pi still says 95k of a 90k ceiling. Without the estimate the retried
	// (compacted!) turn would get a CRITICAL alert and burn a grace turn.
	const { s, branch } = await coldSession("sess-stale-retry", { tokens: 95000 });
	s.ctx.isIdle = () => true;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		assert.equal(s.readMemory().overBudgetTurns, 1, "control: the uncompacted turn is over budget");
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		assert.equal(s.readMemory().usageStaleSinceCut, true, "cut marks pi's usage stale");
		assert.equal(s.readMemory().overBudgetTurns, 0, "the cut resets the grace counter");
		clock.fire(clock.pending(50)[0]);
		branch.push({ id: "u1", type: "message", message: user("q") });
		branch.push({ id: "a1", type: "message", message: abortedReply() });
		branch.push({ id: "u2", type: "message", message: user("q") });
		const retry = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		assert.equal(retry.message, undefined, "no budget alert on the compacted retry");
		assert.equal(s.readMemory().overBudgetTurns, 0, "no grace turn burned by a stale reading");
		const tc = await s.events.tool_call({ toolName: "bash" }, s.ctx);
		assert.equal(tc, undefined, "tools are not blocked on the compacted retry");
		await s.commands["waypoint"].handler("status", s.ctx);
		assert.doesNotMatch(s.notifyLog.at(-1), /95000/, "status shows the estimate, not pi's stale figure");

		// First response to the elided request: real prompt size → floor measured, estimate retired.
		const out = await s.events.context({ messages: branch.filter((e) => e.type === "message").map((e) => e.message) }, s.ctx);
		assert.equal(out.messages[0].role, "compactionSummary", "request was elided");
		await s.events.message_end({ message: { role: "assistant", stopReason: "stop", content: [], usage: { input: 1000, cacheRead: 21000, cacheWrite: 0, output: 50 } } }, s.ctx);
		const mem = s.readMemory();
		assert.equal(mem.usageStaleSinceCut, false, "a real response retires the estimate");
		assert.ok(mem.cacheFloorTokens < 22000 && mem.cacheFloorTokens > 21000, `floor = prompt − post-cut tail (${mem.cacheFloorTokens})`);
		assert.ok(mem.floorCheckpointTokens > 0, "the checkpoint's share of the floor is recorded");
	} finally {
		clock.restore();
	}
}

// An aborted or errored response never measures the floor, and a response to an unelided
// request (cut dropped, or the aborted pre-cut request) never does either.
{
	const branch = BRANCH.map((e) => ({ ...e }));
	const s = boot("sess-stale-guards", { tokens: 60000, branch });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute("g1", { summary: "guards", continueAfter: false, applyNow: true }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	assert.ok(s.readMemory().cut, "applied at turn end under always");
	assert.equal(s.readMemory().usageStaleSinceCut, true, "stale until a response to an elided request");
	const big = { input: 59000, cacheRead: 0, cacheWrite: 0, output: 10 };
	await s.events.message_end({ message: { role: "assistant", stopReason: "stop", content: [], usage: big } }, s.ctx);
	assert.equal(s.readMemory().usageStaleSinceCut, true, "no elided request went out yet: the response is not evidence");
	await s.events.context({ messages: branch.filter((e) => e.type === "message").map((e) => e.message) }, s.ctx);
	await s.events.message_end({ message: { role: "assistant", stopReason: "error", content: [], usage: big } }, s.ctx);
	await s.events.message_end({ message: { role: "assistant", stopReason: "aborted", content: [], usage: big } }, s.ctx);
	assert.equal(s.readMemory().usageStaleSinceCut, true, "failed responses are not evidence");
	assert.equal(s.readMemory().cacheFloorTokens, 20000, "floor untouched by failed responses");

	// survives a restart in the stale window
	const again = boot("sess-stale-guards", { tokens: 60000 });
	await again.events.session_start({}, again.ctx);
	await again.commands["waypoint"].handler("status", again.ctx);
	assert.doesNotMatch(notified(again), /60000\//, "restarted session still estimates instead of trusting pi's stale figure");
}

// The idle nudge must not fire off a stale reading: a fresh cut leaves nothing to reclaim.
{
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const realNow = Date.now;
	let tick = null;
	globalThis.setInterval = (fn) => { tick = fn; return 778; };
	globalThis.clearInterval = () => {};
	delete globalThis.__pi_waypoint_timer_v1__;
	let now = realNow();
	Date.now = () => now;
	try {
		const s = boot("sess-stale-idle", { tokens: 60000 });
		await s.events.session_start({}, s.ctx);
		await s.tools.checkpoint.execute("i1", { summary: "idle", continueAfter: false, applyNow: true }, undefined, undefined, s.ctx);
		await s.events.agent_end({}, s.ctx);
		now += 46 * 60_000;
		await tick();
		assert.equal(s.sent.length, 0, "no shrink nudge right after a cut, whatever pi's stale usage says");
	} finally {
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
		Date.now = realNow;
		delete globalThis.__pi_waypoint_timer_v1__;
	}
}

// Legacy state with a cut and no staleness flag is treated as stale (the safe side: the
// estimate is never above pi's figure).
{
	const s = boot("sess-stale-legacy", { tokens: 70000 });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute("l1", { summary: "legacy", continueAfter: false, applyNow: true }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	const branch = branches.get("sess-stale-legacy");
	const last = [...branch].reverse().find((e) => e.customType === "waypoint_state");
	delete last.data.usageStaleSinceCut;
	delete last.data.floorCheckpointTokens;
	const again = boot("sess-stale-legacy", { tokens: 70000 });
	await again.events.session_start({}, again.ctx);
	assert.equal(again.readMemory().usageStaleSinceCut ?? true, true, "legacy cut loads as stale");
	await again.commands["waypoint"].handler("status", again.ctx);
	assert.doesNotMatch(again.notifyLog.at(-1), /70000\//, "legacy cut uses the estimate");
}

// Hardening of the timeout path.
{
	// An errored attempt (e.g. a 500 that pi will auto-retry) is not a first token.
	const { s } = await coldSession("sess-cold-error");
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		const watch = clock.pending(10000)[0];
		clock.now += 300;
		await s.events.message_end({ message: { role: "assistant", stopReason: "error", content: [], errorMessage: "Compute error." } }, s.ctx);
		assert.equal(watch.cleared, false, "an error keeps the watch running across pi's retry backoff");
		clock.now += 9800;
		clock.fire(watch);
		assert.equal(s.abortCalls.length, 1, "still cold at the deadline: aborted and compacted");
	} finally {
		clock.restore();
	}
}
{
	// Images on the prompt survive the resend.
	const { s } = await coldSession("sess-cold-images");
	s.ctx.isIdle = () => true;
	const clock = fakeClock();
	try {
		const img = { type: "image", data: "AAAA", mimeType: "image/png" };
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "what is this", images: [img] }, s.ctx);
		clock.fire(clock.pending(10000)[0]);
		clock.fire(clock.pending(50)[0]);
		assert.deepEqual(s.sent[0].msg, [{ type: "text", text: "what is this" }, img], "text and image resent together");
	} finally {
		clock.restore();
	}
}
{
	// Nothing to cut (empty history): don't abort a request a retry could not make faster.
	const s = boot("sess-cold-nocut", { tokens: 40000, branch: [] });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute("n1", { summary: "nothing", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		clock.fire(clock.pending(10000)[0]);
		assert.equal(s.abortCalls.length, 0, "no cut, no abort");
		assert.equal(clock.pending(50).length, 0, "no resend");
	} finally {
		clock.restore();
	}
}
{
{
	// Cold turn with no checkpoint at all: nothing to compact, so no abort and no resend.
	// The request runs on the full history, and the next turn is told to keep checkpoints.
	const s = boot("sess-cold-nocp", { tokens: 40000, branch: BRANCH.map((e) => ({ ...e })) });
	await s.events.session_start({}, s.ctx);
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		assert.equal(s.abortCalls.length, 0, "no checkpoint: nothing to apply, so no abort");
		assert.equal(s.sent.length, 0, "no resend");
		assert.equal(s.readMemory().cut, null, "no cut");
		await s.events.agent_end({}, s.ctx);

		const next = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
		assert.equal(next.message?.customType, "waypoint_cache_miss", "next turn carries the cache-miss notice");
		assert.match(next.message.content, /Maintain checkpoints/, "tells the model to keep checkpoints going forward");
		// pi persists the sent message into the transcript; that is what "already told" reads from.
		s.branch.push({ type: "custom_message", customType: next.message.customType, content: next.message.content, display: false, id: "cm1", parentId: null });
		const again = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "again" }, s.ctx);
		assert.equal(again.message, undefined, "the notice is given once");

		// A second cold turn with no checkpoints does not repeat it.
		clock.now += 1000;
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "third" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		await s.events.agent_end({}, s.ctx);
		const later = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "fourth" }, s.ctx);
		assert.equal(later.message, undefined, "a later cold turn does not repeat the notice");
	} finally {
		clock.restore();
	}
}

{
	// Session start drops a pending notice; a fork that no longer holds the notice gets it again.
	const s = boot("sess-cold-restore", { tokens: 40000, branch: BRANCH.map((e) => ({ ...e })) });
	await s.events.session_start({}, s.ctx);
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		await s.events.session_start({}, s.ctx);
		const afterRestart = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q2" }, s.ctx);
		assert.equal(afterRestart.message, undefined, "a session start does not carry the pending notice");

		// Deliver it once, persist it, then fork back to a branch without it: it is told again.
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q3" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		await s.events.agent_end({}, s.ctx);
		const sent = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q4" }, s.ctx);
		assert.equal(sent.message?.customType, "waypoint_cache_miss", "delivered on the next turn");
		s.branch.push({ type: "custom_message", customType: sent.message.customType, content: sent.message.content, display: false, id: "cm-f", parentId: null });
		const idx = s.branch.findIndex((e) => e.id === "cm-f");
		s.branch.splice(idx, 1); // fork: the notice is not on this branch any more
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		await s.events.agent_end({}, s.ctx);
		const forked = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q5" }, s.ctx);
		assert.equal(forked.message?.customType, "waypoint_cache_miss", "a fork without the notice is told again");
	} finally {
		clock.restore();
	}
}

{
	// After a checkpoint has been applied (a cut exists), a cold turn is not a no-checkpoint cold turn.
	const { s } = await coldSession("sess-cold-postcut");
	let idle = true;
	s.ctx.isIdle = () => idle;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]); // applies the checkpoint, creating a cut
		assert.ok(s.readMemory().cut, "precondition: a cut exists");
		clock.fire(clock.pending(50)[0]);
		await s.events.agent_end({}, s.ctx);
		const next = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
		assert.ok(!next.message || next.message.customType !== "waypoint_cache_miss", "no cache-miss notice once a cut exists");
	} finally {
		clock.restore();
	}
}

{
	// A budget alert and the cache-miss notice in the same turn ride one message, both tagged.
	const s = boot("sess-cold-budget", { tokens: 100000, branch: BRANCH.map((e) => ({ ...e })) });
	await s.events.session_start({}, s.ctx);
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		clock.now += 10001;
		clock.fire(clock.pending(10000)[0]);
		await s.events.agent_end({}, s.ctx);
		const both = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
		assert.ok(both.message, "a message is produced");
		assert.match(both.message.content, /<waypoint_cache_miss>/, "cache-miss block present");
		assert.match(both.message.content, /<waypoint_budget /, "budget block present in the same message");
	} finally {
		clock.restore();
	}
}

{
	// A fork back to a branch with no state entry must not swallow a re-set: the save cache follows the branch.
	const s = boot("sess-fork-sync", { tokens: 1000, branch: [] });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("budget 70k", s.ctx);
	const stateEntries = () => s.branch.filter((e) => e.type === "custom");
	assert.ok(stateEntries().length >= 1, "precondition: the setting was written");
	for (let i = s.branch.length - 1; i >= 0; i--) if (s.branch[i].type === "custom") s.branch.splice(i, 1); // fork: state entries gone
	await s.events.session_start({}, s.ctx);
	assert.notEqual(s.readMemory().budgetTokens, 70000, "precondition: the forked branch has defaults");
	const before = stateEntries().length;
	await s.commands["waypoint"].handler("budget 70k", s.ctx);
	assert.ok(stateEntries().length > before, "re-setting on the forked branch is written");
	await s.events.session_start({}, s.ctx);
	assert.equal(s.readMemory().budgetTokens, 70000, "and survives a restart on that branch");
}

// pi persists what before_agent_start returns as a custom_message on the branch; the harness does not,
// so tests of "told once" echo it the way pi would.
async function echoTurn(s, ev = { systemPrompt: "base", messageType: "user", prompt: "q" }) {
	if (ev.messageType === "user" && typeof ev.prompt === "string") s.branch.push({ type: "message", id: `u${s.branch.length}`, message: user(ev.prompt) });
	const out = await s.events.before_agent_start(ev, s.ctx);
	if (out?.message) s.branch.push({ type: "custom_message", id: `m${s.branch.length}`, ...out.message });
	return out;
}
const echoTool = async (s, toolName = "read") => {
	const out = await s.events.tool_result({ toolName, content: [] }, s.ctx);
	s.branch.push({ type: "message", id: `r${s.branch.length}`, message: { role: "toolResult", toolName, content: out?.content ?? [] } });
	return out;
};
const setTokens = (s, tokens) => { s.ctx.getContextUsage = () => ({ contextWindow: 100000, tokens }); };

{
	// Each budget level reaches the model once until the context shrinks, whatever the restarts.
	const s = boot("sess-warn-tiers", { tokens: 40000, branch: [] });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("budget 70k", s.ctx); // 40k = 57%
	assert.match((await echoTurn(s)).message?.content ?? "", /CONTEXT NOTICE/, "50% notice on the first crossing");
	assert.equal((await echoTurn(s)).message, undefined, "not repeated on the next turn at 57%");
	setTokens(s, 60000); // 86%
	assert.match((await echoTurn(s)).message?.content ?? "", /CONTEXT WARNING/, "75% warning on the crossing");
	assert.equal((await echoTurn(s)).message, undefined, "75% warning not repeated");

	// a restart reads what was told from the branch: nothing repeats
	const r = boot("sess-warn-tiers", { tokens: 60000 });
	await r.events.session_start({}, r.ctx);
	assert.equal((await echoTurn(r)).message, undefined, "a restart does not repeat the warning");

	assert.equal(await echoTool(r), undefined, "no per-tool tag below 100%");
	setTokens(r, 75000); // over the 70k ceiling, mid-run
	assert.match((await echoTool(r))?.content?.at(-1)?.text ?? "", /CRITICAL 100%/, "a mid-run crossing of 100% is tagged");
	assert.equal(await echoTool(r), undefined, "the tag is not repeated");
	const first = await echoTurn(r);
	assert.equal(first.message, undefined, "the tagged run already told 100%: the turn start stays quiet");
	assert.equal(r.readMemory().overBudgetTurns, 1, "but the grace turn still counts");
	assert.equal((await echoTurn(r)).message, undefined, "grace turn 2: quiet");
	const lock = await echoTurn(r);
	assert.match(lock.message?.content ?? "", /HARD CONTEXT LOCK/, "the lock is announced when it engages");
	assert.equal((await echoTurn(r)).message, undefined, "the lock is announced once");
	assert.equal((await r.events.tool_call({ toolName: "bash" }, r.ctx))?.block, true, "while tools stay locked");
	assert.equal(await echoTool(r), undefined, "no tool tag once 100% was told");

	// a cut shrinks the context: the next crossing is announced again
	await r.tools.checkpoint.execute("w1", { summary: "shrink", continueAfter: false, applyNow: true }, undefined, undefined, r.ctx);
	await r.events.agent_end({}, r.ctx);
	assert.ok(r.readMemory().cut, "precondition: cut applied");
	setTokens(r, 40000); // 57%, once pi's figure is fresh again
	const asContext = (e) => (e.type === "custom_message" ? { role: "custom", customType: e.customType, content: e.content } : e.message);
	const sent = await r.events.context({ messages: r.branch.filter((e) => e.type === "message" || e.type === "custom_message").map(asContext) }, r.ctx);
	assert.equal(sent.messages[0].role, "compactionSummary", "precondition: the request is elided");
	await r.events.message_end({ message: { role: "assistant", stopReason: "stop", content: [], usage: { input: 40000 } } }, r.ctx);
	assert.equal(r.readMemory().usageStaleSinceCut, false, "precondition: pi's figure is fresh");
	assert.match((await echoTurn(r)).message?.content ?? "", /CONTEXT NOTICE/, "after a cut the 50% notice is announced again");

	// a fork to before the warnings were given gives them again
	const marker = s.branch.findIndex((e) => e.type === "custom_message");
	const fk = boot("sess-warn-fork", { tokens: 60000, branch: s.branch.slice(0, marker) });
	await fk.events.session_start({}, fk.ctx);
	assert.match((await echoTurn(fk)).message?.content ?? "", /CONTEXT WARNING/, "a branch that never got the warning gets it");
}

{
	// Without a tagged run, 100% is told at the first grace turn, then quiet until the lock.
	const s = boot("sess-grace-once", { tokens: 95000, branch: BRANCH.map((e) => ({ ...e })) });
	await s.events.session_start({}, s.ctx);
	assert.match((await echoTurn(s)).message?.content ?? "", /CRITICAL CONTEXT ALERT/, "first over-budget turn alerts");
	assert.equal((await echoTurn(s)).message, undefined, "second grace turn: already told");
	assert.match((await echoTurn(s)).message?.content ?? "", /HARD CONTEXT LOCK/, "the lock is told");
	assert.equal(await echoTool(s), undefined, "no tool tag after the turn-start alert");
}

{
	// /tree keeps the extension running and moves the leaf: the state follows the branch.
	const base = BRANCH.map((e) => ({ ...e }));
	const s = boot("sess-tree", { tokens: 1000, branch: base });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("budget 70k", s.ctx);
	await s.tools.memory_store.execute("k1", { action: "upsert", key: "left", title: "L", body: "left branch note" }, undefined, undefined, s.ctx);
	await s.tools.checkpoint.execute("k2", { summary: "left branch work", continueAfter: false }, undefined, undefined, s.ctx);
	const left = [...s.branch];
	// navigate to the fork point: the session's branch is now the base without the left-branch entries
	s.branch.splice(BRANCH.length);
	await s.events.session_tree({ newLeafId: "e3", oldLeafId: "x" }, s.ctx);
	assert.notEqual(s.readMemory().budgetTokens, 70000, "precondition: no state entry here yet");
	await s.commands["waypoint"].handler("status", s.ctx);
	assert.doesNotMatch(s.notifyLog.at(-1), /ceiling override/, "the left branch's budget does not carry over");
	const list = await s.tools.memory_store.execute("k3", { action: "list" }, undefined, undefined, s.ctx);
	assert.doesNotMatch(list.content[0].text, /left branch note/, "nor its notes");
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	assert.equal(s.readMemory().proposals.length, 0, "nor its proposals, and none is written here");
	// and back again
	s.branch.splice(0, s.branch.length, ...left);
	await s.events.session_tree({ newLeafId: "x", oldLeafId: "e3" }, s.ctx);
	assert.equal(s.readMemory().budgetTokens, 70000, "returning restores the left branch's state");
	assert.equal(s.readMemory().proposals.length, 1, "with its proposal");
}

{
	// A forced checkpoint whose boundary does not match the outgoing request changes nothing else.
	const branch = BRANCH.map((e) => ({ ...e }));
	const s = boot("sess-mismatch-apply", { tokens: 95000, branch });
	await s.events.session_start({}, s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	assert.equal(s.readMemory().overBudgetTurns, 2, "precondition: two grace turns used");
	await s.tools.checkpoint.execute("m1", { summary: "stale boundary", continueAfter: false, applyNow: true }, undefined, undefined, s.ctx);
	const edited = [user("something else entirely")];
	await s.events.context({ messages: edited }, s.ctx);
	const out = await s.events.context_with_system({ messages: edited }, s.ctx);
	assert.equal(out, undefined, "nothing is elided");
	const m = s.readMemory();
	assert.equal(m.cut, null, "no cut is recorded");
	assert.equal(m.proposals.length, 0, "the unusable proposal is dropped");
	assert.equal(m.overBudgetTurns, 2, "the grace count is not reset by a cut that never happened");
	assert.equal(m.usageStaleSinceCut, false, "pi's usage is not marked stale");
	assert.equal(s.branch.some((e) => e.customType === "waypoint_checkpoint"), false, "no checkpoint marker is written");
}

{
	// /waypoint checkpoint now: the steer on the branch is the request, so it survives a restart.
	const branch = BRANCH.map((e) => ({ ...e }));
	const s = boot("sess-force", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint now", s.ctx);
	branch.push({ type: "message", id: "f1", message: user(s.sent.at(-1).msg) }); // pi delivers the steer
	const r = boot("sess-force", { tokens: 40000 });
	await r.events.session_start({}, r.ctx);
	await r.tools.checkpoint.execute("f2", { summary: "forced", continueAfter: false }, undefined, undefined, r.ctx);
	assert.equal(r.readMemory().proposals[0].applyOnProposal, true, "the checkpoint after the steer applies at once, across a restart");
	branch.push({ type: "message", id: "f3", message: { role: "toolResult", toolName: "checkpoint", content: [] } });
	await r.tools.checkpoint.execute("f4", { summary: "later", continueAfter: false }, undefined, undefined, r.ctx);
	assert.equal(r.readMemory().proposals.at(-1).applyOnProposal, false, "one forced checkpoint per request");

	const t = boot("sess-force-moved-on", { tokens: 40000, branch: [...BRANCH.map((e) => ({ ...e })), { type: "message", id: "g1", message: user("<force_compact reason=\"user\">now</force_compact>") }, { type: "message", id: "g2", message: user("actually, keep going") }] });
	await t.events.session_start({}, t.ctx);
	await t.tools.checkpoint.execute("g3", { summary: "own", continueAfter: false }, undefined, undefined, t.ctx);
	assert.equal(t.readMemory().proposals[0].applyOnProposal, false, "a user message after the request retires it");
}

{
	// The idle pressure nudge is sent once per stretch without the user, not every interval.
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const realNow = Date.now;
	let tick = null;
	globalThis.setInterval = (fn) => { tick = fn; return 778; };
	globalThis.clearInterval = () => {};
	delete globalThis.__pi_waypoint_timer_v1__;
	let now = realNow();
	Date.now = () => now;
	try {
		const s = boot("sess-idle-once", { tokens: 60000, branch: BRANCH.map((e) => ({ ...e })) });
		await s.events.session_start({}, s.ctx);
		await echoTurn(s, { systemPrompt: "base", messageType: "user", prompt: "work" });
		await s.events.agent_end({}, s.ctx);
		now += 46 * 60_000;
		await tick();
		assert.equal(s.sent.length, 1, "first idle stretch: nudged");
		await echoTurn(s, { systemPrompt: "base", messageType: "user", prompt: s.sent[0].msg }); // pi delivers it; the model declines
		await s.events.agent_end({}, s.ctx);
		now += 46 * 60_000;
		await tick();
		assert.equal(s.sent.length, 1, "an ignored nudge is not repeated");
		await echoTurn(s, { systemPrompt: "base", messageType: "user", prompt: "more work" });
		await s.events.agent_end({}, s.ctx);
		now += 46 * 60_000;
		await tick();
		assert.equal(s.sent.length, 2, "after the user writes again, the next idle stretch nudges again");
	} finally {
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
		Date.now = realNow;
		delete globalThis.__pi_waypoint_timer_v1__;
	}
}

	// /reload or exit mid-watch: the old instance's timers must never fire.
	const { s } = await coldSession("sess-cold-shutdown");
	s.ctx.isIdle = () => false;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
		await s.events.session_shutdown({}, s.ctx);
		assert.equal(clock.pending().length, 0, "watch cleared on shutdown");
		const { s: t } = await coldSession("sess-cold-shutdown2");
		t.ctx.isIdle = () => false;
		await t.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, t.ctx);
		clock.fire(clock.pending(10000)[0]);
		assert.equal(clock.pending(50).length, 1, "resend waiting for idle");
		await t.events.session_shutdown({}, t.ctx);
		assert.equal(clock.pending().length, 0, "pending resend cancelled on shutdown");
		assert.equal(t.sent.length, 0, "nothing resent into a session that is gone");
	} finally {
		clock.restore();
	}
}

// ---- Phase 20: the window follows the live model; a null usage reads as the floor --
{
  // auto router: the selected model is a 16k placeholder; pi's usage window is the routed model's
  const auto = boot("sess-auto", { model: { contextWindow: 16000, api: "pi-virtual" }, window: 100000, tokens: 5000 });
  await auto.events.session_start({}, auto.ctx);
  await auto.commands["waypoint"].handler("on", auto.ctx);
  const head = await auto.events.before_agent_start({ systemPrompt: "base" }, auto.ctx);
  assert.match(head.systemPrompt, /budget: 90k tokens \(of the 100k-token/, "ceiling uses the routed window, not the 16k virtual placeholder");

  // after a compaction pi reports tokens: null; the budget reads the floor, not zero
  const nul = boot("sess-null-usage", { tokens: null });
  await nul.events.session_start({}, nul.ctx);
  await nul.commands["waypoint"].handler("status", nul.ctx);
  assert.match(notified(nul), /\(20000\/90000 tokens/, "null usage counts as the post-compact floor (bootstrap 20k), not 0");
}

// ---- Phase 21: state lives in the session file: migration, dedupe, branch-local ----
{
  // migration: an old .pi/memory file is read once and written into the session
  fs.writeFileSync(path.join(dir, ".pi", "memory", "sess-migrate.json"), JSON.stringify({ enabled: true, budgetTokens: 55000, kv: { k1: { title: "t", body: "b", updatedAt: "x" } } }));
  const mg = boot("sess-migrate");
  await mg.events.session_start({}, mg.ctx);
  assert.equal(mg.readMemory().budgetTokens, 55000, "stored budget carried over");
  assert.equal(mg.readMemory().kv.k1.title, "t", "legacy KV migrated");
  assert.ok(fs.existsSync(path.join(dir, ".pi", "memory", "sess-migrate.json")), "legacy file is left in place");
  const entries = () => branches.get("sess-migrate").filter((e) => e.customType === "waypoint_state").length;
  assert.equal(entries(), 1, "migration writes exactly one state entry");
  await mg.events.session_start({}, mg.ctx); // a restart with the entry present must not read the legacy file again
  assert.equal(entries(), 1, "restart does not migrate twice");

  // dedupe: saves with no change append nothing
  await mg.events.before_agent_start({ systemPrompt: "base" }, mg.ctx);
  const before = entries();
  await mg.events.before_agent_start({ systemPrompt: "base" }, mg.ctx);
  assert.equal(entries(), before, "unchanged saves append nothing");
  await mg.commands["waypoint"].handler("budget 60k", mg.ctx);
  assert.equal(entries(), before + 1, "a real change appends one entry");

  // branch-local: a fork restores the state that was current on that path
  const forkBranch = [...branches.get("sess-migrate")];
  const beforeChange = forkBranch.slice(0, forkBranch.length - 1);
  const fk = boot("sess-fork", { branch: beforeChange });
  await fk.events.session_start({}, fk.ctx);
  assert.equal(fk.readMemory().budgetTokens, 55000, "fork before the budget change restores the earlier budget");
}

// ---- Phase 19b: resumed session keeps proposals; timeout still protects ----
{
	const clock = fakeClock();
	try {
		const first = boot("sess-resume-timeout", { tokens: 40000 });
		await first.events.session_start({}, first.ctx);
		await first.tools.checkpoint.execute("r1", { summary: "resume summary", continueAfter: false }, undefined, undefined, first.ctx);
		await first.events.agent_end({}, first.ctx);
		clock.now += 40 * 60_000;
		const resumed = boot("sess-resume-timeout", { tokens: 40000 });
		await resumed.events.session_start({}, resumed.ctx);
		assert.ok(resumed.readMemory().proposals?.length, "proposal restored on resume");
		await resumed.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "back again" }, resumed.ctx);
		clock.fire(clock.pending(10000)[0]);
		clock.fire(clock.pending(50)[0]);
		assert.equal(resumed.abortCalls.length, 1, "resumed cold turn times out and aborts");
		assert.ok(resumed.readMemory().cut, "checkpoint applied on the resumed session");
		assert.equal(resumed.sent.at(-1)?.msg, "back again", "prompt resent");
	} finally {
		clock.restore();
	}
}

// ---- Phase 23: a cut never separates a tool call from its result ---------------
{
	const branch = BRANCH.map((e) => ({ ...e }));
	branch.push({ id: "t1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }] } });
	branch.push({ id: "t2", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "ok" }] } });
	branch.push({ id: "t3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "checkpoint", arguments: {} }] } });
	const s = boot("sess-boundary", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	// the checkpoint's own call is in the branch; its result is not yet
	await s.tools.checkpoint.execute("b1", { summary: "boundary summary", continueAfter: false }, undefined, undefined, s.ctx);
	const p = s.readMemory().proposals?.[0];
	assert.ok(p, "checkpoint proposed");
	assert.equal(p.snapshot.prefixCount, 5, "the cut stops before the open checkpoint call, keeping the answered tool pair");
	assert.equal(p.snapshot.anchorRole, "toolResult", "the anchor is the last answered message");
}

// ---- Phase 24b: Orca bots default memory_store off, settle on ----
{
  const bot = boot("sess-orca-mem", { cwd: `${os.homedir()}/.orca/bots/test-bot` });
  await bot.events.session_start({}, bot.ctx);
  await bot.commands["waypoint"].handler("settle show", bot.ctx);
  assert.match(notified(bot), /settle-time compaction poke is on/i, "orca bot defaults settle on");
  assert.equal(bot.activeTools.includes("memory_store"), false, "memory_store not active for orca bot by default");
  assert.equal(bot.activeTools.includes("checkpoint"), true, "checkpoint still active for orca bot");
  const mem = await bot.tools.memory_store.execute("m1", { action: "list" }, undefined, undefined, bot.ctx);
  assert.match(mem.content[0].text, /disabled/i, "memory_store tool reports disabled for orca bot");
}

// ---- Phase 24c: settle poke skips one-shot automation runs and NO_REPLY turns ----
{
  const botCwd = `${os.homedir()}/.orca/bots/test-bot`;

  // 1. One-shot automation session (branch starts with automation prompt): never pokes at settle
  {
    const autoPrompt = "[Orca sent this automation run. Check status and report any issues.]";
    const branch = [
      { id: "a1", type: "message", message: { role: "user", content: autoPrompt } },
    ];
    const auto = boot("sess-orca-auto-oneshot", { cwd: botCwd, branch });
    await auto.events.session_start({}, auto.ctx);
    await auto.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: autoPrompt }, auto.ctx);
    const reply = { role: "assistant", content: [{ type: "text", text: "All checks passed." }] };
    branch.push({ id: "a2", type: "message", message: reply });
    await auto.events.message_end({ message: reply }, auto.ctx);
    await auto.events.agent_end({ messages: [reply] }, auto.ctx);
    await auto.events.agent_settled({ aborted: false }, auto.ctx);
    assert.equal(auto.sent.length, 0, "one-shot automation session does not trigger settle poke");
    assert.equal(auto.readMemory().settleNudgePending, false, "settle latch remains false on one-shot automation");
  }

  // 2. One-shot automation session with content-block user prompt & empty initial branch fallback
  {
    const autoPrompt = "[Orca sent this automation run. Daily digest.]";
    const autoEmpty = boot("sess-orca-auto-empty", { cwd: botCwd, branch: [] });
    await autoEmpty.events.session_start({}, autoEmpty.ctx);
    await autoEmpty.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: autoPrompt }, autoEmpty.ctx);
    const reply = { role: "assistant", content: "Digest complete." };
    await autoEmpty.events.message_end({ message: reply }, autoEmpty.ctx);
    await autoEmpty.events.agent_end({ messages: [reply] }, autoEmpty.ctx);
    await autoEmpty.events.agent_settled({ aborted: false }, autoEmpty.ctx);
    assert.equal(autoEmpty.sent.length, 0, "fresh one-shot automation run without branch user entry does not poke");

    const blockBranch = [
      { id: "b1", type: "message", message: { role: "user", content: [{ type: "text", text: autoPrompt }] } },
      { id: "b2", type: "message", message: { role: "assistant", content: "Done." } },
    ];
    const autoBlock = boot("sess-orca-auto-block", { cwd: botCwd, branch: blockBranch });
    await autoBlock.events.session_start({}, autoBlock.ctx);
    await autoBlock.events.agent_settled({ aborted: false }, autoBlock.ctx);
    assert.equal(autoBlock.sent.length, 0, "content-block one-shot automation prompt does not poke");
  }

  // 3. Persistent interactive bot chat: pokes on real turns, stays silent on NO_REPLY
  {
    const branch = [
      { id: "h1", type: "message", message: { role: "user", content: "Morning, how are things looking?" } },
    ];
    const chat = boot("sess-orca-persistent", { cwd: botCwd, branch });
    await chat.events.session_start({}, chat.ctx);

    // Turn 1: normal interactive reply -> triggers settle poke
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "Morning, how are things looking?" }, chat.ctx);
    const reply1 = { role: "assistant", content: [{ type: "text", text: "Everything is green." }] };
    branch.push({ id: "h2", type: "message", message: reply1 });
    await chat.events.message_end({ message: reply1 }, chat.ctx);
    await chat.events.agent_end({ messages: [reply1] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 1, "normal interactive bot turn triggers settle poke");
    assert.match(chat.sent[0].msg, /settle_compact_poke/, "poke is settle_compact_poke");

    // Turn 2: plain-string NO_REPLY -> does NOT trigger settle poke
    branch.push({ id: "h3", type: "message", message: { role: "user", content: "Heartbeat check" } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "Heartbeat check" }, chat.ctx);
    const noReply1 = { role: "assistant", content: "NO_REPLY" };
    branch.push({ id: "h4", type: "message", message: noReply1 });
    await chat.events.message_end({ message: noReply1 }, chat.ctx);
    await chat.events.agent_end({ messages: [noReply1] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 1, "plain NO_REPLY turn does not trigger settle poke");

    // Turn 3: tool call followed by thinking + whitespace-padded NO_REPLY block -> does NOT trigger settle poke
    branch.push({ id: "h5", type: "message", message: { role: "user", content: "Check queue" } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "Check queue" }, chat.ctx);
    const toolStep = { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }] };
    const noReplyThinking = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Queue is empty, nothing to report." },
        { type: "text", text: "  NO_REPLY\n" },
      ],
    };
    branch.push({ id: "h6", type: "message", message: toolStep });
    branch.push({ id: "h7", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "0 items" }] } });
    branch.push({ id: "h8", type: "message", message: noReplyThinking });
    await chat.events.message_end({ message: toolStep }, chat.ctx);
    await chat.events.message_end({ message: noReplyThinking }, chat.ctx);
    await chat.events.agent_end({ messages: [toolStep, noReplyThinking] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 1, "thinking + NO_REPLY turn does not trigger settle poke");

    // Turn 4: automation message arriving inside a persistent chat that answers NO_REPLY -> no poke
    const inChatAuto = "[Orca sent this automation run. Poll notifications.]";
    branch.push({ id: "h9", type: "message", message: { role: "user", content: inChatAuto } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: inChatAuto }, chat.ctx);
    const noReplyAuto = { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] };
    branch.push({ id: "h10", type: "message", message: noReplyAuto });
    await chat.events.message_end({ message: noReplyAuto }, chat.ctx);
    await chat.events.agent_end({ messages: [noReplyAuto] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 1, "in-chat automation turn with NO_REPLY does not poke");

    // Turn 5: automation message inside a persistent chat that replies with real content -> DOES poke
    branch.push({ id: "h11", type: "message", message: { role: "user", content: inChatAuto } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: inChatAuto }, chat.ctx);
    const alertReply = { role: "assistant", content: [{ type: "text", text: "Heads up: build failed." }] };
    branch.push({ id: "h12", type: "message", message: alertReply });
    await chat.events.message_end({ message: alertReply }, chat.ctx);
    await chat.events.agent_end({ messages: [alertReply] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 2, "persistent chat with substantive reply after automation message still pokes");

    // Turn 6: reply mentioning NO_REPLY alongside other text is NOT treated as silent -> DOES poke
    branch.push({ id: "h13", type: "message", message: { role: "user", content: "Why did you reply?" } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "Why did you reply?" }, chat.ctx);
    const partialReply = { role: "assistant", content: "I skipped NO_REPLY because there was an alert." };
    branch.push({ id: "h14", type: "message", message: partialReply });
    await chat.events.message_end({ message: partialReply }, chat.ctx);
    await chat.events.agent_end({ messages: [partialReply] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 3, "non-strict NO_REPLY text still triggers settle poke");

    // Turn 7: branch-only NO_REPLY (without message_end) still suppresses poke
    branch.push({ id: "h15", type: "message", message: { role: "user", content: "Quiet check" } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "Quiet check" }, chat.ctx);
    branch.push({ id: "h16", type: "message", message: { role: "assistant", content: "NO_REPLY" } });
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 3, "branch-only NO_REPLY suppresses settle poke");

    // Turn 8: next interactive turn after a NO_REPLY turn resumes settle poking
    branch.push({ id: "h17", type: "message", message: { role: "user", content: "Summarize today" } });
    await chat.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "Summarize today" }, chat.ctx);
    const summaryReply = { role: "assistant", content: "All tasks completed cleanly." };
    branch.push({ id: "h18", type: "message", message: summaryReply });
    await chat.events.message_end({ message: summaryReply }, chat.ctx);
    await chat.events.agent_end({ messages: [summaryReply] }, chat.ctx);
    await chat.events.agent_settled({ aborted: false }, chat.ctx);
    assert.equal(chat.sent.length, 4, "interactive turn after NO_REPLY resumes settle poke");
  }
}

// ---- Phase 25: the settings file is opt-in and applies across sessions ----------
{
  const settingsFile = path.join(dir, ".pi", "waypoint.json");
  fs.rmSync(settingsFile, { force: true });

  const none = boot("sess-no-file");
  await none.events.session_start({}, none.ctx);
  await none.commands["waypoint"].handler("settings show", none.ctx);
  assert.match(notified(none), /No settings file/, "no file: settings are per session");

  const author = boot("sess-author");
  await author.events.session_start({}, author.ctx);
  await author.events.before_agent_start({ systemPrompt: "base" }, author.ctx);
  await author.commands["waypoint"].handler("settings init", author.ctx);
  const written = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.deepEqual(Object.keys(written).sort(), ["budget", "idleMinutes", "settle"], "init writes the three settings");
  await author.commands["waypoint"].handler("settings init", author.ctx);
  assert.match(notified(author), /already exists/, "init never overwrites an existing file");

  // the file is cross-session: a fresh session takes it, whatever it stored before
  fs.writeFileSync(settingsFile, JSON.stringify({ settle: true, policy: "cold", budget: 64000, idleMinutes: 0 }));
  const later = boot("sess-later");
  await later.events.session_start({}, later.ctx);
  await later.events.before_agent_start({ systemPrompt: "base" }, later.ctx);
  assert.equal(later.readMemory().settleCompact, true, "file applies settle");
  assert.equal(later.readMemory().policy, undefined, "obsolete policy key is ignored");
  assert.equal(later.readMemory().budgetTokens, 64000, "file applies budget");
  assert.equal(later.readMemory().idleCompactMinutes, 0, "file applies idle minutes");
  assert.match(notified(later), /settings from .* applied/, "the session says the file was applied");

  // bad entries are reported and ignored; the good ones still apply
  fs.writeFileSync(settingsFile, JSON.stringify({ settle: "yes", policy: "sometimes", budget: 64000, bogus: 1 }));
  const messy = boot("sess-messy");
  await messy.events.session_start({}, messy.ctx);
  assert.equal(messy.readMemory().budgetTokens ?? null, 64000, "valid key applies");
  assert.match(notified(messy), /bad value for "settle"/, "bad value is reported");
  assert.match(notified(messy), /unknown key "bogus"/, "unknown key is reported");
  assert.doesNotMatch(notified(messy), /"policy"/, "obsolete policy key is ignored silently");

  await messy.commands["waypoint"].handler("settings show", messy.ctx);
  assert.match(notified(messy), /Settings file in use/, "show reports the file in use");
  fs.rmSync(settingsFile, { force: true });
}

// ---- Phase 26: state written before the rename is still read ------------------
{
  const old = boot("sess-before-rename", { branch: BRANCH.map((e) => ({ ...e })) });
  branches.get("sess-before-rename").push({ type: "custom", customType: "self_propagate_state", data: { enabled: true, budgetTokens: 77000 }, id: "old1", parentId: null });
  await old.events.session_start({}, old.ctx);
  await old.events.before_agent_start({ systemPrompt: "base" }, old.ctx); // the next save writes the new entry type
  assert.equal(old.readMemory().budgetTokens, 77000, "a session's state under the old entry type is restored");
}

// ---- Phase 27: per-slot ceiling on a local LM Studio server -------------------
// The endpoints are mocked through fetch. Loaded 400128 tokens, PARALLEL 4: each slot may use 100032.
const LM_BASE = "http://localhost:1234/v1";
const lmModel = { id: "qwen/qwen4-35b-a3b", provider: "lmstudio", baseUrl: LM_BASE, api: "openai-completions", contextWindow: 1048576 };
const v1Loaded = { models: [{ key: "qwen/qwen4-35b-a3b", loaded_instances: [{ id: "qwen/qwen4-35b-a3b", config: { context_length: 400128, parallel: 4 } }] }] };
const v0Loaded = { data: [{ id: "qwen/qwen4-35b-a3b", state: "loaded", loaded_context_length: 400128 }] };
const realFetch = globalThis.fetch;
let fetchUrls = [];
function mockServer(routes, { down = false } = {}) {
  fetchUrls = [];
  globalThis.fetch = async (url, opts) => {
    fetchUrls.push(new URL(url).pathname);
    assert.ok(opts?.signal, "the lookup carries a timeout signal");
    if (down) throw new TypeError("fetch failed");
    const hit = routes[new URL(url).pathname];
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(hit), { status: 200, headers: { "content-type": "application/json" } });
  };
}
const settingsDir = path.join(dir, ".pi");
const settingsPath = path.join(settingsDir, "waypoint.json");
const headOf = async (s) => (await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx)).systemPrompt;
{
  // The v1 API reports the loaded context and parallel slots: the session gets its share, less headroom.
  mockServer({ "/api/v1/models": v1Loaded, "/api/v0/models": v0Loaded });
  const s = boot("sess-slots", { model: lmModel, window: 1048576 });
  await s.events.session_start({}, s.ctx);
  const head = await headOf(s);
  assert.match(head, /Effective context budget: 90k tokens \(of the 100k-token model window\)/, "ceiling is 400128/4 minus headroom");
  assert.equal(fetchUrls.filter((p) => p.endsWith("/api/v1/models")).length, 1, "the models endpoint is read once at session start");
  assert.equal(await headOf(s), head, "the head is byte-stable across turns");
  assert.equal(fetchUrls.length, 2, "no further lookup while the cache is fresh");
  await s.commands["waypoint"].handler("status", s.ctx);
  assert.match(notified(s), /window 100032, LM Studio loads 400k across 4 slot\(s\); unified KV unknown/, "status says where the window came from");
  await s.commands["waypoint"].handler("budget 50k", s.ctx);
  assert.match(await headOf(s), /Effective context budget: 50k tokens/, "an explicit budget still wins over the slot share");
}
{
  // Only the v0 API (no parallel count): the settings key supplies the slot count.
  mockServer({ "/api/v0/models": v0Loaded });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ slots: 2 }));
  const s = boot("sess-slots-v0", { model: lmModel, window: 1048576 });
  await s.events.session_start({}, s.ctx);
  assert.match(await headOf(s), /Effective context budget: 190k tokens \(of the 200k-token model window\)/, "400128/2 minus headroom");
  fs.rmSync(settingsPath, { force: true });
  const bare = boot("sess-slots-v0-bare", { model: lmModel, window: 1048576 });
  await bare.events.session_start({}, bare.ctx);
  assert.match(await headOf(bare), /Effective context budget: 390k tokens/, "no slot count anywhere: the loaded context, not the whole window");
}
{
  // A server that cannot be reached fails open to the window, and the failure is not retried every turn.
  mockServer({}, { down: true });
  const s = boot("sess-slots-down", { model: { ...lmModel, baseUrl: "http://127.0.0.1:9/v1" }, window: 200000 });
  await s.events.session_start({}, s.ctx);
  assert.match(await headOf(s), /Effective context budget: 190k tokens \(of the 200k-token model window\)/, "unreachable: today's behaviour");
  await headOf(s);
  assert.equal(fetchUrls.length, 2, "a failed lookup is remembered for a minute, not repeated each turn");
}
{
  // Cloud providers are never probed.
  mockServer({ "/api/v1/models": v1Loaded });
  const cloud = { id: "gpt-x", provider: "openai", baseUrl: "https://api.openai.com/v1", api: "openai-completions", contextWindow: 200000 };
  const s = boot("sess-slots-cloud", { model: cloud, window: 200000 });
  await s.events.session_start({}, s.ctx);
  assert.equal(fetchUrls.length, 0, "no request leaves for a non-local provider");
  assert.match(await headOf(s), /Effective context budget: 190k tokens/, "cloud: the window as before");
}
{
  // A refresh that fails keeps the last good window, so the cached system head does not flip.
  mockServer({ "/api/v1/models": v1Loaded, "/api/v0/models": v0Loaded });
  const s = boot("sess-slots-blip", { model: lmModel, window: 1048576 });
  await s.events.session_start({}, s.ctx);
  const head = await headOf(s);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60_000; // the cache is stale
    mockServer({}, { down: true });
    assert.equal(await headOf(s), head, "a failed refresh keeps the known per-slot window");
  } finally {
    Date.now = realNow;
  }
}
// ---- Phase 29: the unified KV cache decides whether the loaded context is divided ----
// Loaded 400128 tokens, PARALLEL 4. Unified on: 100032 per session. Unified off: also 100032 (llama.cpp gives each sequence n_ctx / n_seq, a hard cap).
// HOME points at an empty temp dir, so LM Studio's real per-model files never affect these cases.
{
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kvhome-"));
  const realHome = process.env.HOME;
  const lmConfigFile = path.join(home, ".lmstudio", ".internal", "user-concrete-model-default-config", "qwen", "qwen4-35b-a3b.json");
  const writeLmConfig = (value) => {
    fs.mkdirSync(path.dirname(lmConfigFile), { recursive: true });
    fs.writeFileSync(lmConfigFile, JSON.stringify({ preset: "", operation: { fields: [] }, load: { fields: [{ key: "llm.load.contextLength", value: 400000 }, { key: "llm.load.useUnifiedKvCache", value }] } }));
  };
  const v1WithFlag = (name, value) => ({ models: [{ key: "qwen/qwen4-35b-a3b", loaded_instances: [{ id: "qwen/qwen4-35b-a3b", config: { context_length: 400128, parallel: 4, [name]: value } }] }] });
  const SHARED = /Effective context budget: 90k tokens \(of the 100k-token model window\)/;
  const booted = async (id, { model = lmModel, v1 = v1Loaded } = {}) => {
    mockServer({ "/api/v1/models": v1, "/api/v0/models": v0Loaded });
    const s = boot(id, { model, window: 1048576 });
    await s.events.session_start({}, s.ctx);
    return s;
  };
  process.env.HOME = home;
  try {
    {
      // Detection from LM Studio's own file for a local server: the flag true means shared, false means each slot has its own.
      writeLmConfig(true);
      const s = await booted("sess-kv-file-on");
      assert.match(await headOf(s), SHARED, "unified on in the file: the loaded context is shared, so divide");
      await s.commands["waypoint"].handler("status", s.ctx);
      assert.match(notified(s), /LM Studio loads 400k across 4 slot\(s\), unified KV shared/, "status says the pool is shared");
      writeLmConfig(false);
      const off = await booted("sess-kv-file-off");
      assert.match(await headOf(off), SHARED, "unified off in the file: still divided, the per-slot cap is context / parallel");
      await off.commands["waypoint"].handler("status", off.ctx);
      assert.match(notified(off), /LM Studio loads 400k across 4 slot\(s\), unified KV off \(hard per-slot cap\)/, "status says the cap is hard");
    }
    {
      // No flag anywhere: keep dividing, and say so.
      fs.rmSync(lmConfigFile, { force: true });
      const s = await booted("sess-kv-unknown");
      assert.match(await headOf(s), SHARED, "unknown: divide, the safer guess");
      await s.commands["waypoint"].handler("status", s.ctx);
      assert.match(notified(s), /unified KV unknown/, "status says the flag is unknown");
    }
    {
      // The API wins over the file when it reports the flag, under any of the likely names.
      writeLmConfig(true);
      assert.match(await headOf(await booted("sess-kv-api-off", { v1: v1WithFlag("use_unified_kv_cache", false) })), SHARED, "API says off");
      assert.match(await headOf(await booted("sess-kv-api-on", { v1: v1WithFlag("kv_unified", true) })), SHARED, "API says on");
      assert.match(await headOf(await booted("sess-kv-api-camel", { v1: v1WithFlag("useUnifiedKvCache", false) })), SHARED, "camelCase name is read too");
      fs.rmSync(lmConfigFile, { force: true });
    }
    {
      // A server that is not on this machine: its LM Studio files are not ours to read.
      writeLmConfig(false);
      const remote = await booted("sess-kv-remote", { model: { ...lmModel, baseUrl: "http://192.168.1.20:1234/v1" } });
      assert.match(await headOf(remote), SHARED, "remote server: file ignored, divide");
      fs.rmSync(lmConfigFile, { force: true });
    }
    {
      // .pi/waypoint.json kvUnified overrides detection, in both directions; a bad value is reported and ignored.
      fs.mkdirSync(settingsDir, { recursive: true });
      writeLmConfig(false);
      fs.writeFileSync(settingsPath, JSON.stringify({ kvUnified: true }));
      assert.match(await headOf(await booted("sess-kv-override-on")), SHARED, "override true beats a file that says off");
      fs.writeFileSync(settingsPath, JSON.stringify({ kvUnified: false }));
      assert.match(await headOf(await booted("sess-kv-override-off", { v1: v1WithFlag("kv_unified", true) })), SHARED, "override false beats an API that says on");
      fs.writeFileSync(settingsPath, JSON.stringify({ kvUnified: "yes" }));
      const bad = await booted("sess-kv-override-bad");
      assert.match(await headOf(bad), SHARED, "a bad override is ignored: divided either way");
      await bad.commands["waypoint"].handler("status", bad.ctx);
      assert.match(notified(bad), /bad value for "kvUnified" ignored/, "the bad value is reported");
      fs.rmSync(settingsPath, { force: true });
    }
  } finally {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(settingsPath, { force: true });
  }
}
globalThis.fetch = realFetch;

// ---- Phase 28: a context-overflow rejection is recovered, once -----------------
const OVERFLOW = '500 {"message":"Context size has been exceeded.","type":"server_error"}';
const failed = (errorMessage) => ({ message: { role: "assistant", content: [], stopReason: "error", errorMessage } });
{
  // A checkpoint is on standby: it is applied at agent end and the same prompt is resent on the smaller prefix.
  const { s } = await coldSession("sess-overflow");
  s.ctx.isIdle = () => true;
  const clock = fakeClock();
  try {
    await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next question" }, s.ctx);
    await s.events.message_end(failed(OVERFLOW), s.ctx);
    assert.equal(s.readMemory().cut, null, "the overflow is decided at agent end, not mid-run");
    await s.events.agent_end({}, s.ctx);
    assert.match(s.readMemory().cut?.checkpoint ?? "", /sess-overflow summary/, "the standby checkpoint is applied");
    clock.fire(clock.pending(50)[0]);
    assert.equal(s.sent.length, 1, "the prompt is resent once");
    assert.equal(s.sent[0].msg, "next question", "the same prompt");

    // The retry is rejected too: no second automatic retry.
    await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next question" }, s.ctx);
    await s.events.message_end(failed("maximum context length is 4096 tokens"), s.ctx);
    await s.events.agent_end({}, s.ctx);
    assert.equal(clock.pending(50).length, 0, "nothing scheduled after the retry fails");
    assert.equal(s.sent.length, 1, "no second resend");
    assert.match(notified(s), /rejected as over the server's context size too/, "the user is told to checkpoint");
  } finally {
    clock.restore();
  }
}
for (const errorMessage of ["context length exceeded", "prompt is too long for this model"]) {
  // The common equivalents of the same rejection are recognised too.
  const { s } = await coldSession(`sess-overflow-${errorMessage.length}`);
  s.ctx.isIdle = () => true;
  const clock = fakeClock();
  try {
    await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
    await s.events.message_end(failed(errorMessage), s.ctx);
    await s.events.agent_end({}, s.ctx);
    clock.fire(clock.pending(50)[0]);
    assert.equal(s.sent.length, 1, `${errorMessage}: recovered by resending once`);
  } finally {
    clock.restore();
  }
}
{
  // Any other error is not an overflow: no cut, no resend.
  const { s } = await coldSession("sess-not-overflow");
  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
  await s.events.message_end(failed("Compute error."), s.ctx);
  await s.events.agent_end({}, s.ctx);
  assert.equal(s.readMemory().cut, null, "not an overflow: the checkpoint stays on standby");
  assert.equal(s.readMemory().proposals.length, 1, "still proposed");
  assert.equal(s.sent.length, 0, "nothing resent");
}
{
  // No checkpoint on standby: an emergency cut is built from the goal, working memory and latest
  // messages, so the oversized prompt is never sent again.
  const s = boot("sess-overflow-nocp", { tokens: 40000, branch: BRANCH.map((e) => ({ ...e })) });
  await s.events.session_start({}, s.ctx);
  s.ctx.isIdle = () => true;
  const clock = fakeClock();
  try {
    await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
    await s.events.message_end(failed(OVERFLOW), s.ctx);
    await s.events.agent_end({}, s.ctx);
    assert.ok(s.readMemory().cut, "an emergency cut is applied");
    assert.match(s.readMemory().cut.checkpoint, /Automatic emergency checkpoint/, "marked as an emergency checkpoint");
    assert.match(s.readMemory().cut.checkpoint, /also add a watchdog/, "keeps the latest exchange for continuity");
    assert.match(notified(s), /emergency-compacted/, "the user is told an emergency compaction ran");
    clock.fire(clock.pending(50)[0]);
    assert.equal(s.sent.length, 1, "the prompt is resent once on the smaller prefix");
    assert.equal(s.sent[0].msg, "q", "the same prompt");
  } finally {
    clock.restore();
  }
}
{
  // Empty history: there is nothing to cut, so the overflow notice still fires once on the next turn.
  const s = boot("sess-overflow-empty", { tokens: 40000, branch: [] });
  await s.events.session_start({}, s.ctx);
  s.ctx.isIdle = () => true;
  await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q" }, s.ctx);
  await s.events.message_end(failed(OVERFLOW), s.ctx);
  await s.events.agent_end({}, s.ctx);
  assert.equal(s.sent.length, 0, "no resend without a smaller prefix");
  assert.equal(s.readMemory().cut, null, "no cut");
  assert.match(notified(s), /no checkpoint was on standby/, "the user is told why");

  const next = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q2" }, s.ctx);
  assert.equal(next.message?.customType, "waypoint_overflow", "the next turn carries the checkpoint request");
  assert.match(next.message.content, /<waypoint_overflow>[\s\S]*Call `checkpoint` now/, "asks the model to checkpoint now");
  s.branch.push({ type: "custom_message", customType: next.message.customType, content: next.message.content, id: "ov1", parentId: null });
  const again = await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "q3" }, s.ctx);
  assert.equal(again.message, undefined, "told once, not on every turn");
}

// ---- Phase 28b: a request at the window edge compacts before the provider can reject it ----
{
  // A standby checkpoint applies at the window edge even without waiting for grace turns.
  const s = boot("sess-near-window-standby", { tokens: 100000, window: 100000, branch: BRANCH.map((e) => ({ ...e })) });
  await s.events.session_start({}, s.ctx);
  await s.tools.checkpoint.execute("nw1", { summary: "standby near window", continueAfter: false }, undefined, undefined, s.ctx);
  const msgs = BRANCH.map((e) => e.message);
  await s.events.context({ messages: msgs }, s.ctx);
  const out = await s.events.context_with_system({ messages: msgs }, s.ctx);
  assert.ok(out?.messages, "the outgoing request is elided");
  assert.equal(out.messages[0].role, "compactionSummary", "checkpoint rides the head");
  assert.match(s.readMemory().cut.checkpoint, /standby near window/, "the standby is applied at the window edge");
  assert.equal(s.readMemory().overBudgetTurns, 0, "no grace turn was needed");
}
{
  // No standby: an emergency cut is built on the spot from a large new message, using the
  // projected request estimate even when pi's last reported usage is still small.
  const huge = { role: "user", content: "x".repeat(400000) };
  const branch = [...BRANCH.map((e) => ({ ...e })), { id: "huge", type: "message", message: huge }];
  const s = boot("sess-near-window-emergency", { tokens: 1000, window: 100000, branch });
  await s.events.session_start({}, s.ctx);
  const msgs = branch.map((e) => e.message);
  await s.events.context({ messages: msgs }, s.ctx);
  const out = await s.events.context_with_system({ messages: msgs }, s.ctx);
  assert.ok(out?.messages, "an emergency cut keeps the request sendable");
  assert.equal(out.messages[0].role, "compactionSummary", "emergency checkpoint rides the head");
  assert.match(out.messages[0].summary, /Automatic emergency checkpoint/, "marked as an emergency checkpoint");
  assert.ok(out.messages.length - 1 < msgs.length, "earlier history is elided");
  assert.match(notified(s), /emergency-compacted/, "the user is told an emergency compaction ran");
  assert.ok(s.readMemory().cut, "the emergency cut is persisted");
}
{
  // Below the window edge a standby is left alone (normal grace/lock rules still decide).
  const s = boot("sess-below-window-standby", { tokens: 60000, window: 100000, branch: BRANCH.map((e) => ({ ...e })) });
  await s.events.session_start({}, s.ctx);
  await s.tools.checkpoint.execute("bw1", { summary: "stays standby", continueAfter: false }, undefined, undefined, s.ctx);
  const msgs = BRANCH.map((e) => e.message);
  await s.events.context({ messages: msgs }, s.ctx);
  const out = await s.events.context_with_system({ messages: msgs }, s.ctx);
  assert.equal(out, undefined, "below the window edge the standby is left alone");
  assert.equal(s.readMemory().cut, null, "no cut");
  assert.equal(s.readMemory().proposals.length, 1, "still proposed");
}

// Context edits: pi leaves a null-replacement target out of what it sends, so raw branch positions
// and request positions disagree. A cut must be counted on what pi sends, or it never matches and
// the cold-cache replay drops it, sending the full history (the failure seen in a live session).
{
	const branch = [];
	for (let i = 0; i < 40; i++) {
		branch.push({ id: `m${i}`, type: "message", message: i % 2 ? { role: "assistant", content: `answer ${i}` } : { role: "user", content: `question ${i}` } });
	}
	branch.push({ id: "ce1", type: "context_edit", targetId: "m2", replacement: null });
	branch.push({ id: "ce2", type: "context_edit", targetId: "m3", replacement: null });
	const s = boot("sess-edit-boundary", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute("eb-cp", { summary: "edit summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	assert.equal(s.readMemory().proposals?.length, 1, "checkpoint proposed after the edits");
	s.ctx.isIdle = () => true;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
		branch.push({ id: "m40", type: "message", message: { role: "user", content: "next" } }); // pi appends the prompt
		const watch = clock.pending(10000)[0];
		clock.now += 10001;
		clock.fire(watch);
		assert.equal(s.abortCalls.length, 1, "cold first token aborts and retries compacted");
		assert.ok(s.readMemory().cut, "the cut is applied at the timeout");
		const sent = projectBranch(branch).messages;
		const out = await s.events.context({ messages: sent }, s.ctx);
		assert.ok(out?.messages, "the retried request is elided at the boundary");
		assert.ok(out.messages.length - 1 < sent.length - 30, "the history before the boundary is gone");
		assert.ok(s.readMemory().cut, "the working cut survives the retry");
	} finally {
		clock.restore();
	}
}

// A proposal whose boundary no longer matches what pi sends (an edit landed before it) must not
// trigger the cold-cache abort: nothing can be cut, so a retry would be just as slow.
{
	const branch = [];
	for (let i = 0; i < 40; i++) {
		branch.push({ id: `n${i}`, type: "message", message: i % 2 ? { role: "assistant", content: `reply ${i}` } : { role: "user", content: `ask ${i}` } });
	}
	const s = boot("sess-stale-proposal", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute("sp-cp", { summary: "stale summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "ce9", type: "context_edit", targetId: "n5", replacement: null }); // lands before the boundary
	s.ctx.isIdle = () => true;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "again" }, s.ctx);
		branch.push({ id: "n40", type: "message", message: { role: "user", content: "again" } });
		const watch = clock.pending(10000)[0];
		clock.now += 10001;
		clock.fire(watch);
		assert.equal(s.abortCalls.length, 0, "a boundary that cannot apply does not abort the slow request");
		assert.equal(s.readMemory().cut, null, "nothing is cut from a mismatched boundary");
	} finally {
		clock.restore();
	}
}

// Text alone can match a repeated message after an earlier one is removed. The cut must be tied to
// its source entry: here the repeat "continue" that the cut was made on is still in the list, but
// shifted, and a text-only check would elide the wrong message.
{
	const branch = [
		{ id: "r0", type: "message", message: { role: "user", content: "fix the build" } },
		{ id: "r1", type: "message", message: { role: "assistant", content: "Looking" } },
		{ id: "r2", type: "message", message: { role: "user", content: "continue" } },
	];
	const s = boot("sess-repeat-anchor", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.tools.checkpoint.execute("ra-cp", { summary: "repeat summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "r3", type: "message", message: { role: "user", content: "continue" } });
	branch.push({ id: "r4", type: "message", message: { role: "assistant", content: "Done" } });
	branch.push({ id: "rce", type: "context_edit", targetId: "r0", replacement: null }); // shifts everything left
	s.ctx.isIdle = () => true;
	const clock = fakeClock();
	try {
		await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "again" }, s.ctx);
		const watch = clock.pending(10000)[0];
		clock.now += 10001;
		clock.fire(watch);
		assert.equal(s.readMemory().cut, null, "a boundary on a shifted repeat is not applied");
		assert.equal(s.abortCalls.length, 0, "and the slow request is not aborted for it");
	} finally {
		clock.restore();
	}
}

globalThis.fetch = realFetch;
console.log("waypoint: all durability asserts pass");
process.exit(0);
