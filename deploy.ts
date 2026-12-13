import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { isReference } from "./one-password.ts";

// Let Alchemy read ordinary settings as usual. Passing --env-file to op would give
// the file precedence over the shell, the opposite of Alchemy's default.
const settings = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
let needsOp = false;
for (const [name, value] of Object.entries(settings)) {
  const setting = process.env[name] ?? value ?? "";
  if (isReference(setting)) {
    process.env[name] = setting.trim();
    needsOp = true;
  }
}

const args = ["deploy", "--stage", "prod", ...process.argv.slice(2)];
// op masks output through a pipe, but Alchemy needs a terminal to ask for approval.
// Keep masking when any stream is redirected.
const terminal = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
const opFlags = terminal && !args.includes("--no-input") ? ["--no-masking"] : [];
const run = needsOp
  ? spawnSync("op", ["run", ...opFlags, "--", "alchemy", ...args], { stdio: "inherit" })
  : spawnSync("alchemy", args, { stdio: "inherit" });
if (run.error) {
  if (!needsOp) throw run.error;
  console.error(
    "Could not start the 1Password CLI. Check that `op` is installed and on your PATH.",
  );
}
process.exitCode = run.status ?? 1;
