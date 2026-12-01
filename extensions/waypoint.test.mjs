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
function boot(sessionId, { tokens = 1000, branch: given, model, window, probe } = {}) {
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
	const ctx = {
		cwd: dir,
		model,
		...(probe ? { modelRegistry: { streamSimple: (m, c, o) => ({ result: async () => probe(m, c, o) }) } } : {}),
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => path.join(dir, `${sessionId}.jsonl`),
			getBranch: () => branch,
		},
		getContextUsage: () => ({ contextWindow: window ?? model?.contextWindow ?? 100000, tokens }),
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
	return { ctx, tools, commands, events, notifyLog, sent, activeTools, memoryFile, readMemory, confirmQueue, confirmCalls, selectQueue, inputQueue };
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

// The original flow applies checkpoints at turn end. That is now an explicit policy, so phase 1 sets it.
await s1.commands["waypoint"].handler("checkpoint policy always", s1.ctx);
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
}, undefined, undefined, s1.ctx);

let mem = s1.readMemory();
assert.equal(mem.enabled, true, "enabled persisted");
assert.equal(mem.budgetTokens, 70000, "budget persisted");
assert.equal(mem.idleCompactMinutes, 10, "idle persisted");
assert.equal(mem.keepAwakeMinutes, 5, "keep-awake persisted");
assert.equal(mem.anchorEntryId, "e3", "anchor persisted");
assert.equal(mem.minPinnedTurns, 1, "floor persisted");
assert.equal(Object.keys(mem.kv).length, 2, "kv persisted");
assert.equal(mem.proposal?.summary, "daemon scaffold done; watchdog next", "proposed checkpoint persisted");
assert.equal(mem.pendingCompaction, null, "a proposal is not queued until it is applied");
assert.equal(mem.proposal?.keepFirstTurns, 0, "raw keepFirstTurns stored; floor applies at extraction");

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

// A restored proposal is inert: nothing is queued, so tools are not blocked
const proposalTool = await toolCall(s2, "bash");
assert.notEqual(proposalTool?.block, true, "a restored proposal does not block tools");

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
assert.equal(s2.readMemory().pendingCompaction, null, "checkpoint cleared after application");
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
// clear the queue bookkeeping — no checkpoint is pending right now
assert.equal(s2.readMemory().pendingCompaction, null);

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

await s2.tools.checkpoint.execute("t10", { summary: "checkpoint after agent rewrite", continueAfter: false }, undefined, undefined, s2.ctx);
const cutB = await applyCut(s2);
assert.match(cutB.checkpoint, /AGENT MANDATE V2/, "agent goal baked into the checkpoint");
assert.doesNotMatch(cutB.checkpoint.split("</pinned_context>")[0], /ALWAYS RUN THE FOO TESTS/, "user override replaced by the approved agent goal");

// ---- Episode C: goal clear renders the empty marker ------------------------
await s2.commands["waypoint"].handler("goal clear", s2.ctx);
await s2.tools.checkpoint.execute("t11", { summary: "checkpoint after clear", continueAfter: false }, undefined, undefined, s2.ctx);
const cutC = await applyCut(s2);
assert.doesNotMatch(cutC.checkpoint, /<pinned_context/, "cleared goal renders no block at all");

