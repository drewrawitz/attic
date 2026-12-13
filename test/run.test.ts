import { expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const launcher = resolve("run.ts");

// `script` gives the command a terminal even when the test runner has none.
const inTerminal = (cwd: string, task: string) =>
  spawnSync(
    "/usr/bin/script",
    process.platform === "darwin"
      ? ["-q", "/dev/null", process.execPath, launcher, task]
      : ["-qec", 'exec "$NODE" "$LAUNCHER" "$TASK"', "/dev/null"],
    {
      cwd,
      env: { PATH: cwd, SHELL: "/bin/sh", NODE: process.execPath, LAUNCHER: launcher, TASK: task },
      encoding: "utf8",
    },
  ).stdout.trim();

it("deploy uses 1Password only for unresolved settings and never retries without it", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "attic-deploy-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  // Only stand-ins for op and Alchemy are reachable, even on a machine set up to deploy.
  const deploy = (env = {}) =>
    spawnSync(process.execPath, [launcher, "deploy", "--no-input"], {
      cwd,
      env: { PATH: cwd, ...env },
      encoding: "utf8",
    });
  writeFileSync(join(cwd, "alchemy"), '#!/bin/sh\necho "$* $ATTIC_TIMEZONE"', { mode: 0o755 });
  writeFileSync(join(cwd, ".env"), "# A comment with op://ignored\nATTIC_CURRENCY=USD\n");
  expect(deploy().status).toBe(0);

  writeFileSync(join(cwd, ".env"), 'ATTIC_TIMEZONE="op://test/settings/zone"\n');
  expect(deploy()).toMatchObject({
    status: 1,
    stdout: "",
    stderr: expect.stringContaining("1Password CLI"),
  });
  expect(deploy({ ATTIC_TIMEZONE: "UTC" }).stdout).toBe("deploy --stage prod --no-input UTC\n");

  writeFileSync(
    join(cwd, "op"),
    `#!/bin/sh
    [ "$1" = run ] && [ "$ATTIC_TIMEZONE" = "op://test/settings/zone" ] || exit 1
    shift
    if [ -t 0 ] && [ -t 1 ]; then
      [ "$1" = --no-masking ] || exit 1
      shift
    fi
    [ "$1" = -- ] || exit 1
    shift
    export ATTIC_TIMEZONE=Europe/London
    exec "$@"`,
    { mode: 0o755 },
  );
  expect(deploy()).toMatchObject({
    status: 0,
    stdout: "deploy --stage prod --no-input Europe/London\n",
  });
  expect(inTerminal(cwd, "deploy")).toBe("deploy --stage prod Europe/London");

  writeFileSync(join(cwd, "op"), "#!/bin/sh\nexit 7");
  expect(deploy()).toMatchObject({ status: 7, stdout: "" });
});

it("restore needs an explicit stage and decrypted zip and never defaults to prod", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "attic-restore-test-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const restore = (...args: string[]) =>
    spawnSync(process.execPath, [launcher, "restore", ...args], {
      cwd,
      env: { PATH: cwd },
      encoding: "utf8",
    });
  writeFileSync(join(cwd, "alchemy"), '#!/bin/sh\necho "$* $ATTIC_RESTORE_ZIP"', { mode: 0o755 });
  writeFileSync(join(cwd, ".env"), "GOOGLE_CLIENT_SECRET=op://test/settings/google\n");
  expect(restore("backup.zip").status).toBe(1);
  expect(restore("drill", "backup.zip.age").status).toBe(1);
  expect(restore("--yes", "backup.zip").status).toBe(1);
  expect(restore("drill", "my backup.zip")).toMatchObject({
    status: 0,
    stdout: "deploy backup/restore.run.ts --force --stage drill my backup.zip\n",
  });
});

it("backup resolves its own settings and keeps masking on even in a terminal", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "attic-backup-test-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "backup"));
  writeFileSync(
    join(cwd, "backup/run.ts"),
    'console.log(process.env.CLOUDFLARE_API_TOKEN === "fixture" ? "resolved" : "plain")',
  );
  const unrelated = "GOOGLE_CLIENT_SECRET=op://test/settings/google\n";
  writeFileSync(join(cwd, ".env"), unrelated);
  expect(inTerminal(cwd, "backup")).toBe("plain");

  writeFileSync(
    join(cwd, ".env"),
    unrelated + 'CLOUDFLARE_API_TOKEN="op://test/settings/API Token"\n',
  );
  writeFileSync(
    join(cwd, "op"),
    `#!/bin/sh
    [ "$1 $2" = "run --" ] && [ -z "$GOOGLE_CLIENT_SECRET" ] || exit 1
    [ "$CLOUDFLARE_API_TOKEN" = "op://test/settings/API Token" ] || exit 1
    shift 2
    export CLOUDFLARE_API_TOKEN=fixture
    exec "$@"`,
    { mode: 0o755 },
  );
  expect(inTerminal(cwd, "backup")).toBe("resolved");
});
