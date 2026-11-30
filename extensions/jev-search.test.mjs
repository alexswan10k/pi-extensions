// node extensions/jev-search.test.mjs
// Pure helpers behind semantic_search: batch-size discovery from the models API,
// chunk sizing, chunking, history units and ranking. No model, no network beyond a stub.
import assert from "node:assert/strict";
import http from "node:http";
import {
	chunkCharsFor,
	branchFromSessionLines,
	chunkText,
	historyUnits,
	matchQuestion,
	partition,
	physicalBatchSize,
	rankMatches,
} from "../lib/jev-search.ts";

// --- physicalBatchSize: reads the real field, per model, and falls back safely ---
const srv = http.createServer((req, res) => {
	if (req.url === "/api/v1/models") {
		res.setHeader("content-type", "application/json");
		res.end(
			JSON.stringify({
				models: [
					{ key: "d1-2b", loaded_instances: [{ id: "d1-2b", config: { eval_batch_size: 2048, physical_batch_size: 512 } }] },
					{ key: "d1-omni-600m", loaded_instances: [{ id: "d1-omni-600m", config: { eval_batch_size: 2048, physical_batch_size: 2048 } }] },
				],
			}),
		);
		return;
	}
	res.statusCode = 404;
	res.end("{}");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}/v1`;

assert.equal(await physicalBatchSize(base, "d1-2b"), 512, "uses physical_batch_size, not eval_batch_size");
assert.equal(await physicalBatchSize(base, "d1-omni-600m"), 2048, "each model gets its own limit");
assert.equal(await physicalBatchSize(base, "unknown-model"), 512, "unknown model falls back to the safe default");
assert.equal(await physicalBatchSize("http://127.0.0.1:1/v1", "d1-2b-unreachable"), 512, "unreachable server falls back");
srv.close();

// --- chunkCharsFor: stays under the batch, with the question's tokens reserved ---
const q = matchQuestion("the self-compaction budget");
const small = chunkCharsFor(512, q.instructions);
const big = chunkCharsFor(2048, q.instructions);
assert.ok(small > 0 && big > small, "bigger batch, bigger chunks");
assert.ok(Math.ceil(small / 4) + Math.ceil(q.instructions.length / 4) < 512, "a 512-token chunk plus the question fits the batch");
assert.ok(Math.ceil(big / 4) + Math.ceil(q.instructions.length / 4) < 2048, "a 2048-token chunk plus the question fits the batch");

// --- chunkText: full coverage, overlap, no empty tail ---
const text = "x".repeat(10_000);
const pieces = chunkText(text, 1000);
assert.equal(pieces[0].start, 0);
assert.equal(pieces.at(-1).end, text.length, "last piece reaches the end");
for (let i = 1; i < pieces.length; i++) assert.ok(pieces[i].start < pieces[i - 1].end, "adjacent pieces overlap");
assert.ok(pieces.every((p) => p.text.length <= 1000), "no piece exceeds the cap");
assert.equal(chunkText("short", 1000).length, 1, "short text is one piece");

// --- historyUnits: user/assistant text only, labelled by user turn ---
const branch = [
	{ type: "message", message: { role: "user", content: "first question" } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer one" }, { type: "toolCall" }] } },
	{ type: "message", message: { role: "toolResult", content: "ignored" } },
	{ type: "compaction" },
	{ type: "message", message: { role: "user", content: "second question" } },
	{ type: "message", message: { role: "assistant", content: "   " } },
];
const units = historyUnits(branch);
assert.deepEqual(
	units.map((u) => [u.label, u.text]),
	[
		["turn 1 user", "first question"],
		["turn 1 assistant", "answer one"],
		["turn 2 user", "second question"],
	],
);
assert.ok(units.every((u) => u.source === "history"));

// --- partition: long units split into labelled parts ---
const parts = partition([{ source: "file", label: "src/a.ts", text: "y".repeat(3000) }], 1000);
assert.ok(parts.length > 1);
assert.match(parts[0].where, /src\/a\.ts \(part 1\/\d+\)/);

// --- rankMatches: highest first, top-N, excerpt trimmed ---
const scored = [
	{ source: "history", label: "turn 1 user", where: "turn 1 user", text: "alpha   beta", probability: 0.2 },
	{ source: "file", label: "f", where: "f", text: "gamma", probability: 0.9 },
	{ source: "history", label: "turn 2 user", where: "turn 2 user", text: "delta", probability: 0.6 },
];
const top = rankMatches(scored, 2);
assert.deepEqual(top.map((t) => t.where), ["f", "turn 2 user"]);
assert.equal(rankMatches(scored, 10).at(-1).excerpt, "alpha beta", "excerpt collapses whitespace");

// --- branchFromSessionLines: walks parentId from the last entry; a fork keeps only its own path ---
const lines = [
	JSON.stringify({ type: "session", id: "s", cwd: "/x" }), // header: no parent, still a root candidate
	JSON.stringify({ type: "message", id: "a", parentId: null, message: { role: "user", content: "root q" } }),
	JSON.stringify({ type: "message", id: "b", parentId: "a", message: { role: "assistant", content: "old answer" } }),
	JSON.stringify({ type: "message", id: "c", parentId: "a", message: { role: "assistant", content: "fork answer" } }),
	"{not json", // partial write while live
	JSON.stringify({ type: "message", id: "d", parentId: "c", message: { role: "user", content: "follow up" } }),
];
assert.deepEqual(branchFromSessionLines(lines).map((e) => e.id), ["a", "c", "d"], "branch is the leaf's path, root first");
assert.deepEqual(historyUnits(branchFromSessionLines(lines)).map((u) => u.text), ["root q", "fork answer", "follow up"]);
assert.deepEqual(branchFromSessionLines([]), [], "empty file gives an empty branch");

console.log("jev-search: ok");
