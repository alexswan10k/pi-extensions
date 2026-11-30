// node lib/orca.test.mjs — bots are recognised by the token or their directory; project agents are not.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { isOrcaBot } from "./orca.ts";

const home = os.homedir();
assert.equal(isOrcaBot(path.join(home, ".orca", "bots", "orchestrator"), {}), true, "bot directory");
assert.equal(isOrcaBot(path.join(home, ".orca", "bots"), {}), false, "the bots root itself is not a bot");
assert.equal(isOrcaBot(path.join(home, ".orca", "bots-old", "x"), {}), false, "prefix lookalike is not a bot");
assert.equal(isOrcaBot("/Users/someone/project", { ORCA_BOT_TOOLS_TOKEN: "t" }), true, "bot token");
assert.equal(isOrcaBot("/Users/someone/project", { ORCA_AGENT_SESSION_ID: "s" }), false, "a project agent has a session id but no bot token");
assert.equal(isOrcaBot("/Users/someone/project", {}), false, "ordinary project agent");
console.log("orca: all asserts pass");
