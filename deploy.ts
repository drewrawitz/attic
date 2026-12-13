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
const run = needsOp
  ? spawnSync("op", ["run", "--", "alchemy", ...args], { stdio: "inherit" })
  : spawnSync("alchemy", args, { stdio: "inherit" });
if (run.error) {
  if (!needsOp) throw run.error;
  console.error(
    "Could not start the 1Password CLI. Check that `op` is installed and on your PATH.",
  );
}
process.exitCode = run.status ?? 1;
