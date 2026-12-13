import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { backupSettings, isReference } from "./one-password.ts";

const [task, ...options] = process.argv.slice(2);
if (task !== "deploy" && task !== "backup") throw new Error("Expected deploy or backup.");

// Let each command read ordinary settings as usual. Passing --env-file to op would give
// the file precedence over the shell and fetch unrelated secrets for a backup.
const settings = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
let needsOp = false;
for (const name of task === "backup" ? backupSettings : Object.keys(settings)) {
  const setting = process.env[name] ?? settings[name] ?? "";
  if (isReference(setting)) {
    process.env[name] = setting.trim();
    needsOp = true;
  }
}

const [command, ...args] =
  task === "backup"
    ? [process.execPath, "backup/run.ts", ...options]
    : ["alchemy", "deploy", "--stage", "prod", ...options];
// op masks output through a pipe, but Alchemy needs a terminal to ask for approval.
const terminal = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
const opFlags =
  task === "deploy" && terminal && !args.includes("--no-input") ? ["--no-masking"] : [];
const run = needsOp
  ? spawnSync("op", ["run", ...opFlags, "--", command, ...args], { stdio: "inherit" })
  : spawnSync(command, args, { stdio: "inherit" });
if (run.error) {
  if (!needsOp) throw run.error;
  console.error(
    "Could not start the 1Password CLI. Check that `op` is installed and on your PATH.",
  );
}
process.exitCode = run.status ?? 1;