// ---- Episode D: goal reset re-seeds from the branch -------------------------
await s2.commands["waypoint"].handler("goal reset", s2.ctx);
assert.equal(s2.readMemory().pinnedContext, null, "goal reset returns to unseeded state");
await s2.tools.checkpoint.execute("t12", { summary: "checkpoint after reset", continueAfter: false }, undefined, undefined, s2.ctx);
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
await s10.commands["waypoint"].handler("checkpoint policy always", s10.ctx);
assert.equal(s10.activeTools.includes("wake_defer"), true, "wake_defer declared with the default 45m idle nudge");
await s10.tools.checkpoint.execute("f1", { summary: "mid-flight checkpoint", continueAfter: false }, undefined, undefined, s10.ctx);
assert.equal(s10.readMemory().proposal?.summary, "mid-flight checkpoint", "checkpoint proposed at tool time");
await s10.events.agent_end({}, s10.ctx);
assert.equal(s10.readMemory().pendingCompaction, null, "checkpoint applied at turn end");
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
assert.equal(s11.readMemory().pendingCompaction, null, "at-floor deferral queues nothing");
assert.match(d1res.content[0].text, /deferred for 30m/, "deferral reports the requested minutes");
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
  assert.ok(m13.proposal?.applyOnProposal, "over the gate => a shrink checkpoint is proposed and marked to apply");
  assert.equal(m13.proposal.continueAfter, false, "auto-queue sleeps after shrinking, does not resume");
  assert.match(m13.proposal.summary, /waiting for the CI run/, "the agent's own summary is used for the checkpoint");

  // The agent that compacted FIRST (continueAfter: true) defers as-is: its summary wins.
  await s13.tools.checkpoint.execute("g2", { summary: "deliberate checkpoint: step 2 done", continueAfter: true }, undefined, undefined, s13.ctx);
  const d = await s13.tools.wake_defer.execute("g3", { minutes: 120 }, undefined, undefined, s13.ctx);
  const m13b = s13.readMemory();
  assert.match(m13b.proposal.summary, /deliberate checkpoint/, "the agent's own checkpoint summary is preserved");
  assert.equal(m13b.proposal.continueAfter, true, "the agent chose to continue after its shrink");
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
  await s.commands["waypoint"].handler("checkpoint policy always", s.ctx);
  await s.tools.checkpoint.execute("o1", { summary: "off/on elision", continueAfter: false }, undefined, undefined, s.ctx);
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
    await compacted.commands["waypoint"].handler("checkpoint policy always", compacted.ctx);
    await compacted.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "work" }, compacted.ctx);
    await compacted.events.agent_settled({ aborted: false }, compacted.ctx);
    assert.equal(compacted.sent.length, 1, "settle pokes");
    await compacted.tools.checkpoint.execute("c1", { summary: "done and compacted", continueAfter: false }, undefined, undefined, compacted.ctx);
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

  // the default policy is cold: nothing is cut at turn end, the cache is probed before the next turn
  assert.equal(pr.readMemory().policy, "cold", "policy defaults to cold");
  await pr.commands["waypoint"].handler("checkpoint policy ask", pr.ctx); // this phase exercises the user-decides path
  await pr.tools.checkpoint.execute("p1", { summary: "proposal summary", continueAfter: false }, undefined, undefined, pr.ctx);
  await pr.events.agent_end({}, pr.ctx);
  assert.equal(pr.readMemory().cut, null, "ask: no cut is applied at turn end");
  assert.equal(pr.readMemory().proposal?.summary, "proposal summary", "the proposal waits");
  assert.equal(await pr.events.context({ messages: BRANCH.map((e) => e.message) }, pr.ctx), undefined, "ask: the window is unchanged");
  assert.match(notified(pr), /Checkpoint proposed/, "the user is told a checkpoint is waiting");
  assert.match(notified(pr), /Prefix 40k/, "the decision shows the prefix size");

  // the conversation keeps going; the proposal still cuts at the point it was made
  branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "more work after the proposal" } });
  branch.push({ id: "e5", type: "message", message: { role: "user", content: "and one more question" } });
  await pr.commands["waypoint"].handler("checkpoint apply", pr.ctx);
  const applied = pr.readMemory().cut;
  assert.ok(applied, "apply cuts the checkpoint");
  assert.equal(applied.prefixCount, 3, "cut stays at the proposal point, not the live end");
  assert.equal(pr.readMemory().proposal, null, "applied proposal is cleared");
  const after = await pr.events.context({ messages: branch.filter((e) => e.type === "message").map((e) => e.message) }, pr.ctx);
  assert.equal(after.messages.length, 1 + 2, "checkpoint then the two turns that came after the proposal");

  // dismiss drops a proposal without applying it
  const dm = boot("sess-dismiss", { tokens: 40000 });
  await dm.events.session_start({}, dm.ctx);
  await dm.tools.checkpoint.execute("d1", { summary: "dropped", continueAfter: false }, undefined, undefined, dm.ctx);
  await dm.commands["waypoint"].handler("checkpoint dismiss", dm.ctx);
  assert.equal(dm.readMemory().proposal, null, "dismiss clears the proposal");
  await dm.events.agent_end({}, dm.ctx);
  assert.equal(dm.readMemory().cut, null, "dismissed proposal never applies");
  assert.match(notified(dm), /dropped/, "dismiss confirms");
}

