import { expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

it("deploy uses 1Password only for unresolved settings and never retries without it", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "attic-deploy-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  // Only stand-ins for op and Alchemy are reachable, even on a machine set up to deploy.
  const deploy = (env = {}) =>
    spawnSync(process.execPath, [resolve("deploy.ts"), "--no-input"], {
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

  // `script` gives deploy a terminal even when the test runner has none.
  const terminal = spawnSync(
    "/usr/bin/script",
    process.platform === "darwin"
      ? ["-q", "/dev/null", process.execPath, resolve("deploy.ts")]
      : ["-qec", 'exec "$NODE" "$DEPLOY"', "/dev/null"],
    {
      cwd,
      env: { PATH: cwd, SHELL: "/bin/sh", NODE: process.execPath, DEPLOY: resolve("deploy.ts") },
      encoding: "utf8",
    },
  );
  expect(terminal.stdout.trim()).toBe("deploy --stage prod Europe/London");

  writeFileSync(join(cwd, "op"), "#!/bin/sh\nexit 7");
  expect(deploy()).toMatchObject({ status: 7, stdout: "" });
});
