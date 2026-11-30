// node extensions/jev-cli.test.mjs
// bin/jev as a Unix filter, run as a real subprocess against a stub LM Studio. No model.
// The stub answers from the input: text containing "fox" scores high, everything else low.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jev = path.join(root, "bin/jev");
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "jevcli-"));

const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v1/models") {
      res.end(JSON.stringify({ models: [{ key: "d1-2b", loaded_instances: [{ config: { physical_batch_size: 512 } }] }] }));
      return;
    }
    if (req.url === "/api/v0/models") {
      res.end(JSON.stringify({ data: [{ id: "d1-2b", type: "decision", state: "loaded", loaded_context_length: 128000 }, { id: "chat", type: "llm" }] }));
      return;
    }
    if (req.url === "/v1/decisions") {
      const p = JSON.parse(body);
      const hit = (p.input || "").includes("fox") || (p.images || []).length > 0;
      const answers = p.questions.map((q) =>
        q.type === "choice"
          ? { type: "choice", name: q.name, choice: q.choices[hit ? 0 : 1].value, confidence: 0.5 }
          : q.type === "score"
            ? { type: "score", name: q.name, score: hit ? 1 : 0, confidence: 0.5 }
            : { type: "predicate", name: q.name, probability: hit ? 0.9 : 0.1 },
      );
      res.end(JSON.stringify({ model: p.model, answers }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}/v1`;

// Async on purpose: the stub server shares this event loop, so a blocking spawn would deadlock.
function run(args, { input, cwd = dir } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(jev, args, {
      cwd,
      env: { ...process.env, JEV_BASE_URL: base, JEV_MODEL: "d1-2b", PI_AGENT_DIR: path.join(dir, "no-agent") },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.on("error", () => {}); // a CLI that exits early may close its stdin first
    child.stdin.end(input ?? "");
  });
}

// --- ask: stdin as one item, labelled "-", plain "<value><TAB><item>" ---
let r = await run(["ask", "is this about a fox?"], { input: "a fox story" });
assert.equal(r.code, 0);
assert.equal(r.out, "0.9000\t-\n");

// --- ask --each: one line per input line, in order; --top sorts and cuts ---
r = await run(["ask", "fox?", "--each"], { input: "fox one\nnothing\nfox two\n" });
assert.equal(r.out, "0.9000\tfox one\n0.1000\tnothing\n0.9000\tfox two\n");
r = await run(["ask", "fox?", "--each", "--top", "1"], { input: "fox one\nnothing\nfox two\n" });
assert.equal(r.out.split("\n")[0], "0.9000\tfox one");
assert.equal(r.out.trim().split("\n").length, 1);

// --- ask --min: keeps only the high scores ---
r = await run(["ask", "fox?", "--each", "--min", "0.5"], { input: "fox one\nnothing\n" });
assert.equal(r.out, "0.9000\tfox one\n");

// --- ask --paths and -0: file lists from stdin, labelled relative to cwd ---
fs.writeFileSync(path.join(dir, "a.md"), "fox notes");
fs.writeFileSync(path.join(dir, "b.md"), "invoice");
r = await run(["ask", "fox?", "--paths"], { input: "a.md\nb.md\n" });
assert.equal(r.out, "0.9000\ta.md\n0.1000\tb.md\n");
r = await run(["ask", "fox?", "-0"], { input: "b.md\0a.md\0" });
assert.equal(r.out, "0.1000\tb.md\n0.9000\ta.md\n");

// --- images: piped bytes by magic number, and image files by extension ---
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("stub image body")]);
fs.writeFileSync(path.join(dir, "pic.png"), PNG);
r = await run(["ask", "anything?"], { input: PNG });
assert.equal(r.out, "0.9000\t-\n", "piped PNG bytes are judged as an image, not decoded as text");
r = await run(["ask", "anything?", "--paths"], { input: "pic.png\n" });
assert.equal(r.out, "0.9000\tpic.png\n");
r = await run(["search", "a picture", "--paths"], { input: "pic.png\n" });
assert.match(r.out, /^0\.9000\tpic\.png\t\[image\]$/m);

// --- ask --json: NDJSON, one object per item, parsable line by line ---
r = await run(["ask", "fox?", "--each", "--json"], { input: "fox one\n" });
const obj = JSON.parse(r.out.trim());
assert.equal(obj.item, "fox one");
assert.equal(obj.type, "predicate");
assert.equal(obj.probability, 0.9);

// --- ask: choice and score output, plain and structured ---
r = await run(["ask", "kind?", "--options", "bug,feature", "--each"], { input: "fox\n" });
assert.equal(r.out, "bug\tfox\n");
r = await run(["ask", "rate?", "--levels", "low,high", "--each"], { input: "fox\n" });
assert.equal(r.out, "1.0000\tfox\n");

// --- search: stdin text and paths, "<score><TAB><where><TAB><excerpt>", sorted, top-N ---
r = await run(["search", "foxes", "--each", "--top", "1"], { input: "invoice\nfox den\nfox\n" });
const lines = r.out.trim().split("\n");
assert.equal(lines.length, 1);
assert.match(lines[0], /^0\.9000\tline 2\tfox den$/);
r = await run(["search", "foxes", "--paths"], { input: "a.md\nb.md\n" });
assert.match(r.out, /^0\.9000\ta\.md\t/m);
assert.equal(r.out.trim().split("\n")[0].split("\t")[1], "a.md", "highest score first");

// --- exit codes and stderr discipline ---
r = await run(["ask"]);
assert.equal(r.code, 2, "missing question is a usage error");
assert.match(r.err, /needs a question/);
assert.equal(r.out, "", "errors never reach stdout");
r = await run(["ask", "fox?"], { input: "" });
assert.equal(r.code, 2, "empty stdin is a usage error, not an empty answer");
r = await run(["ask", "fox?", "--bogus"]);
assert.equal(r.code, 2);
r = await run(["ask", "fox?", "--min", "2"], { input: "x" });
assert.equal(r.code, 2, "out-of-range --min is a usage error");
r = await run(["nope"]);
assert.equal(r.code, 2);

// --- models and config: plain columns, and --json ---
r = await run(["models"]);
assert.equal(r.out, "d1-2b\tloaded\t128000\t512\n");
r = await run(["config"]);
assert.match(r.out, /^model\td1-2b\tenv$/m);
r = await run(["config", "--model", "x"]);
assert.match(r.out, /^model\tx\tflag$/m);

// --- help: every command documents itself, and bare jev gives an overview ---
r = await run([]);
assert.match(r.out, /Examples:/);
for (const c of ["ask", "search", "models", "config"]) {
  assert.match((await run([c, "--help"])).out, new RegExp(`jev ${c}`));
}

// --- stdin closed early (| head) exits quietly ---
r = await run(["ask", "fox?", "--each"], { input: Array.from({ length: 200 }, (_, i) => `fox ${i}`).join("\n") });
assert.equal(r.code, 0);

srv.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log("jev-cli: all asserts pass");
