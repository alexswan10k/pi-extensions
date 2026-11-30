// node extensions/extension-shape.test.mjs
// pi loads every extensions/*.ts as an extension, and a module without a default-exported
// factory fails with "does not export a valid factory function". Helpers belong in lib/.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
assert.ok(files.length > 0, "found extension files");
for (const f of files) {
	const src = fs.readFileSync(path.join(dir, f), "utf8");
	assert.match(src, /^export default function\b/m, `${f} must default-export an extension factory (helpers go in lib/)`);
}
console.log(`extension-shape: ${files.length} extension files export a factory`);