// ---- Phase 19: cold policy probes the cache before the next turn ---------------
// The cache is never assumed from elapsed time: before a turn is sent, the prefix the last
// request used is re-sent with a one-token cap, and the provider's answer decides.
const PROBE_MODEL = { provider: "test", id: "probe-model", contextWindow: 100000 };
const SYS = { role: "system", content: "base prompt", timestamp: 0 };
const msgsOf = (branch) => branch.filter((e) => e.type === "message").map((e) => e.message);
const sentOf = (branch) => [SYS, ...msgsOf(branch)];
function probeWith(reply) {
	const calls = [];
	const fn = async (model, context, options) => {
		calls.push({ model, context, options });
		return reply(calls.length);
	};
	fn.calls = calls;
	return fn;
}
const WARM = () => ({ stopReason: "stop", usage: { input: 0, cacheRead: 9000, cacheWrite: 0 } });
const COLD = () => ({ stopReason: "stop", usage: { input: 0, cacheRead: 0, cacheWrite: 9000 } });
{
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(WARM);
	const s = boot("sess-probe-warm", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("w1", { summary: "settled summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	assert.ok(s.readMemory().proposal, "the settled checkpoint waits for the next turn");
	assert.equal(probe.calls.length, 0, "nothing is probed until the next turn is about to be sent");

	// the user comes back: the last request ended at the user message before the assistant reply
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next question" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next question" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const full = sentOf(branch);
	const out = await s.events.context_with_system({ type: "context_with_system", messages: full }, s.ctx);
	assert.equal(probe.calls.length, 1, "one probe before the turn");
	assert.deepEqual(probe.calls[0].context.messages, full.slice(0, 4), "the probe re-sends exactly the prefix the last request used");
	assert.equal(probe.calls[0].options.maxTokens, 1, "the probe generates one token");
	assert.equal(out, undefined, "warm: the turn goes out as it is");
	assert.equal(s.readMemory().cut, null, "warm: nothing is cut");
	assert.match(notified(s), /Cache warm/, "warm is reported");

	// a tool loop inside the same turn does not probe again
	await s.events.context_with_system({ type: "context_with_system", messages: full }, s.ctx);
	assert.equal(probe.calls.length, 1, "later requests in the turn are not probed");
}
{
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(COLD);
	const s = boot("sess-probe-cold", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("c1", { summary: "settled summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);

	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next question" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next question" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const full = sentOf(branch);
	const out = await s.events.context_with_system({ type: "context_with_system", messages: full }, s.ctx);
	assert.equal(probe.calls.length, 1, "one probe before the turn");
	assert.ok(s.readMemory().cut, "cold: the checkpoint is applied");
	assert.equal(s.readMemory().proposal, null, "applied proposal is cleared");
	assert.deepEqual(out.messages.slice(0, 2).map((m) => m.role), ["system", "compactionSummary"], "the turn is sent with the checkpoint in place of the old history");
	assert.match(out.messages[1].summary, /settled summary/, "the checkpoint carries the agent's summary");
	assert.deepEqual(out.messages.slice(2), msgsOf(branch).slice(3), "the messages after the cut boundary are kept verbatim");
	assert.equal(s.readMemory().cut.prefixCount, 3, "the cut sits at the proposal point");
	assert.match(notified(s), /Cache cold/, "cold is reported");

	// the next request of the same turn is elided by the context hook, not probed again
	const again = await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	assert.equal(again.messages[0].role, "compactionSummary", "later requests keep the checkpoint");
	assert.equal(probe.calls.length, 1, "no second probe");
}
{
	// a probe that is not answered inside the budget is cold: it is stopped, never replayed to the end
	const branch = BRANCH.map((e) => ({ ...e }));
	const stuck = async (model, context, options) => {
		stuck.calls.push(options);
		return new Promise((resolve) => options.signal.addEventListener("abort", () => resolve({ stopReason: "aborted", usage: { input: 0, cacheRead: 0, cacheWrite: 0 } })));
	};
	stuck.calls = [];
	const s = boot("sess-probe-budget", { tokens: 40000, branch, model: PROBE_MODEL, probe: stuck });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("l1", { summary: "budget summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const out = await s.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, s.ctx);
	assert.equal(stuck.calls.length, 1, "the probe was sent");
	assert.ok(out && out.messages.some((m) => m.role === "compactionSummary"), "no answer inside the budget: the checkpoint is applied");
	assert.match(notified(s), /no answer within 3s/, "the reason is reported");
}
{
	// a fast answer from a provider that reports no cache fields is warm (LM Studio-style)
	const branch = BRANCH.map((e) => ({ ...e }));
	const fast = probeWith(() => ({ stopReason: "stop", usage: { input: 9807, cacheRead: 0, cacheWrite: 0 } }));
	const w = boot("sess-probe-latency-warm", { tokens: 40000, branch, model: PROBE_MODEL, probe: fast });
	await w.events.session_start({}, w.ctx);
	await w.commands["waypoint"].handler("checkpoint policy cold", w.ctx);
	await w.events.before_agent_start({ systemPrompt: "base" }, w.ctx);
	await w.tools.checkpoint.execute("l2", { summary: "warm latency", continueAfter: false }, undefined, undefined, w.ctx);
	await w.events.agent_end({}, w.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await w.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, w.ctx);
	await w.events.context({ messages: msgsOf(branch) }, w.ctx);
	const o = await w.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, w.ctx);
	assert.equal(fast.calls.length, 1, "the probe was sent");
	assert.equal(o, undefined, "a prompt-matched answer inside the budget with no cache fields: carry on");
	assert.equal(w.readMemory().cut, null);
}
{
	// the probe must be the same request as the last one: its token count is checked against the last usage
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(() => ({ stopReason: "stop", usage: { input: 0, cacheRead: 9000, cacheWrite: 0 } }));
	const m = boot("sess-probe-mismatch", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await m.events.session_start({}, m.ctx);
	await m.commands["waypoint"].handler("checkpoint policy cold", m.ctx);
	await m.events.before_agent_start({ systemPrompt: "base" }, m.ctx);
	await m.tools.checkpoint.execute("x1", { summary: "mismatch summary", continueAfter: false }, undefined, undefined, m.ctx);
	await m.events.agent_end({}, m.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await m.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, m.ctx);
	await m.events.context({ messages: msgsOf(branch) }, m.ctx);
	const full = sentOf(branch);
	full[4] = { ...full[4], usage: { input: 5000, output: 1, cacheRead: 0, cacheWrite: 0 } }; // the last request had 5000 prompt tokens
	const o = await m.events.context_with_system({ type: "context_with_system", messages: full }, m.ctx);
	assert.equal(o, undefined, "a probe that does not match the last request is not trusted: nothing is cut");
	assert.equal(m.readMemory().cut, null);
	assert.ok(m.readMemory().proposal, "the checkpoint stays proposed");
	assert.match(notified(m), /not the same prefix/, "the mismatch is reported");
}
{
	// a rewind of a few thousand tokens to a cache checkpoint is acceptable
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(() => ({ stopReason: "stop", usage: { input: 200, cacheRead: 2800, cacheWrite: 0 } })); // 3000 tokens: 2000 short of the last request
	const r = boot("sess-probe-rewind", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await r.events.session_start({}, r.ctx);
	await r.commands["waypoint"].handler("checkpoint policy cold", r.ctx);
	await r.events.before_agent_start({ systemPrompt: "base" }, r.ctx);
	await r.tools.checkpoint.execute("y1", { summary: "rewind summary", continueAfter: false }, undefined, undefined, r.ctx);
	await r.events.agent_end({}, r.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await r.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, r.ctx);
	await r.events.context({ messages: msgsOf(branch) }, r.ctx);
	const full = sentOf(branch);
	full[4] = { ...full[4], usage: { input: 5000, output: 1, cacheRead: 0, cacheWrite: 0 } };
	const o = await r.events.context_with_system({ type: "context_with_system", messages: full }, r.ctx);
	assert.equal(o, undefined, "a 2000-token shortfall against a 5000-token request is a rewind, and the warm cache carries on");
	assert.match(notified(r), /Cache warm/, "the rewind is judged, not rejected");
}
{
	// no model access (or an unknown answer): the checkpoint is kept for the user, never guessed
	const branch = BRANCH.map((e) => ({ ...e }));
	const s = boot("sess-probe-unknown", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("u1", { summary: "unknown summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const o = await s.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, s.ctx);
	assert.equal(o, undefined, "unknown cache state: the turn is not altered");
	assert.equal(s.readMemory().cut, null, "unknown cache state: nothing is cut");
	assert.ok(s.readMemory().proposal, "unknown cache state: the checkpoint stays proposed");
	assert.match(notified(s), /could not be probed/, "unknown cache state is reported");
}
{
	// the manual compact still applies at turn end, whatever the policy
	const forced = boot("sess-manual", { tokens: 40000 });
	await forced.events.session_start({}, forced.ctx);
	await forced.commands["waypoint"].handler("checkpoint now", forced.ctx);
	await forced.tools.checkpoint.execute("m1", { summary: "manual compact", continueAfter: false }, undefined, undefined, forced.ctx);
	await forced.events.agent_end({}, forced.ctx);
	assert.ok(forced.readMemory().cut, "/waypoint compact applies at turn end, regardless of policy");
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

// ---- Phase 19b: a resumed session is decided by the probe, not by the clock ----
// Restart-safe: the proposal is restored, and the first turn after the resume probes the cache.
{
	const realNow = Date.now;
	let now = realNow();
	Date.now = () => now;
	try {
		const first = boot("sess-resume", { tokens: 40000, model: PROBE_MODEL, probe: probeWith(COLD) });
		await first.events.session_start({}, first.ctx);
		await first.commands["waypoint"].handler("checkpoint policy cold", first.ctx);
		await first.events.before_agent_start({ systemPrompt: "base" }, first.ctx);
		await first.tools.checkpoint.execute("r1", { summary: "resume summary", continueAfter: false }, undefined, undefined, first.ctx);
		await first.events.agent_end({}, first.ctx);

		now += 40 * 60_000; // the user walks away for 40 minutes; the process goes down
		const branch = first.ctx.sessionManager.getBranch();
		branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
		branch.push({ id: "e5", type: "message", message: { role: "user", content: "back again" } });
		const warmProbe = probeWith(WARM);
		const resumed = boot("sess-resume", { tokens: 40000, model: PROBE_MODEL, probe: warmProbe });
		await resumed.events.session_start({}, resumed.ctx);
		assert.ok(resumed.readMemory().proposal, "the proposal is restored on resume");
		await resumed.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "back again" }, resumed.ctx);
		await resumed.events.context({ messages: msgsOf(branch) }, resumed.ctx);
		const o = await resumed.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, resumed.ctx);
		assert.equal(warmProbe.calls.length, 1, "the resumed turn is probed");
		assert.equal(o, undefined, "40 minutes later but the cache answers warm: carry on");
		assert.equal(resumed.readMemory().cut, null, "a warm resume is not cut");
	} finally {
		Date.now = realNow;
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
	const p = s.readMemory().proposal;
	assert.equal(p.snapshot.prefixCount, 5, "the cut stops before the open checkpoint call, keeping the answered tool pair");
	assert.equal(p.snapshot.anchorRole, "toolResult", "the anchor is the last answered message");
}

// ---- Phase 24: the probe is bounded, judged on evidence, and sent only for incoming messages ----
{
	// a provider that ignores the abort signal still ends at the budget
	const branch = BRANCH.map((e) => ({ ...e }));
	const ignores = async () => new Promise(() => {});
	ignores.calls = [];
	const probe = async (m, c, o) => { ignores.calls.push(o); return ignores(); };
	probe.calls = ignores.calls;
	const s = boot("sess-probe-ignores-abort", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("g1", { summary: "stuck summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const started = Date.now();
	const out = await s.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, s.ctx);
	assert.ok(Date.now() - started < 6_000, "a probe that never answers is stopped at the budget");
	assert.ok(out && out.messages.some((m) => m.role === "compactionSummary"), "stopped at the budget counts as cold: applied");
}
{
	// a provider that reports cache fields elsewhere in the transcript: a fast miss is a miss
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(() => ({ stopReason: "stop", usage: { input: 9807, cacheRead: 0, cacheWrite: 0 } }));
	const s = boot("sess-probe-reports-cache", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("h1", { summary: "miss summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer", usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 9807 } } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const out = await s.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, s.ctx);
	assert.ok(out && out.messages.some((m) => m.role === "compactionSummary"), "a reported miss is cold, however fast the answer");
}
{
	// internal waypoint pokes are not incoming messages: no probe
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(WARM);
	const s = boot("sess-probe-poke", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("p1", { summary: "poke summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "poke" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "<settle_compact_poke>At rest.</settle_compact_poke>" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	await s.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, s.ctx);
	assert.equal(probe.calls.length, 0, "a waypoint poke is not probed");
	assert.ok(s.readMemory().proposal, "the checkpoint stays proposed through a poke");
	// positive control: the same turn with an incoming message is probed
	branch.push({ id: "e6", type: "message", message: { role: "user", content: "real message" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "please keep_awake_tick the logs" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	await s.events.context_with_system({ type: "context_with_system", messages: sentOf(branch) }, s.ctx);
	assert.equal(probe.calls.length, 1, "an incoming message that merely mentions a tag name is probed");
}
{
	// a shortfall beyond the counting slack is a different request
	const branch = BRANCH.map((e) => ({ ...e }));
	const probe = probeWith(() => ({ stopReason: "stop", usage: { input: 0, cacheRead: 4000, cacheWrite: 0 } }));
	const s = boot("sess-probe-shortfall", { tokens: 40000, branch, model: PROBE_MODEL, probe });
	await s.events.session_start({}, s.ctx);
	await s.commands["waypoint"].handler("checkpoint policy cold", s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("f1", { summary: "shortfall summary", continueAfter: false }, undefined, undefined, s.ctx);
	await s.events.agent_end({}, s.ctx);
	branch.push({ id: "e4", type: "message", message: { role: "assistant", content: "answer" } });
	branch.push({ id: "e5", type: "message", message: { role: "user", content: "next" } });
	await s.events.before_agent_start({ systemPrompt: "base", messageType: "user", prompt: "next" }, s.ctx);
	await s.events.context({ messages: msgsOf(branch) }, s.ctx);
	const full = sentOf(branch);
	full[4] = { ...full[4], usage: { input: 9000, output: 1, cacheRead: 0, cacheWrite: 0 } };
	const o = await s.events.context_with_system({ type: "context_with_system", messages: full }, s.ctx);
	assert.equal(o, undefined, "a 5000-token shortfall is not trusted: nothing is cut");
	assert.match(notified(s), /not the same prefix/, "the shortfall is reported");
}
{
	// an empty tool result must not move the anchor off the boundary entry
	const branch = BRANCH.map((e) => ({ ...e }));
	branch.push({ id: "t1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }] } });
	branch.push({ id: "t2", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "" }] } });
	branch.push({ id: "t3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "checkpoint", arguments: {} }] } });
	const s = boot("sess-anchor-empty", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("a1", { summary: "anchor summary", continueAfter: false }, undefined, undefined, s.ctx);
	const p = s.readMemory().proposal;
	assert.equal(p.snapshot.prefixCount, 5, "the boundary is the answered empty result");
	assert.equal(p.snapshot.anchorRole, "toolResult", "the anchor is that entry, even though its text is empty");
}
{
	// a tool call that never got a result is orphaned once the user speaks again: it must not pin the boundary
	const branch = BRANCH.map((e) => ({ ...e }));
	branch.push({ id: "o1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc9", name: "bash", arguments: {} }] } });
	branch.push({ id: "o2", type: "message", message: { role: "user", content: "try again" } });
	branch.push({ id: "o3", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc2", name: "checkpoint", arguments: {} }] } });
	const s = boot("sess-orphan", { tokens: 40000, branch });
	await s.events.session_start({}, s.ctx);
	await s.events.before_agent_start({ systemPrompt: "base" }, s.ctx);
	await s.tools.checkpoint.execute("o4", { summary: "orphan summary", continueAfter: false }, undefined, undefined, s.ctx);
	const p = s.readMemory().proposal;
	assert.equal(p.snapshot.prefixCount, 5, "the orphaned call does not stop the cut at the user's message");
	assert.equal(p.snapshot.anchorRole, "user", "the anchor is the user message");
}
// ---- Phase 22: the checkpoint subcommand groups the proposal controls -------------
{
  const ck = boot("sess-checkpoint", { tokens: 40000 });
  await ck.events.session_start({}, ck.ctx);
  await ck.tools.checkpoint.execute("k1", { summary: "via checkpoint", continueAfter: false }, undefined, undefined, ck.ctx);
  await ck.commands["waypoint"].handler("checkpoint show", ck.ctx);
  assert.match(notified(ck), /Checkpoint proposed at \d{1,2}:\d{2}.* \(just now\)/, "checkpoint show carries the time it was proposed");
  await ck.commands["waypoint"].handler("checkpoint policy cold", ck.ctx);
  assert.equal(ck.readMemory().policy, "cold", "checkpoint policy sets the policy");
  await ck.commands["waypoint"].handler("checkpoint policy always", ck.ctx);
  await ck.commands["waypoint"].handler("checkpoint apply", ck.ctx);
  assert.ok(ck.readMemory().cut, "checkpoint apply cuts");
  await ck.commands["waypoint"].handler("checkpoint bogus", ck.ctx);
  assert.match(notified(ck), /Usage: \/waypoint checkpoint/, "unknown checkpoint action shows usage");
  await ck.commands["waypoint"].handler("checkpoint now", ck.ctx);
  assert.match(ck.sent.at(-1).msg, /force_compact/, "checkpoint now asks the agent to checkpoint");
}

// ---- Phase 23: Orca bots default settle on; project agents keep it off ----------
{
  const bot = boot("sess-bot");
  process.env.ORCA_BOT_TOOLS_TOKEN = "test-token";
  try {
    await bot.events.session_start({}, bot.ctx);
  } finally {
    delete process.env.ORCA_BOT_TOOLS_TOKEN;
  }
  await bot.events.before_agent_start({ systemPrompt: "base" }, bot.ctx); // first turn persists the defaults
  assert.equal(bot.readMemory().settleCompact, true, "an Orca bot starts with settle on");

  const project = boot("sess-project");
  await project.events.session_start({}, project.ctx);
  await project.events.before_agent_start({ systemPrompt: "base" }, project.ctx);
  assert.equal(project.readMemory().settleCompact, false, "a project agent starts with settle off");

  // an explicit choice is stored, and a restart keeps it even inside a bot
  await project.commands["waypoint"].handler("settle on", project.ctx);
  const restarted = boot("sess-project");
  await restarted.events.session_start({}, restarted.ctx);
  assert.equal(restarted.readMemory().settleCompact, true, "a stored settle choice survives a restart");
}

// ---- Phase 24: the ceiling is min(override, window); Orca bots default to 64k ----
{
  process.env.ORCA_BOT_TOOLS_TOKEN = "test-token";
  let botBig, botSmall;
  try {
    botBig = boot("sess-bot-budget", { window: 200000 });
    await botBig.events.session_start({}, botBig.ctx);
    botSmall = boot("sess-bot-small", { window: 50000 });
    await botSmall.events.session_start({}, botSmall.ctx);
  } finally {
    delete process.env.ORCA_BOT_TOOLS_TOKEN;
  }
  await botBig.events.before_agent_start({ systemPrompt: "base" }, botBig.ctx); // first turn persists the defaults
  assert.equal(botBig.readMemory().budgetTokens, 64000, "a bot starts with a 64k override");
  const bigHead = await botBig.events.before_agent_start({ systemPrompt: "base" }, botBig.ctx);
  assert.match(bigHead.systemPrompt, /64k tokens \(of the 200k-token/, "64k override is the ceiling in a big window");
  await botSmall.events.before_agent_start({ systemPrompt: "base" }, botSmall.ctx);
  const smallHead = await botSmall.events.before_agent_start({ systemPrompt: "base" }, botSmall.ctx);
  assert.match(smallHead.systemPrompt, /50k tokens \(of the 50k-token/, "min(64k, window): a 50k window caps the ceiling at 50k");

  const plain = boot("sess-plain-budget", { window: 200000 });
  await plain.events.session_start({}, plain.ctx);
  await plain.events.before_agent_start({ systemPrompt: "base" }, plain.ctx);
  assert.equal(plain.readMemory().budgetTokens ?? null, null, "a project agent defaults to window minus headroom");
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
  assert.deepEqual(Object.keys(written).sort(), ["budget", "idleMinutes", "policy", "settle"], "init writes the four settings");
  await author.commands["waypoint"].handler("settings init", author.ctx);
  assert.match(notified(author), /already exists/, "init never overwrites an existing file");

  // the file is cross-session: a fresh session takes it, whatever it stored before
  fs.writeFileSync(settingsFile, JSON.stringify({ settle: true, policy: "cold", budget: 64000, idleMinutes: 0 }));
  const later = boot("sess-later");
  await later.events.session_start({}, later.ctx);
  await later.events.before_agent_start({ systemPrompt: "base" }, later.ctx);
  assert.equal(later.readMemory().settleCompact, true, "file applies settle");
  assert.equal(later.readMemory().policy, "cold", "file applies policy");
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

console.log("waypoint: all durability asserts pass");
process.exit(0);
