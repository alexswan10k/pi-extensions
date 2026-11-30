// Orca bots are the agents Orca runs as long-lived workers (its orchestrator and researchers).
// They are told apart from project agents by two things: the bot tools token that Orca puts in
// a bot's environment, and a working directory under ~/.orca/bots/.
import os from "node:os";
import path from "node:path";

export function isOrcaBot(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ORCA_BOT_TOOLS_TOKEN) return true;
  const botsRoot = path.join(os.homedir(), ".orca", "bots");
  const dir = path.resolve(cwd);
  // A bot is a directory inside the bots root; the root itself is not one.
  return dir !== botsRoot && (dir + path.sep).startsWith(botsRoot + path.sep);
}
